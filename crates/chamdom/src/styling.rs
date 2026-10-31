use std::cell::UnsafeCell;
use std::collections::HashMap;
use std::fmt;
use std::hash::{Hash, Hasher};
use std::ptr::NonNull;
use std::sync::atomic::Ordering::Relaxed;
use std::sync::{LazyLock, Once};

use app_units::Au;
use euclid::{Scale, Size2D};
use html5ever::{LocalName, Namespace, local_name, ns};
use selectors::matching::{
    ElementSelectorFlags, MatchingContext, MatchingForInvalidation, MatchingMode,
    NeedsSelectorFlags, QuirksMode as SelectorQuirksMode, SelectorCaches, VisitedHandlingMode,
};
use selectors::parser::{Combinator, Component, ParseRelative};
use selectors::sink::Push;
use selectors::{Element, OpaqueElement, SelectorList};
use style::Atom;
use style::animation::DocumentAnimationSet;
use style::applicable_declarations::ApplicableDeclarationBlock;
use style::author_styles::AuthorStyles;
use style::computed_value_flags::ComputedValueFlags;
use style::context::{
    RegisteredSpeculativePainter, RegisteredSpeculativePainters, SharedStyleContext, StyleContext,
    ThreadLocalStyleContext,
};
use style::custom_properties::AttrTaint;
use style::data::{ElementData, ElementDataMut, ElementDataRef, ElementDataWrapper, ElementStyles};
use style::device::Device;
use style::device::servo::{FontMetricsProvider, MediaData};
use style::dom::{LayoutIterator, NodeInfo, OpaqueNode, TDocument, TElement, TNode, TShadowRoot};
use style::driver::traverse_dom;
use style::font_face::{FontFaceSourceFormatKeyword, FontFaceSourceTechFlags};
use style::font_metrics::FontMetrics;
use style::global_style_data::GLOBAL_STYLE_DATA;
use style::logical_geometry::WritingMode;
use style::media_queries::{MediaList, MediaType};
use style::parser::{Parse, ParserContext};
use style::properties::StyleBuilder;
use style::properties::style_structs::Font;
use style::properties::{
    ComputedValues, Importance, LonghandId, PropertyDeclaration, PropertyDeclarationBlock,
    PropertyDeclarationId, PropertyId, parse_style_attribute,
};
use style::queries::values::PrefersColorScheme;
use style::rule_tree::{CascadeLevel, CascadeOrigin};
use style::selector_parser::{
    AttrValue, Lang, NonTSPseudoClass, PseudoElement, SelectorParser, SnapshotMap,
    extended_filtering,
};
use style::servo::media_features::{PointerCapabilities, PrefersContrast};
use style::servo_arc::{Arc, ArcBorrow};
use style::shared_lock::{Locked, SharedRwLock, StylesheetGuards};
use style::style_resolver::{PseudoElementResolution, StyleResolverForElement};
use style::stylesheets::container_rule::ContainerScrollState;
use style::stylesheets::layer_rule::LayerOrder;
use style::stylesheets::scope_rule::ImplicitScopeRoot;
use style::stylesheets::{
    AllowImportRules, CssRuleType, CustomMediaMap, DocumentStyleSheet, Namespaces, Origin,
    OriginSet, Stylesheet,
};
use style::stylist::{CascadeData, RuleInclusion, Stylist};
use style::thread_state::{self, ThreadState};
use style::traversal::{DomTraversal, UndisplayedStyleCache, recalc_style_at};
use style::traversal_flags::TraversalFlags;
use style::values::computed::font::{GenericFontFamily, QueryFontMetricsFlags};
use style::values::computed::{CSSPixelLength, Length};
use style::values::specified::FontSize;
use style::values::specified::color::{ColorScheme, ColorSchemeFlags};
use style::values::specified::position::PositionTryFallbacksItem;
use style::values::{AtomIdent, GenericAtomIdent, resolved};
use style_dom::ElementState;
use style_traits::ParsingMode;

use crate::animation::{Animations, Cx, recascade};
use crate::cssom::push_hint;
use crate::layout::{FONT_VERSION, font_metrics, takes_size_containment};
use crate::select::{ElementRef, STATE_KNOWN, URL_DATA};
use crate::tree::{
    DocumentRecord, Field, Flags, Header, NodeId, NodeType, Preferences, QuirksMode, Store, Tree,
};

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

    fn get(&self) -> Option<ElementDataRef<'_>> {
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
    id: NodeId,
}

impl<'a> NodeRef<'a> {
    fn new(store: &'a Store, id: NodeId) -> Self {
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
        let mut state = ElementState::from_bits_truncate(self.0.state.load(Relaxed));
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
        false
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
        ElementSelectorFlags::empty()
    }

    fn get_attr(&self, name: &style::LocalName, namespace: &style::Namespace) -> Option<String> {
        if namespace.0.is_empty() && self.is_html_element_in_html_document() {
            return self
                .0
                .attribute(&namespace.0, &name.0.to_ascii_lowercase())
                .map(str::to_owned);
        }
        self.0.attribute(&namespace.0, &name.0).map(str::to_owned)
    }
}

/// <https://html.spec.whatwg.org/multipage/#rules-for-parsing-a-legacy-font-size>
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

#[derive(Debug)]
struct DocumentFontMetrics(u32);

impl FontMetricsProvider for DocumentFontMetrics {
    fn query_font_metrics(
        &self,
        vertical: bool,
        font: &Font,
        size: CSSPixelLength,
        _: QueryFontMetricsFlags,
    ) -> FontMetrics {
        let Some(metrics) = font_metrics(self.0, font, size.px(), vertical) else {
            return FontMetrics {
                ascent: size * 0.8,
                ..FontMetrics::default()
            };
        };
        FontMetrics {
            x_height: metrics.x_height.map(Length::new),
            zero_advance_measure: metrics.zero_advance.map(Length::new),
            cap_height: metrics.cap_height.map(Length::new),
            ic_width: metrics.ic_advance.map(Length::new),
            ascent: Length::new(metrics.ascent),
            ..FontMetrics::default()
        }
    }

    fn normal_line_height(&self, font: &Font, size: CSSPixelLength) -> CSSPixelLength {
        font_metrics(self.0, font, size.px(), false)
            .map_or(size * 1.2, |metrics| Length::new(metrics.line_height))
    }

    fn base_size_for_generic(&self, generic: GenericFontFamily) -> Length {
        Length::new(if generic == GenericFontFamily::Monospace {
            13.0
        } else {
            16.0
        })
    }
}

struct NoPainters;

impl RegisteredSpeculativePainters for NoPainters {
    fn get(&self, _: &Atom) -> Option<&dyn RegisteredSpeculativePainter> {
        None
    }
}

struct UserAgentSheets {
    lock: SharedRwLock,
    common: Vec<DocumentStyleSheet>,
    html: DocumentStyleSheet,
    quirks: DocumentStyleSheet,
}

fn parse_sheet(
    css: &str,
    origin: Origin,
    lock: &SharedRwLock,
    quirks: QuirksMode,
) -> DocumentStyleSheet {
    DocumentStyleSheet(
        Arc::new(Stylesheet::from_str(
            css,
            URL_DATA.clone(),
            origin,
            Arc::new(lock.wrap(MediaList::empty())),
            lock.clone(),
            None,
            None,
            selector_quirks_mode(quirks),
            AllowImportRules::Yes,
        )),
        None,
    )
}

static USER_AGENT: LazyLock<UserAgentSheets> = LazyLock::new(|| {
    let lock = SharedRwLock::read_only();
    let sheet = |css| parse_sheet(css, Origin::UserAgent, &lock, QuirksMode::NoQuirks);
    UserAgentSheets {
        common: vec![
            sheet(include_str!("../css/user-agent.css")),
            sheet(include_str!("../css/servo.css")),
            sheet(include_str!("../css/presentational-hints.css")),
        ],
        html: sheet(include_str!("../css/html-mode.css")),
        quirks: sheet(include_str!("../css/quirks-mode.css")),
        lock,
    }
});

static PREFERENCES: Once = Once::new();

#[allow(clippy::too_many_lines)]
pub(crate) fn enable_preferences() {
    PREFERENCES.call_once(|| {
        style_config::set_pref!("layout.css.grid-template-subgrid-value.enabled", true);
        style_config::set_pref!("layout.css.anchor-positioning.enabled", true);
        style_config::set_pref!("layout.css.font-palette.enabled", true);
        style_config::set_pref!("layout.css.font-tech.enabled", true);
        style_config::set_pref!(
            "layout.css.supported-font-formats",
            [
                FontFaceSourceFormatKeyword::Collection,
                FontFaceSourceFormatKeyword::Opentype,
                FontFaceSourceFormatKeyword::Truetype,
                FontFaceSourceFormatKeyword::Woff,
            ]
            .into_iter()
            .fold(0, |formats, format| formats | 1 << format as u8)
        );
        style_config::set_pref!(
            "layout.css.supported-font-techs",
            i32::from(FontFaceSourceTechFlags::FEATURES_OPENTYPE.bits())
        );
        style_config::set_pref!("layout.css.light-dark.images.enabled", true);
        style_config::set_pref!("layout.css.has-selector.enabled", true);
        style_config::set_pref!("layout.css.nth-child-of.enabled", true);
        style_config::set_pref!("layout.css.class-prefix-selector.enabled", true);
        style_config::set_pref!("layout.css.has-slotted-argument.enabled", true);
        style_config::set_pref!("layout.css.host-context.enabled", true);
        style_config::set_pref!("layout.css.at-scope.enabled", true);
        style_config::set_pref!("layout.css.starting-style-at-rules.enabled", true);
        style_config::set_pref!("layout.css.properties-and-values.enabled", true);
        style_config::set_pref!("layout.css.style-queries.enabled", true);
        style_config::set_pref!("layout.css.custom-media.enabled", true);
        style_config::set_pref!("layout.css.revert-rule.enabled", true);
        style_config::set_pref!("layout.css.stretch-size-keyword.enabled", true);
        style_config::set_pref!("layout.css.fit-content-function.enabled", true);
        style_config::set_pref!("layout.css.container-queries.enabled", true);
        style_config::set_pref!("layout.css.page-rule.enabled", true);
        style_config::set_pref!("layout.css.writing-mode.enabled", true);
        style_config::set_pref!("dom.select.customizable_select.enabled", true);
        style_config::set_pref!("dom.viewTransitions.cross-document.enabled", true);
        style_config::set_pref!("layout.css.appearance-base.enabled", true);
        style_config::set_pref!("layout.css.appearance.enabled", true);
        style_config::set_pref!("layout.css.backdrop-filter.enabled", true);
        style_config::set_pref!("layout.css.background-clip.border-area.enabled", true);
        style_config::set_pref!("layout.css.basic-shape-shape.enabled", true);
        style_config::set_pref!("layout.css.columns.enabled", true);
        style_config::set_pref!("layout.css.contain.enabled", true);
        style_config::set_pref!("layout.css.content.alt-text.enabled", true);
        style_config::set_pref!("layout.css.corner-shape.enabled", true);
        style_config::set_pref!("layout.css.counter-style-rule.enabled", true);
        style_config::set_pref!("layout.css.counters.enabled", true);
        style_config::set_pref!("layout.css.cross-fade.enabled", true);
        style_config::set_pref!("layout.css.display-animations.enabled", true);
        style_config::set_pref!("layout.css.display-grid-lanes.enabled", true);
        style_config::set_pref!("layout.css.dominant-baseline.enabled", true);
        style_config::set_pref!("layout.css.ellipse-corners.enabled", true);
        style_config::set_pref!("layout.css.first-line.enabled", true);
        style_config::set_pref!("layout.css.flexbox-balance.enabled", true);
        style_config::set_pref!("layout.css.font-size-adjust.enabled", true);
        style_config::set_pref!("layout.css.font-synthesis.enabled", true);
        style_config::set_pref!("layout.css.font-variant-caps.all-values.enabled", true);
        style_config::set_pref!("layout.css.font-variant-emoji.enabled", true);
        style_config::set_pref!("layout.css.font-variations.enabled", true);
        style_config::set_pref!("layout.css.forced-color-adjust.enabled", true);
        style_config::set_pref!("layout.css.hyphens.enabled", true);
        style_config::set_pref!("layout.css.initial-letter.enabled", true);
        style_config::set_pref!("layout.css.interest-invokers.enabled", true);
        style_config::set_pref!("layout.css.line-clamp.enabled", true);
        style_config::set_pref!("layout.css.margin-rules.enabled", true);
        style_config::set_pref!("layout.css.masking.enabled", true);
        style_config::set_pref!("layout.css.math-properties.enabled", true);
        style_config::set_pref!("layout.css.motion-path-url.enabled", true);
        style_config::set_pref!("layout.css.motion-path.enabled", true);
        style_config::set_pref!("layout.css.overscroll-behavior.enabled", true);
        style_config::set_pref!("layout.css.ruby.enabled", true);
        style_config::set_pref!("layout.css.scroll-behavior.enabled", true);
        style_config::set_pref!("layout.css.scroll-driven-animations.enabled", true);
        style_config::set_pref!("layout.css.scroll-state.enabled", true);
        style_config::set_pref!("layout.css.scrollbar-styling.enabled", true);
        style_config::set_pref!("layout.css.text-autospace.enabled", true);
        style_config::set_pref!("layout.css.block-step.enabled", true);
        style_config::set_pref!("layout.css.text-box.enabled", true);
        style_config::set_pref!("layout.css.text-combine-upright.enabled", true);
        style_config::set_pref!("layout.css.text-decoration-inset-percentage.enabled", true);
        style_config::set_pref!("layout.css.text-decoration-inset.enabled", true);
        style_config::set_pref!("layout.css.text-emphasis.enabled", true);
        style_config::set_pref!("layout.css.text-indent-keywords.enabled", true);
        style_config::set_pref!("layout.css.text-overflow.enabled", true);
        style_config::set_pref!("layout.css.text-underline.enabled", true);
        style_config::set_pref!("layout.css.text-wrap-style.balance.enabled", true);
        style_config::set_pref!("layout.css.text-wrap-style.pretty.enabled", true);
        style_config::set_pref!("layout.css.tree-counting-functions.enabled", true);
        style_config::set_pref!("layout.css.view-transitions.enabled", true);
        style_config::set_pref!(
            "layout.css.white-space-collapse.preserve-spaces.enabled",
            true
        );
        style_config::set_pref!("layout.css.word-break.break-word.enabled", true);
        style_config::set_pref!("layout.css.writing-mode.sideways.enabled", true);
        style_config::set_pref!("layout.css.writing-mode.text-orientation.enabled", true);
        style_config::set_pref!("layout.css.scroll-snap.enabled", true);
        style_config::set_pref!("layout.css.break.enabled", true);
        style_config::set_pref!("layout.css.accent-color.enabled", true);
        style_config::set_pref!("layout.css.resize.enabled", true);
        style_config::set_pref!("layout.css.shapes.enabled", true);
        style_config::set_pref!("layout.css.transform-box.enabled", true);
        style_config::set_pref!("layout.css.svg-properties.enabled", true);
        style_config::set_pref!("layout.css.print-color-adjust.enabled", true);
        style_config::set_pref!("layout.css.overflow-anchor.enabled", true);
        style_config::set_pref!("layout.css.image-orientation.enabled", true);
        style_config::set_pref!("layout.css.margin-trim.enabled", true);
        style_config::set_pref!("layout.css.field-sizing.enabled", true);
        style_config::set_pref!("layout.css.webkit-box-orient.enabled", true);
        style_config::set_pref!("layout.css.webkit-text-stroke.enabled", true);
        style_config::set_pref!("layout.css.gap-decorations.enabled", true);
    });
}

const fn selector_quirks_mode(mode: QuirksMode) -> SelectorQuirksMode {
    match mode {
        QuirksMode::NoQuirks => SelectorQuirksMode::NoQuirks,
        QuirksMode::LimitedQuirks => SelectorQuirksMode::LimitedQuirks,
        QuirksMode::Quirks => SelectorQuirksMode::Quirks,
    }
}

#[derive(Clone, Copy, PartialEq, Eq)]
struct StyleKey {
    tree: u32,
    attributes: u32,
    fonts: u32,
}

pub fn parse_pseudo(text: &str) -> Option<PseudoElement> {
    if !text.starts_with(':') {
        return None;
    }
    let mut tokens = cssparser::Parser::new(text);
    let mut trailing_space = false;
    while let Ok(token) = tokens.next_including_whitespace() {
        trailing_space = matches!(token, cssparser::Token::WhiteSpace(_));
    }
    if trailing_space {
        return None;
    }
    enable_preferences();
    let namespaces = Namespaces::default();
    let parser = SelectorParser {
        stylesheet_origin: Origin::Author,
        namespaces: &namespaces,
        url_data: &URL_DATA,
        for_supports_rule: false,
    };
    let list = cssparser::Parser::new(text)
        .parse_entirely(|input| SelectorList::parse(&parser, input, ParseRelative::No))
        .ok()?;
    let [selector] = list.slice() else {
        return None;
    };
    let mut pseudo = None;
    for component in selector.iter_raw_match_order() {
        match component {
            Component::PseudoElement(found) if pseudo.is_none() => pseudo = Some(*found),
            Component::Combinator(Combinator::PseudoElement) => {}
            _ => return None,
        }
    }
    pseudo.filter(|pseudo| {
        pseudo.names_one_element() && !matches!(pseudo, PseudoElement::UnknownWebkit(..))
    })
}

pub fn pseudo_element_name(text: &str) -> Option<String> {
    parse_pseudo(text).map(|pseudo| cssparser::ToCss::to_css_string(&pseudo))
}

#[derive(Default)]
pub(crate) struct ShadowStyle {
    styles: AuthorStyles<DocumentStyleSheet>,
    sheets: Vec<DocumentStyleSheet>,
    version: u32,
}

type DeviceInputs = ((f32, f32), (f32, f32), Preferences, u8, u32);

fn device_inputs(record: &DocumentRecord) -> DeviceInputs {
    let viewport = record.viewport.unwrap_or(DEFAULT_VIEWPORT);
    (
        viewport,
        record.screen.unwrap_or(viewport),
        record.preferences,
        record.page_color_schemes,
        record.fonts,
    )
}

fn parse_color_scheme(text: &str) -> Option<ColorScheme> {
    let context = ParserContext::new(
        Origin::Author,
        &URL_DATA,
        Some(CssRuleType::Style),
        ParsingMode::DEFAULT,
        selectors::matching::QuirksMode::NoQuirks,
        std::borrow::Cow::default(),
        None,
        None,
        AttrTaint::default(),
    );
    cssparser::Parser::new(text)
        .parse_entirely(|parser| ColorScheme::parse(&context, parser))
        .ok()
}

pub(crate) struct DocumentStyle {
    stylist: Stylist,
    inputs: DeviceInputs,
    author: Vec<u32>,
    author_sheets: Vec<DocumentStyleSheet>,
    sheets_version: u32,
    cache: UndisplayedStyleCache,
    pseudos: HashMap<NodeId, [Option<Arc<ComputedValues>>; 2]>,
    traversed: bool,
    key: Option<StyleKey>,
    prepared: Option<[u32; 5]>,
}

impl DocumentStyle {
    pub(crate) fn invalidate(&mut self) {
        self.cache.clear();
        self.pseudos.clear();
        self.traversed = false;
    }
}

pub(crate) fn make_device(record: &DocumentRecord) -> Device {
    let (viewport, screen, preferences, page_color_schemes, fonts) = device_inputs(record);
    let mut device = Device::new(
        ComputedValues::initial_values_with_font_override(Font::initial_values()),
        Box::new(DocumentFontMetrics(fonts)),
        MediaData {
            media_type: MediaType::screen(),
            viewport_size: Size2D::new(viewport.0, viewport.1),
            device_size: Size2D::new(screen.0, screen.1),
            device_pixel_ratio: Scale::new(1.0),
            quirks_mode: selector_quirks_mode(record.quirks_mode),
            prefers_color_scheme: if preferences.dark {
                PrefersColorScheme::Dark
            } else {
                PrefersColorScheme::Light
            },
            primary_pointer_capabilities: PointerCapabilities::default(),
            all_pointer_capabilities: PointerCapabilities::default(),
            prefers_contrast: preferences.contrast,
            prefers_reduced_motion: preferences.reduced_motion,
            prefers_reduced_transparency: preferences.reduced_transparency,
            prefers_reduced_data: preferences.reduced_data,
        },
    );
    device.set_page_color_schemes(ColorSchemeFlags::from_bits_truncate(page_color_schemes));
    device
}

pub(crate) const DEFAULT_VIEWPORT: (f32, f32) = (1024.0, 768.0);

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

struct Restyle<'a> {
    shared: SharedStyleContext<'a>,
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
            *data = ElementData::default();
            recalc_style_at(self, context, element, &mut data, note_child);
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

fn specifies_animations(style: Option<&Arc<ComputedValues>>) -> bool {
    style.is_some_and(|style| {
        let ui = style.get_ui();
        ui.specifies_animations() || ui.specifies_transitions()
    })
}

fn collect_traversed(
    cache: &mut UndisplayedStyleCache,
    pseudos: &mut HashMap<NodeId, [Option<Arc<ComputedValues>>; 2]>,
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
            pseudos.insert(node, [before.cloned(), after.cloned()]);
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

fn ancestors_rendered(cache: &UndisplayedStyleCache, element: ElementRef<'_>) -> bool {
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
    pseudos: &mut HashMap<NodeId, [Option<Arc<ComputedValues>>; 2]>,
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
        let rendered = parent_style
            .as_ref()
            .is_none_or(|style| !style.get_box().display.is_none())
            && (!animations.has_document(cx.document) || ancestors_rendered(cache, element));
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
        cache.insert(opaque_element(element.0.node()), styles.primary().clone());
        pseudos.insert(
            element.0.node(),
            [
                styles.pseudos.get(&PseudoElement::Before).cloned(),
                styles.pseudos.get(&PseudoElement::After).cloned(),
            ],
        );
        // SAFETY: no traversal runs while lazy resolution does, so nothing else holds this data.
        unsafe { element.ensure_data() }.styles = styles;
    }
    cache[&opaque_element(element.0.node())].clone()
}

impl Tree {
    fn prepared_key(&self) -> [u32; 5] {
        [
            self.store.header_value(Header::TreeVersion),
            self.store.header_value(Header::AttributeVersion),
            self.store.owner_version.load(Relaxed),
            self.sheets_version,
            FONT_VERSION.load(Relaxed),
        ]
    }

    fn page_color_schemes(&self, document: NodeId) -> u8 {
        self.descendants(document)
            .filter_map(|node| self.element(node))
            .filter(|element| {
                element.name.ns == ns!(html)
                    && element.name.local == local_name!("meta")
                    && element
                        .attribute(&ns!(), &local_name!("name"))
                        .is_some_and(|name| name.eq_ignore_ascii_case("color-scheme"))
            })
            .find_map(|element| {
                parse_color_scheme(element.attribute(&ns!(), &local_name!("content"))?)
            })
            .map_or(0, |scheme| scheme.bits.bits())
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

    pub(crate) fn prepare_styles(&mut self, document: NodeId) {
        if self
            .styles
            .get(&document)
            .is_some_and(|style| style.prepared == Some(self.prepared_key()))
        {
            return;
        }
        let schemes = self.page_color_schemes(document);
        if self.document(document).page_color_schemes != schemes {
            self.store.document_mut(document).page_color_schemes = schemes;
            self.update_device(document);
        }
        let quirks = self.document(document).quirks_mode;
        let inputs = device_inputs(self.document(document));
        let device = make_device(self.document(document));
        let html = !self.is_xml_document(document);
        let handles = self.collect_sheets(document);
        let sheets_version = self.sheets_version;
        let sheets = self.scoped_sheets(&handles);
        let key = StyleKey {
            tree: self.store.header_value(Header::TreeVersion),
            attributes: self.store.header_value(Header::AttributeVersion),
            fonts: FONT_VERSION.load(Relaxed),
        };
        let lock = self.store.style_lock.clone();
        let user_agent = &*USER_AGENT;
        let style = self.styles.entry(document).or_insert_with(|| {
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
                pseudos: HashMap::new(),
                traversed: false,
                key: None,
                prepared: None,
            })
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
            style.invalidate();
            style.key = Some(key);
        }
        let prepared = self.prepared_key();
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
        let sheets_version = self.sheets_version;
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

    fn refresh_inline_style(&mut self, element: NodeId, quirks: QuirksMode) {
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

    pub fn set_scripting(&mut self, document: NodeId, scripting: bool) {
        self.store.document_mut(document).scripting = scripting;
    }

    pub fn set_declarative_shadow_roots(&mut self, document: NodeId, allow: bool) {
        self.store.document_mut(document).declarative_shadow_roots = allow;
    }

    pub fn set_default_language(&mut self, document: NodeId, language: &str) {
        self.store.document_mut(document).default_language = Some(language.to_owned());
        if let Some(style) = self.styles.get_mut(&document) {
            style.invalidate();
        }
    }

    pub fn set_viewport(&mut self, document: NodeId, viewport: (f32, f32), screen: (f32, f32)) {
        let record = self.store.document_mut(document);
        record.viewport = Some(viewport);
        record.screen = Some(screen);
        self.update_device(document);
    }

    pub fn set_document_fonts(&mut self, document: NodeId, fonts: u32) {
        self.store.document_mut(document).fonts = fonts;
        self.update_device(document);
    }

    pub fn set_preference(&mut self, document: NodeId, name: &str, value: &str) {
        let preferences = &mut self.store.document_mut(document).preferences;
        match name {
            "colorScheme" => preferences.dark = value == "dark",
            "contrast" => {
                preferences.contrast = match value {
                    "more" => PrefersContrast::More,
                    "less" => PrefersContrast::Less,
                    _ => PrefersContrast::NoPreference,
                }
            }
            "reducedMotion" => preferences.reduced_motion = value == "reduce",
            "reducedTransparency" => preferences.reduced_transparency = value == "reduce",
            "reducedData" => preferences.reduced_data = value == "reduce",
            _ => return,
        }
        self.update_device(document);
    }

    fn update_device(&mut self, document: NodeId) {
        let inputs = device_inputs(self.document(document));
        let device = make_device(self.document(document));
        if let Some(style) = self.styles.get_mut(&document)
            && style.inputs != inputs
        {
            style.inputs = inputs;
            let author = self.store.style_lock.read();
            let ua = USER_AGENT.lock.read();
            let guards = StylesheetGuards {
                author: &author,
                ua_or_user: &ua,
            };
            let changed = style.stylist.set_device(device, &guards);
            drop(ua);
            drop(author);
            style.invalidate();
            if !changed.is_empty() {
                style.stylist.force_stylesheet_origins_dirty(changed);
                style.prepared = None;
                let roots: Vec<NodeId> = self
                    .store
                    .shadow_styles
                    .keys()
                    .copied()
                    .filter(|&root| self.store.owner_document(root) == document)
                    .collect();
                for root in roots {
                    self.store.shadow_styles.remove(&root);
                }
            }
        }
    }

    pub fn computed_style(&mut self, element: NodeId) -> Option<Arc<ComputedValues>> {
        let style = self.resolve(element, true)?;
        if style.flags.intersects(
            ComputedValueFlags::SELF_OR_ANCESTOR_HAS_SIZE_CONTAINER_TYPE
                | ComputedValueFlags::SELF_OR_ANCESTOR_HAS_SCROLL_STATE_CONTAINER_TYPE,
        ) && self.settle_containers(self.owner_document(element))
        {
            return self.resolve(element, true);
        }
        Some(style)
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
            ..
        } = &mut **style;
        let author = self.store.style_lock.read();
        let ua = USER_AGENT.lock.read();
        let shared = SharedStyleContext {
            stylist,
            visited_styles_enabled: false,
            options: GLOBAL_STYLE_DATA.options.clone(),
            guards: StylesheetGuards {
                author: &author,
                ua_or_user: &ua,
            },
            current_time_for_animations: 0.0,
            traversal_flags: TraversalFlags::empty(),
            snapshot_map: &SnapshotMap::new(),
            animations: DocumentAnimationSet::default(),
            registered_speculative_painters: &NoPainters,
        };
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
            &mut self.animations,
            &cx,
            target,
            depth,
        );
        drop(thread_local);
        thread_state::exit(ThreadState::LAYOUT);
        Some(primary)
    }

    pub(crate) fn resolve_tree(
        &mut self,
        root: NodeId,
        children: impl Fn(&Self, NodeId) -> Vec<NodeId>,
    ) -> Vec<(NodeId, Arc<ComputedValues>)> {
        let document = self.owner_document(root);
        self.prepare_styles(document);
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
        let Some(mut style) = self.styles.remove(&document) else {
            return Vec::new();
        };
        let mut animations = std::mem::take(&mut self.animations);
        let DocumentStyle {
            stylist,
            cache,
            pseudos,
            traversed,
            ..
        } = &mut *style;
        let author = self.store.style_lock.read();
        let ua = USER_AGENT.lock.read();
        let traversal = Restyle {
            shared: SharedStyleContext {
                stylist,
                visited_styles_enabled: false,
                options: GLOBAL_STYLE_DATA.options.clone(),
                guards: StylesheetGuards {
                    author: &author,
                    ua_or_user: &ua,
                },
                current_time_for_animations: 0.0,
                traversal_flags: TraversalFlags::empty(),
                snapshot_map: &SnapshotMap::new(),
                animations: DocumentAnimationSet::default(),
                registered_speculative_painters: &NoPainters,
            },
        };
        thread_state::enter(ThreadState::LAYOUT);
        if !*traversed
            && let Some(element) = ElementRef::new(&self.store, root)
            && element.as_node_ref().traversal_parent().is_none()
        {
            // SAFETY: no other code reads or writes style data while the traversal runs.
            unsafe { element.clear_data() };
            let token = Restyle::pre_traverse(element, &traversal.shared);
            if token.should_traverse() {
                traverse_dom(&traversal, token, None);
            }
            collect_traversed(cache, pseudos, element, &mut animations);
            *traversed = true;
        }
        let mut thread_local = ThreadLocalStyleContext::new();
        let mut context = StyleContext {
            shared: &traversal.shared,
            thread_local: &mut thread_local,
        };
        let cx = Cx {
            stylist: traversal.shared.stylist,
            guards: &traversal.shared.guards,
            lock: &self.store.style_lock,
            document,
        };
        let mut resolved = Vec::new();
        let mut stack = vec![root];
        while let Some(node) = stack.pop() {
            let Some(element) = ElementRef::new(&self.store, node) else {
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
                    &mut animations,
                    &cx,
                    element,
                    depth,
                )
            };
            if primary.get_box().display.is_none() {
                continue;
            }
            resolved.push((node, primary));
            stack.extend(children(self, node).into_iter().rev());
        }
        drop(thread_local);
        thread_state::exit(ThreadState::LAYOUT);
        drop(traversal);
        drop(ua);
        drop(author);
        self.animations = animations;
        self.styles.insert(document, style);
        resolved
    }

    pub(crate) fn generated_styles(&mut self, element: NodeId) -> [Option<Arc<ComputedValues>>; 2] {
        let document = self.owner_document(element);
        if let Some(found) = self
            .styles
            .get(&document)
            .and_then(|style| style.pseudos.get(&element))
        {
            return found.clone();
        }
        let found = self.resolve(element, true).map_or([None, None], |primary| {
            [
                self.pseudo_style(element, PseudoElement::Before, &primary),
                self.pseudo_style(element, PseudoElement::After, &primary),
            ]
        });
        if let Some(style) = self.styles.get_mut(&document) {
            style.pseudos.insert(element, found.clone());
        }
        found
    }

    pub fn is_being_rendered(&mut self, element: NodeId) -> bool {
        if !self.is_connected(element) || !self.in_flat_tree(element) {
            return false;
        }
        let mut current = Some(element);
        while let Some(node) = current {
            if self.node_type(node) == NodeType::Element
                && if node == element {
                    self.computed_style(node)
                } else {
                    self.resolve(node, false)
                }
                .is_none_or(|style| style.get_box().display.is_none())
            {
                return false;
            }
            current = self.parent(node).map(|parent| {
                if self.is_shadow_root(parent) {
                    self.shadow_host(parent).unwrap_or(parent)
                } else {
                    parent
                }
            });
        }
        true
    }

    pub(crate) fn derived_style(
        &self,
        document: NodeId,
        base: &ComputedValues,
        edit: impl FnOnce(&mut StyleBuilder<'_>),
    ) -> Arc<ComputedValues> {
        let device = self.styles[&document].stylist.device();
        let mut builder = StyleBuilder::for_derived_style(device, None, base, None);
        edit(&mut builder);
        builder.build()
    }

    pub(crate) fn scope_root(&self, element: NodeId, scope: CascadeLevel) -> Option<NodeId> {
        let element = ElementRef::new(&self.store, element)?;
        scope
            .get_shadow_root_for_scoped(element)
            .map(|root| root.id)
    }

    pub(crate) fn position_try_styles(
        &self,
        document: NodeId,
        element: NodeId,
        base: &ComputedValues,
    ) -> Vec<(Arc<ComputedValues>, PositionTryFallbacksItem)> {
        let Some(target) = ElementRef::new(&self.store, element) else {
            return Vec::new();
        };
        let style = &self.styles[&document];
        let author = self.store.style_lock.read();
        let ua = USER_AGENT.lock.read();
        let guards = StylesheetGuards {
            author: &author,
            ua_or_user: &ua,
        };
        let fallbacks = &base.get_position().position_try_fallbacks;
        thread_state::enter(ThreadState::LAYOUT);
        let styles = fallbacks
            .value
            .0
            .iter()
            .filter_map(|item| {
                style
                    .stylist
                    .resolve_position_try(base, &guards, fallbacks.scope, target, item)
                    .map(|resolved| (resolved, item.clone()))
            })
            .collect();
        thread_state::exit(ThreadState::LAYOUT);
        styles
    }

    pub(crate) fn anonymous_style(
        &self,
        document: NodeId,
        parent: &ComputedValues,
    ) -> Arc<ComputedValues> {
        let style = &self.styles[&document];
        let author = self.store.style_lock.read();
        let ua = USER_AGENT.lock.read();
        let guards = StylesheetGuards {
            author: &author,
            ua_or_user: &ua,
        };
        style.stylist.style_for_anonymous::<ElementRef<'_>>(
            &guards,
            &PseudoElement::ServoAnonymousBox,
            parent,
        )
    }

    pub fn set_custom_states(&mut self, element: NodeId, states: &[String]) {
        if self.store.element(element).is_some() {
            self.store.element_mut(element).custom_states = states
                .iter()
                .map(|state| Atom::from(state.as_str()))
                .collect();
            self.store.bump_attribute_version();
        }
    }

    pub fn set_element_state(&mut self, element: NodeId, state: u64) {
        if let Some(record) = self.store.element(element)
            && record.state.swap(state | STATE_KNOWN, Relaxed) != state | STATE_KNOWN
        {
            self.store.bump_attribute_version();
        }
    }

    pub fn computed_pseudo_style(
        &mut self,
        element: NodeId,
        pseudo: &PseudoElement,
    ) -> Option<Arc<ComputedValues>> {
        let primary = self.computed_style(element)?;
        self.pseudo_style(element, *pseudo, &primary)
    }

    fn eager_pseudo_style(
        &self,
        element: NodeId,
        pseudo: PseudoElement,
    ) -> Option<Arc<ComputedValues>> {
        let index = match pseudo {
            PseudoElement::Before => 0,
            PseudoElement::After => 1,
            _ => return None,
        };
        let style = self.styles.get(&self.owner_document(element))?;
        style.pseudos.get(&element)?[index].clone()
    }

    pub(crate) fn unanimated_pseudo_style(
        &self,
        element: NodeId,
        pseudo: PseudoElement,
        primary: &ComputedValues,
    ) -> Option<Arc<ComputedValues>> {
        if let Some(found) = self.eager_pseudo_style(element, pseudo) {
            return Some(found);
        }
        let style = self.styles.get(&self.owner_document(element))?;
        let author = self.store.style_lock.read();
        let ua = USER_AGENT.lock.read();
        let guards = StylesheetGuards {
            author: &author,
            ua_or_user: &ua,
        };
        let target = ElementRef::new(&self.store, element)?;
        let writing_mode = primary.writing_mode;
        let same_pseudo = |candidate: &PseudoElement| match (*candidate, pseudo) {
            (PseudoElement::ScrollButton(rule), PseudoElement::ScrollButton(wanted)) => rule
                .physical_side(writing_mode)
                .is_none_or(|side| Some(side) == wanted.physical_side(writing_mode)),
            _ => *candidate == pseudo,
        };
        thread_state::enter(ThreadState::LAYOUT);
        let result = style.stylist.lazily_compute_pseudo_element_style(
            &guards,
            target,
            &pseudo,
            RuleInclusion::All,
            primary,
            false,
            Some(&same_pseudo),
        );
        thread_state::exit(ThreadState::LAYOUT);
        result
    }

    pub(crate) fn pseudo_style(
        &mut self,
        element: NodeId,
        pseudo: PseudoElement,
        primary: &Arc<ComputedValues>,
    ) -> Option<Arc<ComputedValues>> {
        if let Some(found) = self.eager_pseudo_style(element, pseudo) {
            return Some(found);
        }
        let computed = self.unanimated_pseudo_style(element, pseudo, primary)?;
        let document = self.owner_document(element);
        let style = self.styles.get(&document)?;
        let author = self.store.style_lock.read();
        let ua = USER_AGENT.lock.read();
        let guards = StylesheetGuards {
            author: &author,
            ua_or_user: &ua,
        };
        let target = ElementRef::new(&self.store, element)?;
        let cx = Cx {
            stylist: &style.stylist,
            guards: &guards,
            lock: &self.store.style_lock,
            document,
        };
        let rendered =
            !primary.get_box().display.is_none() && ancestors_rendered(&style.cache, target);
        thread_state::enter(ThreadState::LAYOUT);
        let result = self.animations.process(
            &cx,
            target,
            Some(pseudo),
            computed,
            Some(primary),
            Some(primary),
            rendered,
        );
        thread_state::exit(ThreadState::LAYOUT);
        Some(result)
    }

    pub fn match_container(&mut self, element: NodeId, query: &str) -> bool {
        if !self.is_connected(element) {
            return false;
        }
        let document = self.owner_document(element);
        let quirks = self.document(document).quirks_mode;
        let Some(conditions) = crate::sheets::parse_container_query(query, quirks) else {
            return false;
        };
        if self.computed_style(element).is_none() {
            return false;
        }
        let (Some(style), Some(target)) = (
            self.styles.get(&document),
            ElementRef::new(&self.store, element),
        ) else {
            return false;
        };
        thread_state::enter(ThreadState::LAYOUT);
        let matches = conditions.iter().any(|condition| {
            condition
                .matches(
                    &style.stylist,
                    target,
                    None,
                    &mut ComputedValueFlags::empty(),
                )
                .to_bool(false)
        });
        thread_state::exit(ThreadState::LAYOUT);
        matches
    }

    fn style_of(&mut self, element: NodeId, pseudo: Option<&str>) -> Option<Arc<ComputedValues>> {
        match pseudo {
            None => self.computed_style(element),
            Some(name) => self.computed_pseudo_style(element, &parse_pseudo(name)?),
        }
    }

    pub fn physical_property(
        &mut self,
        element: NodeId,
        property: &str,
        pseudo: Option<&str>,
    ) -> Option<&'static str> {
        let style = self.style_of(element, pseudo)?;
        let longhand = PropertyId::parse_enabled_for_all_content(property)
            .ok()?
            .longhand_id()?;
        Some(longhand.to_physical(style.writing_mode).name())
    }

    pub fn computed_custom_property_names(
        &mut self,
        element: NodeId,
        pseudo: Option<&str>,
    ) -> Vec<String> {
        let Some(style) = self.style_of(element, pseudo) else {
            return Vec::new();
        };
        let properties = style.custom_properties();
        (0..)
            .map_while(|index| properties.property_at(index))
            .filter(|(_, value)| value.is_some())
            .map(|(name, _)| format!("--{name}"))
            .collect()
    }

    pub fn computed_value(
        &mut self,
        element: NodeId,
        property: &str,
        pseudo: Option<&str>,
    ) -> Option<String> {
        let style = self.style_of(element, pseudo)?;
        let style = self
            .anchored_style(element, pseudo, &style)
            .unwrap_or(style);
        let id = match PropertyId::parse_enabled_for_all_content(property).ok()? {
            PropertyId::NonCustom(property) => PropertyId::NonCustom(property.unaliased()),
            custom @ PropertyId::Custom(_) => custom,
        };
        if id
            .non_custom_id()
            .is_some_and(|id| !id.allowed_in_rule(CssRuleType::Style.into()))
        {
            return Some(String::new());
        }
        match &id {
            PropertyId::NonCustom(property) => {
                let longhands: Vec<LonghandId> =
                    match property.as_longhand() {
                        Some(LonghandId::Size) => vec![LonghandId::Width, LonghandId::Height],
                        Some(longhand) => {
                            return Some(style.computed_value_to_string(
                                PropertyDeclarationId::Longhand(longhand),
                            ));
                        }
                        None => property.as_shorthand()?.longhands().collect(),
                    };
                let mut context = resolved::Context {
                    style: &style,
                    for_property: id.clone(),
                    current_longhand: None,
                };
                let mut block = PropertyDeclarationBlock::new();
                for longhand in longhands {
                    block.push(
                        style.computed_or_resolved_declaration(longhand, Some(&mut context)),
                        Importance::Normal,
                    );
                }
                let mut value = String::new();
                block
                    .property_value_to_css(&id, &mut value)
                    .expect("writing to a String does not fail");
                Some(value)
            }
            PropertyId::Custom(name) => {
                Some(style.computed_value_to_string(PropertyDeclarationId::Custom(name)))
            }
        }
    }

    pub(crate) fn stylist(&self, document: NodeId) -> Option<&Stylist> {
        self.styles.get(&document).map(|style| &style.stylist)
    }

    pub(crate) fn inheritance_parent(&self, element: NodeId) -> Option<NodeId> {
        NodeRef::new(&self.store, element)
            .traversal_parent()
            .map(|parent| parent.0.node())
    }
}

pub(crate) fn user_agent_guard() -> style::shared_lock::SharedRwLockReadGuard<'static> {
    USER_AGENT.lock.read()
}
