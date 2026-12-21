use std::sync::{LazyLock, Once};

use euclid::{Scale, Size2D};
use html5ever::{local_name, ns};
use selectors::matching::QuirksMode as SelectorQuirksMode;
use style::Atom;
use style::context::{RegisteredSpeculativePainter, RegisteredSpeculativePainters};
use style::device::Device;
use style::device::servo::{FontMetricsProvider, MediaData};
use style::font_face::{FontFaceSourceFormatKeyword, FontFaceSourceTechFlags};
use style::font_metrics::FontMetrics;
use style::media_queries::{MediaList, MediaType};
use style::parser::{Parse, ParserContext};
use style::properties::ComputedValues;
use style::properties::style_structs::Font;
use style::queries::values::{
    PrefersColorScheme, PrefersContrast, PrefersReducedMotion, PrefersReducedTransparency,
};
use style::servo::media_features::PointerCapabilities;
use style::servo_arc::Arc;
use style::shared_lock::{SharedRwLock, StylesheetGuards};
use style::stylesheets::{AllowImportRules, CssRuleType, DocumentStyleSheet, Origin, Stylesheet};
use style::substitution::AttrTaint;
use style::values::computed::font::{GenericFontFamily, QueryFontMetricsFlags};
use style::values::computed::{CSSPixelLength, Length};
use style::values::specified::color::{ColorScheme, ColorSchemeFlags};
use style_traits::ParsingMode;

use crate::layout::font_metrics;
use crate::select::URL_DATA;
use crate::tree::{DocumentRecord, NodeId, Preferences, QuirksMode, Tree};

#[derive(Debug)]
struct DocumentFontMetrics(u32);

impl FontMetricsProvider for DocumentFontMetrics {
    fn query_font_metrics(
        &self,
        vertical: bool,
        font: &Font,
        size: CSSPixelLength,
        _: QueryFontMetricsFlags,
    ) -> FontMetrics {
        let Some(metrics) = font_metrics(self.0, font, size.px(), vertical) else {
            return FontMetrics {
                ascent: size * 0.8,
                ..FontMetrics::default()
            };
        };
        FontMetrics {
            x_height: metrics.x_height.map(Length::new),
            zero_advance_measure: metrics.zero_advance.map(Length::new),
            cap_height: metrics.cap_height.map(Length::new),
            ic_width: metrics.ic_advance.map(Length::new),
            ascent: Length::new(metrics.ascent),
            ..FontMetrics::default()
        }
    }

    fn normal_line_height(&self, font: &Font, size: CSSPixelLength) -> CSSPixelLength {
        font_metrics(self.0, font, size.px(), false)
            .map_or(size * 1.2, |metrics| Length::new(metrics.line_height))
    }

    fn base_size_for_generic(&self, generic: GenericFontFamily) -> Length {
        Length::new(if generic == GenericFontFamily::Monospace {
            13.0
        } else {
            16.0
        })
    }
}

pub(super) struct NoPainters;

impl RegisteredSpeculativePainters for NoPainters {
    fn get(&self, _: &Atom) -> Option<&dyn RegisteredSpeculativePainter> {
        None
    }
}

pub(super) struct UserAgentSheets {
    pub(super) lock: SharedRwLock,
    pub(super) common: Vec<DocumentStyleSheet>,
    pub(super) html: DocumentStyleSheet,
    pub(super) quirks: DocumentStyleSheet,
}

fn parse_sheet(
    css: &str,
    origin: Origin,
    lock: &SharedRwLock,
    quirks: QuirksMode,
) -> DocumentStyleSheet {
    DocumentStyleSheet(
        Arc::new(Stylesheet::from_str(
            css,
            URL_DATA.clone(),
            origin,
            Arc::new(lock.wrap(MediaList::empty())),
            lock.clone(),
            None,
            None,
            selector_quirks_mode(quirks),
            AllowImportRules::Yes,
        )),
        None,
    )
}

pub(super) static USER_AGENT: LazyLock<UserAgentSheets> = LazyLock::new(|| {
    let lock = SharedRwLock::read_only();
    let sheet = |css| parse_sheet(css, Origin::UserAgent, &lock, QuirksMode::NoQuirks);
    UserAgentSheets {
        common: vec![
            sheet(include_str!("../../css/user-agent.css")),
            sheet(include_str!("../../css/servo.css")),
            sheet(include_str!("../../css/presentational-hints.css")),
        ],
        html: sheet(include_str!("../../css/html-mode.css")),
        quirks: sheet(include_str!("../../css/quirks-mode.css")),
        lock,
    }
});

static PREFERENCES: Once = Once::new();

#[allow(clippy::too_many_lines)]
pub(crate) fn enable_preferences() {
    PREFERENCES.call_once(|| {
        style_config::set_pref!("layout.css.grid-template-subgrid-value.enabled", true);
        style_config::set_pref!("layout.css.anchor-positioning.enabled", true);
        style_config::set_pref!("layout.css.font-palette.enabled", true);
        style_config::set_pref!("layout.css.font-tech.enabled", true);
        style_config::set_pref!(
            "layout.css.supported-font-formats",
            [
                FontFaceSourceFormatKeyword::Collection,
                FontFaceSourceFormatKeyword::Opentype,
                FontFaceSourceFormatKeyword::Truetype,
                FontFaceSourceFormatKeyword::Woff,
            ]
            .into_iter()
            .fold(0, |formats, format| formats | 1 << format as u8)
        );
        style_config::set_pref!(
            "layout.css.supported-font-techs",
            i32::from(FontFaceSourceTechFlags::FEATURES_OPENTYPE.bits())
        );
        style_config::set_pref!("layout.css.light-dark.images.enabled", true);
        style_config::set_pref!("layout.css.has-selector.enabled", true);
        style_config::set_pref!("layout.css.nth-child-of.enabled", true);
        style_config::set_pref!("layout.css.class-prefix-selector.enabled", true);
        style_config::set_pref!("layout.css.has-slotted-argument.enabled", true);
        style_config::set_pref!("layout.css.host-context.enabled", true);
        style_config::set_pref!("layout.css.at-scope.enabled", true);
        style_config::set_pref!("layout.css.starting-style-at-rules.enabled", true);
        style_config::set_pref!("layout.css.properties-and-values.enabled", true);
        style_config::set_pref!("layout.css.style-queries.enabled", true);
        style_config::set_pref!("layout.css.custom-media.enabled", true);
        style_config::set_pref!("layout.css.revert-rule.enabled", true);
        style_config::set_pref!("layout.css.stretch-size-keyword.enabled", true);
        style_config::set_pref!("layout.css.fit-content-function.enabled", true);
        style_config::set_pref!("layout.css.container-queries.enabled", true);
        style_config::set_pref!("layout.css.page-rule.enabled", true);
        style_config::set_pref!("layout.css.writing-mode.enabled", true);
        style_config::set_pref!("dom.select.customizable_select.enabled", true);
        style_config::set_pref!("dom.viewTransitions.cross-document.enabled", true);
        style_config::set_pref!("layout.css.appearance-base.enabled", true);
        style_config::set_pref!("layout.css.appearance.enabled", true);
        style_config::set_pref!("layout.css.backdrop-filter.enabled", true);
        style_config::set_pref!("layout.css.background-clip.border-area.enabled", true);
        style_config::set_pref!("layout.css.background-clip.text.enabled", true);
        style_config::set_pref!("layout.css.baseline-metric.modern.enabled", true);
        style_config::set_pref!("layout.css.basic-shape-shape.enabled", true);
        style_config::set_pref!("layout.css.column-rule.enabled", true);
        style_config::set_pref!("layout.css.columns.enabled", true);
        style_config::set_pref!("layout.css.contain.enabled", true);
        style_config::set_pref!("layout.css.content.alt-text.enabled", true);
        style_config::set_pref!("layout.css.corner-shape.enabled", true);
        style_config::set_pref!("layout.css.counter-style-rule.enabled", true);
        style_config::set_pref!("layout.css.counters.enabled", true);
        style_config::set_pref!("layout.css.cross-fade.enabled", true);
        style_config::set_pref!("layout.css.display-animations.enabled", true);
        style_config::set_pref!("layout.css.display-grid-lanes.enabled", true);
        style_config::set_pref!("layout.css.display-ruby.enabled", true);
        style_config::set_pref!("layout.css.display-webkit-box.enabled", true);
        style_config::set_pref!("layout.css.ellipse-corners.enabled", true);
        style_config::set_pref!("layout.css.filter-urls.enabled", true);
        style_config::set_pref!("layout.css.first-line.enabled", true);
        style_config::set_pref!("layout.css.flexbox-balance.enabled", true);
        style_config::set_pref!("layout.css.font-size-adjust.enabled", true);
        style_config::set_pref!("layout.css.font-synthesis.enabled", true);
        style_config::set_pref!("layout.css.font-variant-caps.all-values.enabled", true);
        style_config::set_pref!("layout.css.font-variant-emoji.enabled", true);
        style_config::set_pref!("layout.css.font-variations.enabled", true);
        style_config::set_pref!("layout.css.forced-color-adjust.enabled", true);
        style_config::set_pref!("layout.css.hyphens.enabled", true);
        style_config::set_pref!("layout.css.initial-letter.enabled", true);
        style_config::set_pref!("layout.css.interest-invokers.enabled", true);
        style_config::set_pref!("layout.css.line-clamp.enabled", true);
        style_config::set_pref!("layout.css.margin-rules.enabled", true);
        style_config::set_pref!("layout.css.masking.enabled", true);
        style_config::set_pref!("layout.css.math-properties.enabled", true);
        style_config::set_pref!("layout.css.motion-path-url.enabled", true);
        style_config::set_pref!("layout.css.motion-path.enabled", true);
        style_config::set_pref!("layout.css.overscroll-behavior.enabled", true);
        style_config::set_pref!("layout.css.ruby.enabled", true);
        style_config::set_pref!("layout.css.scroll-behavior.enabled", true);
        style_config::set_pref!("layout.css.scroll-driven-animations.enabled", true);
        style_config::set_pref!("layout.css.scroll-state.enabled", true);
        style_config::set_pref!("layout.css.scrollbar-styling.enabled", true);
        style_config::set_pref!("layout.css.text-autospace.enabled", true);
        style_config::set_pref!("layout.css.block-step.enabled", true);
        style_config::set_pref!("layout.css.text-box.enabled", true);
        style_config::set_pref!("layout.css.text-combine-upright.enabled", true);
        style_config::set_pref!("layout.css.text-decoration-inset-percentage.enabled", true);
        style_config::set_pref!("layout.css.text-decoration-inset.enabled", true);
        style_config::set_pref!("layout.css.text-emphasis.enabled", true);
        style_config::set_pref!("layout.css.text-indent-keywords.enabled", true);
        style_config::set_pref!("layout.css.text-overflow.enabled", true);
        style_config::set_pref!("layout.css.text-decoration-skip-ink.enabled", true);
        style_config::set_pref!("layout.css.text-underline-position.enabled", true);
        style_config::set_pref!("layout.css.text-wrap-style.balance.enabled", true);
        style_config::set_pref!("layout.css.text-wrap-style.pretty.enabled", true);
        style_config::set_pref!("layout.css.tree-counting-functions.enabled", true);
        style_config::set_pref!("layout.css.view-transitions.enabled", true);
        style_config::set_pref!(
            "layout.css.white-space-collapse.preserve-spaces.enabled",
            true
        );
        style_config::set_pref!("layout.css.word-break.break-word.enabled", true);
        style_config::set_pref!("layout.css.writing-mode.sideways.enabled", true);
        style_config::set_pref!("layout.css.writing-mode.text-orientation.enabled", true);
        style_config::set_pref!("layout.css.scroll-snap.enabled", true);
        style_config::set_pref!("layout.css.break.enabled", true);
        style_config::set_pref!("layout.css.accent-color.enabled", true);
        style_config::set_pref!("layout.css.resize.enabled", true);
        style_config::set_pref!("layout.css.shapes.enabled", true);
        style_config::set_pref!("layout.css.transform-box.enabled", true);
        style_config::set_pref!("layout.css.svg-properties.enabled", true);
        style_config::set_pref!("layout.css.print-color-adjust.enabled", true);
        style_config::set_pref!("layout.css.overflow-anchor.enabled", true);
        style_config::set_pref!("layout.css.image-orientation.enabled", true);
        style_config::set_pref!("layout.css.margin-trim.enabled", true);
        style_config::set_pref!("layout.css.field-sizing.enabled", true);
        style_config::set_pref!("layout.css.webkit-box-orient.enabled", true);
        style_config::set_pref!("layout.css.webkit-text-fill-color.enabled", true);
        style_config::set_pref!("layout.css.webkit-text-stroke.enabled", true);
        style_config::set_pref!("layout.css.gap-decorations.enabled", true);
    });
}

pub(super) const fn selector_quirks_mode(mode: QuirksMode) -> SelectorQuirksMode {
    match mode {
        QuirksMode::NoQuirks => SelectorQuirksMode::NoQuirks,
        QuirksMode::LimitedQuirks => SelectorQuirksMode::LimitedQuirks,
        QuirksMode::Quirks => SelectorQuirksMode::Quirks,
    }
}

pub(super) type DeviceInputs = ((f32, f32), (f32, f32), Preferences, u8, u32);

pub(super) fn device_inputs(record: &DocumentRecord) -> DeviceInputs {
    let viewport = record.viewport.unwrap_or(DEFAULT_VIEWPORT);
    (
        viewport,
        record.screen.unwrap_or(viewport),
        record.preferences,
        record.page_color_schemes,
        record.fonts,
    )
}

fn parse_color_scheme(text: &str) -> Option<ColorScheme> {
    let context = ParserContext::new(
        Origin::Author,
        &URL_DATA,
        Some(CssRuleType::Style),
        ParsingMode::DEFAULT,
        selectors::matching::QuirksMode::NoQuirks,
        std::borrow::Cow::default(),
        None,
        None,
        AttrTaint::default(),
    );
    cssparser::Parser::new(text)
        .parse_entirely(|parser| ColorScheme::parse(&context, parser))
        .ok()
}

pub(crate) fn make_device(record: &DocumentRecord) -> Device {
    let (viewport, screen, preferences, page_color_schemes, fonts) = device_inputs(record);
    let mut device = Device::new(
        ComputedValues::initial_values_with_font_override(Font::initial_values()),
        Box::new(DocumentFontMetrics(fonts)),
        "Submit".into(),
        (0, 0),
        MediaData {
            media_type: MediaType::screen(),
            viewport_size: Size2D::new(viewport.0, viewport.1),
            device_size: Size2D::new(screen.0, screen.1),
            device_pixel_ratio: Scale::new(1.0),
            quirks_mode: selector_quirks_mode(record.quirks_mode),
            prefers_color_scheme: if preferences.dark {
                PrefersColorScheme::Dark
            } else {
                PrefersColorScheme::Light
            },
            primary_pointer_capabilities: PointerCapabilities::default(),
            all_pointer_capabilities: PointerCapabilities::default(),
            prefers_contrast: preferences.contrast,
            prefers_reduced_motion: if preferences.reduced_motion {
                PrefersReducedMotion::Reduce
            } else {
                PrefersReducedMotion::NoPreference
            },
            prefers_reduced_transparency: if preferences.reduced_transparency {
                PrefersReducedTransparency::Reduce
            } else {
                PrefersReducedTransparency::NoPreference
            },
            prefers_reduced_data: preferences.reduced_data,
        },
    );
    device.set_page_color_schemes(ColorSchemeFlags::from_bits_truncate(page_color_schemes));
    device
}

pub(crate) const DEFAULT_VIEWPORT: (f32, f32) = (1024.0, 768.0);

impl Tree {
    pub(super) fn refresh_color_schemes(&mut self, document: NodeId) {
        let key = self.store.versions(document).meta.get();
        if self.document(document).schemes_key == Some(key) {
            return;
        }
        self.store.document_mut(document).schemes_key = Some(key);
        let schemes = self.page_color_schemes(document);
        if self.document(document).page_color_schemes != schemes {
            self.store.document_mut(document).page_color_schemes = schemes;
            self.update_device(document);
        }
    }

    fn page_color_schemes(&self, document: NodeId) -> u8 {
        self.descendants(document)
            .filter_map(|node| self.element(node))
            .filter(|element| {
                element.name.ns == ns!(html)
                    && element.name.local == local_name!("meta")
                    && element
                        .attribute(&ns!(), &local_name!("name"))
                        .is_some_and(|name| name.eq_ignore_ascii_case("color-scheme"))
            })
            .find_map(|element| {
                parse_color_scheme(element.attribute(&ns!(), &local_name!("content"))?)
            })
            .map_or(0, |scheme| scheme.bits.bits())
    }

    pub fn set_scripting(&mut self, document: NodeId, scripting: bool) {
        self.store.document_mut(document).scripting = scripting;
    }

    pub fn set_declarative_shadow_roots(&mut self, document: NodeId, allow: bool) {
        self.store.document_mut(document).declarative_shadow_roots = allow;
    }

    pub fn set_default_language(&mut self, document: NodeId, language: &str) {
        self.store.document_mut(document).default_language = Some(language.to_owned());
        if let Some(style) = self.styles.get_mut(&document) {
            style.invalidate();
        }
    }

    pub fn set_viewport(&mut self, document: NodeId, viewport: (f32, f32), screen: (f32, f32)) {
        let record = self.store.document_mut(document);
        record.viewport = Some(viewport);
        record.screen = Some(screen);
        self.update_device(document);
    }

    pub fn set_document_fonts(&mut self, document: NodeId, fonts: u32) {
        self.store.document_mut(document).fonts = fonts;
        self.update_device(document);
    }

    pub fn set_preference(&mut self, document: NodeId, name: &str, value: &str) {
        let preferences = &mut self.store.document_mut(document).preferences;
        match name {
            "colorScheme" => preferences.dark = value == "dark",
            "contrast" => {
                preferences.contrast = match value {
                    "more" => PrefersContrast::More,
                    "less" => PrefersContrast::Less,
                    _ => PrefersContrast::NoPreference,
                }
            }
            "reducedMotion" => preferences.reduced_motion = value == "reduce",
            "reducedTransparency" => preferences.reduced_transparency = value == "reduce",
            "reducedData" => preferences.reduced_data = value == "reduce",
            _ => return,
        }
        self.update_device(document);
    }

    pub(super) fn update_device(&mut self, document: NodeId) {
        let inputs = device_inputs(self.document(document));
        let device = make_device(self.document(document));
        if let Some(style) = self.styles.get_mut(&document)
            && style.inputs != inputs
        {
            style.inputs = inputs;
            let author = self.store.style_lock.read();
            let ua = USER_AGENT.lock.read();
            let guards = StylesheetGuards {
                author: &author,
                ua_or_user: &ua,
            };
            let changed = style.stylist.set_device(device, &guards);
            drop(ua);
            drop(author);
            style.invalidate();
            self.animations.forget_frames();
            if !changed.is_empty() {
                style.stylist.force_stylesheet_origins_dirty(changed);
                style.prepared = None;
                let roots: Vec<NodeId> = self
                    .store
                    .shadow_styles
                    .keys()
                    .copied()
                    .filter(|&root| self.store.owner_document(root) == document)
                    .collect();
                for root in roots {
                    self.store.shadow_styles.remove(&root);
                }
            }
        }
    }
}

pub(crate) fn user_agent_guard() -> style::shared_lock::SharedRwLockReadGuard<'static> {
    USER_AGENT.lock.read()
}
