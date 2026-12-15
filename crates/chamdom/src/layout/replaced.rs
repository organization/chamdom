use html5ever::{LocalName, local_name, ns};
use style::properties::ComputedValues;
use style::values::computed::Appearance;
use taffy::Size;

use super::text_style;
use crate::element::ElementRecord;
use crate::tree::{NaturalSize, NodeId, Tree};

fn number_attribute(tree: &Tree, element: NodeId, name: &html5ever::LocalName) -> Option<f32> {
    tree.element(element)?
        .attribute(&ns!(), name)?
        .trim()
        .parse::<f32>()
        .ok()
        .filter(|value| value.is_finite() && *value >= 0.0)
}

pub(super) fn unsigned_attribute(
    tree: &Tree,
    element: NodeId,
    name: &html5ever::LocalName,
) -> Option<u32> {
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

pub(super) fn fills_width(tree: &Tree, element: NodeId) -> bool {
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

pub(super) fn keeps_ratio(tree: &Tree, element: NodeId, intrinsic: Size<f32>) -> bool {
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

pub(super) fn replaced_size(
    tree: &Tree,
    element: NodeId,
    style: &ComputedValues,
) -> Option<Size<f32>> {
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
