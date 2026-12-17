use std::fmt;
use std::hash::{Hash, Hasher};
use std::sync::LazyLock;

use html5ever::{LocalName, Namespace, local_name, ns};
use icu_properties::CodePointMapData;
use icu_properties::props::BidiClass;
use selectors::attr::{AttrSelectorOperation, CaseSensitivity, NamespaceConstraint};
use selectors::bloom::{BLOOM_HASH_MASK, BloomFilter};
use selectors::context::{
    MatchingContext, MatchingForInvalidation, MatchingMode, NeedsSelectorFlags,
    QuirksMode as SelectorQuirksMode, SelectorCaches,
};
use selectors::matching::{ElementSelectorFlags, matches_selector_list};
use selectors::parser::Component;
use selectors::{Element, OpaqueElement, SelectorList};
use style::CaseSensitivityExt;
use style::selector_parser::{
    NonTSPseudoClass, PseudoElement, SelectorImpl, SelectorParser, extended_filtering,
};
use style::stylesheets::UrlExtraData;
use style::values::{AtomIdent, AtomString, GenericAtomIdent};
use style_dom::ElementState;

use crate::element::ElementRecord;
use crate::styling::opaque_element;
use crate::tree::{DomError, Field, Flags, NodeId, NodeType, QuirksMode, Store, Tree};

// HACK: every ElementState bit Servo can match is taken, and Servo never sets the Gecko-only
// DRAGOVER bit, so it marks elements whose state JavaScript has pushed.
pub(crate) const STATE_KNOWN: u64 = ElementState::DRAGOVER.bits();

// HACK: Stylo's invalidation map has no entry for the class prefix selector, so elements tested
// against one are marked and restyled with their subtree and later siblings when their class
// changes. Registering the selector in the invalidation map would remove this.
pub(crate) const CLASS_PREFIX_TESTED: usize = 1 << 20;

static HEADING_OFFSET: LazyLock<LocalName> = LazyLock::new(|| LocalName::from("headingoffset"));
static HEADING_RESET: LazyLock<LocalName> = LazyLock::new(|| LocalName::from("headingreset"));
static PSEUDO: LazyLock<LocalName> = LazyLock::new(|| LocalName::from("pseudo"));

fn heading_offset_value(value: &str) -> u64 {
    let value = value.trim_start_matches(['\t', '\n', '\x0c', '\r', ' ']);
    if value.starts_with('-') {
        return 0;
    }
    let value = value.strip_prefix('+').unwrap_or(value);
    let digits = value.len() - value.trim_start_matches(|c: char| c.is_ascii_digit()).len();
    match value[..digits].parse::<u64>() {
        Ok(number) => number.min(9),
        Err(_) if digits > 0 => 9,
        Err(_) => 0,
    }
}

const AUTO_DIRECTION_INPUT_TYPES: [&str; 10] = [
    "hidden", "text", "search", "tel", "url", "email", "password", "submit", "reset", "button",
];

const OTHER_INPUT_TYPES: [&str; 12] = [
    "checkbox",
    "radio",
    "file",
    "image",
    "color",
    "date",
    "datetime-local",
    "month",
    "week",
    "time",
    "number",
    "range",
];

#[derive(Clone, Copy)]
enum Direction {
    Ltr,
    Rtl,
    Auto,
}

impl Direction {
    const fn keyword(self) -> &'static str {
        match self {
            Self::Ltr => "ltr",
            Self::Rtl => "rtl",
            Self::Auto => "auto",
        }
    }
}

fn strong_direction(text: &str) -> Option<bool> {
    let classes = CodePointMapData::<BidiClass>::new();
    text.chars()
        .find_map(|character| match classes.get(character) {
            BidiClass::LeftToRight => Some(false),
            BidiClass::RightToLeft | BidiClass::ArabicLetter => Some(true),
            _ => None,
        })
}

pub(crate) static URL_DATA: LazyLock<UrlExtraData> =
    LazyLock::new(|| UrlExtraData::from(url::Url::parse("about:blank").expect("a valid URL")));

#[derive(Clone, Copy)]
pub struct ElementRef<'a>(pub(crate) &'a ElementRecord);

impl ElementRef<'_> {
    pub(crate) fn parts(&self) -> impl Iterator<Item = &str> {
        self.0
            .attribute(&ns!(), &local_name!("part"))
            .into_iter()
            .flat_map(str::split_ascii_whitespace)
    }

    pub(crate) fn exported_parts(&self) -> impl Iterator<Item = (&str, &str)> {
        self.0
            .attribute(&ns!(), &local_name!("exportparts"))
            .into_iter()
            .flat_map(|value| value.split(','))
            .filter_map(|entry| {
                let (inner, outer) = entry.split_once(':').unwrap_or((entry, entry));
                let (inner, outer) = (inner.trim(), outer.trim());
                let valid = |name: &str| {
                    !name.is_empty() && !name.contains(|c: char| c.is_ascii_whitespace())
                };
                (valid(inner) && valid(outer)).then_some((inner, outer))
            })
    }
}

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

    pub(crate) fn is_select_picker(self) -> bool {
        self.is_html(&local_name!("div"))
            && self.0.attribute(&ns!(), &PSEUDO) == Some("picker(select)")
            && self
                .containing_shadow_host()
                .is_some_and(|host| host.is_html(&local_name!("select")))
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
        if self.0.name.ns == ns!(svg) && self.0.name.local == local_name!("a") {
            return self.has_attribute(&local_name!("href"))
                || self
                    .0
                    .attribute(&ns!(xlink), &local_name!("href"))
                    .is_some();
        }
        (self.is_html(&local_name!("a")) || self.is_html(&local_name!("area")))
            && self.has_attribute(&local_name!("href"))
    }

    pub(crate) fn heading_state(self) -> ElementState {
        if self.0.name.ns != ns!(html) {
            return ElementState::empty();
        }
        let level: u64 = match self.0.name.local {
            local_name!("h1") => 1,
            local_name!("h2") => 2,
            local_name!("h3") => 3,
            local_name!("h4") => 4,
            local_name!("h5") => 5,
            local_name!("h6") => 6,
            _ => return ElementState::empty(),
        };
        let level = (level + self.heading_offset()).min(9);
        ElementState::from_bits_retain(level << style_dom::HEADING_LEVEL_OFFSET)
    }

    fn heading_offset(self) -> u64 {
        let store = self.store();
        if !store.any_heading_offset.get() {
            return 0;
        }
        let mut offset: u64 = 0;
        let mut current = Some(self.node());
        while let Some(node) = current {
            if let Some(element) = store.element(node)
                && element.name.ns == ns!(html)
            {
                offset += element
                    .attribute(&ns!(), &HEADING_OFFSET)
                    .map_or(0, heading_offset_value);
                if offset >= 9 || element.attribute(&ns!(), &HEADING_RESET).is_some() {
                    break;
                }
            }
            current = store.parent(node).map(|parent| {
                if store.is_shadow_root(parent) {
                    NodeId::new(store.get(parent, Field::Name)).unwrap_or(parent)
                } else {
                    parent
                }
            });
        }
        offset
    }

    pub(crate) fn direction_state(self) -> ElementState {
        if self.is_rtl() {
            ElementState::RTL
        } else {
            ElementState::LTR
        }
    }

    fn dir_attribute(self) -> Option<Direction> {
        if self.0.name.ns != ns!(html) {
            return None;
        }
        let value = self.0.attribute(&ns!(), &local_name!("dir"))?;
        [Direction::Ltr, Direction::Rtl, Direction::Auto]
            .into_iter()
            .find(|direction| value.eq_ignore_ascii_case(direction.keyword()))
    }

    fn is_auto_direction_control(self) -> bool {
        if self.is_html(&local_name!("textarea")) {
            return true;
        }
        self.is_html(&local_name!("input"))
            && self
                .0
                .attribute(&ns!(), &local_name!("type"))
                .is_none_or(|kind| {
                    AUTO_DIRECTION_INPUT_TYPES
                        .iter()
                        .any(|text| kind.eq_ignore_ascii_case(text))
                        || !OTHER_INPUT_TYPES
                            .iter()
                            .any(|other| kind.eq_ignore_ascii_case(other))
                })
    }

    fn is_telephone_input(self) -> bool {
        self.is_html(&local_name!("input"))
            && self
                .0
                .attribute(&ns!(), &local_name!("type"))
                .is_some_and(|kind| kind.eq_ignore_ascii_case("tel"))
    }

    fn is_rtl(self) -> bool {
        let store = self.store();
        if !store.any_dir_or_bdi.get() {
            return false;
        }
        let version = u64::from(store.dir_version.get());
        let cached = self.0.dir_cache.load(std::sync::atomic::Ordering::Relaxed);
        if (cached >> 2) == version && (cached & 3) != 0 {
            return (cached & 3) == 2;
        }
        let rtl = self.compute_is_rtl();
        self.0.dir_cache.store(
            (version << 2) | if rtl { 2 } else { 1 },
            std::sync::atomic::Ordering::Relaxed,
        );
        rtl
    }

    fn compute_is_rtl(self) -> bool {
        let store = self.store();
        let mut element = self;
        loop {
            match element.dir_attribute() {
                Some(Direction::Ltr) => return false,
                Some(Direction::Rtl) => return true,
                Some(Direction::Auto) => return element.auto_directionality().unwrap_or(false),
                None if element.is_telephone_input() => return false,
                None if element.is_html(&local_name!("bdi")) => {
                    return element.auto_directionality().unwrap_or(false);
                }
                None => {}
            }
            let Some(parent) = store.parent(element.node()) else {
                return false;
            };
            let parent = if store.is_shadow_root(parent) {
                NodeId::new(store.get(parent, Field::Name))
            } else {
                Some(parent)
            };
            match parent.and_then(|parent| Self::new(store, parent)) {
                Some(parent) => element = parent,
                None => return false,
            }
        }
    }

    fn auto_directionality(self) -> Option<bool> {
        let store = self.store();
        if self.is_auto_direction_control() {
            let value = if let Some(value) = store.control_values.get(&self.node()) {
                value.clone()
            } else if self.is_html(&local_name!("textarea")) {
                store
                    .children(self.node())
                    .filter(|&child| store.node_type(child) == NodeType::Text)
                    .map(|child| store.data(child))
                    .collect()
            } else {
                self.0
                    .attribute(&ns!(), &local_name!("value"))
                    .unwrap_or_default()
                    .to_owned()
            };
            return strong_direction(&value).or_else(|| (!value.is_empty()).then_some(false));
        }
        if self.shadow_host_of_slot().is_some()
            && let Some(nodes) = store.assigned_nodes.get(&self.node())
        {
            return nodes
                .iter()
                .find_map(|&child| match Self::new(store, child) {
                    Some(element) => element.contained_text_auto_directionality(true),
                    None => strong_direction(store.data(child)),
                });
        }
        self.contained_text_auto_directionality(false)
    }

    pub(crate) fn has_slotted_state(self) -> ElementState {
        let store = self.store();
        let has_slotted = self.shadow_host_of_slot().is_some()
            && store.assigned_nodes.get(&self.node()).is_some_and(|nodes| {
                nodes.iter().any(|&node| {
                    Self::new(store, node).is_none_or(|element| {
                        element.shadow_host_of_slot().is_none()
                            || !element.has_slotted_state().is_empty()
                    })
                })
            });
        if has_slotted {
            ElementState::HAS_SLOTTED
        } else {
            ElementState::empty()
        }
    }

    fn any_slotted_element(self, matches: &mut impl FnMut(Self) -> bool) -> bool {
        let store = self.store();
        self.shadow_host_of_slot().is_some()
            && store.assigned_nodes.get(&self.node()).is_some_and(|nodes| {
                nodes
                    .iter()
                    .filter_map(|&node| Self::new(store, node))
                    .any(|element| {
                        if element.shadow_host_of_slot().is_some() {
                            element.any_slotted_element(matches)
                        } else {
                            matches(element)
                        }
                    })
            })
    }

    fn shadow_host_of_slot(self) -> Option<Self> {
        let store = self.store();
        let root = store.root(self.node());
        if !self.is_html(&local_name!("slot")) || !store.is_shadow_root(root) {
            return None;
        }
        Self::new(store, NodeId::new(store.get(root, Field::Name))?)
    }

    fn contained_text_auto_directionality(self, can_exclude_root: bool) -> Option<bool> {
        if can_exclude_root && self.skips_auto_direction() {
            return None;
        }
        let store = self.store();
        let root = self.node();
        let mut node = store.first_child(root);
        while let Some(current) = node {
            if let Some(element) = Self::new(store, current) {
                if element.skips_auto_direction() {
                    node = store.following_skipping_children(current, root);
                    continue;
                }
                if let Some(host) = element.shadow_host_of_slot() {
                    return Some(host.is_rtl());
                }
            }
            if matches!(
                store.node_type(current),
                NodeType::Text | NodeType::CDataSection
            ) && let Some(rtl) = strong_direction(store.data(current))
            {
                return Some(rtl);
            }
            node = store.following(current, root);
        }
        None
    }

    fn skips_auto_direction(self) -> bool {
        self.0.name.ns == ns!(html)
            && (matches!(
                self.0.name.local,
                local_name!("bdi")
                    | local_name!("script")
                    | local_name!("style")
                    | local_name!("textarea")
            ) || self.dir_attribute().is_some())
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

    pub(crate) fn apply_control_states(self, state: &mut ElementState, raw: u64) {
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
            return;
        }
        let known = raw & STATE_KNOWN != 0;
        let bit = |flag: ElementState| raw & flag.bits() != 0;
        let form_control = self.is_form_control();
        state.set(
            ElementState::CHECKED,
            if known {
                bit(ElementState::CHECKED)
            } else {
                self.is_checked()
            },
        );
        state.set(
            ElementState::DISABLED,
            if known {
                bit(ElementState::DISABLED)
            } else {
                form_control && self.has_attribute(&local_name!("disabled"))
            },
        );
        state.set(
            ElementState::ENABLED,
            if known {
                bit(ElementState::ENABLED)
            } else {
                form_control && !self.has_attribute(&local_name!("disabled"))
            },
        );
        state.set(
            ElementState::REQUIRED,
            if known {
                bit(ElementState::REQUIRED)
            } else {
                form_control && self.has_attribute(&local_name!("required"))
            },
        );
        state.set(
            ElementState::OPTIONAL_,
            if known {
                bit(ElementState::OPTIONAL_)
            } else {
                form_control && !self.has_attribute(&local_name!("required"))
            },
        );
        let open = if self.is_html(&local_name!("select")) {
            known && bit(ElementState::OPEN)
        } else {
            (self.is_html(&local_name!("details")) || self.is_html(&local_name!("dialog")))
                && self.has_attribute(&local_name!("open"))
        };
        state.set(ElementState::OPEN, open);
    }

    pub(crate) fn language(self) -> Option<&'a str> {
        let store = self.store();
        let mut node = self.node();
        loop {
            if let Some(element) = store.element(node) {
                let language = element
                    .attribute(&ns!(xml), &local_name!("lang"))
                    .or_else(|| {
                        (element.name.ns == ns!(html) || element.name.ns == ns!(svg))
                            .then(|| element.attribute(&ns!(), &local_name!("lang")))
                            .flatten()
                    });
                if language.is_some() {
                    return language;
                }
            }
            let parent = if store.is_shadow_root(node) {
                NodeId::new(store.get(node, Field::Name))
            } else {
                store.parent(node)
            };
            match parent {
                Some(parent) => node = parent,
                None => break,
            }
        }
        (store.node_type(node) == NodeType::Document)
            .then(|| store.document(node).default_language.as_deref())
            .flatten()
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
        opaque_element(self.node())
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

    fn assigned_slot(&self) -> Option<Self> {
        let store = self.store();
        store
            .assigned_slot(self.node())
            .and_then(|slot| Self::new(store, slot))
    }

    fn containing_shadow_host(&self) -> Option<Self> {
        let store = self.store();
        let root = store.root(self.node());
        if !store.is_shadow_root(root) {
            return None;
        }
        Self::new(store, NodeId::new(store.get(root, Field::Name))?)
    }

    fn is_pseudo_element(&self) -> bool {
        self.is_select_picker()
    }

    fn pseudo_element_originating_element(&self) -> Option<Self> {
        if self.is_select_picker() {
            self.containing_shadow_host()
        } else {
            self.parent_element()
        }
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

    fn any_flattened_slotted_element<F: FnMut(Self) -> bool>(&self, mut matches: F) -> bool {
        self.any_slotted_element(&mut matches)
    }

    fn shadow_root_first_element_child(&self) -> Option<Self> {
        let store = self.store();
        store
            .children(self.0.shadow_root?)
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
        let state = self.0.state.load(std::sync::atomic::Ordering::Relaxed);
        match pseudo_class {
            NonTSPseudoClass::Dir(direction) => {
                let flag = direction.element_state();
                return !flag.is_empty() && self.direction_state().contains(flag);
            }
            NonTSPseudoClass::Heading(levels) => return levels.matches_state(self.heading_state()),
            NonTSPseudoClass::HasSlotted => return !self.has_slotted_state().is_empty(),
            NonTSPseudoClass::CustomState(state) => return self.has_custom_state(&state.0),
            NonTSPseudoClass::Paused | NonTSPseudoClass::Playing => {
                let paused = state & STATE_KNOWN == 0 || state & ElementState::PAUSED.bits() != 0;
                return (self.is_html(&local_name!("audio"))
                    || self.is_html(&local_name!("video")))
                    && paused == matches!(pseudo_class, NonTSPseudoClass::Paused);
            }
            _ => {}
        }
        if state & STATE_KNOWN != 0 {
            let flag = pseudo_class.state_flag();
            if !flag.is_empty()
                && !matches!(
                    pseudo_class,
                    NonTSPseudoClass::AnyLink
                        | NonTSPseudoClass::Link
                        | NonTSPseudoClass::Visited
                        | NonTSPseudoClass::Defined
                        | NonTSPseudoClass::Open
                )
            {
                return state & flag.bits() != 0;
            }
        }
        match pseudo_class {
            NonTSPseudoClass::AnyLink | NonTSPseudoClass::Link => self.is_link(),
            NonTSPseudoClass::ReadOnly => true,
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
                if self.is_html(&local_name!("select")) {
                    return state & ElementState::OPEN.bits() != 0;
                }
                (self.is_html(&local_name!("details")) || self.is_html(&local_name!("dialog")))
                    && self.has_attribute(&local_name!("open"))
            }
            NonTSPseudoClass::Lang(range) => {
                extended_filtering(self.language().unwrap_or_default(), range)
            }
            _ => false,
        }
    }

    fn match_pseudo_element(
        &self,
        pseudo: &PseudoElement,
        _: &mut MatchingContext<SelectorImpl>,
    ) -> bool {
        matches!(pseudo, PseudoElement::Picker) && self.is_select_picker()
    }

    fn apply_selector_flags(&self, flags: ElementSelectorFlags) {
        let own = flags.for_self();
        if !own.is_empty() {
            self.0
                .selector_flags
                .fetch_or(own.bits(), std::sync::atomic::Ordering::Relaxed);
        }
        let parent = flags.for_parent();
        if !parent.is_empty()
            && let Some(parent_element) = self.parent_element()
        {
            parent_element
                .0
                .selector_flags
                .fetch_or(parent.bits(), std::sync::atomic::Ordering::Relaxed);
        }
    }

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

    fn has_class_prefix(&self, prefix: &AtomIdent, case_sensitivity: CaseSensitivity) -> bool {
        self.0
            .selector_flags
            .fetch_or(CLASS_PREFIX_TESTED, std::sync::atomic::Ordering::Relaxed);
        self.0
            .classes()
            .iter()
            .any(|class| case_sensitivity.class_has_prefix(class, prefix))
    }

    fn has_custom_state(&self, name: &AtomIdent) -> bool {
        self.0.custom_states.contains(&name.0)
    }

    fn imported_part(&self, name: &AtomIdent) -> Option<AtomIdent> {
        self.exported_parts()
            .find(|&(_, outer)| *name.0 == *outer)
            .map(|(inner, _)| AtomIdent::from(inner))
    }

    fn is_part(&self, name: &AtomIdent) -> bool {
        self.parts().any(|part| *name.0 == *part)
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

    fn add_element_unique_hashes(&self, filter: &mut BloomFilter) -> bool {
        style::bloom::each_relevant_element_hash(*self, |hash| {
            filter.insert_hash(hash & BLOOM_HASH_MASK);
        });
        true
    }
}

pub struct Selectors(SelectorList<SelectorImpl>);

impl Selectors {
    pub fn parse(selectors: &str) -> Result<Self, DomError> {
        crate::styling::enable_preferences();
        SelectorParser::parse_author_origin_no_namespace(selectors, &URL_DATA)
            .map(Self)
            .map_err(|_| DomError::Syntax)
    }

    fn subject_id(&self) -> Option<&style::Atom> {
        let [selector] = self.0.slice() else {
            return None;
        };
        selector.iter().find_map(|component| match component {
            Component::ID(id) => Some(&id.0),
            _ => None,
        })
    }

    fn has_combinator(&self) -> bool {
        self.0.slice().iter().any(|selector| {
            selector
                .iter_raw_match_order()
                .any(|component| matches!(component, Component::Combinator(_)))
        })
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
    ) -> impl FnMut(NodeId, Option<&BloomFilter>) -> bool + 'a {
        let quirks_mode = self.selector_quirks_mode(scope);
        let scope_element = ElementRef::new(self, scope);
        let current_host = match scope_element {
            Some(element) => element.containing_shadow_host(),
            None if self.is_shadow_root(scope) => self
                .shadow_host(scope)
                .and_then(|host| ElementRef::new(self, host)),
            None => None,
        }
        .map(|host| host.opaque());
        let scope = scope_element.map(|scope| scope.opaque());
        let mut caches = SelectorCaches::default();
        move |node, bloom| {
            let Some(element) = ElementRef::new(self, node) else {
                return false;
            };
            let mut context = MatchingContext::new(
                MatchingMode::Normal,
                bloom,
                &mut caches,
                quirks_mode,
                NeedsSelectorFlags::No,
                MatchingForInvalidation::No,
            );
            context.scope_element = scope;
            context.current_host = current_host;
            matches_selector_list(&selectors.0, element, &mut context)
        }
    }

    fn cmp_descendants(&self, root: NodeId, left: NodeId, right: NodeId) -> std::cmp::Ordering {
        if left == right {
            return std::cmp::Ordering::Equal;
        }
        let chain = |mut node: NodeId| {
            let mut path = Vec::new();
            while node != root {
                path.push(node);
                let Some(parent) = self.parent(node) else {
                    break;
                };
                node = parent;
            }
            path
        };
        let path_a = chain(left);
        let path_b = chain(right);
        let mut iter_a = path_a.iter().rev();
        let mut iter_b = path_b.iter().rev();
        loop {
            match (iter_a.next(), iter_b.next()) {
                (Some(&ca), Some(&cb)) if ca == cb => {}
                (Some(&ca), Some(&cb)) => {
                    return if std::iter::successors(self.next_sibling(ca), |&n| {
                        self.next_sibling(n)
                    })
                    .any(|sibling| sibling == cb)
                    {
                        std::cmp::Ordering::Less
                    } else {
                        std::cmp::Ordering::Greater
                    };
                }
                (None, Some(_)) => return std::cmp::Ordering::Less,
                (Some(_), None) => return std::cmp::Ordering::Greater,
                (None, None) => return std::cmp::Ordering::Equal,
            }
        }
    }

    fn id_candidates(
        &self,
        root: NodeId,
        selectors: &Selectors,
        matches: &mut impl FnMut(NodeId, Option<&BloomFilter>) -> bool,
    ) -> Option<Vec<NodeId>> {
        if !self.is_connected(root) || self.selector_quirks_mode(root) == SelectorQuirksMode::Quirks
        {
            return None;
        }
        let id = selectors.subject_id()?;
        let Some(bucket) = self.store.named.get(id) else {
            return Some(Vec::new());
        };
        let mut found = Vec::new();
        for candidate in bucket.iter() {
            if candidate != root
                && self.is_inclusive_ancestor(root, candidate)
                && matches(candidate, None)
            {
                found.push(candidate);
                if found.len() > 8 {
                    return None;
                }
            }
        }
        if found.len() > 1 {
            found.sort_by(|&a, &b| self.cmp_descendants(root, a, b));
        }
        Some(found)
    }

    fn seed_bloom(&self, root: NodeId) -> Box<BloomFilter> {
        let mut bloom = Box::new(BloomFilter::new());
        for ancestor in self.inclusive_ancestors(root) {
            if let Some(element) = ElementRef::new(&self.store, ancestor) {
                style::bloom::each_relevant_element_hash(element, |hash| {
                    bloom.insert_hash(hash & BLOOM_HASH_MASK);
                });
            }
        }
        bloom
    }

    fn query_dfs(&self, root: NodeId, selectors: &Selectors, first_only: bool) -> Vec<NodeId> {
        enum Step {
            Enter(NodeId),
            Exit(NodeId),
        }
        let mut matches = self.matcher(root, selectors);
        if let Some(found) = self.id_candidates(root, selectors, &mut matches) {
            return found;
        }
        if !selectors.has_combinator() {
            if first_only {
                return self
                    .descendants(root)
                    .find(|&node| matches(node, None))
                    .into_iter()
                    .collect();
            }
            return self
                .descendants(root)
                .filter(|&node| matches(node, None))
                .collect();
        }
        let mut out = Vec::new();
        let mut bloom = self.seed_bloom(root);
        let mut stack = Vec::new();
        let mut child = self.last_child(root);
        while let Some(node) = child {
            stack.push(Step::Enter(node));
            child = self.previous_sibling(node);
        }
        while let Some(step) = stack.pop() {
            match step {
                Step::Enter(node) => {
                    let Some(element) = ElementRef::new(&self.store, node) else {
                        continue;
                    };
                    if matches(node, Some(&bloom)) {
                        out.push(node);
                        if first_only {
                            return out;
                        }
                    }
                    if self.first_child(node).is_some() {
                        stack.push(Step::Exit(node));
                        style::bloom::each_relevant_element_hash(element, |hash| {
                            bloom.insert_hash(hash & BLOOM_HASH_MASK);
                        });
                        let mut sub = self.last_child(node);
                        while let Some(next) = sub {
                            stack.push(Step::Enter(next));
                            sub = self.previous_sibling(next);
                        }
                    }
                }
                Step::Exit(node) => {
                    if let Some(element) = ElementRef::new(&self.store, node) {
                        style::bloom::each_relevant_element_hash(element, |hash| {
                            bloom.remove_hash(hash & BLOOM_HASH_MASK);
                        });
                    }
                }
            }
        }
        out
    }

    pub fn query_selector(&self, root: NodeId, selectors: &Selectors) -> Option<NodeId> {
        self.query_dfs(root, selectors, true).into_iter().next()
    }

    pub fn query_selector_all(&self, root: NodeId, selectors: &Selectors) -> Vec<NodeId> {
        self.query_dfs(root, selectors, false)
    }

    pub fn matches(&self, element: NodeId, selectors: &Selectors) -> bool {
        self.matcher(element, selectors)(element, None)
    }

    pub fn closest(&self, element: NodeId, selectors: &Selectors) -> Option<NodeId> {
        let mut matches = self.matcher(element, selectors);
        self.inclusive_ancestors(element)
            .find(|&node| matches(node, None))
    }
}
