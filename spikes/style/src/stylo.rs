use std::fmt;
use std::hash::{Hash, Hasher};
use std::ptr::NonNull;
use std::sync::atomic::Ordering::Relaxed;

use chamdom::{Kind, NodeId};
use markup5ever::{LocalName, LocalNameStaticSet, Namespace, NamespaceStaticSet, local_name};
use selectors::attr::{AttrSelectorOperation, CaseSensitivity, NamespaceConstraint};
use selectors::bloom::{BLOOM_HASH_MASK, BloomFilter};
use selectors::matching::{ElementSelectorFlags, MatchingContext, VisitedHandlingMode};
use selectors::sink::Push;
use selectors::{Element as SelectorsElement, OpaqueElement};
use style::CaseSensitivityExt;
use style::applicable_declarations::ApplicableDeclarationBlock;
use style::bloom::each_relevant_element_hash;
use style::context::{SharedStyleContext, StyleContext};
use style::data::{ElementDataMut, ElementDataRef};
use style::dom::{LayoutIterator, NodeInfo, OpaqueNode, TDocument, TElement, TNode, TShadowRoot};
use style::properties::{ComputedValues, PropertyDeclarationBlock};
use style::selector_parser::{
    AttrValue, Lang, NonTSPseudoClass, PseudoElement, RestyleDamage, SelectorImpl,
};
use style::servo_arc::{Arc, ArcBorrow};
use style::shared_lock::{Locked, SharedRwLock};
use style::stylist::CascadeData;
use style::traversal::{DomTraversal, recalc_style_at};
use style::values::{AtomIdent, AtomString, GenericAtomIdent};
use style_dom::ElementState;

use crate::document::{Document, ElementInfo};

#[derive(Clone, Copy)]
pub struct Node<'a> {
    pub document: &'a Document,
    pub id: NodeId,
}

#[derive(Clone, Copy)]
pub struct Element<'a>(&'a ElementInfo);

impl<'a> Node<'a> {
    pub fn new(document: &'a Document, id: NodeId) -> Self {
        Self { document, id }
    }

    fn with(self, id: Option<NodeId>) -> Option<Self> {
        id.map(|id| Self::new(self.document, id))
    }

    fn kind(self) -> Kind {
        self.document.tree.kind(self.id)
    }
}

impl<'a> Element<'a> {
    pub fn of(document: &'a Document, id: NodeId) -> Option<Self> {
        document.element(id).map(Self)
    }

    fn info(self) -> &'a ElementInfo {
        self.0
    }

    fn node(self) -> Node<'a> {
        Node::new(self.0.document(), self.0.node)
    }

    fn element_sibling(self, step: impl Fn(Node<'a>) -> Option<Node<'a>>) -> Option<Self> {
        let mut node = step(self.node())?;
        loop {
            if let Some(element) = node.as_element() {
                return Some(element);
            }
            node = step(node)?;
        }
    }
}

impl PartialEq for Node<'_> {
    fn eq(&self, other: &Self) -> bool {
        self.id == other.id
    }
}

impl Eq for Node<'_> {}

impl Hash for Node<'_> {
    fn hash<H: Hasher>(&self, state: &mut H) {
        self.id.hash(state);
    }
}

impl fmt::Debug for Node<'_> {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "Node({})", self.id.get())
    }
}

impl PartialEq for Element<'_> {
    fn eq(&self, other: &Self) -> bool {
        std::ptr::eq(self.0, other.0)
    }
}

impl Eq for Element<'_> {}

impl Hash for Element<'_> {
    fn hash<H: Hasher>(&self, state: &mut H) {
        self.0.node.hash(state);
    }
}

impl fmt::Debug for Element<'_> {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "Element({})", self.0.node.get())
    }
}

impl NodeInfo for Node<'_> {
    fn is_element(&self) -> bool {
        self.kind() == Kind::Element
    }

    fn is_text_node(&self) -> bool {
        self.kind() == Kind::Text
    }
}

impl<'a> TDocument for Node<'a> {
    type ConcreteNode = Node<'a>;

    fn as_node(&self) -> Self::ConcreteNode {
        *self
    }

    fn is_html_document(&self) -> bool {
        true
    }

    fn quirks_mode(&self) -> selectors::matching::QuirksMode {
        selectors::matching::QuirksMode::NoQuirks
    }

    fn shared_lock(&self) -> &SharedRwLock {
        &self.document.lock
    }
}

impl<'a> TShadowRoot for Node<'a> {
    type ConcreteNode = Node<'a>;

    fn as_node(&self) -> Self::ConcreteNode {
        *self
    }

    fn host(&self) -> Element<'a> {
        unreachable!("the spike has no shadow roots")
    }

    fn style_data<'b>(&self) -> Option<&'b CascadeData>
    where
        Self: 'b,
    {
        None
    }
}

impl<'a> TNode for Node<'a> {
    type ConcreteElement = Element<'a>;
    type ConcreteDocument = Node<'a>;
    type ConcreteShadowRoot = Node<'a>;

    fn parent_node(&self) -> Option<Self> {
        self.with(self.document.tree.parent(self.id))
    }

    fn first_child(&self) -> Option<Self> {
        self.with(self.document.tree.first_child(self.id))
    }

    fn last_child(&self) -> Option<Self> {
        self.with(self.document.tree.last_child(self.id))
    }

    fn prev_sibling(&self) -> Option<Self> {
        self.with(self.document.tree.previous_sibling(self.id))
    }

    fn next_sibling(&self) -> Option<Self> {
        self.with(self.document.tree.next_sibling(self.id))
    }

    fn owner_doc(&self) -> Self::ConcreteDocument {
        Self::new(self.document, self.document.root)
    }

    fn is_in_document(&self) -> bool {
        true
    }

    fn traversal_parent(&self) -> Option<Self::ConcreteElement> {
        self.parent_node().and_then(|parent| parent.as_element())
    }

    fn opaque(&self) -> OpaqueNode {
        OpaqueNode(self.id.get() as usize)
    }

    fn debug_id(self) -> usize {
        self.id.get() as usize
    }

    fn as_element(&self) -> Option<Self::ConcreteElement> {
        Element::of(self.document, self.id)
    }

    fn as_document(&self) -> Option<Self::ConcreteDocument> {
        (self.kind() == Kind::Document).then_some(*self)
    }

    fn as_shadow_root(&self) -> Option<Self::ConcreteShadowRoot> {
        None
    }
}

impl SelectorsElement for Element<'_> {
    type Impl = SelectorImpl;

    fn opaque(&self) -> OpaqueElement {
        let address =
            NonNull::new(self.0.node.get() as usize as *mut ()).expect("node ids are non-zero");
        OpaqueElement::from_non_null_ptr(address)
    }

    fn parent_element(&self) -> Option<Self> {
        self.node().traversal_parent()
    }

    fn parent_node_is_shadow_root(&self) -> bool {
        false
    }

    fn containing_shadow_host(&self) -> Option<Self> {
        None
    }

    fn is_pseudo_element(&self) -> bool {
        false
    }

    fn prev_sibling_element(&self) -> Option<Self> {
        self.element_sibling(|node| node.prev_sibling())
    }

    fn next_sibling_element(&self) -> Option<Self> {
        self.element_sibling(|node| node.next_sibling())
    }

    fn first_element_child(&self) -> Option<Self> {
        std::iter::successors(self.node().first_child(), TNode::next_sibling)
            .find_map(|node| node.as_element())
    }

    fn is_html_element_in_html_document(&self) -> bool {
        true
    }

    fn has_local_name(&self, local_name: &LocalName) -> bool {
        self.info().name == *local_name
    }

    fn has_namespace(&self, namespace: &Namespace) -> bool {
        self.info().namespace == *namespace
    }

    fn is_same_type(&self, other: &Self) -> bool {
        self.info().name == other.info().name && self.info().namespace == other.info().namespace
    }

    fn attr_matches(
        &self,
        namespace: &NamespaceConstraint<&GenericAtomIdent<NamespaceStaticSet>>,
        local_name: &GenericAtomIdent<LocalNameStaticSet>,
        operation: &AttrSelectorOperation<&AtomString>,
    ) -> bool {
        let in_no_namespace = match namespace {
            NamespaceConstraint::Any => true,
            NamespaceConstraint::Specific(namespace) => namespace.0.is_empty(),
        };
        in_no_namespace
            && self
                .info()
                .attributes
                .iter()
                .any(|(name, value)| *name == local_name.0 && operation.eval_str(value))
    }

    fn match_non_ts_pseudo_class(
        &self,
        pseudo_class: &NonTSPseudoClass,
        _: &mut MatchingContext<SelectorImpl>,
    ) -> bool {
        matches!(
            pseudo_class,
            NonTSPseudoClass::Enabled | NonTSPseudoClass::Defined
        )
    }

    fn match_pseudo_element(
        &self,
        _: &PseudoElement,
        _: &mut MatchingContext<SelectorImpl>,
    ) -> bool {
        false
    }

    fn apply_selector_flags(&self, flags: ElementSelectorFlags) {
        let own = flags.for_self();
        if !own.is_empty() {
            self.info().selector_flags.fetch_or(own.bits(), Relaxed);
        }
        let parent = flags.for_parent();
        if !parent.is_empty()
            && let Some(element) = SelectorsElement::parent_element(self)
        {
            element
                .info()
                .selector_flags
                .fetch_or(parent.bits(), Relaxed);
        }
    }

    fn is_link(&self) -> bool {
        self.info().name == local_name!("a")
    }

    fn is_html_slot_element(&self) -> bool {
        false
    }

    fn has_id(&self, id: &AtomIdent, case_sensitivity: CaseSensitivity) -> bool {
        self.info()
            .id
            .as_ref()
            .is_some_and(|own| case_sensitivity.eq_atom(own, id))
    }

    fn has_class(&self, name: &AtomIdent, case_sensitivity: CaseSensitivity) -> bool {
        self.info()
            .classes
            .iter()
            .any(|class| case_sensitivity.eq_atom(class, name))
    }

    fn has_custom_state(&self, _: &AtomIdent) -> bool {
        false
    }

    fn imported_part(&self, _: &AtomIdent) -> Option<AtomIdent> {
        None
    }

    fn is_part(&self, _: &AtomIdent) -> bool {
        false
    }

    fn is_empty(&self) -> bool {
        self.node().first_child().is_none()
    }

    fn is_root(&self) -> bool {
        self.node()
            .parent_node()
            .is_some_and(|parent| parent.as_document().is_some())
    }

    fn add_element_unique_hashes(&self, filter: &mut BloomFilter) -> bool {
        each_relevant_element_hash(*self, |hash| filter.insert_hash(hash & BLOOM_HASH_MASK));
        true
    }
}

pub struct Children<'a> {
    next: Option<Node<'a>>,
}

impl<'a> Iterator for Children<'a> {
    type Item = Node<'a>;

    fn next(&mut self) -> Option<Self::Item> {
        let node = self.next?;
        self.next = node.next_sibling();
        Some(node)
    }
}

impl<'a> TElement for Element<'a> {
    type ConcreteNode = Node<'a>;
    type TraversalChildrenIterator = Children<'a>;

    fn as_node(&self) -> Self::ConcreteNode {
        self.node()
    }

    fn traversal_children(&self) -> LayoutIterator<Self::TraversalChildrenIterator> {
        LayoutIterator(Children {
            next: self.node().first_child(),
        })
    }

    fn is_html_element(&self) -> bool {
        true
    }

    fn is_mathml_element(&self) -> bool {
        false
    }

    fn is_svg_element(&self) -> bool {
        false
    }

    fn style_attribute(&self) -> Option<ArcBorrow<'_, Locked<PropertyDeclarationBlock>>> {
        None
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
        ElementState::empty()
    }

    fn has_part_attr(&self) -> bool {
        false
    }

    fn exports_any_part(&self) -> bool {
        false
    }

    fn id(&self) -> Option<&style::Atom> {
        self.info().id.as_ref()
    }

    fn each_class<F: FnMut(&AtomIdent)>(&self, mut callback: F) {
        for class in &self.info().classes {
            callback(AtomIdent::cast(class));
        }
    }

    fn each_custom_state<F: FnMut(&AtomIdent)>(&self, _: F) {}

    fn each_attr_name<F: FnMut(&style::LocalName)>(&self, mut callback: F) {
        for (name, _) in &self.info().attributes {
            callback(&GenericAtomIdent(name.clone()));
        }
    }

    fn has_dirty_descendants(&self) -> bool {
        self.info().dirty_descendants.load(Relaxed)
    }

    fn has_snapshot(&self) -> bool {
        false
    }

    fn handled_snapshot(&self) -> bool {
        self.info().handled_snapshot.load(Relaxed)
    }

    unsafe fn set_handled_snapshot(&self) {
        self.info().handled_snapshot.store(true, Relaxed);
    }

    unsafe fn set_dirty_descendants(&self) {
        self.info().dirty_descendants.store(true, Relaxed);
    }

    unsafe fn unset_dirty_descendants(&self) {
        self.info().dirty_descendants.store(false, Relaxed);
    }

    fn store_children_to_process(&self, _: isize) {
        unreachable!("only the parallel traversal counts children")
    }

    fn did_process_child(&self) -> isize {
        unreachable!("only the parallel traversal counts children")
    }

    unsafe fn ensure_data(&self) -> ElementDataMut<'_> {
        // SAFETY: Stylo calls this from the traversal that owns this element.
        unsafe { self.info().style.ensure() }
    }

    unsafe fn clear_data(&self) {
        // SAFETY: Stylo calls this from the traversal that owns this element.
        unsafe { self.info().style.clear() }
    }

    fn has_data(&self) -> bool {
        self.info().style.get().is_some()
    }

    fn borrow_data(&self) -> Option<ElementDataRef<'_>> {
        self.info().style.get()
    }

    fn mutate_data(&self) -> Option<ElementDataMut<'_>> {
        // SAFETY: Stylo only mutates data of elements its traversal owns.
        unsafe { self.info().style.get_mut() }
    }

    fn skip_item_display_fixup(&self) -> bool {
        false
    }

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

    fn shadow_root(&self) -> Option<Node<'a>> {
        None
    }

    fn containing_shadow(&self) -> Option<Node<'a>> {
        None
    }

    fn lang_attr(&self) -> Option<AttrValue> {
        None
    }

    fn match_element_lang(&self, _: Option<Option<AttrValue>>, _: &Lang) -> bool {
        false
    }

    fn is_html_document_body_element(&self) -> bool {
        self.info().name == local_name!("body")
    }

    fn synthesize_presentational_hints_for_legacy_attributes<
        V: Push<ApplicableDeclarationBlock>,
    >(
        &self,
        _: VisitedHandlingMode,
        _: &mut V,
    ) {
    }

    fn local_name(&self) -> &LocalName {
        &self.info().name
    }

    fn namespace(&self) -> &Namespace {
        &self.info().namespace
    }

    fn query_container_size(
        &self,
        _: &style::values::computed::Display,
    ) -> euclid::default::Size2D<Option<app_units::Au>> {
        euclid::default::Size2D::new(None, None)
    }

    fn has_selector_flags(&self, flags: ElementSelectorFlags) -> bool {
        self.info().selector_flags.load(Relaxed) & flags.bits() == flags.bits()
    }

    fn relative_selector_search_direction(&self) -> ElementSelectorFlags {
        ElementSelectorFlags::empty()
    }

    fn get_attr(&self, name: &style::LocalName, namespace: &style::Namespace) -> Option<String> {
        if !namespace.0.is_empty() {
            return None;
        }
        self.info()
            .attributes
            .iter()
            .find(|(own, _)| *own == name.0)
            .map(|(_, value)| value.clone())
    }

    fn compute_layout_damage(_: &ComputedValues, _: &ComputedValues) -> RestyleDamage {
        RestyleDamage::reconstruct()
    }
}

pub struct RecalcStyle<'a> {
    context: SharedStyleContext<'a>,
}

impl<'a> RecalcStyle<'a> {
    pub fn new(context: SharedStyleContext<'a>) -> Self {
        Self { context }
    }
}

impl<'dom> DomTraversal<Element<'dom>> for RecalcStyle<'_> {
    fn process_preorder<F: FnMut(Node<'dom>)>(
        &self,
        context: &mut StyleContext<Element<'dom>>,
        node: Node<'dom>,
        note_child: F,
    ) {
        if let Some(element) = node.as_element() {
            // SAFETY: the traversal owns `element` while processing it.
            let mut data = unsafe { element.ensure_data() };
            recalc_style_at(self, context, element, &mut data, note_child);
            // SAFETY: the traversal owns `element` while processing it.
            unsafe { element.unset_dirty_descendants() };
        }
    }

    fn needs_postorder_traversal() -> bool {
        false
    }

    fn process_postorder(&self, _: &mut StyleContext<Element<'dom>>, _: Node<'dom>) {
        unreachable!("postorder traversal is disabled")
    }

    fn shared_context(&self) -> &SharedStyleContext<'_> {
        &self.context
    }
}
