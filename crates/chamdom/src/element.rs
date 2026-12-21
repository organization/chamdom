use std::fmt;
use std::ops::Deref;
use std::ptr::NonNull;
use std::sync::OnceLock;
use std::sync::atomic::{AtomicBool, AtomicU64, AtomicUsize};

use html5ever::tendril::StrTendril;
use html5ever::{LocalName, Namespace, QualName, local_name, ns};
use style::Atom;
use style::properties::PropertyDeclarationBlock;
use style::servo_arc::Arc;
use style::shared_lock::Locked;

use crate::styling::StyleSlot;
use crate::tree::{NodeId, Store};

const INLINE_ATTR_CAP: usize = 22;

#[derive(Clone)]
enum AttrRepr {
    Inline { len: u8, buf: [u8; INLINE_ATTR_CAP] },
    Heap(String),
}

#[derive(Clone)]
pub struct AttrValue(AttrRepr);

impl AttrValue {
    #[allow(clippy::cast_possible_truncation)]
    fn inline(value: &str) -> AttrRepr {
        debug_assert!(value.len() <= INLINE_ATTR_CAP);
        let mut buf = [0_u8; INLINE_ATTR_CAP];
        buf[..value.len()].copy_from_slice(value.as_bytes());
        AttrRepr::Inline {
            len: value.len() as u8,
            buf,
        }
    }

    pub fn as_str(&self) -> &str {
        match &self.0 {
            AttrRepr::Inline { len, buf } => {
                // SAFETY: `AttrRepr::Inline` only stores valid UTF-8 sequences of length `<= INLINE_ATTR_CAP`.
                unsafe { std::str::from_utf8_unchecked(&buf[..usize::from(*len)]) }
            }
            AttrRepr::Heap(value) => value.as_str(),
        }
    }

    pub fn set(&mut self, value: &str) {
        if value.len() <= INLINE_ATTR_CAP {
            self.0 = Self::inline(value);
        } else if let AttrRepr::Heap(existing) = &mut self.0 {
            value.clone_into(existing);
        } else {
            self.0 = AttrRepr::Heap(value.to_owned());
        }
    }

    pub fn clear(&mut self) {
        match &mut self.0 {
            AttrRepr::Inline { len, .. } => *len = 0,
            AttrRepr::Heap(value) => value.clear(),
        }
    }

    pub fn push(&mut self, ch: char) {
        let mut encoded = [0_u8; 4];
        self.push_str(ch.encode_utf8(&mut encoded));
    }

    #[allow(clippy::cast_possible_truncation)]
    pub fn push_str(&mut self, value: &str) {
        match &mut self.0 {
            AttrRepr::Inline { len, buf } => {
                let current = usize::from(*len);
                let next = current + value.len();
                if next <= INLINE_ATTR_CAP {
                    buf[current..next].copy_from_slice(value.as_bytes());
                    *len = next as u8;
                } else {
                    let mut owned = String::with_capacity(next);
                    // SAFETY: `buf[..current]` only stores valid UTF-8 sequences.
                    owned.push_str(unsafe { std::str::from_utf8_unchecked(&buf[..current]) });
                    owned.push_str(value);
                    self.0 = AttrRepr::Heap(owned);
                }
            }
            AttrRepr::Heap(existing) => existing.push_str(value),
        }
    }
}

impl Default for AttrValue {
    fn default() -> Self {
        Self(AttrRepr::Inline {
            len: 0,
            buf: [0; INLINE_ATTR_CAP],
        })
    }
}

impl Deref for AttrValue {
    type Target = str;

    fn deref(&self) -> &str {
        self.as_str()
    }
}

impl AsRef<str> for AttrValue {
    fn as_ref(&self) -> &str {
        self.as_str()
    }
}

impl fmt::Debug for AttrValue {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        self.as_str().fmt(f)
    }
}

impl fmt::Display for AttrValue {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        self.as_str().fmt(f)
    }
}

impl PartialEq for AttrValue {
    fn eq(&self, other: &Self) -> bool {
        self.as_str() == other.as_str()
    }
}

impl Eq for AttrValue {}

impl PartialEq<str> for AttrValue {
    fn eq(&self, other: &str) -> bool {
        self.as_str() == other
    }
}

impl PartialEq<&str> for AttrValue {
    fn eq(&self, other: &&str) -> bool {
        self.as_str() == *other
    }
}

impl PartialEq<String> for AttrValue {
    fn eq(&self, other: &String) -> bool {
        self.as_str() == other.as_str()
    }
}

impl PartialEq<AttrValue> for str {
    fn eq(&self, other: &AttrValue) -> bool {
        self == other.as_str()
    }
}

impl PartialEq<AttrValue> for &str {
    fn eq(&self, other: &AttrValue) -> bool {
        *self == other.as_str()
    }
}

impl PartialEq<AttrValue> for String {
    fn eq(&self, other: &AttrValue) -> bool {
        self.as_str() == other.as_str()
    }
}

impl From<&str> for AttrValue {
    fn from(value: &str) -> Self {
        if value.len() <= INLINE_ATTR_CAP {
            Self(Self::inline(value))
        } else {
            Self(AttrRepr::Heap(value.to_owned()))
        }
    }
}

impl From<String> for AttrValue {
    fn from(value: String) -> Self {
        if value.len() <= INLINE_ATTR_CAP {
            Self::from(value.as_str())
        } else {
            Self(AttrRepr::Heap(value))
        }
    }
}

impl From<StrTendril> for AttrValue {
    fn from(value: StrTendril) -> Self {
        Self::from(&*value)
    }
}

impl From<AttrValue> for String {
    fn from(value: AttrValue) -> Self {
        match value.0 {
            AttrRepr::Inline { len, buf } => {
                // SAFETY: `AttrRepr::Inline` only stores valid UTF-8 sequences of length `<= INLINE_ATTR_CAP`.
                unsafe { std::str::from_utf8_unchecked(&buf[..usize::from(len)]) }.to_owned()
            }
            AttrRepr::Heap(string) => string,
        }
    }
}

#[derive(Clone)]
pub struct Attribute {
    pub name: QualName,
    pub value: AttrValue,
}

impl Attribute {
    pub fn qualified_name(&self) -> String {
        qualified_name(&self.name)
    }

    pub fn has_qualified_name(&self, qualified_name: &str) -> bool {
        match &self.name.prefix {
            Some(prefix) => qualified_name
                .strip_prefix(&**prefix)
                .and_then(|rest| rest.strip_prefix(':'))
                .is_some_and(|local| local == &*self.name.local),
            None => qualified_name == &*self.name.local,
        }
    }
}

pub fn has_registry_attribute(attributes: &[Attribute]) -> bool {
    attributes.iter().any(|attribute| {
        attribute.name.ns == ns!() && &*attribute.name.local == "customelementregistry"
    })
}

pub fn qualified_name(name: &QualName) -> String {
    match &name.prefix {
        Some(prefix) => format!("{prefix}:{}", name.local),
        None => name.local.to_string(),
    }
}

pub struct ElementRecord {
    pub(crate) node: NodeId,
    store: NonNull<Store>,
    pub name: QualName,
    pub attributes: Vec<Attribute>,
    pub(crate) id: Option<Atom>,
    classes: OnceLock<Box<[Atom]>>,
    pub(crate) custom_states: Vec<Atom>,
    pub(crate) template_contents: Option<NodeId>,
    pub(crate) shadow_root: Option<NodeId>,
    pub(crate) style: StyleSlot,
    pub(crate) selector_flags: AtomicUsize,
    pub(crate) dirty_descendants: AtomicBool,
    pub(crate) has_snapshot: AtomicBool,
    pub(crate) handled_snapshot: AtomicBool,
    pub(crate) state: AtomicU64,
    pub(crate) root: AtomicU64,
    pub(crate) dir_cache: AtomicU64,
    pub(crate) inline_style: Option<(String, Arc<Locked<PropertyDeclarationBlock>>)>,
    pub(crate) presentational_hints: OnceLock<Option<Arc<Locked<PropertyDeclarationBlock>>>>,
}

impl ElementRecord {
    pub(crate) fn new_with_id(
        node: NodeId,
        store: NonNull<Store>,
        name: QualName,
        attributes: Vec<Attribute>,
        id: Option<Atom>,
    ) -> Self {
        Self {
            node,
            store,
            name,
            attributes,
            id,
            classes: OnceLock::new(),
            custom_states: Vec::new(),
            template_contents: None,
            shadow_root: None,
            style: StyleSlot::default(),
            selector_flags: AtomicUsize::new(0),
            dirty_descendants: AtomicBool::new(false),
            has_snapshot: AtomicBool::new(false),
            handled_snapshot: AtomicBool::new(false),
            state: AtomicU64::new(0),
            root: AtomicU64::new(0),
            dir_cache: AtomicU64::new(0),
            inline_style: None,
            presentational_hints: OnceLock::new(),
        }
    }

    pub(crate) fn clear(&mut self) {
        self.attributes = Vec::new();
        self.id = None;
        self.classes = OnceLock::new();
        self.custom_states = Vec::new();
        self.template_contents = None;
        self.shadow_root = None;
        self.style = StyleSlot::default();
        self.state = AtomicU64::new(0);
        self.dir_cache = AtomicU64::new(0);
        self.inline_style = None;
        self.presentational_hints = OnceLock::new();
    }

    pub fn node(&self) -> NodeId {
        self.node
    }

    pub fn store(&self) -> &Store {
        // SAFETY: the pointer is the root pointer every reference to the store derives from, so
        // reading through it does not outlive a reborrow. Records live inside that store and
        // `&self` borrows it shared, so it is alive and not mutably borrowed while the result is.
        unsafe { self.store.as_ref() }
    }

    pub fn attribute(&self, namespace: &Namespace, local: &LocalName) -> Option<&str> {
        self.attributes
            .iter()
            .find(|attribute| attribute.name.ns == *namespace && attribute.name.local == *local)
            .map(|attribute| attribute.value.as_str())
    }

    pub fn attribute_by_qualified_name(&self, qualified_name: &str) -> Option<&Attribute> {
        self.attributes
            .iter()
            .find(|attribute| attribute.has_qualified_name(qualified_name))
    }

    pub fn id(&self) -> Option<&Atom> {
        self.id.as_ref()
    }

    pub fn classes(&self) -> &[Atom] {
        self.classes.get_or_init(|| {
            self.attribute(&ns!(), &local_name!("class"))
                .map(split_classes)
                .unwrap_or_default()
        })
    }

    pub fn template_contents(&self) -> Option<NodeId> {
        self.template_contents
    }

    pub(crate) fn refresh_selectors(&mut self) {
        let id = self.attribute(&ns!(), &local_name!("id"));
        self.id = id.filter(|id| !id.is_empty()).map(Atom::from);
        self.classes = OnceLock::new();
        self.presentational_hints = OnceLock::new();
    }

    pub(crate) fn refresh_selector_for(&mut self, namespace: &Namespace, local: &LocalName) {
        if *namespace != ns!() {
            return;
        }
        if *local == local_name!("id") {
            let id = self.attribute(&ns!(), &local_name!("id"));
            self.id = id.filter(|id| !id.is_empty()).map(Atom::from);
        } else if *local == local_name!("class") {
            self.classes = OnceLock::new();
        } else {
            self.presentational_hints = OnceLock::new();
        }
    }
}

fn split_classes(classes: &str) -> Box<[Atom]> {
    if classes.len() < 16 {
        return classes.split_ascii_whitespace().map(Atom::from).collect();
    }
    let mut out = Vec::new();
    crate::simd::split_ascii_whitespace(classes, |token| out.push(Atom::from(token)));
    out.into_boxed_slice()
}
