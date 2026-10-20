use std::fmt;
use std::hash::{Hash, Hasher};
use std::ptr::NonNull;
use std::sync::LazyLock;

use html5ever::{LocalName, Namespace, local_name, ns};
use selectors::attr::{AttrSelectorOperation, CaseSensitivity, NamespaceConstraint};
use selectors::bloom::BloomFilter;
use selectors::context::{
    MatchingContext, MatchingForInvalidation, MatchingMode, NeedsSelectorFlags,
    QuirksMode as SelectorQuirksMode, SelectorCaches,
};
use selectors::matching::{ElementSelectorFlags, matches_selector_list};
use selectors::{Element, OpaqueElement, SelectorList};
use style::CaseSensitivityExt;
use style::selector_parser::{NonTSPseudoClass, PseudoElement, SelectorImpl, SelectorParser};
use style::stylesheets::UrlExtraData;
use style::values::{AtomIdent, AtomString, GenericAtomIdent};

use crate::element::ElementRecord;
use crate::tree::{DomError, Flags, NodeId, NodeType, QuirksMode, Store, Tree};

static URL_DATA: LazyLock<UrlExtraData> =
    LazyLock::new(|| UrlExtraData::from(url::Url::parse("about:blank").expect("a valid URL")));

#[derive(Clone, Copy)]
pub struct ElementRef<'a>(&'a ElementRecord);

impl<'a> ElementRef<'a> {
    pub fn new(store: &'a Store, node: NodeId) -> Option<Self> {
        store.element(node).map(Self)
    }

    fn store(self) -> &'a Store {
        self.0.store()
    }

    fn node(self) -> NodeId {
        self.0.node()
    }

    fn sibling_element(self, step: impl Fn(&Store, NodeId) -> Option<NodeId>) -> Option<Self> {
        let store = self.store();
        std::iter::successors(step(store, self.node()), |&node| step(store, node))
            .find_map(|node| Self::new(store, node))
    }

    fn is_html(self, local: &LocalName) -> bool {
        self.0.name.ns == ns!(html) && self.0.name.local == *local
    }

    fn has_attribute(self, local: &LocalName) -> bool {
        self.0.attribute(&ns!(), local).is_some()
    }

    fn is_form_control(self) -> bool {
        self.0.name.ns == ns!(html)
            && matches!(
                self.0.name.local,
                local_name!("button")
                    | local_name!("input")
                    | local_name!("select")
                    | local_name!("textarea")
                    | local_name!("optgroup")
                    | local_name!("option")
                    | local_name!("fieldset")
            )
    }

    fn is_link(self) -> bool {
        (self.is_html(&local_name!("a")) || self.is_html(&local_name!("area")))
            && self.has_attribute(&local_name!("href"))
    }

    fn is_checked(self) -> bool {
        let checkable = self.is_html(&local_name!("input"))
            && self
                .0
                .attribute(&ns!(), &local_name!("type"))
                .is_some_and(|kind| {
                    kind.eq_ignore_ascii_case("checkbox") || kind.eq_ignore_ascii_case("radio")
                });
        (checkable && self.has_attribute(&local_name!("checked")))
            || (self.is_html(&local_name!("option"))
                && self.has_attribute(&local_name!("selected")))
    }

    fn language_matches(self, range: &str) -> bool {
        let store = self.store();
        let language = store
            .inclusive_ancestors(self.node())
            .filter_map(|node| store.element(node))
            .find_map(|element| {
                element
                    .attribute(&ns!(xml), &local_name!("lang"))
                    .or_else(|| element.attribute(&ns!(), &local_name!("lang")))
            });
        language.is_some_and(|language| {
            language.len() >= range.len()
                && language[..range.len()].eq_ignore_ascii_case(range)
                && (language.len() == range.len() || language.as_bytes()[range.len()] == b'-')
        })
    }
}

impl PartialEq for ElementRef<'_> {
    fn eq(&self, other: &Self) -> bool {
        std::ptr::eq(self.0, other.0)
    }
}

impl Eq for ElementRef<'_> {}

impl Hash for ElementRef<'_> {
    fn hash<H: Hasher>(&self, state: &mut H) {
        self.node().hash(state);
    }
}

impl fmt::Debug for ElementRef<'_> {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "<{}#{}>", self.0.name.local, self.node().get())
    }
}

impl Element for ElementRef<'_> {
    type Impl = SelectorImpl;

    fn opaque(&self) -> OpaqueElement {
        OpaqueElement::from_non_null_ptr(NonNull::from(self.0).cast())
    }

    fn parent_element(&self) -> Option<Self> {
        let store = self.store();
        store
            .parent(self.node())
            .and_then(|parent| Self::new(store, parent))
    }

    fn parent_node_is_shadow_root(&self) -> bool {
        self.store()
            .parent(self.node())
            .is_some_and(|parent| self.store().is_shadow_root(parent))
    }

    fn containing_shadow_host(&self) -> Option<Self> {
        None
    }

    fn is_pseudo_element(&self) -> bool {
        false
    }

    fn prev_sibling_element(&self) -> Option<Self> {
        self.sibling_element(Store::previous_sibling)
    }

    fn next_sibling_element(&self) -> Option<Self> {
        self.sibling_element(Store::next_sibling)
    }

    fn first_element_child(&self) -> Option<Self> {
        let store = self.store();
        store
            .children(self.node())
            .find_map(|child| Self::new(store, child))
    }

    fn is_html_element_in_html_document(&self) -> bool {
        self.0.name.ns == ns!(html)
            && !self
                .store()
                .is_xml_document(self.store().owner_document(self.node()))
    }

    fn has_local_name(&self, local: &LocalName) -> bool {
        self.0.name.local == *local
    }

    fn has_namespace(&self, namespace: &Namespace) -> bool {
        self.0.name.ns == *namespace
    }

    fn is_same_type(&self, other: &Self) -> bool {
        self.0.name.local == other.0.name.local && self.0.name.ns == other.0.name.ns
    }

    fn attr_matches(
        &self,
        namespace: &NamespaceConstraint<&GenericAtomIdent<html5ever::NamespaceStaticSet>>,
        local: &GenericAtomIdent<html5ever::LocalNameStaticSet>,
        operation: &AttrSelectorOperation<&AtomString>,
    ) -> bool {
        self.0.attributes.iter().any(|attribute| {
            attribute.name.local == local.0
                && match namespace {
                    NamespaceConstraint::Any => true,
                    NamespaceConstraint::Specific(namespace) => attribute.name.ns == namespace.0,
                }
                && operation.eval_str(&attribute.value)
        })
    }

    fn match_non_ts_pseudo_class(
        &self,
        pseudo_class: &NonTSPseudoClass,
        _: &mut MatchingContext<SelectorImpl>,
    ) -> bool {
        match pseudo_class {
            NonTSPseudoClass::AnyLink | NonTSPseudoClass::Link => self.is_link(),
            NonTSPseudoClass::Checked => self.is_checked(),
            NonTSPseudoClass::Defined => self.store().flags(self.node()) & Flags::NOT_DEFINED == 0,
            NonTSPseudoClass::Disabled => {
                self.is_form_control() && self.has_attribute(&local_name!("disabled"))
            }
            NonTSPseudoClass::Enabled => {
                self.is_form_control() && !self.has_attribute(&local_name!("disabled"))
            }
            NonTSPseudoClass::Required => {
                self.is_form_control() && self.has_attribute(&local_name!("required"))
            }
            NonTSPseudoClass::Optional => {
                self.is_form_control() && !self.has_attribute(&local_name!("required"))
            }
            NonTSPseudoClass::Open => {
                (self.is_html(&local_name!("details")) || self.is_html(&local_name!("dialog")))
                    && self.has_attribute(&local_name!("open"))
            }
            NonTSPseudoClass::Lang(language) => self.language_matches(language),
            _ => false,
        }
    }

    fn match_pseudo_element(
        &self,
        _: &PseudoElement,
        _: &mut MatchingContext<SelectorImpl>,
    ) -> bool {
        false
    }

    fn apply_selector_flags(&self, _: ElementSelectorFlags) {}

    fn is_link(&self) -> bool {
        ElementRef::is_link(*self)
    }

    fn is_html_slot_element(&self) -> bool {
        self.is_html(&local_name!("slot"))
    }

    fn has_id(&self, id: &AtomIdent, case_sensitivity: CaseSensitivity) -> bool {
        self.0
            .id()
            .is_some_and(|own| case_sensitivity.eq_atom(own, id))
    }

    fn has_class(&self, name: &AtomIdent, case_sensitivity: CaseSensitivity) -> bool {
        self.0
            .classes()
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
        let store = self.store();
        !store
            .children(self.node())
            .any(|child| match store.node_type(child) {
                NodeType::Element => true,
                NodeType::Text | NodeType::CDataSection => !store.data(child).is_empty(),
                _ => false,
            })
    }

    fn is_root(&self) -> bool {
        let store = self.store();
        store
            .parent(self.node())
            .is_some_and(|parent| store.node_type(parent) == NodeType::Document)
    }

    fn add_element_unique_hashes(&self, _: &mut BloomFilter) -> bool {
        false
    }
}

pub struct Selectors(SelectorList<SelectorImpl>);

impl Selectors {
    pub fn parse(selectors: &str) -> Result<Self, DomError> {
        SelectorParser::parse_author_origin_no_namespace(selectors, &URL_DATA)
            .map(Self)
            .map_err(|_| DomError::Syntax)
    }
}

impl Tree {
    fn selector_quirks_mode(&self, node: NodeId) -> SelectorQuirksMode {
        match self.document(self.owner_document(node)).quirks_mode {
            QuirksMode::NoQuirks => SelectorQuirksMode::NoQuirks,
            QuirksMode::LimitedQuirks => SelectorQuirksMode::LimitedQuirks,
            QuirksMode::Quirks => SelectorQuirksMode::Quirks,
        }
    }

    fn matcher<'a>(
        &'a self,
        scope: NodeId,
        selectors: &'a Selectors,
    ) -> impl FnMut(NodeId) -> bool + 'a {
        let quirks_mode = self.selector_quirks_mode(scope);
        let scope = ElementRef::new(self, scope).map(|scope| scope.opaque());
        let mut caches = SelectorCaches::default();
        move |node| {
            let Some(element) = ElementRef::new(self, node) else {
                return false;
            };
            let mut context = MatchingContext::new(
                MatchingMode::Normal,
                None,
                &mut caches,
                quirks_mode,
                NeedsSelectorFlags::No,
                MatchingForInvalidation::No,
            );
            context.scope_element = scope;
            matches_selector_list(&selectors.0, &element, &mut context)
        }
    }

    pub fn query_selector(&self, root: NodeId, selectors: &Selectors) -> Option<NodeId> {
        let mut matches = self.matcher(root, selectors);
        self.descendants(root).find(|&node| matches(node))
    }

    pub fn query_selector_all(&self, root: NodeId, selectors: &Selectors) -> Vec<NodeId> {
        let mut matches = self.matcher(root, selectors);
        self.descendants(root)
            .filter(|&node| matches(node))
            .collect()
    }

    pub fn matches(&self, element: NodeId, selectors: &Selectors) -> bool {
        self.matcher(element, selectors)(element)
    }

    pub fn closest(&self, element: NodeId, selectors: &Selectors) -> Option<NodeId> {
        let mut matches = self.matcher(element, selectors);
        self.inclusive_ancestors(element)
            .find(|&node| matches(node))
    }
}
