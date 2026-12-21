pub mod color;
pub mod image;
pub mod path;
pub mod profile;
pub(crate) mod svg;
pub mod text;

use std::sync::atomic::AtomicUsize;
use std::sync::atomic::Ordering::Relaxed;
use std::sync::{Arc, Mutex, OnceLock, PoisonError};

use style::color::ColorSpace;
use vello_cpu::color::{AlphaColor, DynamicColor};
use vello_cpu::filter_effects::{
    ConvolutionKernel, EdgeMode, Filter, FilterGraph, FilterPrimitive, TransferFunction,
};
use vello_cpu::kurbo::{
    Affine, BezPath, Cap, Join, ParamCurveNearest, PathEl, Point, Rect, Shape, Stroke,
};
use vello_cpu::peniko::{
    BlendMode, ColorStop, ColorStops, Compose, Extend, Fill, Gradient, ImageQuality, ImageSampler,
    InterpolationAlphaSpace, Mix,
};
use vello_cpu::{
    FloatPixmap, Image, ImageSource, Mask, PaintType, RasterizerSettings, RenderContext,
    RenderMode, Resources, TargetInit,
};

pub use color::Color;
pub use image::Bitmap;
pub use path::{CanvasPath, PathError};
pub use profile::Profile;
pub use vello_cpu::{Pixmap, kurbo, peniko};

use crate::layout::caret;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Composite {
    Blend(Mix),
    Compose(Compose),
}

const COMPOSITES: [(&str, Composite); 27] = [
    ("clear", Composite::Compose(Compose::Clear)),
    ("source-over", Composite::Compose(Compose::SrcOver)),
    ("source-in", Composite::Compose(Compose::SrcIn)),
    ("source-out", Composite::Compose(Compose::SrcOut)),
    ("source-atop", Composite::Compose(Compose::SrcAtop)),
    ("destination-over", Composite::Compose(Compose::DestOver)),
    ("destination-in", Composite::Compose(Compose::DestIn)),
    ("destination-out", Composite::Compose(Compose::DestOut)),
    ("destination-atop", Composite::Compose(Compose::DestAtop)),
    ("lighter", Composite::Compose(Compose::Plus)),
    ("copy", Composite::Compose(Compose::Copy)),
    ("xor", Composite::Compose(Compose::Xor)),
    ("multiply", Composite::Blend(Mix::Multiply)),
    ("screen", Composite::Blend(Mix::Screen)),
    ("overlay", Composite::Blend(Mix::Overlay)),
    ("darken", Composite::Blend(Mix::Darken)),
    ("lighten", Composite::Blend(Mix::Lighten)),
    ("color-dodge", Composite::Blend(Mix::ColorDodge)),
    ("color-burn", Composite::Blend(Mix::ColorBurn)),
    ("hard-light", Composite::Blend(Mix::HardLight)),
    ("soft-light", Composite::Blend(Mix::SoftLight)),
    ("difference", Composite::Blend(Mix::Difference)),
    ("exclusion", Composite::Blend(Mix::Exclusion)),
    ("hue", Composite::Blend(Mix::Hue)),
    ("saturation", Composite::Blend(Mix::Saturation)),
    ("color", Composite::Blend(Mix::Color)),
    ("luminosity", Composite::Blend(Mix::Luminosity)),
];

impl Composite {
    const SOURCE_OVER: Self = Self::Compose(Compose::SrcOver);

    fn blend_mode(self) -> BlendMode {
        match self {
            Self::Blend(mix) => BlendMode::new(mix, Compose::SrcOver),
            Self::Compose(compose) => BlendMode::new(Mix::Normal, compose),
        }
    }

    fn name(self) -> &'static str {
        COMPOSITES
            .iter()
            .find(|(_, value)| *value == self)
            .map_or("source-over", |(name, _)| name)
    }
}

#[derive(Clone, Debug)]
pub enum Paint {
    Color(Color),
    Gradient(u32),
    Pattern(u32),
}

#[derive(Clone)]
pub enum GradientShape {
    Linear(Point, Point),
    Radial(Point, f64, Point, f64),
    Conic(Point, f64),
}

pub struct GradientRecord {
    shape: GradientShape,
    stops: Vec<(f64, Color)>,
}

pub struct PatternRecord {
    image: Bitmap,
    repeat_x: bool,
    repeat_y: bool,
    transform: Affine,
}

struct Clip {
    parent: Option<Arc<Clip>>,
    path: BezPath,
    rule: Fill,
    depth: usize,
    mask: OnceLock<Option<Mask>>,
}

impl Clip {
    fn single(&self) -> Option<(&BezPath, Fill)> {
        (self.depth == 1).then_some((&self.path, self.rule))
    }
}

#[derive(Clone)]
struct State {
    transform: Affine,
    fill: Paint,
    stroke: Paint,
    line_width: f64,
    cap: Cap,
    join: Join,
    miter_limit: f64,
    dash: Vec<f64>,
    dash_offset: f64,
    alpha: f64,
    composite: Composite,
    shadow_offset: (f64, f64),
    shadow_blur: f64,
    shadow_color: Color,
    smoothing: bool,
    smoothing_quality: &'static str,
    clip: Option<Arc<Clip>>,
    filter: Option<Filter>,
}

impl Default for State {
    fn default() -> Self {
        Self {
            transform: Affine::IDENTITY,
            fill: Paint::Color(Color::BLACK),
            stroke: Paint::Color(Color::BLACK),
            line_width: 1.0,
            cap: Cap::Butt,
            join: Join::Miter,
            miter_limit: 10.0,
            dash: Vec::new(),
            dash_offset: 0.0,
            alpha: 1.0,
            composite: Composite::SOURCE_OVER,
            shadow_offset: (0.0, 0.0),
            shadow_blur: 0.0,
            shadow_color: Color::TRANSPARENT,
            smoothing: true,
            smoothing_quality: "low",
            clip: None,
            filter: None,
        }
    }
}

#[derive(Clone, Copy)]
pub enum NumberProperty {
    LineWidth,
    MiterLimit,
    GlobalAlpha,
    ShadowOffsetX,
    ShadowOffsetY,
    ShadowBlur,
    LineDashOffset,
    ImageSmoothingEnabled,
}

impl NumberProperty {
    pub fn from_index(index: u32) -> Option<Self> {
        Some(match index {
            0 => Self::LineWidth,
            1 => Self::MiterLimit,
            2 => Self::GlobalAlpha,
            3 => Self::ShadowOffsetX,
            4 => Self::ShadowOffsetY,
            5 => Self::ShadowBlur,
            6 => Self::LineDashOffset,
            7 => Self::ImageSmoothingEnabled,
            _ => return None,
        })
    }
}

#[derive(Clone, Copy)]
pub enum StringProperty {
    LineCap,
    LineJoin,
    GlobalCompositeOperation,
    ShadowColor,
    ImageSmoothingQuality,
}

impl StringProperty {
    pub fn from_index(index: u32) -> Option<Self> {
        Some(match index {
            0 => Self::LineCap,
            1 => Self::LineJoin,
            2 => Self::GlobalCompositeOperation,
            3 => Self::ShadowColor,
            4 => Self::ImageSmoothingQuality,
            _ => return None,
        })
    }
}

fn filtered(
    render: &mut RenderContext,
    filter: Option<&Filter>,
    paint: impl FnOnce(&mut RenderContext),
) {
    if let Some(filter) = filter {
        render.set_transform(Affine::IDENTITY);
        render.push_layer(None, None, None, None, Some(filter.clone()));
        paint(render);
        render.pop_layer();
    } else {
        paint(render);
    }
}

struct Drawing<'a> {
    paint: PaintType,
    paint_transform: Affine,
    region: Option<(Rect, Affine)>,
    path: &'a BezPath,
    transform: Affine,
    action: &'a Action<'a>,
    stroke: Option<Stroke>,
}

impl Drawing<'_> {
    fn paint_into(&self, render: &mut RenderContext, resources: &mut Resources) {
        if let Some((region, region_transform)) = self.region {
            render.set_transform(region_transform);
            render.set_fill_rule(Fill::NonZero);
            render.push_clip_layer(&region.to_path(0.1));
        }
        render.set_transform(self.transform);
        render.set_paint(self.paint.clone());
        render.set_paint_transform(self.paint_transform);
        match self.action {
            Action::Fill(rule) => {
                render.set_fill_rule(*rule);
                render.fill_path(self.path);
            }
            Action::Stroke => {
                if let Some(stroke) = &self.stroke {
                    render.set_stroke(stroke.clone());
                }
                render.stroke_path(self.path);
            }
            Action::Text(runs, stroke) => {
                if let (true, Some(style)) = (*stroke, &self.stroke) {
                    render.set_stroke(style.clone());
                }
                for run in *runs {
                    let builder = render
                        .glyph_run(resources, &run.font)
                        .font_size(run.size)
                        .normalized_coords(&run.coords)
                        .hint(false);
                    let glyphs = run.glyphs.iter().copied();
                    let _ = if *stroke {
                        builder.stroke_glyphs(glyphs)
                    } else {
                        builder.fill_glyphs(glyphs)
                    };
                }
            }
        }
        if self.region.is_some() {
            render.pop_layer();
        }
    }
}

#[derive(Clone, Copy)]
pub enum TextAlign {
    Start,
    End,
    Left,
    Right,
    Center,
}

#[derive(Clone, Copy)]
pub enum TextBaseline {
    Top,
    Hanging,
    Middle,
    Alphabetic,
    Ideographic,
    Bottom,
}

#[derive(Clone, Copy)]
pub struct TextOptions {
    pub align: TextAlign,
    pub baseline: TextBaseline,
    pub rtl: bool,
    pub letter_spacing: f32,
    pub word_spacing: f32,
    pub cluster: Option<(usize, usize)>,
}

impl TextOptions {
    pub fn from_indices(align: u32, baseline: u32, rtl: bool, spacing: (f32, f32)) -> Self {
        Self {
            align: match align {
                1 => TextAlign::End,
                2 => TextAlign::Left,
                3 => TextAlign::Right,
                4 => TextAlign::Center,
                _ => TextAlign::Start,
            },
            baseline: match baseline {
                0 => TextBaseline::Top,
                1 => TextBaseline::Hanging,
                2 => TextBaseline::Middle,
                4 => TextBaseline::Ideographic,
                5 => TextBaseline::Bottom,
                _ => TextBaseline::Alphabetic,
            },
            rtl,
            letter_spacing: spacing.0,
            word_spacing: spacing.1,
            cluster: None,
        }
    }

    fn shape(&self, content: &str, font: &text::FontSpec) -> text::Shaped {
        let range = self.cluster.map(|(start, end)| {
            caret::utf16_to_byte(content, start)..caret::utf16_to_byte(content, end)
        });
        text::shape(
            content,
            font,
            (self.letter_spacing, self.word_spacing),
            self.rtl,
            range.as_ref(),
        )
    }
}

pub enum Action<'a> {
    Fill(Fill),
    Stroke,
    Text(&'a [text::GlyphRun], bool),
}

struct Layer {
    bitmap: Pixmap,
    float: Option<Vec<[f32; 4]>>,
    blank: bool,
    filter: Option<Filter>,
}

pub struct Context2D {
    width: u16,
    height: u16,
    profile: Arc<Profile>,
    bitmap: Pixmap,
    float: Option<Vec<[f32; 4]>>,
    blank: bool,
    render: Option<RenderContext>,
    complete: Option<bool>,
    pinned_bytes: usize,
    resources: Resources,
    state: State,
    stack: Vec<State>,
    layers: Vec<Layer>,
    opaque: bool,
    generation: u32,
    pub path: CanvasPath,
}

#[derive(Default)]
pub struct Canvases {
    contexts: Vec<Option<Box<Context2D>>>,
    free_contexts: Vec<u32>,
    context_bytes: usize,
    pub shared: Shared,
}

#[derive(Default)]
pub struct Shared {
    gradients: Vec<Option<GradientRecord>>,
    free_gradients: Vec<u32>,
    patterns: Vec<Option<PatternRecord>>,
    free_patterns: Vec<u32>,
    paths: Vec<Option<CanvasPath>>,
    free_paths: Vec<u32>,
    images: Vec<Option<Arc<StoredImage>>>,
    free_images: Vec<u32>,
    image_bytes: AtomicUsize,
}

struct StoredImage {
    encoded: Mutex<Option<Box<[u8]>>>,
    bitmap: OnceLock<Option<Bitmap>>,
}

impl StoredImage {
    fn encoded(&self) -> std::sync::MutexGuard<'_, Option<Box<[u8]>>> {
        self.encoded.lock().unwrap_or_else(PoisonError::into_inner)
    }

    fn bytes(&self) -> usize {
        let encoded = self.encoded().as_ref().map_or(0, |bytes| bytes.len());
        let decoded = self
            .bitmap
            .get()
            .and_then(Option::as_ref)
            .map_or(0, Bitmap::estimated_bytes);
        encoded + decoded
    }
}

fn insert_into<T>(items: &mut Vec<Option<T>>, free: &mut Vec<u32>, item: T) -> u32 {
    if let Some(handle) = free.pop() {
        items[handle as usize - 1] = Some(item);
        return handle;
    }
    items.push(Some(item));
    u32::try_from(items.len()).expect("fewer than 2^32 canvas objects")
}

fn slot<T>(items: &[Option<T>], handle: u32) -> Option<&T> {
    items.get((handle as usize).checked_sub(1)?)?.as_ref()
}

fn slot_mut<T>(items: &mut [Option<T>], handle: u32) -> Option<&mut T> {
    items.get_mut((handle as usize).checked_sub(1)?)?.as_mut()
}

fn release_taken<T>(items: &mut [Option<T>], free: &mut Vec<u32>, handle: u32) -> Option<T> {
    let slot = (handle as usize)
        .checked_sub(1)
        .and_then(|index| items.get_mut(index))?;
    let taken = slot.take()?;
    free.push(handle);
    Some(taken)
}

fn release_from<T>(items: &mut [Option<T>], free: &mut Vec<u32>, handle: u32) {
    release_taken(items, free, handle);
}

const MAX_AREA: u64 = 1 << 28;

fn clamp_size(width: u32, height: u32) -> (u16, u16) {
    if u64::from(width) * u64::from(height) > MAX_AREA {
        return (0, 0);
    }
    // HACK: vello_cpu rounds drawn areas out to 256-pixel wide tiles and panics when that passes u16::MAX.
    let side = |value: u32| {
        u16::try_from(value)
            .unwrap_or(u16::MAX)
            .min(u16::MAX - u16::MAX % 256)
    };
    (side(width), side(height))
}

impl Canvases {
    pub fn create(&mut self, width: u32, height: u32, profile: Arc<Profile>, float: bool) -> u32 {
        let context = Box::new(Context2D::new(width, height, profile, float));
        self.context_bytes += context.estimated_bytes();
        insert_into(&mut self.contexts, &mut self.free_contexts, context)
    }

    pub fn release(&mut self, handle: u32) {
        if let Some(context) = release_taken(&mut self.contexts, &mut self.free_contexts, handle) {
            self.context_bytes = self.context_bytes.saturating_sub(context.estimated_bytes());
        }
    }

    pub fn resize(&mut self, handle: u32, width: u32, height: u32) {
        if let Some(context) = slot_mut(&mut self.contexts, handle) {
            self.context_bytes = self.context_bytes.saturating_sub(context.estimated_bytes());
            context.resize(width, height);
            self.context_bytes += context.estimated_bytes();
        }
    }

    pub fn estimated_memory_bytes(&self) -> usize {
        self.context_bytes + self.shared.image_bytes.load(Relaxed)
    }

    pub fn context(&mut self, handle: u32) -> Option<(&mut Context2D, &mut Shared)> {
        let context = slot_mut(&mut self.contexts, handle)?;
        Some((context, &mut self.shared))
    }

    pub fn generation(&self, handle: u32) -> u32 {
        slot(&self.contexts, handle).map_or(0, |context| context.generation)
    }

    pub fn snapshot(&mut self, handle: u32) -> Option<Bitmap> {
        let context = slot_mut(&mut self.contexts, handle)?;
        context.flush();
        Some(match &context.float {
            Some(float) => Bitmap::from_float(
                context.width,
                context.height,
                float.clone(),
                context.profile.clone(),
            )?,
            None => Bitmap::new(context.bitmap.clone(), context.profile.clone()),
        })
    }
}

impl Shared {
    pub fn create_gradient(&mut self, shape: GradientShape) -> u32 {
        insert_into(
            &mut self.gradients,
            &mut self.free_gradients,
            GradientRecord {
                shape,
                stops: Vec::new(),
            },
        )
    }

    pub fn add_stop(&mut self, gradient: u32, offset: f64, color: Color) {
        if let Some(record) = slot_mut(&mut self.gradients, gradient) {
            let index = record
                .stops
                .iter()
                .position(|(existing, _)| *existing > offset)
                .unwrap_or(record.stops.len());
            record.stops.insert(index, (offset, color));
        }
    }

    pub fn release_gradient(&mut self, gradient: u32) {
        release_from(&mut self.gradients, &mut self.free_gradients, gradient);
    }

    pub fn create_pattern(&mut self, image: Bitmap, repetition: &str) -> u32 {
        let (repeat_x, repeat_y) = match repetition {
            "repeat-x" => (true, false),
            "repeat-y" => (false, true),
            "no-repeat" => (false, false),
            _ => (true, true),
        };
        *self.image_bytes.get_mut() += image.estimated_bytes();
        insert_into(
            &mut self.patterns,
            &mut self.free_patterns,
            PatternRecord {
                image,
                repeat_x,
                repeat_y,
                transform: Affine::IDENTITY,
            },
        )
    }

    pub fn set_pattern_transform(&mut self, pattern: u32, transform: Affine) {
        if let Some(record) = slot_mut(&mut self.patterns, pattern) {
            record.transform = transform;
        }
    }

    pub fn release_pattern(&mut self, pattern: u32) {
        if let Some(record) = release_taken(&mut self.patterns, &mut self.free_patterns, pattern) {
            let bytes = self.image_bytes.get_mut();
            *bytes = bytes.saturating_sub(record.image.estimated_bytes());
        }
    }

    pub fn create_path(&mut self, path: CanvasPath) -> u32 {
        insert_into(&mut self.paths, &mut self.free_paths, path)
    }

    pub fn path(&self, handle: u32) -> Option<&CanvasPath> {
        slot(&self.paths, handle)
    }

    pub fn path_mut(&mut self, handle: u32) -> Option<&mut CanvasPath> {
        slot_mut(&mut self.paths, handle)
    }

    pub fn release_path(&mut self, handle: u32) {
        release_from(&mut self.paths, &mut self.free_paths, handle);
    }

    pub fn add_image(&mut self, image: Bitmap) -> u32 {
        *self.image_bytes.get_mut() += image.estimated_bytes();
        let stored = StoredImage {
            encoded: Mutex::new(None),
            bitmap: OnceLock::from(Some(image)),
        };
        insert_into(&mut self.images, &mut self.free_images, Arc::new(stored))
    }

    pub fn add_encoded_image(&mut self, bytes: &[u8]) -> Option<(u32, usize, usize)> {
        let (width, height) = image::probe(bytes)?;
        *self.image_bytes.get_mut() += bytes.len();
        let stored = StoredImage {
            encoded: Mutex::new(Some(bytes.into())),
            bitmap: OnceLock::new(),
        };
        let handle = insert_into(&mut self.images, &mut self.free_images, Arc::new(stored));
        Some((handle, width, height))
    }

    pub fn clone_image(&mut self, handle: u32) -> Option<u32> {
        let stored = slot(&self.images, handle)?.clone();
        Some(insert_into(&mut self.images, &mut self.free_images, stored))
    }

    pub fn image(&self, handle: u32) -> Option<Bitmap> {
        let stored = slot(&self.images, handle)?;
        stored
            .bitmap
            .get_or_init(|| {
                let encoded = stored.encoded().take()?;
                self.image_bytes.fetch_sub(encoded.len(), Relaxed);
                let bitmap = image::decode(&encoded)?;
                self.image_bytes
                    .fetch_add(bitmap.estimated_bytes(), Relaxed);
                Some(bitmap)
            })
            .clone()
    }

    pub fn release_image(&mut self, handle: u32) {
        if let Some(image) = release_taken(&mut self.images, &mut self.free_images, handle)
            && Arc::strong_count(&image) == 1
        {
            let bytes = self.image_bytes.get_mut();
            *bytes = bytes.saturating_sub(image.bytes());
        }
    }

    fn paint(
        &self,
        paint: &Paint,
        smoothing: bool,
        profile: &Profile,
        float: bool,
    ) -> Option<(PaintType, Option<Rect>)> {
        let space = profile.color_space();
        match paint {
            Paint::Color(color) => Some((
                PaintType::Solid(if float {
                    color.in_space_unclamped(space)
                } else {
                    color.in_space(space)
                }),
                None,
            )),
            Paint::Gradient(handle) => {
                let record = slot(&self.gradients, *handle)?;
                Some((gradient_paint(record, space, float)?, None))
            }
            Paint::Pattern(handle) => {
                let record = slot(&self.patterns, *handle)?;
                let extend = |repeat| if repeat { Extend::Repeat } else { Extend::Pad };
                let image = Image {
                    image: ImageSource::Pixmap(record.image.pixmap_in(profile)),
                    sampler: ImageSampler {
                        x_extend: extend(record.repeat_x),
                        y_extend: extend(record.repeat_y),
                        quality: if smoothing {
                            ImageQuality::Medium
                        } else {
                            ImageQuality::Low
                        },
                        alpha: 1.0,
                    },
                };
                let width = f64::from(record.image.pixmap.width());
                let height = f64::from(record.image.pixmap.height());
                let far = 1e7;
                let region = (!record.repeat_x || !record.repeat_y).then(|| {
                    Rect::new(
                        if record.repeat_x { -far } else { 0.0 },
                        if record.repeat_y { -far } else { 0.0 },
                        if record.repeat_x { far } else { width },
                        if record.repeat_y { far } else { height },
                    )
                });
                Some((PaintType::Image(image), region))
            }
        }
    }

    fn pattern_transform(&self, paint: &Paint) -> Affine {
        match paint {
            Paint::Pattern(handle) => {
                slot(&self.patterns, *handle).map_or(Affine::IDENTITY, |record| record.transform)
            }
            Paint::Gradient(handle) => {
                match slot(&self.gradients, *handle).map(|record| &record.shape) {
                    Some(GradientShape::Conic(center, angle)) => {
                        Affine::translate(center.to_vec2()) * Affine::rotate(*angle)
                    }
                    _ => Affine::IDENTITY,
                }
            }
            Paint::Color(_) => Affine::IDENTITY,
        }
    }
}

#[allow(clippy::cast_possible_truncation)]
fn gradient_paint(record: &GradientRecord, space: ColorSpace, float: bool) -> Option<PaintType> {
    if record.stops.is_empty() {
        return Some(PaintType::Solid(AlphaColor::TRANSPARENT));
    }
    let mut gradient = match record.shape {
        GradientShape::Linear(start, end) => {
            if start == end {
                return None;
            }
            Gradient::new_linear(start, end)
        }
        GradientShape::Radial(start, start_radius, end, end_radius) => {
            if start == end && start_radius.total_cmp(&end_radius).is_eq() {
                return None;
            }
            Gradient::new_two_point_radial(start, start_radius as f32, end, end_radius as f32)
        }
        GradientShape::Conic(..) => {
            Gradient::new_sweep(Point::ORIGIN, 0.0, std::f64::consts::TAU as f32)
        }
    }
    .with_extend(Extend::Pad)
    .with_interpolation_alpha_space(InterpolationAlphaSpace::Unpremultiplied);
    let stops: Vec<ColorStop> = record
        .stops
        .iter()
        .map(|(offset, color)| ColorStop {
            offset: *offset as f32,
            color: DynamicColor::from_alpha_color(if float {
                color.in_space_unclamped(space)
            } else {
                color.in_space(space)
            }),
        })
        .collect();
    gradient.stops = ColorStops::from(stops.as_slice());
    Some(PaintType::Gradient(gradient))
}

impl Bitmap {
    #[must_use]
    pub fn resample(
        &self,
        source: Rect,
        (width, height): (u32, u32),
        flip: bool,
        smoothing: bool,
    ) -> Self {
        let mut context = Context2D::new(width, height, self.profile.clone(), self.float.is_some());
        if flip {
            context.set_transform(Affine::new([1.0, 0.0, 0.0, -1.0, 0.0, f64::from(height)]));
        }
        context.state.smoothing = smoothing;
        let destination = Rect::new(0.0, 0.0, f64::from(width), f64::from(height));
        context.draw_image(self, source, destination);
        context.flush();
        match context.float {
            Some(float) => Self::from_float(context.width, context.height, float, context.profile)
                .expect("the pixel count matches the context size"),
            None => Self::new(context.bitmap, context.profile),
        }
    }
}

#[allow(clippy::cast_possible_truncation, clippy::cast_sign_loss)]
fn overlap_rows(
    (canvas_width, canvas_height): (u16, u16),
    (x, y): (i64, i64),
    (left, top, width, height): (i64, i64, i64, i64),
    stride: u32,
) -> impl Iterator<Item = (usize, usize, usize)> {
    let canvas_width = i64::from(canvas_width);
    let columns = left.max(x.saturating_neg())
        ..left
            .saturating_add(width)
            .min(canvas_width.saturating_sub(x));
    let rows = top.max(y.saturating_neg())
        ..top
            .saturating_add(height)
            .min(i64::from(canvas_height).saturating_sub(y));
    let count = usize::try_from(columns.end - columns.start).unwrap_or(0);
    let stride = i64::from(stride);
    (0..usize::from(count > 0)).flat_map(move |_| {
        let col_start = columns.start;
        rows.clone().map(move |row| {
            (
                (row * stride + col_start) as usize,
                ((y + row) * canvas_width + x + col_start) as usize,
                count,
            )
        })
    })
}

fn render_context(width: u16, height: u16) -> RenderContext {
    RenderContext::new(width.max(1), height.max(1))
}

fn settings(clear: bool) -> RasterizerSettings {
    RasterizerSettings {
        render_mode: RenderMode::OptimizeQuality,
        target_init: if clear {
            TargetInit::Clear(vello_cpu::color::AlphaColor::TRANSPARENT)
        } else {
            TargetInit::SrcOver
        },
        ..RasterizerSettings::default()
    }
}

impl Context2D {
    fn new(width: u32, height: u32, profile: Arc<Profile>, float: bool) -> Self {
        let (width, height) = clamp_size(width, height);
        let pixels = usize::from(width) * usize::from(height);
        Self {
            width,
            height,
            profile,
            bitmap: if float {
                Pixmap::new(0, 0)
            } else {
                Pixmap::new(width, height)
            },
            float: float.then(|| vec![[0.0; 4]; pixels]),
            blank: true,
            render: None,
            complete: None,
            pinned_bytes: 0,
            resources: Resources::new(),
            state: State::default(),
            stack: Vec::new(),
            layers: Vec::new(),
            opaque: false,
            generation: 0,
            path: CanvasPath::default(),
        }
    }

    pub fn profile(&self) -> Arc<Profile> {
        self.profile.clone()
    }

    pub fn width(&self) -> u16 {
        self.width
    }

    pub fn height(&self) -> u16 {
        self.height
    }

    pub fn estimated_bytes(&self) -> usize {
        let pixels = usize::from(self.width) * usize::from(self.height);
        pixels * if self.float.is_some() { 20 } else { 4 }
    }

    pub fn resize(&mut self, width: u32, height: u32) {
        let (opaque, generation) = (self.opaque, self.generation);
        *self = Self::new(width, height, self.profile.clone(), self.float.is_some());
        self.generation = generation.wrapping_add(1);
        if opaque {
            self.set_opaque();
        }
    }

    pub fn clear_bitmap(&mut self) {
        self.flush();
        self.generation = self.generation.wrapping_add(1);
        if let Some(float) = &mut self.float {
            float.fill([0.0; 4]);
        } else {
            self.bitmap = Pixmap::new(self.width, self.height);
        }
        self.blank = true;
        if self.opaque {
            self.force_opaque();
        }
    }

    pub fn reset(&mut self) {
        self.resize(self.width.into(), self.height.into());
    }

    pub fn set_opaque(&mut self) {
        self.opaque = true;
        self.clear_bitmap();
    }

    fn force_opaque(&mut self) {
        if let Some(float) = &mut self.float {
            crate::simd::force_opaque_f32(float.as_flattened_mut());
        } else {
            crate::simd::force_opaque_rgba8_bytes(self.bitmap.data_as_u8_slice_mut());
        }
        self.blank = false;
    }

    pub fn is_float(&self) -> bool {
        self.float.is_some()
    }

    fn float_source(&mut self, image: &Bitmap) -> ImageSource {
        let float = image.float_in(&self.profile);
        self.pinned_bytes += usize::from(float.width()) * usize::from(float.height()) * 16;
        self.resources.register_float_image(Arc::new(float))
    }

    fn empty(&self) -> bool {
        self.width == 0 || self.height == 0
    }

    pub fn save(&mut self) {
        self.stack.push(self.state.clone());
    }

    pub fn restore(&mut self) {
        if let Some(state) = self.stack.pop() {
            self.state = state;
        }
    }

    pub fn begin_layer(&mut self, ops: &[f64], colors: &[String], current: Color) {
        self.flush();
        let pixels = usize::from(self.width) * usize::from(self.height);
        let layer = Layer {
            bitmap: std::mem::replace(
                &mut self.bitmap,
                if self.float.is_some() {
                    Pixmap::new(0, 0)
                } else {
                    Pixmap::new(self.width, self.height)
                },
            ),
            float: self
                .float
                .as_mut()
                .map(|float| std::mem::replace(float, vec![[0.0; 4]; pixels])),
            blank: std::mem::replace(&mut self.blank, true),
            filter: filter_graph(ops, colors, current, self.profile.color_space()),
        };
        self.layers.push(layer);
        self.save();
        let state = &mut self.state;
        state.alpha = 1.0;
        state.composite = Composite::SOURCE_OVER;
        state.shadow_offset = (0.0, 0.0);
        state.shadow_blur = 0.0;
        state.shadow_color = Color::TRANSPARENT;
        state.filter = None;
    }

    pub fn end_layer(&mut self) {
        let Some(layer) = self.layers.pop() else {
            return;
        };
        self.flush();
        let pixels = Bitmap::new(
            std::mem::replace(&mut self.bitmap, layer.bitmap),
            self.profile.clone(),
        );
        let pixels = match (&mut self.float, layer.float) {
            (Some(float), Some(parent)) => Bitmap::from_float(
                self.width,
                self.height,
                std::mem::replace(float, parent),
                self.profile.clone(),
            )
            .expect("the pixel count matches the context size"),
            _ => pixels,
        };
        self.blank = layer.blank;
        self.restore();
        let (transform, filter) = (self.state.transform, self.state.filter.clone());
        self.state.transform = Affine::IDENTITY;
        self.state.filter = chain(layer.filter, filter.clone());
        let size = Rect::new(0.0, 0.0, f64::from(self.width), f64::from(self.height));
        self.draw_image(&pixels, size, size);
        self.state.transform = transform;
        self.state.filter = filter;
    }

    pub fn layer_count(&self) -> usize {
        self.layers.len()
    }

    pub fn transform(&self) -> Affine {
        self.state.transform
    }

    pub fn set_transform(&mut self, transform: Affine) {
        if transform.as_coeffs().iter().all(|value| value.is_finite()) {
            self.state.transform = transform;
        }
    }

    pub fn multiply_transform(&mut self, transform: Affine) {
        if transform.as_coeffs().iter().all(|value| value.is_finite()) {
            self.state.transform *= transform;
        }
    }

    pub fn number(&self, property: NumberProperty) -> f64 {
        let state = &self.state;
        match property {
            NumberProperty::LineWidth => state.line_width,
            NumberProperty::MiterLimit => state.miter_limit,
            NumberProperty::GlobalAlpha => state.alpha,
            NumberProperty::ShadowOffsetX => state.shadow_offset.0,
            NumberProperty::ShadowOffsetY => state.shadow_offset.1,
            NumberProperty::ShadowBlur => state.shadow_blur,
            NumberProperty::LineDashOffset => state.dash_offset,
            NumberProperty::ImageSmoothingEnabled => f64::from(u8::from(state.smoothing)),
        }
    }

    pub fn set_number(&mut self, property: NumberProperty, value: f64) {
        let state = &mut self.state;
        if !value.is_finite() {
            return;
        }
        match property {
            NumberProperty::LineWidth if value > 0.0 => state.line_width = value,
            NumberProperty::MiterLimit if value > 0.0 => state.miter_limit = value,
            NumberProperty::GlobalAlpha if (0.0..=1.0).contains(&value) => state.alpha = value,
            NumberProperty::ShadowOffsetX => state.shadow_offset.0 = value,
            NumberProperty::ShadowOffsetY => state.shadow_offset.1 = value,
            NumberProperty::ShadowBlur if value >= 0.0 => state.shadow_blur = value,
            NumberProperty::LineDashOffset => state.dash_offset = value,
            NumberProperty::ImageSmoothingEnabled => state.smoothing = value != 0.0,
            _ => {}
        }
    }

    pub fn string(&self, property: StringProperty) -> String {
        let state = &self.state;
        match property {
            StringProperty::LineCap => match state.cap {
                Cap::Butt => "butt",
                Cap::Round => "round",
                Cap::Square => "square",
            }
            .to_owned(),
            StringProperty::LineJoin => match state.join {
                Join::Miter => "miter",
                Join::Round => "round",
                Join::Bevel => "bevel",
            }
            .to_owned(),
            StringProperty::GlobalCompositeOperation => state.composite.name().to_owned(),
            StringProperty::ShadowColor => state.shadow_color.serialize(),
            StringProperty::ImageSmoothingQuality => state.smoothing_quality.to_owned(),
        }
    }

    pub fn set_filter(&mut self, ops: &[f64], colors: &[String], current: Color) {
        self.state.filter = filter_graph(ops, colors, current, self.profile.color_space());
    }

    pub fn set_string(&mut self, property: StringProperty, value: &str, current: Color) {
        let state = &mut self.state;
        match property {
            StringProperty::LineCap => {
                state.cap = match value {
                    "butt" => Cap::Butt,
                    "round" => Cap::Round,
                    "square" => Cap::Square,
                    _ => return,
                };
            }
            StringProperty::LineJoin => {
                state.join = match value {
                    "miter" => Join::Miter,
                    "round" => Join::Round,
                    "bevel" => Join::Bevel,
                    _ => return,
                };
            }
            StringProperty::GlobalCompositeOperation => {
                if let Some((_, composite)) = COMPOSITES.iter().find(|(name, _)| *name == value) {
                    state.composite = *composite;
                }
            }
            StringProperty::ShadowColor => {
                if let Some(color) = color::parse(value, current) {
                    state.shadow_color = color;
                }
            }
            StringProperty::ImageSmoothingQuality => {
                state.smoothing_quality = match value {
                    "low" => "low",
                    "medium" => "medium",
                    "high" => "high",
                    _ => return,
                };
            }
        }
    }

    pub fn paint(&self, stroke: bool) -> &Paint {
        if stroke {
            &self.state.stroke
        } else {
            &self.state.fill
        }
    }

    pub fn set_paint(&mut self, stroke: bool, paint: Paint) {
        if stroke {
            self.state.stroke = paint;
        } else {
            self.state.fill = paint;
        }
    }

    pub fn line_dash(&self) -> &[f64] {
        &self.state.dash
    }

    pub fn set_line_dash(&mut self, segments: &[f64]) {
        if segments
            .iter()
            .any(|segment| !segment.is_finite() || *segment < 0.0)
        {
            return;
        }
        self.state.dash = if segments.len() % 2 == 1 {
            segments.repeat(2)
        } else {
            segments.to_vec()
        };
    }

    fn stroke_style(&self, path: &BezPath) -> Stroke {
        let state = &self.state;
        let mut stroke = Stroke::new(state.line_width)
            .with_caps(state.cap)
            .with_join(state.join)
            .with_miter_limit(state.miter_limit);
        let period: f64 = state.dash.iter().sum();
        #[allow(clippy::cast_precision_loss)]
        let pairs = (state.dash.len() / 2) as f64;
        if period > 0.0 && path.perimeter(1.0) * pairs / period <= MAX_DASH_COUNT {
            stroke = stroke.with_dashes(state.dash_offset, state.dash.iter().copied());
        }
        stroke
    }

    fn render(&mut self, complete: bool) -> (&mut RenderContext, &mut Resources) {
        self.generation = self.generation.wrapping_add(1);
        if self.complete == Some(false) && complete {
            self.flush();
        }
        let (width, height) = (self.width, self.height);
        let render = self
            .render
            .get_or_insert_with(|| render_context(width, height));
        if self.complete.is_none() {
            let background = complete && !self.blank;
            if background {
                let image = match &self.float {
                    Some(float) => {
                        let pixels = FloatPixmap::new(width, height, float.clone())
                            .expect("the pixel count matches the context size");
                        self.resources.register_float_image(Arc::new(pixels))
                    }
                    None => ImageSource::Pixmap(Arc::new(self.bitmap.clone())),
                };
                render.set_transform(Affine::IDENTITY);
                render.set_paint_transform(Affine::IDENTITY);
                render.set_blend_mode(BlendMode::default());
                render.set_paint(PaintType::Image(Image {
                    image,
                    sampler: ImageSampler {
                        x_extend: Extend::Pad,
                        y_extend: Extend::Pad,
                        quality: ImageQuality::Low,
                        alpha: 1.0,
                    },
                }));
                render.fill_rect(&Rect::new(0.0, 0.0, f64::from(width), f64::from(height)));
            }
            self.complete = Some(complete || self.blank);
        }
        (
            self.render
                .as_mut()
                .expect("render context was just created"),
            &mut self.resources,
        )
    }

    pub fn flush(&mut self) {
        self.pinned_bytes = 0;
        let Some(complete) = self.complete.take() else {
            return;
        };
        let Some(render) = self.render.as_mut() else {
            return;
        };
        render.flush();
        if let Some(float) = &mut self.float {
            render.render_f32_with(
                float.as_flattened_mut(),
                (self.width, self.height),
                &mut self.resources,
                settings(complete),
            );
        } else {
            render.render_with(&mut self.bitmap, &mut self.resources, settings(complete));
        }
        render.reset();
        self.resources.clear_float_images();
        self.blank = false;
        if self.opaque && self.layers.is_empty() {
            self.force_opaque();
        }
    }

    fn clip_mask(&self, clip: &Clip) -> Option<Mask> {
        clip.mask
            .get_or_init(|| {
                let mut chain: Vec<(&BezPath, Fill)> = Vec::with_capacity(clip.depth);
                let mut cursor = Some(clip);
                while let Some(node) = cursor {
                    chain.push((&node.path, node.rule));
                    cursor = node.parent.as_deref();
                }
                let mut render = render_context(self.width, self.height);
                for &(path, rule) in chain.iter().rev() {
                    render.set_fill_rule(rule);
                    render.push_clip_layer(path);
                }
                render.set_paint(PaintType::Solid(AlphaColor::BLACK));
                render.fill_rect(&Rect::new(
                    0.0,
                    0.0,
                    f64::from(self.width),
                    f64::from(self.height),
                ));
                for _ in &chain {
                    render.pop_layer();
                }
                let mut pixmap = Pixmap::new(self.width.max(1), self.height.max(1));
                render.flush();
                render.render_with(&mut pixmap, &mut Resources::new(), settings(true));
                Some(Mask::new_alpha(&pixmap))
            })
            .clone()
    }

    fn draw(&mut self, shared: &Shared, path: &BezPath, transform: Affine, action: &Action) {
        if self.empty() {
            return;
        }
        let pruned;
        let path = if matches!(action, Action::Stroke) {
            pruned = path::without_zero_length_segments(path);
            &pruned
        } else {
            path
        };
        let stroke = matches!(action, Action::Stroke | Action::Text(_, true));
        let paint = self.paint(stroke).clone();
        let Some((paint_type, region)) = shared.paint(
            &paint,
            self.state.smoothing,
            &self.profile,
            self.float.is_some(),
        ) else {
            return;
        };
        let source = self.state.transform * shared.pattern_transform(&paint);
        self.draw_with(paint_type, region, source, path, transform, action);
    }

    fn draw_with(
        &mut self,
        paint_type: PaintType,
        region: Option<Rect>,
        source: Affine,
        path: &BezPath,
        transform: Affine,
        action: &Action,
    ) {
        let paint_transform = if transform.determinant() == 0.0 {
            Affine::IDENTITY
        } else {
            transform.inverse() * source
        };
        if let PaintType::Image(Image {
            image: ImageSource::Pixmap(pixmap),
            ..
        }) = &paint_type
        {
            self.pinned_bytes += usize::from(pixmap.width()) * usize::from(pixmap.height()) * 4;
        }
        let composite = self.state.composite;
        let alpha = self.state.alpha;
        let clip = self.state.clip.clone();
        let mask = clip
            .as_ref()
            .filter(|clip| clip.depth > 1)
            .and_then(|clip| self.clip_mask(clip));
        let shape = Drawing {
            paint: paint_type,
            paint_transform,
            region: region.map(|region| (region, source)),
            path,
            transform,
            action,
            stroke: matches!(action, Action::Stroke | Action::Text(_, true))
                .then(|| self.stroke_style(path)),
        };
        let shadow = self.shadow_filter();
        let own_filter = self.state.filter.clone();
        let complete = !matches!(composite, Composite::Compose(Compose::SrcOver));
        let (render, resources) = self.render(complete);
        let layered = complete || alpha < 1.0 || clip.is_some();
        let composite_layer = |render: &mut RenderContext| {
            if !layered {
                return;
            }
            let single = clip.as_deref().and_then(Clip::single);
            render.set_transform(Affine::IDENTITY);
            if let Some((_, rule)) = single {
                render.set_fill_rule(rule);
            }
            #[allow(clippy::cast_possible_truncation)]
            render.push_layer(
                single.map(|(path, _)| path),
                Some(composite.blend_mode()),
                Some(alpha as f32),
                mask.clone(),
                None,
            );
        };
        if let Some(filter) = shadow {
            composite_layer(render);
            render.set_transform(Affine::IDENTITY);
            render.push_layer(None, None, None, None, Some(filter));
            filtered(render, own_filter.as_ref(), |render| {
                shape.paint_into(render, resources);
            });
            render.pop_layer();
            if layered {
                render.pop_layer();
            }
        }
        composite_layer(render);
        filtered(render, own_filter.as_ref(), |render| {
            shape.paint_into(render, resources);
        });
        if layered {
            render.pop_layer();
        }
        if self.pinned_bytes > MAX_PINNED_IMAGE_BYTES && self.layers.is_empty() {
            self.flush();
        }
    }

    #[allow(clippy::cast_possible_truncation)]
    fn shadow_filter(&self) -> Option<Filter> {
        let state = &self.state;
        let (dx, dy) = state.shadow_offset;
        if state.shadow_color.is_transparent()
            || (dx == 0.0 && dy == 0.0 && state.shadow_blur == 0.0)
        {
            return None;
        }
        Some(Filter::from_primitive(FilterPrimitive::DropShadowOnly {
            dx: dx as f32,
            dy: dy as f32,
            std_deviation: blur(state.shadow_blur / 2.0, MAX_SHADOW_SIGMA),
            color: state.shadow_color.in_space(self.profile.color_space()),
            edge_mode: EdgeMode::None,
        }))
    }

    #[allow(clippy::many_single_char_names)]
    pub fn draw_image(&mut self, image: &Bitmap, source: Rect, destination: Rect) {
        let width = f64::from(image.pixmap.width());
        let height = f64::from(image.pixmap.height());
        if self.empty()
            || source.width() == 0.0
            || source.height() == 0.0
            || width == 0.0
            || height == 0.0
        {
            return;
        }
        let scale_x = destination.width() / source.width();
        let scale_y = destination.height() / source.height();
        let clipped = source.intersect(Rect::new(0.0, 0.0, width, height));
        if clipped.width() <= 0.0 || clipped.height() <= 0.0 {
            return;
        }
        let target = Rect::new(
            destination.x0 + (clipped.x0 - source.x0) * scale_x,
            destination.y0 + (clipped.y0 - source.y0) * scale_y,
            destination.x0 + (clipped.x1 - source.x0) * scale_x,
            destination.y0 + (clipped.y1 - source.y0) * scale_y,
        );
        let mapping = Affine::translate((destination.x0, destination.y0))
            * Affine::scale_non_uniform(scale_x, scale_y)
            * Affine::translate((-source.x0, -source.y0));
        let source = if self.float.is_some() {
            let composite = self.state.composite;
            self.render(!matches!(composite, Composite::Compose(Compose::SrcOver)));
            self.float_source(image)
        } else {
            ImageSource::Pixmap(image.pixmap_in(&self.profile))
        };
        let paint = PaintType::Image(Image {
            image: source,
            sampler: ImageSampler {
                x_extend: Extend::Pad,
                y_extend: Extend::Pad,
                quality: if self.state.smoothing {
                    ImageQuality::Medium
                } else {
                    ImageQuality::Low
                },
                alpha: 1.0,
            },
        });
        let transform = self.state.transform;
        let path = target.to_path(0.1);
        self.draw_with(
            paint,
            None,
            transform * mapping,
            &path,
            transform,
            &Action::Fill(Fill::NonZero),
        );
    }

    fn text_offsets(shaped: &text::Shaped, options: &TextOptions) -> (f64, f64) {
        let (left, width) = match shaped.cluster {
            Some((left, right)) => (left, right - left),
            None => (0.0, shaped.width),
        };
        let shift = match (options.align, options.rtl) {
            (TextAlign::Start, false) | (TextAlign::End, true) | (TextAlign::Left, _) => 0.0,
            (TextAlign::Start, true) | (TextAlign::End, false) | (TextAlign::Right, _) => -width,
            (TextAlign::Center, _) => -width / 2.0,
        } - left;
        let (ascent, descent) = (shaped.ascent, shaped.descent);
        let baseline = match options.baseline {
            TextBaseline::Top => ascent,
            TextBaseline::Hanging => shaped.hanging,
            TextBaseline::Middle => (ascent - descent) / 2.0,
            TextBaseline::Alphabetic => 0.0,
            TextBaseline::Ideographic => shaped.ideographic,
            TextBaseline::Bottom => -descent,
        };
        (shift, baseline)
    }

    #[allow(clippy::too_many_arguments)]
    pub fn fill_text(
        &mut self,
        shared: &Shared,
        content: &str,
        position: Point,
        max_width: f64,
        font: &text::FontSpec,
        options: &TextOptions,
        stroke: bool,
    ) {
        if self.empty()
            || !position.x.is_finite()
            || !position.y.is_finite()
            || (!max_width.is_nan() && max_width <= 0.0)
        {
            return;
        }
        let layout = options.shape(content, font);
        if layout.runs.is_empty() {
            return;
        }
        let (shift, baseline) = Self::text_offsets(&layout, options);
        let squeeze = if !max_width.is_nan() && layout.width > max_width {
            max_width / layout.width
        } else {
            1.0
        };
        let transform = self.state.transform
            * Affine::translate((position.x, position.y))
            * Affine::scale_non_uniform(squeeze, 1.0)
            * Affine::translate((shift, baseline));
        if transform.determinant() == 0.0 {
            return;
        }
        let paint = self.paint(stroke).clone();
        let Some((paint_type, region)) = shared.paint(
            &paint,
            self.state.smoothing,
            &self.profile,
            self.float.is_some(),
        ) else {
            return;
        };
        let source = self.state.transform * shared.pattern_transform(&paint);
        self.draw_with(
            paint_type,
            region,
            source,
            &BezPath::new(),
            transform,
            &Action::Text(&layout.runs, stroke),
        );
    }

    pub fn measure_text(content: &str, font: &text::FontSpec, options: &TextOptions) -> [f64; 12] {
        let shaped = options.shape(content, font);
        let (shift, baseline) = Self::text_offsets(&shaped, options);
        let ink = shaped.ink.unwrap_or_default();
        let (ascent, descent) = (shaped.ascent, shaped.descent);
        let em = f64::from(font.size) / (ascent + descent);
        let (em_ascent, em_descent) = if em.is_finite() {
            (ascent * em, descent * em)
        } else {
            (ascent, descent)
        };
        [
            shaped.width,
            -(shift + ink.x0),
            shift + ink.x1,
            -(baseline + ink.y0),
            baseline + ink.y1,
            ascent - baseline,
            descent + baseline,
            em_ascent - baseline,
            em_descent + baseline,
            shaped.hanging - baseline,
            -baseline,
            shaped.ideographic - baseline,
        ]
    }

    #[allow(
        clippy::cast_precision_loss,
        clippy::cast_possible_truncation,
        clippy::cast_sign_loss
    )]
    pub fn query_text(
        content: &str,
        font: &text::FontSpec,
        options: &TextOptions,
        kind: u32,
        (first, second): (f64, f64),
    ) -> Vec<f64> {
        let shaped = options.shape(content, font);
        let (shift, baseline) = Self::text_offsets(&shaped, options);
        let layout = &shaped.layout;
        let line = layout.lines().next().map(|line| *line.metrics());
        let top = line.map_or(0.0, |line| f64::from(line.baseline));
        let to_byte = |index: f64| caret::utf16_to_byte(content, index as usize);
        match kind {
            0 => {
                let y = line.map_or(0.0, |line| {
                    f32::midpoint(line.block_min_coord, line.block_max_coord)
                });
                let byte = caret::index_at(layout, (first - shift) as f32, y);
                vec![caret::byte_to_utf16(content, byte) as f64]
            }
            1 => caret::range_rects(layout, to_byte(first)..to_byte(second), None, false)
                .into_iter()
                .flat_map(|[x, y, width, height]| {
                    [
                        f64::from(x) + shift,
                        f64::from(y) - top + baseline,
                        f64::from(width),
                        f64::from(height),
                    ]
                })
                .collect(),
            2 => {
                let clipped = TextOptions {
                    cluster: Some((first as usize, second as usize)),
                    ..*options
                };
                let ink = clipped.shape(content, font).ink.unwrap_or_default();
                vec![shift + ink.x0, baseline + ink.y0, ink.width(), ink.height()]
            }
            _ => {
                let range = to_byte(first)..to_byte(second);
                let mut clusters: Vec<[f64; 4]> = caret::visual_clusters(layout, false)
                    .into_iter()
                    .filter(|placed| {
                        let text = placed.cluster.text_range();
                        text.start >= range.start && text.end <= range.end
                    })
                    .map(|placed| {
                        let text = placed.cluster.text_range();
                        [
                            caret::byte_to_utf16(content, text.start) as f64,
                            caret::byte_to_utf16(content, text.end) as f64,
                            f64::from(placed.x) + shift,
                            f64::from(placed.cluster.advance()),
                        ]
                    })
                    .collect();
                clusters.sort_by(|a, b| a[0].total_cmp(&b[0]));
                clusters.into_iter().flatten().collect()
            }
        }
    }

    pub fn current_path(&self) -> &BezPath {
        &self.path.path
    }

    pub fn fill_path(&mut self, shared: &Shared, path: &BezPath, rule: Fill) {
        self.draw(shared, path, Affine::IDENTITY, &Action::Fill(rule));
    }

    pub fn fill_current(&mut self, shared: &Shared, rule: Fill) {
        let current = std::mem::take(&mut self.path.path);
        self.draw(shared, &current, Affine::IDENTITY, &Action::Fill(rule));
        self.path.path = current;
    }

    pub fn stroke_path(&mut self, shared: &Shared, device_path: &BezPath) {
        let transform = self.state.transform;
        if transform.determinant() == 0.0 {
            return;
        }
        let mut path = device_path.clone();
        path.apply_affine(transform.inverse());
        self.draw(shared, &path, transform, &Action::Stroke);
    }

    pub fn stroke_current(&mut self, shared: &Shared) {
        let current = std::mem::take(&mut self.path.path);
        self.stroke_path(shared, &current);
        self.path.path = current;
    }

    pub fn fill_rect(&mut self, shared: &Shared, x: f64, y: f64, width: f64, height: f64) {
        if ![x, y, width, height].iter().all(|value| value.is_finite())
            || width == 0.0
            || height == 0.0
        {
            return;
        }
        let path = Rect::new(x, y, x + width, y + height).to_path(0.1);
        let transform = self.state.transform;
        self.draw(shared, &path, transform, &Action::Fill(Fill::NonZero));
    }

    pub fn stroke_rect(&mut self, shared: &Shared, x: f64, y: f64, width: f64, height: f64) {
        if ![x, y, width, height].iter().all(|value| value.is_finite())
            || (width == 0.0 && height == 0.0)
        {
            return;
        }
        let mut path = BezPath::new();
        path.move_to((x, y));
        if width == 0.0 || height == 0.0 {
            path.line_to((x + width, y + height));
            path.close_path();
        } else {
            path.line_to((x + width, y));
            path.line_to((x + width, y + height));
            path.line_to((x, y + height));
            path.close_path();
        }
        let transform = self.state.transform;
        if transform.determinant() == 0.0 {
            return;
        }
        self.draw(shared, &path, transform, &Action::Stroke);
    }

    pub fn clear_rect(&mut self, x: f64, y: f64, width: f64, height: f64) {
        if ![x, y, width, height].iter().all(|value| value.is_finite())
            || width == 0.0
            || height == 0.0
            || self.empty()
        {
            return;
        }
        let path = Rect::new(x, y, x + width, y + height).to_path(0.1);
        let transform = self.state.transform;
        let clip = self.state.clip.clone();
        let mask = clip
            .as_ref()
            .filter(|clip| clip.depth > 1)
            .and_then(|clip| self.clip_mask(clip));
        let (render, _) = self.render(true);
        let single = clip.as_deref().and_then(Clip::single);
        render.set_transform(Affine::IDENTITY);
        if let Some((_, rule)) = single {
            render.set_fill_rule(rule);
        }
        render.push_layer(
            single.map(|(path, _)| path),
            Some(BlendMode::new(Mix::Normal, Compose::DestOut)),
            None,
            mask,
            None,
        );
        render.set_transform(transform);
        render.set_paint_transform(Affine::IDENTITY);
        render.set_paint(PaintType::Solid(AlphaColor::BLACK));
        render.set_fill_rule(Fill::NonZero);
        render.fill_path(&path);
        render.pop_layer();
    }

    pub fn clip(&mut self, path: &BezPath, rule: Fill) {
        let parent = self.state.clip.clone();
        let depth = parent.as_ref().map_or(1, |clip| clip.depth + 1);
        self.state.clip = Some(Arc::new(Clip {
            parent,
            path: path.clone(),
            rule,
            depth,
            mask: OnceLock::new(),
        }));
    }

    pub fn clip_current(&mut self, rule: Fill) {
        let path = self.path.path.clone();
        self.clip(&path, rule);
    }

    pub fn is_point_in_path(path: &BezPath, point: Point, rule: Fill) -> bool {
        if !point.x.is_finite() || !point.y.is_finite() {
            return false;
        }
        let path = &closed(path);
        let winding = path.winding(point);
        let inside = match rule {
            Fill::NonZero => winding != 0,
            Fill::EvenOdd => winding % 2 != 0,
        };
        inside || on_edge(path, point)
    }

    pub fn is_point_in_stroke(&self, device_path: &BezPath, point: Point) -> bool {
        let transform = self.state.transform;
        if !point.x.is_finite() || !point.y.is_finite() || transform.determinant() == 0.0 {
            return false;
        }
        let mut path = path::without_zero_length_segments(device_path);
        path.apply_affine(transform.inverse());
        let outline = vello_cpu::kurbo::stroke(
            path.iter(),
            &self.stroke_style(&path),
            &vello_cpu::kurbo::StrokeOpts::default(),
            0.01,
        );
        let local = transform.inverse() * point;
        outline.winding(local) != 0 || on_edge(&outline, local)
    }

    fn read_float(&mut self, origin: (i64, i64), width: u32, profile: &Profile, out: &mut [f32]) {
        self.flush();
        let conversion = profile::Conversion::new(&self.profile, profile);
        let pixel_count = out.len() / 4;
        out[..pixel_count * 4].fill(0.0);
        let mut rgba_buf = [0_u8; 1024];
        for (target, source, count) in self.read_overlap_rows(origin, width, pixel_count) {
            let (dst_s, dst_e) = (target * 4, (target + count) * 4);
            let (src_s, src_e) = (source * 4, (source + count) * 4);
            if let Some(float) = &self.float {
                crate::simd::unpremultiply_rgba_f32(
                    &float.as_flattened()[src_s..src_e],
                    &mut out[dst_s..dst_e],
                );
            } else {
                let src_bytes = &self.bitmap.data_as_u8_slice()[src_s..src_e];
                for (src_chunk, dst_chunk) in src_bytes
                    .chunks(1024)
                    .zip(out[dst_s..dst_e].chunks_mut(1024))
                {
                    let len = src_chunk.len();
                    crate::simd::unpremultiply_rgba8_bytes(src_chunk, &mut rgba_buf[..len]);
                    crate::simd::u8_to_f32_norm(&rgba_buf[..len], dst_chunk);
                }
            }
            if let Some(conversion) = &conversion {
                for pixel in out[dst_s..dst_e].as_chunks_mut::<4>().0 {
                    let [red, green, blue] = conversion.rgb_f32([pixel[0], pixel[1], pixel[2]]);
                    pixel[0] = red;
                    pixel[1] = green;
                    pixel[2] = blue;
                }
            }
        }
    }

    fn read_overlap_rows(
        &self,
        origin: (i64, i64),
        width: u32,
        pixels: usize,
    ) -> impl Iterator<Item = (usize, usize, usize)> + use<> {
        let rows = pixels.checked_div(width as usize).unwrap_or(0);
        let area = (
            0,
            0,
            i64::from(width),
            i64::try_from(rows).unwrap_or(i64::MAX),
        );
        overlap_rows((self.width, self.height), origin, area, width)
    }

    pub fn get_image_data_f32(
        &mut self,
        origin: (i64, i64),
        width: u32,
        profile: &Profile,
        out: &mut [f32],
    ) {
        self.read_float(origin, width, profile, out);
    }

    pub fn get_image_data(
        &mut self,
        origin: (i64, i64),
        width: u32,
        profile: &Profile,
        out: &mut [u8],
    ) {
        if self.float.is_some() {
            let mut float = vec![0.0; out.len()];
            self.read_float(origin, width, profile, &mut float);
            crate::simd::f32_to_u8_clamped(&float, out);
            return;
        }
        self.flush();
        let pixel_count = out.len() / 4;
        out[..pixel_count * 4].fill(0);
        let src_bytes = self.bitmap.data_as_u8_slice();
        for (target, source, count) in self.read_overlap_rows(origin, width, pixel_count) {
            let (dst_s, dst_e) = (target * 4, (target + count) * 4);
            let (src_s, src_e) = (source * 4, (source + count) * 4);
            crate::simd::unpremultiply_rgba8_bytes(
                &src_bytes[src_s..src_e],
                &mut out[dst_s..dst_e],
            );
        }
        if let Some(conversion) = profile::Conversion::new(&self.profile, profile) {
            conversion.rgba(out);
        }
    }

    pub fn put_image_data_f32(
        &mut self,
        data: &[f32],
        data_width: u32,
        profile: &Profile,
        origin: (i64, i64),
        dirty: (i64, i64, i64, i64),
    ) {
        self.flush();
        let conversion = profile::Conversion::new(profile, &self.profile);
        let data_pixels = data.len() / 4;
        let mut float_buf = [0.0_f32; 1024];
        let mut u8_buf = [0_u8; 1024];
        for (source, target, count) in
            overlap_rows((self.width, self.height), origin, dirty, data_width)
        {
            let usable = count.min(data_pixels.saturating_sub(source));
            if usable == 0 {
                continue;
            }
            let (src_s, src_e) = (source * 4, (source + usable) * 4);
            let (dst_s, dst_e) = (target * 4, (target + usable) * 4);
            match (&conversion, &mut self.float) {
                (None, Some(float)) => {
                    crate::simd::premultiply_rgba_f32(
                        &data[src_s..src_e],
                        &mut float.as_flattened_mut()[dst_s..dst_e],
                    );
                }
                (Some(conversion), Some(float)) => {
                    for (src_px, dst_px) in data[src_s..src_e]
                        .as_chunks::<4>()
                        .0
                        .iter()
                        .zip(&mut float[target..target + usable])
                    {
                        let [red, green, blue] =
                            conversion.rgb_f32([src_px[0], src_px[1], src_px[2]]);
                        *dst_px = image::premultiply_f32([red, green, blue, src_px[3]]);
                    }
                }
                (None, None) => {
                    let dst_bytes = &mut self.bitmap.data_as_u8_slice_mut()[dst_s..dst_e];
                    for (src_chunk, dst_chunk) in data[src_s..src_e]
                        .chunks(1024)
                        .zip(dst_bytes.chunks_mut(1024))
                    {
                        let len = src_chunk.len();
                        crate::simd::f32_to_u8_clamped(src_chunk, &mut u8_buf[..len]);
                        crate::simd::premultiply_rgba8_bytes(&u8_buf[..len], dst_chunk);
                    }
                }
                (Some(conversion), None) => {
                    let dst_bytes = &mut self.bitmap.data_as_u8_slice_mut()[dst_s..dst_e];
                    for (src_chunk, dst_chunk) in data[src_s..src_e]
                        .chunks(1024)
                        .zip(dst_bytes.chunks_mut(1024))
                    {
                        let len = src_chunk.len();
                        for (src_px, tmp_px) in src_chunk
                            .as_chunks::<4>()
                            .0
                            .iter()
                            .zip(float_buf[..len].as_chunks_mut::<4>().0)
                        {
                            let [red, green, blue] =
                                conversion.rgb_f32([src_px[0], src_px[1], src_px[2]]);
                            *tmp_px = [red, green, blue, src_px[3]];
                        }
                        crate::simd::f32_to_u8_clamped(&float_buf[..len], &mut u8_buf[..len]);
                        crate::simd::premultiply_rgba8_bytes(&u8_buf[..len], dst_chunk);
                    }
                }
            }
        }
        self.written();
    }

    pub fn put_image_data(
        &mut self,
        data: &[u8],
        data_width: u32,
        profile: &Profile,
        origin: (i64, i64),
        dirty: (i64, i64, i64, i64),
    ) {
        if self.float.is_some() {
            let mut float = vec![0.0_f32; data.len()];
            crate::simd::u8_to_f32_norm(data, &mut float);
            self.put_image_data_f32(&float, data_width, profile, origin, dirty);
            return;
        }
        self.flush();
        let conversion = profile::Conversion::new(profile, &self.profile);
        let data_pixels = data.len() / 4;
        let pixels_bytes = self.bitmap.data_as_u8_slice_mut();
        let mut conv_buf = [0_u8; 1024];
        for (source, target, count) in
            overlap_rows((self.width, self.height), origin, dirty, data_width)
        {
            let usable = count.min(data_pixels.saturating_sub(source));
            if usable == 0 {
                continue;
            }
            let (src_s, src_e) = (source * 4, (source + usable) * 4);
            let (dst_s, dst_e) = (target * 4, (target + usable) * 4);
            if let Some(conversion) = &conversion {
                for (src_chunk, dst_chunk) in data[src_s..src_e]
                    .chunks(1024)
                    .zip(pixels_bytes[dst_s..dst_e].chunks_mut(1024))
                {
                    let len = src_chunk.len();
                    conv_buf[..len].copy_from_slice(src_chunk);
                    conversion.rgba(&mut conv_buf[..len]);
                    crate::simd::premultiply_rgba8_bytes(&conv_buf[..len], dst_chunk);
                }
            } else {
                crate::simd::premultiply_rgba8_bytes(
                    &data[src_s..src_e],
                    &mut pixels_bytes[dst_s..dst_e],
                );
            }
        }
        self.written();
    }

    fn written(&mut self) {
        self.blank = false;
        self.generation = self.generation.wrapping_add(1);
        if self.opaque {
            self.force_opaque();
        }
    }

    pub fn png(&mut self) -> Vec<u8> {
        let (width, height) = (self.width, self.height);
        if self.empty() {
            return Vec::new();
        }
        if self.float.is_some() {
            let mut float = vec![0.0; usize::from(width) * usize::from(height) * 4];
            let profile = self.profile.clone();
            self.read_float((0, 0), u32::from(width), &profile, &mut float);
            return image::encode_png16(&float, width, height, &profile);
        }
        let mut rgba = vec![0; usize::from(width) * usize::from(height) * 4];
        let profile = self.profile.clone();
        self.get_image_data((0, 0), u32::from(width), &profile, &mut rgba);
        image::encode_png(&rgba, width, height, &profile)
    }
}

const MAX_DASH_COUNT: f64 = 1_000_000.0;
const MAX_PINNED_IMAGE_BYTES: usize = 100 * 1024 * 1024;
const MAX_SHADOW_SIGMA: f64 = 128.0;
const MAX_FILTER_SIGMA: f64 = 532.0;

#[allow(clippy::cast_possible_truncation)]
fn blur(std_deviation: f64, max: f64) -> f32 {
    std_deviation.clamp(0.0, max) as f32
}

#[allow(clippy::cast_possible_truncation, clippy::cast_sign_loss)]
fn filter_graph(
    ops: &[f64],
    colors: &[String],
    current: Color,
    space: ColorSpace,
) -> Option<Filter> {
    let mut cursor = ops.iter().map(|&value| value as f32).peekable();
    let mut next = move || cursor.next();
    let mut graph = FilterGraph::new();
    let mut output = None;
    while let Some(kind) = next() {
        let mut value = || next().unwrap_or(0.0);
        let primitive = match kind as u32 {
            1 => FilterPrimitive::gaussian_blur(
                blur(value().into(), MAX_FILTER_SIGMA),
                EdgeMode::None,
            ),
            2 => {
                let (dx, dy, std_deviation) = (value(), value(), value());
                let index = value() as usize;
                let opacity = value();
                let mut color = colors
                    .get(index)
                    .and_then(|text| color::parse(text, current))
                    .unwrap_or(Color::BLACK)
                    .in_space(space);
                color.components[3] *= opacity.clamp(0.0, 1.0);
                FilterPrimitive::DropShadow {
                    dx,
                    dy,
                    std_deviation: blur(std_deviation.into(), MAX_FILTER_SIGMA),
                    color,
                    edge_mode: EdgeMode::None,
                }
            }
            3 => FilterPrimitive::ColorMatrix {
                matrix: std::array::from_fn(|_| value()),
            },
            4 => {
                let mut function = || {
                    let kind = value() as u32;
                    let mut list = || (0..value() as usize).map(|_| value()).collect();
                    match kind {
                        1 => Some(TransferFunction::Identity),
                        2 => Some(TransferFunction::Table { values: list() }),
                        3 => Some(TransferFunction::Discrete { values: list() }),
                        4 => Some(TransferFunction::Linear {
                            slope: value(),
                            intercept: value(),
                        }),
                        5 => Some(TransferFunction::Gamma {
                            amplitude: value(),
                            exponent: value(),
                            offset: value(),
                        }),
                        _ => None,
                    }
                };
                FilterPrimitive::ComponentTransfer {
                    red_function: function(),
                    green_function: function(),
                    blue_function: function(),
                    alpha_function: function(),
                }
            }
            5 => {
                let size = value() as u32;
                let (divisor, bias, preserve_alpha) = (value(), value(), value() != 0.0);
                FilterPrimitive::ConvolveMatrix {
                    kernel: ConvolutionKernel {
                        size,
                        values: (0..size * size).map(|_| value()).collect(),
                        divisor,
                        bias,
                        preserve_alpha,
                    },
                }
            }
            _ => return None,
        };
        output = Some(graph.add(primitive, None));
    }
    graph.set_output(output?);
    Some(Filter {
        graph: Arc::new(graph),
    })
}

fn chain(first: Option<Filter>, second: Option<Filter>) -> Option<Filter> {
    let (Some(first), Some(second)) = (&first, &second) else {
        return first.or(second);
    };
    let mut graph = FilterGraph::new();
    let mut output = None;
    for primitive in first
        .graph
        .primitives()
        .iter()
        .chain(second.graph.primitives())
    {
        output = Some(graph.add(primitive.clone(), None));
    }
    graph.set_output(output?);
    Some(Filter {
        graph: Arc::new(graph),
    })
}

fn closed(path: &BezPath) -> BezPath {
    let mut out = BezPath::new();
    let mut open = false;
    for element in path.elements() {
        match element {
            PathEl::MoveTo(_) => {
                if open {
                    out.close_path();
                }
                open = true;
            }
            PathEl::ClosePath => open = false,
            _ => {}
        }
        out.push(*element);
    }
    if open {
        out.close_path();
    }
    out
}

fn on_edge(path: &BezPath, point: Point) -> bool {
    path.segments()
        .any(|segment| segment.nearest(point, 1e-6).distance_sq < 1e-12)
}
