mod dom;
mod element;
mod escape;
mod names;
mod parse;
mod select;
mod serialize;
mod tree;

pub use element::{Attribute, ElementRecord, qualified_name};
pub use escape::{escape_attribute, escape_text};
pub use html5ever::{LocalName, Namespace, Prefix, QualName};
pub use names::{Names, NamespaceKind, is_valid_doctype_name, is_valid_element_local_name};
pub use select::{ElementRef, Selectors};
pub use tree::{
    Doctype, DocumentRecord, DomError, Field, Flags, Header, NodeId, NodeType, Page, QuirksMode,
    Store, Tree,
};
