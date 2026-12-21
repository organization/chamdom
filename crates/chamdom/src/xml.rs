use std::collections::{HashMap, HashSet};

use html5ever::{LocalName, Namespace, Prefix, QualName, local_name, ns};
use quick_xml::XmlVersion;
use quick_xml::events::{BytesRef, BytesStart, Event};
use quick_xml::name::ResolveResult;
use quick_xml::reader::NsReader;

use crate::element::{AttrValue, Attribute, has_registry_attribute};
use crate::ensure_sufficient_stack;
use crate::names::is_xml_name;
use crate::tree::{DomError, Flags, NodeId, NodeType, Tree};

const XML_NAMESPACE: &str = "http://www.w3.org/XML/1998/namespace";
const XMLNS_NAMESPACE: &str = "http://www.w3.org/2000/xmlns/";
const HTML_NAMESPACE: &str = "http://www.w3.org/1999/xhtml";

const VOID: [&str; 18] = [
    "area", "base", "basefont", "bgsound", "br", "col", "embed", "frame", "hr", "img", "input",
    "keygen", "link", "meta", "param", "source", "track", "wbr",
];

fn resolved(result: &ResolveResult<'_>) -> Result<Namespace, String> {
    match result {
        ResolveResult::Bound(namespace) => Ok(Namespace::from(namespace.0)),
        ResolveResult::Unbound => Ok(ns!()),
        ResolveResult::Unknown(prefix) => Err(format!("unbound namespace prefix {prefix}")),
    }
}

fn is_qualified_name(name: &str) -> bool {
    let mut parts = name.split(':');
    parts.clone().count() <= 2 && parts.all(is_xml_name)
}

fn internal_entities(text: &str) -> HashMap<String, String> {
    let mut entities = HashMap::new();
    let Some(subset) = text.find('[').map(|start| &text[start + 1..]) else {
        return entities;
    };
    for declaration in subset.split("<!ENTITY").skip(1) {
        let declaration = declaration.trim_start();
        let name_end = declaration
            .find(|c: char| c.is_ascii_whitespace())
            .unwrap_or(declaration.len());
        let (name, rest) = declaration.split_at(name_end);
        let rest = rest.trim_start();
        let Some(quote) = rest.chars().next().filter(|&c| c == '"' || c == '\'') else {
            continue;
        };
        if let Some(end) = rest[1..].find(quote)
            && name != "%"
        {
            entities
                .entry(name.to_owned())
                .or_insert_with(|| rest[1..=end].to_owned());
        }
    }
    entities
}

const MAX_EXPANSION: u64 = 1_000_000;
const MAX_AMPLIFICATION: u64 = 5;
const MAX_DEPTH: usize = 2048 + 1;

fn expand_reference(
    reference: &BytesRef<'_>,
    entities: &HashMap<String, String>,
    (expanded, consumed): (&mut u64, u64),
) -> Result<String, String> {
    let character = if reference.is_char_ref() {
        reference
            .resolve_char_ref()
            .map_err(|error| error.to_string())?
    } else {
        predefined_entity(&reference.xml10_content())
    };
    let name = reference.xml10_content();
    let text = match (character, entities.get(&*name)) {
        (Some(character), _) => character.to_string(),
        (None, Some(value)) => value.clone(),
        (None, None) => return Err(format!("undefined entity {name}")),
    };
    *expanded += u64::try_from(text.len()).unwrap_or(u64::MAX);
    if *expanded > MAX_EXPANSION && *expanded / MAX_AMPLIFICATION > consumed {
        return Err("entity expansion exceeds the limit".to_owned());
    }
    Ok(text)
}

fn parse_doctype(text: &str) -> Result<(String, String, String), String> {
    let text = text.trim();
    let name_end = text
        .find(|c: char| c.is_ascii_whitespace() || c == '[')
        .unwrap_or(text.len());
    let name = text[..name_end].to_owned();
    let rest = text[name_end..].trim_start();
    let quoted = |input: &str| -> Option<(String, usize)> {
        let quote = input.chars().next()?;
        if quote != '"' && quote != '\'' {
            return None;
        }
        let end = input[1..].find(quote)? + 1;
        Some((input[1..end].to_owned(), end + 1))
    };
    let mut public_id = String::new();
    let mut system_id = String::new();
    let missing = || "missing doctype literal".to_owned();
    if let Some(after) = rest.strip_prefix("PUBLIC") {
        let after = after.trim_start();
        let (value, used) = quoted(after).ok_or_else(missing)?;
        public_id = value;
        (system_id, _) = quoted(after[used..].trim_start()).ok_or_else(missing)?;
    } else if let Some(after) = rest.strip_prefix("SYSTEM") {
        (system_id, _) = quoted(after.trim_start()).ok_or_else(missing)?;
    }
    Ok((name, public_id, system_id))
}

fn predefined_entity(name: &str) -> Option<char> {
    match name {
        "amp" => Some('&'),
        "lt" => Some('<'),
        "gt" => Some('>'),
        "quot" => Some('"'),
        "apos" => Some('\''),
        _ => None,
    }
}

impl Tree {
    pub fn parse_xml_document(&mut self, xml: &str) -> Result<NodeId, String> {
        let log = self.suspend_mutation_log();
        let document = self.create_document(true);
        let result = self.parse_xml_into(document, xml);
        if result.is_err() {
            self.release_unreachable(document);
        }
        self.resume_mutation_log(log);
        result.map(|()| document)
    }

    fn append_xml_text(&mut self, parent: NodeId, document: NodeId, text: &str) {
        if text.is_empty() {
            return;
        }
        if let Some(last) = self.last_child(parent)
            && self.node_type(last) == NodeType::Text
        {
            self.store.with_data_mut(last, |data| data.push_str(text));
            return;
        }
        let node = self.create_text(document, text);
        self.insert(node, parent, None);
    }

    fn xml_element(
        &mut self,
        reader: &NsReader<&[u8]>,
        start: &BytesStart<'_>,
        namespace: Namespace,
        document: NodeId,
        parent: NodeId,
        root_seen: &mut bool,
    ) -> Result<NodeId, String> {
        if parent == document {
            if *root_seen {
                return Err("junk after document element".to_owned());
            }
            *root_seen = true;
        }
        let name = start.name();
        if !is_qualified_name(name.as_ref()) {
            return Err("invalid element name".to_owned());
        }
        let prefix = name.prefix().map(|prefix| Prefix::from(prefix.as_ref()));
        let local = LocalName::from(start.local_name().as_ref());
        let mut attributes: Vec<Attribute> = Vec::new();
        for attribute in start.attributes() {
            let attribute = attribute.map_err(|error| error.to_string())?;
            let key = attribute.key;
            if !is_qualified_name(key.as_ref()) {
                return Err("invalid attribute name".to_owned());
            }
            let value = attribute
                .normalized_value(XmlVersion::Implicit1_0)
                .map_err(|error| error.to_string())?
                .into_owned();
            let (attribute_namespace, attribute_local) = if key.as_ref() == "xmlns" {
                (Namespace::from(XMLNS_NAMESPACE), LocalName::from("xmlns"))
            } else if key
                .prefix()
                .is_some_and(|prefix| prefix.as_ref() == "xmlns")
            {
                (
                    Namespace::from(XMLNS_NAMESPACE),
                    LocalName::from(key.local_name().as_ref()),
                )
            } else {
                let (result, local) = reader.resolver().resolve_attribute(key);
                (resolved(&result)?, LocalName::from(local.as_ref()))
            };
            if attributes.iter().any(|existing| {
                existing.name.ns == attribute_namespace && existing.name.local == attribute_local
            }) {
                return Err("duplicate attribute".to_owned());
            }
            let attribute_prefix = key.prefix().map(|prefix| Prefix::from(prefix.as_ref()));
            attributes.push(Attribute {
                name: QualName::new(attribute_prefix, attribute_namespace, attribute_local),
                value: AttrValue::from(value),
            });
        }
        let script =
            local == local_name!("script") && (namespace == ns!(html) || namespace == ns!(svg));
        let element = self.create_element(
            document,
            QualName::new(prefix, namespace, local),
            attributes,
        );
        if script {
            self.set_flag(element, Flags::SCRIPT_STARTED, true);
        }
        if self
            .element(element)
            .is_some_and(|record| has_registry_attribute(&record.attributes))
        {
            self.set_flag(element, Flags::NULL_REGISTRY, true);
        }
        self.inherit_registry(parent, element);
        self.insert(element, parent, None);
        Ok(element)
    }

    fn children_parent(&self, element: NodeId) -> NodeId {
        self.element(element)
            .and_then(|record| record.template_contents)
            .unwrap_or(element)
    }

    fn parse_xml_into(&mut self, document: NodeId, xml: &str) -> Result<(), String> {
        let mut reader = NsReader::from_str(xml);
        let config = reader.config_mut();
        config.trim_text(false);
        config.check_end_names = true;
        config.check_comments = true;
        config.expand_empty_elements = false;
        let mut stack = vec![document];
        let mut root_seen = false;
        let mut entities: HashMap<String, String> = HashMap::new();
        let mut expanded = 0_u64;
        loop {
            let (resolution, event) = reader
                .read_resolved_event()
                .map_err(|error| error.to_string())?;
            let element_namespace = resolved(&resolution);
            let parent = *stack.last().expect("the document stays on the stack");
            if matches!(event, Event::Start(_) | Event::Empty(_)) && stack.len() > MAX_DEPTH {
                return Err("excessive depth in document".to_owned());
            }
            match event {
                Event::Start(start) => {
                    let element = self.xml_element(
                        &reader,
                        &start,
                        element_namespace?,
                        document,
                        parent,
                        &mut root_seen,
                    )?;
                    stack.push(self.children_parent(element));
                }
                Event::Empty(start) => {
                    self.xml_element(
                        &reader,
                        &start,
                        element_namespace?,
                        document,
                        parent,
                        &mut root_seen,
                    )?;
                }
                Event::End(_) => {
                    stack.pop();
                }
                Event::Text(text) => {
                    let content = text.xml10_content();
                    if parent == document {
                        if !content.trim().is_empty() {
                            return Err("text outside the document element".to_owned());
                        }
                        continue;
                    }
                    self.append_xml_text(parent, document, &content);
                }
                Event::GeneralRef(reference) => {
                    if parent == document {
                        return Err("reference outside the document element".to_owned());
                    }
                    let consumed = reader.buffer_position();
                    let text = expand_reference(&reference, &entities, (&mut expanded, consumed))?;
                    self.append_xml_text(parent, document, &text);
                }
                Event::CData(data) => {
                    let content = data.into_inner().into_owned();
                    let node = self.create_cdata_section(document, &content);
                    self.insert(node, parent, None);
                }
                Event::Comment(comment) => {
                    let node = self.create_comment(document, &comment.xml10_content());
                    self.insert(node, parent, None);
                }
                Event::PI(instruction) => {
                    let target = instruction.target().to_owned();
                    if target.eq_ignore_ascii_case("xml") {
                        continue;
                    }
                    let content = instruction.content().trim_start().to_owned();
                    let node = self.create_processing_instruction(document, &target, &content);
                    self.insert(node, parent, None);
                }
                Event::DocType(doctype) => {
                    let text = doctype.xml10_content();
                    entities = internal_entities(&text);
                    let (name, public_id, system_id) = parse_doctype(&text)?;
                    let node = self.create_doctype(document, &name, &public_id, &system_id);
                    self.insert(node, document, None);
                }
                Event::Decl(_) => {}
                Event::Eof => break,
            }
        }
        if stack.len() != 1 {
            return Err("unclosed element".to_owned());
        }
        if !root_seen {
            return Err("no root element".to_owned());
        }
        Ok(())
    }
}

type PrefixMap = HashMap<String, Vec<String>>;

struct XmlSerializer<'a> {
    tree: &'a Tree,
    require_well_formed: bool,
    out: String,
    prefix_index: u32,
}

fn escape_xml_text(out: &mut String, text: &str) {
    for character in text.chars() {
        match character {
            '&' => out.push_str("&amp;"),
            '<' => out.push_str("&lt;"),
            '>' => out.push_str("&gt;"),
            _ => out.push(character),
        }
    }
}

fn escape_xml_attribute(out: &mut String, text: &str) {
    for character in text.chars() {
        match character {
            '&' => out.push_str("&amp;"),
            '"' => out.push_str("&quot;"),
            '<' => out.push_str("&lt;"),
            '>' => out.push_str("&gt;"),
            '\t' => out.push_str("&#x9;"),
            '\n' => out.push_str("&#xA;"),
            '\r' => out.push_str("&#xD;"),
            _ => out.push(character),
        }
    }
}

fn is_xml_char(character: char) -> bool {
    matches!(character, '\t' | '\n' | '\r' | '\u{20}'..='\u{D7FF}' | '\u{E000}'..='\u{FFFD}' | '\u{10000}'..)
}

fn preferred_prefix(map: &PrefixMap, namespace: &str, preferred: Option<&str>) -> Option<String> {
    let candidates = map.get(namespace)?;
    if let Some(preferred) = preferred
        && candidates.iter().any(|candidate| candidate == preferred)
    {
        return Some(preferred.to_owned());
    }
    candidates.last().cloned()
}

fn has_prefix(map: &PrefixMap, namespace: &str, prefix: &str) -> bool {
    map.get(namespace)
        .is_some_and(|candidates| candidates.iter().any(|candidate| candidate == prefix))
}

fn pop_prefixes(map: &mut PrefixMap, pushed: Vec<String>) {
    for namespace in pushed.into_iter().rev() {
        let Some(prefixes) = map.get_mut(&namespace) else {
            continue;
        };
        prefixes.pop();
        if prefixes.is_empty() {
            map.remove(&namespace);
        }
    }
}

impl XmlSerializer<'_> {
    fn fail(&self) -> Result<(), DomError> {
        if self.require_well_formed {
            Err(DomError::InvalidState)
        } else {
            Ok(())
        }
    }

    fn generate_prefix(
        &mut self,
        map: &mut PrefixMap,
        namespace: &str,
        pushed: &mut Vec<String>,
    ) -> String {
        let prefix = format!("ns{}", self.prefix_index);
        self.prefix_index += 1;
        map.entry(namespace.to_owned())
            .or_default()
            .push(prefix.clone());
        pushed.push(namespace.to_owned());
        prefix
    }

    fn node(
        &mut self,
        node: NodeId,
        namespace: Option<&str>,
        map: &mut PrefixMap,
    ) -> Result<(), DomError> {
        match self.tree.node_type(node) {
            NodeType::Element => self.element(node, namespace, map),
            NodeType::Document => {
                if self.require_well_formed && self.tree.document_element(node).is_none() {
                    return Err(DomError::InvalidState);
                }
                let mut child = self.tree.first_child(node);
                while let Some(current) = child {
                    self.node(current, namespace, map)?;
                    child = self.tree.next_sibling(current);
                }
                Ok(())
            }
            NodeType::DocumentFragment => {
                let mut child = self.tree.first_child(node);
                while let Some(current) = child {
                    self.node(current, namespace, map)?;
                    child = self.tree.next_sibling(current);
                }
                Ok(())
            }
            NodeType::Comment => {
                let data = self.tree.data(node);
                if data.contains("--") || data.ends_with('-') || !data.chars().all(is_xml_char) {
                    self.fail()?;
                }
                self.out.push_str("<!--");
                self.out.push_str(data);
                self.out.push_str("-->");
                Ok(())
            }
            NodeType::Text => {
                let data = self.tree.data(node);
                if !data.chars().all(is_xml_char) {
                    self.fail()?;
                }
                escape_xml_text(&mut self.out, data);
                Ok(())
            }
            NodeType::CDataSection => {
                self.out.push_str("<![CDATA[");
                self.out.push_str(self.tree.data(node));
                self.out.push_str("]]>");
                Ok(())
            }
            NodeType::ProcessingInstruction => {
                let target = self.tree.processing_instruction_target(node);
                let data = self.tree.data(node);
                if target.contains(':') || target.eq_ignore_ascii_case("xml") || data.contains("?>")
                {
                    self.fail()?;
                }
                self.out.push_str("<?");
                self.out.push_str(target);
                self.out.push(' ');
                self.out.push_str(data);
                self.out.push_str("?>");
                Ok(())
            }
            NodeType::DocumentType => {
                let doctype = self.tree.doctype(node);
                if doctype.public_id.contains('"') && doctype.public_id.contains('\'') {
                    self.fail()?;
                }
                self.out.push_str("<!DOCTYPE ");
                self.out.push_str(&doctype.name);
                if !doctype.public_id.is_empty() {
                    self.out.push_str(" PUBLIC \"");
                    self.out.push_str(&doctype.public_id);
                    self.out.push('"');
                } else if !doctype.system_id.is_empty() {
                    self.out.push_str(" SYSTEM");
                }
                if !doctype.system_id.is_empty() {
                    self.out.push_str(" \"");
                    self.out.push_str(&doctype.system_id);
                    self.out.push('"');
                }
                self.out.push('>');
                Ok(())
            }
        }
    }

    fn record_namespaces(
        &self,
        element: NodeId,
        map: &mut PrefixMap,
        local_prefixes: &mut HashMap<String, String>,
        pushed: &mut Vec<String>,
    ) -> Option<String> {
        let mut default_namespace = None;
        for attribute in self.tree.attributes(element) {
            if &*attribute.name.ns != XMLNS_NAMESPACE {
                if !self.require_well_formed
                    && attribute.name.ns.is_empty()
                    && attribute.name.prefix.is_none()
                    && &*attribute.name.local == "xmlns"
                    && default_namespace.is_none()
                {
                    default_namespace = Some(attribute.value.as_str().to_owned());
                }
                continue;
            }
            if attribute.name.prefix.is_none() {
                default_namespace = Some(attribute.value.as_str().to_owned());
                continue;
            }
            let prefix = attribute.name.local.to_string();
            let namespace = attribute.value.as_str().to_owned();
            if namespace == XML_NAMESPACE || has_prefix(map, &namespace, &prefix) {
                continue;
            }
            map.entry(namespace.clone())
                .or_default()
                .push(prefix.clone());
            pushed.push(namespace.clone());
            local_prefixes.insert(prefix, namespace);
        }
        default_namespace
    }

    fn element(
        &mut self,
        element: NodeId,
        inherited: Option<&str>,
        map: &mut PrefixMap,
    ) -> Result<(), DomError> {
        let mut pushed = Vec::new();
        let result = self.element_inner(element, inherited, map, &mut pushed);
        pop_prefixes(map, pushed);
        result
    }

    fn element_inner(
        &mut self,
        element: NodeId,
        inherited: Option<&str>,
        map: &mut PrefixMap,
        pushed: &mut Vec<String>,
    ) -> Result<(), DomError> {
        let record = self.tree.element(element).expect("an element");
        let local = record.name.local.to_string();
        if self.require_well_formed && (local.contains(':') || !crate::names::is_xml_name(&local)) {
            return Err(DomError::InvalidState);
        }
        let mut local_prefixes = HashMap::new();
        let local_default = self.record_namespaces(element, map, &mut local_prefixes, pushed);
        self.out.push('<');
        let (qualified_name, inherited_namespace, ignore_namespace_definition) = self.start_tag(
            element,
            inherited,
            map,
            &local_prefixes,
            local_default.as_deref(),
            pushed,
        )?;
        self.attributes(
            element,
            map,
            &local_prefixes,
            ignore_namespace_definition,
            pushed,
        )?;
        let has_children = self.tree.first_child(element).is_some()
            || record
                .template_contents
                .is_some_and(|contents| self.tree.first_child(contents).is_some());
        let is_html = &*record.name.ns == HTML_NAMESPACE;
        if is_html && !has_children && VOID.contains(&local.as_str()) {
            self.out.push_str(" />");
            return Ok(());
        }
        if !is_html && !has_children {
            self.out.push_str("/>");
            return Ok(());
        }
        self.out.push('>');
        let container = if is_html && record.name.local == local_name!("template") {
            record.template_contents.unwrap_or(element)
        } else {
            element
        };
        let mut child = self.tree.first_child(container);
        while let Some(current) = child {
            ensure_sufficient_stack(|| self.node(current, inherited_namespace.as_deref(), map))?;
            child = self.tree.next_sibling(current);
        }
        self.out.push_str("</");
        self.out.push_str(&qualified_name);
        self.out.push('>');
        Ok(())
    }

    fn start_tag(
        &mut self,
        element: NodeId,
        inherited: Option<&str>,
        map: &mut PrefixMap,
        local_prefixes: &HashMap<String, String>,
        local_default: Option<&str>,
        pushed: &mut Vec<String>,
    ) -> Result<(String, Option<String>, bool), DomError> {
        let record = self.tree.element(element).expect("an element");
        let local = record.name.local.to_string();
        let element_namespace = (!record.name.ns.is_empty()).then(|| record.name.ns.to_string());
        let element_prefix = record.name.prefix.as_ref().map(ToString::to_string);
        if inherited == element_namespace.as_deref() {
            let qualified_name = if element_namespace.as_deref() == Some(XML_NAMESPACE) {
                format!("xml:{local}")
            } else {
                local
            };
            self.out.push_str(&qualified_name);
            return Ok((qualified_name, element_namespace, local_default.is_some()));
        }
        let namespace = element_namespace.clone().unwrap_or_default();
        let mut candidate = preferred_prefix(map, &namespace, element_prefix.as_deref());
        if element_prefix.as_deref() == Some("xmlns") {
            self.fail()?;
            candidate.clone_from(&element_prefix);
        }
        if let Some(candidate) = candidate.filter(|_| element_namespace.is_some()) {
            let qualified_name = format!("{candidate}:{local}");
            self.out.push_str(&qualified_name);
            let inherited = match local_default {
                Some(default) if default != XML_NAMESPACE => {
                    (!default.is_empty()).then(|| default.to_owned())
                }
                _ => inherited.map(str::to_owned),
            };
            return Ok((qualified_name, inherited, false));
        }
        if let Some(mut prefix) = element_prefix.filter(|_| element_namespace.is_some()) {
            if local_prefixes.contains_key(&prefix) {
                prefix = self.generate_prefix(map, &namespace, pushed);
            } else {
                map.entry(namespace.clone())
                    .or_default()
                    .push(prefix.clone());
                pushed.push(namespace.clone());
            }
            let qualified_name = format!("{prefix}:{local}");
            self.out.push_str(&qualified_name);
            self.out.push_str(" xmlns:");
            self.out.push_str(&prefix);
            self.out.push_str("=\"");
            escape_xml_attribute(&mut self.out, &namespace);
            self.out.push('"');
            let inherited = match local_default {
                Some(default) => (!default.is_empty()).then(|| default.to_owned()),
                None => inherited.map(str::to_owned),
            };
            return Ok((qualified_name, inherited, false));
        }
        let declared = local_default.map(|default| (!default.is_empty()).then_some(default));
        if declared != Some(element_namespace.as_deref()) {
            self.out.push_str(&local);
            self.out.push_str(" xmlns=\"");
            escape_xml_attribute(&mut self.out, &namespace);
            self.out.push('"');
            return Ok((local, element_namespace, true));
        }
        self.out.push_str(&local);
        Ok((local, element_namespace, false))
    }

    fn attributes(
        &mut self,
        element: NodeId,
        map: &mut PrefixMap,
        local_prefixes: &HashMap<String, String>,
        ignore_namespace_definition: bool,
        pushed: &mut Vec<String>,
    ) -> Result<(), DomError> {
        let attributes = self.tree.attributes(element).to_vec();
        let mut seen: Option<HashSet<(String, String)>> = self
            .require_well_formed
            .then(|| HashSet::with_capacity(attributes.len()));
        for attribute in &attributes {
            let namespace = attribute.name.ns.to_string();
            let local = attribute.name.local.to_string();
            if let Some(seen) = &mut seen
                && !seen.insert((namespace.clone(), local.clone()))
            {
                return Err(DomError::InvalidState);
            }
            let attribute_prefix = attribute.name.prefix.as_ref().map(ToString::to_string);
            let mut candidate = None;
            if !namespace.is_empty() {
                candidate = preferred_prefix(map, &namespace, attribute_prefix.as_deref());
                if namespace == XMLNS_NAMESPACE {
                    if attribute.value == XML_NAMESPACE
                        || (attribute_prefix.is_none() && ignore_namespace_definition)
                        || (attribute_prefix.is_some()
                            && local_prefixes
                                .get(&local)
                                .is_some_and(|value| value.as_str() != attribute.value.as_str()))
                    {
                        continue;
                    }
                    if self.require_well_formed && attribute.value == XMLNS_NAMESPACE {
                        return Err(DomError::InvalidState);
                    }
                    if self.require_well_formed
                        && attribute.value.is_empty()
                        && attribute_prefix.is_some()
                    {
                        return Err(DomError::InvalidState);
                    }
                    if attribute_prefix.as_deref() == Some("xmlns") {
                        candidate = Some("xmlns".to_owned());
                    } else {
                        candidate = None;
                    }
                } else if candidate.is_none() {
                    let prefix = match attribute_prefix.as_deref() {
                        Some(prefix)
                            if prefix != "xmlns"
                                && !local_prefixes.contains_key(prefix)
                                && !map.values().any(|prefixes| {
                                    prefixes.iter().any(|existing| existing == prefix)
                                }) =>
                        {
                            map.entry(namespace.clone())
                                .or_default()
                                .push(prefix.to_owned());
                            pushed.push(namespace.clone());
                            prefix.to_owned()
                        }
                        _ => self.generate_prefix(map, &namespace, pushed),
                    };
                    self.out.push_str(" xmlns:");
                    self.out.push_str(&prefix);
                    self.out.push_str("=\"");
                    escape_xml_attribute(&mut self.out, &namespace);
                    self.out.push('"');
                    candidate = Some(prefix);
                }
            } else if !self.require_well_formed
                && ignore_namespace_definition
                && attribute_prefix.is_none()
                && local == "xmlns"
            {
                continue;
            }
            self.out.push(' ');
            if let Some(candidate) = &candidate {
                self.out.push_str(candidate);
                self.out.push(':');
            }
            if self.require_well_formed
                && (local.contains(':') || (namespace.is_empty() && local == "xmlns"))
            {
                return Err(DomError::InvalidState);
            }
            self.out.push_str(&local);
            self.out.push_str("=\"");
            escape_xml_attribute(&mut self.out, &attribute.value);
            self.out.push('"');
        }
        Ok(())
    }
}

impl Tree {
    pub fn serialize_xml(
        &self,
        node: NodeId,
        require_well_formed: bool,
    ) -> Result<String, DomError> {
        let mut serializer = XmlSerializer {
            tree: self,
            require_well_formed,
            out: String::new(),
            prefix_index: 1,
        };
        let mut map = PrefixMap::new();
        map.insert(XML_NAMESPACE.to_owned(), vec!["xml".to_owned()]);
        serializer.node(node, None, &mut map)?;
        Ok(serializer.out)
    }

    pub fn serialize_xml_children(
        &self,
        node: NodeId,
        require_well_formed: bool,
    ) -> Result<String, DomError> {
        let mut serializer = XmlSerializer {
            tree: self,
            require_well_formed,
            out: String::new(),
            prefix_index: 1,
        };
        let mut map = PrefixMap::new();
        map.insert(XML_NAMESPACE.to_owned(), vec!["xml".to_owned()]);
        let container = self
            .element(node)
            .and_then(|element| element.template_contents)
            .unwrap_or(node);
        let mut child = self.first_child(container);
        while let Some(current) = child {
            serializer.node(current, None, &mut map)?;
            child = self.next_sibling(current);
        }
        Ok(serializer.out)
    }
}
