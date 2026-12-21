use std::collections::HashMap;
use std::collections::hash_map::DefaultHasher;
use std::hash::{Hash, Hasher};
use std::sync::Arc as StdArc;

use euclid::default::Transform3D;
use html5ever::{LocalName, local_name, ns};
use parley::PositionedLayoutItem;
use style::color::{AbsoluteColor, ColorSpace};
use style::computed_values::visibility::T as Visibility;
use style::properties::ComputedValues;
use style::selector_parser::PseudoElement;
use style::values::computed::{BorderStyle, Image as StyloImage};
use taffy::CoreStyle;
use vello_cpu::color::{AlphaColor, Srgb};
use vello_cpu::kurbo::{
    self, Affine, BezPath, PathEl, Point, Rect, RoundedRect, RoundedRectRadii, Shape,
};
use vello_cpu::peniko::{Extend, Fill, FontData, ImageQuality, ImageSampler};
use vello_cpu::{
    Glyph, Image, ImageSource, Mask, PaintType, Pixmap, RasterizerSettings, RenderContext,
    RenderMode, Resources, TargetInit,
};

use super::stacking::{overflow_clips, stacking_order};
use super::{
    DocumentLayout, Kind, LayoutBox, border_box, box_transform, caret, content_box, padding_box,
    paint_children, text_rect,
};
use crate::canvas::Bitmap;
use crate::ensure_sufficient_stack;
use crate::tree::{NodeId, NodeType, Tree};

const MAX_RASTER_SIDE: f64 = 8192.0;
const UNCLIPPED: f64 = 1e7;

#[derive(Clone, Copy, PartialEq, Eq)]
pub(super) enum Drawable {
    None,
    Canvas,
    Root,
    CanvasRoot,
}

impl Drawable {
    pub(super) fn is_canvas(self) -> bool {
        matches!(self, Self::Canvas | Self::CanvasRoot)
    }

    pub(super) fn is_root(self) -> bool {
        matches!(self, Self::Root | Self::CanvasRoot)
    }

    fn with_root(self) -> Self {
        if self.is_canvas() {
            Self::CanvasRoot
        } else {
            Self::Root
        }
    }
}

#[derive(Clone)]
enum Item {
    Fill {
        transform: Affine,
        path: BezPath,
        rule: Fill,
        color: PaintColor,
    },
    Image {
        transform: Affine,
        rect: Rect,
        image: Bitmap,
        extend: Option<Rect>,
    },
    Canvas {
        transform: Affine,
        rect: Rect,
        element: NodeId,
        clean: bool,
    },
    Glyphs {
        transform: Affine,
        font: FontData,
        size: f32,
        coords: Vec<i16>,
        glyphs: Vec<Glyph>,
        color: PaintColor,
    },
    Gradient {
        transform: Affine,
        path: BezPath,
        rule: Fill,
        gradient: vello_cpu::peniko::Gradient,
        paint: Affine,
        alpha: f32,
    },
    Push {
        transform: Affine,
        clip: Option<BezPath>,
        alpha: f32,
    },
    Pattern {
        transform: Affine,
        path: BezPath,
        rule: Fill,
        tile: Rect,
        items: Vec<Item>,
    },
    PushMask {
        transform: Affine,
        area: Rect,
        tile: Rect,
        image: Option<StdArc<Pixmap>>,
    },
    Pop,
    Nested {
        transform: Affine,
        origin: Point,
        element: u32,
    },
}

pub struct Snapshot {
    width: f32,
    height: f32,
    items: Vec<Item>,
}

impl Snapshot {
    pub fn size(&self) -> (f32, f32) {
        (self.width, self.height)
    }

    #[allow(clippy::cast_possible_truncation, clippy::too_many_lines)]
    fn fingerprint(&self) -> u64 {
        let mut hasher = DefaultHasher::new();
        self.width.to_bits().hash(&mut hasher);
        self.height.to_bits().hash(&mut hasher);
        let point = |hasher: &mut DefaultHasher, point: Point| {
            (point.x as f32).to_bits().hash(hasher);
            (point.y as f32).to_bits().hash(hasher);
        };
        let linear = |hasher: &mut DefaultHasher, transform: &Affine| {
            for value in &transform.as_coeffs()[..4] {
                (*value as f32).to_bits().hash(hasher);
            }
        };
        let path = |hasher: &mut DefaultHasher, transform: &Affine, path: &BezPath| {
            for element in (*transform * path.clone()).elements() {
                std::mem::discriminant(element).hash(hasher);
                let points: Vec<Point> = match *element {
                    PathEl::MoveTo(p) | PathEl::LineTo(p) => vec![p],
                    PathEl::QuadTo(a, b) => vec![a, b],
                    PathEl::CurveTo(a, b, c) => vec![a, b, c],
                    PathEl::ClosePath => Vec::new(),
                };
                for p in points {
                    point(hasher, p);
                }
            }
        };
        let rect = |hasher: &mut DefaultHasher, transform: &Affine, area: &Rect| {
            linear(hasher, transform);
            point(hasher, *transform * Point::new(area.x0, area.y0));
            point(hasher, *transform * Point::new(area.x1, area.y1));
        };
        let color = |hasher: &mut DefaultHasher, color: &PaintColor| {
            color
                .in_space(ColorSpace::Srgb)
                .premultiply()
                .to_rgba8()
                .to_u32()
                .hash(hasher);
        };
        for item in &self.items {
            match item {
                Item::Fill {
                    transform,
                    path: shape,
                    rule,
                    color: fill,
                } => {
                    0u8.hash(&mut hasher);
                    path(&mut hasher, transform, shape);
                    matches!(rule, Fill::EvenOdd).hash(&mut hasher);
                    color(&mut hasher, fill);
                }
                Item::Image {
                    transform,
                    rect: area,
                    image,
                    extend,
                } => {
                    1u8.hash(&mut hasher);
                    rect(&mut hasher, transform, area);
                    StdArc::as_ptr(&image.pixmap).hash(&mut hasher);
                    if let Some(extend) = extend {
                        rect(&mut hasher, transform, extend);
                    }
                }
                Item::Canvas {
                    transform,
                    rect: area,
                    element,
                    clean,
                } => {
                    2u8.hash(&mut hasher);
                    rect(&mut hasher, transform, area);
                    element.hash(&mut hasher);
                    clean.hash(&mut hasher);
                }
                Item::Glyphs {
                    transform,
                    font,
                    size,
                    coords,
                    glyphs,
                    color: fill,
                } => {
                    3u8.hash(&mut hasher);
                    linear(&mut hasher, transform);
                    font.data.id().hash(&mut hasher);
                    font.index.hash(&mut hasher);
                    size.to_bits().hash(&mut hasher);
                    coords.hash(&mut hasher);
                    for glyph in glyphs {
                        glyph.id.hash(&mut hasher);
                        point(
                            &mut hasher,
                            *transform * Point::new(f64::from(glyph.x), f64::from(glyph.y)),
                        );
                    }
                    color(&mut hasher, fill);
                }
                Item::Push {
                    transform,
                    clip,
                    alpha,
                } => {
                    4u8.hash(&mut hasher);
                    linear(&mut hasher, transform);
                    if let Some(clip) = clip {
                        path(&mut hasher, transform, clip);
                    }
                    alpha.to_bits().hash(&mut hasher);
                }
                Item::Pop => 5u8.hash(&mut hasher),
                Item::Pattern {
                    transform,
                    path: shape,
                    rule,
                    tile,
                    items,
                } => {
                    9u8.hash(&mut hasher);
                    path(&mut hasher, transform, shape);
                    matches!(rule, Fill::EvenOdd).hash(&mut hasher);
                    rect(&mut hasher, transform, tile);
                    Snapshot {
                        width: 0.0,
                        height: 0.0,
                        items: items.clone(),
                    }
                    .fingerprint()
                    .hash(&mut hasher);
                }
                Item::Gradient {
                    transform,
                    path: shape,
                    rule,
                    gradient,
                    paint,
                    alpha,
                } => {
                    8u8.hash(&mut hasher);
                    path(&mut hasher, transform, shape);
                    matches!(rule, Fill::EvenOdd).hash(&mut hasher);
                    format!("{gradient:?}").hash(&mut hasher);
                    for value in paint.as_coeffs() {
                        value.to_bits().hash(&mut hasher);
                    }
                    alpha.to_bits().hash(&mut hasher);
                }
                Item::PushMask {
                    transform,
                    area,
                    tile,
                    image,
                } => {
                    7u8.hash(&mut hasher);
                    rect(&mut hasher, transform, area);
                    rect(&mut hasher, transform, tile);
                    image.as_ref().map(StdArc::as_ptr).hash(&mut hasher);
                }
                Item::Nested {
                    transform,
                    origin,
                    element,
                } => {
                    6u8.hash(&mut hasher);
                    linear(&mut hasher, transform);
                    point(&mut hasher, *transform * *origin);
                    element.hash(&mut hasher);
                }
            }
        }
        hasher.finish()
    }
}

#[derive(Default)]
pub(crate) struct Drawables {
    transforms: HashMap<NodeId, [f64; 16]>,
    clips: HashMap<NodeId, [f64; 4]>,
    stacks: HashMap<NodeId, Vec<NodeId>>,
    images: HashMap<NodeId, (u32, bool)>,
    contexts: HashMap<NodeId, (u32, bool)>,
    frames: HashMap<NodeId, (NodeId, bool)>,
    sources: HashMap<NodeId, String>,
    css_images: HashMap<(NodeId, String), Option<(Bitmap, bool)>>,
    snapshots: Vec<Option<StdArc<Snapshot>>>,
    free_snapshots: Vec<u32>,
}

impl Drawables {
    pub(crate) fn is_empty(&self) -> bool {
        self.transforms.is_empty()
            && self.clips.is_empty()
            && self.stacks.is_empty()
            && self.images.is_empty()
            && self.contexts.is_empty()
            && self.frames.is_empty()
            && self.sources.is_empty()
            && self.css_images.is_empty()
    }

    pub(crate) fn retain(&mut self, live: impl Fn(NodeId) -> bool) {
        self.transforms.retain(|&node, _| live(node));
        self.clips.retain(|&node, _| live(node));
        self.stacks.retain(|&node, _| live(node));
        for stack in self.stacks.values_mut() {
            stack.retain(|&node| live(node));
        }
        self.images.retain(|&node, _| live(node));
        self.contexts.retain(|&node, _| live(node));
        self.frames
            .retain(|&node, &mut (document, _)| live(node) && live(document));
        self.sources.retain(|&node, _| live(node));
        self.css_images.retain(|&(document, _), _| live(document));
    }

    fn insert(&mut self, snapshot: StdArc<Snapshot>) -> u32 {
        let index = if let Some(index) = self.free_snapshots.pop() {
            index as usize
        } else {
            self.snapshots.push(None);
            self.snapshots.len() - 1
        };
        self.snapshots[index] = Some(snapshot);
        u32::try_from(index + 1).expect("fewer than 2^32 snapshots")
    }

    fn snapshot(&self, handle: u32) -> Option<&StdArc<Snapshot>> {
        self.snapshots
            .get((handle as usize).checked_sub(1)?)?
            .as_ref()
    }
}

fn is_drawable(tree: &Tree, element: NodeId) -> bool {
    tree.element(element).is_some_and(|record| {
        record
            .attributes
            .iter()
            .any(|attribute| attribute.name.ns == ns!() && &*attribute.name.local == "drawable")
    })
}

fn affine(matrix: &Transform3D<f64>) -> Affine {
    Affine::new([
        matrix.m11, matrix.m12, matrix.m21, matrix.m22, matrix.m41, matrix.m42,
    ])
}

fn rect(area: taffy::Rect<f32>) -> Rect {
    Rect::new(
        f64::from(area.left),
        f64::from(area.top),
        f64::from(area.right),
        f64::from(area.bottom),
    )
}

#[derive(Clone, Copy, PartialEq)]
struct PaintColor(AbsoluteColor);

impl PaintColor {
    fn alpha(self) -> f32 {
        self.0.alpha
    }

    fn multiply_alpha(self, factor: f32) -> Self {
        let mut color = self.0;
        color.alpha *= factor;
        Self(color)
    }

    #[allow(clippy::cast_possible_truncation, clippy::cast_sign_loss)]
    fn in_space(self, space: ColorSpace) -> AlphaColor<Srgb> {
        let [red, green, blue, alpha] = self
            .0
            .to_color_space(space)
            .raw_components()
            .map(|value| (value.clamp(0.0, 1.0) * 255.0).round() as u8);
        AlphaColor::from_rgba8(red, green, blue, alpha)
    }
}

fn srgb(color: &AbsoluteColor) -> PaintColor {
    PaintColor(*color)
}

#[allow(clippy::cast_possible_truncation)]
fn radii(style: &ComputedValues, area: Rect) -> RoundedRectRadii {
    let border = style.get_border();
    let (width, height) = (area.width() as f32, area.height() as f32);
    let corner = |radius: &style::values::computed::BorderCornerRadius| {
        let x = radius
            .0
            .width
            .0
            .resolve(style::values::computed::Length::new(width))
            .px();
        let y = radius
            .0
            .height
            .0
            .resolve(style::values::computed::Length::new(height))
            .px();
        f64::from(x.min(y).max(0.0))
    };
    let mut radii = RoundedRectRadii::new(
        corner(&border.border_top_left_radius),
        corner(&border.border_top_right_radius),
        corner(&border.border_bottom_right_radius),
        corner(&border.border_bottom_left_radius),
    );
    let scale = [
        area.width() / (radii.top_left + radii.top_right),
        area.width() / (radii.bottom_left + radii.bottom_right),
        area.height() / (radii.top_left + radii.bottom_left),
        area.height() / (radii.top_right + radii.bottom_right),
    ]
    .into_iter()
    .filter(|value| value.is_finite())
    .fold(1.0_f64, f64::min);
    if scale < 1.0 {
        radii = RoundedRectRadii::new(
            radii.top_left * scale,
            radii.top_right * scale,
            radii.bottom_right * scale,
            radii.bottom_left * scale,
        );
    }
    radii
}

pub(super) fn outside_border_radius(item: &LayoutBox, x: f32, y: f32) -> bool {
    let area = Rect::new(
        f64::from(item.origin.x),
        f64::from(item.origin.y),
        f64::from(item.origin.x + item.layout.size.width),
        f64::from(item.origin.y + item.layout.size.height),
    );
    let radii = radii(&item.style, area);
    is_rounded(&radii)
        && !RoundedRect::from_rect(area, radii).contains(Point::new(f64::from(x), f64::from(y)))
}

fn is_rounded(radii: &RoundedRectRadii) -> bool {
    radii.top_left > 0.0
        || radii.top_right > 0.0
        || radii.bottom_right > 0.0
        || radii.bottom_left > 0.0
}

fn shape_path(area: Rect, radii: RoundedRectRadii) -> BezPath {
    if is_rounded(&radii) {
        RoundedRect::from_rect(area, radii).to_path(0.1)
    } else {
        area.to_path(0.1)
    }
}

fn inset_radii(
    radii: RoundedRectRadii,
    top: f64,
    right: f64,
    bottom: f64,
    left: f64,
) -> RoundedRectRadii {
    RoundedRectRadii::new(
        (radii.top_left - left.max(top)).max(0.0),
        (radii.top_right - right.max(top)).max(0.0),
        (radii.bottom_right - right.max(bottom)).max(0.0),
        (radii.bottom_left - left.max(bottom)).max(0.0),
    )
}

fn svg_fraction(text: &str) -> Option<f64> {
    let text = text.trim();
    match text.strip_suffix('%') {
        Some(percent) => percent
            .trim()
            .parse::<f64>()
            .ok()
            .map(|value| value / 100.0),
        None => text.parse::<f64>().ok(),
    }
    .filter(|value| value.is_finite())
}

fn svg_attributes(tree: &Tree, element: NodeId) -> HashMap<String, String> {
    let mut map = HashMap::new();
    if let Some(record) = tree.element(element) {
        for attribute in &record.attributes {
            if attribute.name.ns == ns!() {
                map.insert(
                    attribute.name.local.to_string(),
                    attribute.value.as_str().to_owned(),
                );
            }
        }
        if let Some(href) = record
            .attributes
            .iter()
            .find(|attribute| attribute.name.ns == ns!(xlink) && &*attribute.name.local == "href")
        {
            map.entry("href".to_owned())
                .or_insert_with(|| href.value.as_str().to_owned());
        }
    }
    map
}

fn fill_rule(svg: &style::properties::style_structs::InheritedSVG) -> Fill {
    if svg.fill_rule == style::values::generics::basic_shape::FillRule::Evenodd {
        Fill::EvenOdd
    } else {
        Fill::NonZero
    }
}

struct Painter<'a> {
    tree: &'a Tree,
    document: NodeId,
    layout: &'a DocumentLayout,
    root: usize,
    items: Vec<Item>,
    missing: Vec<String>,
    canvases: Vec<NodeId>,
    propagated: Option<usize>,
    references: Vec<NodeId>,
}

impl<'a> Painter<'a> {
    fn css_image(&self, url: &str) -> Option<&'a Option<(Bitmap, bool)>> {
        self.tree
            .drawables
            .css_images
            .get(&(self.document, url.to_owned()))
    }

    fn scroll_offset(&self, index: usize) -> (f64, f64) {
        let item = &self.layout.boxes[index];
        let document = self.tree.owner_document(item.element);
        if !self.tree.is_element_scroller(self.layout, document, index) {
            return (0.0, 0.0);
        }
        self.tree
            .store
            .scroll_positions
            .get(&item.element)
            .map_or((0.0, 0.0), |&([x, y], _)| (f64::from(x), f64::from(y)))
    }

    fn children(&self, index: usize, transform: Affine) -> Vec<(usize, Affine)> {
        let layout = self.layout;
        let item = &layout.boxes[index];
        let document = self.tree.owner_document(item.element);
        let (x, y) = self.scroll_offset(index);
        let (x, y) = if item.parent.is_none() {
            self.tree
                .document_element(document)
                .and_then(|html| self.tree.store.scroll_positions.get(&html))
                .map_or((0.0, 0.0), |&([x, y], _)| (f64::from(x), f64::from(y)))
        } else {
            (x, y)
        };
        let fixed_root = item.parent.is_none()
            && !stylo_taffy::TaffyStyloStyle::new(&*item.style, item.flags)
                .is_containing_block()
                .fixed;
        paint_children(layout, index)
            .map(|child| {
                let stuck = self.tree.sticky_offset(layout, document, child);
                let fixed = fixed_root
                    && layout.boxes[child].style.get_box().position
                        == style::computed_values::position::T::Fixed;
                let (x, y) = if fixed { (0.0, 0.0) } else { (x, y) };
                (
                    child,
                    transform * Affine::translate((f64::from(stuck.x) - x, f64::from(stuck.y) - y)),
                )
            })
            .collect()
    }

    fn clip_chain(
        &self,
        ancestor: usize,
        context: usize,
        document: NodeId,
        memo: &mut HashMap<usize, (Option<Rect>, (f64, f64))>,
    ) -> (Option<Rect>, (f64, f64)) {
        if let Some(&cached) = memo.get(&ancestor) {
            return cached;
        }
        let (mut clip, (x, y)) = if ancestor == context || ancestor == self.root {
            (None, (0.0, 0.0))
        } else if let Some(parent) = self.layout.boxes[ancestor].parent {
            self.clip_chain(parent, context, document, memo)
        } else {
            (None, (0.0, 0.0))
        };
        let item = &self.layout.boxes[ancestor];
        let clips = overflow_clips(self.tree, self.layout, document, ancestor);
        if clips.x || clips.y {
            let port = rect(padding_box(item)) - kurbo::Vec2::new(x, y);
            let area = Rect::new(
                if clips.x { port.x0 } else { -UNCLIPPED },
                if clips.y { port.y0 } else { -UNCLIPPED },
                if clips.x { port.x1 } else { UNCLIPPED },
                if clips.y { port.y1 } else { UNCLIPPED },
            );
            clip = Some(clip.map_or(area, |inner| inner.intersect(area)));
        }
        let (left, top) = self.scroll_offset(ancestor);
        let result = (clip, (x + left, y + top));
        memo.insert(ancestor, result);
        result
    }

    fn clip_of(
        &self,
        index: usize,
        context: usize,
        memo: &mut HashMap<usize, (Option<Rect>, (f64, f64))>,
    ) -> Option<Rect> {
        let ancestor = self.layout.boxes[index].parent?;
        let document = self.tree.owner_document(self.layout.boxes[index].element);
        self.clip_chain(ancestor, context, document, memo).0
    }

    fn clipped(
        &mut self,
        index: usize,
        context: usize,
        transform: Affine,
        clip_memo: &mut HashMap<usize, (Option<Rect>, (f64, f64))>,
        paint: impl FnOnce(&mut Self),
    ) {
        let clip = if index == context {
            None
        } else {
            self.clip_of(index, context, clip_memo)
        };
        if let Some(clip) = clip {
            self.items.push(Item::Push {
                transform,
                clip: Some(clip.to_path(0.1)),
                alpha: 1.0,
            });
            paint(self);
            self.items.push(Item::Pop);
        } else {
            paint(self);
        }
    }

    fn context(&mut self, index: usize, transform: Affine) {
        ensure_sufficient_stack(|| self.stacking_context(index, transform));
    }

    fn stacking_context(&mut self, index: usize, transform: Affine) {
        let layout = self.layout;
        let item = &layout.boxes[index];
        let transform = box_transform(item).map_or(transform, |own| transform * affine(&own));
        let opacity = item.style.get_effects().opacity;
        if opacity <= 0.0 {
            return;
        }
        let layered = opacity < 1.0;
        if layered {
            self.items.push(Item::Push {
                transform,
                clip: None,
                alpha: opacity,
            });
        }
        let masked = self.push_mask(index, transform);
        let order = stacking_order(layout, self.children(index, transform), |child, &moved| {
            self.children(child, moved)
        });
        for &(child, moved) in &order.nested {
            let child_box = &layout.boxes[child];
            self.items.push(Item::Nested {
                transform: moved,
                origin: Point::new(f64::from(child_box.origin.x), f64::from(child_box.origin.y)),
                element: child_box.element.get(),
            });
        }
        let mut clip_memo = HashMap::new();
        self.decorations(index, transform);
        for &(child, moved) in &order.negative {
            self.clipped(child, index, transform, &mut clip_memo, |painter| {
                painter.context(child, moved);
            });
        }
        self.content(index, transform);
        self.flow(index, transform, &order.flows[0], &mut clip_memo);
        for &(child, moved, flow) in &order.positioned {
            match flow {
                Some(flow) => {
                    self.flow(index, transform, &[(child, moved)], &mut clip_memo);
                    self.flow(index, transform, &order.flows[flow], &mut clip_memo);
                }
                None => self.clipped(child, index, transform, &mut clip_memo, |painter| {
                    painter.context(child, moved);
                }),
            }
        }
        for &(child, moved) in &order.positive {
            self.clipped(child, index, transform, &mut clip_memo, |painter| {
                painter.context(child, moved);
            });
        }
        if masked {
            self.items.push(Item::Pop);
        }
        if layered {
            self.items.push(Item::Pop);
        }
    }

    fn flow(
        &mut self,
        context: usize,
        transform: Affine,
        boxes: &[(usize, Affine)],
        clip_memo: &mut HashMap<usize, (Option<Rect>, (f64, f64))>,
    ) {
        for &(child, moved) in boxes {
            self.clipped(child, context, transform, clip_memo, |painter| {
                painter.decorations(child, moved);
                painter.content(child, moved);
            });
        }
    }

    fn push_mask(&mut self, index: usize, transform: Affine) -> bool {
        let item = &self.layout.boxes[index];
        let Some(url) = item
            .style
            .get_svg()
            .mask_image
            .0
            .iter()
            .find_map(|image| match image {
                StyloImage::Url(url) => Some(url.url().map(|url| url.as_str().to_owned())),
                _ => None,
            })
        else {
            return false;
        };
        let image = match url.as_ref().map(|url| (url, self.css_image(url))) {
            Some((_, Some(Some((image, true))))) => Some(image.pixmap.clone()),
            Some((url, None)) => {
                self.missing.push(url.clone());
                None
            }
            _ => None,
        };
        let area = rect(border_box(item));
        let tile = image.as_ref().map_or(area, |image| {
            Rect::new(
                area.x0,
                area.y0,
                area.x0 + f64::from(image.width()),
                area.y0 + f64::from(image.height()),
            )
        });
        self.items.push(Item::PushMask {
            transform,
            area,
            tile,
            image,
        });
        true
    }

    fn fill(&mut self, transform: Affine, path: BezPath, rule: Fill, color: PaintColor) {
        if color.alpha() > 0.0 {
            self.items.push(Item::Fill {
                transform,
                path,
                rule,
                color,
            });
        }
    }

    #[allow(clippy::too_many_lines)]
    fn decorations(&mut self, index: usize, transform: Affine) {
        let item = &self.layout.boxes[index];
        let style = &item.style;
        if style.get_inherited_box().visibility != Visibility::Visible {
            return;
        }
        let outer = rect(border_box(item));
        if outer.width() <= 0.0 && outer.height() <= 0.0 {
            return;
        }
        let corners = radii(style, outer);
        let background = style.get_background();
        let color = srgb(&style.resolve_color(&background.background_color));
        if self.propagated != Some(index) {
            self.fill(transform, shape_path(outer, corners), Fill::NonZero, color);
        }
        let images: Vec<String> = background
            .background_image
            .0
            .iter()
            .filter_map(|image| match image {
                StyloImage::Url(url) => url.url().map(|url| url.as_str().to_owned()),
                _ => None,
            })
            .collect();
        for url in images.iter().rev() {
            match self.css_image(url) {
                Some(Some((image, true))) => {
                    let image = image.clone();
                    let origin = rect(padding_box(item));
                    let tile = Rect::new(
                        origin.x0,
                        origin.y0,
                        origin.x0 + f64::from(image.pixmap.width()),
                        origin.y0 + f64::from(image.pixmap.height()),
                    );
                    self.items.push(Item::Push {
                        transform,
                        clip: Some(shape_path(outer, corners)),
                        alpha: 1.0,
                    });
                    self.items.push(Item::Image {
                        transform,
                        rect: tile,
                        image,
                        extend: Some(outer),
                    });
                    self.items.push(Item::Pop);
                }
                Some(_) => {}
                None => self.missing.push(url.clone()),
            }
        }
        let border = item.layout.border;
        let widths = [border.top, border.right, border.bottom, border.left].map(f64::from);
        if widths.iter().all(|width| *width <= 0.0) {
            return;
        }
        let sides = style.get_border();
        let colors = [
            &sides.border_top_color,
            &sides.border_right_color,
            &sides.border_bottom_color,
            &sides.border_left_color,
        ]
        .map(|color| srgb(&style.resolve_color(color)));
        let styles = [
            sides.border_top_style,
            sides.border_right_style,
            sides.border_bottom_style,
            sides.border_left_style,
        ];
        let visible = |side: usize| {
            widths[side] > 0.0 && !matches!(styles[side], BorderStyle::None | BorderStyle::Hidden)
        };
        let inner = Rect::new(
            outer.x0 + widths[3],
            outer.y0 + widths[0],
            outer.x1 - widths[1],
            outer.y1 - widths[2],
        );
        let inner_radii = inset_radii(corners, widths[0], widths[1], widths[2], widths[3]);
        let uniform = (0..4).all(|side| visible(side) && colors[side] == colors[0]);
        if uniform || is_rounded(&corners) {
            if uniform {
                let mut path = shape_path(outer, corners);
                if inner.width() > 0.0 && inner.height() > 0.0 {
                    path.extend(shape_path(inner, inner_radii));
                }
                self.fill(transform, path, Fill::EvenOdd, colors[0]);
                return;
            }
            let mut ring = shape_path(outer, corners);
            if inner.width() > 0.0 && inner.height() > 0.0 {
                ring.extend(shape_path(inner, inner_radii));
            }
            self.items.push(Item::Push {
                transform,
                clip: Some(ring),
                alpha: 1.0,
            });
            self.sides(transform, outer, inner, &colors, &visible);
            self.items.push(Item::Pop);
            return;
        }
        self.sides(transform, outer, inner, &colors, &visible);
    }

    fn sides(
        &mut self,
        transform: Affine,
        outer: Rect,
        inner: Rect,
        colors: &[PaintColor; 4],
        visible: &impl Fn(usize) -> bool,
    ) {
        let corners = [
            ((outer.x0, outer.y0), (inner.x0, inner.y0)),
            ((outer.x1, outer.y0), (inner.x1, inner.y0)),
            ((outer.x1, outer.y1), (inner.x1, inner.y1)),
            ((outer.x0, outer.y1), (inner.x0, inner.y1)),
        ];
        for side in 0..4 {
            if !visible(side) {
                continue;
            }
            let (a_outer, a_inner) = corners[side];
            let (b_outer, b_inner) = corners[(side + 1) % 4];
            let mut path = BezPath::new();
            path.move_to(a_outer);
            path.line_to(b_outer);
            path.line_to(b_inner);
            path.line_to(a_inner);
            path.close_path();
            self.fill(transform, path, Fill::NonZero, colors[side]);
        }
    }

    fn text_color(&self, brush: u32, index: usize, offset: usize) -> Option<(PaintColor, bool)> {
        let node = NodeId::new(brush)?;
        let layout = self.layout;
        let owner = &layout.boxes[index];
        let generated = layout
            .generated_text
            .get(&index)
            .and_then(|runs| runs.iter().find(|(range, _)| range.contains(&offset)))
            .and_then(|&(_, which)| layout.generated_styles.get(&node)?[which].as_ref());
        let style = if self.tree.node_type(node) == NodeType::Text {
            let parent = self.tree.parent(node)?;
            let element = if self.tree.node_type(parent) == NodeType::Element {
                parent
            } else {
                self.tree.shadow_host(parent)?
            };
            layout.styles.get(&element)?.clone()
        } else if let Some((style, _)) = generated {
            style.clone()
        } else if node == owner.element {
            owner.style.clone()
        } else {
            layout.styles.get(&node)?.clone()
        };
        let visible = style.get_inherited_box().visibility == Visibility::Visible;
        Some((srgb(&style.get_inherited_text().color), visible))
    }

    fn content(&mut self, index: usize, transform: Affine) {
        let item = &self.layout.boxes[index];
        match item.kind {
            Kind::Replaced => self.replaced(index, transform),
            _ => self.text(index, transform),
        }
    }

    #[allow(clippy::too_many_lines)]
    fn text(&mut self, index: usize, transform: Affine) {
        let item = &self.layout.boxes[index];
        let Some(text) = item.text.as_deref() else {
            return;
        };
        if item.style.writing_mode.is_vertical() {
            return;
        }
        let area = content_box(item);
        let (left, top) = (area.left, area.top);
        let first_line = self.first_line_style_of(index, PseudoElement::FirstLine, None);
        let mut first_letter =
            self.first_line_style_of(index, PseudoElement::FirstLetter, first_line.as_deref());
        for (number, line) in text.lines().enumerate() {
            let line_style = first_line.as_ref().filter(|_| number == 0);
            if let Some(style) = line_style {
                let background =
                    srgb(&style.resolve_color(&style.get_background().background_color));
                let extent = line
                    .items()
                    .filter_map(|entry| match entry {
                        PositionedLayoutItem::GlyphRun(run) => {
                            let (ascent, descent) = caret::content_area(run.run().font_metrics());
                            let [x, y, width, height] = text_rect(
                                item,
                                run.offset(),
                                run.baseline() - ascent,
                                run.advance(),
                                ascent + descent,
                            );
                            Some(Rect::new(
                                f64::from(x),
                                f64::from(y),
                                f64::from(x + width),
                                f64::from(y + height),
                            ))
                        }
                        PositionedLayoutItem::InlineBox(_) => None,
                    })
                    .reduce(|a, b| a.union(b));
                if let Some(extent) = extent {
                    self.fill(transform, extent.to_path(0.1), Fill::NonZero, background);
                }
            }
            for entry in line.items() {
                let PositionedLayoutItem::GlyphRun(run) = entry else {
                    continue;
                };
                let offset = run
                    .run()
                    .clusters()
                    .find(|cluster| cluster.style_index() == run.style_index())
                    .map_or(0, |cluster| cluster.text_range().start);
                let Some((mut color, visible)) = self.text_color(run.style().brush, index, offset)
                else {
                    continue;
                };
                if !visible {
                    continue;
                }
                if let Some(style) = line_style
                    && NodeId::new(run.style().brush)
                        .filter(|&node| self.tree.node_type(node) == NodeType::Text)
                        .and_then(|node| self.tree.parent(node))
                        .is_some_and(|parent| parent == item.element)
                {
                    color = srgb(&style.get_inherited_text().color);
                }
                let mut glyphs: Vec<Glyph> = run
                    .positioned_glyphs()
                    .map(|glyph| Glyph {
                        id: glyph.id,
                        x: left + glyph.x,
                        y: top + glyph.y,
                    })
                    .collect();
                let font_run = run.run();
                if let Some(style) = first_letter.take()
                    && !glyphs.is_empty()
                {
                    let letter = glyphs.remove(0);
                    let advance = run
                        .positioned_glyphs()
                        .next()
                        .map_or(0.0, |glyph| glyph.advance);
                    let (ascent, descent) = caret::content_area(font_run.font_metrics());
                    let [x, y, width, height] = text_rect(
                        item,
                        letter.x - left,
                        run.baseline() - ascent,
                        advance,
                        ascent + descent,
                    );
                    let background =
                        srgb(&style.resolve_color(&style.get_background().background_color));
                    self.fill(
                        transform,
                        Rect::new(
                            f64::from(x),
                            f64::from(y),
                            f64::from(x + width),
                            f64::from(y + height),
                        )
                        .to_path(0.1),
                        Fill::NonZero,
                        background,
                    );
                    let letter_color = srgb(&style.get_inherited_text().color);
                    if letter_color.alpha() > 0.0 {
                        self.items.push(Item::Glyphs {
                            transform,
                            font: font_run.font().clone(),
                            size: font_run.font_size(),
                            coords: font_run
                                .normalized_coords()
                                .iter()
                                .map(|coord| coord.to_bits())
                                .collect(),
                            glyphs: vec![letter],
                            color: letter_color,
                        });
                    }
                }
                if glyphs.is_empty() || color.alpha() <= 0.0 {
                    continue;
                }
                self.items.push(Item::Glyphs {
                    transform,
                    font: font_run.font().clone(),
                    size: font_run.font_size(),
                    coords: font_run
                        .normalized_coords()
                        .iter()
                        .map(|coord| coord.to_bits())
                        .collect(),
                    glyphs,
                    color,
                });
            }
        }
    }

    fn svg(&mut self, root: NodeId, area: Rect, transform: Affine) {
        let attributes = svg_attributes(self.tree, root);
        let view_box = attributes
            .get("viewBox")
            .and_then(|text| crate::canvas::svg::view_box(text));
        let (base, viewport) = match view_box {
            Some(view_box) => (
                crate::canvas::svg::view_box_transform(view_box, area),
                (view_box.width(), view_box.height()),
            ),
            None => (
                Affine::translate((area.x0, area.y0)),
                (area.width(), area.height()),
            ),
        };
        self.items.push(Item::Push {
            transform,
            clip: Some(area.to_path(0.1)),
            alpha: 1.0,
        });
        self.svg_children(root, transform * base, viewport);
        self.items.push(Item::Pop);
    }

    fn svg_children(&mut self, parent: NodeId, transform: Affine, viewport: (f64, f64)) {
        if self.references.len() > 64 {
            return;
        }
        self.references.push(parent);
        let children: Vec<NodeId> = self.tree.children(parent).collect();
        for child in children {
            self.svg_element(child, transform, viewport);
        }
        self.references.pop();
    }

    fn svg_element(&mut self, child: NodeId, transform: Affine, viewport: (f64, f64)) {
        let tree = self.tree;
        let Some(record) = tree.element(child) else {
            return;
        };
        if record.name.ns != ns!(svg) {
            return;
        }
        let Some(style) = self.layout.styles.get(&child).cloned() else {
            return;
        };
        if style.get_box().display.is_none() {
            return;
        }
        let name = record.name.local.to_string();
        if crate::canvas::svg::HIDDEN.contains(&name.as_str()) {
            return;
        }
        let attributes = svg_attributes(tree, child);
        let local = transform
            * attributes
                .get("transform")
                .map_or(Affine::IDENTITY, |text| crate::canvas::svg::transform(text));
        let opacity = style.get_effects().opacity;
        if opacity <= 0.0 {
            return;
        }
        if opacity < 1.0 {
            self.items.push(Item::Push {
                transform: local,
                clip: None,
                alpha: opacity,
            });
        }
        let value = |key: &str, basis: f64| {
            crate::canvas::svg::length(attributes.get(key), basis).unwrap_or(0.0)
        };
        match name.as_str() {
            "g" | "a" | "switch" => self.svg_children(child, local, viewport),
            "svg" => {
                let offset = Affine::translate((value("x", viewport.0), value("y", viewport.1)));
                self.svg_children(child, local * offset, viewport);
            }
            "use" => {
                let offset = Affine::translate((value("x", viewport.0), value("y", viewport.1)));
                self.references.push(child);
                if self.references.len() < 16
                    && let Some(target) = attributes
                        .get("href")
                        .and_then(|href| self.svg_reference(child, href))
                    && !self.references.contains(&target)
                {
                    self.svg_element(target, local * offset, viewport);
                }
                self.references.pop();
            }
            "image" => {
                if style.get_inherited_box().visibility == Visibility::Visible
                    && let Some(&(handle, true)) = tree.drawables.images.get(&child)
                    && let Some(bitmap) = tree.canvases.shared.image(handle)
                {
                    let x = value("x", viewport.0);
                    let y = value("y", viewport.1);
                    let width = attributes
                        .get("width")
                        .map_or(f64::from(bitmap.pixmap.width()), |_| {
                            value("width", viewport.0)
                        });
                    let height = attributes
                        .get("height")
                        .map_or(f64::from(bitmap.pixmap.height()), |_| {
                            value("height", viewport.1)
                        });
                    self.items.push(Item::Image {
                        transform: local,
                        rect: Rect::new(x, y, x + width, y + height),
                        image: bitmap.clone(),
                        extend: None,
                    });
                }
            }
            _ => {
                if style.get_inherited_box().visibility == Visibility::Visible
                    && let Some(path) = crate::canvas::svg::shape(&name, &attributes, viewport)
                {
                    self.svg_shape(child, &style, &path, local, viewport);
                }
            }
        }
        if opacity < 1.0 {
            self.items.push(Item::Pop);
        }
    }

    fn svg_pattern(
        &mut self,
        from: NodeId,
        url: &str,
        bounds: Rect,
        viewport: (f64, f64),
    ) -> Option<(Rect, Vec<Item>)> {
        let tree = self.tree;
        let element = self.svg_reference(from, url)?;
        if self.references.len() > 16 || self.references.contains(&element) {
            return None;
        }
        let root = self.layout.boxes[self.root].element;
        if !tree
            .inclusive_ancestors(element)
            .any(|ancestor| ancestor == root)
            || !tree.element(element).is_some_and(|record| {
                record.name.ns == ns!(svg) && &*record.name.local == "pattern"
            })
        {
            return None;
        }
        let attributes = svg_attributes(tree, element);
        let user_space = attributes
            .get("patternUnits")
            .is_some_and(|units| units == "userSpaceOnUse");
        let value = |key: &str, basis: f64, origin: f64| -> f64 {
            if user_space {
                crate::canvas::svg::length(attributes.get(key), basis).unwrap_or(0.0)
            } else {
                origin
                    + attributes
                        .get(key)
                        .and_then(|text| svg_fraction(text))
                        .unwrap_or(0.0)
                        * basis
            }
        };
        let (width_basis, height_basis) = if user_space {
            viewport
        } else {
            (bounds.width(), bounds.height())
        };
        let (x_origin, y_origin) = if user_space {
            (0.0, 0.0)
        } else {
            (bounds.x0, bounds.y0)
        };
        let x = value("x", width_basis, x_origin);
        let y = value("y", height_basis, y_origin);
        let width = value("width", width_basis, 0.0);
        let height = value("height", height_basis, 0.0);
        if width <= 0.0 || height <= 0.0 {
            return None;
        }
        let view_box = attributes
            .get("viewBox")
            .and_then(|text| crate::canvas::svg::view_box(text));
        let content = Affine::translate((x, y))
            * match view_box {
                Some(view_box) => crate::canvas::svg::view_box_transform(
                    view_box,
                    Rect::new(0.0, 0.0, width, height),
                ),
                None if attributes
                    .get("patternContentUnits")
                    .is_some_and(|units| units == "objectBoundingBox") =>
                {
                    Affine::scale_non_uniform(bounds.width(), bounds.height())
                }
                None => Affine::IDENTITY,
            };
        let saved = std::mem::take(&mut self.items);
        self.svg_children(element, content, viewport);
        let items = std::mem::replace(&mut self.items, saved);
        Some((Rect::new(x, y, x + width, y + height), items))
    }

    fn svg_reference(&self, from: NodeId, reference: &str) -> Option<NodeId> {
        let (document, id) = reference.split_once('#')?;
        if !document.is_empty() && !document.starts_with("about:") && !document.contains("://") {
            return None;
        }
        let tree = self.tree;
        let root = tree.root(from);
        tree.element_by_id(root, id)
            .or_else(|| tree.element_by_id(tree.owner_document(from), id))
    }

    fn svg_stops(&self, element: NodeId) -> Vec<vello_cpu::peniko::ColorStop> {
        use vello_cpu::peniko::ColorStop;
        let tree = self.tree;
        let mut stops = Vec::new();
        for stop in tree.children(element) {
            if !tree
                .element(stop)
                .is_some_and(|record| record.name.ns == ns!(svg) && &*record.name.local == "stop")
            {
                continue;
            }
            let Some(style) = self.layout.styles.get(&stop) else {
                continue;
            };
            let stop_attributes = svg_attributes(tree, stop);
            #[allow(clippy::cast_possible_truncation)]
            let offset = stop_attributes
                .get("offset")
                .and_then(|text| svg_fraction(text))
                .unwrap_or(0.0)
                .clamp(0.0, 1.0) as f32;
            let offset = stops
                .last()
                .map_or(offset, |last: &ColorStop| offset.max(last.offset));
            let svg = style.get_svg();
            let color = srgb(&style.resolve_color(&svg.stop_color))
                .multiply_alpha(svg.stop_opacity.clamp(0.0, 1.0));
            stops.push(ColorStop {
                offset,
                color: vello_cpu::color::DynamicColor::from_alpha_color(
                    color.in_space(ColorSpace::Srgb),
                ),
            });
        }
        stops
    }

    fn svg_gradient(
        &self,
        from: NodeId,
        url: &str,
        bounds: Rect,
    ) -> Option<(vello_cpu::peniko::Gradient, Affine)> {
        use vello_cpu::peniko::{ColorStops, Gradient};
        let tree = self.tree;
        let element = self.svg_reference(from, url)?;
        let root = self.layout.boxes[self.root].element;
        if !tree
            .inclusive_ancestors(element)
            .any(|ancestor| ancestor == root)
        {
            return None;
        }
        let record = tree.element(element)?;
        if record.name.ns != ns!(svg) {
            return None;
        }
        let attributes = svg_attributes(tree, element);
        let user_space = attributes
            .get("gradientUnits")
            .is_some_and(|units| units == "userSpaceOnUse");
        let fraction = |key: &str, fallback: f64| -> f64 {
            let text = attributes.get(key);
            if user_space {
                crate::canvas::svg::length(text, 1.0).unwrap_or(fallback)
            } else {
                text.and_then(|text| svg_fraction(text)).unwrap_or(fallback)
            }
        };
        let gradient = match &*record.name.local {
            "linearGradient" => Gradient::new_linear(
                (fraction("x1", 0.0), fraction("y1", 0.0)),
                (fraction("x2", 1.0), fraction("y2", 0.0)),
            ),
            "radialGradient" => {
                let center = (fraction("cx", 0.5), fraction("cy", 0.5));
                let focus = (
                    attributes
                        .get("fx")
                        .map_or(center.0, |_| fraction("fx", center.0)),
                    attributes
                        .get("fy")
                        .map_or(center.1, |_| fraction("fy", center.1)),
                );
                #[allow(clippy::cast_possible_truncation)]
                Gradient::new_two_point_radial(focus, 0.0, center, fraction("r", 0.5) as f32)
            }
            _ => return None,
        };
        let stops = self.svg_stops(element);
        if stops.is_empty() {
            return None;
        }
        let mut gradient = gradient.with_extend(Extend::Pad);
        gradient.stops = ColorStops::from(stops.as_slice());
        let units = if user_space {
            Affine::IDENTITY
        } else {
            Affine::new([
                bounds.width(),
                0.0,
                0.0,
                bounds.height(),
                bounds.x0,
                bounds.y0,
            ])
        };
        let own = attributes
            .get("gradientTransform")
            .map_or(Affine::IDENTITY, |text| crate::canvas::svg::transform(text));
        Some((gradient, units * own))
    }

    #[allow(clippy::cast_possible_truncation)]
    #[allow(clippy::too_many_arguments)]
    fn svg_shape(
        &mut self,
        element: NodeId,
        style: &ComputedValues,
        path: &BezPath,
        transform: Affine,
        viewport: (f64, f64),
    ) {
        use style::values::generics::svg::{SVGLength, SVGOpacity, SVGPaintKind};
        let svg = style.get_inherited_svg();
        let opacity = |value: &style::values::computed::SVGOpacity| match value {
            SVGOpacity::Opacity(value) => value.clamp(0.0, 1.0),
            _ => 1.0,
        };
        if let SVGPaintKind::PaintServer(url) = &svg.fill.kind
            && let Some(url) = url.url()
            && let Some((tile, items)) =
                self.svg_pattern(element, url.as_str(), path.bounding_box(), viewport)
        {
            self.items.push(Item::Pattern {
                transform,
                path: path.clone(),
                rule: fill_rule(svg),
                tile,
                items,
            });
        }
        if let SVGPaintKind::PaintServer(url) = &svg.fill.kind
            && let Some(url) = url.url()
            && let Some((gradient, paint)) =
                self.svg_gradient(element, url.as_str(), path.bounding_box())
        {
            self.items.push(Item::Gradient {
                transform,
                path: path.clone(),
                rule: fill_rule(svg),
                gradient,
                paint,
                alpha: opacity(&svg.fill_opacity),
            });
        }
        if let SVGPaintKind::Color(color) = &svg.fill.kind {
            let mut color = srgb(&style.resolve_color(color));
            color = color.multiply_alpha(opacity(&svg.fill_opacity));
            self.fill(transform, path.clone(), fill_rule(svg), color);
        }
        if let SVGPaintKind::Color(color) = &svg.stroke.kind {
            let width = match &svg.stroke_width {
                SVGLength::LengthPercentage(length) => f64::from(
                    length
                        .0
                        .resolve(style::values::computed::Length::new(
                            (viewport.0.hypot(viewport.1) / std::f64::consts::SQRT_2) as f32,
                        ))
                        .px(),
                ),
                SVGLength::ContextValue => 1.0,
            };
            if width > 0.0 {
                let color =
                    srgb(&style.resolve_color(color)).multiply_alpha(opacity(&svg.stroke_opacity));
                let outline = vello_cpu::kurbo::stroke(
                    path.iter(),
                    &vello_cpu::kurbo::Stroke::new(width),
                    &vello_cpu::kurbo::StrokeOpts::default(),
                    0.1,
                );
                self.fill(transform, outline, Fill::NonZero, color);
            }
        }
    }

    fn first_line_style_of(
        &self,
        index: usize,
        pseudo: PseudoElement,
        parent: Option<&ComputedValues>,
    ) -> Option<style::servo_arc::Arc<ComputedValues>> {
        let layout = self.layout;
        let item = &layout.boxes[index];
        let element = item.element;
        let &principal = layout.principal.get(&element)?;
        if principal != index && layout.boxes[principal].children.first() != Some(&index) {
            return None;
        }
        let primary = layout.styles.get(&element)?;
        self.tree
            .unanimated_pseudo_style(element, pseudo, parent.unwrap_or(primary))
    }

    fn frame(
        &mut self,
        document: NodeId,
        layout: &'a DocumentLayout,
        root: usize,
        transform: Affine,
        area: Rect,
    ) {
        self.items.push(Item::Push {
            transform,
            clip: Some(area.to_path(0.1)),
            alpha: 1.0,
        });
        let transparent = |index: usize| {
            let style = &layout.boxes[index].style;
            style
                .resolve_color(&style.get_background().background_color)
                .is_transparent()
        };
        let propagated = if transparent(root) {
            self.tree
                .body(document)
                .and_then(|body| layout.principal.get(&body).copied())
                .filter(|&body| layout.boxes[body].parent == Some(root))
        } else {
            Some(root)
        };
        if let Some(source) = propagated {
            let style = &layout.boxes[source].style;
            let color = srgb(&style.resolve_color(&style.get_background().background_color));
            self.fill(transform, area.to_path(0.1), Fill::NonZero, color);
        }
        let mut nested = Painter {
            tree: self.tree,
            document: self.document,
            layout,
            root,
            items: std::mem::take(&mut self.items),
            missing: std::mem::take(&mut self.missing),
            canvases: std::mem::take(&mut self.canvases),
            propagated,
            references: Vec::new(),
        };
        nested.context(root, transform * Affine::translate((area.x0, area.y0)));
        self.items = nested.items;
        self.missing = nested.missing;
        self.canvases = nested.canvases;
        self.items.push(Item::Pop);
    }

    fn replaced(&mut self, index: usize, transform: Affine) {
        let item = &self.layout.boxes[index];
        if item.style.get_inherited_box().visibility != Visibility::Visible {
            return;
        }
        let area = rect(content_box(item));
        if area.width() <= 0.0 || area.height() <= 0.0 {
            return;
        }
        let element = item.element;
        let tree = self.tree;
        if tree.is_html_element(element, &local_name!("img")) {
            if let Some(&(handle, true)) = tree.drawables.images.get(&element)
                && let Some(bitmap) = tree.canvases.shared.image(handle)
            {
                self.items.push(Item::Image {
                    transform,
                    rect: area,
                    image: bitmap.clone(),
                    extend: None,
                });
            }
        } else if let Some(url) = tree.drawables.sources.get(&element) {
            match self.css_image(url) {
                Some(Some((image, true))) => self.items.push(Item::Image {
                    transform,
                    rect: area,
                    image: image.clone(),
                    extend: None,
                }),
                Some(_) => {}
                None => self.missing.push(url.clone()),
            }
        } else if tree.element(element).is_some_and(|record| {
            record.name.ns == ns!(svg) && record.name.local == local_name!("svg")
        }) {
            self.svg(element, area, transform);
        } else if tree.is_html_element(element, &local_name!("iframe")) {
            if let Some(&(document, true)) = tree.drawables.frames.get(&element)
                && let Some(layout) = tree.layouts.get(&document)
                && let Some(root) = tree
                    .document_element(document)
                    .and_then(|root| layout.principal.get(&root).copied())
            {
                self.frame(document, layout, root, transform, area);
            }
        } else if tree.is_html_element(element, &local_name!("canvas")) {
            self.items.push(Item::Canvas {
                transform,
                rect: area,
                element,
                clean: tree
                    .drawables
                    .contexts
                    .get(&element)
                    .is_none_or(|&(_, clean)| clean),
            });
            self.canvases.push(element);
        }
    }
}

fn image_paint(image: StdArc<Pixmap>, repeat: bool) -> PaintType {
    let extend = if repeat { Extend::Repeat } else { Extend::Pad };
    PaintType::Image(Image {
        image: ImageSource::Pixmap(image),
        sampler: ImageSampler {
            x_extend: extend,
            y_extend: extend,
            quality: ImageQuality::Medium,
            alpha: 1.0,
        },
    })
}

impl Snapshot {
    #[allow(clippy::cast_possible_truncation, clippy::cast_sign_loss)]
    fn rasterize(
        &self,
        canvases: &mut crate::canvas::Canvases,
        contexts: &HashMap<NodeId, (u32, bool)>,
        profile: &StdArc<crate::canvas::Profile>,
        source: Rect,
        size: (f64, f64),
    ) -> Bitmap {
        let width = size.0.ceil().clamp(1.0, MAX_RASTER_SIDE) as u16;
        let height = size.1.ceil().clamp(1.0, MAX_RASTER_SIDE) as u16;
        let scale = Affine::scale_non_uniform(
            f64::from(width) / source.width(),
            f64::from(height) / source.height(),
        ) * Affine::translate((-source.x0, -source.y0));
        let mut raster = Raster {
            canvases,
            contexts,
            profile,
            space: profile.color_space(),
        };
        let pixmap = raster.render(&self.items, scale, (width, height));
        Bitmap::new(pixmap, profile.clone())
    }
}

struct Raster<'a> {
    canvases: &'a mut crate::canvas::Canvases,
    contexts: &'a HashMap<NodeId, (u32, bool)>,
    profile: &'a StdArc<crate::canvas::Profile>,
    space: ColorSpace,
}

impl Raster<'_> {
    fn render(&mut self, items: &[Item], scale: Affine, (width, height): (u16, u16)) -> Pixmap {
        let mut render = RenderContext::new(width, height);
        let mut resources = Resources::new();
        paint_items(
            self,
            items,
            &mut render,
            &mut resources,
            scale,
            (width, height),
        );
        let mut pixmap = Pixmap::new(width, height);
        render.flush();
        render.render_with(
            &mut pixmap,
            &mut resources,
            RasterizerSettings {
                render_mode: RenderMode::OptimizeQuality,
                target_init: TargetInit::Clear(AlphaColor::TRANSPARENT),
                ..RasterizerSettings::default()
            },
        );
        pixmap
    }
}

#[allow(
    clippy::cast_possible_truncation,
    clippy::cast_sign_loss,
    clippy::too_many_lines
)]
fn paint_items(
    raster: &mut Raster<'_>,
    items: &[Item],
    render: &mut RenderContext,
    resources: &mut Resources,
    scale: Affine,
    (width, height): (u16, u16),
) {
    for item in items {
        match item {
            Item::Fill {
                transform,
                path,
                rule,
                color,
            } => {
                render.set_transform(scale * *transform);
                render.set_paint_transform(Affine::IDENTITY);
                render.set_fill_rule(*rule);
                render.set_paint(color.in_space(raster.space));
                render.fill_path(path);
            }
            Item::Image {
                transform,
                rect,
                image,
                extend,
            } => {
                let pixmap = image.pixmap_in(raster.profile);
                let mapping = Affine::translate((rect.x0, rect.y0))
                    * Affine::scale_non_uniform(
                        rect.width() / f64::from(pixmap.width().max(1)),
                        rect.height() / f64::from(pixmap.height().max(1)),
                    );
                render.set_transform(scale * *transform);
                render.set_paint_transform(mapping);
                render.set_fill_rule(Fill::NonZero);
                render.set_paint(image_paint(pixmap, extend.is_some()));
                render.fill_rect(&extend.unwrap_or(*rect));
            }
            Item::Canvas {
                transform,
                rect,
                element,
                ..
            } => {
                let Some(&(context, true)) = raster.contexts.get(element) else {
                    continue;
                };
                let Some(bitmap) = raster.canvases.snapshot(context) else {
                    continue;
                };
                let pixmap = bitmap.pixmap_in(raster.profile);
                let mapping = Affine::translate((rect.x0, rect.y0))
                    * Affine::scale_non_uniform(
                        rect.width() / f64::from(pixmap.width().max(1)),
                        rect.height() / f64::from(pixmap.height().max(1)),
                    );
                render.set_transform(scale * *transform);
                render.set_paint_transform(mapping);
                render.set_fill_rule(Fill::NonZero);
                render.set_paint(image_paint(pixmap, false));
                render.fill_rect(rect);
            }
            Item::Glyphs {
                transform,
                font,
                size,
                coords,
                glyphs,
                color,
            } => {
                render.set_transform(scale * *transform);
                render.set_paint_transform(Affine::IDENTITY);
                render.set_paint(color.in_space(raster.space));
                let _ = render
                    .glyph_run(resources, font)
                    .font_size(*size)
                    .normalized_coords(coords)
                    .hint(false)
                    .fill_glyphs(glyphs.iter().copied());
            }
            Item::Push {
                transform,
                clip,
                alpha,
            } => {
                render.set_transform(scale * *transform);
                render.set_fill_rule(Fill::NonZero);
                render.push_layer(clip.as_ref(), None, Some(*alpha), None, None);
            }
            Item::Pop => render.pop_layer(),
            Item::Pattern {
                transform,
                path,
                rule,
                tile,
                items,
            } => {
                let [a, b, c, d, _, _] = (scale * *transform).as_coeffs();
                let density = (a * d - b * c).abs().sqrt().clamp(0.1, 8.0);
                let tile_width = (tile.width() * density).ceil().clamp(1.0, 2048.0);
                let tile_height = (tile.height() * density).ceil().clamp(1.0, 2048.0);
                let pixmap = raster.render(
                    items,
                    Affine::scale_non_uniform(
                        tile_width / tile.width(),
                        tile_height / tile.height(),
                    ) * Affine::translate((-tile.x0, -tile.y0)),
                    (tile_width as u16, tile_height as u16),
                );
                render.set_transform(scale * *transform);
                render.set_paint_transform(
                    Affine::translate((tile.x0, tile.y0))
                        * Affine::scale_non_uniform(
                            tile.width() / tile_width,
                            tile.height() / tile_height,
                        ),
                );
                render.set_fill_rule(*rule);
                render.set_paint(image_paint(StdArc::new(pixmap), true));
                render.fill_path(path);
            }
            Item::Gradient {
                transform,
                path,
                rule,
                gradient,
                paint,
                alpha,
            } => {
                render.set_transform(scale * *transform);
                render.set_paint_transform(*paint);
                render.set_fill_rule(*rule);
                render.set_paint(PaintType::Gradient(gradient.clone()));
                if *alpha < 1.0 {
                    render.push_layer(None, None, Some(*alpha), None, None);
                    render.fill_path(path);
                    render.pop_layer();
                } else {
                    render.fill_path(path);
                }
            }
            Item::PushMask {
                transform,
                area,
                tile,
                image,
            } => {
                let mut layer = RenderContext::new(width, height);
                if let Some(image) = image {
                    let mapping = Affine::translate((tile.x0, tile.y0))
                        * Affine::scale_non_uniform(
                            tile.width() / f64::from(image.width().max(1)),
                            tile.height() / f64::from(image.height().max(1)),
                        );
                    layer.set_transform(scale * *transform);
                    layer.set_paint_transform(mapping);
                    layer.set_paint(image_paint(image.clone(), true));
                    layer.fill_rect(area);
                }
                let mut alpha = Pixmap::new(width, height);
                layer.flush();
                layer.render_with(
                    &mut alpha,
                    &mut Resources::new(),
                    RasterizerSettings {
                        render_mode: RenderMode::OptimizeQuality,
                        target_init: TargetInit::Clear(AlphaColor::TRANSPARENT),
                        ..RasterizerSettings::default()
                    },
                );
                render.set_transform(Affine::IDENTITY);
                render.push_layer(None, None, None, Some(Mask::new_alpha(&alpha)), None);
            }
            Item::Nested { .. } => {}
        }
    }
}

pub struct DrawnSnapshot {
    pub handle: u32,
    pub width: f32,
    pub height: f32,
    pub fingerprint: u64,
    pub canvases: Vec<NodeId>,
}

impl Tree {
    pub fn is_drawable_canvas(&self, element: NodeId) -> bool {
        self.is_html_element(element, &local_name!("canvas"))
            && crate::tree::is_drawable_content(
                self.element(element)
                    .and_then(|record| record.attribute(&ns!(), &local_name!("content"))),
            )
    }

    pub(super) fn mark_paint_roots(&self, layout: &mut DocumentLayout) {
        let candidates: Vec<usize> = layout
            .principal
            .iter()
            .filter(|&(&element, _)| is_drawable(self, element))
            .map(|(_, &index)| index)
            .collect();
        for index in candidates {
            if let Some(canvas) = drawable_canvas_of(layout, index)
                && layout.boxes[canvas].drawable.is_canvas()
            {
                let item = &mut layout.boxes[index];
                item.drawable = item.drawable.with_root();
                item.flags |= stylo_taffy::StyleFlags::SPAN_ABSOLUTE_CB
                    | stylo_taffy::StyleFlags::SPAN_FIXED_CB;
            }
        }
        for item in &mut layout.boxes {
            if item.drawable.is_canvas() {
                item.flags |= stylo_taffy::StyleFlags::SPAN_ABSOLUTE_CB
                    | stylo_taffy::StyleFlags::SPAN_FIXED_CB;
            }
        }
    }

    pub(super) fn drawable_mapping(
        &self,
        layout: &DocumentLayout,
        index: usize,
    ) -> Option<(Transform3D<f64>, NodeId)> {
        let canvas = drawable_canvas_of(layout, index)?;
        let item = &layout.boxes[index];
        let origin = content_box(&layout.boxes[canvas]);
        let placed = self
            .drawables
            .transforms
            .get(&item.element)
            .map_or_else(Transform3D::identity, |values| {
                Transform3D::from_array(*values)
            });
        Some((
            Transform3D::translation(-f64::from(item.origin.x), -f64::from(item.origin.y), 0.0)
                .then(&placed)
                .then(&Transform3D::translation(
                    f64::from(origin.left),
                    f64::from(origin.top),
                    0.0,
                )),
            layout.boxes[canvas].element,
        ))
    }

    pub(super) fn inline_drawable_mapping(
        &self,
        layout: &DocumentLayout,
        element: NodeId,
    ) -> Option<(Transform3D<f64>, NodeId)> {
        if layout.principal.contains_key(&element) || !is_drawable(self, element) {
            return None;
        }
        let &root = layout.inline_roots.get(&element)?;
        let canvas = if layout.boxes[root].kind == Kind::Replaced {
            None
        } else {
            drawable_canvas_of(layout, root)
        }?;
        if !layout.boxes[canvas].drawable.is_canvas() {
            return None;
        }
        let fragments = self.fragments(layout, element);
        let left = fragments.iter().map(|rect| rect[0]).reduce(f32::min)?;
        let top = fragments.iter().map(|rect| rect[1]).reduce(f32::min)?;
        let origin = content_box(&layout.boxes[canvas]);
        let placed = self
            .drawables
            .transforms
            .get(&element)
            .map_or_else(Transform3D::identity, |values| {
                Transform3D::from_array(*values)
            });
        Some((
            Transform3D::translation(-f64::from(left), -f64::from(top), 0.0)
                .then(&placed)
                .then(&Transform3D::translation(
                    f64::from(origin.left),
                    f64::from(origin.top),
                    0.0,
                )),
            layout.boxes[canvas].element,
        ))
    }

    fn hit_inline_drawable(
        &self,
        layout: &DocumentLayout,
        drawable: NodeId,
        x: f32,
        y: f32,
        hits: &mut Vec<NodeId>,
    ) {
        let Some((mapping, _)) = self.inline_drawable_mapping(layout, drawable) else {
            return;
        };
        let Some(point) = mapping.inverse().and_then(|inverse| {
            inverse.transform_point2d(euclid::default::Point2D::new(f64::from(x), f64::from(y)))
        }) else {
            return;
        };
        #[allow(clippy::cast_possible_truncation)]
        let (x, y) = (point.x as f32, point.y as f32);
        if self.fragments(layout, drawable).iter().any(|rect| {
            x >= rect[0] && y >= rect[1] && x < rect[0] + rect[2] && y < rect[1] + rect[3]
        }) {
            hits.push(drawable);
        }
    }

    pub(super) fn hit_drawables(
        &self,
        layout: &DocumentLayout,
        canvas: usize,
        x: f32,
        y: f32,
        hits: &mut Vec<NodeId>,
    ) {
        let element = layout.boxes[canvas].element;
        let Some(stack) = self.drawables.stacks.get(&element) else {
            return;
        };
        for &drawable in stack.iter().rev() {
            let Some(&index) = layout.principal.get(&drawable) else {
                if !self.is_inert_below(drawable, element) {
                    self.hit_inline_drawable(layout, drawable, x, y, hits);
                }
                continue;
            };
            if !layout.boxes[index].drawable.is_root()
                || drawable_canvas_of(layout, index) != Some(canvas)
                || self.is_inert_below(drawable, element)
            {
                continue;
            }
            let Some((mapping, _)) = self.drawable_mapping(layout, index) else {
                continue;
            };
            let item = &layout.boxes[index];
            let full = box_transform(item).map_or(mapping, |own| own.then(&mapping));
            let Some(inverse) = full.inverse() else {
                continue;
            };
            let Some(point) = inverse
                .transform_point2d(euclid::default::Point2D::new(f64::from(x), f64::from(y)))
            else {
                continue;
            };
            if let Some(clip) = self.drawables.clips.get(&drawable) {
                let local_x = point.x - f64::from(item.origin.x);
                let local_y = point.y - f64::from(item.origin.y);
                if !(local_x >= clip[0]
                    && local_y >= clip[1]
                    && local_x < clip[0] + clip[2]
                    && local_y < clip[1] + clip[3])
                {
                    continue;
                }
            }
            #[allow(clippy::cast_possible_truncation)]
            self.hit_context(layout, index, point.x as f32, point.y as f32, hits);
        }
    }

    fn is_inert_below(&self, element: NodeId, canvas: NodeId) -> bool {
        let inert = LocalName::from("inert");
        let mut current = Some(element);
        while let Some(node) = current {
            if node == canvas {
                return false;
            }
            if self
                .element(node)
                .is_some_and(|record| record.attribute(&ns!(), &inert).is_some())
            {
                return true;
            }
            current = self.layout_parent(node);
        }
        false
    }

    fn has_drawable_canvas(&self) -> bool {
        !self.store.drawable_canvases.is_empty()
    }

    pub fn drawable_canvases(&mut self, document: NodeId) -> Vec<NodeId> {
        if !self.has_drawable_canvas() || self.document_layout(document).is_none() {
            return Vec::new();
        }
        let Some(layout) = self.layouts.get(&document) else {
            return Vec::new();
        };
        let Some(root) = self
            .document_element(document)
            .and_then(|root| layout.principal.get(&root).copied())
        else {
            return Vec::new();
        };
        let mut found = Vec::new();
        let mut stack = vec![root];
        while let Some(index) = stack.pop() {
            let item = &layout.boxes[index];
            if item.drawable.is_canvas() && layout.principal.get(&item.element) == Some(&index) {
                found.push(item.element);
            }
            stack.extend(item.children.iter().rev().copied());
        }
        found
    }

    pub fn canvas_drawables(&mut self, canvas: NodeId) -> Vec<NodeId> {
        if !self.is_connected(canvas) {
            return Vec::new();
        }
        let document = self.owner_document(canvas);
        if self.document_layout(document).is_none() {
            return Vec::new();
        }
        let Some(layout) = self.layouts.get(&document) else {
            return Vec::new();
        };
        let Some(&start) = layout.principal.get(&canvas) else {
            return Vec::new();
        };
        if !layout.boxes[start].drawable.is_canvas() {
            return Vec::new();
        }
        let mut found = Vec::new();
        let mut stack: Vec<usize> = layout.boxes[start].children.iter().rev().copied().collect();
        while let Some(index) = stack.pop() {
            let item = &layout.boxes[index];
            if item.drawable.is_root() && layout.principal.get(&item.element) == Some(&index) {
                found.push(item.element);
            }
            if item.kind != Kind::Replaced {
                stack.extend(item.children.iter().rev().copied());
            }
        }
        found
    }

    pub fn paint_drawable(&mut self, element: NodeId) -> Option<(DrawnSnapshot, Vec<String>)> {
        if !self.is_connected(element) {
            return None;
        }
        let document = self.owner_document(element);
        let frames: Vec<NodeId> = self
            .drawables
            .frames
            .values()
            .filter(|(_, clean)| *clean)
            .map(|&(frame, _)| frame)
            .collect();
        for frame in frames {
            if frame != document && self.is_connected(frame) {
                self.document_layout(frame);
            }
        }
        self.document_layout(document)?;
        let layout = self.layouts.get(&document)?;
        let &index = layout.principal.get(&element)?;
        if !layout.boxes[index].drawable.is_root() {
            return None;
        }
        let item = &layout.boxes[index];
        let origin = item.origin;
        let mut painter = Painter {
            tree: self,
            document,
            layout,
            root: index,
            items: Vec::new(),
            missing: Vec::new(),
            canvases: Vec::new(),
            propagated: None,
            references: Vec::new(),
        };
        painter.context(
            index,
            Affine::translate((-f64::from(origin.x), -f64::from(origin.y))),
        );
        let snapshot = Snapshot {
            width: item.layout.size.width,
            height: item.layout.size.height,
            items: painter.items,
        };
        let missing = painter.missing;
        let canvases = painter.canvases;
        let fingerprint = snapshot.fingerprint();
        let (width, height) = snapshot.size();
        let handle = self.drawables.insert(StdArc::new(snapshot));
        Some((
            DrawnSnapshot {
                handle,
                width,
                height,
                fingerprint,
                canvases,
            },
            missing,
        ))
    }

    pub fn snapshot_size(&self, handle: u32) -> Option<(f32, f32)> {
        self.drawables
            .snapshot(handle)
            .map(|snapshot| snapshot.size())
    }

    pub fn clone_snapshot(&mut self, handle: u32) -> u32 {
        match self.drawables.snapshot(handle).cloned() {
            Some(snapshot) => self.drawables.insert(snapshot),
            None => 0,
        }
    }

    pub fn release_snapshot(&mut self, handle: u32) {
        if let Some(index) = (handle as usize).checked_sub(1)
            && let Some(slot) = self.drawables.snapshots.get_mut(index)
            && slot.take().is_some()
            && let Ok(raw) = u32::try_from(index)
        {
            self.drawables.free_snapshots.push(raw);
        }
    }

    pub fn draw_snapshot(&mut self, context: u32, handle: u32, source: Rect, destination: Rect) {
        let Some(snapshot) = self.drawables.snapshot(handle).cloned() else {
            return;
        };
        let transform_scale = self.canvases.context(context).map_or(1.0, |(context, _)| {
            let [a, b, c, d, _, _] = context.transform().as_coeffs();
            (a * d - b * c).abs().sqrt().max(1.0)
        });
        let size = (
            (destination.width() * transform_scale).min(MAX_RASTER_SIDE),
            (destination.height() * transform_scale).min(MAX_RASTER_SIDE),
        );
        let Some(profile) = self
            .canvases
            .context(context)
            .map(|(context, _)| context.profile())
        else {
            return;
        };
        let bitmap = snapshot.rasterize(
            &mut self.canvases,
            &self.drawables.contexts,
            &profile,
            source,
            size,
        );
        let (width, height) = (
            f64::from(bitmap.pixmap.width()),
            f64::from(bitmap.pixmap.height()),
        );
        if let Some((context, _)) = self.canvases.context(context) {
            context.draw_image(&bitmap, Rect::new(0.0, 0.0, width, height), destination);
        }
    }

    pub fn set_element_transform(&mut self, element: NodeId, transform: Option<[f64; 16]>) {
        match transform {
            Some(transform) => self.drawables.transforms.insert(element, transform),
            None => self.drawables.transforms.remove(&element),
        };
    }

    pub fn element_transform(&self, element: NodeId) -> Option<[f64; 16]> {
        self.drawables.transforms.get(&element).copied()
    }

    pub fn set_element_clip(&mut self, element: NodeId, clip: Option<[f64; 4]>) {
        match clip {
            Some(clip) => self.drawables.clips.insert(element, clip),
            None => self.drawables.clips.remove(&element),
        };
    }

    pub fn raise_drawable(&mut self, canvas: NodeId, element: NodeId, preserve: bool) {
        let stack = self.drawables.stacks.entry(canvas).or_default();
        if preserve && stack.contains(&element) {
            return;
        }
        stack.retain(|&node| node != element);
        stack.push(element);
    }

    pub fn remove_drawable(&mut self, canvas: NodeId, element: NodeId) {
        if let Some(stack) = self.drawables.stacks.get_mut(&canvas) {
            stack.retain(|&node| node != element);
        }
    }

    pub fn set_drawable_image(&mut self, element: NodeId, image: Option<(u32, bool)>) {
        match image {
            Some(image) => self.drawables.images.insert(element, image),
            None => self.drawables.images.remove(&element),
        };
    }

    pub fn set_drawable_context(&mut self, element: NodeId, context: Option<(u32, bool)>) {
        match context {
            Some(context) => self.drawables.contexts.insert(element, context),
            None => self.drawables.contexts.remove(&element),
        };
    }

    pub fn set_drawable_source(&mut self, element: NodeId, url: Option<String>) {
        match url {
            Some(url) => self.drawables.sources.insert(element, url),
            None => self.drawables.sources.remove(&element),
        };
    }

    pub fn set_drawable_frame(&mut self, element: NodeId, frame: Option<(NodeId, bool)>) {
        match frame {
            Some(frame) => self.drawables.frames.insert(element, frame),
            None => self.drawables.frames.remove(&element),
        };
    }

    pub fn set_css_image(&mut self, document: NodeId, url: String, image: Option<(Bitmap, bool)>) {
        self.drawables.css_images.insert((document, url), image);
    }
}

fn drawable_canvas_of(layout: &DocumentLayout, index: usize) -> Option<usize> {
    let mut current = layout.boxes[index].parent;
    while let Some(ancestor) = current {
        if layout.boxes[ancestor].kind == Kind::Replaced {
            return Some(ancestor);
        }
        current = layout.boxes[ancestor].parent;
    }
    None
}
