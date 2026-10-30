use std::borrow::Cow;
use std::fmt::Write;

use cssparser::Parser;
use selectors::matching::QuirksMode;
use style::color::{AbsoluteColor, ColorSpace};
use style::custom_properties::AttrTaint;
use style::parser::ParserContext;
use style::stylesheets::{CssRuleType, Origin};
use style::values::specified::Color;
use style_traits::{ParsingMode, ToCss};
use vello_cpu::color::{AlphaColor, Srgb};

use crate::select::URL_DATA;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Rgba(pub [u8; 4]);

impl Rgba {
    pub const BLACK: Self = Self([0, 0, 0, 255]);
    pub const TRANSPARENT: Self = Self([0, 0, 0, 0]);

    pub fn to_alpha_color(self) -> AlphaColor<Srgb> {
        AlphaColor::from_rgba8(self.0[0], self.0[1], self.0[2], self.0[3])
    }

    pub fn is_transparent(self) -> bool {
        self.0[3] == 0
    }

    pub fn serialize(self) -> String {
        let [red, green, blue, alpha] = self.0;
        let mut text = String::new();
        if alpha == 255 {
            write!(text, "#{red:02x}{green:02x}{blue:02x}").expect("writing to a String");
        } else {
            write!(
                text,
                "rgba({red}, {green}, {blue}, {})",
                serialize_alpha(alpha)
            )
            .expect("writing to a String");
        }
        text
    }
}

fn serialize_alpha(alpha: u8) -> String {
    if alpha == 0 {
        return "0".to_owned();
    }
    let value = f64::from(alpha) / 255.0;
    let two = (value * 100.0).round() / 100.0;
    #[allow(clippy::cast_possible_truncation)]
    let back = (two * 255.0).round() as i64;
    let rounded = if back == i64::from(alpha) {
        two
    } else {
        (value * 1000.0).round() / 1000.0
    };
    format!("{rounded}")
}

#[allow(clippy::cast_possible_truncation, clippy::cast_sign_loss)]
fn channel(value: f32) -> u8 {
    (value.clamp(0.0, 1.0) * 255.0).round() as u8
}

pub fn to_rgba(color: &AbsoluteColor) -> Rgba {
    let srgb = color.into_srgb_legacy();
    let [red, green, blue, alpha] = *srgb.raw_components();
    Rgba([channel(red), channel(green), channel(blue), channel(alpha)])
}

fn parse_absolute(text: &str, current: &AbsoluteColor, exact: bool) -> Option<AbsoluteColor> {
    crate::styling::enable_preferences();
    let context = ParserContext::new(
        Origin::Author,
        &URL_DATA,
        Some(CssRuleType::Style),
        ParsingMode::DEFAULT,
        QuirksMode::NoQuirks,
        Cow::default(),
        None,
        None,
        AttrTaint::default(),
    );
    let mut parser = Parser::new(text);
    let computed = Color::parse_and_compute(&context, &mut parser, None).ok()?;
    if exact && parser.expect_exhausted().is_err() {
        return None;
    }
    Some(computed.resolve_to_absolute(current))
}

pub fn parse(text: &str, current: Rgba) -> Option<Rgba> {
    let [red, green, blue, alpha] = current.0;
    let current = AbsoluteColor::srgb_legacy(red, green, blue, f32::from(alpha) / 255.0);
    parse_absolute(text, &current, false).map(|color| to_rgba(&color))
}

/// <https://html.spec.whatwg.org/multipage/input.html#serialize-a-color-well-control-color>
pub fn color_well_value(text: &str, alpha: bool, display_p3: bool) -> String {
    let color = parse_absolute(text, &AbsoluteColor::BLACK, true).unwrap_or(AbsoluteColor::BLACK);
    let space = if display_p3 {
        ColorSpace::DisplayP3
    } else {
        ColorSpace::Srgb
    };
    let [c0, c1, c2, opacity] = *color.to_color_space(space).raw_components();
    let opacity = if alpha {
        f32::from(channel(opacity)) / 255.0
    } else {
        1.0
    };
    if display_p3 {
        return AbsoluteColor::new(space, c0, c1, c2, opacity).to_css_string();
    }
    let [red, green, blue] = [c0, c1, c2].map(channel);
    if !alpha {
        return format!("#{red:02x}{green:02x}{blue:02x}");
    }
    let [red, green, blue] = [red, green, blue].map(|value| f32::from(value) / 255.0);
    AbsoluteColor::new(space, red, green, blue, opacity).to_css_string()
}
