use rustc_hash::{FxHashMap, FxHashSet};
use std::sync::Mutex;
use std::sync::atomic::AtomicBool;
use std::sync::atomic::Ordering::Relaxed;

use html5ever::{LocalName, Namespace, local_name, ns};
use selectors::matching::{ElementSelectorFlags, SelectorCaches};
use style::attr::{AttrIdentifier, AttrValue};
use style::context::{SharedStyleContext, StackLimitChecker};
use style::data::ElementStyles;
use style::dom::{OpaqueNode, TElement, TNode};
use style::driver::traverse_dom;
use style::invalidation::element::restyle_hints::RestyleHint;
use style::selector_parser::{PseudoElement, Snapshot, SnapshotFlags, SnapshotMap};
use style::stylist::Stylist;
use style::thread_state::{self, ThreadState};
use style::traversal::{DomTraversal, UndisplayedStyleCache};
use style::values::GenericAtomIdent;
use style_dom::ElementState;

use super::cache::{
    DocumentStyle, EagerPseudos, Restyle, collect_traversed, eager_pseudos, shared_context,
    specifies_animations,
};
use super::element::opaque_element;
use super::setup::USER_AGENT;
use crate::animation::Animations;
use crate::element::{ElementRecord, qualified_name};
use crate::select::{CLASS_PREFIX_TESTED, ElementRef, STATE_KNOWN};
use crate::tree::{NodeId, NodeType, Store, Tree};

pub(crate) struct PendingRestyle {
    pub(super) expected: [u32; 2],
    pub(super) snapshots: SnapshotMap,
    pub(super) snapshot_elements: Vec<NodeId>,
    inline: Vec<NodeId>,
    inserted: Vec<NodeId>,
}

const REMEMBERED_LIMIT: usize = 1 << 14;

fn remember(nodes: &mut Vec<NodeId>, node: NodeId) -> bool {
    nodes.push(node);
    nodes.len() <= REMEMBERED_LIMIT
}

impl PendingRestyle {
    pub(super) fn arm(expected: [u32; 2], stylist: &Stylist, shadows: bool) -> Option<Box<Self>> {
        // HACK: shadow trees and `:has()` still restyle the whole document. Tracking slot
        // assignment, and anchors whose `:has()` argument looks outside their own subtree and
        // siblings, would remove this.
        if shadows
            || stylist
                .iter_origins()
                .any(|(data, _)| data.relative_invalidation_map_attributes().used)
        {
            return None;
        }
        Some(Box::new(Self {
            expected,
            snapshots: SnapshotMap::new(),
            snapshot_elements: Vec::new(),
            inline: Vec::new(),
            inserted: Vec::new(),
        }))
    }

    pub(super) fn has_lists(&self) -> bool {
        !self.snapshot_elements.is_empty() || !self.inline.is_empty() || !self.inserted.is_empty()
    }

    pub(super) fn forget_nodes(&mut self, nodes: &[NodeId], released: Option<&FxHashSet<NodeId>>) {
        if !self.snapshots.is_empty() {
            for &node in nodes {
                self.snapshots.remove(&OpaqueNode(node.get() as usize));
            }
        }
        let keep = |id: &NodeId| match released {
            Some(set) => !set.contains(id),
            None => !nodes.contains(id),
        };
        self.snapshot_elements.retain(keep);
        self.inline.retain(keep);
        self.inserted.retain(keep);
    }
}

fn mark_ancestors_dirty(element: ElementRef<'_>) {
    let mut current = element.as_node_ref().traversal_parent();
    while let Some(ancestor) = current {
        // SAFETY: no traversal runs while dirty bits are set.
        unsafe { ancestor.set_dirty_descendants() };
        current = ancestor.as_node_ref().traversal_parent();
    }
}

fn note_restyle(store: &Store, node: NodeId, hint: RestyleHint) {
    let Some(element) = ElementRef::new(store, node) else {
        return;
    };
    if let Some(mut data) = element.mutate_data() {
        data.hint.insert(hint);
    }
    mark_ancestors_dirty(element);
}

fn restyle_later(store: &Store, node: NodeId) {
    let mut sibling = Some(node);
    while let Some(current) = sibling {
        note_restyle(store, current, RestyleHint::restyle_subtree());
        sibling = store.next_sibling(current);
    }
}

fn selector_flags(store: &Store, node: NodeId) -> ElementSelectorFlags {
    ElementSelectorFlags::from_bits_retain(
        store
            .element(node)
            .map_or(0, |record| record.selector_flags.load(Relaxed)),
    )
}

fn clear_snapshot_flags(store: &Store, node: NodeId) {
    if let Some(record) = store.element(node) {
        record.has_snapshot.store(false, Relaxed);
        record.handled_snapshot.store(false, Relaxed);
    }
}

fn is_html(record: &ElementRecord, local: &LocalName) -> bool {
    record.name.ns == ns!(html) && record.name.local == *local
}

fn untracked_attribute(record: &ElementRecord, local: &LocalName) -> bool {
    matches!(
        &**local,
        "dir"
            | "lang"
            | "slot"
            | "part"
            | "exportparts"
            | "headingoffset"
            | "headingreset"
            | "drawable"
    ) || is_html(record, &local_name!("meta"))
        || is_html(record, &local_name!("canvas"))
        || is_html(record, &local_name!("slot"))
}

fn presentational(record: &ElementRecord) -> bool {
    record.name.ns == ns!(svg)
        || (record.name.ns == ns!(html)
            && matches!(
                record.name.local,
                local_name!("font")
                    | local_name!("img")
                    | local_name!("iframe")
                    | local_name!("embed")
                    | local_name!("object")
                    | local_name!("video")
                    | local_name!("input")
            ))
}

fn uses_attributes(store: &Store, node: NodeId) -> bool {
    let Some(element) = ElementRef::new(store, node) else {
        return false;
    };
    element.borrow_data().is_some_and(|data| {
        data.styles
            .primary
            .iter()
            .chain(data.styles.pseudos.as_array().iter().flatten())
            .any(|style| style.attribute_references.is_some())
    })
}

fn snapshot_attributes(record: &ElementRecord) -> Vec<(AttrIdentifier, AttrValue)> {
    record
        .attributes
        .iter()
        .map(|attribute| {
            let name = &attribute.name;
            let value = attribute.value.as_str().to_owned();
            let value = if name.ns != ns!() {
                AttrValue::String(value)
            } else if name.local == local_name!("class") || name.local == local_name!("part") {
                AttrValue::from_serialized_tokenlist(value)
            } else if name.local == local_name!("id") {
                AttrValue::from_atomic(value)
            } else {
                AttrValue::String(value)
            };
            let identifier = AttrIdentifier {
                local_name: GenericAtomIdent(name.local.clone()),
                name: GenericAtomIdent(LocalName::from(qualified_name(name))),
                namespace: GenericAtomIdent(name.ns.clone()),
                prefix: name.prefix.clone().map(GenericAtomIdent),
            };
            (identifier, value)
        })
        .collect()
}

fn paused(state: u64) -> bool {
    state & STATE_KNOWN == 0 || state & ElementState::PAUSED.bits() != 0
}

fn animated(animations: &Animations, node: NodeId, styles: &ElementStyles) -> bool {
    animations.node_is_active(node)
        || specifies_animations(styles.primary.as_ref())
        || specifies_animations(styles.pseudos.get(&PseudoElement::Before))
        || specifies_animations(styles.pseudos.get(&PseudoElement::After))
}

fn cached_below(animations: &Animations, mut element: Option<ElementRef<'_>>) -> bool {
    while let Some(current) = element {
        let Some(data) = current.borrow_data() else {
            return false;
        };
        let Some(primary) = data.styles.primary.as_ref() else {
            return false;
        };
        if primary.get_box().display.is_none()
            || animated(animations, current.0.node(), &data.styles)
        {
            return false;
        }
        element = current.as_node_ref().traversal_parent();
    }
    true
}

fn forget_below(
    cache: &mut UndisplayedStyleCache,
    pseudos: &mut FxHashMap<NodeId, EagerPseudos>,
    element: ElementRef<'_>,
) {
    let mut stack: Vec<ElementRef<'_>> = element
        .traversal_children()
        .filter_map(|child| child.as_element())
        .collect();
    while let Some(current) = stack.pop() {
        let node = current.0.node();
        cache.remove(&opaque_element(node));
        pseudos.remove(&node);
        stack.extend(
            current
                .traversal_children()
                .filter_map(|child| child.as_element()),
        );
    }
}

fn invalidate_snapshots(store: &Store, shared: &SharedStyleContext<'_>, nodes: &[NodeId]) {
    let mut caches = SelectorCaches::default();
    let stack_limit = StackLimitChecker::new(
        stacker::remaining_stack()
            .unwrap_or(0)
            .saturating_sub(256 * 1024),
    );
    for &node in nodes {
        let Some(element) = ElementRef::new(store, node) else {
            continue;
        };
        if !store.is_connected(node) {
            continue;
        }
        if !element.has_data() {
            if let Some(parent) = store.parent(node)
                && selector_flags(store, parent)
                    .contains(ElementSelectorFlags::HAS_SLOW_SELECTOR_LATER_SIBLINGS)
                && let Some(next) = store.next_sibling(node)
            {
                restyle_later(store, next);
            }
            continue;
        }
        let invalidated = element.mutate_data().is_some_and(|mut data| {
            let result =
                data.invalidate_style_if_needed(element, shared, Some(&stack_limit), &mut caches);
            result.has_invalidated_self()
                || result.has_invalidated_descendants()
                || result.has_invalidated_siblings_or_sibling_descendants()
        });
        if invalidated {
            mark_ancestors_dirty(element);
        }
    }
}

fn forget_hinted(
    cache: &mut UndisplayedStyleCache,
    pseudos: &mut FxHashMap<NodeId, EagerPseudos>,
    root: ElementRef<'_>,
) {
    let mut stack = vec![(root, false)];
    while let Some((element, forgetting)) = stack.pop() {
        let hinted = element
            .mutate_data()
            .is_some_and(|mut data| !std::mem::take(&mut data.hint).is_empty());
        let dirty = element.has_dirty_descendants();
        // SAFETY: no traversal runs while dirty bits are cleared.
        unsafe { element.unset_dirty_descendants() };
        let forgetting = forgetting || hinted;
        if forgetting {
            let node = element.0.node();
            cache.remove(&opaque_element(node));
            pseudos.remove(&node);
        }
        if forgetting || dirty {
            stack.extend(
                element
                    .traversal_children()
                    .filter_map(|child| child.as_element())
                    .filter(|child| !forgetting || child.has_data())
                    .map(|child| (child, forgetting)),
            );
        }
    }
}

fn update_entries(
    store: &Store,
    cache: &mut UndisplayedStyleCache,
    pseudos: &mut FxHashMap<NodeId, EagerPseudos>,
    animations: &mut Animations,
    restyled: Vec<(NodeId, ElementStyles)>,
) {
    let changed: FxHashSet<NodeId> = restyled.iter().map(|(node, _)| *node).collect();
    let mut below: FxHashMap<NodeId, (bool, bool)> = FxHashMap::default();
    for (node, old) in restyled {
        let Some(element) = ElementRef::new(store, node) else {
            continue;
        };
        let (parent_old, parent_new) = match element.as_node_ref().traversal_parent() {
            None => (true, true),
            Some(parent) => below.get(&parent.0.node()).copied().unwrap_or_else(|| {
                let cached = cached_below(animations, Some(parent));
                (cached, cached)
            }),
        };
        let Some(data) = element.borrow_data() else {
            continue;
        };
        let styles = &data.styles;
        let Some(primary) = styles.primary.as_ref() else {
            continue;
        };
        let cacheable = parent_new && !animated(animations, node, styles);
        let old_cacheable =
            parent_old && old.primary.is_some() && !animated(animations, node, &old);
        let new_below = cacheable && !primary.get_box().display.is_none();
        let old_below = old_cacheable && !old.primary().get_box().display.is_none();
        below.insert(node, (old_below, new_below));
        let key = opaque_element(node);
        if cacheable && !primary.is_display_contents() {
            cache.insert(key, primary.clone());
            pseudos.insert(node, eager_pseudos(styles));
        } else {
            cache.remove(&key);
            pseudos.remove(&node);
        }
        if cacheable {
            animations
                .before_change
                .insert((node, None), primary.clone());
            for pseudo in [PseudoElement::Before, PseudoElement::After] {
                if let Some(style) = styles.pseudos.get(&pseudo) {
                    animations
                        .before_change
                        .insert((node, Some(pseudo)), style.clone());
                }
            }
        }
        if old_below && !new_below {
            forget_below(cache, pseudos, element);
        } else if new_below && !old_below {
            for child in element
                .traversal_children()
                .filter_map(|child| child.as_element())
            {
                if !changed.contains(&child.0.node()) {
                    collect_traversed(cache, pseudos, child, animations);
                }
            }
        }
    }
}

impl Tree {
    pub(super) fn style_versions(&self, document: NodeId) -> [u32; 2] {
        let versions = self.store.versions(document);
        [versions.tree.get(), versions.attributes.get()]
    }

    pub(crate) fn tracked_document(&mut self, node: NodeId) -> Option<NodeId> {
        if self.styles.is_empty() {
            return None;
        }
        let document = self.owner_document(node);
        let versions = self.style_versions(document);
        let style = self.styles.get_mut(&document)?;
        let expected = style.pending.as_ref()?.expected;
        if expected != versions || self.store.has_shadow_roots() {
            style.invalidate();
            return None;
        }
        self.settle_lazy(document);
        Some(document)
    }

    fn untrack(&mut self, document: NodeId) {
        if let Some(style) = self.styles.get_mut(&document) {
            style.invalidate();
        }
    }

    fn pending(&mut self, document: NodeId) -> Option<&mut PendingRestyle> {
        self.styles
            .get_mut(&document)
            .and_then(|style| style.pending.as_deref_mut())
    }

    pub(crate) fn style_changed(&mut self, document: Option<NodeId>) {
        let Some(document) = document else {
            return;
        };
        let versions = self.style_versions(document);
        if let Some(pending) = self.pending(document) {
            pending.expected = versions;
        }
    }

    pub(super) fn settle_lazy(&mut self, document: NodeId) {
        let Self { store, styles, .. } = self;
        let Some(style) = styles.get_mut(&document) else {
            return;
        };
        style.lazy.undisplayed.clear();
        for node in style.lazy.nodes.drain(..) {
            style.cache.remove(&opaque_element(node));
            style.pseudos.remove(&node);
        }
        for (node, styles) in style.lazy.stash.drain() {
            let Some(element) = ElementRef::new(store, node) else {
                continue;
            };
            match styles {
                Some(styles) => {
                    if let Some(mut data) = element.mutate_data() {
                        data.styles = styles;
                    }
                }
                // SAFETY: no traversal runs, and only lazy resolution created this data.
                None => unsafe { element.clear_data() },
            }
        }
    }

    pub(super) fn clear_orphans(&mut self, document: NodeId) {
        let Some(style) = self.styles.get_mut(&document) else {
            return;
        };
        for node in std::mem::take(&mut style.orphans) {
            clear_snapshot_flags(&self.store, node);
        }
    }

    fn take_snapshot(
        &mut self,
        document: NodeId,
        node: NodeId,
        attribute: Option<(&Namespace, &LocalName)>,
    ) {
        let Some(element) = ElementRef::new(&self.store, node) else {
            return;
        };
        let Some(pending) = self
            .styles
            .get_mut(&document)
            .and_then(|style| style.pending.as_deref_mut())
        else {
            return;
        };
        let PendingRestyle {
            snapshots,
            snapshot_elements,
            ..
        } = pending;
        let snapshot = snapshots
            .entry(element.as_node_ref().opaque())
            .or_insert_with(|| {
                element.0.has_snapshot.store(true, Relaxed);
                snapshot_elements.push(node);
                Snapshot {
                    state: Some(element.state()),
                    ..Snapshot::default()
                }
            });
        let Some((namespace, local)) = attribute else {
            return;
        };
        if snapshot.attrs.is_none() {
            snapshot.attrs = Some(snapshot_attributes(element.0));
        }
        snapshot.flags |= if *namespace == ns!() && *local == local_name!("class") {
            SnapshotFlags::CLASS_CHANGED
        } else if *namespace == ns!() && *local == local_name!("id") {
            SnapshotFlags::ID_CHANGED
        } else {
            SnapshotFlags::OTHER_ATTRIBUTES_CHANGED
        };
        let name = GenericAtomIdent(local.clone());
        if !snapshot.changed_attrs.contains(&name) {
            snapshot.changed_attrs.push(name);
        }
    }

    fn restyle_nth_of(&self, node: NodeId) {
        let Some(parent) = self
            .parent(node)
            .filter(|&parent| self.element(parent).is_some())
        else {
            return;
        };
        if selector_flags(&self.store, parent)
            .contains(ElementSelectorFlags::HAS_SLOW_SELECTOR_NTH_OF)
        {
            for child in self.children(parent) {
                note_restyle(&self.store, child, RestyleHint::restyle_subtree());
            }
        }
    }

    fn restyle_empty(&self, parent: NodeId) {
        note_restyle(&self.store, parent, RestyleHint::restyle_subtree());
        if let Some(grandparent) = self.parent(parent)
            && selector_flags(&self.store, grandparent)
                .contains(ElementSelectorFlags::HAS_SLOW_SELECTOR_LATER_SIBLINGS)
            && let Some(next) = self.next_sibling(parent)
        {
            restyle_later(&self.store, next);
        }
    }

    fn restyle_siblings(&self, parent: NodeId, inserted: Option<NodeId>, next: Option<NodeId>) {
        let flags = selector_flags(&self.store, parent);
        if flags.is_empty() {
            return;
        }
        let subtree = RestyleHint::restyle_subtree();
        if flags.contains(ElementSelectorFlags::HAS_EMPTY_SELECTOR) {
            self.restyle_empty(parent);
        }
        if flags.intersects(
            ElementSelectorFlags::HAS_SLOW_SELECTOR
                | ElementSelectorFlags::MAY_HAVE_TREE_COUNTING_FUNCTION,
        ) {
            for child in self.children(parent) {
                note_restyle(&self.store, child, subtree);
            }
            return;
        }
        if flags.contains(ElementSelectorFlags::HAS_SLOW_SELECTOR_LATER_SIBLINGS)
            && let Some(next) = next
        {
            restyle_later(&self.store, next);
        }
        if flags.contains(ElementSelectorFlags::HAS_EDGE_CHILD_SELECTOR) {
            let element = |node: &NodeId| self.element(*node).is_some();
            let mut edges = vec![
                self.children(parent).find(element),
                self.children(parent).filter(element).last(),
            ];
            if let Some(inserted) = inserted {
                edges.push(
                    std::iter::successors(self.previous_sibling(inserted), |&node| {
                        self.previous_sibling(node)
                    })
                    .find(element),
                );
                edges.push(
                    std::iter::successors(self.next_sibling(inserted), |&node| {
                        self.next_sibling(node)
                    })
                    .find(element),
                );
            }
            for node in edges.into_iter().flatten() {
                note_restyle(&self.store, node, subtree);
            }
        }
    }

    pub(crate) fn will_change_attribute(
        &mut self,
        element: NodeId,
        namespace: &Namespace,
        local: &LocalName,
    ) -> Option<NodeId> {
        let document = self.tracked_document(element)?;
        if !self.is_connected(element) {
            return Some(document);
        }
        let record = self.store.element(element)?;
        if untracked_attribute(record, local) {
            self.untrack(document);
            return None;
        }
        let prefixed = *namespace == ns!()
            && *local == local_name!("class")
            && record.selector_flags.load(Relaxed) & CLASS_PREFIX_TESTED != 0;
        let mut hint = RestyleHint::empty();
        if presentational(record) || uses_attributes(&self.store, element) {
            hint |= RestyleHint::RESTYLE_SELF;
        }
        if self
            .styles
            .get(&document)
            .is_some_and(|style| style.lazy.style_queries)
        {
            hint |= RestyleHint::RESTYLE_IF_AFFECTED_BY_NAMED_STYLE_CONTAINER;
        }
        if *namespace == ns!() && *local == local_name!("style") {
            hint |= RestyleHint::RESTYLE_STYLE_ATTRIBUTE;
            if self
                .pending(document)
                .is_some_and(|pending| !remember(&mut pending.inline, element))
            {
                self.untrack(document);
                return None;
            }
        }
        self.take_snapshot(document, element, Some((namespace, local)));
        if !hint.is_empty() {
            note_restyle(&self.store, element, hint);
        }
        if prefixed {
            restyle_later(&self.store, element);
        }
        self.restyle_nth_of(element);
        Some(document)
    }

    pub(crate) fn will_change_state(&mut self, element: NodeId, state: u64) -> Option<NodeId> {
        let document = self.tracked_document(element)?;
        if !self.is_connected(element) {
            return Some(document);
        }
        let old = self.store.element(element)?.state.load(Relaxed);
        if paused(old) != paused(state) {
            self.untrack(document);
            return None;
        }
        self.take_snapshot(document, element, None);
        self.restyle_nth_of(element);
        Some(document)
    }

    pub(crate) fn will_change_children(&mut self, parent: NodeId) -> Option<NodeId> {
        let document = self.tracked_document(parent)?;
        if self.is_connected(parent) && self.may_affect_auto_direction(parent) {
            self.untrack(document);
            return None;
        }
        Some(document)
    }

    fn contains_meta(&self, node: NodeId) -> bool {
        self.inclusive_descendants(node).any(|descendant| {
            self.element(descendant)
                .is_some_and(|record| is_html(record, &local_name!("meta")))
        })
    }

    pub(crate) fn inserted_node(&mut self, document: Option<NodeId>, node: NodeId, parent: NodeId) {
        let Some(document) = document else {
            return;
        };
        if self.node_type(node) != NodeType::Element {
            if self.is_connected(parent)
                && selector_flags(&self.store, parent)
                    .contains(ElementSelectorFlags::HAS_EMPTY_SELECTOR)
            {
                self.restyle_empty(parent);
            }
            self.style_changed(Some(document));
            return;
        }
        if self.is_connected(parent) {
            if self.contains_meta(node) {
                self.untrack(document);
                return;
            }
            for descendant in self.inclusive_descendants(node) {
                if let Some(element) = ElementRef::new(&self.store, descendant) {
                    // SAFETY: no traversal runs while the tree changes.
                    unsafe { element.clear_data() };
                }
            }
            if self
                .pending(document)
                .is_some_and(|pending| !remember(&mut pending.inserted, node))
            {
                self.untrack(document);
                return;
            }
            if let Some(element) = ElementRef::new(&self.store, node) {
                mark_ancestors_dirty(element);
            }
            self.restyle_siblings(parent, Some(node), self.next_sibling(node));
        }
        self.style_changed(Some(document));
    }

    pub(crate) fn will_remove_node(&mut self, node: NodeId, parent: NodeId) -> Option<NodeId> {
        let document = self.will_change_children(parent)?;
        if self.node_type(node) != NodeType::Element {
            return Some(document);
        }
        if self.is_connected(node) {
            if self.contains_meta(node) {
                self.untrack(document);
                return None;
            }
            let nodes: Vec<NodeId> = self.inclusive_descendants(node).collect();
            if let Some(style) = self.styles.get_mut(&document) {
                for node in nodes {
                    style.cache.remove(&opaque_element(node));
                    style.pseudos.remove(&node);
                }
            }
        }
        Some(document)
    }

    pub(crate) fn removed_node(
        &mut self,
        document: Option<NodeId>,
        parent: NodeId,
        next: Option<NodeId>,
        was_element: bool,
    ) {
        if document.is_some() && self.is_connected(parent) {
            if was_element {
                self.restyle_siblings(parent, None, next);
            } else if selector_flags(&self.store, parent)
                .contains(ElementSelectorFlags::HAS_EMPTY_SELECTOR)
            {
                self.restyle_empty(parent);
            }
        }
        self.style_changed(document);
    }

    pub(crate) fn will_change_emptiness(&mut self, parent: NodeId) -> Option<NodeId> {
        let document = self.will_change_children(parent)?;
        if self.is_connected(parent)
            && selector_flags(&self.store, parent)
                .contains(ElementSelectorFlags::HAS_EMPTY_SELECTOR)
        {
            self.restyle_empty(parent);
        }
        Some(document)
    }

    pub(super) fn restyle_changes(&mut self, document: NodeId, versions: [u32; 2], tracked: bool) {
        if tracked {
            self.flush_restyle(document);
            return;
        }
        if let Some(style) = self.styles.get_mut(&document) {
            style.invalidate();
        }
        self.clear_orphans(document);
        let shadows = self.store.has_shadow_roots();
        if let Some(style) = self.styles.get_mut(&document) {
            style.pending = PendingRestyle::arm(versions, &style.stylist, shadows);
        }
    }

    fn refresh_changed_inline_styles(&mut self, document: NodeId, pending: &PendingRestyle) {
        let quirks = self.document(document).quirks_mode;
        for &node in &pending.inline {
            if self.is_connected(node) {
                self.refresh_inline_style(node, quirks);
            }
        }
        for &root in &pending.inserted {
            if self.is_connected(root) {
                let nodes: Vec<NodeId> = self.inclusive_descendants(root).collect();
                for node in nodes {
                    self.refresh_inline_style(node, quirks);
                }
            }
        }
    }

    fn flush_restyle(&mut self, document: NodeId) {
        self.settle_lazy(document);
        let Some(pending) = self
            .styles
            .get_mut(&document)
            .and_then(|style| style.pending.take())
        else {
            return;
        };
        self.refresh_changed_inline_styles(document, &pending);
        let versions = self.style_versions(document);
        let shadows = self.store.has_shadow_roots();
        let root = self.document_element(document);
        let Self {
            store,
            styles,
            animations,
            ..
        } = self;
        let store: &Store = store;
        let Some(style) = styles.get_mut(&document) else {
            return;
        };
        let DocumentStyle {
            stylist,
            cache,
            pseudos,
            pending: slot,
            traversed,
            lazy,
            revision,
            ..
        } = &mut **style;
        let author = store.style_lock.read();
        let ua = USER_AGENT.lock.read();
        let traversal = Restyle {
            shared: shared_context(stylist, &author, &ua, &pending.snapshots),
            full: false,
            restyled: Mutex::default(),
            noted: Mutex::default(),
            style_queries: AtomicBool::new(false),
        };
        thread_state::enter(ThreadState::LAYOUT);
        invalidate_snapshots(store, &traversal.shared, &pending.snapshot_elements);
        let root = root.and_then(|root| ElementRef::new(store, root));
        if let Some(root) = root {
            if *traversed {
                let token = Restyle::pre_traverse(root, &traversal.shared);
                if token.should_traverse() {
                    traverse_dom(&traversal, token, None);
                }
            } else {
                forget_hinted(cache, pseudos, root);
            }
        }
        thread_state::exit(ThreadState::LAYOUT);
        for &node in &pending.snapshot_elements {
            clear_snapshot_flags(store, node);
        }
        lazy.style_queries |= traversal.style_queries.load(Relaxed);
        let restyled = traversal
            .restyled
            .into_inner()
            .expect("the style traversal runs on one thread");
        if !restyled.is_empty() {
            *revision = revision.wrapping_add(1);
        }
        update_entries(store, cache, pseudos, animations, restyled);
        *slot = PendingRestyle::arm(versions, stylist, shadows);
    }
}
