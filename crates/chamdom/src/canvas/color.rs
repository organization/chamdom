use std::borrow::Cow;
use std::fmt::Write;

use cssparser::Parser;
use selectors::matching::QuirksMode;
use style::color::{AbsoluteColor, ColorSpace};
use style::custom_properties::AttrTaint;
use style::parser::ParserContext;
use style::stylesheets::{CssRuleType, Origin};
use style::values::specified::Color as SpecifiedColor;
use style_traits::{ParsingMode, ToCss};
use vello_cpu::color::{AlphaColor, Srgb};

use crate::select::URL_DATA;

#[derive(Clone, Copy, Debug)]
pub struct Color(AbsoluteColor);

impl Color {
    pub const BLACK: Self = Self(AbsoluteColor::BLACK);
    pub const TRANSPARENT: Self = Self(AbsoluteColor::TRANSPARENT_BLACK);

    pub fn in_space(self, space: ColorSpace) -> AlphaColor<Srgb> {
        let [red, green, blue, alpha] = self.0.to_color_space(space).raw_components().map(channel);
        AlphaColor::from_rgba8(red, green, blue, alpha)
    }

    pub fn in_space_unclamped(self, space: ColorSpace) -> AlphaColor<Srgb> {
        let components = self
            .0
            .to_color_space(space)
            .raw_components()
            .map(|value| if value.is_nan() { 0.0 } else { value });
        AlphaColor::new(components)
    }

    #[must_use]
    pub fn multiply_alpha(self, factor: f32) -> Self {
        let mut color = self.0;
        color.alpha *= factor.clamp(0.0, 1.0);
        Self(color)
    }

    pub fn is_transparent(self) -> bool {
        self.0.is_transparent()
    }

    pub fn serialize(self) -> String {
        if !self.0.is_legacy_syntax() {
            return self.0.to_css_string();
        }
        let [red, green, blue, alpha] = self.0.into_srgb_legacy().raw_components().map(channel);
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
pub(super) fn channel(value: f32) -> u8 {
    (value.clamp(0.0, 1.0) * 255.0).round() as u8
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
    let computed = SpecifiedColor::parse_and_compute(&context, &mut parser, None).ok()?;
    if exact && parser.expect_exhausted().is_err() {
        return None;
    }
    Some(computed.resolve_to_absolute(current))
}

pub fn parse(text: &str, current: Color) -> Option<Color> {
    parse_absolute(text, &current.0, false).map(Color)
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
