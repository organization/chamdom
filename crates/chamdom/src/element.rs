use std::ptr::NonNull;
use std::sync::atomic::{AtomicBool, AtomicU64, AtomicUsize};

use html5ever::{LocalName, Namespace, QualName, local_name, ns};
use style::Atom;
use style::properties::PropertyDeclarationBlock;
use style::servo_arc::Arc;
use style::shared_lock::Locked;

use crate::styling::StyleSlot;
use crate::tree::{NodeId, Store};

#[derive(Clone)]
pub struct Attribute {
    pub name: QualName,
    pub value: String,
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
    pub(crate) classes: Vec<Atom>,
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
}

impl ElementRecord {
    pub(crate) fn new(
        node: NodeId,
        store: NonNull<Store>,
        name: QualName,
        attributes: Vec<Attribute>,
    ) -> Self {
        let mut record = Self {
            node,
            store,
            name,
            attributes,
            id: None,
            classes: Vec::new(),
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
        };
        record.refresh_selectors();
        record
    }

    pub(crate) fn clear(&mut self) {
        self.attributes = Vec::new();
        self.id = None;
        self.classes = Vec::new();
        self.custom_states = Vec::new();
        self.template_contents = None;
        self.shadow_root = None;
        self.style = StyleSlot::default();
        self.state = AtomicU64::new(0);
        self.dir_cache = AtomicU64::new(0);
        self.inline_style = None;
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
        &self.classes
    }

    pub fn template_contents(&self) -> Option<NodeId> {
        self.template_contents
    }

    pub(crate) fn refresh_selectors(&mut self) {
        let id = self.attribute(&ns!(), &local_name!("id"));
        self.id = id.filter(|id| !id.is_empty()).map(Atom::from);
        self.classes = self
            .attribute(&ns!(), &local_name!("class"))
            .map(split_classes)
            .unwrap_or_default();
    }

    pub(crate) fn refresh_selector_for(&mut self, namespace: &Namespace, local: &LocalName) {
        if *namespace != ns!() {
            return;
        }
        if *local == local_name!("id") {
            let id = self.attribute(&ns!(), &local_name!("id"));
            self.id = id.filter(|id| !id.is_empty()).map(Atom::from);
        } else if *local == local_name!("class") {
            self.classes = self
                .attribute(&ns!(), &local_name!("class"))
                .map(split_classes)
                .unwrap_or_default();
        }
    }
}

fn split_classes(classes: &str) -> Vec<Atom> {
    if classes.len() < 16 {
        return classes.split_ascii_whitespace().map(Atom::from).collect();
    }
    let mut out = Vec::new();
    crate::simd::split_ascii_whitespace(classes, |token| out.push(Atom::from(token)));
    out
}
