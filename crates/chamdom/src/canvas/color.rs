use std::borrow::Cow;
use std::fmt::Write;

use cssparser::Parser;
use selectors::matching::QuirksMode;
use style::color::AbsoluteColor;
use style::custom_properties::AttrTaint;
use style::parser::ParserContext;
use style::stylesheets::{CssRuleType, Origin};
use style::values::specified::Color;
use style_traits::ParsingMode;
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

pub fn parse(text: &str, current: Rgba) -> Option<Rgba> {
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
    let [red, green, blue, alpha] = current.0;
    let current = AbsoluteColor::srgb_legacy(red, green, blue, f32::from(alpha) / 255.0);
    Some(to_rgba(&computed.resolve_to_absolute(&current)))
}
