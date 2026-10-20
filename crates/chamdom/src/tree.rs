use std::iter;
use std::num::NonZeroU32;
use std::sync::Arc;
use std::sync::atomic::AtomicU32;
use std::sync::atomic::Ordering::Relaxed;

pub type Page = Arc<[AtomicU32]>;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub struct NodeId(NonZeroU32);

impl NodeId {
    pub fn new(raw: u32) -> Option<Self> {
        NonZeroU32::new(raw).map(Self)
    }

    pub fn get(self) -> u32 {
        self.0.get()
    }

    fn slot(self) -> usize {
        self.0.get() as usize
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Kind {
    Element = 1,
    Text = 3,
    Comment = 8,
    Document = 9,
    DocumentType = 10,
    DocumentFragment = 11,
}

impl Kind {
    const MASK: u32 = 0xF;

    fn from_raw(raw: u32) -> Self {
        match raw & Self::MASK {
            1 => Self::Element,
            3 => Self::Text,
            8 => Self::Comment,
            9 => Self::Document,
            10 => Self::DocumentType,
            11 => Self::DocumentFragment,
            other => unreachable!("node kind {other} is not stored by this tree"),
        }
    }
}

#[derive(Clone, Copy)]
pub enum Field {
    Parent,
    FirstChild,
    LastChild,
    PreviousSibling,
    NextSibling,
    Kind,
    Name,
    ChildVersion,
}

impl Field {
    pub const COUNT: usize = 8;
}

#[derive(Clone, Copy)]
pub enum Header {
    NextSlot,
    PageCount,
}

impl Header {
    pub const COUNT: usize = 2;
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum DomError {
    HierarchyRequest,
    NotFound,
}

struct Attribute {
    name: u32,
    value: String,
}

pub struct Tree {
    header: Page,
    pages: Vec<Page>,
    attributes: Vec<Vec<Attribute>>,
    data: Vec<String>,
}

impl Default for Tree {
    fn default() -> Self {
        let tree = Self {
            header: zeroed_page(Header::COUNT),
            pages: Vec::new(),
            attributes: Vec::new(),
            data: Vec::new(),
        };
        tree.set_header(Header::NextSlot, 1);
        tree
    }
}

impl Tree {
    pub const FIRST_PAGE_SLOTS: usize = 256;

    pub fn header(&self) -> &Page {
        &self.header
    }

    pub fn pages(&self) -> &[Page] {
        &self.pages
    }

    pub fn reserve(&mut self, slots: usize) {
        while self.capacity() < slots {
            let page_slots = Self::FIRST_PAGE_SLOTS << self.pages.len();
            self.pages.push(zeroed_page(page_slots * Field::COUNT));
        }
        self.set_header(Header::PageCount, to_u32(self.pages.len()));
    }

    fn capacity(&self) -> usize {
        ((1 << self.pages.len()) - 1) * Self::FIRST_PAGE_SLOTS
    }

    fn header_value(&self, field: Header) -> u32 {
        self.header[field as usize].load(Relaxed)
    }

    fn set_header(&self, field: Header, value: u32) {
        self.header[field as usize].store(value, Relaxed);
    }

    fn cell(&self, node: NodeId, field: Field) -> &AtomicU32 {
        let (page, offset) = locate(node.slot());
        &self.pages[page][offset * Field::COUNT + field as usize]
    }

    pub fn get(&self, node: NodeId, field: Field) -> u32 {
        self.cell(node, field).load(Relaxed)
    }

    fn set(&self, node: NodeId, field: Field, value: u32) {
        self.cell(node, field).store(value, Relaxed);
    }

    fn link(&self, node: NodeId, field: Field) -> Option<NodeId> {
        NodeId::new(self.get(node, field))
    }

    fn set_link(&self, node: NodeId, field: Field, target: Option<NodeId>) {
        self.set(node, field, target.map_or(0, NodeId::get));
    }

    pub fn parent(&self, node: NodeId) -> Option<NodeId> {
        self.link(node, Field::Parent)
    }

    pub fn first_child(&self, node: NodeId) -> Option<NodeId> {
        self.link(node, Field::FirstChild)
    }

    pub fn last_child(&self, node: NodeId) -> Option<NodeId> {
        self.link(node, Field::LastChild)
    }

    pub fn previous_sibling(&self, node: NodeId) -> Option<NodeId> {
        self.link(node, Field::PreviousSibling)
    }

    pub fn next_sibling(&self, node: NodeId) -> Option<NodeId> {
        self.link(node, Field::NextSibling)
    }

    pub fn kind(&self, node: NodeId) -> Kind {
        Kind::from_raw(self.get(node, Field::Kind))
    }

    pub fn name(&self, node: NodeId) -> u32 {
        self.get(node, Field::Name)
    }

    pub fn inclusive_ancestors(&self, node: NodeId) -> impl Iterator<Item = NodeId> + '_ {
        iter::successors(Some(node), |&node| self.parent(node))
    }

    pub fn descendants(&self, root: NodeId) -> impl Iterator<Item = NodeId> + '_ {
        iter::successors(self.first_child(root), move |&node| {
            self.first_child(node).or_else(|| {
                self.inclusive_ancestors(node)
                    .take_while(|&ancestor| ancestor != root)
                    .find_map(|ancestor| self.next_sibling(ancestor))
            })
        })
    }

    pub fn create_document(&mut self) -> NodeId {
        self.allocate(Kind::Document, 0)
    }

    pub fn create_element(&mut self, name: u32) -> NodeId {
        self.allocate(Kind::Element, name)
    }

    pub fn create_text(&mut self, data: &str) -> NodeId {
        let node = self.allocate(Kind::Text, 0);
        data.clone_into(self.data_mut(node));
        node
    }

    fn allocate(&mut self, kind: Kind, name: u32) -> NodeId {
        let slot = self.header_value(Header::NextSlot);
        self.reserve(slot as usize + 1);
        self.set_header(Header::NextSlot, slot + 1);
        let node = NodeId::new(slot).expect("slot 0 is never allocated");
        self.set(node, Field::Kind, kind as u32);
        self.set(node, Field::Name, name);
        node
    }

    pub fn append_child(&mut self, parent: NodeId, node: NodeId) -> Result<(), DomError> {
        self.insert_before(parent, node, None)
    }

    pub fn insert_before(
        &mut self,
        parent: NodeId,
        node: NodeId,
        child: Option<NodeId>,
    ) -> Result<(), DomError> {
        self.ensure_pre_insert_validity(parent, node, child)?;
        let child = if child == Some(node) {
            self.next_sibling(node)
        } else {
            child
        };
        if self.kind(node) == Kind::DocumentFragment {
            while let Some(first) = self.first_child(node) {
                self.detach(first);
                self.attach(parent, first, child);
            }
        } else {
            self.detach(node);
            self.attach(parent, node, child);
        }
        Ok(())
    }

    pub fn remove_child(&mut self, parent: NodeId, child: NodeId) -> Result<(), DomError> {
        if self.parent(child) != Some(parent) {
            return Err(DomError::NotFound);
        }
        self.detach(child);
        Ok(())
    }

    fn ensure_pre_insert_validity(
        &self,
        parent: NodeId,
        node: NodeId,
        child: Option<NodeId>,
    ) -> Result<(), DomError> {
        use Kind::{Document, DocumentFragment, DocumentType, Element, Text};
        if !matches!(self.kind(parent), Document | DocumentFragment | Element)
            || self
                .inclusive_ancestors(parent)
                .any(|ancestor| ancestor == node)
        {
            return Err(DomError::HierarchyRequest);
        }
        if child.is_some_and(|child| self.parent(child) != Some(parent)) {
            return Err(DomError::NotFound);
        }
        match (self.kind(node), self.kind(parent)) {
            (Document, _) | (Text, Document) => Err(DomError::HierarchyRequest),
            (DocumentType, kind) if kind != Document => Err(DomError::HierarchyRequest),
            _ => Ok(()),
        }
    }

    fn detach(&mut self, node: NodeId) {
        let Some(parent) = self.parent(node) else {
            return;
        };
        let previous = self.previous_sibling(node);
        let next = self.next_sibling(node);
        match previous {
            Some(previous) => self.set_link(previous, Field::NextSibling, next),
            None => self.set_link(parent, Field::FirstChild, next),
        }
        match next {
            Some(next) => self.set_link(next, Field::PreviousSibling, previous),
            None => self.set_link(parent, Field::LastChild, previous),
        }
        self.set_link(node, Field::Parent, None);
        self.set_link(node, Field::PreviousSibling, None);
        self.set_link(node, Field::NextSibling, None);
        self.bump_child_version(parent);
    }

    fn attach(&mut self, parent: NodeId, node: NodeId, before: Option<NodeId>) {
        let previous = before.map_or_else(
            || self.last_child(parent),
            |before| self.previous_sibling(before),
        );
        self.set_link(node, Field::Parent, Some(parent));
        self.set_link(node, Field::PreviousSibling, previous);
        self.set_link(node, Field::NextSibling, before);
        match previous {
            Some(previous) => self.set_link(previous, Field::NextSibling, Some(node)),
            None => self.set_link(parent, Field::FirstChild, Some(node)),
        }
        match before {
            Some(before) => self.set_link(before, Field::PreviousSibling, Some(node)),
            None => self.set_link(parent, Field::LastChild, Some(node)),
        }
        self.bump_child_version(parent);
    }

    fn bump_child_version(&self, node: NodeId) {
        self.set(
            node,
            Field::ChildVersion,
            self.get(node, Field::ChildVersion).wrapping_add(1),
        );
    }

    pub fn attributes(&self, element: NodeId) -> impl Iterator<Item = (u32, &str)> {
        self.attributes
            .get(element.slot())
            .into_iter()
            .flatten()
            .map(|attribute| (attribute.name, attribute.value.as_str()))
    }

    pub fn attribute(&self, element: NodeId, name: u32) -> Option<&str> {
        self.attributes
            .get(element.slot())?
            .iter()
            .find(|attribute| attribute.name == name)
            .map(|attribute| attribute.value.as_str())
    }

    pub fn set_attribute(&mut self, element: NodeId, name: u32, value: &str) {
        let attributes = grown(&mut self.attributes, element.slot());
        match attributes
            .iter_mut()
            .find(|attribute| attribute.name == name)
        {
            Some(attribute) => value.clone_into(&mut attribute.value),
            None => attributes.push(Attribute {
                name,
                value: value.to_owned(),
            }),
        }
    }

    pub fn data(&self, node: NodeId) -> &str {
        self.data.get(node.slot()).map_or("", String::as_str)
    }

    fn data_mut(&mut self, node: NodeId) -> &mut String {
        grown(&mut self.data, node.slot())
    }

    pub fn text_content(&self, node: NodeId) -> Option<String> {
        match self.kind(node) {
            Kind::Document | Kind::DocumentType => None,
            Kind::Text | Kind::Comment => Some(self.data(node).to_owned()),
            Kind::Element | Kind::DocumentFragment => Some(
                self.descendants(node)
                    .filter(|&descendant| self.kind(descendant) == Kind::Text)
                    .map(|text| self.data(text))
                    .collect(),
            ),
        }
    }

    pub fn set_text_content(&mut self, node: NodeId, value: &str) {
        match self.kind(node) {
            Kind::Document | Kind::DocumentType => {}
            Kind::Text | Kind::Comment => value.clone_into(self.data_mut(node)),
            Kind::Element | Kind::DocumentFragment => {
                while let Some(child) = self.first_child(node) {
                    self.detach(child);
                }
                if !value.is_empty() {
                    let text = self.create_text(value);
                    self.attach(node, text, None);
                }
            }
        }
    }
}

fn locate(slot: usize) -> (usize, usize) {
    let page = (slot / Tree::FIRST_PAGE_SLOTS + 1).ilog2() as usize;
    (page, slot - ((1 << page) - 1) * Tree::FIRST_PAGE_SLOTS)
}

fn zeroed_page(len: usize) -> Page {
    // SAFETY: an all-zero bit pattern is a valid AtomicU32.
    unsafe { Arc::<[AtomicU32]>::new_zeroed_slice(len).assume_init() }
}

fn grown<T: Default>(items: &mut Vec<T>, index: usize) -> &mut T {
    if items.len() <= index {
        items.resize_with(index + 1, T::default);
    }
    &mut items[index]
}

fn to_u32(value: usize) -> u32 {
    u32::try_from(value).expect("value exceeds u32::MAX")
}
