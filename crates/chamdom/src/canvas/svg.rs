use std::collections::HashMap;

use quick_xml::XmlVersion;
use quick_xml::events::{BytesStart, Event};
use quick_xml::reader::Reader;
use vello_cpu::kurbo::{Affine, BezPath, Circle, Ellipse, Line, Rect, Shape};
use vello_cpu::peniko::Fill;

use super::path::{arc_tolerance, float_number, svg_path};
use super::{Bitmap, Color, Context2D, NumberProperty, Paint, Profile, Shared, color};

const MAX_SIDE: f64 = 16_384.0;

#[derive(Clone)]
struct Style {
    transform: Affine,
    fill: Option<Color>,
    stroke: Option<Color>,
    stroke_width: f64,
    fill_rule: Fill,
    fill_opacity: f32,
    stroke_opacity: f32,
    hidden: bool,
}

pub(crate) const HIDDEN: [&str; 10] = [
    "defs",
    "clipPath",
    "mask",
    "pattern",
    "symbol",
    "marker",
    "linearGradient",
    "radialGradient",
    "filter",
    "style",
];

fn attributes(start: &BytesStart) -> HashMap<String, String> {
    let mut map = HashMap::new();
    for attribute in start.attributes().flatten() {
        let key = attribute.key.local_name().as_ref().to_owned();
        if let Ok(value) = attribute.normalized_value(XmlVersion::Implicit1_0) {
            map.insert(key, value.into_owned());
        }
    }
    if let Some(style) = map.get("style").cloned() {
        for declaration in style.split(';') {
            if let Some((name, value)) = declaration.split_once(':') {
                map.insert(name.trim().to_owned(), value.trim().to_owned());
            }
        }
    }
    map
}

fn number(value: Option<&String>) -> Option<f64> {
    let value = value?.trim();
    float_number(value.strip_suffix("px").unwrap_or(value))
}

pub(crate) fn numbers(text: &str) -> Vec<f64> {
    text.split(|character: char| character == ',' || character.is_whitespace())
        .filter_map(float_number)
        .collect()
}

pub(crate) fn view_box(text: &str) -> Option<Rect> {
    match numbers(text)[..] {
        [x, y, width, height] if width > 0.0 && height > 0.0 => {
            Some(Rect::new(x, y, x + width, y + height))
        }
        _ => None,
    }
}

pub(crate) fn view_box_transform(view_box: Rect, area: Rect) -> Affine {
    let scale = (area.width() / view_box.width()).min(area.height() / view_box.height());
    let x = area.x0 + (area.width() - view_box.width() * scale) / 2.0 - view_box.x0 * scale;
    let y = area.y0 + (area.height() - view_box.height() * scale) / 2.0 - view_box.y0 * scale;
    Affine::new([scale, 0.0, 0.0, scale, x, y])
}

pub(crate) fn transform(text: &str) -> Affine {
    let mut affine = Affine::IDENTITY;
    for item in text.split_inclusive(')') {
        let Some((name, arguments)) = item.split_once('(') else {
            continue;
        };
        let values = numbers(arguments.trim_end_matches(')'));
        let value = |index: usize| values.get(index).copied().unwrap_or(0.0);
        affine *= match name.trim().trim_start_matches(',').trim() {
            "matrix" if values.len() == 6 => {
                Affine::new([value(0), value(1), value(2), value(3), value(4), value(5)])
            }
            "translate" => Affine::translate((value(0), value(1))),
            "scale" => {
                Affine::scale_non_uniform(value(0), values.get(1).copied().unwrap_or(value(0)))
            }
            "rotate" => {
                let center = (value(1), value(2));
                Affine::translate(center)
                    * Affine::rotate(value(0).to_radians())
                    * Affine::translate((-center.0, -center.1))
            }
            "skewX" => Affine::skew(value(0).to_radians().tan(), 0.0),
            "skewY" => Affine::skew(0.0, value(0).to_radians().tan()),
            _ => Affine::IDENTITY,
        };
    }
    affine
}

fn paint(value: Option<&String>, inherited: Option<Color>) -> Option<Color> {
    match value.map(|value| value.trim()) {
        None => inherited,
        Some("none") => None,
        Some(text) => color::parse(text, Color::BLACK),
    }
}

pub(crate) fn length(value: Option<&String>, basis: f64) -> Option<f64> {
    let text = value?.trim();
    match text.strip_suffix('%') {
        Some(percent) => float_number(percent.trim()).map(|percent| percent / 100.0 * basis),
        None => number(value),
    }
}

pub(crate) fn shape(
    name: &str,
    attributes: &HashMap<String, String>,
    (width, height): (f64, f64),
) -> Option<BezPath> {
    let diagonal = width.hypot(height) / std::f64::consts::SQRT_2;
    let value = |key: &str| {
        let basis = match key {
            "x" | "width" | "cx" | "rx" | "x1" | "x2" => width,
            "y" | "height" | "cy" | "ry" | "y1" | "y2" => height,
            _ => diagonal,
        };
        length(attributes.get(key), basis).unwrap_or(0.0)
    };
    let path = match name {
        "rect" => Rect::new(
            value("x"),
            value("y"),
            value("x") + value("width"),
            value("y") + value("height"),
        )
        .to_path(0.1),
        "circle" => {
            let radius = value("r");
            Circle::new((value("cx"), value("cy")), radius).to_path(arc_tolerance(radius))
        }
        "ellipse" => {
            let radii = (value("rx"), value("ry"));
            Ellipse::new((value("cx"), value("cy")), radii, 0.0)
                .to_path(arc_tolerance(radii.0.abs().max(radii.1.abs())))
        }
        "line" => Line::new((value("x1"), value("y1")), (value("x2"), value("y2"))).to_path(0.1),
        "polyline" | "polygon" => {
            let points = numbers(attributes.get("points")?);
            let mut path = BezPath::new();
            for (index, &[x, y]) in points.as_chunks::<2>().0.iter().enumerate() {
                if index == 0 {
                    path.move_to((x, y));
                } else {
                    path.line_to((x, y));
                }
            }
            if name == "polygon" {
                path.close_path();
            }
            path
        }
        "path" => svg_path(attributes.get("d")?)?,
        _ => return None,
    };
    Some(path)
}

fn draw(context: &mut Context2D, shared: &Shared, path: &BezPath, style: &Style) {
    if let Some(fill) = style.fill {
        context.set_paint(false, Paint::Color(fill.multiply_alpha(style.fill_opacity)));
        context.fill_path(shared, &(style.transform * path.clone()), style.fill_rule);
    }
    if let Some(stroke) = style.stroke.filter(|_| style.stroke_width > 0.0) {
        context.set_transform(style.transform);
        context.set_paint(
            true,
            Paint::Color(stroke.multiply_alpha(style.stroke_opacity)),
        );
        context.set_number(NumberProperty::LineWidth, style.stroke_width);
        context.stroke_path(shared, &(style.transform * path.clone()));
        context.set_transform(Affine::IDENTITY);
    }
}

fn styled(style: &Style, name: &str, attributes: &HashMap<String, String>) -> Style {
    Style {
        hidden: style.hidden
            || HIDDEN.contains(&name)
            || attributes
                .get("display")
                .is_some_and(|value| value == "none"),
        transform: style.transform
            * attributes
                .get("transform")
                .map_or(Affine::IDENTITY, |text| transform(text)),
        fill: paint(attributes.get("fill"), style.fill),
        stroke: paint(attributes.get("stroke"), style.stroke),
        stroke_width: number(attributes.get("stroke-width")).unwrap_or(style.stroke_width),
        fill_rule: match attributes.get("fill-rule").map(String::as_str) {
            Some("evenodd") => Fill::EvenOdd,
            Some("nonzero") => Fill::NonZero,
            _ => style.fill_rule,
        },
        fill_opacity: opacity(attributes.get("fill-opacity"), style.fill_opacity)
            * opacity(attributes.get("opacity"), 1.0),
        stroke_opacity: opacity(attributes.get("stroke-opacity"), style.stroke_opacity)
            * opacity(attributes.get("opacity"), 1.0),
    }
}

#[allow(clippy::cast_possible_truncation)]
fn opacity(value: Option<&String>, inherited: f32) -> f32 {
    let Some(text) = value.map(|value| value.trim()) else {
        return inherited;
    };
    let parsed = match text.strip_suffix('%') {
        Some(percent) => percent
            .trim()
            .parse::<f64>()
            .ok()
            .map(|value| value / 100.0),
        None => text.parse::<f64>().ok(),
    };
    parsed
        .filter(|value| value.is_finite())
        .map_or(inherited, |value| value.clamp(0.0, 1.0) as f32)
}

fn root_size(attributes: &HashMap<String, String>) -> (f64, f64, Option<Rect>) {
    let view_box = attributes.get("viewBox").and_then(|text| view_box(text));
    let (width, height) = match (
        number(attributes.get("width")),
        number(attributes.get("height")),
        view_box,
    ) {
        (Some(width), Some(height), _) => (width, height),
        (width, height, Some(view_box)) => (
            width.unwrap_or(view_box.width()),
            height.unwrap_or(view_box.height()),
        ),
        (width, height, None) => (width.unwrap_or(300.0), height.unwrap_or(150.0)),
    };
    (
        width.clamp(0.0, MAX_SIDE),
        height.clamp(0.0, MAX_SIDE),
        view_box,
    )
}

#[allow(clippy::cast_possible_truncation, clippy::cast_sign_loss)]
pub fn size(bytes: &[u8]) -> Option<(usize, usize)> {
    let mut reader = Reader::from_str(std::str::from_utf8(bytes).ok()?);
    loop {
        match reader.read_event().ok()? {
            Event::Start(start) | Event::Empty(start) => {
                if start.local_name().as_ref() != "svg" {
                    return None;
                }
                let (width, height, _) = root_size(&attributes(&start));
                return Some((width.ceil() as usize, height.ceil() as usize));
            }
            Event::Eof => return None,
            _ => {}
        }
    }
}

#[allow(clippy::cast_possible_truncation, clippy::cast_sign_loss)]
pub fn decode(bytes: &[u8]) -> Option<Bitmap> {
    let text = std::str::from_utf8(bytes).ok()?;
    let mut reader = Reader::from_str(text);
    let mut stack: Vec<Style> = Vec::new();
    let mut context: Option<Context2D> = None;
    let mut viewport = (0.0, 0.0);
    let shared = Shared::default();
    loop {
        let (start, empty) = match reader.read_event().ok()? {
            Event::Start(start) => (start, false),
            Event::Empty(start) => (start, true),
            Event::End(_) => {
                stack.pop();
                continue;
            }
            Event::Eof => break,
            _ => continue,
        };
        let name = start.local_name();
        let attributes = attributes(&start);
        let Some(parent) = stack.last() else {
            if name.as_ref() != "svg" {
                return None;
            }
            let (width, height, view_box) = root_size(&attributes);
            viewport = view_box.map_or((width, height), |view_box| {
                (view_box.width(), view_box.height())
            });
            let transform = view_box.map_or(Affine::IDENTITY, |view_box| {
                view_box_transform(view_box, Rect::new(0.0, 0.0, width, height))
            });
            if !super::image::fits(width.ceil() as usize, height.ceil() as usize) {
                return None;
            }
            context = Some(Context2D::new(
                width.ceil() as u32,
                height.ceil() as u32,
                Profile::srgb(),
                false,
            ));
            let root = Style {
                transform: Affine::IDENTITY,
                fill: Some(Color::BLACK),
                stroke: None,
                stroke_width: 1.0,
                fill_rule: Fill::NonZero,
                fill_opacity: 1.0,
                stroke_opacity: 1.0,
                hidden: false,
            };
            stack.push(styled(&Style { transform, ..root }, "svg", &attributes));
            continue;
        };
        let style = styled(parent, name.as_ref(), &attributes);
        if let (false, Some(context), Some(path)) = (
            style.hidden,
            context.as_mut(),
            shape(name.as_ref(), &attributes, viewport),
        ) {
            draw(context, &shared, &path, &style);
        }
        if !empty {
            stack.push(style);
        }
    }
    let mut context = context?;
    context.flush();
    Some(Bitmap::new(context.bitmap, Profile::srgb()))
}
