use std::collections::HashMap;

use html5ever::{LocalName, Namespace, Prefix, ns};

use crate::tree::{DomError, to_u32};

#[derive(Default)]
pub struct Names {
    ids: HashMap<LocalName, u32>,
    names: Vec<LocalName>,
}

impl Names {
    pub fn intern(&mut self, name: &LocalName) -> u32 {
        if let Some(&id) = self.ids.get(name) {
            return id;
        }
        let id = to_u32(self.names.len());
        self.names.push(name.clone());
        self.ids.insert(name.clone(), id);
        id
    }

    pub fn get(&self, id: u32) -> &LocalName {
        &self.names[id as usize]
    }
}

#[derive(Clone, Copy, PartialEq, Eq)]
pub enum NamespaceKind {
    Other,
    Html,
    Svg,
    MathMl,
}

impl NamespaceKind {
    pub fn of(namespace: &Namespace) -> Self {
        match *namespace {
            ns!(html) => Self::Html,
            ns!(svg) => Self::Svg,
            ns!(mathml) => Self::MathMl,
            _ => Self::Other,
        }
    }
}

const fn is_forbidden_in_name(c: char) -> bool {
    c.is_ascii_whitespace() || matches!(c, '\0' | '/' | '>')
}

pub fn is_valid_attribute_local_name(name: &str) -> bool {
    !name.is_empty() && !name.chars().any(|c| is_forbidden_in_name(c) || c == '=')
}

pub fn is_valid_namespace_prefix(prefix: &str) -> bool {
    !prefix.is_empty() && !prefix.chars().any(is_forbidden_in_name)
}

pub fn is_valid_doctype_name(name: &str) -> bool {
    !name
        .chars()
        .any(|c| c.is_ascii_whitespace() || matches!(c, '\0' | '>'))
}

pub fn is_valid_element_local_name(name: &str) -> bool {
    let mut chars = name.chars();
    let Some(first) = chars.next() else {
        return false;
    };
    if first.is_ascii_alphabetic() {
        return !name.chars().any(is_forbidden_in_name);
    }
    let is_extended = |c: char| matches!(c, ':' | '_') || c >= '\u{80}';
    is_extended(first)
        && chars.all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '.') || is_extended(c))
}

fn is_xml_name_start(c: char) -> bool {
    matches!(c,
        ':' | 'A'..='Z' | '_' | 'a'..='z' | '\u{C0}'..='\u{D6}' | '\u{D8}'..='\u{F6}' | '\u{F8}'..='\u{2FF}'
        | '\u{370}'..='\u{37D}' | '\u{37F}'..='\u{1FFF}' | '\u{200C}'..='\u{200D}' | '\u{2070}'..='\u{218F}'
        | '\u{2C00}'..='\u{2FEF}' | '\u{3001}'..='\u{D7FF}' | '\u{F900}'..='\u{FDCF}' | '\u{FDF0}'..='\u{FFFD}'
        | '\u{10000}'..='\u{EFFFF}')
}

pub fn is_xml_name(name: &str) -> bool {
    let mut chars = name.chars();
    chars.next().is_some_and(is_xml_name_start)
        && chars.all(|c| {
            is_xml_name_start(c)
                || matches!(c, '-' | '.' | '0'..='9' | '\u{B7}' | '\u{300}'..='\u{36F}' | '\u{203F}'..='\u{2040}')
        })
}

const RESERVED_CUSTOM_ELEMENT_NAMES: [&str; 8] = [
    "annotation-xml",
    "color-profile",
    "font-face",
    "font-face-src",
    "font-face-uri",
    "font-face-format",
    "font-face-name",
    "missing-glyph",
];

pub fn is_valid_custom_element_name(name: &str) -> bool {
    is_valid_element_local_name(name)
        && name.starts_with(|c: char| c.is_ascii_lowercase())
        && !name.chars().any(|c| c.is_ascii_uppercase())
        && name.contains('-')
        && !RESERVED_CUSTOM_ELEMENT_NAMES.contains(&name)
}

#[derive(Clone, Copy, PartialEq, Eq)]
pub enum NameContext {
    Element,
    Attribute,
}

pub fn validate_and_extract(
    namespace: Option<&str>,
    qualified_name: &str,
    context: NameContext,
) -> Result<(Namespace, Option<Prefix>, LocalName), DomError> {
    let namespace = namespace.filter(|namespace| !namespace.is_empty());
    let (prefix, local) = match qualified_name.split_once(':') {
        Some((prefix, local)) => {
            if !is_valid_namespace_prefix(prefix) {
                return Err(DomError::InvalidCharacter);
            }
            (Some(prefix), local)
        }
        None => (None, qualified_name),
    };
    let valid_local = match context {
        NameContext::Attribute => is_valid_attribute_local_name(local),
        NameContext::Element => is_valid_element_local_name(local),
    };
    if !valid_local {
        return Err(DomError::InvalidCharacter);
    }
    let namespace = namespace.map(Namespace::from).unwrap_or_default();
    let xml_misused = prefix == Some("xml") && namespace != ns!(xml);
    let xmlns_misused =
        (qualified_name == "xmlns" || prefix == Some("xmlns")) != (namespace == ns!(xmlns));
    if (prefix.is_some() && namespace.is_empty()) || xml_misused || xmlns_misused {
        return Err(DomError::Namespace);
    }
    Ok((namespace, prefix.map(Prefix::from), LocalName::from(local)))
}
