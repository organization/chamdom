use std::sync::Arc;

use parley::fontique::{Blob, Collection, CollectionOptions, GenericFamily, SourceCache};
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
