mod animation;
pub mod canvas;
mod charset;
mod cssom;
mod dom;
mod element;
mod escape;
mod layout;
pub mod media;

pub use layout::{
    FontSetup, derive_font_set, font_set, register_font, release_font, release_font_set,
    set_font_faces,
};
mod names;
mod parse;
mod patch;
mod sanitize;
mod select;
mod serialize;
mod shadow;
mod sheets;
pub mod simd;
mod styling;
mod tree;
mod xml;

pub use animation::{
    AnimationChange, KeyframeInput, KeyframeOutput, animatable_property, parse_easing,
};
pub use charset::prescan_meta_charset;
pub use cssom::{css_property_names, css_supports, css_supports_declaration};
pub use dom::{
    LOG_ADOPTED, LOG_INSERTED, LOG_MOVE_REMOVE, LOG_MOVED, LOG_RANGE_INSERT, LOG_RECORD, LOG_REMOVE,
};
pub use element::{Attribute, ElementRecord, qualified_name};
pub use escape::{character_reference, escape_attribute, escape_text};
pub use html5ever::{LocalName, Namespace, Prefix, QualName};
pub use layout::Metrics;
pub use names::{
    NameContext, Names, NamespaceKind, is_valid_attribute_local_name, is_valid_doctype_name,
    is_valid_element_local_name, validate_and_extract,
};
pub use parse::{DocumentParser, FragmentOptions, NodeLocation, ParserStep, Position, Span};
pub use sanitize::{Sanitizer, SanitizerAction, SanitizerElement, SanitizerName};
pub use select::{ElementRef, Selectors};
pub use shadow::{ShadowRootInit, ShadowRootMode, ShadowRootRecord, SlotAssignment};
pub use sheets::{ImportInfo, PendingImport, SourceFit, SourceSize};
pub use styling::pseudo_element_name;
pub use tree::{
    Doctype, DocumentRecord, DomError, Field, Flags, Header, NaturalSize, NodeId, NodeType, Page,
    QuirksMode, Store, Tree,
};

pub(crate) fn ensure_sufficient_stack<R>(f: impl FnOnce() -> R) -> R {
    stacker::maybe_grow(256 * 1024, 4 * 1024 * 1024, f)
}
