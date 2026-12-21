use std::sync::{Arc, OnceLock};

use parley::fontique::{
    Attributes, Blob, Collection, CollectionOptions, FontInfoOverride, FontStyle, FontWeight,
    FontWidth, GenericFamily, QueryFamily, SourceCache,
};
use parley::style::FontFamilyName;
use parley::{FontContext, LayoutContext};
use skrifa::instance::{LocationRef, Size};
use skrifa::raw::TableProvider;
use skrifa::{FontRef, GlyphId, MetadataProvider};

static AHEM: &[u8] = include_bytes!("../../fonts/Ahem.ttf");

#[derive(Clone, PartialEq, Eq)]
pub struct FontSetup {
    pub system: bool,
    pub faces: Vec<String>,
    pub data: Vec<Arc<Vec<u8>>>,
    pub generic: Vec<(String, Vec<String>)>,
}

impl Default for FontSetup {
    fn default() -> Self {
        Self {
            system: true,
            faces: Vec::new(),
            data: Vec::new(),
            generic: Vec::new(),
        }
    }
}

struct FontSet {
    setup: FontSetup,
    derived: bool,
    faces: Vec<u32>,
    fonts: Option<FontContext>,
}

impl FontSet {
    fn new(setup: FontSetup, derived: bool) -> Self {
        Self {
            setup,
            derived,
            faces: Vec::new(),
            fonts: None,
        }
    }
}

struct Face {
    family: String,
    blob: Blob<u8>,
    descriptors: [f32; 3],
}

pub(crate) struct TextContext {
    pub(crate) layout: LayoutContext<u32>,
    sets: Vec<Option<FontSet>>,
    free_sets: Vec<u32>,
    faces: Vec<Option<Face>>,
    free_faces: Vec<u32>,
}

pub(crate) struct PrimaryMetrics {
    pub(crate) ascent: f32,
    pub(crate) line_height: f32,
    pub(crate) x_height: Option<f32>,
    pub(crate) cap_height: Option<f32>,
    pub(crate) zero_advance: Option<f32>,
    pub(crate) ic_advance: Option<f32>,
}

fn system_collection() -> Collection {
    static SYSTEM: OnceLock<Collection> = OnceLock::new();
    SYSTEM
        .get_or_init(|| {
            Collection::new(CollectionOptions {
                shared: false,
                system_fonts: true,
            })
        })
        .clone()
}

fn descriptors_info(family: &str, [weight, style, stretch]: [f32; 3]) -> FontInfoOverride<'_> {
    FontInfoOverride {
        family_name: Some(family),
        width: Some(FontWidth::from_percentage(stretch)),
        style: Some(match style {
            1.0 => FontStyle::Italic,
            2.0 => FontStyle::Oblique(None),
            _ => FontStyle::Normal,
        }),
        weight: Some(FontWeight::new(weight)),
        axes: None,
        unicode_range: None,
    }
}

fn register_face(collection: &mut Collection, face: &Face) -> bool {
    let info = descriptors_info(&face.family, face.descriptors);
    let Some((id, _)) = collection
        .register_fonts(face.blob.clone(), Some(info))
        .into_iter()
        .next()
    else {
        return false;
    };
    collection.unregister_font(
        id,
        info.width.unwrap_or_default(),
        info.style.unwrap_or_default(),
        info.weight.unwrap_or_default(),
    );
    !collection
        .register_fonts(face.blob.clone(), Some(info))
        .is_empty()
}

fn build<'a>(setup: &FontSetup, faces: impl Iterator<Item = &'a Face>) -> FontContext {
    let mut collection = if setup.system {
        system_collection()
    } else {
        Collection::new(CollectionOptions {
            shared: false,
            system_fonts: false,
        })
    };
    let ahem: Vec<_> = collection
        .register_fonts(Blob::new(Arc::new(AHEM)), None)
        .into_iter()
        .map(|(family, _)| family)
        .collect();
    for path in &setup.faces {
        if let Ok(data) = std::fs::read(path) {
            collection.register_fonts(Blob::new(Arc::new(data)), None);
        }
    }
    for data in &setup.data {
        collection.register_fonts(Blob::new(data.clone()), None);
    }
    for (name, families) in &setup.generic {
        let Some(generic) = GenericFamily::parse(name) else {
            continue;
        };
        let ids: Vec<_> = families
            .iter()
            .filter_map(|family| collection.family_id(family))
            .collect();
        collection.set_generic_families(generic, ids.into_iter());
    }
    if collection
        .generic_families(GenericFamily::SansSerif)
        .next()
        .is_none()
    {
        collection.set_generic_families(GenericFamily::SansSerif, ahem.into_iter());
    }
    for face in faces {
        register_face(&mut collection, face);
    }
    FontContext {
        collection,
        source_cache: SourceCache::default(),
    }
}

fn vacant<T>(slots: &mut Vec<Option<T>>, free: &mut Vec<u32>, value: T) -> u32 {
    let index = if let Some(index) = free.pop() {
        index as usize
    } else {
        slots.push(None);
        slots.len() - 1
    };
    slots[index] = Some(value);
    u32::try_from(index).unwrap_or(0)
}

fn slot<T>(slots: &mut [Option<T>], index: u32) -> Option<&mut Option<T>> {
    slots.get_mut(usize::try_from(index).ok()?)
}

impl TextContext {
    pub(crate) fn new() -> Self {
        Self {
            layout: LayoutContext::new(),
            sets: vec![Some(FontSet::new(FontSetup::default(), false))],
            free_sets: Vec::new(),
            faces: Vec::new(),
            free_faces: Vec::new(),
        }
    }

    pub(crate) fn font_set(&mut self, setup: FontSetup) -> u32 {
        let found = self.sets.iter().position(|set| {
            set.as_ref()
                .is_some_and(|set| !set.derived && set.setup == setup)
        });
        match found {
            Some(index) => u32::try_from(index).unwrap_or(0),
            None => vacant(
                &mut self.sets,
                &mut self.free_sets,
                FontSet::new(setup, false),
            ),
        }
    }

    pub(crate) fn fonts(&mut self, set: u32) -> (&mut FontContext, &mut LayoutContext<u32>) {
        let index = usize::try_from(set)
            .ok()
            .filter(|&index| self.sets.get(index).is_some_and(Option::is_some))
            .unwrap_or(0);
        let faces = &self.faces;
        let set = self.sets[index].get_or_insert_with(|| FontSet::new(FontSetup::default(), false));
        let fonts = set.fonts.get_or_insert_with(|| {
            build(
                &set.setup,
                set.faces
                    .iter()
                    .filter_map(|&face| faces.get(usize::try_from(face).ok()?)?.as_ref()),
            )
        });
        (fonts, &mut self.layout)
    }

    pub(crate) fn register(
        &mut self,
        family: &str,
        data: Vec<u8>,
        descriptors: [f32; 3],
    ) -> Option<u32> {
        let face = Face {
            family: family.to_owned(),
            blob: Blob::new(Arc::new(data)),
            descriptors,
        };
        let mut check = Collection::new(CollectionOptions {
            shared: false,
            system_fonts: false,
        });
        register_face(&mut check, &face)
            .then(|| vacant(&mut self.faces, &mut self.free_faces, face))
    }

    pub(crate) fn release_face(&mut self, face: u32) {
        if let Some(slot) = slot(&mut self.faces, face)
            && slot.take().is_some()
        {
            self.free_faces.push(face);
        }
    }

    pub(crate) fn derive(&mut self, base: u32) -> u32 {
        let setup = usize::try_from(base)
            .ok()
            .and_then(|index| self.sets.get(index)?.as_ref())
            .map(|set| set.setup.clone())
            .unwrap_or_default();
        vacant(
            &mut self.sets,
            &mut self.free_sets,
            FontSet::new(setup, true),
        )
    }

    fn derived(&mut self, set: u32) -> Option<&mut Option<FontSet>> {
        slot(&mut self.sets, set).filter(|slot| slot.as_ref().is_some_and(|set| set.derived))
    }

    pub(crate) fn set_faces(&mut self, set: u32, faces: Vec<u32>) -> bool {
        let Some(Some(set)) = self.derived(set) else {
            return false;
        };
        if set.faces == faces {
            return false;
        }
        set.faces = faces;
        set.fonts = None;
        true
    }

    pub(crate) fn release_set(&mut self, set: u32) {
        if let Some(slot) = self.derived(set)
            && slot.take().is_some()
        {
            self.free_sets.push(set);
        }
    }
}

pub fn register_font(family: &str, data: Vec<u8>, descriptors: [f32; 3]) -> Option<u32> {
    super::with_context(|context| context.register(family, data, descriptors))
}

pub fn release_font(face: u32) {
    super::with_context(|context| context.release_face(face));
}

pub fn derive_font_set(base: u32) -> u32 {
    super::with_context(|context| context.derive(base))
}

pub fn set_font_faces(set: u32, faces: Vec<u32>) {
    if super::with_context(|context| context.set_faces(set, faces)) {
        super::FONT_VERSION.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
    }
}

pub fn release_font_set(set: u32) {
    super::with_context(|context| context.release_set(set));
}

fn advance(font: &FontRef<'_>, glyph: GlyphId, vertical: bool) -> Option<f32> {
    let advance = if vertical {
        font.vmtx().ok()?.advance(glyph)?
    } else {
        font.hmtx().ok()?.advance(glyph)?
    };
    Some(f32::from(advance))
}

pub(crate) fn primary_metrics(
    fonts: &mut FontContext,
    families: &[FontFamilyName<'_>],
    attributes: Attributes,
    size: f32,
    vertical: bool,
) -> Option<PrimaryMetrics> {
    let mut query = fonts.collection.query(&mut fonts.source_cache);
    query.set_families(families.iter().map(|family| match family {
        FontFamilyName::Named(name) => QueryFamily::Named(name),
        FontFamilyName::Generic(generic) => QueryFamily::Generic(*generic),
    }));
    query.set_attributes(attributes);
    let found = query.first_available_font()?;
    drop(query);
    let font = FontRef::from_index(found.blob.as_ref(), found.index).ok()?;
    let location = LocationRef::default();
    let metrics = font.metrics(Size::unscaled(), location);
    let glyphs = font.glyph_metrics(Size::unscaled(), location);
    let charmap = font.charmap();
    let units_per_em = f32::from(metrics.units_per_em.max(1));
    let scale = |units: f32| units * size / units_per_em;
    let x_height = metrics
        .x_height
        .filter(|height| *height > 0.0)
        .or_else(|| Some(glyphs.bounds(charmap.map('x')?)?.y_max));
    let advance_of = |character: char| {
        let glyph = charmap.map(character)?;
        Some(advance(&font, glyph, vertical).map_or(size, scale))
    };
    let ascent = scale(metrics.ascent);
    Some(PrimaryMetrics {
        ascent,
        line_height: ascent.round()
            + scale(-metrics.descent).round()
            + scale(metrics.leading).round(),
        x_height: x_height.map(scale),
        cap_height: metrics.cap_height.filter(|height| *height > 0.0).map(scale),
        zero_advance: advance_of('0'),
        ic_advance: advance_of('\u{6c34}'),
    })
}
