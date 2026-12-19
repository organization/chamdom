mod anchor;
pub(crate) use anchor::{AnchorMemory, BoxKey};
mod build;
pub(crate) mod caret;
mod fonts;
mod hit;
pub(crate) mod paint;
mod pass;
mod query;
mod replaced;
mod scroll;
mod stacking;
mod table;
mod text_style;

use std::cell::{OnceCell, RefCell};
use std::collections::HashMap;

use euclid::default::Transform3D;
use html5ever::{local_name, ns};
use parley::{BaseDirection, FontContext, Layout as TextLayout, LayoutContext};
use style::Atom;
use style::computed_values::position::T as Position;
use style::logical_geometry::{PhysicalSide, WritingMode};
use style::properties::ComputedValues;
use style::properties::style_structs::Font;
use style::selector_parser::PseudoElement;
use style::servo_arc::Arc;
use style::values::computed::CSSPixelLength;
use style::values::computed::position::Inset;
use style::values::generics::transform::{GenericRotate, GenericScale, GenericTranslate};
use style::values::specified::box_::{Display, DisplayInside, DisplayOutside};
use stylo_taffy::StyleFlags;
use taffy::{Cache, DetailedGridInfo, Layout, OofCandidate, Point, Rect, Size};

use self::build::Generated;
pub(crate) use self::fonts::PrimaryMetrics;
use self::fonts::TextContext;
pub use self::fonts::{
    FontSetup, derive_font_set, register_font, release_font, release_font_set, set_font_faces,
};
use self::paint::Drawable;
use self::text_style::text_style;
use crate::styling::{DEFAULT_VIEWPORT, parse_pseudo};
use crate::tree::{NodeId, NodeType, Store, Tree};

pub fn font_set(setup: FontSetup) -> u32 {
    with_context(|context| context.font_set(setup))
}

pub(crate) fn font_metrics(
    set: u32,
    font: &Font,
    size: f32,
    vertical: bool,
) -> Option<PrimaryMetrics> {
    let families = text_style::font_families(font);
    let attributes = text_style::font_attributes(font);
    with_text(set, |fonts, _| {
        fonts::primary_metrics(fonts, &families, attributes, size, vertical)
    })
}

const CONTAINER_PASSES: usize = 64;

pub(crate) static FONT_VERSION: std::sync::atomic::AtomicU32 = std::sync::atomic::AtomicU32::new(0);

fn with_context<R>(f: impl FnOnce(&mut TextContext) -> R) -> R {
    TEXT.with(|cell| f(cell.borrow_mut().get_or_insert_with(TextContext::new)))
}

pub(crate) fn with_text<R>(
    set: u32,
    f: impl FnOnce(&mut FontContext, &mut LayoutContext<u32>) -> R,
) -> R {
    with_context(|context| {
        let (fonts, layout) = context.fonts(set);
        f(fonts, layout)
    })
}

thread_local! {
    static TEXT: RefCell<Option<TextContext>> = const { RefCell::new(None) };
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Kind {
    Flow,
    FlowRoot,
    Flex,
    Grid,
    Inline,
    Replaced,
}

struct LayoutBox {
    element: NodeId,
    style: Arc<ComputedValues>,
    flags: StyleFlags,
    kind: Kind,
    children: Vec<usize>,
    hoisted: Vec<usize>,
    out_of_flow: bool,
    text: Option<Box<TextLayout<u32>>>,
    performed: Option<(f32, Vec<Size<f32>>)>,
    intrinsic: Size<f32>,
    fills_width: bool,
    keeps_ratio: bool,
    cache: Cache,
    layout: Layout,
    logical: Layout,
    origin: Point<f32>,
    parent: Option<usize>,
    context: WritingMode,
    grid: Option<Box<DetailedGridInfo<Atom>>>,
    drawable: Drawable,
    candidate: Option<OofCandidate>,
    anchor_center: Point<Option<f32>>,
    overflow_limit: Option<Rect<f32>>,
    layer: Layer,
    scrollable_overflow: OnceCell<Option<Rect<f32>>>,
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Layer {
    Document,
    Top,
}

#[derive(Clone, Copy, PartialEq)]
struct LayoutKey {
    tree: u32,
    attributes: u32,
    data: u32,
    sheets: u32,
    fonts: u32,
    font_set: u32,
    viewport: (f32, f32),
}

pub(crate) struct DocumentLayout {
    boxes: Vec<LayoutBox>,
    principal: HashMap<NodeId, usize>,
    inline_roots: HashMap<NodeId, usize>,
    text_offsets: HashMap<NodeId, Vec<[usize; 3]>>,
    generated_text: HashMap<usize, Vec<(std::ops::Range<usize>, usize)>>,
    generated: HashMap<(NodeId, usize), usize>,
    containers: Vec<Option<usize>>,
    key: LayoutKey,
    extent: Size<f32>,
    sticky: bool,
    pub(super) has_transforms_or_drawables: bool,
    styles: HashMap<NodeId, Arc<ComputedValues>>,
    generated_styles: Generated,
    anchored: HashMap<usize, anchor::Anchored>,
    signatures: HashMap<NodeId, [u64; 2]>,
    free: Vec<usize>,
}

#[derive(Clone, Copy)]
pub struct Metrics {
    pub rect: [f32; 4],
    pub border: [f32; 4],
    pub padding: [f32; 4],
    pub margin: [f32; 4],
    pub scroll: [f32; 2],
    pub scroll_from_end: [bool; 2],
    pub inline: bool,
}

fn is_out_of_flow(style: &ComputedValues) -> bool {
    matches!(
        style.get_box().position,
        Position::Absolute | Position::Fixed
    )
}

fn is_floating(style: &ComputedValues) -> bool {
    !matches!(
        style.get_box().float,
        style::computed_values::float::T::None
    )
}

pub(crate) enum LayoutChildren<'a> {
    Siblings {
        store: &'a Store,
        front: Option<NodeId>,
        back: Option<NodeId>,
    },
    Slice(std::iter::Copied<std::slice::Iter<'a, NodeId>>),
    Empty,
}

impl Iterator for LayoutChildren<'_> {
    type Item = NodeId;

    fn next(&mut self) -> Option<Self::Item> {
        match self {
            Self::Siblings { store, front, back } => {
                let current = (*front)?;
                if *front == *back {
                    *front = None;
                    *back = None;
                } else {
                    *front = store.next_sibling(current);
                }
                Some(current)
            }
            Self::Slice(iter) => iter.next(),
            Self::Empty => None,
        }
    }
}

impl DoubleEndedIterator for LayoutChildren<'_> {
    fn next_back(&mut self) -> Option<Self::Item> {
        match self {
            Self::Siblings { store, front, back } => {
                let current = (*back)?;
                if *front == *back {
                    *front = None;
                    *back = None;
                } else {
                    *back = store.previous_sibling(current);
                }
                Some(current)
            }
            Self::Slice(iter) => iter.next_back(),
            Self::Empty => None,
        }
    }
}

impl Store {
    pub(crate) fn layout_children(&self, node: NodeId) -> LayoutChildren<'_> {
        if let Some(element) = self.element(node) {
            if let Some(root) = element.shadow_root {
                return LayoutChildren::Siblings {
                    store: self,
                    front: self.first_child(root),
                    back: self.last_child(root),
                };
            }
            if element.name.ns == ns!(html) {
                if element.name.local == local_name!("template") {
                    return LayoutChildren::Empty;
                }
                if element.name.local == local_name!("slot")
                    && let Some(assigned) = self.assigned_nodes.get(&node)
                    && !assigned.is_empty()
                {
                    return LayoutChildren::Slice(assigned.iter().copied());
                }
            }
        }
        LayoutChildren::Siblings {
            store: self,
            front: self.first_child(node),
            back: self.last_child(node),
        }
    }
}

impl Tree {
    pub fn in_flat_tree(&self, node: NodeId) -> bool {
        if !self.store.is_live(node) {
            return false;
        }
        let mut current = node;
        while let Some(parent) = self.layout_parent(current) {
            if self.node_type(parent) == NodeType::Document {
                return true;
            }
            current = parent;
        }
        false
    }

    fn layout_parent(&self, node: NodeId) -> Option<NodeId> {
        let parent = self.parent(node)?;
        if self.node_type(parent) != NodeType::Element {
            return self.shadow_host(parent).or(Some(parent));
        }
        if self.shadow_root(parent).is_none() {
            return Some(parent);
        }
        self.store.assigned_slot(node)
    }

    fn layout_key(&self, document: NodeId) -> LayoutKey {
        LayoutKey {
            tree: self.store.versions(document).tree.get(),
            attributes: self.store.versions(document).attributes.get(),
            data: self.store.versions(document).data.get(),
            sheets: self.store.versions(document).sheets.get(),
            fonts: FONT_VERSION.load(std::sync::atomic::Ordering::Relaxed),
            font_set: self.document(document).fonts,
            viewport: self.document(document).viewport.unwrap_or(DEFAULT_VIEWPORT),
        }
    }

    fn layout_fresh(&self, document: NodeId) -> bool {
        self.layouts
            .get(&document)
            .is_some_and(|layout| layout.key == self.layout_key(document))
    }

    pub(crate) fn settle_containers(&mut self, document: NodeId) -> bool {
        if self.layout_fresh(document) {
            return false;
        }
        self.document_layout(document);
        true
    }

    fn document_layout(&mut self, document: NodeId) -> Option<&DocumentLayout> {
        if !self.layout_fresh(document) {
            let root = self.document_element(document)?;
            let mut before_last = None;
            for _ in 0..CONTAINER_PASSES {
                let previous = self.layouts.remove(&document);
                let (mut layout, sizes, scroll_states) =
                    self.build_layout(document, root, previous);
                layout.has_transforms_or_drawables = layout.boxes.iter().any(|item| {
                    item.drawable.is_root()
                        || item.drawable.is_canvas()
                        || box_transform(item).is_some()
                });
                let anchored = layout.anchored_containers();
                self.layouts.insert(document, Box::new(layout));
                if self
                    .store
                    .container_sizes
                    .get(&document)
                    .map_or(sizes.is_empty(), |old| *old == sizes)
                    && self
                        .store
                        .container_scroll_states
                        .get(&document)
                        .map_or(scroll_states.is_empty(), |old| *old == scroll_states)
                    && self
                        .store
                        .container_fallbacks
                        .get(&document)
                        .map_or(anchored.is_empty(), |old| *old == anchored)
                {
                    break;
                }
                let current = (sizes, scroll_states, anchored);
                if before_last.as_ref() == Some(&current) {
                    break;
                }
                if self.store.container_fallbacks.get(&document) != Some(&current.2) {
                    self.store.bump_attribute_version(document);
                }
                before_last = Some((
                    self.store
                        .container_sizes
                        .insert(document, current.0)
                        .unwrap_or_default(),
                    self.store
                        .container_scroll_states
                        .insert(document, current.1)
                        .unwrap_or_default(),
                    self.store
                        .container_fallbacks
                        .insert(document, current.2)
                        .unwrap_or_default(),
                ));
                if let Some(style) = self.styles.get_mut(&document) {
                    style.invalidate();
                }
            }
        }
        self.layouts.get(&document).map(|layout| &**layout)
    }

    pub(crate) fn release_layouts(&mut self, document: NodeId) {
        self.layouts.remove(&document);
    }
}

impl DocumentLayout {
    fn new(key: LayoutKey) -> Self {
        DocumentLayout {
            boxes: Vec::new(),
            principal: HashMap::new(),
            inline_roots: HashMap::new(),
            text_offsets: HashMap::new(),
            generated_text: HashMap::new(),
            generated: HashMap::new(),
            containers: Vec::new(),
            key,
            extent: Size::ZERO,
            sticky: false,
            has_transforms_or_drawables: false,
            styles: HashMap::new(),
            generated_styles: HashMap::new(),
            anchored: HashMap::new(),
            signatures: HashMap::new(),
            free: Vec::new(),
        }
    }

    pub(crate) fn references_element(&self, nodes: &[NodeId]) -> bool {
        nodes.iter().any(|node| {
            self.styles.contains_key(node)
                || self.principal.contains_key(node)
                || self.signatures.contains_key(node)
        })
    }

    pub(crate) fn forget_text_offsets(&mut self, nodes: &[NodeId]) {
        if self.text_offsets.is_empty() {
            return;
        }
        for node in nodes {
            self.text_offsets.remove(node);
        }
    }

    fn layout_offset(&self, node: NodeId, offset: usize) -> Option<usize> {
        let offsets = self.text_offsets.get(&node)?;
        let index = offsets
            .partition_point(|&[start, ..]| start <= offset)
            .checked_sub(1)?;
        let [start, layout, kept] = offsets[index];
        Some(layout + (offset - start).min(kept))
    }

    fn dom_offset(&self, node: NodeId, offset: usize) -> Option<usize> {
        let offsets = self.text_offsets.get(&node)?;
        let index = offsets
            .partition_point(|&[_, layout, _]| layout <= offset)
            .checked_sub(1)?;
        let [start, layout, kept] = offsets[index];
        Some(start + (offset - layout).min(kept))
    }

    fn box_of(&self, element: NodeId, pseudo: Option<&str>) -> Option<usize> {
        let which = match pseudo.map(parse_pseudo) {
            None => return self.principal.get(&element).copied(),
            Some(Some(PseudoElement::Before)) => 0,
            Some(Some(PseudoElement::After)) => 1,
            Some(Some(PseudoElement::InterestButton)) => 2,
            Some(_) => return None,
        };
        self.generated.get(&(element, which)).copied()
    }
}

fn base_direction(style: &ComputedValues) -> BaseDirection {
    match style.get_inherited_box().direction {
        style::computed_values::direction::T::Rtl => BaseDirection::Rtl,
        style::computed_values::direction::T::Ltr => BaseDirection::Ltr,
    }
}

fn paint_children(
    layout: &DocumentLayout,
    index: usize,
) -> impl DoubleEndedIterator<Item = usize> + '_ {
    let item = &layout.boxes[index];
    let replaced = item.kind == Kind::Replaced;
    item.children
        .iter()
        .copied()
        .filter(move |&child| !replaced && !layout.boxes[child].out_of_flow)
        .chain(item.hoisted.iter().copied().filter(move |_| !replaced))
}

fn border_box(item: &LayoutBox) -> Rect<f32> {
    Rect {
        left: item.origin.x,
        right: item.origin.x + item.layout.size.width,
        top: item.origin.y,
        bottom: item.origin.y + item.layout.size.height,
    }
}

fn padding_box(item: &LayoutBox) -> Rect<f32> {
    let outer = border_box(item);
    let border = item.layout.border;
    Rect {
        left: outer.left + border.left,
        right: outer.right - border.right,
        top: outer.top + border.top,
        bottom: outer.bottom - border.bottom,
    }
}

fn content_size(item: &LayoutBox) -> Size<f32> {
    let edges = (item.layout.border + item.layout.padding).sum_axes();
    Size {
        width: (item.layout.size.width - edges.width).max(0.0),
        height: (item.layout.size.height - edges.height).max(0.0),
    }
}

fn relative_offset(style: &ComputedValues, basis: Size<f32>) -> Point<f32> {
    if style.get_box().position != Position::Relative {
        return Point::ZERO;
    }
    let position = style.get_position();
    let resolve = |value: &Inset, basis: f32| match value {
        Inset::LengthPercentage(value) => Some(value.resolve(CSSPixelLength::new(basis)).px()),
        _ => None,
    };
    let axis = |start: &Inset, end: &Inset, basis: f32| {
        resolve(start, basis)
            .or_else(|| resolve(end, basis).map(|value| -value))
            .unwrap_or(0.0)
    };
    Point {
        x: axis(&position.left, &position.right, basis.width),
        y: axis(&position.top, &position.bottom, basis.height),
    }
}

fn content_box(item: &LayoutBox) -> Rect<f32> {
    let outer = padding_box(item);
    let padding = item.layout.padding;
    Rect {
        left: outer.left + padding.left,
        right: outer.right - padding.right,
        top: outer.top + padding.top,
        bottom: outer.bottom - padding.bottom,
    }
}

fn opposite(side: PhysicalSide) -> PhysicalSide {
    match side {
        PhysicalSide::Top => PhysicalSide::Bottom,
        PhysicalSide::Right => PhysicalSide::Left,
        PhysicalSide::Bottom => PhysicalSide::Top,
        PhysicalSide::Left => PhysicalSide::Right,
    }
}

fn physical_rect([left, top, width, height]: [f32; 4]) -> Rect<f32> {
    Rect {
        left,
        right: left + width,
        top,
        bottom: top + height,
    }
}

fn text_rect(item: &LayoutBox, x: f32, y: f32, width: f32, height: f32) -> [f32; 4] {
    let outer = padding_box(item);
    let padding = item.layout.padding;
    let left = outer.left + padding.left;
    let top = outer.top + padding.top;
    let mode = item.style.writing_mode;
    if !mode.is_vertical() {
        return [left + x, top + y, width, height];
    }
    let block = if mode.is_vertical_lr() {
        left + y
    } else {
        outer.right - padding.right - y - height
    };
    [block, top + x, height, width]
}

fn box_transform(item: &LayoutBox) -> Option<Transform3D<f64>> {
    let style = item.style.get_box();
    if style.transform.0.is_empty()
        && style.rotate == GenericRotate::None
        && style.scale == GenericScale::None
        && style.translate == GenericTranslate::None
    {
        return None;
    }
    let size = item.layout.size;
    let reference = euclid::default::Rect::new(
        euclid::default::Point2D::origin(),
        euclid::default::Size2D::new(
            CSSPixelLength::new(size.width),
            CSSPixelLength::new(size.height),
        ),
    );
    let (mut matrix, _) = style
        .transform
        .to_transform_3d_matrix_f64(Some(&reference))
        .ok()?;
    if let GenericScale::Scale(x, y, z) = style.scale {
        matrix = matrix.then(&Transform3D::scale(
            f64::from(x),
            f64::from(y),
            f64::from(z),
        ));
    }
    let rotation = match style.rotate {
        GenericRotate::None => None,
        GenericRotate::Rotate(angle) => Some((0.0, 0.0, 1.0, angle)),
        GenericRotate::Rotate3D(x, y, z, angle) => Some((x, y, z, angle)),
    };
    if let Some((x, y, z, angle)) = rotation {
        matrix = matrix.then(&Transform3D::rotation(
            f64::from(x),
            f64::from(y),
            f64::from(z),
            euclid::Angle::radians(angle.radians64()),
        ));
    }
    if let GenericTranslate::Translate(x, y, z) = &style.translate {
        matrix = matrix.then(&Transform3D::translation(
            f64::from(x.resolve(CSSPixelLength::new(size.width)).px()),
            f64::from(y.resolve(CSSPixelLength::new(size.height)).px()),
            f64::from(z.px()),
        ));
    }
    let origin = &style.transform_origin;
    let x = f64::from(
        item.origin.x
            + origin
                .horizontal
                .resolve(CSSPixelLength::new(size.width))
                .px(),
    );
    let y = f64::from(
        item.origin.y
            + origin
                .vertical
                .resolve(CSSPixelLength::new(size.height))
                .px(),
    );
    let z = f64::from(origin.depth.px());
    Some(
        Transform3D::translation(-x, -y, -z)
            .then(&matrix)
            .then(&Transform3D::translation(x, y, z)),
    )
}

fn has_area(rect: Rect<f32>) -> bool {
    rect.right > rect.left && rect.bottom > rect.top
}

fn unite(area: Option<Rect<f32>>, rect: Rect<f32>) -> Rect<f32> {
    area.map_or(rect, |area| area.union(rect))
}

fn margin_box(item: &LayoutBox) -> Rect<f32> {
    let outer = border_box(item);
    let margin = item.layout.margin;
    Rect {
        left: outer.left - margin.left,
        right: outer.right + margin.right,
        top: outer.top - margin.top,
        bottom: outer.bottom + margin.bottom,
    }
}

pub(crate) fn takes_size_containment(display: Display) -> bool {
    let inside = display.inside();
    let outside = display.outside();
    !display.is_contents()
        && !display.is_none()
        && inside != DisplayInside::Table
        && outside != DisplayOutside::InternalTable
        && outside != DisplayOutside::InternalRuby
        && !(outside == DisplayOutside::Inline && inside == DisplayInside::Flow)
}

const fn is_white_space(character: char) -> bool {
    matches!(character, ' ' | '\t' | '\n' | '\r' | '\x0c')
}

fn inline_outside(display: Display) -> bool {
    matches!(
        display.outside(),
        DisplayOutside::Inline | DisplayOutside::InternalRuby
    )
}

fn inline_flow(display: Display) -> bool {
    inline_outside(display)
        && matches!(
            display.inside(),
            DisplayInside::Flow
                | DisplayInside::Ruby
                | DisplayInside::RubyBase
                | DisplayInside::RubyBaseContainer
                | DisplayInside::RubyText
                | DisplayInside::RubyTextContainer
        )
}
