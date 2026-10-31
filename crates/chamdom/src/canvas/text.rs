use std::borrow::Cow;
use std::ops::Range;

use parley::{
    BaseDirection, FontFamily, FontFeatures, FontStyle, FontWeight, FontWidth, Layout,
    StyleProperty,
};
use skrifa::instance::{LocationRef, NormalizedCoord, Size};
use skrifa::raw::TableProvider;
use skrifa::{FontRef, GlyphId, MetadataProvider, Tag};
use vello_cpu::Glyph;
use vello_cpu::kurbo::Rect;
use vello_cpu::peniko::FontData;

#[derive(Clone, Debug)]
pub struct FontSpec {
    pub family: String,
    pub size: f32,
    pub weight: f32,
    pub style: u32,
    pub stretch: f32,
    pub kerning: bool,
    pub fonts: u32,
}

impl Default for FontSpec {
    fn default() -> Self {
        Self {
            family: "sans-serif".to_owned(),
            size: 10.0,
            weight: 400.0,
            style: 0,
            stretch: 100.0,
            kerning: true,
            fonts: 0,
        }
    }
}

pub struct GlyphRun {
    pub font: FontData,
    pub size: f32,
    pub coords: Vec<i16>,
    pub glyphs: Vec<Glyph>,
}

pub struct Shaped {
    pub runs: Vec<GlyphRun>,
    pub width: f64,
    pub ascent: f64,
    pub descent: f64,
    pub hanging: f64,
    pub ideographic: f64,
    pub ink: Option<Rect>,
    pub cluster: Option<(f64, f64)>,
    pub layout: Layout<u32>,
}

fn glyph_bounds(run: &GlyphRun) -> Option<Rect> {
    let font = FontRef::from_index(run.font.data.as_ref(), run.font.index).ok()?;
    let coords: Vec<NormalizedCoord> = run
        .coords
        .iter()
        .map(|&bits| NormalizedCoord::from_bits(bits))
        .collect();
    let metrics = font.glyph_metrics(Size::new(run.size), LocationRef::new(&coords));
    run.glyphs
        .iter()
        .filter_map(|glyph| {
            let bounds = metrics.bounds(GlyphId::new(glyph.id))?;
            let rect = Rect::new(
                f64::from(glyph.x + bounds.x_min),
                f64::from(glyph.y - bounds.y_max),
                f64::from(glyph.x + bounds.x_max),
                f64::from(glyph.y - bounds.y_min),
            );
            (rect.width() > 0.0 || rect.height() > 0.0).then_some(rect)
        })
        .reduce(|a, b| a.union(b))
}

fn font_baselines(font: &FontData, size: f32) -> (Option<f64>, Option<f64>) {
    let read = || {
        let font = FontRef::from_index(font.data.as_ref(), font.index).ok()?;
        let scale = f64::from(size) / f64::from(font.head().ok()?.units_per_em());
        let axis = font.base().ok()?.horiz_axis()?.ok()?;
        let tags = axis.base_tag_list()?.ok()?.baseline_tags();
        let scripts = axis.base_script_list().ok()?;
        let records = scripts.base_script_records();
        let record = [Tag::new(b"latn"), Tag::new(b"DFLT")]
            .iter()
            .find_map(|tag| {
                records
                    .iter()
                    .find(|record| record.base_script_tag() == *tag)
            })
            .or_else(|| records.first())?;
        let values = record
            .base_script(scripts.offset_data())
            .ok()?
            .base_values()?
            .ok()?;
        let coordinates = values.base_coords();
        let baseline = |name: &[u8; 4]| {
            let index = tags.iter().position(|tag| tag.get() == Tag::new(name))?;
            let coordinate = coordinates.get(index).ok()?.coordinate();
            Some(f64::from(coordinate) * scale)
        };
        Some((baseline(b"hang"), baseline(b"ideo")))
    };
    read().unwrap_or_default()
}

pub fn layout(text: &str, font: &FontSpec, spacing: (f32, f32), rtl: bool) -> Layout<u32> {
    let text = normalize(text);
    let source = if text.is_empty() { " " } else { text.as_str() };
    crate::layout::with_text(font.fonts, |fonts, layout| {
        let mut builder = layout.ranged_builder(fonts, source, 1.0, false);
        builder.set_base_direction(if rtl {
            BaseDirection::Rtl
        } else {
            BaseDirection::Ltr
        });
        builder.push_default(StyleProperty::FontFamily(FontFamily::Source(Cow::Owned(
            format!("{}, sans-serif", font.family),
        ))));
        builder.push_default(StyleProperty::FontSize(font.size));
        builder.push_default(StyleProperty::FontWeight(FontWeight::new(font.weight)));
        builder.push_default(StyleProperty::FontStyle(match font.style {
            1 => FontStyle::Italic,
            2 => FontStyle::Oblique(None),
            _ => FontStyle::Normal,
        }));
        builder.push_default(StyleProperty::FontWidth(FontWidth::from_percentage(
            font.stretch,
        )));
        builder.push_default(StyleProperty::LetterSpacing(spacing.0));
        builder.push_default(StyleProperty::WordSpacing(spacing.1));
        if !font.kerning {
            builder.push_default(StyleProperty::FontFeatures(FontFeatures::Source(
                Cow::Borrowed("\"kern\" 0"),
            )));
        }
        let mut layout: Layout<u32> = builder.build(source);
        layout.break_all_lines(None);
        layout
    })
}

fn normalize(text: &str) -> String {
    text.chars()
        .map(|character| {
            if matches!(character, '\t' | '\n' | '\x0c' | '\r') {
                ' '
            } else {
                character
            }
        })
        .collect()
}

pub fn shape(
    text: &str,
    font: &FontSpec,
    spacing: (f32, f32),
    rtl: bool,
    range: Option<&Range<usize>>,
) -> Shaped {
    let layout = layout(text, font, spacing, rtl);
    let mut runs: Vec<GlyphRun> = Vec::new();
    let mut ascent = 0.0;
    let mut descent = 0.0;
    let mut baselines = (None, None);
    let mut width = 0.0;
    let mut bounds: Option<(f32, f32)> = None;
    if let Some(line) = layout.lines().next() {
        let baseline = line.metrics().baseline;
        width = line.metrics().advance;
        let mut first = true;
        for placed in crate::layout::caret::visual_clusters(&layout, false) {
            let cluster = &placed.cluster;
            if first {
                ascent = placed.ascent;
                descent = placed.descent;
                baselines = font_baselines(cluster.run().font(), cluster.run().font_size());
                first = false;
            }
            let advance = cluster.advance();
            if let Some(range) = range {
                let text_range = cluster.text_range();
                if text_range.start < range.start || text_range.end > range.end {
                    continue;
                }
                bounds = Some(
                    bounds.map_or((placed.x, placed.x + advance), |(left, right)| {
                        (left.min(placed.x), right.max(placed.x + advance))
                    }),
                );
            }
            let run = cluster.run();
            let font = run.font();
            let same = runs.last().is_some_and(|last| {
                last.font.data.id() == font.data.id()
                    && last.font.index == font.index
                    && last.size.total_cmp(&run.font_size()).is_eq()
            });
            if !same {
                runs.push(GlyphRun {
                    font: font.clone(),
                    size: run.font_size(),
                    coords: run
                        .normalized_coords()
                        .iter()
                        .map(|coord| coord.to_bits())
                        .collect(),
                    glyphs: Vec::new(),
                });
            }
            let glyphs = &mut runs.last_mut().expect("a run was just pushed").glyphs;
            let mut x = placed.x;
            for glyph in cluster.glyphs() {
                glyphs.push(Glyph {
                    id: glyph.id,
                    x: x + glyph.x,
                    y: placed.baseline + glyph.y - baseline,
                });
                x += glyph.advance;
            }
        }
    }
    let mut shaped = Shaped {
        runs,
        width: f64::from(width),
        ascent: f64::from(ascent),
        descent: f64::from(descent),
        hanging: baselines.0.unwrap_or(f64::from(ascent) * 0.8),
        ideographic: baselines.1.unwrap_or(-f64::from(descent)),
        ink: None,
        cluster: bounds.map(|(left, right)| (f64::from(left), f64::from(right))),
        layout,
    };
    if text.is_empty() {
        shaped.runs.clear();
        shaped.width = 0.0;
    }
    shaped.ink = shaped
        .runs
        .iter()
        .filter_map(glyph_bounds)
        .reduce(|a, b| a.union(b));
    shaped
}
