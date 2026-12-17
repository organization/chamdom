use std::cell::UnsafeCell;
use std::fmt;
use std::hash::{Hash, Hasher};
use std::ptr::NonNull;
use std::sync::atomic::Ordering::Relaxed;

use app_units::Au;
use html5ever::{LocalName, Namespace, local_name, ns};
use selectors::matching::{
    ElementSelectorFlags, MatchingContext, MatchingForInvalidation, MatchingMode,
    NeedsSelectorFlags, QuirksMode as SelectorQuirksMode, SelectorCaches, VisitedHandlingMode,
};
use selectors::sink::Push;
use selectors::{Element, OpaqueElement};
use style::Atom;
use style::applicable_declarations::ApplicableDeclarationBlock;
use style::context::SharedStyleContext;
use style::data::{ElementDataMut, ElementDataRef, ElementDataWrapper};
use style::dom::{LayoutIterator, NodeInfo, OpaqueNode, TDocument, TElement, TNode, TShadowRoot};
use style::logical_geometry::WritingMode;
use style::properties::{Importance, PropertyDeclaration, PropertyDeclarationBlock};
use style::rule_tree::{CascadeLevel, CascadeOrigin};
use style::selector_parser::{
    AttrValue, Lang, NonTSPseudoClass, PseudoElement, extended_filtering,
};
use style::servo_arc::{Arc, ArcBorrow};
use style::shared_lock::{Locked, SharedRwLock};
use style::stylesheets::container_rule::ContainerScrollState;
use style::stylesheets::layer_rule::LayerOrder;
use style::stylist::CascadeData;
use style::values::specified::FontSize;
use style::values::specified::position::PositionTryFallbacksItem;
use style::values::{AtomIdent, GenericAtomIdent};
use style_dom::ElementState;

use super::setup::selector_quirks_mode;
use crate::cssom::push_hint;
use crate::layout::takes_size_containment;
use crate::select::{ElementRef, STATE_KNOWN};
use crate::tree::{Field, Flags, NodeId, NodeType, Store};

#[derive(Default)]
pub struct StyleSlot(UnsafeCell<Option<ElementDataWrapper>>);

impl StyleSlot {
    unsafe fn ensure(&self) -> ElementDataMut<'_> {
        // SAFETY: the caller is the style traversal, which owns this element while it runs.
        unsafe { &mut *self.0.get() }
            .get_or_insert_with(ElementDataWrapper::default)
            .borrow_mut()
    }

    unsafe fn clear(&self) {
        // SAFETY: the caller is the style traversal, which owns this element while it runs.
        unsafe { *self.0.get() = None };
    }

    pub(super) fn get(&self) -> Option<ElementDataRef<'_>> {
        // SAFETY: shared reads happen outside the traversal or on elements it already finished.
        unsafe { &*self.0.get() }
            .as_ref()
            .map(ElementDataWrapper::borrow)
    }

    unsafe fn get_mut(&self) -> Option<ElementDataMut<'_>> {
        // SAFETY: the caller is the style traversal, which owns this element while it runs.
        unsafe { &*self.0.get() }
            .as_ref()
            .map(ElementDataWrapper::borrow_mut)
    }
}

#[derive(Clone, Copy)]
pub struct NodeRef<'a> {
    store: &'a Store,
    pub(super) id: NodeId,
}

impl<'a> NodeRef<'a> {
    pub(super) fn new(store: &'a Store, id: NodeId) -> Self {
        Self { store, id }
    }

    fn with(self, id: Option<NodeId>) -> Option<Self> {
        id.map(|id| Self::new(self.store, id))
    }
}

impl PartialEq for NodeRef<'_> {
    fn eq(&self, other: &Self) -> bool {
        self.id == other.id
    }
}

impl Eq for NodeRef<'_> {}

impl Hash for NodeRef<'_> {
    fn hash<H: Hasher>(&self, state: &mut H) {
        self.id.hash(state);
    }
}

impl fmt::Debug for NodeRef<'_> {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "Node({})", self.id.get())
    }
}

impl NodeInfo for NodeRef<'_> {
    fn is_element(&self) -> bool {
        self.store.node_type(self.id) == NodeType::Element
    }

    fn is_text_node(&self) -> bool {
        matches!(
            self.store.node_type(self.id),
            NodeType::Text | NodeType::CDataSection
        )
    }
}

impl<'a> TDocument for NodeRef<'a> {
    type ConcreteNode = NodeRef<'a>;

    fn as_node(&self) -> Self::ConcreteNode {
        *self
    }

    fn is_html_document(&self) -> bool {
        !self.store.is_xml_document(self.id)
    }

    fn quirks_mode(&self) -> SelectorQuirksMode {
        selector_quirks_mode(self.store.document(self.id).quirks_mode)
    }

    fn shared_lock(&self) -> &SharedRwLock {
        &self.store.style_lock
    }
}

impl<'a> TShadowRoot for NodeRef<'a> {
    type ConcreteNode = NodeRef<'a>;

    fn as_node(&self) -> Self::ConcreteNode {
        *self
    }

    fn host(&self) -> ElementRef<'a> {
        NodeId::new(self.store.get(self.id, Field::Name))
            .and_then(|host| ElementRef::new(self.store, host))
            .expect("shadow roots have a host element")
    }

    fn style_data<'b>(&self) -> Option<&'b CascadeData>
    where
        Self: 'b,
    {
        self.store
            .shadow_styles
            .get(&self.id)
            .map(|style| &*style.styles.data)
    }
}

impl<'a> TNode for NodeRef<'a> {
    type ConcreteElement = ElementRef<'a>;
    type ConcreteDocument = NodeRef<'a>;
    type ConcreteShadowRoot = NodeRef<'a>;

    fn parent_node(&self) -> Option<Self> {
        self.with(self.store.parent(self.id))
    }

    fn first_child(&self) -> Option<Self> {
        self.with(self.store.first_child(self.id))
    }

    fn last_child(&self) -> Option<Self> {
        self.with(self.store.last_child(self.id))
    }

    fn prev_sibling(&self) -> Option<Self> {
        self.with(self.store.previous_sibling(self.id))
    }

    fn next_sibling(&self) -> Option<Self> {
        self.with(self.store.next_sibling(self.id))
    }

    fn owner_doc(&self) -> Self::ConcreteDocument {
        Self::new(self.store, self.store.owner_document(self.id))
    }

    fn is_in_document(&self) -> bool {
        self.store.is_connected(self.id)
    }

    fn traversal_parent(&self) -> Option<Self::ConcreteElement> {
        if let Some(slot) = self.store.assigned_slot(self.id) {
            return ElementRef::new(self.store, slot);
        }
        let parent = self.store.parent(self.id)?;
        if self.store.is_shadow_root(parent) {
            return Some(Self::new(self.store, parent).host());
        }
        ElementRef::new(self.store, parent)
    }

    fn opaque(&self) -> OpaqueNode {
        OpaqueNode(self.id.get() as usize)
    }

    fn debug_id(self) -> usize {
        self.id.get() as usize
    }

    fn as_element(&self) -> Option<Self::ConcreteElement> {
        ElementRef::new(self.store, self.id)
    }

    fn as_document(&self) -> Option<Self::ConcreteDocument> {
        (self.store.node_type(self.id) == NodeType::Document).then_some(*self)
    }

    fn as_shadow_root(&self) -> Option<Self::ConcreteShadowRoot> {
        self.store.is_shadow_root(self.id).then_some(*self)
    }
}

pub struct Children<'a> {
    store: &'a Store,
    nodes: std::vec::IntoIter<NodeId>,
}

impl<'a> Iterator for Children<'a> {
    type Item = NodeRef<'a>;

    fn next(&mut self) -> Option<Self::Item> {
        self.nodes.next().map(|id| NodeRef::new(self.store, id))
    }
}

impl<'a> ElementRef<'a> {
    pub(crate) fn as_node_ref(self) -> NodeRef<'a> {
        NodeRef::new(self.0.store(), self.0.node())
    }
}

pub(crate) fn opaque_element(node: NodeId) -> OpaqueElement {
    OpaqueElement::from_ptr(
        NonNull::new(node.get() as usize as *mut ()).expect("node ids are non-zero"),
    )
}

impl<'a> TElement for ElementRef<'a> {
    type ConcreteNode = NodeRef<'a>;
    type TraversalChildrenIterator = Children<'a>;

    fn as_node(&self) -> Self::ConcreteNode {
        self.as_node_ref()
    }

    fn traversal_children(&self) -> LayoutIterator<Self::TraversalChildrenIterator> {
        let store = self.0.store();
        let node = self.0.node();
        let mut nodes = if self.is_html_slot_element() {
            store.assigned_nodes(node)
        } else {
            Vec::new()
        };
        if nodes.is_empty() {
            nodes = store.children(self.0.shadow_root.unwrap_or(node)).collect();
        }
        LayoutIterator(Children {
            store,
            nodes: nodes.into_iter(),
        })
    }

    fn inheritance_parent(&self) -> Option<Self> {
        self.traversal_parent()
    }

    fn implemented_pseudo_element(&self) -> Option<PseudoElement> {
        self.is_select_picker().then_some(PseudoElement::Picker)
    }

    fn is_html_element(&self) -> bool {
        self.0.name.ns == ns!(html)
    }

    fn is_mathml_element(&self) -> bool {
        self.0.name.ns == ns!(mathml)
    }

    fn is_svg_element(&self) -> bool {
        self.0.name.ns == ns!(svg)
    }

    fn is_capability_element(&self) -> bool {
        self.0.name.ns == ns!(html)
            && matches!(
                &*self.0.name.local,
                "camera" | "geolocation" | "install" | "microphone" | "usermedia"
            )
    }

    fn style_attribute(&self) -> Option<ArcBorrow<'_, Locked<PropertyDeclarationBlock>>> {
        self.0
            .inline_style
            .as_ref()
            .map(|(_, block)| block.borrow_arc())
    }

    fn animation_rule(
        &self,
        _: &SharedStyleContext,
    ) -> Option<Arc<Locked<PropertyDeclarationBlock>>> {
        None
    }

    fn transition_rule(
        &self,
        _: &SharedStyleContext,
    ) -> Option<Arc<Locked<PropertyDeclarationBlock>>> {
        None
    }

    fn state(&self) -> ElementState {
        let raw = self.0.state.load(Relaxed);
        let mut state = ElementState::from_bits_truncate(raw);
        if raw & STATE_KNOWN == 0 {
            state.insert(ElementState::READONLY);
        }
        state.set(
            ElementState::DEFINED,
            self.0.store().flags(self.0.node()) & Flags::NOT_DEFINED == 0,
        );
        state.set(ElementState::UNVISITED, self.is_link());
        state.remove(
            ElementState::LTR
                | ElementState::RTL
                | ElementState::HEADING_LEVEL_BITS
                | ElementState::HAS_SLOTTED,
        );
        state.insert(self.direction_state() | self.heading_state() | self.has_slotted_state());
        if self.0.name.ns != ns!(html)
            || !matches!(
                self.0.name.local,
                local_name!("button")
                    | local_name!("details")
                    | local_name!("dialog")
                    | local_name!("fieldset")
                    | local_name!("input")
                    | local_name!("optgroup")
                    | local_name!("option")
                    | local_name!("select")
                    | local_name!("textarea")
            )
        {
            return state;
        }
        let mut caches = SelectorCaches::default();
        let mut context = MatchingContext::new(
            MatchingMode::Normal,
            None,
            &mut caches,
            SelectorQuirksMode::NoQuirks,
            NeedsSelectorFlags::No,
            MatchingForInvalidation::No,
        );
        for pseudo_class in [
            NonTSPseudoClass::Checked,
            NonTSPseudoClass::Disabled,
            NonTSPseudoClass::Enabled,
            NonTSPseudoClass::Open,
            NonTSPseudoClass::Optional,
            NonTSPseudoClass::Required,
        ] {
            state.set(
                pseudo_class.state_flag(),
                self.match_non_ts_pseudo_class(&pseudo_class, &mut context),
            );
        }
        state
    }

    fn has_part_attr(&self) -> bool {
        self.0.attribute(&ns!(), &local_name!("part")).is_some()
    }

    fn exports_any_part(&self) -> bool {
        self.0
            .attribute(&ns!(), &local_name!("exportparts"))
            .is_some()
    }

    fn each_part<F: FnMut(&AtomIdent)>(&self, mut callback: F) {
        for part in self.parts() {
            callback(&AtomIdent::from(part));
        }
    }

    fn each_exported_part<F: FnMut(&AtomIdent)>(&self, name: &AtomIdent, mut callback: F) {
        for (inner, outer) in self.exported_parts() {
            if *name.0 == *inner {
                callback(&AtomIdent::from(outer));
            }
        }
    }

    fn id(&self) -> Option<&Atom> {
        self.0.id()
    }

    fn each_class<F: FnMut(&AtomIdent)>(&self, mut callback: F) {
        for class in self.0.classes() {
            callback(AtomIdent::cast(class));
        }
    }

    fn each_custom_state<F: FnMut(&AtomIdent)>(&self, mut callback: F) {
        for state in &self.0.custom_states {
            callback(AtomIdent::cast(state));
        }
    }

    fn each_attr_name<F: FnMut(&style::LocalName)>(&self, mut callback: F) {
        for attribute in &self.0.attributes {
            callback(&GenericAtomIdent(attribute.name.local.clone()));
        }
    }

    fn has_dirty_descendants(&self) -> bool {
        self.0.dirty_descendants.load(Relaxed)
    }

    fn has_snapshot(&self) -> bool {
        self.0.has_snapshot.load(Relaxed)
    }

    fn handled_snapshot(&self) -> bool {
        self.0.handled_snapshot.load(Relaxed)
    }

    unsafe fn set_handled_snapshot(&self) {
        self.0.handled_snapshot.store(true, Relaxed);
    }

    unsafe fn set_dirty_descendants(&self) {
        self.0.dirty_descendants.store(true, Relaxed);
    }

    unsafe fn unset_dirty_descendants(&self) {
        self.0.dirty_descendants.store(false, Relaxed);
    }

    fn store_children_to_process(&self, _: isize) {
        unreachable!("the style traversal has no postorder step")
    }

    fn did_process_child(&self) -> isize {
        unreachable!("the style traversal has no postorder step")
    }

    unsafe fn ensure_data(&self) -> ElementDataMut<'_> {
        // SAFETY: Stylo calls this from the traversal that owns this element.
        unsafe { self.0.style.ensure() }
    }

    unsafe fn clear_data(&self) {
        // SAFETY: Stylo calls this from the traversal that owns this element.
        unsafe { self.0.style.clear() }
    }

    fn has_data(&self) -> bool {
        self.0.style.get().is_some()
    }

    fn borrow_data(&self) -> Option<ElementDataRef<'_>> {
        self.0.style.get()
    }

    fn mutate_data(&self) -> Option<ElementDataMut<'_>> {
        // SAFETY: Stylo only mutates the data of elements its traversal owns.
        unsafe { self.0.style.get_mut() }
    }

    fn skip_item_display_fixup(&self) -> bool {
        false
    }

    fn is_drawable_canvas(&self) -> bool {
        self.0.name.ns == ns!(html)
            && self.0.name.local == local_name!("canvas")
            && crate::tree::is_drawable_content(self.0.attribute(&ns!(), &local_name!("content")))
    }

    fn is_drawable_element(&self) -> bool {
        if !self
            .0
            .attributes
            .iter()
            .any(|attribute| attribute.name.ns == ns!() && &*attribute.name.local == "drawable")
        {
            return false;
        }
        let mut current = self.traversal_parent();
        while let Some(ancestor) = current {
            if ancestor.0.name.ns == ns!(html) && ancestor.0.name.local == local_name!("canvas") {
                return ancestor.is_drawable_canvas();
            }
            current = ancestor.traversal_parent();
        }
        false
    }

    fn set_may_have_animations(&self) {}

    fn may_have_animations(&self) -> bool {
        false
    }

    fn has_animations(&self, _: &SharedStyleContext) -> bool {
        false
    }

    fn has_css_animations(&self, _: &SharedStyleContext, _: Option<PseudoElement>) -> bool {
        false
    }

    fn has_css_transitions(&self, _: &SharedStyleContext, _: Option<PseudoElement>) -> bool {
        false
    }

    fn shadow_root(&self) -> Option<NodeRef<'a>> {
        self.0
            .shadow_root
            .map(|root| NodeRef::new(self.0.store(), root))
    }

    fn containing_shadow(&self) -> Option<NodeRef<'a>> {
        let store = self.0.store();
        if store.shadow_roots.is_empty() {
            return None;
        }
        let root = store.root(self.0.node());
        store
            .is_shadow_root(root)
            .then(|| NodeRef::new(store, root))
    }

    fn lang_attr(&self) -> Option<AttrValue> {
        self.0
            .attribute(&ns!(xml), &local_name!("lang"))
            .or_else(|| {
                (self.0.name.ns == ns!(html) || self.0.name.ns == ns!(svg))
                    .then(|| self.0.attribute(&ns!(), &local_name!("lang")))
                    .flatten()
            })
            .map(AttrValue::from)
    }

    fn match_element_lang(&self, override_lang: Option<Option<AttrValue>>, value: &Lang) -> bool {
        match override_lang {
            Some(language) => {
                extended_filtering(language.as_ref().map_or("", |language| language), value)
            }
            None => extended_filtering(self.language().unwrap_or_default(), value),
        }
    }

    fn is_html_document_body_element(&self) -> bool {
        let store = self.0.store();
        self.0.name.ns == ns!(html)
            && self.0.name.local == local_name!("body")
            && store.parent(self.0.node()).is_some_and(|parent| {
                store
                    .parent(parent)
                    .is_some_and(|root| store.node_type(root) == NodeType::Document)
            })
    }

    fn synthesize_presentational_hints_for_legacy_attributes<
        V: Push<ApplicableDeclarationBlock>,
    >(
        &self,
        _: VisitedHandlingMode,
        hints: &mut V,
    ) {
        let record = self.0;
        let mut block = PropertyDeclarationBlock::new();
        if record.name.ns == ns!(html) {
            if record.name.local == local_name!("font")
                && let Some(size) = record
                    .attribute(&ns!(), &local_name!("size"))
                    .and_then(legacy_font_size)
            {
                block.push(
                    PropertyDeclaration::FontSize(FontSize::from_html_size(size)),
                    Importance::Normal,
                );
            }
            let dimensions = match record.name.local {
                local_name!("img")
                | local_name!("iframe")
                | local_name!("embed")
                | local_name!("object")
                | local_name!("video") => true,
                local_name!("input") => record
                    .attribute(&ns!(), &local_name!("type"))
                    .is_some_and(|kind| kind.eq_ignore_ascii_case("image")),
                _ => false,
            };
            if dimensions {
                for name in [local_name!("width"), local_name!("height")] {
                    if let Some(value) = record.attribute(&ns!(), &name).and_then(dimension_value) {
                        push_hint(&mut block, &name, &value, false);
                    }
                }
            }
        } else if record.name.ns == ns!(svg) {
            for attribute in &record.attributes {
                if attribute.name.ns == ns!()
                    && svg_presentation(&record.name.local, &attribute.name.local)
                {
                    push_hint(&mut block, &attribute.name.local, &attribute.value, true);
                }
            }
        }
        if block.declarations().is_empty() {
            return;
        }
        hints.push(ApplicableDeclarationBlock::from_declarations(
            Arc::new(record.store().style_lock.wrap(block)),
            CascadeLevel::new(CascadeOrigin::PresHints),
            LayerOrder::root(),
        ));
    }

    fn local_name(&self) -> &LocalName {
        &self.0.name.local
    }

    fn namespace(&self) -> &Namespace {
        &self.0.name.ns
    }

    fn query_container_size(
        &self,
        display: &style::values::computed::Display,
    ) -> euclid::default::Size2D<Option<Au>> {
        let store = self.0.store();
        let node = self.0.node();
        let size = takes_size_containment(*display)
            .then(|| {
                store
                    .container_sizes
                    .get(&store.owner_document(node))?
                    .get(&node)
            })
            .flatten();
        euclid::default::Size2D::new(
            size.map(|size| Au::from_f32_px(size[0])),
            size.map(|size| Au::from_f32_px(size[1])),
        )
    }

    fn query_anchored_fallback(&self) -> (WritingMode, Option<PositionTryFallbacksItem>) {
        let store = self.0.store();
        let node = self.0.node();
        store
            .container_fallbacks
            .get(&store.owner_document(node))
            .and_then(|fallbacks| fallbacks.get(&node))
            .cloned()
            .unwrap_or((WritingMode::empty(), None))
    }

    fn query_scroll_state(&self) -> ContainerScrollState {
        let store = self.0.store();
        let node = self.0.node();
        store
            .container_scroll_states
            .get(&store.owner_document(node))
            .and_then(|states| states.get(&node))
            .copied()
            .unwrap_or_default()
    }

    fn has_selector_flags(&self, flags: ElementSelectorFlags) -> bool {
        self.0.selector_flags.load(Relaxed) & flags.bits() == flags.bits()
    }

    fn relative_selector_search_direction(&self) -> ElementSelectorFlags {
        ElementSelectorFlags::from_bits_retain(self.0.selector_flags.load(Relaxed))
            & ElementSelectorFlags::RELATIVE_SELECTOR_SEARCH_DIRECTION_ANCESTOR_SIBLING
    }

    fn get_attr(&self, name: &style::LocalName, namespace: &style::Namespace) -> Option<String> {
        if namespace.0.is_empty()
            && self.is_html_element_in_html_document()
            && crate::simd::has_ascii_uppercase(name.0.as_bytes())
        {
            return self
                .0
                .attribute(&namespace.0, &name.0.to_ascii_lowercase())
                .map(str::to_owned);
        }
        self.0.attribute(&namespace.0, &name.0).map(str::to_owned)
    }
}

const SVG_PRESENTATION: &[&str] = &[
    "alignment-baseline",
    "baseline-shift",
    "clip-path",
    "clip-rule",
    "color",
    "color-interpolation",
    "color-interpolation-filters",
    "cursor",
    "direction",
    "display",
    "dominant-baseline",
    "fill",
    "fill-opacity",
    "fill-rule",
    "filter",
    "flood-color",
    "flood-opacity",
    "font-family",
    "font-size",
    "font-size-adjust",
    "font-stretch",
    "font-style",
    "font-variant",
    "font-weight",
    "image-rendering",
    "letter-spacing",
    "lighting-color",
    "marker-end",
    "marker-mid",
    "marker-start",
    "mask",
    "mask-type",
    "opacity",
    "overflow",
    "paint-order",
    "pointer-events",
    "shape-rendering",
    "stop-color",
    "stop-opacity",
    "stroke",
    "stroke-dasharray",
    "stroke-dashoffset",
    "stroke-linecap",
    "stroke-linejoin",
    "stroke-miterlimit",
    "stroke-opacity",
    "stroke-width",
    "text-anchor",
    "text-decoration",
    "text-overflow",
    "text-rendering",
    "transform-origin",
    "unicode-bidi",
    "vector-effect",
    "visibility",
    "white-space",
    "word-spacing",
    "writing-mode",
];

fn svg_presentation(element: &LocalName, attribute: &LocalName) -> bool {
    let positioned = matches!(
        &**element,
        "rect"
            | "image"
            | "foreignObject"
            | "svg"
            | "use"
            | "symbol"
            | "pattern"
            | "mask"
            | "filter"
    );
    match &**attribute {
        "x" | "y" | "width" | "height" => positioned,
        "cx" | "cy" => matches!(&**element, "circle" | "ellipse"),
        "r" => &**element == "circle",
        "rx" | "ry" => matches!(&**element, "rect" | "ellipse"),
        "d" => &**element == "path",
        name => SVG_PRESENTATION.contains(&name),
    }
}

fn dimension_value(value: &str) -> Option<String> {
    let value = value.trim_start_matches(['\t', '\n', '\x0c', '\r', ' ']);
    let digits =
        |text: &str| text.len() - text.trim_start_matches(|c: char| c.is_ascii_digit()).len();
    let mut end = digits(value);
    if end == 0 {
        return None;
    }
    if let Some(fraction) = value[end..].strip_prefix('.') {
        let length = digits(fraction);
        if length > 0 {
            end += 1 + length;
        }
    }
    let number = &value[..end];
    Some(if value[end..].starts_with('%') {
        format!("{number}%")
    } else {
        format!("{number}px")
    })
}

fn legacy_font_size(value: &str) -> Option<u8> {
    let value = value.trim_start_matches(|c: char| c.is_ascii_whitespace());
    let (sign, digits) = match value.as_bytes().first()? {
        b'+' => (1, &value[1..]),
        b'-' => (-1, &value[1..]),
        _ => (0, value),
    };
    let end = digits
        .find(|c: char| !c.is_ascii_digit())
        .unwrap_or(digits.len());
    if end == 0 {
        return None;
    }
    let number = digits[..end].parse::<i64>().unwrap_or(i64::MAX);
    let size = match sign {
        1 => 3i64.saturating_add(number),
        -1 => 3i64.saturating_sub(number),
        _ => number,
    };
    u8::try_from(size.clamp(1, 7)).ok()
}
