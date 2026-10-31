use std::sync::Arc;

use parley::fontique::{
    Blob, Collection, CollectionOptions, FontInfoOverride, FontStyle, FontWeight, FontWidth,
    GenericFamily, SourceCache,
};
use parley::{FontContext, LayoutContext};

static AHEM: &[u8] = include_bytes!("../../fonts/Ahem.ttf");

const GENERIC_FAMILIES: [GenericFamily; 13] = [
    GenericFamily::Serif,
    GenericFamily::SansSerif,
    GenericFamily::Monospace,
    GenericFamily::Cursive,
    GenericFamily::Fantasy,
    GenericFamily::SystemUi,
    GenericFamily::UiSerif,
    GenericFamily::UiSansSerif,
    GenericFamily::UiMonospace,
    GenericFamily::UiRounded,
    GenericFamily::Emoji,
    GenericFamily::Math,
    GenericFamily::FangSong,
];

pub(crate) struct TextContext {
    pub(crate) fonts: FontContext,
    pub(crate) layout: LayoutContext<u32>,
}

impl TextContext {
    pub(crate) fn new() -> Self {
        let mut collection = Collection::new(CollectionOptions {
            shared: false,
            system_fonts: false,
        });
        let families: Vec<_> = collection
            .register_fonts(Blob::new(Arc::new(AHEM)), None)
            .into_iter()
            .map(|(family, _)| family)
            .collect();
        for generic in GENERIC_FAMILIES {
            collection.set_generic_families(generic, families.iter().copied());
        }
        Self {
            fonts: FontContext {
                collection,
                source_cache: SourceCache::default(),
            },
            layout: LayoutContext::new(),
        }
    }
}

impl TextContext {
    pub(crate) fn register(&mut self, family: &str, data: Vec<u8>, descriptors: [f32; 3]) -> bool {
        let [weight, style, stretch] = descriptors;
        let font_style = match style {
            1.0 => FontStyle::Italic,
            2.0 => FontStyle::Oblique(None),
            _ => FontStyle::Normal,
        };
        let width = FontWidth::from_percentage(stretch);
        let weight = FontWeight::new(weight);
        let info = FontInfoOverride {
            family_name: Some(family),
            width: Some(width),
            style: Some(font_style),
            weight: Some(weight),
            axes: None,
        };
        let blob = Blob::new(std::sync::Arc::new(data));
        let collection = &mut self.fonts.collection;
        let Some((id, _)) = collection
            .register_fonts(blob.clone(), Some(info))
            .into_iter()
            .next()
        else {
            return false;
        };
        collection.unregister_font(id, width, font_style, weight);
        !collection.register_fonts(blob, Some(info)).is_empty()
    }
}
