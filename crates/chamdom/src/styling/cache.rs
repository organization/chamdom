use rustc_hash::{FxHashMap, FxHashSet};
use std::collections::hash_map::Entry;
use std::sync::Mutex;
use std::sync::atomic::AtomicBool;
use std::sync::atomic::Ordering::Relaxed;

use html5ever::{local_name, ns};
use style::animation::DocumentAnimationSet;
use style::author_styles::AuthorStyles;
use style::computed_value_flags::ComputedValueFlags;
use style::context::{SharedStyleContext, StyleContext, ThreadLocalStyleContext};
use style::data::{ElementData, ElementDataFlags, ElementStyles};
use style::device::Device;
use style::dom::{TElement, TNode};
use style::driver::traverse_dom;
use style::global_style_data::GLOBAL_STYLE_DATA;
use style::invalidation::element::restyle_hints::RestyleHint;
use style::properties::{ComputedValues, parse_style_attribute};
use style::selector_parser::{PseudoElement, SnapshotMap};
use style::servo_arc::Arc;
use style::shared_lock::{SharedRwLockReadGuard, StylesheetGuards};
use style::style_resolver::{PseudoElementResolution, StyleResolverForElement};
use style::stylesheets::scope_rule::ImplicitScopeRoot;
use style::stylesheets::{CssRuleType, CustomMediaMap, DocumentStyleSheet, Origin, OriginSet};
use style::stylist::{RuleInclusion, Stylist};
use style::thread_state::{self, ThreadState};
use style::traversal::{DomTraversal, UndisplayedStyleCache, recalc_style_at};
use style::traversal_flags::TraversalFlags;

use super::element::{NodeRef, opaque_element};
use super::restyle::PendingRestyle;
use super::setup::{
    DeviceInputs, NoPainters, USER_AGENT, device_inputs, make_device, selector_quirks_mode,
};
use crate::animation::{Animations, Cx, recascade};
use crate::layout::FONT_VERSION;
use crate::select::ElementRef;
use crate::tree::{Field, Flags, NodeId, QuirksMode, Store, Tree};

#[derive(Clone, Copy, PartialEq, Eq)]
struct StyleKey {
    tree: u32,
    attributes: u32,
    fonts: u32,
}

#[derive(Default)]
pub(crate) struct ShadowStyle {
    pub(super) styles: AuthorStyles<DocumentStyleSheet>,
    sheets: Vec<DocumentStyleSheet>,
    version: u32,
}

#[derive(Default)]
pub(super) struct Lazy {
    pub(super) active: bool,
    pub(super) nodes: Vec<NodeId>,
    pub(super) stash: FxHashMap<NodeId, Option<ElementStyles>>,
    pub(super) undisplayed: Vec<NodeId>,
    pub(super) style_queries: bool,
}

pub(crate) struct DocumentStyle {
    pub(super) stylist: Stylist,
    pub(super) inputs: DeviceInputs,
    author: Vec<u32>,
    author_sheets: Vec<DocumentStyleSheet>,
    sheets_version: u32,
    pub(super) cache: UndisplayedStyleCache,
    pub(super) pseudos: FxHashMap<NodeId, EagerPseudos>,
    pub(super) lazy: Lazy,
    pub(super) pending: Option<Box<PendingRestyle>>,
    pub(super) orphans: Vec<NodeId>,
    pub(super) traversed: bool,
    key: Option<StyleKey>,
    pub(super) prepared: Option<[u32; 5]>,
    pub(crate) revision: u32,
}

impl DocumentStyle {
    pub(crate) fn invalidate(&mut self) {
        self.cache.clear();
        self.pseudos.clear();
        self.traversed = false;
        self.lazy = Lazy::default();
        self.revision = self.revision.wrapping_add(1);
        if let Some(pending) = self.pending.take() {
            self.orphans.extend(pending.snapshot_elements);
        }
    }

    pub(crate) fn forget_nodes(&mut self, nodes: &[NodeId]) {
        for &node in nodes {
            self.cache.remove(&opaque_element(node));
            self.pseudos.remove(&node);
        }
        if !self.lazy.stash.is_empty() {
            for node in nodes {
                self.lazy.stash.remove(node);
            }
        }
        let has_lists = !self.orphans.is_empty()
            || !self.lazy.nodes.is_empty()
            || !self.lazy.undisplayed.is_empty()
            || self
                .pending
                .as_ref()
                .is_some_and(|pending| pending.has_lists());
        let released = (has_lists && nodes.len() > 8)
            .then(|| nodes.iter().copied().collect::<FxHashSet<NodeId>>());
        if has_lists {
            let keep = |id: &NodeId| match &released {
                Some(set) => !set.contains(id),
                None => !nodes.contains(id),
            };
            self.orphans.retain(keep);
            self.lazy.nodes.retain(keep);
            self.lazy.undisplayed.retain(keep);
        }
        if let Some(pending) = self.pending.as_deref_mut() {
            pending.forget_nodes(nodes, released.as_ref());
        }
    }
}

fn layout_parent_style(
    cache: &UndisplayedStyleCache,
    mut ancestor: Option<ElementRef<'_>>,
) -> Option<Arc<ComputedValues>> {
    while let Some(element) = ancestor {
        let style = cache.get(&opaque_element(element.0.node()))?;
        if !style.is_display_contents() {
            return Some(style.clone());
        }
        ancestor = element.as_node_ref().traversal_parent();
    }
    None
}

fn note_root_style(device: &Device, style: &Arc<ComputedValues>) {
    let font = style.get_font();
    let zoom = style.effective_zoom;
    device.set_root_style(style);
    device.set_root_font_size(zoom.unzoom(font.slow_clone_font_size().computed_size().px()));
    device.set_root_line_height(
        zoom.unzoom(
            device
                .calc_line_height(font, style.writing_mode, None)
                .0
                .px(),
        ),
    );
    if device.used_root_font_metrics() {
        device.update_root_font_metrics();
    }
}

pub(super) fn shared_context<'a>(
    stylist: &'a Stylist,
    author: &'a SharedRwLockReadGuard<'a>,
    ua: &'a SharedRwLockReadGuard<'a>,
    snapshot_map: &'a SnapshotMap,
) -> SharedStyleContext<'a> {
    SharedStyleContext {
        stylist,
        visited_styles_enabled: false,
        options: GLOBAL_STYLE_DATA.options.clone(),
        guards: StylesheetGuards {
            author,
            ua_or_user: ua,
        },
        current_time_for_animations: 0.0,
        traversal_flags: TraversalFlags::empty(),
        snapshot_map,
        animations: DocumentAnimationSet::default(),
        registered_speculative_painters: &NoPainters,
    }
}

pub(super) struct Restyle<'a> {
    pub(super) shared: SharedStyleContext<'a>,
    pub(super) full: bool,
    pub(super) restyled: Mutex<Vec<(NodeId, ElementStyles)>>,
    pub(super) noted: Mutex<FxHashSet<NodeId>>,
    pub(super) style_queries: AtomicBool,
}

fn uses_style_queries(styles: &ElementStyles) -> bool {
    styles.primary.as_ref().is_some_and(|style| {
        style
            .flags
            .contains(ComputedValueFlags::DEPENDS_ON_CONTAINER_STYLE_QUERY)
    })
}

impl<'a> DomTraversal<ElementRef<'a>> for Restyle<'_> {
    fn process_preorder<F: FnMut(NodeRef<'a>)>(
        &self,
        context: &mut StyleContext<ElementRef<'a>>,
        node: NodeRef<'a>,
        note_child: F,
    ) {
        if let Some(element) = node.as_element() {
            // SAFETY: the traversal owns this element while it processes it.
            let mut data = unsafe { element.ensure_data() };
            if self.full {
                *data = ElementData::default();
            }
            let old = data.styles.clone();
            let mut note_child = note_child;
            let mut noted = self
                .noted
                .lock()
                .expect("the style traversal runs on one thread");
            noted.clear();
            recalc_style_at(self, context, element, &mut data, |child: NodeRef<'a>| {
                noted.insert(child.id);
                note_child(child);
            });
            let restyled =
                old.primary.is_none() || data.flags.contains(ElementDataFlags::WAS_RESTYLED);
            if restyled
                && !self.full
                && (is_container(old.primary.as_ref())
                    || is_container(data.styles.primary.as_ref()))
                && !data.styles.is_display_none()
            {
                for child in element.traversal_children() {
                    let Some(child_element) = child.as_element() else {
                        continue;
                    };
                    if let Some(mut child_data) = child_element.mutate_data() {
                        child_data.hint.insert(RestyleHint::restyle_subtree());
                    }
                    if !noted.contains(&child.id) {
                        note_child(child);
                    }
                }
            }
            drop(noted);
            if restyled && uses_style_queries(&data.styles) {
                self.style_queries.store(true, Relaxed);
            }
            data.clear_restyle_flags_and_damage();
            // SAFETY: as above.
            unsafe { element.unset_dirty_descendants() };
            if restyled && !self.full {
                self.restyled
                    .lock()
                    .expect("the style traversal runs on one thread")
                    .push((element.0.node(), old));
            }
        }
    }

    fn process_postorder(&self, _: &mut StyleContext<ElementRef<'a>>, _: NodeRef<'a>) {
        unreachable!("the style traversal has no postorder step")
    }

    fn needs_postorder_traversal() -> bool {
        false
    }

    fn shared_context(&self) -> &SharedStyleContext<'_> {
        &self.shared
    }
}

fn is_container(style: Option<&Arc<ComputedValues>>) -> bool {
    style.is_some_and(|style| {
        !style.get_container_type().is_empty() || !style.get_container_name().is_none()
    })
}

pub(super) fn specifies_animations(style: Option<&Arc<ComputedValues>>) -> bool {
    style.is_some_and(|style| {
        let ui = style.get_ui();
        ui.specifies_animations() || ui.specifies_transitions()
    })
}

pub(super) type EagerPseudos = [Option<Arc<ComputedValues>>; 4];

pub(super) fn eager_pseudos(styles: &ElementStyles) -> EagerPseudos {
    [
        PseudoElement::Before,
        PseudoElement::After,
        PseudoElement::FirstLetter,
        PseudoElement::FirstLine,
    ]
    .map(|pseudo| styles.pseudos.get(&pseudo).cloned())
}

pub(super) fn collect_traversed(
    cache: &mut UndisplayedStyleCache,
    pseudos: &mut FxHashMap<NodeId, EagerPseudos>,
    root: ElementRef<'_>,
    animations: &mut Animations,
) {
    let mut stack = vec![root];
    while let Some(element) = stack.pop() {
        let node = element.0.node();
        let Some(data) = element.borrow_data() else {
            continue;
        };
        let styles = &data.styles;
        let Some(primary) = styles.primary.as_ref() else {
            continue;
        };
        let before = styles.pseudos.get(&PseudoElement::Before);
        let after = styles.pseudos.get(&PseudoElement::After);
        if animations.node_is_active(node)
            || specifies_animations(Some(primary))
            || specifies_animations(before)
            || specifies_animations(after)
        {
            continue;
        }
        if !primary.is_display_contents() {
            cache.insert(opaque_element(node), primary.clone());
            let eager = eager_pseudos(styles);
            if eager.iter().any(Option::is_some) {
                pseudos.insert(node, eager);
            }
        }
        animations
            .before_change
            .insert((node, None), primary.clone());
        for (pseudo, style) in [
            (PseudoElement::Before, before),
            (PseudoElement::After, after),
        ] {
            if let Some(style) = style {
                animations
                    .before_change
                    .insert((node, Some(pseudo)), style.clone());
            }
        }
        if !primary.get_box().display.is_none() {
            stack.extend(
                element
                    .traversal_children()
                    .filter_map(|child| child.as_element()),
            );
        }
    }
}

pub(super) fn ancestors_rendered(cache: &UndisplayedStyleCache, element: ElementRef<'_>) -> bool {
    let mut current = element.as_node_ref().traversal_parent();
    while let Some(ancestor) = current {
        if cache
            .get(&opaque_element(ancestor.0.node()))
            .is_some_and(|style| style.get_box().display.is_none())
        {
            return false;
        }
        current = ancestor.as_node_ref().traversal_parent();
    }
    true
}

fn animate_styles(
    animations: &mut Animations,
    cx: &Cx<'_>,
    element: ElementRef<'_>,
    mut styles: ElementStyles,
    parent: Option<&ComputedValues>,
    layout_parent: Option<&ComputedValues>,
    rendered: bool,
) -> ElementStyles {
    let Some(base) = styles.primary.take() else {
        return styles;
    };
    let rendered = rendered && !base.get_box().display.is_none();
    let primary = animations.process(
        cx,
        element,
        None,
        base.clone(),
        parent,
        layout_parent,
        rendered,
    );
    let changed = !Arc::ptr_eq(&primary, &base);
    for pseudo in [PseudoElement::Before, PseudoElement::After] {
        let Some(style) = styles.pseudos.get(&pseudo).cloned() else {
            continue;
        };
        let layout = if primary.is_display_contents() {
            layout_parent
        } else {
            Some(&*primary)
        };
        let style = if changed {
            recascade(cx, element, pseudo, &style, Some(&primary), layout)
        } else {
            style
        };
        let style = animations.process(
            cx,
            element,
            Some(pseudo),
            style,
            Some(&primary),
            layout,
            rendered,
        );
        styles.pseudos.set(&pseudo, style);
    }
    styles.primary = Some(primary);
    styles
}

#[allow(clippy::too_many_arguments)]
fn resolve_element<'a>(
    context: &mut StyleContext<'_, ElementRef<'a>>,
    cache: &mut UndisplayedStyleCache,
    pseudos: &mut FxHashMap<NodeId, EagerPseudos>,
    lazy: &mut Lazy,
    animations: &mut Animations,
    cx: &Cx<'_>,
    element: ElementRef<'a>,
    depth: usize,
) -> Arc<ComputedValues> {
    let mut path = vec![element];
    while let Some(parent) = path[path.len() - 1].as_node_ref().traversal_parent()
        && !cache.contains_key(&opaque_element(parent.0.node()))
    {
        path.push(parent);
    }
    let mut ancestor_rendered = path
        .last()
        .is_some_and(|top| ancestors_rendered(cache, *top));
    for (index, element) in path.into_iter().enumerate().rev() {
        let parent = element.as_node_ref().traversal_parent();
        let parent_style =
            parent.and_then(|parent| cache.get(&opaque_element(parent.0.node())).cloned());
        let layout_parent_style = layout_parent_style(cache, parent);
        let bloom = &mut context.thread_local.bloom_filter;
        bloom.insert_parents_recovering(element, depth - index);
        context.thread_local.current_dom_depth = bloom.matching_depth();
        let styles: ElementStyles = StyleResolverForElement::new(
            element,
            context,
            RuleInclusion::All,
            PseudoElementResolution::Force,
        )
        .resolve_style(parent_style.as_deref(), layout_parent_style.as_deref())
        .into();
        let rendered = ancestor_rendered
            && parent_style
                .as_ref()
                .is_none_or(|style| !style.get_box().display.is_none());
        let styles = animate_styles(
            animations,
            cx,
            element,
            styles,
            parent_style.as_deref(),
            layout_parent_style.as_deref(),
            rendered,
        );
        if styles
            .primary()
            .flags
            .contains(ComputedValueFlags::IS_ROOT_ELEMENT_STYLE)
        {
            note_root_style(context.shared.stylist.device(), styles.primary());
        }
        let node = element.0.node();
        let undisplayed = !rendered
            || parent_style
                .as_ref()
                .is_some_and(|style| style.get_box().display.is_none());
        ancestor_rendered = rendered && !styles.primary().get_box().display.is_none();
        cache.insert(opaque_element(node), styles.primary().clone());
        let eager = eager_pseudos(&styles);
        if eager.iter().any(Option::is_some) {
            pseudos.insert(node, eager);
        }
        if lazy.active
            || undisplayed
            || !element.as_node_ref().is_in_document()
            || animations.has_document(cx.document)
        {
            lazy.nodes.push(node);
        }
        if undisplayed {
            lazy.undisplayed.push(node);
        }
        lazy.style_queries |= uses_style_queries(&styles);
        if lazy.active
            && let Entry::Vacant(entry) = lazy.stash.entry(node)
        {
            entry.insert(element.borrow_data().map(|data| data.styles.clone()));
        }
        // SAFETY: no traversal runs while lazy resolution does, so nothing else holds this data.
        unsafe { element.ensure_data() }.styles = styles;
    }
    cache[&opaque_element(element.0.node())].clone()
}

fn new_document_style(
    inputs: DeviceInputs,
    device: Device,
    quirks: QuirksMode,
    html: bool,
    sheets_version: u32,
) -> Box<DocumentStyle> {
    let user_agent = &*USER_AGENT;

    let mut stylist = Stylist::new(device, selector_quirks_mode(quirks));
    let guard = user_agent.lock.read();
    for sheet in &user_agent.common {
        stylist.append_stylesheet(sheet.clone(), &guard);
    }
    if html {
        stylist.append_stylesheet(user_agent.html.clone(), &guard);
    }
    if quirks == QuirksMode::Quirks {
        stylist.append_stylesheet(user_agent.quirks.clone(), &guard);
    }
    Box::new(DocumentStyle {
        stylist,
        inputs,
        author: Vec::new(),
        author_sheets: Vec::new(),
        sheets_version: sheets_version.wrapping_sub(1),
        cache: UndisplayedStyleCache::default(),
        pseudos: FxHashMap::default(),
        lazy: Lazy::default(),
        pending: None,
        orphans: Vec::new(),
        traversed: false,
        key: None,
        prepared: None,
        revision: 0,
    })
}

fn forget_undisplayed_data(store: &Store, lazy: &mut Lazy) {
    for node in lazy.undisplayed.drain(..) {
        if let Some(element) = ElementRef::new(store, node) {
            // SAFETY: no traversal runs, and only lazy resolution created this data.
            unsafe { element.clear_data() };
        }
    }
}

fn unrefreshed(store: &Store, cache: &UndisplayedStyleCache, nodes: Vec<NodeId>) -> Vec<NodeId> {
    nodes
        .into_iter()
        .filter(|&node| {
            let entry = cache.get(&opaque_element(node));
            !store.is_connected(node)
                || ElementRef::new(store, node)
                    .and_then(|element| element.borrow_data()?.styles.primary.clone())
                    .is_none_or(|primary| entry.is_none_or(|entry| !Arc::ptr_eq(entry, &primary)))
        })
        .collect()
}

impl Tree {
    fn prepare_full_traversal(&mut self, document: NodeId, root: NodeId) -> bool {
        let full = self
            .styles
            .get(&document)
            .is_some_and(|style| !style.traversed)
            && ElementRef::new(&self.store, root)
                .is_some_and(|element| element.as_node_ref().traversal_parent().is_none());
        if full {
            self.refresh_inline_styles(document, root);
            self.clear_orphans(document);
        }
        full
    }

    fn refresh_inline_styles(&mut self, document: NodeId, root: NodeId) {
        let quirks = self.document(document).quirks_mode;
        let mut stack = vec![root];
        while let Some(node) = stack.pop() {
            if let Some(element) = self.element(node) {
                let shadow = element.shadow_root;
                self.refresh_inline_style(node, quirks);
                stack.extend(self.children(node));
                stack.extend(shadow.into_iter().flat_map(|root| self.children(root)));
            }
        }
    }

    fn prepared_key(&self, document: NodeId) -> [u32; 5] {
        let versions = self.store.versions(document);
        [
            versions.tree.get(),
            versions.attributes.get(),
            versions.owners.get(),
            versions.sheets.get(),
            FONT_VERSION.load(Relaxed),
        ]
    }

    pub(crate) fn author_font_faces(&mut self, document: NodeId) -> Vec<*const std::ffi::c_void> {
        self.prepare_styles(document);
        self.styles[&document]
            .stylist
            .iter_extra_data_origins()
            .filter(|(_, origin)| *origin == Origin::Author)
            .flat_map(|(data, _)| data.font_faces.iter())
            .map(|(rule, _)| rule.heap_ptr())
            .collect()
    }

    fn styles_still_clean(&self, document: NodeId, prepared: [u32; 5]) -> bool {
        self.styles.get(&document).is_some_and(|style| {
            style.traversed
                && style
                    .prepared
                    .is_some_and(|old| old[2..5] == prepared[2..5])
                && self.document(document).schemes_key
                    == Some(self.store.versions(document).meta.get())
                && !self.store.has_shadow_roots()
                && style.key.is_some_and(|old| old.fonts == prepared[4])
                && style.pending.as_ref().is_some_and(|pending| {
                    pending.expected == [prepared[0], prepared[1]] && !pending.has_lists()
                })
                && self
                    .document_element(document)
                    .and_then(|root| ElementRef::new(&self.store, root))
                    .is_some_and(|root| {
                        !root.has_dirty_descendants()
                            && root.borrow_data().is_some_and(|data| data.hint.is_empty())
                    })
        })
    }

    pub(crate) fn prepare_styles(&mut self, document: NodeId) {
        let prepared = self.prepared_key(document);
        if self
            .styles
            .get(&document)
            .is_some_and(|style| style.prepared == Some(prepared))
        {
            return;
        }
        if self.styles_still_clean(document, prepared) {
            if let Some(style) = self.styles.get_mut(&document) {
                style.key = Some(StyleKey {
                    tree: prepared[0],
                    attributes: prepared[1],
                    fonts: prepared[4],
                });
                style.prepared = Some(prepared);
            }
            return;
        }
        let key = StyleKey {
            tree: prepared[0],
            attributes: prepared[1],
            fonts: prepared[4],
        };
        let tracked = self.styles.get(&document).is_some_and(|style| {
            style.key.is_some_and(|old| old.fonts == key.fonts)
                && style
                    .pending
                    .as_ref()
                    .is_some_and(|pending| pending.expected == [key.tree, key.attributes])
        });
        self.refresh_color_schemes(document);
        let quirks = self.document(document).quirks_mode;
        let created = (!self.styles.contains_key(&document)).then(|| {
            (
                device_inputs(self.document(document)),
                make_device(self.document(document)),
            )
        });
        let html = !self.is_xml_document(document);
        let handles = self.collect_sheets(document);
        let sheets_version = self.store.versions(document).sheets.get();
        let sheets = self.scoped_sheets(&handles);
        let lock = self.store.style_lock.clone();
        let user_agent = &*USER_AGENT;
        let style = self.styles.entry(document).or_insert_with(|| {
            let (inputs, device) = created.expect("a new document style has a device");
            new_document_style(inputs, device, quirks, html, sheets_version)
        });
        let author_guard = lock.read();
        let sheets_changed = style.author != handles
            || style.sheets_version != sheets_version
            || style.author_sheets != sheets;
        if sheets_changed {
            for sheet in style.author_sheets.drain(..) {
                style.stylist.remove_stylesheet(sheet, &author_guard);
            }
            for sheet in sheets {
                style
                    .stylist
                    .append_stylesheet(sheet.clone(), &author_guard);
                style.author_sheets.push(sheet);
            }
            style.author = handles;
            style.sheets_version = sheets_version;
            style
                .stylist
                .force_stylesheet_origins_dirty(OriginSet::ORIGIN_AUTHOR);
        }
        let ua_guard = user_agent.lock.read();
        let guards = StylesheetGuards {
            author: &author_guard,
            ua_or_user: &ua_guard,
        };
        drop(style.stylist.flush(&guards));
        drop(ua_guard);
        drop(author_guard);
        let shadows_changed = self.prepare_shadow_styles(document);
        let style = self
            .styles
            .get_mut(&document)
            .expect("the document style was just created");
        if sheets_changed || shadows_changed || style.key != Some(key) {
            style.key = Some(key);
            self.restyle_changes(
                document,
                [key.tree, key.attributes],
                tracked && !sheets_changed && !shadows_changed,
            );
        }
        let prepared = self.prepared_key(document);
        if let Some(style) = self.styles.get_mut(&document) {
            style.prepared = Some(prepared);
        }
    }

    fn scoped_sheets(&self, handles: &[u32]) -> Vec<DocumentStyleSheet> {
        handles
            .iter()
            .filter_map(|&handle| {
                let record = self.sheet(handle)?;
                Some(DocumentStyleSheet(
                    record.sheet.0.clone(),
                    self.implicit_scope_root(record.owner),
                ))
            })
            .collect()
    }

    fn implicit_scope_root(&self, owner: Option<NodeId>) -> Option<ImplicitScopeRoot> {
        let Some(owner) = owner else {
            return Some(ImplicitScopeRoot::Constructed);
        };
        let parent = self.store.parent(owner)?;
        if self.store.is_shadow_root(parent) {
            return Some(ImplicitScopeRoot::ShadowHost(opaque_element(
                self.shadow_record(parent).host,
            )));
        }
        self.element(parent)?;
        let root = opaque_element(parent);
        Some(if self.store.is_shadow_root(self.root(parent)) {
            ImplicitScopeRoot::InShadowTree(root)
        } else {
            ImplicitScopeRoot::InLightTree(root)
        })
    }

    fn connected_shadow_roots(&self, document: NodeId) -> Vec<NodeId> {
        let mut roots: Vec<NodeId> = self
            .store
            .shadow_roots
            .iter()
            .filter_map(|record| {
                if self.store.get(record.host, Field::Kind) & Flags::TYPE == 0 {
                    return None;
                }
                let root = self.element(record.host)?.shadow_root?;
                (self.is_connected(record.host)
                    && self.owner_document(record.host) == document
                    && self.shadow_record(root).host == record.host)
                    .then_some(root)
            })
            .collect();
        roots.sort_unstable();
        roots.dedup();
        roots
    }

    fn prepare_shadow_styles(&mut self, document: NodeId) -> bool {
        let mut changed = false;
        let sheets_version = self.store.versions(document).sheets.get();
        for root in self.connected_shadow_roots(document) {
            let handles = self.collect_sheets(root);
            let sheets = self.scoped_sheets(&handles);
            let lock = self.store.style_lock.clone();
            let guard = lock.read();
            let custom_media = CustomMediaMap::default();
            let Some(style) = self.styles.get_mut(&document) else {
                continue;
            };
            let entry = self.store.shadow_styles.entry(root).or_default();
            if entry.sheets == sheets {
                if entry.version == sheets_version {
                    continue;
                }
                entry.styles.stylesheets.force_dirty();
            } else {
                for sheet in entry.sheets.drain(..) {
                    entry
                        .styles
                        .stylesheets
                        .remove_stylesheet(None, &custom_media, sheet, &guard);
                }
                for sheet in &sheets {
                    entry
                        .styles
                        .stylesheets
                        .append_stylesheet(sheet.clone(), &guard);
                }
                entry.sheets = sheets;
            }
            entry.version = sheets_version;
            drop(entry.styles.flush(&mut style.stylist, &guard));
            changed = true;
        }
        changed
    }

    pub(super) fn refresh_inline_style(&mut self, element: NodeId, quirks: QuirksMode) {
        let lock = self.store.style_lock.clone();
        let Some(record) = self.store.element(element) else {
            return;
        };
        let source = record
            .attribute(&ns!(), &local_name!("style"))
            .map(str::to_owned);
        let Some(source) = source else {
            self.store.element_mut(element).inline_style = None;
            return;
        };
        if record
            .inline_style
            .as_ref()
            .is_some_and(|(old, _)| *old == source)
        {
            return;
        }
        let block = parse_style_attribute(
            &source,
            &self.document_base(self.owner_document(element)),
            None,
            selector_quirks_mode(quirks),
            CssRuleType::Style,
        );
        self.store.element_mut(element).inline_style = Some((source, Arc::new(lock.wrap(block))));
    }

    pub(crate) fn resolve(
        &mut self,
        element: NodeId,
        refresh_ancestors: bool,
    ) -> Option<Arc<ComputedValues>> {
        self.element(element)?;
        let document = self.owner_document(element);
        self.prepare_styles(document);
        if let Some(cached) = self
            .styles
            .get(&document)
            .and_then(|style| style.cache.get(&opaque_element(element)))
        {
            return Some(cached.clone());
        }
        let quirks = self.document(document).quirks_mode;
        self.refresh_inline_style(element, quirks);
        if refresh_ancestors {
            let mut path = Vec::new();
            let mut current = NodeRef::new(&self.store, element).traversal_parent();
            while let Some(ancestor) = current {
                path.push(ancestor.0.node());
                current = ancestor.as_node_ref().traversal_parent();
            }
            for node in path {
                self.refresh_inline_style(node, quirks);
            }
        }
        let style = self.styles.get_mut(&document)?;
        if let Some(cached) = style.cache.get(&opaque_element(element)) {
            return Some(cached.clone());
        }
        let DocumentStyle {
            stylist,
            cache,
            pseudos,
            lazy,
            revision,
            ..
        } = &mut **style;
        let author = self.store.style_lock.read();
        let ua = USER_AGENT.lock.read();
        let snapshots = SnapshotMap::new();
        let shared = shared_context(stylist, &author, &ua, &snapshots);
        let target = ElementRef::new(&self.store, element)?;
        let depth = target.as_node_ref().depth();
        thread_state::enter(ThreadState::LAYOUT);
        let mut thread_local = ThreadLocalStyleContext::new();
        let mut context = StyleContext {
            shared: &shared,
            thread_local: &mut thread_local,
        };
        let cx = Cx {
            stylist,
            guards: &shared.guards,
            lock: &self.store.style_lock,
            document,
        };
        let primary = resolve_element(
            &mut context,
            cache,
            pseudos,
            lazy,
            &mut self.animations,
            &cx,
            target,
            depth,
        );
        *revision = revision.wrapping_add(1);
        drop(thread_local);
        thread_state::exit(ThreadState::LAYOUT);
        Some(primary)
    }

    pub(crate) fn ensure_fresh_styles(&mut self, document: NodeId) -> Option<(bool, u32)> {
        self.prepare_styles(document);
        self.styles
            .get(&document)
            .map(|style| (style.traversed, style.revision))
    }

    pub(crate) fn resolve_tree(
        &mut self,
        root: NodeId,
        children: impl for<'a> Fn(&'a Store, NodeId) -> crate::layout::LayoutChildren<'a>,
    ) -> Vec<(NodeId, Arc<ComputedValues>)> {
        let document = self.owner_document(root);
        self.prepare_styles(document);
        let full = self.prepare_full_traversal(document, root);
        let versions = self.style_versions(document);
        let shadows = self.store.has_shadow_roots();
        let Self {
            store,
            styles,
            animations,
            ..
        } = self;
        let store: &Store = store;
        let Some(style) = styles.get_mut(&document) else {
            return Vec::new();
        };
        let DocumentStyle {
            stylist,
            cache,
            pseudos,
            lazy,
            pending,
            traversed,
            revision,
            ..
        } = &mut **style;
        let author = store.style_lock.read();
        let ua = USER_AGENT.lock.read();
        let snapshots = SnapshotMap::new();
        let traversal = Restyle {
            shared: shared_context(stylist, &author, &ua, &snapshots),
            full: true,
            restyled: Mutex::default(),
            noted: Mutex::default(),
            style_queries: AtomicBool::new(false),
        };
        thread_state::enter(ThreadState::LAYOUT);
        if !full {
            forget_undisplayed_data(store, lazy);
        }
        if full && let Some(element) = ElementRef::new(store, root) {
            let mut earlier: Vec<NodeId> = pseudos.keys().copied().collect();
            earlier.append(&mut lazy.nodes);
            *lazy = Lazy::default();
            // SAFETY: no other code reads or writes style data while the traversal runs.
            unsafe { element.clear_data() };
            let token = Restyle::pre_traverse(element, &traversal.shared);
            if token.should_traverse() {
                traverse_dom(&traversal, token, None);
            }
            collect_traversed(cache, pseudos, element, animations);
            lazy.style_queries = traversal.style_queries.load(Relaxed);
            lazy.nodes = unrefreshed(store, cache, earlier);
            *traversed = true;
            *revision = revision.wrapping_add(1);
            lazy.active = true;
            *pending = PendingRestyle::arm(versions, traversal.shared.stylist, shadows);
        }
        let mut thread_local = ThreadLocalStyleContext::new();
        let mut context = StyleContext {
            shared: &traversal.shared,
            thread_local: &mut thread_local,
        };
        let cx = Cx {
            stylist: traversal.shared.stylist,
            guards: &traversal.shared.guards,
            lock: &store.style_lock,
            document,
        };
        let mut resolved = Vec::new();
        let mut stack = vec![root];
        while let Some(node) = stack.pop() {
            let Some(element) = ElementRef::new(store, node) else {
                continue;
            };
            let primary = if let Some(cached) = cache.get(&opaque_element(node)) {
                cached.clone()
            } else {
                let depth = element.as_node_ref().depth();
                resolve_element(
                    &mut context,
                    cache,
                    pseudos,
                    lazy,
                    animations,
                    &cx,
                    element,
                    depth,
                )
            };
            if primary.get_box().display.is_none() {
                continue;
            }
            resolved.push((node, primary));
            stack.extend(children(store, node).rev());
        }
        drop(thread_local);
        thread_state::exit(ThreadState::LAYOUT);
        resolved
    }

    pub(crate) fn generated_styles(&mut self, element: NodeId) -> [Option<Arc<ComputedValues>>; 2] {
        let document = self.owner_document(element);
        if let Some(style) = self.styles.get(&document) {
            if let Some(found) = style.pseudos.get(&element) {
                return [found[0].clone(), found[1].clone()];
            }
            if style.cache.contains_key(&opaque_element(element)) {
                return [None, None];
            }
        }
        let found = self.resolve(element, true).map_or([None, None], |primary| {
            [
                self.pseudo_style(element, PseudoElement::Before, &primary),
                self.pseudo_style(element, PseudoElement::After, &primary),
            ]
        });
        if let Some(style) = self.styles.get_mut(&document) {
            if found[0].is_some() || found[1].is_some() {
                let [before, after] = found.clone();
                style.pseudos.insert(element, [before, after, None, None]);
            }
            if style.lazy.active {
                style.lazy.nodes.push(element);
            }
        }
        found
    }
}
