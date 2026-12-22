use rustc_hash::{FxHashMap, FxHashSet};
use std::cell::{Cell, RefCell};
use std::collections::HashMap;
use std::collections::hash_map::Entry;
use std::iter;
use std::num::NonZeroU32;
use std::ptr::NonNull;
use std::rc::Rc;
use std::sync::Arc;
use std::sync::atomic::AtomicU32;
use std::sync::atomic::Ordering::Relaxed;

use html5ever::{LocalName, Namespace, QualName, local_name, ns};
use style::Atom;
use style::logical_geometry::WritingMode;
use style::queries::values::PrefersContrast;
use style::shared_lock::SharedRwLock;
use style::stylesheets::UrlExtraData;
use style::stylesheets::container_rule::ContainerScrollState;
use style::values::specified::position::PositionTryFallbacksItem;

use crate::element::{Attribute, ElementRecord};
use crate::layout::DocumentLayout;
use crate::names::Names;
use crate::parse::DocumentParser;
use crate::sanitize::Sanitizer;
use crate::shadow::ShadowRootRecord;
use crate::sheets::{ImportRecord, SheetRecord};
use crate::styling::{DocumentStyle, ShadowStyle};

#[derive(Clone)]
pub struct Page {
    cells: NonNull<[AtomicU32]>,
    _owner: Option<Arc<[AtomicU32]>>,
}

// SAFETY: the cells are atomics, `_owner` is an `Arc` of atomics, and `from_raw` requires memory
// that any thread may access.
unsafe impl Send for Page {}

// SAFETY: as for `Send`.
unsafe impl Sync for Page {}

impl Page {
    pub fn zeroed(len: usize) -> Self {
        // SAFETY: an all-zero bit pattern is a valid AtomicU32.
        let owner = unsafe { Arc::<[AtomicU32]>::new_zeroed_slice(len).assume_init() };
        Self {
            cells: NonNull::from(&*owner),
            _owner: Some(owner),
        }
    }

    /// # Safety
    ///
    /// `cells` must point to zeroed, `u32`-aligned memory that stays valid and in place for as
    /// long as this page or a clone of it is used, and that is only accessed as atomics or by a
    /// thread that runs while no Rust code touches the page.
    pub unsafe fn from_raw(cells: NonNull<[AtomicU32]>) -> Self {
        Self {
            cells,
            _owner: None,
        }
    }
}

impl std::ops::Deref for Page {
    type Target = [AtomicU32];

    fn deref(&self) -> &[AtomicU32] {
        // SAFETY: `cells` points into `_owner`, or `from_raw` promised that it stays valid.
        unsafe { self.cells.as_ref() }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, PartialOrd, Ord)]
pub struct NodeId(NonZeroU32);

impl NodeId {
    pub fn new(raw: u32) -> Option<Self> {
        NonZeroU32::new(raw).map(Self)
    }

    pub fn get(self) -> u32 {
        self.0.get()
    }

    pub(crate) fn slot(self) -> usize {
        self.0.get() as usize
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum NodeType {
    Element = 1,
    Text = 3,
    CDataSection = 4,
    ProcessingInstruction = 7,
    Comment = 8,
    Document = 9,
    DocumentType = 10,
    DocumentFragment = 11,
}

impl NodeType {
    fn from_raw(raw: u32) -> Self {
        match raw & Flags::TYPE {
            1 => Self::Element,
            3 => Self::Text,
            4 => Self::CDataSection,
            7 => Self::ProcessingInstruction,
            8 => Self::Comment,
            9 => Self::Document,
            10 => Self::DocumentType,
            11 => Self::DocumentFragment,
            other => unreachable!("node type {other} is never stored"),
        }
    }

    pub fn is_character_data(self) -> bool {
        matches!(
            self,
            Self::Text | Self::CDataSection | Self::ProcessingInstruction | Self::Comment
        )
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
    Data,
    OwnerDocument,
    ChildVersion,
}

impl Field {
    pub const COUNT: usize = 10;
}

pub struct Flags;

impl Flags {
    pub const TYPE: u32 = 0xF;
    pub const NAMESPACE_SHIFT: u32 = 4;
    pub const NAMESPACE: u32 = 0b11 << Self::NAMESPACE_SHIFT;
    pub const CONNECTED: u32 = 1 << 6;
    pub const SHADOW_ROOT: u32 = 1 << 7;
    pub const WRAPPED: u32 = 1 << 8;
    pub const PREFIXED: u32 = 1 << 9;
    pub const XML_DOCUMENT: u32 = 1 << 10;
    pub const NOT_DEFINED: u32 = 1 << 11;
    pub const SCRIPT_STARTED: u32 = 1 << 12;
    pub const GROUP_ROOT: u32 = 1 << 13;
    pub const NULL_REGISTRY: u32 = 1 << 14;
    pub const INHERIT_REGISTRY: u32 = 1 << 15;
    pub const WATCHED_OPEN: u32 = 1 << 16;
    pub const CONNECT_HOOK: u32 = 1 << 17;
}

#[derive(Clone, Copy)]
pub enum Header {
    PageCount,
    TreeVersion,
    FramesVersion,
    AdoptedCount,
    AttributeVersion,
    ResourceCount,
    BaseVersion,
    MutationLogLen,
    DataVersion,
    ShadowRootCount,
    MemoryKib,
}

impl Header {
    pub const COUNT: usize = 11;
}

pub const INLINE_LOG_OFFSET: usize = Header::COUNT;
pub const INLINE_LOG_CAP: usize = 64;
pub const HEADER_WORDS: usize = INLINE_LOG_OFFSET + INLINE_LOG_CAP;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum DomError {
    HierarchyRequest,
    NotFound,
    InvalidCharacter,
    Namespace,
    Syntax,
    InUseAttribute,
    NotSupported,
    InvalidState,
    IndexSize,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Default)]
pub enum QuirksMode {
    #[default]
    NoQuirks,
    LimitedQuirks,
    Quirks,
}

#[derive(Default)]
pub struct DocumentRecord {
    pub quirks_mode: QuirksMode,
    pub content_type: String,
    pub template_owner: Option<NodeId>,
    pub viewport: Option<(f32, f32)>,
    pub screen: Option<(f32, f32)>,
    pub preferences: Preferences,
    pub default_language: Option<String>,
    pub scripting: bool,
    pub declarative_shadow_roots: bool,
    pub page_color_schemes: u8,
    pub fonts: u32,
    pub fallback_base: Option<UrlExtraData>,
    pub base_override: Option<UrlExtraData>,
    pub(crate) base_cache: RefCell<Option<(u32, UrlExtraData)>>,
    pub template_source: Option<NodeId>,
    pub(crate) nodes: usize,
    pub(crate) versions: Versions,
    pub(crate) schemes_key: Option<u32>,
    pub(crate) text_slab: String,
}

pub(crate) enum TextEntry {
    Owned(String),
    Slice { doc: u32, start: u32, len: u32 },
}

impl TextEntry {
    fn len(&self) -> usize {
        match self {
            Self::Owned(text) => text.len(),
            Self::Slice { len, .. } => *len as usize,
        }
    }
}

#[derive(Default)]
pub(crate) struct Versions {
    pub(crate) tree: Cell<u32>,
    pub(crate) attributes: Cell<u32>,
    pub(crate) data: Cell<u32>,
    pub(crate) owners: Cell<u32>,
    pub(crate) sheets: Cell<u32>,
    pub(crate) meta: Cell<u32>,
}

#[derive(Clone, Copy, PartialEq)]
#[allow(clippy::struct_excessive_bools)]
pub struct Preferences {
    pub dark: bool,
    pub contrast: PrefersContrast,
    pub reduced_motion: bool,
    pub reduced_transparency: bool,
    pub reduced_data: bool,
}

impl Default for Preferences {
    fn default() -> Self {
        Self {
            dark: false,
            contrast: PrefersContrast::NoPreference,
            reduced_motion: false,
            reduced_transparency: false,
            reduced_data: false,
        }
    }
}

#[derive(Default)]
pub struct Doctype {
    pub name: String,
    pub public_id: String,
    pub system_id: String,
}

pub(crate) enum NamedBucket {
    One(NodeId),
    Many(FxHashSet<NodeId>),
}

impl NamedBucket {
    pub(crate) fn iter(&self) -> NamedBucketIter<'_> {
        match self {
            Self::One(node) => NamedBucketIter::One(Some(*node)),
            Self::Many(nodes) => NamedBucketIter::Many(nodes.iter().copied()),
        }
    }

    fn insert(&mut self, node: NodeId) {
        match self {
            Self::One(existing) if *existing == node => {}
            Self::One(existing) => {
                let mut set = FxHashSet::default();
                set.insert(*existing);
                set.insert(node);
                set.shrink_to_fit();
                *self = Self::Many(set);
            }
            Self::Many(nodes) => {
                nodes.insert(node);
            }
        }
    }

    fn remove(&mut self, node: NodeId) -> bool {
        match self {
            Self::One(existing) => *existing == node,
            Self::Many(nodes) => {
                nodes.remove(&node);
                nodes.is_empty()
            }
        }
    }
}

pub(crate) enum NamedBucketIter<'a> {
    One(Option<NodeId>),
    Many(std::iter::Copied<std::collections::hash_set::Iter<'a, NodeId>>),
}

impl Iterator for NamedBucketIter<'_> {
    type Item = NodeId;

    fn next(&mut self) -> Option<Self::Item> {
        match self {
            Self::One(node) => node.take(),
            Self::Many(iter) => iter.next(),
        }
    }
}

pub struct Store {
    root: NonNull<Store>,
    header: Page,
    pages: Vec<Page>,
    allocate: fn(usize) -> Page,
    next_slot: u32,
    free_slots: Vec<NodeId>,
    pub(crate) elements: Vec<ElementRecord>,
    free_elements: Vec<u32>,
    pub(crate) texts: Vec<TextEntry>,
    free_texts: Vec<u32>,
    live_text_bytes: usize,
    pub(crate) doctypes: Vec<Doctype>,
    free_doctypes: Vec<u32>,
    pub(crate) documents: Vec<DocumentRecord>,
    free_documents: Vec<u32>,
    pub(crate) names: Names,
    pub(crate) log: Option<Vec<u32>>,
    pub(crate) shadow_roots: Vec<ShadowRootRecord>,
    free_shadow_roots: Vec<u32>,
    adopted: Vec<u32>,
    resources: Vec<u32>,
    removed_frames: Vec<u32>,
    pub(crate) style_lock: SharedRwLock,
    stamp: Cell<u32>,
    script_attributes: Cell<u32>,
    pub(crate) dir_version: Cell<u32>,
    pub(crate) any_dir_or_bdi: Cell<bool>,
    pub(crate) any_heading_offset: Cell<bool>,
    pub(crate) connected_frames: FxHashSet<NodeId>,
    pub(crate) drawable_canvases: FxHashSet<NodeId>,
    pub(crate) shadow_styles: FxHashMap<NodeId, Box<ShadowStyle>>,
    pub(crate) control_values: FxHashMap<NodeId, String>,
    pub(crate) assigned_nodes: FxHashMap<NodeId, Vec<NodeId>>,
    assigned_slots: FxHashMap<NodeId, NodeId>,
    pub(crate) reference_targets: FxHashMap<NodeId, String>,
    pub(crate) container_sizes: FxHashMap<NodeId, FxHashMap<NodeId, [f32; 2]>>,
    pub(crate) container_scroll_states: FxHashMap<NodeId, FxHashMap<NodeId, ContainerScrollState>>,
    pub(crate) container_fallbacks:
        FxHashMap<NodeId, FxHashMap<NodeId, (WritingMode, Option<PositionTryFallbacksItem>)>>,
    pub(crate) scroll_positions: FxHashMap<NodeId, ([f32; 2], u8)>,
    pub(crate) named: HashMap<Atom, NamedBucket>,
    named_keys: FxHashMap<NodeId, [Option<Atom>; 2]>,
}

pub(crate) struct StoreBox(NonNull<Store>);

impl StoreBox {
    fn new(store: Store) -> Self {
        Self(NonNull::new(Box::into_raw(Box::new(store))).expect("a box is never null"))
    }
}

impl std::ops::Deref for StoreBox {
    type Target = Store;

    fn deref(&self) -> &Store {
        // SAFETY: the pointer came from `Box::into_raw` and is freed only on drop, and `&self`
        // rules out a `&mut Store` from `deref_mut` for as long as the result lives.
        unsafe { self.0.as_ref() }
    }
}

impl std::ops::DerefMut for StoreBox {
    fn deref_mut(&mut self) -> &mut Store {
        // SAFETY: as for `deref`, and `&mut self` makes this the only reference to the store.
        unsafe { self.0.as_mut() }
    }
}

impl Drop for StoreBox {
    fn drop(&mut self) {
        // SAFETY: the pointer came from `Box::into_raw`, and the records that copied it are
        // dropped with the store.
        drop(unsafe { Box::from_raw(self.0.as_ptr()) });
    }
}

pub struct Tree {
    pub(crate) store: StoreBox,
    pub(crate) parsers: FxHashMap<NodeId, Box<DocumentParser>>,
    pub(crate) safe_sanitizer: Option<Rc<Sanitizer>>,
    pub(crate) styles: FxHashMap<NodeId, Box<DocumentStyle>>,
    pub(crate) layouts: FxHashMap<NodeId, Box<DocumentLayout>>,
    pub(crate) sheets: FxHashMap<u32, SheetRecord>,
    pub(crate) next_sheet: u32,
    pub(crate) next_rule: u32,
    pub(crate) sheets_version: u32,
    pub(crate) owner_sheets: FxHashMap<NodeId, u32>,
    pub(crate) link_sources: FxHashMap<NodeId, (String, Option<UrlExtraData>)>,
    pub(crate) script_lines: FxHashMap<NodeId, u32>,
    pub(crate) locations: FxHashMap<NodeId, crate::parse::NodeLocation>,
    pub(crate) adopted_sheets: FxHashMap<NodeId, Vec<u32>>,
    pub(crate) preferred_sheet_sets: FxHashMap<NodeId, String>,
    pub(crate) sheet_lists: FxHashMap<NodeId, ([u32; 2], Vec<u32>)>,
    pub(crate) imports: FxHashMap<u32, ImportRecord>,
    pub(crate) next_import: u32,
    pub(crate) pending_imports: Vec<u32>,
    pub canvases: crate::canvas::Canvases,
    pub(crate) image_sizes: FxHashMap<NodeId, NaturalSize>,
    pub(crate) implicit_anchors: FxHashMap<NodeId, NodeId>,
    pub(crate) anchor_memory: FxHashMap<crate::layout::BoxKey, crate::layout::AnchorMemory>,
    pub(crate) is_values: FxHashMap<NodeId, String>,
    pub(crate) animations: Box<crate::animation::Animations>,
    pub(crate) animated_sheets: (u32, FxHashSet<NodeId>),
    pub(crate) drawables: crate::layout::paint::Drawables,
    pub(crate) inline_decl_cache: Vec<Option<crate::cssom::CachedDeclaration>>,
}

#[derive(Clone, Copy, Debug, Default, PartialEq)]
pub struct NaturalSize {
    pub width: Option<f32>,
    pub height: Option<f32>,
    pub ratio: Option<f32>,
}

impl Default for Tree {
    fn default() -> Self {
        Self::with_pages(Page::zeroed)
    }
}

impl Tree {
    pub fn with_pages(allocate: fn(usize) -> Page) -> Self {
        crate::styling::enable_preferences();
        let mut store = StoreBox::new(Store {
            root: NonNull::dangling(),
            header: allocate(HEADER_WORDS),
            pages: Vec::new(),
            allocate,
            next_slot: 1,
            free_slots: Vec::new(),
            elements: Vec::new(),
            free_elements: Vec::new(),
            texts: Vec::new(),
            free_texts: Vec::new(),
            live_text_bytes: 0,
            doctypes: Vec::new(),
            free_doctypes: Vec::new(),
            documents: Vec::new(),
            free_documents: Vec::new(),
            names: Names::default(),
            log: None,
            adopted: Vec::new(),
            resources: Vec::new(),
            removed_frames: Vec::new(),
            style_lock: SharedRwLock::new(),
            stamp: Cell::new(0),
            script_attributes: Cell::new(0),
            dir_version: Cell::new(1),
            any_dir_or_bdi: Cell::new(false),
            any_heading_offset: Cell::new(false),
            connected_frames: FxHashSet::default(),
            drawable_canvases: FxHashSet::default(),
            shadow_styles: FxHashMap::default(),
            control_values: FxHashMap::default(),
            assigned_nodes: FxHashMap::default(),
            assigned_slots: FxHashMap::default(),
            reference_targets: FxHashMap::default(),
            container_sizes: FxHashMap::default(),
            container_scroll_states: FxHashMap::default(),
            container_fallbacks: FxHashMap::default(),
            scroll_positions: FxHashMap::default(),
            named: HashMap::new(),
            named_keys: FxHashMap::default(),
            shadow_roots: Vec::new(),
            free_shadow_roots: Vec::new(),
        });
        store.root = store.0;
        Self {
            store,
            parsers: FxHashMap::default(),
            safe_sanitizer: None,
            styles: FxHashMap::default(),
            layouts: FxHashMap::default(),
            sheets: FxHashMap::default(),
            next_sheet: 0,
            next_rule: 0,
            sheets_version: 0,
            owner_sheets: FxHashMap::default(),
            link_sources: FxHashMap::default(),
            script_lines: FxHashMap::default(),
            locations: FxHashMap::default(),
            adopted_sheets: FxHashMap::default(),
            preferred_sheet_sets: FxHashMap::default(),
            sheet_lists: FxHashMap::default(),
            imports: FxHashMap::default(),
            next_import: 0,
            pending_imports: Vec::new(),
            canvases: crate::canvas::Canvases::default(),
            image_sizes: FxHashMap::default(),
            implicit_anchors: FxHashMap::default(),
            anchor_memory: FxHashMap::default(),
            is_values: FxHashMap::default(),
            animations: Box::default(),
            animated_sheets: (u32::MAX, FxHashSet::default()),
            drawables: crate::layout::paint::Drawables::default(),
            inline_decl_cache: Vec::new(),
        }
    }
}

pub(crate) fn is_drawable_content(value: Option<&str>) -> bool {
    value.is_some_and(|value| value.eq_ignore_ascii_case("drawable"))
}

impl Store {
    pub const FIRST_PAGE_SLOTS: usize = 256;

    fn cell(&self, node: NodeId, field: Field) -> &AtomicU32 {
        let (page, offset) = locate(node.slot());
        &self.pages[page][offset * Field::COUNT + field as usize]
    }

    pub fn get(&self, node: NodeId, field: Field) -> u32 {
        self.cell(node, field).load(Relaxed)
    }

    pub(crate) fn set(&self, node: NodeId, field: Field, value: u32) {
        self.cell(node, field).store(value, Relaxed);
    }

    fn link(&self, node: NodeId, field: Field) -> Option<NodeId> {
        NodeId::new(self.get(node, field))
    }

    pub(crate) fn set_link(&self, node: NodeId, field: Field, target: Option<NodeId>) {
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

    pub fn owner_document(&self, node: NodeId) -> NodeId {
        self.link(node, Field::OwnerDocument).unwrap_or(node)
    }

    pub fn node_type(&self, node: NodeId) -> NodeType {
        NodeType::from_raw(self.get(node, Field::Kind))
    }

    pub(crate) fn is_live(&self, node: NodeId) -> bool {
        self.get(node, Field::Kind) & Flags::TYPE != 0
    }

    pub fn flags(&self, node: NodeId) -> u32 {
        self.get(node, Field::Kind)
    }

    pub(crate) fn set_flag(&self, node: NodeId, flag: u32, on: bool) {
        let kind = self.get(node, Field::Kind);
        self.set(
            node,
            Field::Kind,
            if on { kind | flag } else { kind & !flag },
        );
    }

    pub(crate) fn inherit_registry(&self, parent: NodeId, node: NodeId) {
        if self.node_type(node) == NodeType::Element
            && self.flags(node) & Flags::NULL_REGISTRY == 0
            && self.flags(parent) & (Flags::NULL_REGISTRY | Flags::INHERIT_REGISTRY) != 0
        {
            self.set_flag(node, Flags::INHERIT_REGISTRY, true);
        }
    }

    pub fn is_connected(&self, node: NodeId) -> bool {
        self.flags(node) & Flags::CONNECTED != 0
    }

    pub fn is_shadow_root(&self, node: NodeId) -> bool {
        self.flags(node) & Flags::SHADOW_ROOT != 0
    }

    pub fn children(&self, node: NodeId) -> impl Iterator<Item = NodeId> + '_ {
        iter::successors(self.first_child(node), |&child| self.next_sibling(child))
    }

    pub fn inclusive_ancestors(&self, node: NodeId) -> impl Iterator<Item = NodeId> + '_ {
        iter::successors(Some(node), |&node| self.parent(node))
    }

    pub fn is_inclusive_ancestor(&self, node: NodeId, of: NodeId) -> bool {
        node == of
            || (self.first_child(node).is_some()
                && self
                    .inclusive_ancestors(of)
                    .any(|ancestor| ancestor == node))
    }

    pub fn is_host_including_inclusive_ancestor(&self, node: NodeId, of: NodeId) -> bool {
        if node != of
            && self.first_child(node).is_none()
            && self.element(node).is_none_or(|element| {
                element.shadow_root.is_none() && element.template_contents.is_none()
            })
        {
            return false;
        }
        let mut current = of;
        loop {
            if self.is_inclusive_ancestor(node, current) {
                return true;
            }
            let root = self.root(current);
            match NodeId::new(self.get(root, Field::Name)) {
                Some(host) if self.node_type(root) == NodeType::DocumentFragment => current = host,
                _ => return false,
            }
        }
    }

    pub(crate) fn descendant_text(&self, root: NodeId) -> String {
        let Some(first) = self.first_child(root) else {
            return String::new();
        };
        let (page, offset) = locate(first.slot());
        let slot = &self.pages[page][offset * Field::COUNT..][..Field::COUNT];
        let kind = slot[Field::Kind as usize].load(Relaxed) & Flags::TYPE;
        if slot[Field::NextSibling as usize].load(Relaxed) == 0
            && (kind == NodeType::Text as u32 || kind == NodeType::CDataSection as u32)
        {
            let data = slot[Field::Data as usize].load(Relaxed) as usize;
            return self.text_str(data).to_owned();
        }
        let mut parts: Vec<&str> = Vec::new();
        let mut total_len = 0usize;
        let mut current = first;
        'walk: loop {
            let (page, offset) = locate(current.slot());
            let slot = &self.pages[page][offset * Field::COUNT..][..Field::COUNT];
            let kind = slot[Field::Kind as usize].load(Relaxed) & Flags::TYPE;
            if kind == NodeType::Text as u32 || kind == NodeType::CDataSection as u32 {
                let text = self.text_str(slot[Field::Data as usize].load(Relaxed) as usize);
                if !text.is_empty() {
                    total_len += text.len();
                    parts.push(text);
                }
            }
            if let Some(child) = NodeId::new(slot[Field::FirstChild as usize].load(Relaxed)) {
                current = child;
                continue;
            }
            if let Some(sibling) = NodeId::new(slot[Field::NextSibling as usize].load(Relaxed)) {
                current = sibling;
                continue;
            }
            let mut ancestor = NodeId::new(slot[Field::Parent as usize].load(Relaxed));
            while let Some(node) = ancestor {
                if node == root {
                    break 'walk;
                }
                if let Some(sibling) = self.next_sibling(node) {
                    current = sibling;
                    continue 'walk;
                }
                ancestor = self.parent(node);
            }
            break;
        }
        if total_len == 0 {
            return String::new();
        }
        if parts.len() == 1 {
            return parts[0].to_owned();
        }
        let mut out = String::with_capacity(total_len);
        for part in parts {
            out.push_str(part);
        }
        out
    }

    pub fn descendants(&self, root: NodeId) -> impl Iterator<Item = NodeId> + '_ {
        iter::successors(self.first_child(root), move |&node| {
            self.following(node, root)
        })
    }

    pub fn inclusive_descendants(&self, root: NodeId) -> impl Iterator<Item = NodeId> + '_ {
        iter::once(root).chain(self.descendants(root))
    }

    pub(crate) fn following(&self, node: NodeId, root: NodeId) -> Option<NodeId> {
        self.first_child(node)
            .or_else(|| self.following_skipping_children(node, root))
    }

    pub(crate) fn following_skipping_children(&self, node: NodeId, root: NodeId) -> Option<NodeId> {
        self.inclusive_ancestors(node)
            .take_while(|&ancestor| ancestor != root)
            .find_map(|ancestor| self.next_sibling(ancestor))
    }

    #[allow(clippy::cast_possible_truncation)]
    pub fn root(&self, node: NodeId) -> NodeId {
        let version = u64::from(self.header_value(Header::TreeVersion)) << 32;
        let cached = |node| {
            let entry = self.element(node)?.root.load(Relaxed);
            NodeId::new(entry as u32).filter(|_| entry >> 32 << 32 == version)
        };
        let mut top = node;
        let root = loop {
            if let Some(root) = cached(top) {
                break root;
            }
            match self.parent(top) {
                Some(parent) => top = parent,
                None => break top,
            }
        };
        for ancestor in self
            .inclusive_ancestors(node)
            .take_while(|&ancestor| ancestor != top)
        {
            if let Some(element) = self.element(ancestor) {
                element.root.store(version | u64::from(root.get()), Relaxed);
            }
        }
        root
    }

    pub fn index(&self, node: NodeId) -> usize {
        iter::successors(self.previous_sibling(node), |&sibling| {
            self.previous_sibling(sibling)
        })
        .count()
    }

    pub fn element(&self, node: NodeId) -> Option<&ElementRecord> {
        (self.get(node, Field::Kind) & Flags::TYPE == NodeType::Element as u32)
            .then(|| &self.elements[self.get(node, Field::Data) as usize])
    }

    pub(crate) fn element_mut(&mut self, node: NodeId) -> &mut ElementRecord {
        let index = self.record_index(node, |kind| kind == NodeType::Element);
        &mut self.elements[index]
    }

    fn record_index(&self, node: NodeId, expected: impl Fn(NodeType) -> bool) -> usize {
        let kind = self.node_type(node);
        assert!(expected(kind), "node {} is a {kind:?}", node.get());
        self.get(node, Field::Data) as usize
    }

    pub fn qualified_name(&self, element: NodeId) -> &QualName {
        &self.element(element).expect("an element").name
    }

    pub fn local_name_is(&self, node: NodeId, namespace: &Namespace, local: &LocalName) -> bool {
        self.element(node)
            .is_some_and(|element| element.name.ns == *namespace && element.name.local == *local)
    }

    pub fn is_html_element(&self, node: NodeId, local: &LocalName) -> bool {
        self.local_name_is(node, &ns!(html), local)
    }

    fn text_str(&self, index: usize) -> &str {
        match &self.texts[index] {
            TextEntry::Owned(text) => text.as_str(),
            TextEntry::Slice { doc, start, len } => {
                let start = *start as usize;
                &self.documents[*doc as usize].text_slab[start..start + *len as usize]
            }
        }
    }

    fn ensure_owned_text(&mut self, index: usize) -> &mut String {
        if let TextEntry::Slice { doc, start, len } = self.texts[index] {
            let start = start as usize;
            let owned =
                self.documents[doc as usize].text_slab[start..start + len as usize].to_owned();
            self.texts[index] = TextEntry::Owned(owned);
        }
        let TextEntry::Owned(text) = &mut self.texts[index] else {
            unreachable!()
        };
        text
    }

    pub fn data(&self, node: NodeId) -> &str {
        self.text_str(self.record_index(node, NodeType::is_character_data))
    }

    pub(crate) fn with_data_mut<R>(&mut self, node: NodeId, f: impl FnOnce(&mut String) -> R) -> R {
        let index = self.record_index(node, NodeType::is_character_data);
        self.bump_data_version(node);
        if self
            .parent(node)
            .is_some_and(|parent| self.owns_sheet(parent))
        {
            self.stamp(node, |versions| &versions.owners);
        }
        let before = self.texts[index].len();
        let text = self.ensure_owned_text(index);
        let result = f(text);
        let after = text.len();
        self.live_text_bytes = self.live_text_bytes.saturating_sub(before) + after;
        result
    }

    pub(crate) fn append_text_data(&mut self, node: NodeId, extra: &str) {
        if extra.is_empty() {
            return;
        }
        let index = self.record_index(node, NodeType::is_character_data);
        if let TextEntry::Slice { doc, start, len } = &mut self.texts[index] {
            let slab = &mut self.documents[*doc as usize].text_slab;
            if (*start as usize + *len as usize) == slab.len()
                && slab
                    .len()
                    .checked_add(extra.len())
                    .is_some_and(|total| u32::try_from(total).is_ok())
            {
                slab.push_str(extra);
                *len += to_u32(extra.len());
                self.live_text_bytes += extra.len();
                self.bump_data_version(node);
                if self
                    .parent(node)
                    .is_some_and(|parent| self.owns_sheet(parent))
                {
                    self.stamp(node, |versions| &versions.owners);
                }
                return;
            }
        }
        self.with_data_mut(node, |data| data.push_str(extra));
    }

    pub fn doctype(&self, node: NodeId) -> &Doctype {
        &self.doctypes[self.record_index(node, |kind| kind == NodeType::DocumentType)]
    }

    pub fn document(&self, document: NodeId) -> &DocumentRecord {
        &self.documents[self.record_index(document, |kind| kind == NodeType::Document)]
    }

    pub(crate) fn document_mut(&mut self, document: NodeId) -> &mut DocumentRecord {
        let index = self.record_index(document, |kind| kind == NodeType::Document);
        &mut self.documents[index]
    }

    pub fn is_xml_document(&self, document: NodeId) -> bool {
        self.flags(document) & Flags::XML_DOCUMENT != 0
    }

    pub fn names(&self) -> &Names {
        &self.names
    }

    fn capacity(&self) -> usize {
        ((1 << self.pages.len()) - 1) * Self::FIRST_PAGE_SLOTS
    }

    fn reserve(&mut self, slots: usize) {
        while self.capacity() < slots {
            let page_slots = Self::FIRST_PAGE_SLOTS << self.pages.len();
            self.pages.push((self.allocate)(page_slots * Field::COUNT));
        }
        self.header[Header::PageCount as usize].store(to_u32(self.pages.len()), Relaxed);
    }

    pub(crate) fn versions(&self, document: NodeId) -> &Versions {
        self.note_script_attributes();
        &self.document(document).versions
    }

    fn note_script_attributes(&self) {
        let header = self.header_value(Header::AttributeVersion);
        if header != self.script_attributes.replace(header) {
            let stamp = self.next_stamp();
            for record in &self.documents {
                record.versions.attributes.set(stamp);
            }
        }
    }

    fn next_stamp(&self) -> u32 {
        let stamp = self.stamp.get().wrapping_add(1);
        self.stamp.set(stamp);
        stamp
    }

    fn stamp(&self, node: NodeId, version: impl Fn(&Versions) -> &Cell<u32>) {
        let stamp = self.next_stamp();
        version(self.versions(self.owner_document(node))).set(stamp);
    }

    pub(crate) fn bump_owners_version(&self, node: NodeId) {
        self.stamp(node, |versions| &versions.owners);
    }

    pub(crate) fn bump_meta_version(&self, node: NodeId) {
        self.stamp(node, |versions| &versions.meta);
    }

    pub(crate) fn bump_dir_version(&self) {
        if self.any_dir_or_bdi.get() {
            self.dir_version.set(self.dir_version.get().wrapping_add(1));
        }
    }

    pub(crate) fn bump_data_version(&self, node: NodeId) {
        let version = &self.header[Header::DataVersion as usize];
        version.store(version.load(Relaxed).wrapping_add(1), Relaxed);
        self.stamp(node, |versions| &versions.data);
        self.bump_dir_version();
    }

    pub(crate) fn bump_sheets_version(&self, document: NodeId) {
        self.stamp(document, |versions| &versions.sheets);
        self.bump_attribute_version(document);
    }

    pub(crate) fn bump_tree_version(&self, parent: NodeId) {
        let version = &self.header[Header::TreeVersion as usize];
        version.store(version.load(Relaxed).wrapping_add(1), Relaxed);
        self.stamp(parent, |versions| &versions.tree);
        if self.owns_sheet(parent) {
            self.stamp(parent, |versions| &versions.owners);
        }
        self.bump_dir_version();
        self.set(
            parent,
            Field::ChildVersion,
            self.get(parent, Field::ChildVersion).wrapping_add(1),
        );
    }

    pub(crate) fn allocate(&mut self, kind: u32, owner: Option<NodeId>) -> NodeId {
        self.allocate_with(kind, owner, 0, 0)
    }

    pub(crate) fn allocate_with(
        &mut self,
        kind: u32,
        owner: Option<NodeId>,
        name: u32,
        data: u32,
    ) -> NodeId {
        let node = self.free_slots.pop().unwrap_or_else(|| {
            let slot = self.next_slot;
            self.next_slot += 1;
            NodeId::new(slot).expect("slot 0 is never allocated")
        });
        self.reserve(node.slot() + 1);
        let (page, offset) = locate(node.slot());
        let slot = &self.pages[page][offset * Field::COUNT..][..Field::COUNT];
        slot[Field::Parent as usize].store(0, Relaxed);
        slot[Field::FirstChild as usize].store(0, Relaxed);
        slot[Field::LastChild as usize].store(0, Relaxed);
        slot[Field::PreviousSibling as usize].store(0, Relaxed);
        slot[Field::NextSibling as usize].store(0, Relaxed);
        slot[Field::Kind as usize].store(kind, Relaxed);
        slot[Field::Name as usize].store(name, Relaxed);
        slot[Field::Data as usize].store(data, Relaxed);
        slot[Field::OwnerDocument as usize].store(owner.map_or(0, NodeId::get), Relaxed);
        slot[Field::ChildVersion as usize].store(0, Relaxed);
        if let Some(owner) = owner {
            self.document_mut(owner).nodes += 1;
        }
        node
    }

    pub(crate) fn set_owner_document(&mut self, node: NodeId, document: NodeId) {
        let previous = self.owner_document(node);
        if previous != document {
            self.document_mut(previous).nodes -= 1;
            self.document_mut(document).nodes += 1;
            if self.node_type(node).is_character_data() {
                let index = self.get(node, Field::Data) as usize;
                self.ensure_owned_text(index);
            }
            self.set_link(node, Field::OwnerDocument, Some(document));
        }
    }

    pub(crate) fn has_shadow_roots(&self) -> bool {
        self.shadow_roots.len() > self.free_shadow_roots.len()
    }

    pub(crate) fn store_shadow_root(&mut self, record: ShadowRootRecord) -> u32 {
        let index = recycle(&mut self.shadow_roots, &mut self.free_shadow_roots, record);
        self.header[Header::ShadowRootCount as usize].store(
            to_u32(self.shadow_roots.len() - self.free_shadow_roots.len()),
            Relaxed,
        );
        index
    }

    fn shadow_index(&self, root: NodeId) -> usize {
        assert!(
            self.is_shadow_root(root),
            "node {} is not a shadow root",
            root.get()
        );
        self.get(root, Field::Data) as usize
    }

    pub fn shadow_record(&self, root: NodeId) -> &ShadowRootRecord {
        &self.shadow_roots[self.shadow_index(root)]
    }

    pub(crate) fn shadow_record_mut(&mut self, root: NodeId) -> &mut ShadowRootRecord {
        let index = self.shadow_index(root);
        &mut self.shadow_roots[index]
    }

    pub(crate) fn store_doctype(&mut self, doctype: Doctype) -> u32 {
        recycle(&mut self.doctypes, &mut self.free_doctypes, doctype)
    }

    pub(crate) fn store_text(&mut self, text: String) -> u32 {
        self.live_text_bytes += text.len();
        recycle(
            &mut self.texts,
            &mut self.free_texts,
            TextEntry::Owned(text),
        )
    }

    pub(crate) fn store_text_in_slab(&mut self, document: NodeId, text: &str) -> u32 {
        if text.is_empty() {
            return recycle(
                &mut self.texts,
                &mut self.free_texts,
                TextEntry::Owned(String::new()),
            );
        }
        let doc = self.get(document, Field::Data);
        let slab = &mut self.documents[doc as usize].text_slab;
        if slab
            .len()
            .checked_add(text.len())
            .is_some_and(|total| u32::try_from(total).is_ok())
        {
            let start = to_u32(slab.len());
            let len = to_u32(text.len());
            slab.push_str(text);
            self.live_text_bytes += text.len();
            recycle(
                &mut self.texts,
                &mut self.free_texts,
                TextEntry::Slice { doc, start, len },
            )
        } else {
            self.store_text(text.to_owned())
        }
    }

    pub(crate) fn store_document(&mut self) -> u32 {
        recycle(
            &mut self.documents,
            &mut self.free_documents,
            DocumentRecord::default(),
        )
    }

    pub(crate) fn reserve_for_parse(&mut self, document: NodeId, html_len: usize) {
        self.document_mut(document).text_slab.reserve(html_len / 2);
    }

    pub(crate) fn store_element_parsed(
        &mut self,
        node: NodeId,
        name: QualName,
        attributes: Vec<Attribute>,
        has_dir: bool,
        has_heading_offset: bool,
        id: Option<style::Atom>,
    ) -> u32 {
        if name.ns == ns!(html) {
            if has_dir || name.local == local_name!("bdi") {
                self.any_dir_or_bdi.set(true);
            }
            if has_heading_offset {
                self.any_heading_offset.set(true);
            }
        }
        let record = ElementRecord::new_with_id(node, self.root, name, attributes, id);
        recycle(&mut self.elements, &mut self.free_elements, record)
    }

    pub(crate) fn record_adopted(&mut self, node: NodeId, old_document: NodeId) {
        self.adopted.extend([node.get(), old_document.get()]);
        self.header[Header::AdoptedCount as usize].store(to_u32(self.adopted.len()), Relaxed);
    }

    pub(crate) fn take_adopted(&mut self) -> Vec<u32> {
        self.header[Header::AdoptedCount as usize].store(0, Relaxed);
        std::mem::take(&mut self.adopted)
    }

    pub(crate) fn set_mutation_log_len(&self, len: usize) {
        self.header[Header::MutationLogLen as usize].store(to_u32(len), Relaxed);
    }

    pub(crate) fn inline_log_at(&self, idx: usize) -> u32 {
        self.header[INLINE_LOG_OFFSET + idx].load(Relaxed)
    }

    pub(crate) fn set_inline_log_at(&self, idx: usize, value: u32) {
        self.header[INLINE_LOG_OFFSET + idx].store(value, Relaxed);
    }

    pub(crate) fn push_log(&mut self, entries: &[u32]) {
        if entries.is_empty() || self.log.is_none() {
            return;
        }
        let cur = self.header_value(Header::MutationLogLen) as usize;
        let Some(log) = &mut self.log else {
            return;
        };
        if cur == 0 {
            log.clear();
        }
        if cur <= INLINE_LOG_CAP && cur + entries.len() <= INLINE_LOG_CAP {
            for (idx, &entry) in entries.iter().enumerate() {
                self.header[INLINE_LOG_OFFSET + cur + idx].store(entry, Relaxed);
            }
            self.header[Header::MutationLogLen as usize]
                .store(to_u32(cur + entries.len()), Relaxed);
            return;
        }
        if cur <= INLINE_LOG_CAP {
            log.clear();
            log.reserve(cur + entries.len());
            for idx in 0..cur {
                log.push(self.header[INLINE_LOG_OFFSET + idx].load(Relaxed));
            }
        }
        log.extend_from_slice(entries);
        self.header[Header::MutationLogLen as usize].store(to_u32(log.len()), Relaxed);
    }

    pub(crate) fn header_value(&self, field: Header) -> u32 {
        self.header[field as usize].load(Relaxed)
    }

    pub(crate) fn bump_attribute_version(&self, node: NodeId) {
        self.note_script_attributes();
        let next = self.header_value(Header::AttributeVersion).wrapping_add(1);
        self.header[Header::AttributeVersion as usize].store(next, Relaxed);
        self.script_attributes.set(next);
        self.stamp(node, |versions| &versions.attributes);
    }

    pub(crate) fn bump_base_version(&self) {
        let version = &self.header[Header::BaseVersion as usize];
        version.store(version.load(Relaxed).wrapping_add(1), Relaxed);
    }

    pub(crate) fn is_drawable_canvas_element(&self, node: NodeId) -> bool {
        self.element(node)
            .is_some_and(Self::is_drawable_canvas_record)
    }

    pub(crate) fn is_drawable_canvas_record(element: &ElementRecord) -> bool {
        element.name.ns == ns!(html)
            && element.name.local == local_name!("canvas")
            && is_drawable_content(element.attribute(&ns!(), &local_name!("content")))
    }

    pub(crate) fn update_drawable_canvas(&mut self, node: NodeId, connected: bool) {
        if connected && self.is_drawable_canvas_element(node) {
            self.drawable_canvases.insert(node);
        } else {
            self.drawable_canvases.remove(&node);
        }
    }

    pub(crate) fn attribute_changed(&mut self, element: NodeId) {
        let connected = self.is_connected(element);
        if let Some(record) = self.element(element)
            && record.name.ns == ns!(html)
        {
            if record.attribute(&ns!(), &local_name!("dir")).is_some() {
                self.any_dir_or_bdi.set(true);
            }
            if record
                .attribute(&ns!(), &LocalName::from("headingoffset"))
                .is_some()
            {
                self.any_heading_offset.set(true);
            }
        }
        self.bump_dir_version();
        self.bump_attribute_version(element);
        if self.is_html_element(element, &local_name!("base")) {
            self.bump_base_version();
        }
        if connected {
            self.index_named(element, true);
        }
        self.update_drawable_canvas(element, connected);
        if self.owns_sheet(element) {
            self.stamp(element, |versions| &versions.owners);
        }
        if self.is_element_named(element, &local_name!("meta")) {
            self.stamp(element, |versions| &versions.meta);
        }
    }

    pub(crate) fn attribute_changed_for(
        &mut self,
        element: NodeId,
        namespace: &Namespace,
        local: &LocalName,
    ) {
        if *namespace == ns!() && *local == local_name!("class") {
            self.bump_attribute_version(element);
            return;
        }
        let connected = self.is_connected(element);
        if *namespace == ns!() {
            if (*local == local_name!("dir") || &**local == "headingoffset")
                && let Some(record) = self.element(element)
                && record.name.ns == ns!(html)
            {
                if *local == local_name!("dir") && record.attribute(&ns!(), local).is_some() {
                    self.any_dir_or_bdi.set(true);
                } else if &**local == "headingoffset" && record.attribute(&ns!(), local).is_some() {
                    self.any_heading_offset.set(true);
                }
            }
            if *local == local_name!("dir")
                || *local == local_name!("type")
                || *local == local_name!("value")
            {
                self.bump_dir_version();
            }
            if connected && (*local == local_name!("id") || *local == local_name!("name")) {
                self.index_named(element, true);
            }
            if *local == local_name!("content") {
                self.update_drawable_canvas(element, connected);
            }
            if *local == local_name!("id")
                || *local == local_name!("name")
                || *local == local_name!("content")
                || *local == local_name!("type")
            {
                self.refresh_connect_hook(element);
            }
        }
        self.bump_attribute_version(element);
        if self.is_html_element(element, &local_name!("base")) {
            self.bump_base_version();
        }
        if self.owns_sheet(element) {
            self.stamp(element, |versions| &versions.owners);
        }
        if self.is_element_named(element, &local_name!("meta")) {
            self.stamp(element, |versions| &versions.meta);
        }
    }

    pub(crate) fn named_keys(&self, node: NodeId) -> [Option<Atom>; 2] {
        self.element(node).map_or([None, None], |element| {
            let name = element
                .attribute(&ns!(), &local_name!("name"))
                .filter(|name| !name.is_empty());
            [element.id().cloned(), name.map(Atom::from)]
        })
    }

    pub(crate) fn is_named_indexed(&self, node: NodeId) -> bool {
        self.named_keys.contains_key(&node)
    }

    pub(crate) fn index_named(&mut self, node: NodeId, connected: bool) {
        let keys = if connected {
            self.named_keys(node)
        } else {
            [None, None]
        };
        self.index_named_keys(node, keys);
    }

    pub(crate) fn index_named_keys(&mut self, node: NodeId, keys: [Option<Atom>; 2]) {
        if keys == [None, None] && !self.named_keys.contains_key(&node) {
            return;
        }
        let old = if keys == [None, None] {
            self.named_keys.remove(&node)
        } else {
            self.named_keys.insert(node, keys.clone())
        }
        .unwrap_or_default();
        if old == keys {
            return;
        }
        for key in old.into_iter().flatten() {
            if let Entry::Occupied(mut entry) = self.named.entry(key)
                && entry.get_mut().remove(node)
            {
                entry.remove();
            }
        }
        for key in keys.into_iter().flatten() {
            match self.named.entry(key) {
                Entry::Occupied(mut entry) => entry.get_mut().insert(node),
                Entry::Vacant(entry) => {
                    entry.insert(NamedBucket::One(node));
                }
            }
        }
    }

    pub(crate) fn owns_sheet(&self, node: NodeId) -> bool {
        self.element(node).is_some_and(Self::owns_sheet_record)
    }

    pub(crate) fn owns_sheet_record(element: &ElementRecord) -> bool {
        (element.name.local == local_name!("style")
            && (element.name.ns == ns!(html) || element.name.ns == ns!(svg)))
            || (element.name.local == local_name!("link") && element.name.ns == ns!(html))
    }

    pub(crate) fn is_resource(&self, node: NodeId) -> bool {
        self.element(node).is_some_and(Self::is_resource_record)
    }

    pub(crate) fn is_resource_record(element: &ElementRecord) -> bool {
        (element.name.ns == ns!(html)
            && (element.name.local == local_name!("link")
                || element.name.local == local_name!("meta")
                || element.name.local == local_name!("script")
                || element.name.local == local_name!("style")
                || element.name.local == local_name!("img")
                || element.name.local == local_name!("selectedcontent")
                || element.name.local == local_name!("audio")
                || element.name.local == local_name!("video")
                || element.name.local == local_name!("source")
                || element.name.local == local_name!("canvas")
                || (element.name.local == local_name!("input")
                    && element
                        .attribute(&ns!(), &local_name!("type"))
                        .is_some_and(|value| value.eq_ignore_ascii_case("image")))
                || matches!(
                    &*element.name.local,
                    "camera" | "geolocation" | "install" | "microphone" | "usermedia"
                )))
            || (element.name.ns == ns!(svg)
                && (element.name.local == local_name!("script")
                    || element.name.local == local_name!("style")
                    || element.name.local == local_name!("image")))
    }

    pub(crate) fn is_element_named(&self, node: NodeId, local: &LocalName) -> bool {
        self.element(node).is_some_and(|element| {
            element.name.local == *local
                && (element.name.ns == ns!(html) || element.name.ns == ns!(svg))
        })
    }

    pub(crate) fn needs_connect_hook_record(element: &ElementRecord) -> bool {
        Self::is_frame_record(element)
            || Self::is_resource_record(element)
            || Self::owns_sheet_record(element)
            || (element.name.ns == ns!(html) && element.name.local == local_name!("base"))
            || (element.name.local == local_name!("meta")
                && (element.name.ns == ns!(html) || element.name.ns == ns!(svg)))
            || Self::is_drawable_canvas_record(element)
            || element.id().is_some()
            || element
                .attribute(&ns!(), &local_name!("name"))
                .is_some_and(|name| !name.is_empty())
    }

    pub(crate) fn needs_connect_hook(&self, node: NodeId) -> bool {
        self.is_named_indexed(node)
            || self.drawable_canvases.contains(&node)
            || self
                .element(node)
                .is_some_and(Self::needs_connect_hook_record)
    }

    pub(crate) fn refresh_connect_hook(&self, node: NodeId) {
        self.set_flag(node, Flags::CONNECT_HOOK, self.needs_connect_hook(node));
    }

    pub(crate) fn is_frame_record(element: &ElementRecord) -> bool {
        element.name.ns == ns!(html)
            && (element.name.local == local_name!("iframe")
                || element.name.local == local_name!("frame")
                || element.name.local == local_name!("object")
                || element.name.local == local_name!("embed"))
    }

    pub(crate) fn record_resource(&mut self, node: NodeId) {
        self.resources.push(node.get());
        self.header[Header::ResourceCount as usize].store(to_u32(self.resources.len()), Relaxed);
    }

    pub(crate) fn forget_resources_of(&mut self, document: NodeId) {
        let mut resources = std::mem::take(&mut self.resources);
        resources.retain(|&id| {
            NodeId::new(id).is_some_and(|node| self.owner_document(node) != document)
        });
        self.resources = resources;
        self.header[Header::ResourceCount as usize].store(to_u32(self.resources.len()), Relaxed);
    }

    pub(crate) fn take_resources(&mut self) -> Vec<u32> {
        self.header[Header::ResourceCount as usize].store(0, Relaxed);
        std::mem::take(&mut self.resources)
    }

    pub(crate) fn record_removed_frame(&mut self, node: NodeId) {
        self.removed_frames.push(node.get());
    }

    pub(crate) fn take_removed_frames(&mut self) -> Vec<u32> {
        std::mem::take(&mut self.removed_frames)
    }

    pub(crate) fn bump_frames_version(&self) {
        let version = &self.header[Header::FramesVersion as usize];
        version.store(version.load(Relaxed).wrapping_add(1), Relaxed);
    }

    pub(crate) fn is_frame(&self, node: NodeId) -> bool {
        self.element(node).is_some_and(Self::is_frame_record)
    }

    pub(crate) fn connected_frames(&self) -> Vec<NodeId> {
        self.connected_frames.iter().copied().collect()
    }

    fn owned_nodes(&self, documents: &[NodeId]) -> Vec<NodeId> {
        let document_set: FxHashSet<NodeId> = documents.iter().copied().collect();
        let owned = |node: NodeId| document_set.contains(&self.owner_document(node));
        let expected: usize = documents
            .iter()
            .map(|&document| self.document(document).nodes)
            .sum();
        let mut nodes = Vec::with_capacity(expected + documents.len());
        let mut stack = documents.to_vec();
        while let Some(node) = stack.pop() {
            if self.get(node, Field::Kind) & Flags::TYPE == 0 {
                continue;
            }
            if self.node_type(node) != NodeType::Document && owned(node) {
                nodes.push(node);
            }
            stack.extend(self.children(node));
            if let Some(element) = self.element(node) {
                stack.extend(element.shadow_root);
                stack.extend(element.template_contents);
            }
        }
        if nodes.len() != expected {
            nodes = (1..self.next_slot)
                .filter_map(NodeId::new)
                .filter(|&node| {
                    let kind = self.get(node, Field::Kind) & Flags::TYPE;
                    kind != 0 && kind != NodeType::Document as u32 && owned(node)
                })
                .collect();
        }
        nodes.extend_from_slice(documents);
        nodes
    }

    pub(crate) fn release(&mut self, node: NodeId) {
        self.bump_attribute_version(node);
        let data = self.get(node, Field::Data);
        let kind = self.node_type(node);
        let owner = self.owner_document(node);
        if owner != node && self.get(owner, Field::Kind) & Flags::TYPE == NodeType::Document as u32
        {
            self.document_mut(owner).nodes -= 1;
        }
        if !self.assigned_nodes.is_empty() {
            self.assign_slot(node, Vec::new());
        }
        if let Some(slot) = forget(&mut self.assigned_slots, node)
            && let Some(nodes) = self.assigned_nodes.get_mut(&slot)
        {
            nodes.retain(|&other| other != node);
        }
        match kind {
            NodeType::Element => {
                if !self.named_keys.is_empty() {
                    self.index_named(node, false);
                }
                self.connected_frames.remove(&node);
                self.drawable_canvases.remove(&node);
                self.elements[data as usize].clear();
                self.free_elements.push(data);
                forget(&mut self.control_values, node);
                forget(&mut self.scroll_positions, node);
            }
            NodeType::Document => {
                self.documents[data as usize] = DocumentRecord::default();
                self.free_documents.push(data);
                self.container_sizes.remove(&node);
                self.container_scroll_states.remove(&node);
                self.container_fallbacks.remove(&node);
            }
            kind if kind.is_character_data() => {
                let text = &mut self.texts[data as usize];
                self.live_text_bytes = self.live_text_bytes.saturating_sub(text.len());
                *text = TextEntry::Owned(String::new());
                self.free_texts.push(data);
            }
            NodeType::DocumentType => {
                self.doctypes[data as usize] = Doctype::default();
                self.free_doctypes.push(data);
            }
            NodeType::DocumentFragment if self.is_shadow_root(node) => {
                self.free_shadow_roots.push(data);
                self.reference_targets.remove(&node);
                self.header[Header::ShadowRootCount as usize].store(
                    to_u32(self.shadow_roots.len() - self.free_shadow_roots.len()),
                    Relaxed,
                );
            }
            _ => {}
        }
        let version = &self.header[Header::DataVersion as usize];
        version.store(version.load(Relaxed).wrapping_add(1), Relaxed);
        let (page, offset) = locate(node.slot());
        let slot = &self.pages[page][offset * Field::COUNT..][..Field::COUNT];
        for field in slot {
            field.store(0, Relaxed);
        }
        self.free_slots.push(node);
    }
}

impl Tree {
    pub fn set_control_value(&mut self, element: NodeId, value: String) {
        let automatic = self.store.element(element).is_some_and(|record| {
            record
                .attribute(&ns!(), &local_name!("dir"))
                .is_some_and(|dir| dir.eq_ignore_ascii_case("auto"))
        });
        let changed = self.store.control_values.get(&element) != Some(&value);
        self.store.control_values.insert(element, value);
        self.store.bump_dir_version();
        if automatic && changed {
            self.store.bump_attribute_version(element);
        }
    }
}

impl Store {
    pub(crate) fn assigned_slot(&self, node: NodeId) -> Option<NodeId> {
        self.assigned_slots.get(&node).copied()
    }

    fn assign_slot(&mut self, slot: NodeId, nodes: Vec<NodeId>) -> bool {
        let previous = if nodes.is_empty() {
            self.assigned_nodes.remove(&slot)
        } else {
            self.assigned_nodes.insert(slot, nodes.clone())
        }
        .unwrap_or_default();
        if previous == nodes {
            return false;
        }
        for node in previous {
            if self.assigned_slots.get(&node) == Some(&slot) {
                self.assigned_slots.remove(&node);
            }
        }
        for node in nodes {
            self.assigned_slots.insert(node, slot);
        }
        true
    }
}

impl Tree {
    pub fn set_assigned_nodes(&mut self, slot: NodeId, nodes: Vec<NodeId>) {
        if self.store.assign_slot(slot, nodes) {
            self.store.bump_attribute_version(slot);
            self.store.bump_dir_version();
        }
    }
}

impl Tree {
    pub fn connected_frames(&self) -> Vec<NodeId> {
        self.store.connected_frames()
    }

    pub fn take_adopted(&mut self) -> Vec<u32> {
        self.store.take_adopted()
    }

    pub fn script_line(&self, script: NodeId) -> u32 {
        self.script_lines.get(&script).copied().unwrap_or(0)
    }

    pub fn take_resources(&mut self) -> Vec<u32> {
        self.store.take_resources()
    }

    pub fn take_removed_frames(&mut self) -> Vec<u32> {
        self.store.take_removed_frames()
    }

    pub fn estimated_memory_bytes(&self) -> usize {
        let live_elements = self
            .store
            .elements
            .len()
            .saturating_sub(self.store.free_elements.len());
        let live_texts = self
            .store
            .texts
            .len()
            .saturating_sub(self.store.free_texts.len());
        let live_documents = self
            .store
            .documents
            .len()
            .saturating_sub(self.store.free_documents.len());
        let live_shadow_roots = self
            .store
            .shadow_roots
            .len()
            .saturating_sub(self.store.free_shadow_roots.len());
        live_elements * 192
            + live_texts * 64
            + self.store.live_text_bytes
            + live_documents * 512
            + live_shadow_roots * 256
            + self.styles.len() * 16_384
            + self.layouts.len() * 16_384
            + self.sheets.len() * 4_096
            + self.parsers.len() * 8_192
            + self.canvases.estimated_memory_bytes()
    }

    pub fn note_memory(&self) {
        let kib = self.estimated_memory_bytes() / 1024;
        self.header[Header::MemoryKib as usize]
            .store(u32::try_from(kib).unwrap_or(u32::MAX), Relaxed);
    }

    pub(crate) fn is_live_document(&self, node: NodeId) -> bool {
        self.get(node, Field::Kind) & Flags::TYPE == NodeType::Document as u32
    }

    pub fn is_template_owner(&self, document: NodeId) -> bool {
        self.document(document).template_owner == Some(document)
    }

    pub fn release_documents(&mut self, documents: &[NodeId]) -> Vec<NodeId> {
        let mut all: Vec<NodeId> = documents
            .iter()
            .copied()
            .filter(|&document| self.is_live_document(document))
            .collect();
        for document in all.clone() {
            if let Some(owner) = self.document(document).template_owner
                && self.is_live_document(owner)
                && self.document(owner).template_source == Some(document)
                && !all.contains(&owner)
            {
                all.push(owner);
            }
        }
        for &document in &all {
            self.parsers.remove(&document);
            self.styles.remove(&document);
            self.release_layouts(document);
        }
        self.release_sheets(&all);
        let released = self.store.owned_nodes(&all);
        self.forget_nodes(&released);
        released
    }

    pub(crate) fn forget_nodes(&mut self, nodes: &[NodeId]) {
        let mut owners: Vec<NodeId> = Vec::new();
        let mut last_owner: Option<NodeId> = None;
        for &node in nodes {
            self.forget_owner(node);
            forget(&mut self.locations, node);
            forget(&mut self.implicit_anchors, node);
            forget(&mut self.store.shadow_styles, node);
            let owner = self.owner_document(node);
            if last_owner != Some(owner) {
                last_owner = Some(owner);
                if !owners.contains(&owner) {
                    owners.push(owner);
                }
            }
        }
        let tracked: Vec<Option<NodeId>> = owners
            .iter()
            .map(|&document| self.tracked_document(document))
            .collect();
        for &owner in &owners {
            if let Some(layout) = self.layouts.get_mut(&owner) {
                if layout.references_element(nodes) {
                    self.layouts.remove(&owner);
                } else {
                    layout.forget_text_offsets(nodes);
                }
            }
            if let Some(style) = self.styles.get_mut(&owner) {
                style.forget_nodes(nodes);
            }
        }
        let mut documents: Vec<NodeId> = Vec::new();
        for &node in nodes {
            if self.node_type(node) == NodeType::Document {
                documents.push(node);
            } else {
                self.store.release(node);
            }
        }
        for document in documents {
            self.store.release(document);
        }
        for document in tracked {
            self.style_changed(document);
        }
        if self.implicit_anchors.is_empty()
            && self.anchor_memory.is_empty()
            && self.drawables.is_empty()
            && self.animations.is_empty()
        {
            return;
        }
        let released: FxHashSet<NodeId> = nodes.iter().copied().collect();
        if !self.implicit_anchors.is_empty() {
            self.implicit_anchors
                .retain(|_, anchor| !released.contains(anchor));
        }
        if !self.anchor_memory.is_empty() {
            if nodes.len() * 4 < self.anchor_memory.len() {
                for &node in nodes {
                    for index in 0..4 {
                        self.anchor_memory.remove(&(node, index));
                    }
                }
            } else {
                self.anchor_memory
                    .retain(|(node, _), _| !released.contains(node));
            }
        }
        self.drawables.retain(|node| !released.contains(&node));
        self.animations.forget_nodes(&released);
    }

    pub fn set_image_size(&mut self, element: NodeId, size: Option<NaturalSize>) {
        match size {
            Some(size) => self.image_sizes.insert(element, size),
            None => self.image_sizes.remove(&element),
        };
        let tracked = self.will_change_children(element);
        self.store.bump_attribute_version(element);
        self.style_changed(tracked);
    }

    pub fn set_implicit_anchor(&mut self, element: NodeId, anchor: Option<NodeId>) {
        let changed = match anchor {
            Some(anchor) => self.implicit_anchors.insert(element, anchor) != Some(anchor),
            None => self.implicit_anchors.remove(&element).is_some(),
        };
        if changed {
            self.store.bump_attribute_version(element);
        }
    }

    pub fn parsed_shadow_roots(&self, root: NodeId) -> Vec<u32> {
        if !self.store.has_shadow_roots() {
            return Vec::new();
        }
        let mut out = Vec::new();
        self.collect_parsed_shadow_roots(root, &mut out);
        out
    }

    fn collect_parsed_shadow_roots(&self, root: NodeId, out: &mut Vec<u32>) {
        let mut stack = vec![self.inclusive_descendants(root)];
        while let Some(nodes) = stack.last_mut() {
            let Some(node) = nodes.next() else {
                stack.pop();
                continue;
            };
            if let Some(shadow) = self.shadow_root(node) {
                out.push(shadow.get());
                stack.push(self.inclusive_descendants(shadow));
            }
        }
    }

    pub fn header(&self) -> &Page {
        &self.store.header
    }

    pub fn pages(&self) -> &[Page] {
        &self.store.pages
    }
}

impl std::ops::Deref for Tree {
    type Target = Store;

    fn deref(&self) -> &Store {
        &self.store
    }
}

fn locate(slot: usize) -> (usize, usize) {
    let page = (slot / Store::FIRST_PAGE_SLOTS + 1).ilog2() as usize;
    (page, slot - ((1 << page) - 1) * Store::FIRST_PAGE_SLOTS)
}

pub(crate) fn forget<V>(map: &mut FxHashMap<NodeId, V>, node: NodeId) -> Option<V> {
    if map.is_empty() {
        None
    } else {
        map.remove(&node)
    }
}

fn recycle<T>(items: &mut Vec<T>, free: &mut Vec<u32>, item: T) -> u32 {
    if let Some(index) = free.pop() {
        items[index as usize] = item;
        index
    } else {
        items.push(item);
        to_u32(items.len() - 1)
    }
}

pub(crate) fn to_u32(value: usize) -> u32 {
    u32::try_from(value).expect("value exceeds u32::MAX")
}
