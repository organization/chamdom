// Adapted from Blitz (https://github.com/DioxusLabs/blitz), packages/blitz-dom/src/stylo_to_parley.rs.
// Copyright (c) Blitz contributors. Licensed under the MIT License or the Apache License, Version 2.0.

use std::borrow::Cow;

use parley::fontique::Attributes;
use parley::style::{
    FontFamily, FontFamilyName, FontFeatures, FontStyle, FontVariations, FontWeight, FontWidth,
    LineHeight, TextStyle, WhiteSpaceCollapse,
};
use parley::{
    Alignment, AlignmentBaseline, BaselineShift, GenericFamily, Language, LineBreak, OverflowWrap,
    TextWrapMode, VerticalAlign, WordBreak,
};
use style::computed_values::text_wrap_mode::T as StyloTextWrapMode;
use style::computed_values::white_space_collapse::T as StyloWhiteSpaceCollapse;
use style::properties::ComputedValues;
use style::properties::style_structs::Font;
use style::values::computed::font::{
    FontStyle as StyloFontStyle, GenericFontFamily, LineHeight as StyloLineHeight, SingleFontFamily,
};
use style::values::computed::{
    AlignmentBaseline as StyloAlignmentBaseline, BaselineShift as StyloBaselineShift, Length,
    LineBreak as StyloLineBreak, OverflowWrap as StyloOverflowWrap, WordBreak as StyloWordBreak,
};
use style::values::generics::box_::BaselineShiftKeyword;
use style::values::specified::TextAlignKeyword;

const fn generic_family(input: GenericFontFamily) -> GenericFamily {
    match input {
        GenericFontFamily::None | GenericFontFamily::SansSerif => GenericFamily::SansSerif,
        GenericFontFamily::Serif => GenericFamily::Serif,
        GenericFontFamily::Monospace => GenericFamily::Monospace,
        GenericFontFamily::Cursive => GenericFamily::Cursive,
        GenericFontFamily::Fantasy => GenericFamily::Fantasy,
        GenericFontFamily::SystemUi => GenericFamily::SystemUi,
        GenericFontFamily::Math => GenericFamily::Math,
        GenericFontFamily::UiSerif => GenericFamily::UiSerif,
        GenericFontFamily::UiSansSerif => GenericFamily::UiSansSerif,
        GenericFontFamily::UiMonospace => GenericFamily::UiMonospace,
        GenericFontFamily::UiRounded => GenericFamily::UiRounded,
        GenericFontFamily::FangSong => GenericFamily::FangSong,
        GenericFontFamily::Kai | GenericFontFamily::KhmerMul | GenericFontFamily::Nastaliq => {
            GenericFamily::Serif
        }
    }
}

pub(crate) fn line_height(style: &ComputedValues) -> f32 {
    let font = style.get_font();
    let size = font.font_size.used_size.0.px();
    match font.line_height {
        StyloLineHeight::Normal => size * 1.2,
        StyloLineHeight::Number(number) => size * number.0,
        StyloLineHeight::Length(value) => value.0.px(),
    }
}

pub(crate) const fn white_space_collapse(input: StyloWhiteSpaceCollapse) -> WhiteSpaceCollapse {
    match input {
        StyloWhiteSpaceCollapse::Collapse => WhiteSpaceCollapse::Collapse,
        // HACK: Parley has no preserve-spaces mode, so segment breaks are kept instead of becoming spaces.
        StyloWhiteSpaceCollapse::Preserve | StyloWhiteSpaceCollapse::PreserveSpaces => {
            WhiteSpaceCollapse::Preserve
        }
        StyloWhiteSpaceCollapse::PreserveBreaks => WhiteSpaceCollapse::PreserveBreaks,
        StyloWhiteSpaceCollapse::BreakSpaces => WhiteSpaceCollapse::BreakSpaces,
    }
}

pub(crate) const fn alignment(input: TextAlignKeyword) -> Alignment {
    match input {
        TextAlignKeyword::Start => Alignment::Start,
        TextAlignKeyword::Left | TextAlignKeyword::MozLeft => Alignment::Left,
        TextAlignKeyword::Right | TextAlignKeyword::MozRight => Alignment::Right,
        TextAlignKeyword::Center | TextAlignKeyword::MozCenter => Alignment::Center,
        TextAlignKeyword::Justify | TextAlignKeyword::JustifyAll => Alignment::Justify,
        TextAlignKeyword::End => Alignment::End,
    }
}

pub(crate) fn vertical_align(style: &ComputedValues) -> VerticalAlign {
    let box_style = style.get_box();
    let baseline = match box_style.slow_clone_alignment_baseline() {
        StyloAlignmentBaseline::Baseline
        | StyloAlignmentBaseline::Alphabetic
        | StyloAlignmentBaseline::Mathematical => AlignmentBaseline::Baseline,
        StyloAlignmentBaseline::TextTop | StyloAlignmentBaseline::Hanging => {
            AlignmentBaseline::TextTop
        }
        StyloAlignmentBaseline::TextBottom | StyloAlignmentBaseline::Ideographic => {
            AlignmentBaseline::TextBottom
        }
        StyloAlignmentBaseline::Middle | StyloAlignmentBaseline::Central => {
            AlignmentBaseline::Middle
        }
    };
    let shift = match box_style.get_baseline_shift() {
        StyloBaselineShift::Keyword(BaselineShiftKeyword::Sub) => BaselineShift::Sub,
        StyloBaselineShift::Keyword(BaselineShiftKeyword::Super) => BaselineShift::Super,
        StyloBaselineShift::Keyword(BaselineShiftKeyword::Top) => BaselineShift::Top,
        StyloBaselineShift::Keyword(BaselineShiftKeyword::Bottom) => BaselineShift::Bottom,
        StyloBaselineShift::Keyword(BaselineShiftKeyword::Center) => {
            return VerticalAlign::MIDDLE;
        }
        StyloBaselineShift::Length(length) => {
            BaselineShift::Length(length.resolve(Length::new(line_height(style))).px())
        }
    };
    VerticalAlign::new(baseline, shift)
}

pub(crate) fn font_families(font: &Font) -> Vec<FontFamilyName<'static>> {
    let mut families: Vec<FontFamilyName<'static>> = font
        .font_family
        .families
        .list
        .iter()
        .map(|family| match family {
            SingleFontFamily::FamilyName(name) => {
                FontFamilyName::Named(Cow::Owned(name.name.to_string()))
            }
            SingleFontFamily::Generic(generic) => FontFamilyName::Generic(generic_family(*generic)),
        })
        .collect();
    families.push(FontFamilyName::Generic(GenericFamily::SansSerif));
    families
}

pub(crate) fn font_attributes(font: &Font) -> Attributes {
    Attributes {
        width: FontWidth::from_percentage(font.font_width.0.to_float()),
        style: match font.font_style {
            StyloFontStyle::NORMAL => FontStyle::Normal,
            StyloFontStyle::ITALIC => FontStyle::Italic,
            value => FontStyle::Oblique(Some(value.oblique_degrees())),
        },
        weight: FontWeight::new(font.font_weight.value()),
    }
}

pub(crate) fn text_style(brush: u32, style: &ComputedValues) -> TextStyle<'static, 'static, u32> {
    let font = style.get_font();
    let text = style.get_inherited_text();
    let font_size = font.font_size.used_size.0.px();
    let attributes = font_attributes(font);
    TextStyle {
        font_family: FontFamily::List(Cow::Owned(font_families(font))),
        font_size,
        font_width: attributes.width,
        font_style: attributes.style,
        font_weight: attributes.weight,
        font_variations: FontVariations::List(Cow::Owned(Vec::new())),
        font_features: FontFeatures::List(Cow::Owned(Vec::new())),
        locale: Language::parse(&font._x_lang.0).ok(),
        brush,
        has_underline: false,
        underline_offset: None,
        underline_size: None,
        underline_brush: None,
        has_strikethrough: false,
        strikethrough_offset: None,
        strikethrough_size: None,
        strikethrough_brush: None,
        line_height: match font.line_height {
            StyloLineHeight::Normal => LineHeight::NORMAL,
            StyloLineHeight::Number(number) => LineHeight::FontSizeRelative(number.0),
            StyloLineHeight::Length(value) => LineHeight::Absolute(value.0.px()),
        },
        vertical_align: vertical_align(style),
        word_spacing: text.word_spacing.resolve(Length::new(font_size)).px(),
        letter_spacing: text.letter_spacing.0.resolve(Length::new(font_size)).px(),
        word_break: match text.word_break {
            StyloWordBreak::Normal
            | StyloWordBreak::BreakWord
            | StyloWordBreak::Manual
            | StyloWordBreak::AutoPhrase => WordBreak::Normal,
            StyloWordBreak::BreakAll => WordBreak::BreakAll,
            StyloWordBreak::KeepAll => WordBreak::KeepAll,
        },
        line_break: match text.line_break {
            StyloLineBreak::Loose => LineBreak::Loose,
            StyloLineBreak::Normal => LineBreak::Normal,
            StyloLineBreak::Auto | StyloLineBreak::Strict => LineBreak::Strict,
            StyloLineBreak::Anywhere => LineBreak::Anywhere,
        },
        overflow_wrap: match (text.word_break, text.overflow_wrap) {
            (StyloWordBreak::BreakWord, _) | (_, StyloOverflowWrap::Anywhere) => {
                OverflowWrap::Anywhere
            }
            (_, StyloOverflowWrap::BreakWord) => OverflowWrap::BreakWord,
            (_, StyloOverflowWrap::Normal) => OverflowWrap::Normal,
        },
        text_wrap_mode: match text.text_wrap_mode {
            StyloTextWrapMode::Wrap => TextWrapMode::Wrap,
            StyloTextWrapMode::Nowrap => TextWrapMode::NoWrap,
        },
        white_space_collapse: white_space_collapse(text.white_space_collapse),
    }
}
