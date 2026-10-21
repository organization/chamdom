use std::borrow::Cow;

use parley::{
    FontFamily, FontStyle, FontWeight, FontWidth, Layout, PositionedLayoutItem, StyleProperty,
};
use skrifa::instance::{LocationRef, NormalizedCoord, Size};
use skrifa::{FontRef, GlyphId, MetadataProvider};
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
}

impl Default for FontSpec {
    fn default() -> Self {
        Self {
            family: "sans-serif".to_owned(),
            size: 10.0,
            weight: 400.0,
            style: 0,
            stretch: 100.0,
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
    pub ink: Option<Rect>,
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

pub fn shape(text: &str, font: &FontSpec, letter_spacing: f32, word_spacing: f32) -> Shaped {
    let text: String = text
        .chars()
        .map(|character| {
            if matches!(character, '\t' | '\n' | '\x0c' | '\r') {
                ' '
            } else {
                character
            }
        })
        .collect();
    let source = if text.is_empty() { " " } else { text.as_str() };
    let mut shaped = crate::layout::with_text(|context| {
        let mut builder = context
            .layout
            .ranged_builder(&mut context.fonts, source, 1.0, false);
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
        builder.push_default(StyleProperty::LetterSpacing(letter_spacing));
        builder.push_default(StyleProperty::WordSpacing(word_spacing));
        let mut layout: Layout<u32> = builder.build(source);
        layout.break_all_lines(None);
        let mut runs = Vec::new();
        let mut ascent = 0.0;
        let mut descent = 0.0;
        let mut width = 0.0;
        if let Some(line) = layout.lines().next() {
            let baseline = line.metrics().baseline;
            width = line.metrics().advance;
            for item in line.items() {
                let PositionedLayoutItem::GlyphRun(glyph_run) = item else {
                    continue;
                };
                let run = glyph_run.run();
                let metrics = run.font_metrics();
                if runs.is_empty() {
                    ascent = metrics.ascent;
                    descent = metrics.descent;
                }
                runs.push(GlyphRun {
                    font: run.font().clone(),
                    size: run.font_size(),
                    coords: run
                        .normalized_coords()
                        .iter()
                        .map(|coord| coord.to_bits())
                        .collect(),
                    glyphs: glyph_run
                        .positioned_glyphs()
                        .map(|glyph| Glyph {
                            id: glyph.id,
                            x: glyph.x,
                            y: glyph.y - baseline,
                        })
                        .collect(),
                });
            }
        }
        Shaped {
            runs,
            width: f64::from(width),
            ascent: f64::from(ascent),
            descent: f64::from(descent),
            ink: None,
        }
    });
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
