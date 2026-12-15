mod anchor;
pub(crate) use anchor::{AnchorMemory, BoxKey};
pub(crate) mod caret;
mod fonts;
pub(crate) mod paint;
mod table;
mod text_style;

use std::borrow::Cow;
use std::cell::{OnceCell, RefCell};
use std::collections::HashMap;

use euclid::default::Transform3D;
use html5ever::{LocalName, local_name, ns};
use parley::{
    AlignmentOptions, BaseDirection, FontContext, InlineBox, InlineBoxKind, Layout as TextLayout,
    LayoutContext, PositionedLayoutItem, StyleProperty, WhiteSpaceCollapse,
};
use style::Atom;
use style::computed_values::isolation::T as Isolation;
use style::computed_values::mix_blend_mode::T as MixBlendMode;
use style::computed_values::position::T as Position;
use style::computed_values::visibility::T as Visibility;
use style::dom::TElement;
use style::logical_geometry::{PhysicalSide, WritingMode};
use style::properties::style_structs::Font;
use style::properties::{ComputedValues, LonghandId, PropertyId};
use style::selector_parser::PseudoElement;
use style::servo_arc::Arc;
use style::stylesheets::container_rule::ContainerScrollState;
use style::values::computed::CSSPixelLength;
use style::values::computed::length_percentage::CalcLengthPercentage;
use style::values::computed::position::Inset;
use style::values::computed::transform::{Matrix3D, TransformOperation};
use style::values::computed::{Appearance, ContainerType, Image, Perspective, TransformBox};
use style::values::generics::basic_shape::GenericClipPath;
use style::values::generics::counters::{Content, ContentItem};
use style::values::generics::length::GenericLengthPercentageOrAuto;
use style::values::generics::position::GenericZIndex;
use style::values::generics::transform::{GenericRotate, GenericScale, GenericTranslate};
use style::values::specified::box_::{
    Contain, Display, DisplayInside, DisplayOutside, WillChangeBits,
};
use style_dom::ElementState;
use style_traits::ToCss;
use stylo_taffy::{StyleFlags, TaffyStyloStyle, WritingModeExt};
use taffy::{
    AvailableSpace, AxisStaticEdge, AxisStaticPosition, BlockContext, BoxSizing, Cache, CacheTree,
    CoreStyle, DetailedGridInfo, DetailedGridTracksInfo, Direction, FlexDirection, FlexWrap,
    FlexboxContainerStyle, GridItemStyle, Layout, LayoutBlockContainer, LayoutContainingBlock,
    LayoutFlexboxContainer, LayoutGridContainer, LayoutInput, LayoutOutput, LayoutPartialTree,
    Line, MaybeMath, MaybeResolve, OofCandidate, OofPositioningArea, Overflow, Point, Rect,
    RequestedAxis, ResolveOrZero, RunMode, Size, SizingMode, TraversePartialTree, TraverseTree,
    compute_block_layout, compute_cached_layout, compute_flexbox_layout, compute_grid_layout,
    compute_hidden_layout, compute_leaf_layout, compute_oof_layout, compute_root_layout,
};

pub use self::fonts::FontSetup;
pub(crate) use self::fonts::PrimaryMetrics;
use self::fonts::TextContext;
use self::paint::Drawable;
use self::table::TableWrapper;
use self::text_style::{
    alignment, text_style, transform_text, vertical_align, white_space_collapse,
};
use crate::element::ElementRecord;
use crate::ensure_sufficient_stack;
use crate::select::ElementRef;
use crate::styling::{DEFAULT_VIEWPORT, parse_pseudo};
use crate::tree::{Header, NaturalSize, NodeId, NodeType, Tree};

pub fn register_font(family: &str, data: Vec<u8>, descriptors: [f32; 3]) -> bool {
    FONT_VERSION.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
    with_context(|context| context.register(family, data, descriptors))
}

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

// HACK: parley resolves nested span styles recursively and panics past u16::MAX styles, so inline
// elements nested deeper than this keep their ancestor's text style.
const MAX_INLINE_DEPTH: usize = 256;

const CONTAINER_PASSES: usize = 64;

// HACK: an inline box without text of its own gets a zero-width character, which parley shapes to an
// empty run with the box's font metrics, so the box still gets a position and a line fragment. A
// word joiner adds no line break opportunity; after white space, where the line can already break,
// a zero-width space keeps the break before the box's position instead of removing it.
const EMPTY_INLINE_MARKER: &str = "\u{2060}";
const EMPTY_INLINE_MARKER_AFTER_SPACE: &str = "\u{200b}";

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
    intrinsic: Size<f32>,
    fills_width: bool,
    keeps_ratio: bool,
    cache: Cache,
    layout: Layout,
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
    styles: HashMap<NodeId, Arc<ComputedValues>>,
    generated_styles: Generated,
    anchored: HashMap<usize, anchor::Anchored>,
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

fn taffy_id(index: usize) -> taffy::NodeId {
    taffy::NodeId::from(index)
}

fn box_index(node: taffy::NodeId) -> usize {
    usize::from(node)
}

fn inline_index(id: u64) -> usize {
    usize::try_from(id).expect("inline box ids are box indices")
}

fn resolve_calc(calc: *const (), basis: f32) -> f32 {
    // SAFETY: stylo_taffy only hands taffy pointers to the `CalcLengthPercentage` values of the
    // styles it wraps, and those styles outlive the layout pass.
    let calc = unsafe { &*calc.cast::<CalcLengthPercentage>() };
    calc.resolve(CSSPixelLength::new(basis)).px()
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

fn number_attribute(tree: &Tree, element: NodeId, name: &html5ever::LocalName) -> Option<f32> {
    tree.element(element)?
        .attribute(&ns!(), name)?
        .trim()
        .parse::<f32>()
        .ok()
        .filter(|value| value.is_finite() && *value >= 0.0)
}

fn unsigned_attribute(tree: &Tree, element: NodeId, name: &html5ever::LocalName) -> Option<u32> {
    let value = tree.element(element)?.attribute(&ns!(), name)?;
    let value = value.trim_start_matches(['\t', '\n', '\x0c', '\r', ' ']);
    let value = value.strip_prefix('+').unwrap_or(value);
    let digits = value.len() - value.trim_start_matches(|c: char| c.is_ascii_digit()).len();
    value[..digits].parse::<u32>().ok()
}

#[allow(clippy::cast_precision_loss)]
fn integer_attribute(tree: &Tree, element: NodeId, name: &html5ever::LocalName) -> Option<f32> {
    unsigned_attribute(tree, element, name).map(|number| number as f32)
}

fn natural_size(tree: &Tree, element: NodeId) -> NaturalSize {
    tree.image_sizes
        .get(&element)
        .copied()
        .unwrap_or(NaturalSize {
            width: Some(0.0),
            height: Some(0.0),
            ratio: None,
        })
}

fn concrete_size(natural: NaturalSize, width: Option<f32>, height: Option<f32>) -> Size<f32> {
    let ratio = natural.ratio;
    match (width, height) {
        (Some(width), Some(height)) => Size { width, height },
        (Some(width), None) => Size {
            width,
            height: ratio.map_or(natural.height.unwrap_or(150.0), |ratio| width / ratio),
        },
        (None, Some(height)) => Size {
            width: ratio.map_or(natural.width.unwrap_or(300.0), |ratio| height * ratio),
            height,
        },
        (None, None) => match (natural.width, natural.height, ratio) {
            (Some(width), Some(height), _) => Size { width, height },
            (Some(width), None, Some(ratio)) => Size {
                width,
                height: width / ratio,
            },
            (None, Some(height), Some(ratio)) => Size {
                width: height * ratio,
                height,
            },
            (None, None, Some(ratio)) if ratio > 2.0 => Size {
                width: 300.0,
                height: 300.0 / ratio,
            },
            (None, None, Some(ratio)) => Size {
                width: 150.0 * ratio,
                height: 150.0,
            },
            (width, height, None) => Size {
                width: width.unwrap_or(300.0),
                height: height.unwrap_or(150.0),
            },
        },
    }
}

#[allow(clippy::cast_possible_truncation)]
fn svg_natural_size(tree: &Tree, element: NodeId) -> NaturalSize {
    let width = number_attribute(tree, element, &local_name!("width"));
    let height = number_attribute(tree, element, &local_name!("height"));
    let view_box = tree
        .element(element)
        .and_then(|record| record.attribute(&ns!(), &LocalName::from("viewBox")))
        .and_then(crate::canvas::svg::view_box)
        .map(|view_box| (view_box.width() / view_box.height()) as f32);
    let ratio = view_box.or_else(|| {
        width
            .zip(height)
            .filter(|&(_, height)| height > 0.0)
            .map(|(width, height)| width / height)
    });
    NaturalSize {
        width,
        height,
        ratio,
    }
}

fn is_outer_svg(tree: &Tree, element: NodeId) -> bool {
    tree.element(element)
        .is_some_and(|record| record.name.ns == ns!(svg) && record.name.local == local_name!("svg"))
        && tree
            .parent(element)
            .and_then(|parent| tree.element(parent))
            .is_none_or(|parent| parent.name.ns != ns!(svg))
}

fn fills_width(tree: &Tree, element: NodeId) -> bool {
    let natural = if is_outer_svg(tree, element) {
        svg_natural_size(tree, element)
    } else if tree.is_html_element(element, &local_name!("img")) {
        natural_size(tree, element)
    } else {
        return false;
    };
    matches!(
        natural,
        NaturalSize {
            width: None,
            height: None,
            ratio: Some(_),
        }
    ) && number_attribute(tree, element, &local_name!("width")).is_none()
        && number_attribute(tree, element, &local_name!("height")).is_none()
}

fn display_size(tree: &Tree, element: NodeId) -> f32 {
    let multiple = tree
        .element(element)
        .is_some_and(|record| record.attribute(&ns!(), &local_name!("multiple")).is_some());
    let rows = unsigned_attribute(tree, element, &local_name!("size"))
        .filter(|&size| size > 0)
        .unwrap_or(if multiple { 4 } else { 1 });
    f32::from(u16::try_from(rows).unwrap_or(u16::MAX))
}

fn keeps_ratio(tree: &Tree, element: NodeId, intrinsic: Size<f32>) -> bool {
    intrinsic.width > 0.0
        && intrinsic.height > 0.0
        && if is_outer_svg(tree, element) {
            svg_natural_size(tree, element).ratio.is_some()
        } else {
            tree.is_html_element(element, &local_name!("img"))
                || tree.is_html_element(element, &local_name!("canvas"))
        }
}

fn input_size(
    tree: &Tree,
    element: NodeId,
    record: &ElementRecord,
    font_size: f32,
    line: f32,
) -> Size<f32> {
    let kind = record
        .attribute(&ns!(), &local_name!("type"))
        .map(str::to_ascii_lowercase);
    match kind.as_deref() {
        Some("checkbox" | "radio") => Size {
            width: 13.0,
            height: 13.0,
        },
        Some("range") => Size {
            width: 129.0,
            height: 16.0,
        },
        Some("color") => Size {
            width: 50.0,
            height: 27.0,
        },
        Some("image")
            if tree.image_sizes.contains_key(&element)
                || number_attribute(tree, element, &local_name!("width")).is_some()
                || number_attribute(tree, element, &local_name!("height")).is_some() =>
        {
            concrete_size(
                natural_size(tree, element),
                number_attribute(tree, element, &local_name!("width")),
                number_attribute(tree, element, &local_name!("height")),
            )
        }
        Some("image") => {
            let label = record.attribute(&ns!(), &local_name!("alt")).unwrap_or("");
            let length = u16::try_from(label.chars().count()).unwrap_or(u16::MAX);
            Size {
                width: f32::from(length) * font_size * 0.55,
                height: line,
            }
        }
        _ => Size {
            width: number_attribute(tree, element, &local_name!("size")).unwrap_or(20.0)
                * font_size
                * 0.55,
            height: line,
        },
    }
}

fn replaced_size(tree: &Tree, element: NodeId, style: &ComputedValues) -> Option<Size<f32>> {
    let record = tree.element(element)?;
    let font_size = style.get_font().font_size.used_size.0.px();
    let line = text_style::line_height(style);
    if record.name.ns == ns!(svg) {
        let parent_is_svg = tree
            .parent(element)
            .and_then(|parent| tree.element(parent))
            .is_some_and(|parent| parent.name.ns == ns!(svg));
        return (!parent_is_svg)
            .then(|| concrete_size(svg_natural_size(tree, element), None, None));
    }
    if record.name.ns != ns!(html)
        || (record.name.local == local_name!("select")
            && style.get_box().appearance == Appearance::BaseSelect)
    {
        return None;
    }
    Some(match record.name.local {
        local_name!("img") => concrete_size(natural_size(tree, element), None, None),
        local_name!("canvas") => Size {
            width: integer_attribute(tree, element, &local_name!("width")).unwrap_or(300.0),
            height: integer_attribute(tree, element, &local_name!("height")).unwrap_or(150.0),
        },
        local_name!("audio") => Size {
            width: 300.0,
            height: 54.0,
        },
        local_name!("video") if tree.image_sizes.contains_key(&element) => {
            concrete_size(natural_size(tree, element), None, None)
        }
        local_name!("video") | local_name!("iframe") => Size {
            width: 300.0,
            height: 150.0,
        },
        local_name!("embed") | local_name!("object") => match tree.image_sizes.get(&element) {
            Some(&natural) => concrete_size(natural, None, None),
            None if record.name.local == local_name!("embed") => Size::ZERO,
            None => return None,
        },
        local_name!("input") => input_size(tree, element, record, font_size, line),
        local_name!("textarea") => Size {
            width: number_attribute(tree, element, &local_name!("cols")).unwrap_or(20.0)
                * font_size
                * 0.55,
            height: number_attribute(tree, element, &local_name!("rows")).unwrap_or(2.0) * line,
        },
        local_name!("select") => Size {
            width: font_size * 4.0 + 20.0,
            height: line * display_size(tree, element),
        },
        local_name!("meter") => Size {
            width: 80.0,
            height: 16.0,
        },
        local_name!("progress") => Size {
            width: 160.0,
            height: 16.0,
        },
        _ => {
            let label = capability_label(record)?;
            let length = u16::try_from(label.chars().count()).unwrap_or(u16::MAX);
            Size {
                width: f32::from(length) * font_size * 0.55,
                height: line,
            }
        }
    })
}

impl Tree {
    fn has_interest_button(&self, node: NodeId) -> bool {
        self.element(node).is_some_and(|record| {
            record
                .attribute(&ns!(), &html5ever::LocalName::from("interestfor"))
                .is_some()
                && match record.name.ns {
                    ns!(html) => {
                        matches!(record.name.local, local_name!("a") | local_name!("button"))
                    }
                    ns!(svg) => record.name.local == local_name!("a"),
                    _ => false,
                }
        })
    }
}

fn capability_label(record: &ElementRecord) -> Option<&'static str> {
    Some(match &*record.name.local {
        "camera" => "Use camera",
        "geolocation" => "Use location",
        "install" => "Install",
        "microphone" => "Use microphone",
        "usermedia" => match record
            .attribute(&ns!(), &local_name!("type"))
            .map(str::trim)
        {
            Some("camera") => "Use camera",
            Some("microphone") => "Use microphone",
            _ => "Use camera and microphone",
        },
        _ => return None,
    })
}

impl Tree {
    pub(crate) fn layout_children(&self, node: NodeId) -> Vec<NodeId> {
        if let Some(element) = self.element(node) {
            if let Some(root) = element.shadow_root {
                return self.children(root).collect();
            }
            if element.name.ns == ns!(html) {
                if element.name.local == local_name!("template") {
                    return Vec::new();
                }
                if element.name.local == local_name!("slot") {
                    let assigned = self.store.assigned_nodes(node);
                    if !assigned.is_empty() {
                        return assigned;
                    }
                }
            }
        }
        self.children(node).collect()
    }

    pub fn in_flat_tree(&self, node: NodeId) -> bool {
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

    fn collect_styles(
        &mut self,
        root: NodeId,
    ) -> (HashMap<NodeId, Arc<ComputedValues>>, Generated) {
        let mut styles = HashMap::new();
        let mut generated = HashMap::new();
        for (node, style) in self.resolve_tree(root, Self::layout_children) {
            let [before, after] = self.generated_styles(node);
            let interest_button = self
                .has_interest_button(node)
                .then(|| self.computed_pseudo_style(node, &PseudoElement::InterestButton))
                .flatten();
            let content = [before, after, interest_button].map(|pseudo| {
                pseudo.and_then(|pseudo| generated_text(&pseudo).map(|text| (pseudo, text)))
            });
            if content.iter().any(Option::is_some) {
                generated.insert(node, content);
            }
            styles.insert(node, style);
        }
        (styles, generated)
    }

    fn layout_key(&self, document: NodeId) -> LayoutKey {
        LayoutKey {
            tree: self.store.header_value(Header::TreeVersion),
            attributes: self.store.header_value(Header::AttributeVersion),
            data: self.store.data_version,
            sheets: self.sheets_version,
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
                let (layout, sizes, scroll_states) = self.build_layout(document, root);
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
                    self.store.bump_attribute_version();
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

    #[allow(clippy::type_complexity, clippy::too_many_lines)]
    fn build_layout(
        &mut self,
        document: NodeId,
        root: NodeId,
    ) -> (
        DocumentLayout,
        HashMap<NodeId, [f32; 2]>,
        HashMap<NodeId, ContainerScrollState>,
    ) {
        let (mut styles, generated) = self.collect_styles(root);
        let wrappers = self.emulate_tables(document, &mut styles);
        let key = self.layout_key(document);
        let mut builder = Builder {
            tree: self,
            document,
            styles: &styles,
            wrappers: &wrappers,
            generated: &generated,
            boxes: Vec::new(),
            principal: HashMap::new(),
            inline_roots: HashMap::new(),
            text_offsets: HashMap::new(),
            generated_text: HashMap::new(),
            generated_boxes: HashMap::new(),
            blocks: HashMap::new(),
            queue: Vec::new(),
            texts: Vec::new(),
            glyphs: 0,
            after_space: false,
        };
        let root_box = builder.element_box(root);
        builder.drain();
        for parent in 0..builder.boxes.len() {
            let mode = builder.boxes[parent].style.writing_mode;
            for position in 0..builder.boxes[parent].children.len() {
                let child = builder.boxes[parent].children[position];
                builder.boxes[child].parent = Some(parent);
                builder.boxes[child].context = mode;
            }
        }
        let mut layout = DocumentLayout {
            boxes: builder.boxes,
            principal: builder.principal,
            inline_roots: builder.inline_roots,
            text_offsets: builder.text_offsets,
            generated_text: builder.generated_text,
            generated: builder.generated_boxes,
            containers: Vec::new(),
            key,
            extent: Size::ZERO,
            sticky: false,
            styles: HashMap::new(),
            generated_styles: HashMap::new(),
            anchored: HashMap::new(),
        };
        layout.sticky = layout
            .boxes
            .iter()
            .any(|item| item.style.get_box().position == Position::Sticky);
        self.mark_paint_roots(&mut layout);
        if let Some(root_box) = root_box {
            let (width, height) = key.viewport;
            let mode = layout.boxes[root_box].style.writing_mode;
            layout.boxes[root_box].context = mode;
            let mut pass = Pass {
                boxes: &mut layout.boxes,
            };
            compute_root_layout(
                &mut pass,
                taffy_id(root_box),
                mode.logical_size(Size {
                    width: AvailableSpace::Definite(width),
                    height: AvailableSpace::Definite(height),
                }),
            );
            to_physical(&mut layout.boxes[root_box], width);
            place(&mut layout.boxes, root_box, Point::ZERO);
            layout.containers = out_of_flow_containers(&layout.boxes);
            layout.styles = std::mem::take(&mut styles);
            let memory = std::mem::take(&mut self.anchor_memory);
            self.anchor_memory = self.position_anchored(&mut layout, document, root_box, memory);
            styles = std::mem::take(&mut layout.styles);
            for item in &layout.boxes {
                layout.extent.width = layout
                    .extent
                    .width
                    .max(item.origin.x + item.layout.size.width);
                layout.extent.height = layout
                    .extent
                    .height
                    .max(item.origin.y + item.layout.size.height);
            }
        }
        let sizes = styles
            .iter()
            .filter(|(_, style)| {
                style
                    .get_box()
                    .container_type
                    .intersects(ContainerType::SIZE | ContainerType::INLINE_SIZE)
            })
            .filter_map(|(node, _)| {
                let content = content_size(&layout.boxes[*layout.principal.get(node)?]);
                Some((*node, [content.width, content.height]))
            })
            .collect();
        let scroll_states = styles
            .iter()
            .filter(|(_, style)| {
                style
                    .get_box()
                    .container_type
                    .intersects(ContainerType::SCROLL_STATE)
            })
            .filter_map(|(node, _)| {
                let index = *layout.principal.get(node)?;
                Some((*node, self.scroll_state(&layout, document, *node, index)))
            })
            .collect();
        layout.styles = styles;
        layout.generated_styles = generated;
        layout.containers = out_of_flow_containers(&layout.boxes);
        (layout, sizes, scroll_states)
    }

    fn is_element_scroller(&self, layout: &DocumentLayout, document: NodeId, index: usize) -> bool {
        let item = &layout.boxes[index];
        item.parent.is_some()
            && is_scroll_container(item)
            && (Some(item.element) != self.body(document)
                || self
                    .document_element(document)
                    .and_then(|html| layout.principal.get(&html))
                    .is_some_and(|&root| {
                        let root = &layout.boxes[root];
                        let overflow = TaffyStyloStyle::new(&*root.style, root.flags).overflow();
                        overflow.x != Overflow::Visible || overflow.y != Overflow::Visible
                    }))
    }

    fn scrollport(
        &self,
        layout: &DocumentLayout,
        document: NodeId,
        index: usize,
    ) -> (usize, Rect<f32>) {
        let scroller = std::iter::successors(layout.boxes[index].parent, |&parent| {
            layout.boxes[parent].parent
        })
        .find(|&ancestor| self.is_element_scroller(layout, document, ancestor));
        let offset = |element: Option<NodeId>| {
            element
                .and_then(|element| self.store.scroll_positions.get(&element))
                .map_or([0.0; 2], |&(offset, _)| offset)
        };
        if let Some(scroller) = scroller {
            let port = padding_box(&layout.boxes[scroller]);
            let [x, y] = offset(Some(layout.boxes[scroller].element));
            return (
                scroller,
                Rect {
                    left: port.left + x,
                    right: port.right + x,
                    top: port.top + y,
                    bottom: port.bottom + y,
                },
            );
        }
        let (width, height) = layout.key.viewport;
        let [x, y] = offset(self.document_element(document));
        (
            usize::MAX,
            Rect {
                left: x,
                right: x + width,
                top: y,
                bottom: y + height,
            },
        )
    }

    fn sticky_offset(&self, layout: &DocumentLayout, document: NodeId, index: usize) -> Point<f32> {
        let item = &layout.boxes[index];
        if item.style.get_box().position != Position::Sticky {
            return Point::ZERO;
        }
        let (_, port) = self.scrollport(layout, document, index);
        let Some(container) =
            std::iter::successors(item.parent, |&parent| layout.boxes[parent].parent)
                .find(|&ancestor| layout.boxes[ancestor].kind != Kind::Inline)
        else {
            return Point::ZERO;
        };
        let area = content_box(&layout.boxes[container]);
        let area = if is_scroll_container(&layout.boxes[container]) {
            scrollable_overflow(layout, container).map_or(area, |overflow| overflow.union(area))
        } else {
            area
        };
        let outer = border_box(item);
        let margin = item.layout.margin;
        let insets = item.style.get_position();
        let inset = |value: &Inset, basis: f32| match value {
            Inset::LengthPercentage(value) => Some(value.resolve(CSSPixelLength::new(basis)).px()),
            _ => None,
        };
        let axis = |start: Option<f32>,
                    end: Option<f32>,
                    port: (f32, f32),
                    outer: (f32, f32),
                    area: (f32, f32),
                    margin: (f32, f32)| {
            let mut shift = 0.0_f32;
            if let Some(start) = start
                && outer.0 < port.0 + start
            {
                shift = (port.0 + start - outer.0)
                    .min(area.1 - margin.1 - outer.1)
                    .max(0.0);
            }
            if let Some(end) = end
                && outer.1 + shift > port.1 - end
            {
                shift = (port.1 - end - outer.1)
                    .max(area.0 + margin.0 - outer.0)
                    .min(shift);
            }
            shift
        };
        let width = port.right - port.left;
        let height = port.bottom - port.top;
        Point {
            x: axis(
                inset(&insets.left, width),
                inset(&insets.right, width),
                (port.left, port.right),
                (outer.left, outer.right),
                (area.left, area.right),
                (margin.left, margin.right),
            ),
            y: axis(
                inset(&insets.top, height),
                inset(&insets.bottom, height),
                (port.top, port.bottom),
                (outer.top, outer.bottom),
                (area.top, area.bottom),
                (margin.top, margin.bottom),
            ),
        }
    }

    fn sticky_shift(&self, layout: &DocumentLayout, document: NodeId, index: usize) -> Point<f32> {
        if !layout.sticky && layout.anchored.is_empty() {
            return Point::ZERO;
        }
        std::iter::successors(Some(index), |&parent| layout.boxes[parent].parent).fold(
            Point::ZERO,
            |shift, box_index| {
                let sticky = if layout.sticky {
                    self.sticky_offset(layout, document, box_index)
                } else {
                    Point::ZERO
                };
                let anchored = layout
                    .anchored
                    .get(&box_index)
                    .map_or(Point::ZERO, |anchored| self.anchor_shift(anchored));
                Point {
                    x: shift.x + sticky.x + anchored.x,
                    y: shift.y + sticky.y + anchored.y,
                }
            },
        )
    }

    fn snap_container<'a>(
        &self,
        layout: &'a DocumentLayout,
        document: NodeId,
        scroller: usize,
    ) -> Option<&'a LayoutBox> {
        if scroller == usize::MAX {
            let html = self.document_element(document)?;
            return layout
                .principal
                .get(&html)
                .map(|&index| &layout.boxes[index]);
        }
        layout.boxes.get(scroller)
    }

    fn snapport(&self, layout: &DocumentLayout, document: NodeId, scroller: usize) -> Rect<f32> {
        let port = if scroller == usize::MAX {
            let (width, height) = layout.key.viewport;
            Rect {
                left: 0.0,
                right: width,
                top: 0.0,
                bottom: height,
            }
        } else {
            padding_box(&layout.boxes[scroller])
        };
        let Some(item) = self.snap_container(layout, document, scroller) else {
            return port;
        };
        let width = port.right - port.left;
        let height = port.bottom - port.top;
        Rect {
            left: port.left + scroll_padding(&item.style, PhysicalSide::Left, width),
            right: port.right - scroll_padding(&item.style, PhysicalSide::Right, width),
            top: port.top + scroll_padding(&item.style, PhysicalSide::Top, height),
            bottom: port.bottom - scroll_padding(&item.style, PhysicalSide::Bottom, height),
        }
    }

    fn snap_positions(
        &self,
        layout: &DocumentLayout,
        document: NodeId,
        scroller: usize,
        target: usize,
    ) -> Point<Option<f32>> {
        let Some(container) = self.snap_container(layout, document, scroller) else {
            return Point { x: None, y: None };
        };
        let item = &layout.boxes[target];
        let align = item.style.get_box().scroll_snap_align.to_css_string();
        let mut words = align.split_whitespace();
        let block = words.next().unwrap_or("none").to_owned();
        let inline = words.next().map_or_else(|| block.clone(), str::to_owned);
        let (x, y) = if container.style.writing_mode.is_vertical() {
            (block, inline)
        } else {
            (inline, block)
        };
        let port = self.snapport(layout, document, scroller);
        let outer = border_box(item);
        let area = Rect {
            left: outer.left - scroll_margin(&item.style, PhysicalSide::Left),
            right: outer.right + scroll_margin(&item.style, PhysicalSide::Right),
            top: outer.top - scroll_margin(&item.style, PhysicalSide::Top),
            bottom: outer.bottom + scroll_margin(&item.style, PhysicalSide::Bottom),
        };
        let position = |keyword: &str, start: f32, end: f32, from: f32, to: f32| match keyword {
            "start" => Some(start - from),
            "end" => Some(end - to),
            "center" => Some((start + end - from - to) / 2.0),
            _ => None,
        };
        Point {
            x: position(&x, area.left, area.right, port.left, port.right),
            y: position(&y, area.top, area.bottom, port.top, port.bottom),
        }
    }

    fn snap_axes(
        &self,
        layout: &DocumentLayout,
        document: NodeId,
        scroller: usize,
    ) -> (Point<bool>, bool) {
        let Some(item) = self.snap_container(layout, document, scroller) else {
            return (Point { x: false, y: false }, false);
        };
        let value = item.style.get_box().scroll_snap_type.to_css_string();
        let vertical = item.style.writing_mode.is_vertical();
        let axes = match value.split_whitespace().next().unwrap_or("none") {
            "x" => Point { x: true, y: false },
            "y" => Point { x: false, y: true },
            "block" => Point {
                x: vertical,
                y: !vertical,
            },
            "inline" => Point {
                x: !vertical,
                y: vertical,
            },
            "both" => Point { x: true, y: true },
            _ => Point { x: false, y: false },
        };
        (axes, value.contains("mandatory"))
    }

    fn scroll_limits(
        &self,
        layout: &DocumentLayout,
        document: NodeId,
        scroller: usize,
    ) -> [f32; 2] {
        if scroller == usize::MAX {
            let Some(&index) = self
                .document_element(document)
                .and_then(|html| layout.principal.get(&html))
            else {
                return [0.0; 2];
            };
            let scroll = scroll_size(layout, index, layout.extent);
            let (width, height) = layout.key.viewport;
            return [(scroll[0] - width).max(0.0), (scroll[1] - height).max(0.0)];
        }
        let own = padding_box(&layout.boxes[scroller]);
        let scroll = scroll_size(layout, scroller, Size::ZERO);
        [
            (scroll[0] - (own.right - own.left)).max(0.0),
            (scroll[1] - (own.bottom - own.top)).max(0.0),
        ]
    }

    pub fn snap_destination(&mut self, element: NodeId, offset: [f32; 2]) -> [f32; 2] {
        let document = self.owner_document(element);
        if self.document_layout(document).is_none() {
            return offset;
        }
        let Some(layout) = self.layouts.get(&document) else {
            return offset;
        };
        let scroller = if self.document_element(document) == Some(element) {
            usize::MAX
        } else if let Some(&index) = layout.principal.get(&element) {
            index
        } else {
            return offset;
        };
        let (axes, mandatory) = self.snap_axes(layout, document, scroller);
        if !axes.x && !axes.y {
            return offset;
        }
        let port = self.snapport(layout, document, scroller);
        let limits = self.scroll_limits(layout, document, scroller);
        let enabled = [axes.x, axes.y];
        let mut best: [Option<f32>; 2] = [None, None];
        for target in 0..layout.boxes.len() {
            if layout.boxes[target]
                .style
                .get_box()
                .scroll_snap_align
                .to_css_string()
                == "none"
                || self.scrollport(layout, document, target).0 != scroller
            {
                continue;
            }
            let positions = self.snap_positions(layout, document, scroller, target);
            for (axis, position) in [positions.x, positions.y].into_iter().enumerate() {
                let Some(position) = position.filter(|_| enabled[axis]) else {
                    continue;
                };
                let position = position.clamp(0.0, limits[axis]);
                if best[axis].is_none_or(|current| {
                    (position - offset[axis]).abs() < (current - offset[axis]).abs()
                }) {
                    best[axis] = Some(position);
                }
            }
        }
        let size = [port.right - port.left, port.bottom - port.top];
        let mut result = offset;
        for axis in 0..2 {
            if let Some(position) = best[axis]
                && (mandatory || (position - offset[axis]).abs() <= size[axis] / 2.0)
            {
                result[axis] = position;
            }
        }
        result
    }

    fn snapped(&self, layout: &DocumentLayout, document: NodeId, index: usize) -> Point<bool> {
        if layout.boxes[index]
            .style
            .get_box()
            .scroll_snap_align
            .to_css_string()
            == "none"
        {
            return Point { x: false, y: false };
        }
        let (scroller, _) = self.scrollport(layout, document, index);
        let (axes, _) = self.snap_axes(layout, document, scroller);
        let element = if scroller == usize::MAX {
            self.document_element(document)
        } else {
            Some(layout.boxes[scroller].element)
        };
        let offset = element
            .and_then(|element| self.store.scroll_positions.get(&element))
            .map_or([0.0; 2], |&(offset, _)| offset);
        let limits = self.scroll_limits(layout, document, scroller);
        let positions = self.snap_positions(layout, document, scroller, index);
        let matches = |position: Option<f32>, axis: usize| {
            position.is_some_and(|position| {
                (position.clamp(0.0, limits[axis]) - offset[axis]).abs() < 0.5
            })
        };
        Point {
            x: axes.x && matches(positions.x, 0),
            y: axes.y && matches(positions.y, 1),
        }
    }

    fn scroll_state(
        &self,
        layout: &DocumentLayout,
        document: NodeId,
        element: NodeId,
        index: usize,
    ) -> ContainerScrollState {
        let item = &layout.boxes[index];
        let stuck = self.sticky_offset(layout, document, index);
        let mut state = ContainerScrollState::empty();
        state.set(ContainerScrollState::STUCK_TOP, stuck.y > 0.0);
        state.set(ContainerScrollState::STUCK_BOTTOM, stuck.y < 0.0);
        state.set(ContainerScrollState::STUCK_LEFT, stuck.x > 0.0);
        state.set(ContainerScrollState::STUCK_RIGHT, stuck.x < 0.0);
        let snapped = self.snapped(layout, document, index);
        state.set(ContainerScrollState::SNAPPED_X, snapped.x);
        state.set(ContainerScrollState::SNAPPED_Y, snapped.y);
        let html = self.document_element(document);
        let propagated = self.body(document) == Some(element)
            && html
                .and_then(|html| layout.principal.get(&html))
                .is_some_and(|&root| {
                    let root = &layout.boxes[root];
                    let overflow = TaffyStyloStyle::new(&*root.style, root.flags).overflow();
                    overflow.x == Overflow::Visible && overflow.y == Overflow::Visible
                });
        let (client, scroll, end) = if html == Some(element) {
            let (width, height) = layout.key.viewport;
            (
                [width, height],
                scroll_size(layout, index, layout.extent),
                Point { x: false, y: false },
            )
        } else if is_scroll_container(item) && !propagated {
            let own = padding_box(item);
            let scroll = scroll_size(layout, index, Size::ZERO);
            (
                [
                    (own.right - own.left).round(),
                    (own.bottom - own.top).round(),
                ],
                [scroll[0].round(), scroll[1].round()],
                scroll_origin_is_end(item),
            )
        } else {
            return state;
        };
        let (offset, scrolled) = self
            .store
            .scroll_positions
            .get(&element)
            .copied()
            .unwrap_or_default();
        let range = |axis: usize, from_end: bool| {
            let limit = (scroll[axis] - client[axis]).max(0.0);
            if from_end {
                [-limit, 0.0]
            } else {
                [0.0, limit]
            }
        };
        let [left, right] = range(0, end.x);
        let [top, bottom] = range(1, end.y);
        state |= ContainerScrollState::from_bits_truncate(u16::from(scrolled) << 4);
        state.set(ContainerScrollState::SCROLLABLE_TOP, offset[1] > top);
        state.set(ContainerScrollState::SCROLLABLE_BOTTOM, offset[1] < bottom);
        state.set(ContainerScrollState::SCROLLABLE_LEFT, offset[0] > left);
        state.set(ContainerScrollState::SCROLLABLE_RIGHT, offset[0] < right);
        state
    }

    pub fn set_scroll_position(&mut self, element: NodeId, offset: [f32; 2], scrolled: u8) {
        if self
            .store
            .scroll_positions
            .insert(element, (offset, scrolled))
            == Some((offset, scrolled))
        {
            return;
        }
        let document = self.owner_document(element);
        if self.layouts.get(&document).is_some_and(|layout| {
            layout
                .anchored
                .values()
                .any(|anchored| anchored.options > 1)
        }) {
            self.store.data_version = self.store.data_version.wrapping_add(1);
        }
        if !self.layout_fresh(document) {
            return;
        }
        let (Some(layout), Some(states)) = (
            self.layouts.get(&document),
            self.store.container_scroll_states.get(&document),
        ) else {
            return;
        };
        let changed: Vec<(NodeId, ContainerScrollState)> = states
            .iter()
            .filter_map(|(&container, &old)| {
                let &index = layout.principal.get(&container)?;
                let state = self.scroll_state(layout, document, container, index);
                (state != old).then_some((container, state))
            })
            .collect();
        if changed.is_empty() {
            return;
        }
        if let Some(states) = self.store.container_scroll_states.get_mut(&document) {
            states.extend(changed);
        }
        self.store.bump_attribute_version();
    }

    pub fn layout_metrics(&mut self, element: NodeId, pseudo: Option<&str>) -> Option<Metrics> {
        if !self.is_connected(element) || self.node_type(element) != NodeType::Element {
            return None;
        }
        let document = self.owner_document(element);
        self.document_layout(document)?;
        let layout = self.layouts.get(&document)?;
        let principal = match pseudo {
            Some(_) => Some(layout.box_of(element, pseudo)?),
            None => layout.principal.get(&element).copied(),
        };
        if pseudo.is_some()
            && principal
                .is_some_and(|index| layout.boxes[index].style.get_box().display.is_contents())
        {
            return None;
        }
        if let Some(index) = principal {
            let item = &layout.boxes[index];
            let size = item.layout.size;
            let border = item.layout.border;
            let padding = item.layout.padding;
            let margin = item.layout.margin;
            let end = scroll_origin_is_end(item);
            let extent = if pseudo.is_none() && self.document_element(document) == Some(element) {
                layout.extent
            } else {
                Size::ZERO
            };
            let shift = self.sticky_shift(layout, document, index);
            return Some(Metrics {
                rect: [
                    item.origin.x + shift.x,
                    item.origin.y + shift.y,
                    size.width,
                    size.height,
                ],
                border: [border.top, border.right, border.bottom, border.left],
                padding: [padding.top, padding.right, padding.bottom, padding.left],
                margin: [margin.top, margin.right, margin.bottom, margin.left],
                scroll: scroll_size(layout, index, extent),
                scroll_from_end: [end.x, end.y],
                inline: item.kind != Kind::Replaced && inline_flow(item.style.get_box().display),
            });
        }
        let rects = self.fragments(layout, element);
        let union = rects.into_iter().reduce(|a, b| {
            let left = a[0].min(b[0]);
            let top = a[1].min(b[1]);
            let right = (a[0] + a[2]).max(b[0] + b[2]);
            let bottom = (a[1] + a[3]).max(b[1] + b[3]);
            [left, top, right - left, bottom - top]
        })?;
        Some(Metrics {
            rect: union,
            border: [0.0; 4],
            padding: [0.0; 4],
            margin: [0.0; 4],
            scroll: [0.0; 2],
            scroll_from_end: [false; 2],
            inline: true,
        })
    }

    pub fn resolved_value(
        &mut self,
        element: NodeId,
        property: &str,
        pseudo: Option<&str>,
    ) -> Option<String> {
        if !self.is_connected(element) || self.node_type(element) != NodeType::Element {
            return None;
        }
        let document = self.owner_document(element);
        self.document_layout(document)?;
        let layout = self.layouts.get(&document)?;
        let index = layout.box_of(element, pseudo)?;
        let item = &layout.boxes[index];
        let pixels = |value: f32| CSSPixelLength::new(value).to_css_string();
        let size = item.layout.size;
        let style = item.style.get_box();
        let reference = if matches!(
            style.transform_box,
            TransformBox::ContentBox | TransformBox::FillBox
        ) {
            content_size(item)
        } else {
            size
        };
        let PropertyId::NonCustom(id) = PropertyId::parse_enabled_for_all_content(property).ok()?
        else {
            return None;
        };
        match id.longhand_or_shorthand().ok()? {
            LonghandId::GridTemplateColumns => Some(track_list(&item.grid.as_deref()?.columns)),
            LonghandId::GridTemplateRows => Some(track_list(&item.grid.as_deref()?.rows)),
            LonghandId::Transform => {
                if style.transform.0.is_empty() {
                    return None;
                }
                let reference = euclid::default::Rect::new(
                    euclid::default::Point2D::origin(),
                    euclid::default::Size2D::new(
                        CSSPixelLength::new(reference.width),
                        CSSPixelLength::new(reference.height),
                    ),
                );
                let (matrix, _) = style
                    .transform
                    .to_transform_3d_matrix(Some(&reference))
                    .ok()?;
                let matrix = Matrix3D::from(matrix);
                Some(match matrix.into_2d() {
                    Ok(flat) => TransformOperation::Matrix(flat).to_css_string(),
                    Err(()) => TransformOperation::Matrix3D(matrix).to_css_string(),
                })
            }
            LonghandId::TransformOrigin => {
                let origin = &style.transform_origin;
                let mut value = format!(
                    "{} {}",
                    pixels(
                        origin
                            .horizontal
                            .resolve(CSSPixelLength::new(reference.width))
                            .px()
                    ),
                    pixels(
                        origin
                            .vertical
                            .resolve(CSSPixelLength::new(reference.height))
                            .px()
                    ),
                );
                if origin.depth.px() != 0.0 {
                    value.push(' ');
                    value.push_str(&pixels(origin.depth.px()));
                }
                Some(value)
            }
            LonghandId::PerspectiveOrigin => {
                let origin = &style.perspective_origin;
                Some(format!(
                    "{} {}",
                    pixels(
                        origin
                            .horizontal
                            .resolve(CSSPixelLength::new(size.width))
                            .px()
                    ),
                    pixels(
                        origin
                            .vertical
                            .resolve(CSSPixelLength::new(size.height))
                            .px()
                    ),
                ))
            }
            LonghandId::Top => resolved_inset(layout, index, PhysicalSide::Top).map(pixels),
            LonghandId::Right => resolved_inset(layout, index, PhysicalSide::Right).map(pixels),
            LonghandId::Bottom => resolved_inset(layout, index, PhysicalSide::Bottom).map(pixels),
            LonghandId::Left => resolved_inset(layout, index, PhysicalSide::Left).map(pixels),
            _ => None,
        }
    }

    pub fn containing_block(&mut self, element: NodeId) -> Option<NodeId> {
        if !self.is_connected(element) || self.node_type(element) != NodeType::Element {
            return None;
        }
        let document = self.owner_document(element);
        self.document_layout(document)?;
        let layout = self.layouts.get(&document)?;
        let Some(&index) = layout.principal.get(&element) else {
            return std::iter::successors(self.layout_parent(element), |&node| {
                self.layout_parent(node)
            })
            .find(|node| layout.principal.contains_key(node));
        };
        if layout.boxes[index].out_of_flow {
            return layout.containers[index].map(|container| layout.boxes[container].element);
        }
        std::iter::successors(layout.boxes[index].parent, |&parent| {
            layout.boxes[parent].parent
        })
        .map(|parent| layout.boxes[parent].element)
        .find(|&ancestor| ancestor != element)
    }

    pub fn layout_transform(&mut self, element: NodeId) -> Option<[f64; 16]> {
        if !self.is_connected(element) {
            return None;
        }
        let document = self.owner_document(element);
        self.document_layout(document)?;
        let layout = self.layouts.get(&document)?;
        let mut matrix: Option<Transform3D<f64>> = None;
        let mut node = Some(element);
        while let Some(current) = node {
            if let Some((mapping, canvas)) = self.inline_drawable_mapping(layout, current) {
                matrix = Some(matrix.map_or(mapping, |inner| inner.then(&mapping)));
                node = Some(canvas);
                continue;
            }
            if let Some(&index) = layout.principal.get(&current) {
                if let Some(own) = box_transform(&layout.boxes[index]) {
                    matrix = Some(matrix.map_or(own, |inner| inner.then(&own)));
                }
                if layout.boxes[index].drawable.is_root()
                    && let Some((mapping, canvas)) = self.drawable_mapping(layout, index)
                {
                    matrix = Some(matrix.map_or(mapping, |inner| inner.then(&mapping)));
                    node = Some(canvas);
                    continue;
                }
            }
            node = self.layout_parent(current);
        }
        matrix.map(|matrix| matrix.to_array())
    }

    pub fn layout_client_rects(&mut self, element: NodeId) -> Vec<[f32; 4]> {
        if !self.is_connected(element)
            || !matches!(
                self.node_type(element),
                NodeType::Element | NodeType::Text | NodeType::CDataSection
            )
        {
            return Vec::new();
        }
        let document = self.owner_document(element);
        if self.document_layout(document).is_none() {
            return Vec::new();
        }
        let Some(layout) = self.layouts.get(&document) else {
            return Vec::new();
        };
        if let Some(&index) = layout.principal.get(&element) {
            let item = &layout.boxes[index];
            let shift = self.sticky_shift(layout, document, index);
            return vec![[
                item.origin.x + shift.x,
                item.origin.y + shift.y,
                item.layout.size.width,
                item.layout.size.height,
            ]];
        }
        self.fragments(layout, element)
    }

    fn fragments(&self, layout: &DocumentLayout, element: NodeId) -> Vec<[f32; 4]> {
        let Some(&root) = layout.inline_roots.get(&element) else {
            return Vec::new();
        };
        let item = &layout.boxes[root];
        let mut shift = self.sticky_shift(layout, self.owner_document(element), root);
        let basis = content_size(item);
        for ancestor in std::iter::successors(Some(element), |&node| self.layout_parent(node))
            .take_while(|&ancestor| ancestor != item.element)
        {
            if let Some(style) = layout.styles.get(&ancestor) {
                let offset = relative_offset(style, basis);
                shift.x += offset.x;
                shift.y += offset.y;
            }
        }
        let shifted = |[x, y, width, height]: [f32; 4]| [x + shift.x, y + shift.y, width, height];
        let Some(text) = item.text.as_deref() else {
            if self.node_type(element) == NodeType::Element {
                return vec![shifted(text_rect(item, 0.0, 0.0, 0.0, 0.0))];
            }
            return Vec::new();
        };
        let inside = |node: u32| {
            NodeId::new(node).is_some_and(|node| {
                std::iter::successors(Some(node), |&node| self.layout_parent(node))
                    .take_while(|&ancestor| ancestor != item.element)
                    .any(|ancestor| ancestor == element)
            })
        };
        let mut rects = Vec::new();
        for line in text.lines() {
            let mut runs: Option<Rect<f32>> = None;
            let mut boxes: Option<Rect<f32>> = None;
            for entry in line.items() {
                match entry {
                    PositionedLayoutItem::GlyphRun(run) => {
                        if !inside(run.style().brush) {
                            continue;
                        }
                        let (ascent, descent) = caret::content_area(run.run().font_metrics());
                        let rect = text_rect(
                            item,
                            run.offset(),
                            run.baseline() - ascent,
                            run.advance(),
                            ascent + descent,
                        );
                        runs = Some(unite(runs, physical_rect(rect)));
                    }
                    PositionedLayoutItem::InlineBox(inline_box) => {
                        let Ok(child) = usize::try_from(inline_box.id) else {
                            continue;
                        };
                        let owner = layout.boxes[child].element;
                        if inline_box.kind != InlineBoxKind::InFlow
                            || !inside(owner.get())
                            || (owner == element
                                && layout.generated.get(&(owner, 2)) == Some(&child))
                        {
                            continue;
                        }
                        let rect = text_rect(
                            item,
                            inline_box.x,
                            inline_box.y,
                            inline_box.width,
                            inline_box.height,
                        );
                        boxes = Some(unite(boxes, physical_rect(rect)));
                    }
                }
            }
            let line_rect = match (runs, boxes) {
                (Some(runs), Some(boxes)) if item.style.writing_mode.is_vertical() => Rect {
                    top: runs.top.min(boxes.top),
                    bottom: runs.bottom.max(boxes.bottom),
                    ..runs
                },
                (Some(runs), Some(boxes)) => Rect {
                    left: runs.left.min(boxes.left),
                    right: runs.right.max(boxes.right),
                    ..runs
                },
                (runs, boxes) => match runs.or(boxes) {
                    Some(rect) => rect,
                    None => continue,
                },
            };
            rects.push(shifted([
                line_rect.left,
                line_rect.top,
                line_rect.right - line_rect.left,
                line_rect.bottom - line_rect.top,
            ]));
        }
        rects
    }

    pub fn elements_from_point(&mut self, document: NodeId, x: f32, y: f32) -> Vec<NodeId> {
        let mut hits = Vec::new();
        let Some(root) = self.document_element(document) else {
            return hits;
        };
        if self.document_layout(document).is_some()
            && let Some(layout) = self.layouts.get(&document)
            && let Some(&start) = layout.principal.get(&root)
        {
            self.hit_context(layout, start, x, y, &mut hits);
        }
        if hits.last() != Some(&root) {
            hits.push(root);
        }
        hits
    }

    fn hit_context(
        &self,
        layout: &DocumentLayout,
        context: usize,
        x: f32,
        y: f32,
        hits: &mut Vec<NodeId>,
    ) {
        let (x, y) = match box_transform(&layout.boxes[context]) {
            Some(matrix) => match untransform(&matrix, x, y) {
                Some(point) => point,
                None => return,
            },
            None => (x, y),
        };
        let document = self.owner_document(layout.boxes[context].element);
        let order = stacking_order(
            layout,
            self.hit_children(layout, document, context, (x, y)),
            |index, &point| self.hit_children(layout, document, index, point),
        );
        for &(index, (x, y)) in order.positive.iter().rev() {
            ensure_sufficient_stack(|| self.hit_context(layout, index, x, y, hits));
        }
        for &(index, (x, y), flow) in order.positioned.iter().rev() {
            match flow {
                Some(flow) => {
                    for &(index, (x, y)) in order.flows[flow].iter().rev() {
                        self.hit_box(layout, index, x, y, hits);
                    }
                    self.hit_box(layout, index, x, y, hits);
                }
                None => ensure_sufficient_stack(|| self.hit_context(layout, index, x, y, hits)),
            }
        }
        for &(index, (x, y)) in order.flows[0].iter().rev() {
            self.hit_box(layout, index, x, y, hits);
        }
        for &(index, (x, y)) in order.negative.iter().rev() {
            ensure_sufficient_stack(|| self.hit_context(layout, index, x, y, hits));
        }
        self.hit_box(layout, context, x, y, hits);
    }

    fn hit_children(
        &self,
        layout: &DocumentLayout,
        document: NodeId,
        index: usize,
        (x, y): (f32, f32),
    ) -> Vec<(usize, (f32, f32))> {
        let item = &layout.boxes[index];
        let clips = overflow_clips(self, layout, document, index);
        let port = padding_box(item);
        if (clips.x && !(x >= port.left && x < port.right))
            || (clips.y && !(y >= port.top && y < port.bottom))
        {
            return Vec::new();
        }
        let scroller = self.is_element_scroller(layout, document, index);
        let scroll = |element: Option<NodeId>| {
            element
                .and_then(|element| self.store.scroll_positions.get(&element))
                .map_or([0.0; 2], |&(offset, _)| offset)
        };
        let [left, top] = if scroller {
            scroll(Some(item.element))
        } else {
            [0.0; 2]
        };
        let fixed_root = item.parent.is_none()
            && !TaffyStyloStyle::new(&*item.style, item.flags)
                .is_containing_block()
                .fixed;
        let viewport = scroll(self.document_element(document));
        paint_children(layout, index)
            .map(|child| {
                let stuck = self.sticky_offset(layout, document, child);
                let [left, top] = if fixed_root
                    && layout.boxes[child].style.get_box().position == Position::Fixed
                {
                    [-viewport[0], -viewport[1]]
                } else {
                    [left, top]
                };
                (child, (x + left - stuck.x, y + top - stuck.y))
            })
            .collect()
    }

    fn hit_box(
        &self,
        layout: &DocumentLayout,
        index: usize,
        x: f32,
        y: f32,
        hits: &mut Vec<NodeId>,
    ) {
        let item = &layout.boxes[index];
        let size = item.layout.size;
        let inside = x >= item.origin.x
            && y >= item.origin.y
            && x < item.origin.x + size.width
            && y < item.origin.y + size.height;
        if !inside
            || paint::outside_border_radius(item, x, y)
            || item.style.get_inherited_box().visibility != Visibility::Visible
            || item.style.get_inherited_ui().pointer_events
                == style::computed_values::pointer_events::T::None
        {
            return;
        }
        if item.drawable.is_canvas() {
            self.hit_drawables(layout, index, x, y, hits);
        }
        if let Some(hit) = self.hit_text(layout, index, x, y) {
            hits.push(hit);
            let mut ancestor = self.layout_parent(hit);
            while let Some(current) = ancestor
                && current != item.element
            {
                if layout.inline_roots.get(&current) == Some(&index) {
                    hits.push(current);
                }
                ancestor = self.layout_parent(current);
            }
        }
        hits.push(item.element);
    }

    fn hit_text(&self, layout: &DocumentLayout, index: usize, x: f32, y: f32) -> Option<NodeId> {
        let item = &layout.boxes[index];
        let text = item.text.as_deref()?;
        let brush = text.lines().find_map(|line| {
            line.items().find_map(|entry| match entry {
                PositionedLayoutItem::GlyphRun(run) => {
                    let (ascent, descent) = caret::content_area(run.run().font_metrics());
                    let [left, top, width, height] = text_rect(
                        item,
                        run.offset(),
                        run.baseline() - ascent,
                        run.advance(),
                        ascent + descent,
                    );
                    (x >= left && y >= top && x < left + width && y < top + height)
                        .then(|| run.style().brush)
                }
                PositionedLayoutItem::InlineBox(_) => None,
            })
        });
        let Some(node) = brush.and_then(NodeId::new) else {
            let mut hit = item.element;
            for (&element, &owner) in &layout.inline_roots {
                if owner == index
                    && self.node_type(element) == NodeType::Element
                    && self.fragments(layout, element).iter().any(|rect| {
                        x >= rect[0]
                            && y >= rect[1]
                            && x < rect[0] + rect[2]
                            && y < rect[1] + rect[3]
                    })
                    && self
                        .inclusive_ancestors(element)
                        .any(|ancestor| ancestor == hit)
                {
                    hit = element;
                }
            }
            return (hit != item.element).then_some(hit);
        };
        if self.node_type(node) != NodeType::Text {
            return (node != item.element).then_some(node);
        }
        let parent = self.parent(node)?;
        let hit = if self.node_type(parent) == NodeType::Element {
            parent
        } else {
            self.shadow_host(parent)?
        };
        (hit != item.element).then_some(hit)
    }

    pub(crate) fn release_layouts(&mut self, document: NodeId) {
        self.layouts.remove(&document);
    }
}

impl DocumentLayout {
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

fn out_of_flow_containers(boxes: &[LayoutBox]) -> Vec<Option<usize>> {
    let mut containers = vec![None; boxes.len()];
    for (container, item) in boxes.iter().enumerate().rev() {
        let claims = TaffyStyloStyle::new(&*item.style, item.flags).is_containing_block();
        for &child in &item.hoisted {
            let claimed = if boxes[child].style.get_box().position == Position::Fixed {
                claims.fixed
            } else {
                claims.absolute
            };
            containers[child] = (item.parent.is_some() || claimed).then_some(container);
        }
    }
    containers
}

fn grid_area(container: &LayoutBox, item: &LayoutBox, area: Rect<f32>) -> Option<Rect<f32>> {
    let grid = container.grid.as_deref()?;
    let mode = container.style.writing_mode;
    let origin = container.origin;
    let size = container.layout.size;
    let local = Rect {
        left: area.left - origin.x,
        right: area.right - origin.x,
        top: area.top - origin.y,
        bottom: area.bottom - origin.y,
    };
    let block = if mode.is_vertical_lr() {
        (local.left, local.right)
    } else {
        (size.width - local.right, size.width - local.left)
    };
    let logical = if mode.is_vertical() {
        Rect {
            left: local.top,
            right: local.bottom,
            top: block.0,
            bottom: block.1,
        }
    } else {
        local
    };
    let style = TaffyStyloStyle::new_in(&*item.style, item.flags, item.context);
    let resolved = grid.resolve_absolute_grid_area(
        style.grid_row(),
        style.grid_column(),
        TaffyStyloStyle::new(&*container.style, container.flags).direction(),
        logical,
    );
    let physical = if !mode.is_vertical() {
        resolved
    } else if mode.is_vertical_lr() {
        Rect {
            left: resolved.top,
            right: resolved.bottom,
            top: resolved.left,
            bottom: resolved.right,
        }
    } else {
        Rect {
            left: size.width - resolved.bottom,
            right: size.width - resolved.top,
            top: resolved.left,
            bottom: resolved.right,
        }
    };
    Some(Rect {
        left: physical.left + origin.x,
        right: physical.right + origin.x,
        top: physical.top + origin.y,
        bottom: physical.bottom + origin.y,
    })
}

fn containing_area(layout: &DocumentLayout, index: usize) -> Rect<f32> {
    if let Some(anchored) = layout.anchored.get(&index) {
        return anchored.area;
    }
    let (width, height) = layout.key.viewport;
    let initial = Rect {
        left: 0.0,
        right: width,
        top: 0.0,
        bottom: height,
    };
    let ancestors = std::iter::successors(layout.boxes[index].parent, |&parent| {
        layout.boxes[parent].parent
    })
    .map(|parent| &layout.boxes[parent]);
    match layout.boxes[index].style.get_box().position {
        Position::Absolute | Position::Fixed => {
            let Some(container) = layout.containers[index] else {
                return initial;
            };
            let container = &layout.boxes[container];
            let area = padding_box(container);
            let area = Rect {
                right: area.right - container.layout.scrollbar_size.width,
                bottom: area.bottom - container.layout.scrollbar_size.height,
                ..area
            };
            grid_area(container, &layout.boxes[index], area).unwrap_or(area)
        }
        Position::Sticky => ancestors
            .filter(|ancestor| is_scroll_container(ancestor))
            .map(content_box)
            .next()
            .unwrap_or(initial),
        _ => ancestors
            .filter(|ancestor| ancestor.kind != Kind::Inline)
            .map(content_box)
            .next()
            .unwrap_or(initial),
    }
}

fn track_list(tracks: &DetailedGridTracksInfo<Atom>) -> String {
    if tracks.positions.is_empty() {
        return "none".to_owned();
    }
    let names = |line: usize| {
        let names: Vec<&str> = tracks
            .names_for_line(line)
            .iter()
            .map(|name| &**name)
            .collect();
        (!names.is_empty()).then(|| format!("[{}]", names.join(" ")))
    };
    let mut items = Vec::new();
    for (line, track) in tracks.positions.iter().enumerate() {
        items.extend(names(line));
        items.push(CSSPixelLength::new(track.end - track.start).to_css_string());
    }
    items.extend(names(tracks.positions.len()));
    items.join(" ")
}

fn resolved_inset(layout: &DocumentLayout, index: usize, side: PhysicalSide) -> Option<f32> {
    let item = &layout.boxes[index];
    let position = item.style.get_box().position;
    if position == Position::Static {
        return None;
    }
    let insets = item.style.get_position();
    let inset = |side| match side {
        PhysicalSide::Top => &insets.top,
        PhysicalSide::Right => &insets.right,
        PhysicalSide::Bottom => &insets.bottom,
        PhysicalSide::Left => &insets.left,
    };
    let area = containing_area(layout, index);
    let basis = CSSPixelLength::new(
        if matches!(side, PhysicalSide::Top | PhysicalSide::Bottom) {
            area.bottom - area.top
        } else {
            area.right - area.left
        },
    );
    let resolve = |side| match inset(side) {
        Inset::LengthPercentage(value) => Some(value.resolve(basis).px()),
        _ => None,
    };
    if !matches!(inset(side), Inset::Auto) {
        return resolve(side);
    }
    match position {
        Position::Relative => {
            if matches!(inset(opposite(side)), Inset::Auto) {
                Some(0.0)
            } else {
                resolve(opposite(side)).map(|value| -value)
            }
        }
        Position::Absolute | Position::Fixed => {
            let outer = border_box(item);
            let margin = item.layout.margin;
            Some(match side {
                PhysicalSide::Top => outer.top - margin.top - area.top,
                PhysicalSide::Right => area.right - outer.right - margin.right,
                PhysicalSide::Bottom => area.bottom - outer.bottom - margin.bottom,
                PhysicalSide::Left => outer.left - margin.left - area.left,
            })
        }
        _ => None,
    }
}

fn is_scroll_container(item: &LayoutBox) -> bool {
    if item.kind == Kind::Replaced {
        return false;
    }
    let overflow = TaffyStyloStyle::new(&*item.style, item.flags).overflow();
    overflow.x.is_scroll_container() || overflow.y.is_scroll_container()
}

fn opposite(side: PhysicalSide) -> PhysicalSide {
    match side {
        PhysicalSide::Top => PhysicalSide::Bottom,
        PhysicalSide::Right => PhysicalSide::Left,
        PhysicalSide::Bottom => PhysicalSide::Top,
        PhysicalSide::Left => PhysicalSide::Right,
    }
}

fn scroll_origin_is_end(item: &LayoutBox) -> Point<bool> {
    let mode = item.style.writing_mode;
    let inline = mode.inline_start_physical_side();
    let block = mode.block_start_physical_side();
    let sides = if item.style.get_box().display.inside() == DisplayInside::Flex {
        let style = TaffyStyloStyle::new(&*item.style, item.flags);
        let (main, cross) = match style.flex_direction() {
            FlexDirection::Row => (inline, block),
            FlexDirection::RowReverse => (opposite(inline), block),
            FlexDirection::Column => (block, inline),
            FlexDirection::ColumnReverse => (opposite(block), inline),
        };
        if style.flex_wrap() == FlexWrap::WrapReverse {
            [main, opposite(cross)]
        } else {
            [main, cross]
        }
    } else {
        [inline, block]
    };
    Point {
        x: sides.contains(&PhysicalSide::Right),
        y: sides.contains(&PhysicalSide::Bottom),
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

fn line_boxes(item: &LayoutBox) -> Option<Rect<f32>> {
    let text = item.text.as_deref()?;
    let size = item.style.writing_mode.logical_size(item.layout.size);
    let edges = item
        .style
        .writing_mode
        .logical_size((item.layout.border + item.layout.padding).sum_axes());
    let inline = (size.width - edges.width).max(0.0);
    let rtl = TaffyStyloStyle::new(&*item.style, item.flags).direction() == Direction::Rtl;
    text.lines()
        .map(|line| {
            let metrics = line.metrics();
            let start = metrics.offset + if rtl { metrics.hanging_advance } else { 0.0 };
            let end = start + metrics.advance - metrics.hanging_advance;
            let left = start.min(0.0);
            let [x, y, width, height] = text_rect(
                item,
                left,
                metrics.block_min_coord,
                end.max(inline) - left,
                metrics.block_max_coord - metrics.block_min_coord,
            );
            Rect {
                left: x,
                right: x + width,
                top: y,
                bottom: y + height,
            }
        })
        .reduce(Rect::union)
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

fn scroll_padding(style: &ComputedValues, side: PhysicalSide, basis: f32) -> f32 {
    let padding = style.get_padding();
    let value = match side {
        PhysicalSide::Top => &padding.scroll_padding_top,
        PhysicalSide::Right => &padding.scroll_padding_right,
        PhysicalSide::Bottom => &padding.scroll_padding_bottom,
        PhysicalSide::Left => &padding.scroll_padding_left,
    };
    match value {
        GenericLengthPercentageOrAuto::LengthPercentage(value) => {
            value.0.resolve(CSSPixelLength::new(basis)).px()
        }
        GenericLengthPercentageOrAuto::Auto => 0.0,
    }
}

fn scroll_margin(style: &ComputedValues, side: PhysicalSide) -> f32 {
    let margin = style.get_margin();
    match side {
        PhysicalSide::Top => margin.scroll_margin_top.px(),
        PhysicalSide::Right => margin.scroll_margin_right.px(),
        PhysicalSide::Bottom => margin.scroll_margin_bottom.px(),
        PhysicalSide::Left => margin.scroll_margin_left.px(),
    }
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

fn size_containment(style: &ComputedValues) -> Size<bool> {
    let style = style.get_box();
    if !takes_size_containment(style.display) {
        return Size {
            width: false,
            height: false,
        };
    }
    Size {
        width: style.container_type.is_size_container_type()
            || style.contain.contains(Contain::INLINE_SIZE),
        height: style.container_type.intersects(ContainerType::SIZE)
            || style.contain.contains(Contain::BLOCK_SIZE),
    }
}

fn scroll_size(layout: &DocumentLayout, index: usize, extent: Size<f32>) -> [f32; 2] {
    let item = &layout.boxes[index];
    let own = padding_box(item);
    let overflow = scrollable_overflow(layout, index).map_or(own, |area| area.union(own));
    let end = scroll_origin_is_end(item);
    [
        if end.x {
            own.right - overflow.left
        } else {
            overflow.right - own.left
        }
        .max(own.right - own.left)
        .max(extent.width),
        if end.y {
            own.bottom - overflow.top
        } else {
            overflow.bottom - own.top
        }
        .max(own.bottom - own.top)
        .max(extent.height),
    ]
}

fn scrollable_overflow(layout: &DocumentLayout, index: usize) -> Option<Rect<f32>> {
    *layout.boxes[index]
        .scrollable_overflow
        .get_or_init(|| own_scrollable_overflow(layout, index))
}

fn own_scrollable_overflow(layout: &DocumentLayout, index: usize) -> Option<Rect<f32>> {
    let item = &layout.boxes[index];
    let own = padding_box(item);
    let scroller = is_scroll_container(item);
    let end = scroll_origin_is_end(item);
    let items_have_margin_areas = matches!(item.kind, Kind::Flex | Kind::Grid);
    let lines = line_boxes(item);
    let mut area = has_area(own).then_some(own);
    if let Some(lines) = lines {
        area = Some(unite(area, lines));
    }
    let mut inflow = lines;
    for child in paint_children(layout, index) {
        let child_box = &layout.boxes[child];
        let outer = border_box(child_box);
        let unreachable = (if end.x {
            outer.left > own.right
        } else {
            outer.right < own.left
        }) || (if end.y {
            outer.top > own.bottom
        } else {
            outer.bottom < own.top
        });
        if scroller && unreachable {
            continue;
        }
        if has_area(outer) {
            area = Some(unite(area, outer));
            if !child_box.out_of_flow {
                inflow = Some(unite(inflow, margin_box(child_box)));
            }
        }
        if items_have_margin_areas && !child_box.out_of_flow {
            area = Some(unite(area, margin_box(child_box)));
        }
        let style = TaffyStyloStyle::new(&*child_box.style, child_box.flags);
        if is_scroll_container(child_box) || style.contain().contains_scrollable_overflow() {
            continue;
        }
        let overflow = child_box.style.writing_mode.logical_point(style.overflow());
        let Some(mut inner) = ensure_sufficient_stack(|| scrollable_overflow(layout, child)) else {
            continue;
        };
        let clip = padding_box(child_box);
        if overflow.x != Overflow::Visible {
            inner.left = inner.left.max(clip.left);
            inner.right = inner.right.min(clip.right);
        }
        if overflow.y != Overflow::Visible {
            inner.top = inner.top.max(clip.top);
            inner.bottom = inner.bottom.min(clip.bottom);
        }
        if has_area(inner) {
            area = Some(unite(area, inner));
        }
    }
    if scroller && let Some(inflow) = inflow {
        let padding = item.layout.padding;
        area = Some(unite(
            area,
            Rect {
                left: inflow.left - padding.left,
                right: inflow.right + padding.right,
                top: inflow.top - padding.top,
                bottom: inflow.bottom + padding.bottom,
            },
        ));
    }
    area
}

fn z_index(style: &ComputedValues) -> Option<i32> {
    match style.get_position().z_index {
        GenericZIndex::Integer(value) => Some(value),
        GenericZIndex::Auto => None,
    }
}

fn creates_stacking_context(layout: &DocumentLayout, index: usize) -> bool {
    let item = &layout.boxes[index];
    let style = &*item.style;
    let box_style = style.get_box();
    let effects = style.get_effects();
    let grid_or_flex_item = !item.out_of_flow
        && item
            .parent
            .is_some_and(|parent| matches!(layout.boxes[parent].kind, Kind::Flex | Kind::Grid));
    (z_index(style).is_some() && (box_style.position != Position::Static || grid_or_flex_item))
        || matches!(box_style.position, Position::Fixed | Position::Sticky)
        || effects.opacity < 1.0
        || box_transform(item).is_some()
        || box_style.perspective != Perspective::None
        || !effects.filter.0.is_empty()
        || !effects.backdrop_filter.0.is_empty()
        || effects.mix_blend_mode != MixBlendMode::Normal
        || box_style.isolation == Isolation::Isolate
        || !matches!(style.get_svg().clip_path, GenericClipPath::None)
        || style
            .get_svg()
            .mask_image
            .0
            .iter()
            .any(|image| !matches!(image, Image::None))
        || box_style
            .contain
            .intersects(Contain::PAINT | Contain::LAYOUT)
        || box_style.container_type.is_size_container_type()
        || box_style.will_change.bits.intersects(
            WillChangeBits::STACKING_CONTEXT_UNCONDITIONAL
                | WillChangeBits::TRANSFORM
                | WillChangeBits::OPACITY
                | WillChangeBits::PERSPECTIVE,
        )
}

struct StackingOrder<T> {
    nested: Vec<(usize, T)>,
    negative: Vec<(usize, T)>,
    flows: Vec<Vec<(usize, T)>>,
    positioned: Vec<(usize, T, Option<usize>)>,
    positive: Vec<(usize, T)>,
}

fn stacking_order<T>(
    layout: &DocumentLayout,
    children: Vec<(usize, T)>,
    mut descend: impl FnMut(usize, &T) -> Vec<(usize, T)>,
) -> StackingOrder<T> {
    let mut order = StackingOrder {
        nested: Vec::new(),
        negative: Vec::new(),
        flows: vec![Vec::new()],
        positioned: Vec::new(),
        positive: Vec::new(),
    };
    let mut layered = Vec::new();
    let mut stack: Vec<(usize, T, usize)> = children
        .into_iter()
        .rev()
        .map(|(index, value)| (index, value, 0))
        .collect();
    while let Some((index, value, owner)) = stack.pop() {
        let item = &layout.boxes[index];
        if item.drawable.is_root() {
            order.nested.push((index, value));
            continue;
        }
        if creates_stacking_context(layout, index) {
            match z_index(&item.style).unwrap_or(0) {
                0 => order.positioned.push((index, value, None)),
                z => layered.push((z, (index, value))),
            }
            continue;
        }
        let nested = descend(index, &value);
        let owner = if item.style.get_box().position == Position::Static {
            order.flows[owner].push((index, value));
            owner
        } else {
            order.flows.push(Vec::new());
            let flow = order.flows.len() - 1;
            order.positioned.push((index, value, Some(flow)));
            flow
        };
        stack.extend(
            nested
                .into_iter()
                .rev()
                .map(|(index, value)| (index, value, owner)),
        );
    }
    layered.sort_by_key(|&(z, _)| z);
    for (z, entry) in layered {
        if z < 0 {
            order.negative.push(entry);
        } else {
            order.positive.push(entry);
        }
    }
    order
}

fn overflow_clips(
    tree: &Tree,
    layout: &DocumentLayout,
    document: NodeId,
    index: usize,
) -> Point<bool> {
    let item = &layout.boxes[index];
    let overflow = TaffyStyloStyle::new(&*item.style, item.flags).overflow();
    let scroller = tree.is_element_scroller(layout, document, index);
    let clips = |overflow: Overflow| {
        overflow == Overflow::Clip || (scroller && overflow != Overflow::Visible)
    };
    Point {
        x: clips(overflow.x),
        y: clips(overflow.y),
    }
}

#[allow(clippy::cast_possible_truncation)]
fn untransform(matrix: &Transform3D<f64>, x: f32, y: f32) -> Option<(f32, f32)> {
    let (px, py) = (f64::from(x), f64::from(y));
    let row_x = (matrix.m11 - px * matrix.m14, matrix.m21 - px * matrix.m24);
    let row_y = (matrix.m12 - py * matrix.m14, matrix.m22 - py * matrix.m24);
    let target = (px * matrix.m44 - matrix.m41, py * matrix.m44 - matrix.m42);
    let det = row_x.0 * row_y.1 - row_x.1 * row_y.0;
    if det.abs() < 1e-9 {
        return None;
    }
    Some((
        ((target.0 * row_y.1 - row_x.1 * target.1) / det) as f32,
        ((row_x.0 * target.1 - target.0 * row_y.0) / det) as f32,
    ))
}

fn to_physical(item: &mut LayoutBox, container_width: f32) {
    let mode = item.context;
    if !mode.is_vertical() {
        return;
    }
    let layout = &mut item.layout;
    let size = layout.size.transpose();
    layout.location = Point {
        x: if mode.is_vertical_lr() {
            layout.location.y
        } else {
            container_width - layout.location.y - size.width
        },
        y: layout.location.x,
    };
    layout.size = size;
    layout.scrollbar_size = layout.scrollbar_size.transpose();
    layout.border = mode.physical_rect(layout.border);
    layout.padding = mode.physical_rect(layout.padding);
    layout.margin = mode.physical_rect(layout.margin);
}

fn place(boxes: &mut [LayoutBox], index: usize, parent: Point<f32>) {
    let location = boxes[index].layout.location;
    let origin = Point {
        x: parent.x + location.x,
        y: parent.y + location.y,
    };
    boxes[index].origin = origin;
    let width = boxes[index].layout.size.width;
    for position in 0..boxes[index].children.len() {
        let child = boxes[index].children[position];
        if !boxes[child].out_of_flow {
            to_physical(&mut boxes[child], width);
            ensure_sufficient_stack(|| place(boxes, child, origin));
        }
    }
    for position in 0..boxes[index].hoisted.len() {
        let child = boxes[index].hoisted[position];
        to_physical(&mut boxes[child], width);
        ensure_sufficient_stack(|| place(boxes, child, origin));
    }
}

#[derive(Clone, Copy)]
enum Item {
    Text(NodeId),
    Element(NodeId),
    Generated(NodeId, usize),
}

type Generated = HashMap<NodeId, [Option<(Arc<ComputedValues>, String)>; 3]>;

fn generated_text(style: &ComputedValues) -> Option<String> {
    if style.get_box().display.is_none() {
        return None;
    }
    let Content::Items(items) = &style.get_counters().content else {
        return None;
    };
    let mut text = String::new();
    for item in &items.items[..items.alt_start.min(items.items.len())] {
        match item {
            ContentItem::String(value) => text.push_str(value),
            ContentItem::Counter(..) | ContentItem::Counters(..) => text.push('0'),
            ContentItem::OpenQuote => text.push('\u{201c}'),
            ContentItem::CloseQuote => text.push('\u{201d}'),
            _ => {}
        }
    }
    Some(text)
}

struct Builder<'a> {
    tree: &'a Tree,
    document: NodeId,
    styles: &'a HashMap<NodeId, Arc<ComputedValues>>,
    wrappers: &'a HashMap<NodeId, TableWrapper>,
    generated: &'a Generated,
    boxes: Vec<LayoutBox>,
    principal: HashMap<NodeId, usize>,
    inline_roots: HashMap<NodeId, usize>,
    text_offsets: HashMap<NodeId, Vec<[usize; 3]>>,
    generated_text: HashMap<usize, Vec<(std::ops::Range<usize>, usize)>>,
    generated_boxes: HashMap<(NodeId, usize), usize>,
    blocks: HashMap<NodeId, bool>,
    queue: Vec<(usize, NodeId)>,
    texts: Vec<(usize, String)>,
    glyphs: usize,
    after_space: bool,
}

impl Builder<'_> {
    fn font_set(&self) -> u32 {
        self.tree.document(self.document).fonts
    }

    fn push(
        &mut self,
        element: NodeId,
        anonymous: bool,
        style: Arc<ComputedValues>,
        kind: Kind,
    ) -> usize {
        let out_of_flow = !anonymous && is_out_of_flow(&style);
        let layer = if out_of_flow
            && !matches!(
                style.pseudo(),
                Some(PseudoElement::Before | PseudoElement::After | PseudoElement::InterestButton)
            )
            && ElementRef::new(&self.tree.store, element).is_some_and(|record| {
                record.state().intersects(
                    ElementState::POPOVER_OPEN | ElementState::MODAL | ElementState::FULLSCREEN,
                )
            }) {
            Layer::Top
        } else {
            Layer::Document
        };
        let intrinsic = if kind == Kind::Replaced {
            replaced_size(self.tree, element, &style).unwrap_or(Size::ZERO)
        } else {
            Size::ZERO
        };
        let flags = if kind == Kind::Replaced {
            StyleFlags::IS_REPLACED
        } else {
            StyleFlags::empty()
        };
        self.boxes.push(LayoutBox {
            element,
            style,
            flags,
            kind,
            children: Vec::new(),
            hoisted: Vec::new(),
            out_of_flow,
            text: None,
            intrinsic,
            fills_width: kind == Kind::Replaced && fills_width(self.tree, element),
            keeps_ratio: kind == Kind::Replaced && keeps_ratio(self.tree, element, intrinsic),
            cache: Cache::new(),
            layout: Layout::default(),
            origin: Point::ZERO,
            parent: None,
            context: WritingMode::empty(),
            grid: None,
            drawable: if kind == Kind::Replaced && self.tree.is_drawable_canvas(element) {
                Drawable::Canvas
            } else {
                Drawable::None
            },
            candidate: None,
            anchor_center: Point { x: None, y: None },
            overflow_limit: None,
            layer,
            scrollable_overflow: OnceCell::new(),
        });
        self.boxes.len() - 1
    }

    fn element_box(&mut self, element: NodeId) -> Option<usize> {
        let mut style = self.styles.get(&element)?.clone();
        let display = style.get_box().display;
        if display.is_none() || display.is_contents() {
            return None;
        }
        if let Some(wrapper) = self.wrappers.get(&element) {
            let index = self.push(element, false, wrapper.style.clone(), Kind::FlowRoot);
            self.principal.insert(element, index);
            for &caption in &wrapper.before {
                if let Some(child) = self.element_box(caption) {
                    self.boxes[index].children.push(child);
                }
            }
            let grid = self.push(element, true, style, Kind::Grid);
            self.boxes[index].children.push(grid);
            self.queue.push((grid, element));
            for &caption in &wrapper.after {
                if let Some(child) = self.element_box(caption) {
                    self.boxes[index].children.push(child);
                }
            }
            return Some(index);
        }
        let replaced = replaced_size(self.tree, element, &style).is_some();
        if !replaced && inline_flow(display) && !is_out_of_flow(&style) {
            style = self.tree.derived_style(self.document, &style, |builder| {
                builder.reset_margin_struct();
                builder.reset_padding_struct();
                builder.reset_border_struct();
            });
        }
        let kind = if replaced {
            Kind::Replaced
        } else {
            match display.inside() {
                DisplayInside::Flex | DisplayInside::TableRow => Kind::Flex,
                DisplayInside::Grid => Kind::Grid,
                DisplayInside::FlowRoot | DisplayInside::TableCell | DisplayInside::Table => {
                    Kind::FlowRoot
                }
                _ => Kind::Flow,
            }
        };
        let index = self.push(element, false, style, kind);
        self.principal.insert(element, index);
        if kind != Kind::Replaced || self.boxes[index].drawable.is_canvas() {
            self.queue.push((index, element));
        }
        Some(index)
    }

    fn drain(&mut self) {
        loop {
            if let Some((index, element)) = self.queue.pop() {
                match self.boxes[index].kind {
                    Kind::Flex | Kind::Grid => self.build_items(index, element),
                    _ => self.build_flow(index, element),
                }
            } else if let Some((index, text)) = self.texts.pop() {
                self.build_text(index, &text);
            } else {
                break;
            }
        }
    }

    fn generated(&self, element: NodeId, which: usize) -> Option<&(Arc<ComputedValues>, String)> {
        self.generated.get(&element)?[which].as_ref()
    }

    fn flatten(&self, node: NodeId, items: &mut Vec<Item>) {
        if self.generated(node, 0).is_some() {
            items.push(Item::Generated(node, 0));
        }
        self.flatten_children(node, items);
        if self.generated(node, 1).is_some() {
            items.push(Item::Generated(node, 1));
        }
    }

    fn flatten_children(&self, node: NodeId, items: &mut Vec<Item>) {
        for child in self.tree.layout_children(node) {
            match self.tree.node_type(child) {
                NodeType::Text => items.push(Item::Text(child)),
                NodeType::Element => {
                    let Some(style) = self.styles.get(&child) else {
                        continue;
                    };
                    if style.get_box().display.is_contents() {
                        ensure_sufficient_stack(|| self.flatten(child, items));
                    } else {
                        items.push(Item::Element(child));
                    }
                    if self.generated(child, 2).is_some() {
                        items.push(Item::Generated(child, 2));
                    }
                }
                _ => {}
            }
        }
    }

    fn contains_block(&mut self, element: NodeId) -> bool {
        if let Some(&known) = self.blocks.get(&element) {
            return known;
        }
        let mut items = Vec::new();
        self.flatten(element, &mut items);
        let result = items.iter().any(|item| self.item_is_block(*item));
        self.blocks.insert(element, result);
        result
    }

    fn item_is_block(&mut self, item: Item) -> bool {
        match item {
            Item::Text(_) => false,
            Item::Element(child) => self.is_block_level(child),
            Item::Generated(element, which) => {
                self.generated(element, which).is_some_and(|(style, _)| {
                    !is_out_of_flow(style)
                        && !is_floating(style)
                        && !inline_outside(style.get_box().display)
                })
            }
        }
    }

    fn generated_box(&mut self, element: NodeId, which: usize) -> Option<usize> {
        let (style, text) = self.generated(element, which)?.clone();
        let display = style.get_box().display;
        let kind = match display.inside() {
            DisplayInside::Flex => Kind::Flex,
            DisplayInside::Grid => Kind::Grid,
            DisplayInside::FlowRoot | DisplayInside::TableCell | DisplayInside::Table => {
                Kind::FlowRoot
            }
            _ => Kind::Flow,
        };
        let index = self.push(element, false, style, kind);
        self.generated_boxes.insert((element, which), index);
        if !text.is_empty() {
            self.texts.push((index, text));
        }
        Some(index)
    }

    fn build_text(&mut self, index: usize, text: &str) {
        let style = self.boxes[index].style.clone();
        let brush = self.boxes[index].element.get();
        let layout = with_text(self.font_set(), |fonts, layout| {
            let mut builder = layout.tree_builder(fonts, 1.0, true, &text_style(brush, &style));
            builder.set_base_direction(base_direction(&style));
            builder.push_text(&transform_text(text, &style));
            let mut layout = TextLayout::new();
            builder.build_into(&mut layout);
            layout
        });
        self.boxes[index].kind = Kind::Inline;
        self.boxes[index].text = Some(Box::new(layout));
    }

    fn is_block_level(&mut self, element: NodeId) -> bool {
        let Some(style) = self.styles.get(&element) else {
            return false;
        };
        if is_out_of_flow(style) || is_floating(style) {
            return false;
        }
        let display = style.get_box().display;
        if !inline_outside(display) {
            return true;
        }
        inline_flow(display)
            && replaced_size(self.tree, element, style).is_none()
            && ensure_sufficient_stack(|| self.contains_block(element))
    }

    fn is_collapsible(&self, text: NodeId) -> bool {
        let collapses = self
            .tree
            .parent(text)
            .and_then(|parent| self.styles.get(&parent))
            .is_none_or(|style| {
                white_space_collapse(style.get_inherited_text().white_space_collapse)
                    == WhiteSpaceCollapse::Collapse
            });
        collapses
            && self
                .tree
                .data(text)
                .bytes()
                .all(|byte| matches!(byte, b' ' | b'\t' | b'\n' | b'\r' | b'\x0c'))
    }

    fn anonymous(&mut self, parent: usize, items: &[Item]) {
        if items.iter().all(|item| match item {
            Item::Text(text) => self.is_collapsible(*text),
            Item::Element(_) | Item::Generated(..) => false,
        }) {
            return;
        }
        let element = self.boxes[parent].element;
        let style = self
            .tree
            .anonymous_style(self.document, &self.boxes[parent].style);
        let index = self.push(element, true, style, Kind::Inline);
        self.boxes[parent].children.push(index);
        self.build_inline(index, items);
    }

    fn build_drawable_content(&mut self, index: usize, element: NodeId) {
        let mut items = Vec::new();
        self.flatten_children(element, &mut items);
        let mut run = Vec::new();
        for item in items {
            match item {
                Item::Text(_) => run.push(item),
                Item::Element(child) => {
                    self.anonymous(index, &run);
                    run.clear();
                    if let Some(child_box) = self.element_box(child) {
                        self.boxes[index].children.push(child_box);
                    }
                }
                Item::Generated(..) => {}
            }
        }
        self.anonymous(index, &run);
    }

    fn build_flow(&mut self, index: usize, element: NodeId) {
        if self.boxes[index].kind == Kind::Replaced {
            self.build_drawable_content(index, element);
            return;
        }
        let mut items = Vec::new();
        self.flatten(element, &mut items);
        let has_block = items.iter().any(|item| self.item_is_block(*item));
        let floats_only = !has_block
            && items.iter().any(|item| match *item {
                Item::Element(child) => is_floating(&self.styles[&child]),
                _ => false,
            })
            && items.iter().all(|item| match *item {
                Item::Text(text) => self.is_collapsible(text),
                Item::Element(child) => {
                    let style = &self.styles[&child];
                    is_floating(style) || is_out_of_flow(style)
                }
                Item::Generated(..) => false,
            });
        if !has_block && !floats_only {
            self.build_inline(index, &items);
            return;
        }
        let mut run = Vec::new();
        for item in items {
            let block = match item {
                Item::Text(_) => false,
                Item::Element(child) => {
                    let style = &self.styles[&child];
                    floats_only
                        || self.is_block_level(child)
                        || (run.is_empty() && is_out_of_flow(style))
                }
                Item::Generated(..) => self.item_is_block(item),
            };
            if block {
                self.flush_run(index, &run);
                run.clear();
                let child_box = match item {
                    Item::Element(child) => self.element_box(child),
                    Item::Generated(element, which) => self.generated_box(element, which),
                    Item::Text(_) => None,
                };
                if let Some(child_box) = child_box {
                    self.boxes[index].children.push(child_box);
                }
            } else {
                run.push(item);
            }
        }
        self.flush_run(index, &run);
    }

    fn flush_run(&mut self, parent: usize, run: &[Item]) {
        let floats = run.iter().any(|item| match *item {
            Item::Element(child) => is_floating(&self.styles[&child]),
            _ => false,
        });
        let blank = run.iter().all(|item| match *item {
            Item::Text(text) => self.is_collapsible(text),
            Item::Element(child) => is_floating(&self.styles[&child]),
            Item::Generated(..) => false,
        });
        if !(floats && blank) {
            self.anonymous(parent, run);
            return;
        }
        for item in run {
            if let Item::Element(child) = *item
                && let Some(child_box) = self.element_box(child)
            {
                self.boxes[parent].children.push(child_box);
            }
        }
    }

    fn build_items(&mut self, index: usize, element: NodeId) {
        let mut items = Vec::new();
        self.flatten(element, &mut items);
        let captions = self
            .wrappers
            .get(&element)
            .map(|wrapper| [&wrapper.before[..], &wrapper.after[..]]);
        let mut run = Vec::new();
        for item in items {
            let child_box = match item {
                Item::Text(_) => {
                    run.push(item);
                    continue;
                }
                Item::Element(child)
                    if captions
                        .is_some_and(|lists| lists.iter().any(|list| list.contains(&child))) =>
                {
                    continue;
                }
                Item::Element(child) => {
                    self.anonymous(index, &run);
                    self.element_box(child)
                }
                Item::Generated(element, which) => {
                    self.anonymous(index, &run);
                    self.generated_box(element, which)
                }
            };
            run.clear();
            if let Some(child_box) = child_box {
                self.boxes[index].children.push(child_box);
            }
        }
        self.anonymous(index, &run);
    }

    fn build_inline(&mut self, index: usize, items: &[Item]) {
        let root_style = self.boxes[index].style.clone();
        let brush = self.boxes[index].element.get();
        let mut content = false;
        let layout = with_text(self.font_set(), |fonts, layout| {
            let mut builder =
                layout.tree_builder(fonts, 1.0, true, &text_style(brush, &root_style));
            builder.set_base_direction(base_direction(&root_style));
            self.after_space = false;
            for item in items {
                self.push_inline(&mut builder, index, item, &mut content, 0);
            }
            let mut layout = TextLayout::new();
            builder.build_into(&mut layout);
            layout
        });
        self.boxes[index].kind = Kind::Inline;
        if content {
            self.boxes[index].text = Some(Box::new(layout));
        } else {
            self.boxes[index].kind = Kind::Flow;
        }
    }

    fn push_inline_element(
        &mut self,
        builder: &mut parley::TreeBuilder<'_, u32>,
        root: usize,
        element: NodeId,
        style: &ComputedValues,
        content: &mut bool,
        depth: usize,
    ) {
        self.inline_roots.insert(element, root);
        let styled = depth < MAX_INLINE_DEPTH;
        if styled {
            builder.push_style_span(text_style(element.get(), style));
        }
        let mut items = Vec::new();
        self.flatten(element, &mut items);
        let glyphs = self.glyphs;
        for child in &items {
            ensure_sufficient_stack(|| {
                self.push_inline(builder, root, child, content, depth + 1);
            });
        }
        if self.glyphs == glyphs {
            builder.push_style_modification_span(&[StyleProperty::Brush(element.get())]);
            builder.push_text(if self.after_space {
                EMPTY_INLINE_MARKER_AFTER_SPACE
            } else {
                EMPTY_INLINE_MARKER
            });
            self.after_space = false;
            builder.pop_style_span();
        }
        if styled {
            builder.pop_style_span();
        }
    }

    fn push_inline(
        &mut self,
        builder: &mut parley::TreeBuilder<'_, u32>,
        root: usize,
        item: &Item,
        content: &mut bool,
        depth: usize,
    ) {
        match *item {
            Item::Text(text) => {
                self.inline_roots.insert(text, root);
                if !self.is_collapsible(text) {
                    *content = true;
                    self.glyphs += 1;
                }
                let data = self.tree.data(text);
                if !data.is_empty() {
                    self.after_space = data.ends_with(is_white_space);
                }
                let style = self
                    .tree
                    .parent(text)
                    .and_then(|parent| self.styles.get(&parent));
                builder.push_style_modification_span(&[StyleProperty::Brush(text.get())]);
                self.text_offsets.insert(
                    text,
                    push_mapped(builder, data, style.map(|style| &**style)),
                );
                builder.pop_style_span();
            }
            Item::Generated(element, which) => {
                let Some((style, text)) = self.generated(element, which).cloned() else {
                    return;
                };
                let display = style.get_box().display;
                if inline_flow(display) && !is_out_of_flow(&style) {
                    *content |= !text.is_empty();
                    self.glyphs += usize::from(!text.is_empty());
                    if !text.is_empty() {
                        self.after_space = text.ends_with(is_white_space);
                    }
                    builder.push_style_span(text_style(element.get(), &style));
                    let start = builder.text().len();
                    builder.push_text(&transform_text(&text, &style));
                    let end = builder.text().len();
                    self.generated_text
                        .entry(root)
                        .or_default()
                        .push((start..end, which));
                    builder.pop_style_span();
                } else if let Some(child) = self.generated_box(element, which) {
                    *content = true;
                    self.boxes[root].children.push(child);
                    builder.push_inline_box(inline_box(child, is_out_of_flow(&style), &style));
                }
            }
            Item::Element(element) => {
                let Some(style) = self.styles.get(&element).cloned() else {
                    return;
                };
                let display = style.get_box().display;
                let replaced = replaced_size(self.tree, element, &style).is_some();
                if is_out_of_flow(&style) {
                    if let Some(child) = self.element_box(element) {
                        self.boxes[root].children.push(child);
                        builder.push_inline_box(inline_box(child, true, &style));
                    }
                } else if self.tree.is_html_element(element, &local_name!("br")) {
                    self.inline_roots.insert(element, root);
                    *content = true;
                    self.glyphs += 1;
                    self.after_space = true;
                    builder.push_style_modification_span(&[
                        StyleProperty::Brush(element.get()),
                        StyleProperty::WhiteSpaceCollapse(WhiteSpaceCollapse::Preserve),
                    ]);
                    builder.push_text(EMPTY_INLINE_MARKER);
                    builder.push_text("\n");
                    builder.pop_style_span();
                } else if inline_flow(display) && !replaced {
                    self.push_inline_element(builder, root, element, &style, content, depth);
                } else if let Some(child) = self.element_box(element) {
                    *content = true;
                    self.boxes[root].children.push(child);
                    builder.push_inline_box(inline_box(child, false, &style));
                }
            }
        }
    }
}

fn inline_box(child: usize, out_of_flow: bool, style: &ComputedValues) -> InlineBox {
    InlineBox {
        id: child as u64,
        kind: if out_of_flow {
            InlineBoxKind::OutOfFlow
        } else {
            InlineBoxKind::InFlow
        },
        index: 0,
        width: 0.0,
        height: 0.0,
        baseline: None,
        vertical_align: vertical_align(style),
    }
}

fn push_mapped(
    builder: &mut parley::TreeBuilder<'_, u32>,
    text: &str,
    style: Option<&ComputedValues>,
) -> Vec<[usize; 3]> {
    let mut offsets = Vec::new();
    let mut start = 0;
    while let Some(first) = text[start..].chars().next() {
        let white = is_white_space(first);
        let end = text[start..]
            .find(|character| is_white_space(character) != white)
            .map_or(text.len(), |length| start + length);
        let chunk = style.map_or(Cow::Borrowed(&text[start..end]), |style| {
            transform_text(&text[start..end], style)
        });
        let before = builder.text().len();
        builder.push_text(&chunk);
        let after = builder.text().len();
        let kept = if after - before >= chunk.len() {
            chunk.len()
        } else {
            0
        };
        offsets.push([start, after - kept, kept]);
        start = end;
    }
    offsets
}

struct Pass<'a> {
    boxes: &'a mut [LayoutBox],
}

type ChildIds<'a> =
    std::iter::Map<std::iter::Copied<std::slice::Iter<'a, usize>>, fn(usize) -> taffy::NodeId>;

impl Pass<'_> {
    fn style(&self, node: taffy::NodeId) -> TaffyStyloStyle<&ComputedValues> {
        let item = &self.boxes[box_index(node)];
        TaffyStyloStyle::new(&*item.style, item.flags)
    }

    fn item_style(&self, node: taffy::NodeId) -> TaffyStyloStyle<&ComputedValues> {
        let item = &self.boxes[box_index(node)];
        let mut style = TaffyStyloStyle::new_in(&*item.style, item.flags, item.context);
        style.align_axis_is_inline = item.parent.is_some_and(|parent| {
            let parent = &self.boxes[parent];
            parent.kind == Kind::Flex
                && matches!(
                    TaffyStyloStyle::new(&*parent.style, parent.flags).flex_direction(),
                    FlexDirection::Column | FlexDirection::ColumnReverse
                )
        });
        style
    }

    fn is_orthogonal(&self, node: taffy::NodeId) -> bool {
        let item = &self.boxes[box_index(node)];
        item.context.is_vertical() != item.style.writing_mode.is_vertical()
    }

    fn reverses_block(&self, node: taffy::NodeId, mut output: LayoutOutput) -> LayoutOutput {
        let item = &self.boxes[box_index(node)];
        if item.context.block_start_physical_side()
            != item.style.writing_mode.block_start_physical_side()
        {
            std::mem::swap(&mut output.top_margin, &mut output.bottom_margin);
        }
        output
    }

    fn orthogonal_layout(&mut self, node: taffy::NodeId, inputs: LayoutInput) -> LayoutOutput {
        let inputs = LayoutInput {
            axis: inputs.axis.transpose(),
            known_dimensions: inputs.known_dimensions.transpose(),
            known_dimensions_are_definite: inputs.known_dimensions_are_definite.transpose(),
            parent_size: inputs.parent_size.transpose(),
            available_space: inputs.available_space.transpose(),
            vertical_margins_are_collapsible: Line::FALSE,
            ..inputs
        };
        let output = ensure_sufficient_stack(|| {
            compute_cached_layout(self, node, inputs, |tree, node, inputs| {
                tree.dispatch(node, inputs, None)
            })
        });
        let mut outer = LayoutOutput::from_outer_size(output.size.transpose());
        outer.oof_candidates = output.oof_candidates;
        let context = self.boxes[box_index(node)].context;
        for candidate in outer.oof_candidates.as_mut_slice() {
            candidate.static_position = candidate.static_position.transpose();
            self.boxes[box_index(candidate.node)].context = context;
        }
        outer
    }

    fn dispatch(
        &mut self,
        node: taffy::NodeId,
        mut inputs: LayoutInput,
        block_context: Option<&mut BlockContext<'_>>,
    ) -> LayoutOutput {
        if inputs.run_mode == RunMode::PerformHiddenLayout {
            return compute_hidden_layout(self, node);
        }
        let contained = size_containment(&self.boxes[box_index(node)].style);
        let unknown = Size {
            width: contained.width && inputs.known_dimensions.width.is_none(),
            height: contained.height && inputs.known_dimensions.height.is_none(),
        };
        if unknown.width || unknown.height {
            let empty = compute_leaf_layout(
                LayoutInput {
                    run_mode: RunMode::ComputeSize,
                    axis: RequestedAxis::Both,
                    ..inputs
                },
                &self.style(node),
                resolve_calc,
                |_, _| Size::ZERO,
            )
            .size;
            if unknown.width {
                inputs.known_dimensions.width = Some(empty.width);
            }
            if unknown.height {
                inputs.known_dimensions.height = Some(empty.height);
            }
        }
        let mut output = match self.boxes[box_index(node)].kind {
            Kind::Replaced => {
                let item = &self.boxes[box_index(node)];
                let intrinsic = item.style.writing_mode.logical_size(item.intrinsic);
                let fills_width = item.fills_width;
                let keeps_ratio = item.keeps_ratio;
                let has_content = !item.children.is_empty();
                let style = self.style(node);
                let leaf = compute_leaf_layout(inputs, &style, resolve_calc, |known, available| {
                    match (known.width, known.height, available.width) {
                        (None, _, AvailableSpace::Definite(width)) if fills_width => Size {
                            width,
                            height: known
                                .height
                                .unwrap_or(width * intrinsic.height / intrinsic.width),
                        },
                        (Some(width), None, _) if keeps_ratio => Size {
                            width,
                            height: width * intrinsic.height / intrinsic.width,
                        },
                        (None, Some(height), _) if keeps_ratio => Size {
                            width: height * intrinsic.width / intrinsic.height,
                            height,
                        },
                        _ => Size {
                            width: known.width.unwrap_or(intrinsic.width),
                            height: known.height.unwrap_or(intrinsic.height),
                        },
                    }
                });
                if has_content && inputs.run_mode == RunMode::PerformLayout {
                    let mut content = compute_block_layout(
                        self,
                        node,
                        LayoutInput {
                            known_dimensions: leaf.size.map(Some),
                            ..inputs
                        },
                        None,
                    );
                    content.size = leaf.size;
                    content
                } else {
                    leaf
                }
            }
            Kind::Inline => self.inline_layout(node, inputs),
            Kind::Flex => compute_flexbox_layout(self, node, inputs),
            Kind::Grid => compute_grid_layout(self, node, inputs),
            Kind::FlowRoot => compute_block_layout(self, node, inputs, None),
            Kind::Flow => compute_block_layout(self, node, inputs, block_context),
        };
        if inputs.run_mode == RunMode::PerformLayout {
            let mut top_layer = Vec::new();
            let candidates = output.oof_candidates.take();
            for &candidate in &candidates {
                let item = &mut self.boxes[box_index(candidate.node)];
                item.candidate = Some(candidate);
                if item.layer == Layer::Top && self.boxes[box_index(node)].parent.is_some() {
                    top_layer.push(candidate);
                } else {
                    output.oof_candidates.push(candidate);
                }
            }
            compute_oof_layout(self, node, &mut output);
            for candidate in top_layer {
                output.oof_candidates.push(candidate);
            }
        }
        output
    }

    #[allow(clippy::too_many_lines)]
    fn inline_layout(&mut self, node: taffy::NodeId, inputs: LayoutInput) -> LayoutOutput {
        let index = box_index(node);
        let style = TaffyStyloStyle::new(self.boxes[index].style.clone(), self.boxes[index].flags);
        let parent_width = inputs.parent_size.width;
        let padding = style.padding().resolve_or_zero(parent_width, resolve_calc);
        let border = style.border().resolve_or_zero(parent_width, resolve_calc);
        let inset = padding + border;
        let edges = inset.sum_axes();
        let adjustment = if style.box_sizing() == BoxSizing::ContentBox {
            edges
        } else {
            Size::ZERO
        };
        let (size, min, max) = match inputs.sizing_mode {
            SizingMode::ContentSize => (inputs.known_dimensions, Size::NONE, Size::NONE),
            SizingMode::InherentSize => {
                let ratio = style.aspect_ratio();
                let size = style
                    .size()
                    .maybe_resolve(inputs.parent_size, resolve_calc)
                    .maybe_apply_aspect_ratio(ratio)
                    .maybe_add(adjustment);
                let min = style
                    .min_size()
                    .maybe_resolve(inputs.parent_size, resolve_calc)
                    .maybe_apply_aspect_ratio(ratio)
                    .maybe_add(adjustment);
                let max = style
                    .max_size()
                    .maybe_resolve(inputs.parent_size, resolve_calc)
                    .maybe_add(adjustment);
                (
                    inputs.known_dimensions.or(size.maybe_clamp(min, max)),
                    min,
                    max,
                )
            }
        };
        let available = size.width.map_or(
            match inputs.available_space.width {
                AvailableSpace::Definite(width) => {
                    AvailableSpace::Definite((width - edges.width).max(0.0))
                }
                other => other,
            },
            |width| {
                AvailableSpace::Definite(
                    (width.maybe_clamp(min.width, max.width) - edges.width).max(0.0),
                )
            },
        );
        let child_inputs = LayoutInput {
            known_dimensions: Size::NONE,
            parent_size: Size {
                width: available.into_option(),
                height: None,
            },
            available_space: Size {
                width: available,
                height: AvailableSpace::MaxContent,
            },
            sizing_mode: SizingMode::InherentSize,
            run_mode: RunMode::ComputeSize,
            vertical_margins_are_collapsible: Line::FALSE,
            ..inputs
        };
        let Some(mut text) = self.boxes[index].text.take() else {
            return LayoutOutput::from_outer_size(edges);
        };
        let ids: Vec<(usize, InlineBoxKind)> = text
            .inline_boxes()
            .map(|inline_box| (inline_index(inline_box.id), inline_box.kind))
            .collect();
        let mut sizes = Vec::with_capacity(ids.len());
        for &(child, kind) in &ids {
            if kind != InlineBoxKind::InFlow {
                sizes.push(Size::ZERO);
                continue;
            }
            let margin = self
                .item_style(taffy_id(child))
                .margin()
                .resolve_or_zero(child_inputs.parent_size.width, resolve_calc);
            let output = self.compute_child_layout(taffy_id(child), child_inputs);
            sizes.push(Size {
                width: output.size.width + margin.left + margin.right,
                height: output.size.height + margin.top + margin.bottom,
            });
        }
        for (inline_box, size) in text.inline_boxes_mut().zip(&sizes) {
            inline_box.width = size.width;
            inline_box.height = size.height;
        }
        let width = match available {
            AvailableSpace::Definite(width) if size.width.is_none() => {
                let widths = text.calculate_content_widths();
                widths.max.min(width.max(widths.min))
            }
            AvailableSpace::Definite(width) => width,
            AvailableSpace::MinContent => text.calculate_content_widths().min,
            AvailableSpace::MaxContent => text.calculate_content_widths().max,
        };
        text.break_all_lines(Some(width));
        text.align(
            alignment(
                self.boxes[index]
                    .style
                    .get_inherited_text()
                    .slow_clone_text_align(),
            ),
            AlignmentOptions::default(),
        );
        let content = Size {
            width: match available {
                AvailableSpace::Definite(_) => width,
                _ => text.width(),
            },
            height: text.height(),
        };
        let outer = Size {
            width: size
                .width
                .unwrap_or(content.width + edges.width)
                .maybe_clamp(min.width, max.width)
                .max(edges.width),
            height: size
                .height
                .unwrap_or(content.height + edges.height)
                .maybe_clamp(min.height, max.height)
                .max(edges.height),
        };
        if inputs.run_mode != RunMode::PerformLayout {
            self.boxes[index].text = Some(text);
            return LayoutOutput::from_outer_size(outer);
        }
        let mut placed = Vec::new();
        for line in text.lines() {
            for entry in line.items() {
                if let PositionedLayoutItem::InlineBox(inline_box) = entry {
                    placed.push(inline_box);
                }
            }
        }
        let mut output = LayoutOutput::from_outer_size(outer);
        let child_parent = Size {
            width: Some(content.width),
            height: size.height.map(|height| (height - edges.height).max(0.0)),
        };
        for (order, inline_box) in placed.into_iter().enumerate() {
            let child = inline_index(inline_box.id);
            let node = taffy_id(child);
            let child_style = self.item_style(node);
            let position = child_style.position();
            let margin = child_style
                .margin()
                .resolve_or_zero(child_parent.width, resolve_calc);
            let child_padding = child_style
                .padding()
                .resolve_or_zero(child_parent.width, resolve_calc);
            let child_border = child_style
                .border()
                .resolve_or_zero(child_parent.width, resolve_calc);
            let order = u32::try_from(order).unwrap_or(u32::MAX);
            if inline_box.kind == InlineBoxKind::InFlow {
                let known = Size {
                    width: (inline_box.width - margin.left - margin.right).max(0.0),
                    height: (inline_box.height - margin.top - margin.bottom).max(0.0),
                };
                let mut child_output = self.compute_child_layout(
                    node,
                    LayoutInput {
                        known_dimensions: known.map(Some),
                        run_mode: RunMode::PerformLayout,
                        ..child_inputs
                    },
                );
                let relative = if position == taffy::Position::Relative {
                    let item = &self.boxes[child];
                    let mode = item.context;
                    let basis = mode.logical_size(child_parent.map(|size| size.unwrap_or(0.0)));
                    let offset = relative_offset(&item.style, basis);
                    match (mode.is_vertical(), mode.is_vertical_lr()) {
                        (false, _) => offset,
                        (true, true) => offset.transpose(),
                        (true, false) => Point {
                            x: offset.y,
                            y: -offset.x,
                        },
                    }
                } else {
                    Point::ZERO
                };
                let location = Point {
                    x: inset.left + inline_box.x + margin.left + relative.x,
                    y: inset.top + inline_box.y + margin.top + relative.y,
                };
                child_output.oof_candidates.translate(location);
                output
                    .oof_candidates
                    .append(&mut child_output.oof_candidates);
                self.set_unrounded_layout(
                    node,
                    &Layout {
                        order,
                        location,
                        size: child_output.size,
                        scrollable_overflow_rect: child_output.scrollable_overflow_rect,
                        scrollbar_size: Size::ZERO,
                        border: child_border,
                        padding: child_padding,
                        margin,
                    },
                );
            } else {
                output.oof_candidates.push(OofCandidate {
                    node,
                    order,
                    position,
                    static_position: Point {
                        x: AxisStaticPosition::from_edge(
                            inset.left + inline_box.x,
                            AxisStaticEdge::Start,
                        ),
                        y: AxisStaticPosition::from_edge(
                            inset.top + inline_box.y,
                            AxisStaticEdge::Start,
                        ),
                    },
                });
            }
        }
        output.oof_positioning_area = Some(OofPositioningArea {
            size: Size {
                width: outer.width - border.left - border.right,
                height: outer.height - border.top - border.bottom,
            },
            offset: Point {
                x: border.left,
                y: border.top,
            },
        });
        output.scrollable_overflow_rect = Rect {
            left: 0.0,
            top: 0.0,
            right: inset.left + content.width.max(text.width()),
            bottom: inset.top + content.height,
        };
        self.boxes[index].text = Some(text);
        output
    }
}

impl TraversePartialTree for Pass<'_> {
    type ChildIter<'b>
        = ChildIds<'b>
    where
        Self: 'b;

    fn child_ids(&self, node: taffy::NodeId) -> Self::ChildIter<'_> {
        self.boxes[box_index(node)]
            .children
            .iter()
            .copied()
            .map(taffy_id as fn(usize) -> taffy::NodeId)
    }

    fn child_count(&self, node: taffy::NodeId) -> usize {
        self.boxes[box_index(node)].children.len()
    }

    fn get_child_id(&self, node: taffy::NodeId, index: usize) -> taffy::NodeId {
        taffy_id(self.boxes[box_index(node)].children[index])
    }
}

impl TraverseTree for Pass<'_> {}

impl LayoutPartialTree for Pass<'_> {
    type CoreContainerStyle<'b>
        = TaffyStyloStyle<&'b ComputedValues>
    where
        Self: 'b;

    type CustomIdent = Atom;

    fn get_core_container_style(&self, node: taffy::NodeId) -> Self::CoreContainerStyle<'_> {
        self.style(node)
    }

    fn resolve_calc_value(&self, calc: *const (), basis: f32) -> f32 {
        resolve_calc(calc, basis)
    }

    fn set_unrounded_layout(&mut self, node: taffy::NodeId, layout: &Layout) {
        self.boxes[box_index(node)].layout = *layout;
    }

    fn compute_child_layout(&mut self, node: taffy::NodeId, inputs: LayoutInput) -> LayoutOutput {
        if self.is_orthogonal(node) {
            return self.orthogonal_layout(node, inputs);
        }
        let output = ensure_sufficient_stack(|| {
            compute_cached_layout(self, node, inputs, |tree, node, inputs| {
                tree.dispatch(node, inputs, None)
            })
        });
        self.reverses_block(node, output)
    }
}

impl LayoutContainingBlock for Pass<'_> {
    type OofItemStyle<'b>
        = TaffyStyloStyle<&'b ComputedValues>
    where
        Self: 'b;

    fn get_oof_item_style(&self, node: taffy::NodeId) -> Self::OofItemStyle<'_> {
        self.item_style(node)
    }

    fn get_oof_anchor_center(&self, node: taffy::NodeId) -> Point<Option<f32>> {
        self.boxes[box_index(node)].anchor_center
    }

    fn get_oof_overflow_limit(&self, node: taffy::NodeId) -> Option<Rect<f32>> {
        self.boxes[box_index(node)].overflow_limit
    }

    fn clear_hoisted_children(&mut self, node: taffy::NodeId) {
        self.boxes[box_index(node)].hoisted.clear();
    }

    fn add_hoisted_children(&mut self, node: taffy::NodeId, hoisted: &[taffy::NodeId]) {
        self.boxes[box_index(node)]
            .hoisted
            .extend(hoisted.iter().copied().map(box_index));
    }
}

impl CacheTree for Pass<'_> {
    fn cache_get(&mut self, node: taffy::NodeId, input: &LayoutInput) -> Option<LayoutOutput> {
        self.boxes[box_index(node)].cache.get(input)
    }

    fn cache_store(&mut self, node: taffy::NodeId, input: &LayoutInput, output: LayoutOutput) {
        self.boxes[box_index(node)].cache.store(input, output);
    }

    fn cache_clear(&mut self, node: taffy::NodeId) {
        self.boxes[box_index(node)].cache.clear();
    }
}

impl LayoutBlockContainer for Pass<'_> {
    type BlockContainerStyle<'b>
        = TaffyStyloStyle<&'b ComputedValues>
    where
        Self: 'b;

    type BlockItemStyle<'b>
        = TaffyStyloStyle<&'b ComputedValues>
    where
        Self: 'b;

    fn get_block_container_style(&self, node: taffy::NodeId) -> Self::BlockContainerStyle<'_> {
        self.style(node)
    }

    fn get_block_child_style(&self, node: taffy::NodeId) -> Self::BlockItemStyle<'_> {
        self.item_style(node)
    }

    fn compute_block_child_layout(
        &mut self,
        node: taffy::NodeId,
        inputs: LayoutInput,
        block_context: Option<&mut BlockContext<'_>>,
    ) -> LayoutOutput {
        if self.is_orthogonal(node) {
            return self.orthogonal_layout(node, inputs);
        }
        let output = ensure_sufficient_stack(|| {
            compute_cached_layout(self, node, inputs, |tree, node, inputs| {
                tree.dispatch(node, inputs, block_context)
            })
        });
        self.reverses_block(node, output)
    }
}

impl LayoutFlexboxContainer for Pass<'_> {
    type FlexboxContainerStyle<'b>
        = TaffyStyloStyle<&'b ComputedValues>
    where
        Self: 'b;

    type FlexboxItemStyle<'b>
        = TaffyStyloStyle<&'b ComputedValues>
    where
        Self: 'b;

    fn get_flexbox_container_style(&self, node: taffy::NodeId) -> Self::FlexboxContainerStyle<'_> {
        self.style(node)
    }

    fn get_flexbox_child_style(&self, node: taffy::NodeId) -> Self::FlexboxItemStyle<'_> {
        self.item_style(node)
    }
}

impl LayoutGridContainer for Pass<'_> {
    type GridContainerStyle<'b>
        = TaffyStyloStyle<&'b ComputedValues>
    where
        Self: 'b;

    type GridItemStyle<'b>
        = TaffyStyloStyle<&'b ComputedValues>
    where
        Self: 'b;

    fn get_grid_container_style(&self, node: taffy::NodeId) -> Self::GridContainerStyle<'_> {
        self.style(node)
    }

    fn get_grid_child_style(&self, node: taffy::NodeId) -> Self::GridItemStyle<'_> {
        self.item_style(node)
    }

    fn set_detailed_grid_info(&mut self, node: taffy::NodeId, info: DetailedGridInfo<Atom>) {
        self.boxes[box_index(node)].grid = Some(Box::new(info));
    }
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
