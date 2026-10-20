use std::cell::UnsafeCell;
use std::pin::Pin;
use std::ptr::NonNull;
use std::sync::atomic::{AtomicBool, AtomicUsize};

use chamdom::{Atoms, Kind, NodeId, Tree};
use markup5ever::{LocalName, Namespace, ns};
use style::Atom;
use style::data::{ElementDataMut, ElementDataRef, ElementDataWrapper};
use style::shared_lock::SharedRwLock;

#[derive(Default)]
pub struct StyleData(UnsafeCell<Option<ElementDataWrapper>>);

// SAFETY: Stylo's traversal gives each thread exclusive access to the elements it styles,
// and readers only borrow the data after the traversal has finished.
unsafe impl Sync for StyleData {}

impl StyleData {
    pub unsafe fn ensure(&self) -> ElementDataMut<'_> {
        // SAFETY: the caller is the style traversal, which owns this element right now.
        unsafe { &mut *self.0.get() }
            .get_or_insert_with(ElementDataWrapper::default)
            .borrow_mut()
    }

    pub unsafe fn clear(&self) {
        // SAFETY: the caller is the style traversal, which owns this element right now.
        unsafe { *self.0.get() = None };
    }

    pub fn get(&self) -> Option<ElementDataRef<'_>> {
        // SAFETY: shared reads happen outside the traversal or on elements it already finished.
        unsafe { &*self.0.get() }
            .as_ref()
            .map(ElementDataWrapper::borrow)
    }

    pub unsafe fn get_mut(&self) -> Option<ElementDataMut<'_>> {
        // SAFETY: the caller is the style traversal, which owns this element right now.
        unsafe { &*self.0.get() }
            .as_ref()
            .map(ElementDataWrapper::borrow_mut)
    }
}

pub struct ElementInfo {
    pub node: NodeId,
    document: NonNull<Document>,
    pub name: LocalName,
    pub namespace: Namespace,
    pub id: Option<Atom>,
    pub classes: Vec<Atom>,
    pub attributes: Vec<(LocalName, String)>,
    pub style: StyleData,
    pub selector_flags: AtomicUsize,
    pub dirty_descendants: AtomicBool,
    pub handled_snapshot: AtomicBool,
}

impl ElementInfo {
    pub fn document(&self) -> &Document {
        // SAFETY: records live inside the boxed document they point to, so the document outlives them.
        unsafe { self.document.as_ref() }
    }
}

// SAFETY: the back-pointer only ever gives out shared references to the document.
unsafe impl Send for ElementInfo {}

// SAFETY: the back-pointer only ever gives out shared references to the document.
unsafe impl Sync for ElementInfo {}

pub struct Document {
    pub tree: Tree,
    pub root: NodeId,
    pub lock: SharedRwLock,
    elements: Vec<Option<ElementInfo>>,
}

impl Document {
    pub fn new(tree: Tree, root: NodeId, atoms: &Atoms) -> Pin<Box<Self>> {
        let mut elements: Vec<Option<ElementInfo>> = Vec::new();
        for node in tree.descendants(root) {
            if tree.kind(node) != Kind::Element {
                continue;
            }
            let attributes: Vec<(LocalName, String)> = tree
                .attributes(node)
                .map(|(name, value)| (LocalName::from(atoms.name(name)), value.to_owned()))
                .collect();
            let value_of = |name: &str| {
                attributes
                    .iter()
                    .find(|(local, _)| &**local == name)
                    .map(|(_, value)| value.as_str())
            };
            let info = ElementInfo {
                node,
                document: NonNull::dangling(),
                name: LocalName::from(atoms.name(tree.name(node))),
                namespace: ns!(html),
                id: value_of("id").map(Atom::from),
                classes: value_of("class")
                    .map(|classes| classes.split_ascii_whitespace().map(Atom::from).collect())
                    .unwrap_or_default(),
                attributes: attributes.clone(),
                style: StyleData::default(),
                selector_flags: AtomicUsize::new(0),
                dirty_descendants: AtomicBool::new(true),
                handled_snapshot: AtomicBool::new(false),
            };
            let slot = node.get() as usize;
            if elements.len() <= slot {
                elements.resize_with(slot + 1, || None);
            }
            elements[slot] = Some(info);
        }
        let mut document = Box::new(Self {
            tree,
            root,
            lock: SharedRwLock::new(),
            elements,
        });
        let address = NonNull::from(&*document);
        for info in document.elements.iter_mut().flatten() {
            info.document = address;
        }
        Box::into_pin(document)
    }

    pub fn element(&self, node: NodeId) -> Option<&ElementInfo> {
        self.elements.get(node.get() as usize)?.as_ref()
    }

    pub fn document_element(&self) -> NodeId {
        self.tree
            .descendants(self.root)
            .find(|&node| self.tree.kind(node) == Kind::Element)
            .expect("the document has an html element")
    }
}
