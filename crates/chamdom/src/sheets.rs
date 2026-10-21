use std::borrow::Cow;

use cssparser::Parser;
use cssparser::ToCss as _;
use html5ever::{local_name, ns};
use selectors::matching::QuirksMode as SelectorQuirksMode;
use style::custom_properties::AttrTaint;
use style::media_queries::MediaList;
use style::parser::ParserContext;
use style::properties::parse_style_attribute;
use style::selector_parser::SelectorParser;
use style::servo_arc::Arc;
use style::shared_lock::{Locked, SharedRwLockReadGuard, ToCssWithGuard};
use style::stylesheets::{
    AllowImportRules, CssRule, CssRuleType, CssRuleTypes, CssRules, CustomMediaEvaluator,
    DocumentStyleSheet, Origin, RulesMutateError, Stylesheet,
};
use style_traits::{ParsingMode, ToCss};

use crate::select::URL_DATA;
use crate::styling::{DEFAULT_VIEWPORT, make_device};
use crate::tree::{DomError, Header, NodeId, NodeType, QuirksMode, Tree};

pub(crate) struct SheetRecord {
    pub(crate) document: NodeId,
    pub(crate) owner: Option<NodeId>,
    pub(crate) source: String,
    pub(crate) sheet: DocumentStyleSheet,
}

const fn quirks(mode: QuirksMode) -> SelectorQuirksMode {
    match mode {
        QuirksMode::NoQuirks => SelectorQuirksMode::NoQuirks,
        QuirksMode::LimitedQuirks => SelectorQuirksMode::LimitedQuirks,
        QuirksMode::Quirks => SelectorQuirksMode::Quirks,
    }
}

fn rule_key(rule: &CssRule) -> usize {
    let pointer = match rule {
        CssRule::Style(rule) => rule.heap_ptr(),
        CssRule::Namespace(rule) => rule.heap_ptr(),
        CssRule::Import(rule) => rule.heap_ptr(),
        CssRule::Media(rule) => rule.heap_ptr(),
        CssRule::CustomMedia(rule) => rule.heap_ptr(),
        CssRule::Container(rule) => rule.heap_ptr(),
        CssRule::FontFace(rule) => rule.heap_ptr(),
        CssRule::FontFeatureValues(rule) => rule.heap_ptr(),
        CssRule::FontPaletteValues(rule) => rule.heap_ptr(),
        CssRule::CounterStyle(rule) => rule.heap_ptr(),
        CssRule::Keyframes(rule) => rule.heap_ptr(),
        CssRule::Margin(rule) => rule.heap_ptr(),
        CssRule::Supports(rule) => rule.heap_ptr(),
        CssRule::Page(rule) => rule.heap_ptr(),
        CssRule::Property(rule) => rule.heap_ptr(),
        CssRule::Document(rule) => rule.heap_ptr(),
        CssRule::LayerBlock(rule) => rule.heap_ptr(),
        CssRule::LayerStatement(rule) => rule.heap_ptr(),
        CssRule::Scope(rule) => rule.heap_ptr(),
        CssRule::StartingStyle(rule) => rule.heap_ptr(),
        CssRule::AppearanceBase(rule) => rule.heap_ptr(),
        CssRule::PositionTry(rule) => rule.heap_ptr(),
        CssRule::NestedDeclarations(rule) => rule.heap_ptr(),
        CssRule::ViewTransition(rule) => rule.heap_ptr(),
    };
    pointer as usize
}

fn child_rules(rule: &CssRule, guard: &SharedRwLockReadGuard) -> Option<Arc<Locked<CssRules>>> {
    match rule {
        CssRule::Media(rule) => Some(rule.rules.clone()),
        CssRule::Supports(rule) => Some(rule.rules.clone()),
        CssRule::Container(rule) => Some(rule.rules.clone()),
        CssRule::LayerBlock(rule) => Some(rule.rules.clone()),
        CssRule::Scope(rule) => Some(rule.rules.clone()),
        CssRule::StartingStyle(rule) => Some(rule.rules.clone()),
        CssRule::Document(rule) => Some(rule.rules.clone()),
        CssRule::AppearanceBase(rule) => Some(rule.rules.clone()),
        CssRule::Page(rule) => Some(rule.read_with(guard).rules.clone()),
        CssRule::Style(rule) => rule.read_with(guard).rules.clone(),
        _ => None,
    }
}

fn find_rule(
    rules: &Locked<CssRules>,
    guard: &SharedRwLockReadGuard,
    key: usize,
) -> Option<CssRule> {
    for rule in &rules.read_with(guard).0 {
        if rule_key(rule) == key {
            return Some(rule.clone());
        }
        if let Some(children) = child_rules(rule, guard)
            && let Some(found) = find_rule(&children, guard, key)
        {
            return Some(found);
        }
    }
    None
}

const fn mutate_error(error: &RulesMutateError) -> DomError {
    match *error {
        RulesMutateError::Syntax => DomError::Syntax,
        RulesMutateError::IndexSize => DomError::IndexSize,
        RulesMutateError::HierarchyRequest => DomError::HierarchyRequest,
        RulesMutateError::InvalidState => DomError::InvalidState,
    }
}

fn parse_media(text: &str, mode: QuirksMode) -> MediaList {
    let context = ParserContext::new(
        Origin::Author,
        &URL_DATA,
        Some(CssRuleType::Media),
        ParsingMode::DEFAULT,
        quirks(mode),
        Cow::default(),
        None,
        None,
        AttrTaint::default(),
    );
    let mut context = context;
    MediaList::parse(&mut context, &mut Parser::new(text))
}

impl Tree {
    pub fn media_text(&self, document: NodeId, query: &str) -> String {
        crate::styling::enable_preferences();
        parse_media(query, self.document(document).quirks_mode).to_css_string()
    }

    pub fn match_media(&self, document: NodeId, query: &str) -> bool {
        crate::styling::enable_preferences();
        let record = self.document(document);
        let device = make_device(
            record.viewport.unwrap_or(DEFAULT_VIEWPORT),
            record.quirks_mode,
        );
        parse_media(query, record.quirks_mode).evaluate(
            &device,
            quirks(record.quirks_mode),
            &mut CustomMediaEvaluator::none(),
        )
    }

    fn parse_sheet(
        &self,
        document: NodeId,
        source: &str,
        media: Option<&str>,
    ) -> DocumentStyleSheet {
        let mode = self.document(document).quirks_mode;
        let lock = &self.store.style_lock;
        let media = media.map_or_else(MediaList::empty, |media| parse_media(media, mode));
        DocumentStyleSheet(Arc::new(Stylesheet::from_str(
            source,
            URL_DATA.clone(),
            Origin::Author,
            Arc::new(lock.wrap(media)),
            lock.clone(),
            None,
            None,
            quirks(mode),
            AllowImportRules::Yes,
        )))
    }

    fn add_sheet(&mut self, record: SheetRecord) -> u32 {
        let handle = if let Some(handle) = self.free_sheets.pop() {
            self.sheets[handle as usize - 1] = Some(record);
            handle
        } else {
            self.sheets.push(Some(record));
            u32::try_from(self.sheets.len()).expect("fewer than 2^32 stylesheets")
        };
        self.sheets_version = self.sheets_version.wrapping_add(1);
        handle
    }

    pub(crate) fn sheet(&self, handle: u32) -> Option<&SheetRecord> {
        handle
            .checked_sub(1)
            .and_then(|index| self.sheets.get(index as usize))
            .and_then(Option::as_ref)
    }

    fn owners(&self, root: NodeId) -> Vec<(NodeId, String, Option<String>)> {
        self.descendants(root)
            .filter_map(|node| {
                let element = self.element(node)?;
                let media = element
                    .attribute(&ns!(), &local_name!("media"))
                    .map(str::to_owned);
                if element.name.local == local_name!("style")
                    && (element.name.ns == ns!(html) || element.name.ns == ns!(svg))
                {
                    let kind = element.attribute(&ns!(), &local_name!("type"));
                    if kind.is_some_and(|kind| {
                        !kind.is_empty() && !kind.eq_ignore_ascii_case("text/css")
                    }) {
                        return None;
                    }
                    let source = self
                        .children(node)
                        .filter(|&child| self.node_type(child) == NodeType::Text)
                        .map(|child| self.data(child))
                        .collect();
                    return Some((node, source, media));
                }
                if element.name.ns == ns!(html) && element.name.local == local_name!("link") {
                    return self
                        .link_sources
                        .get(&node)
                        .map(|source| (node, source.clone(), media));
                }
                None
            })
            .collect()
    }

    fn sheet_list_key(&self) -> [u32; 4] {
        [
            self.store.header_value(Header::TreeVersion),
            self.store.header_value(Header::AttributeVersion),
            self.store.data_version,
            self.sheets_version,
        ]
    }

    pub(crate) fn collect_sheets(&mut self, root: NodeId) -> Vec<u32> {
        if let Some((key, handles)) = self.sheet_lists.get(&root)
            && *key == self.sheet_list_key()
        {
            return handles.clone();
        }
        let handles = self.gather_sheets(root);
        self.sheet_lists
            .insert(root, (self.sheet_list_key(), handles.clone()));
        handles
    }

    fn gather_sheets(&mut self, root: NodeId) -> Vec<u32> {
        let document = self.owner_document(root);
        let owners = self.owners(root);
        let mut handles = Vec::with_capacity(owners.len());
        for (owner, source, media) in &owners {
            let current = self.owner_sheets.get(owner).copied();
            let reusable = current.filter(|&handle| {
                self.sheet(handle)
                    .is_some_and(|record| record.source == *source && record.document == document)
            });
            let handle = if let Some(handle) = reusable {
                handle
            } else {
                if let Some(old) = current {
                    self.detach_sheet(old);
                }
                let sheet = self.parse_sheet(document, source, media.as_deref());
                let handle = self.add_sheet(SheetRecord {
                    document,
                    owner: Some(*owner),
                    source: source.clone(),
                    sheet,
                });
                self.owner_sheets.insert(*owner, handle);
                handle
            };
            handles.push(handle);
        }
        let stale: Vec<NodeId> = self
            .owner_sheets
            .iter()
            .filter(|&(owner, &handle)| {
                self.sheet(handle)
                    .is_some_and(|record| record.document == document)
                    && !owners.iter().any(|(node, ..)| node == owner)
                    && (self.root(*owner) == root
                        || (root == document && !self.is_connected(*owner)))
            })
            .map(|(&owner, _)| owner)
            .collect();
        for owner in stale {
            if let Some(handle) = self.owner_sheets.remove(&owner) {
                self.detach_sheet(handle);
            }
        }
        if let Some(adopted) = self.adopted_sheets.get(&root) {
            handles.extend(
                adopted
                    .iter()
                    .copied()
                    .filter(|&handle| self.sheet(handle).is_some()),
            );
        }
        handles
    }

    fn detach_sheet(&mut self, handle: u32) {
        if let Some(record) = self.sheets[handle as usize - 1].as_mut() {
            record.owner = None;
        }
        self.sheets_version = self.sheets_version.wrapping_add(1);
    }

    pub(crate) fn release_sheets(&mut self, documents: &[NodeId]) {
        for (index, slot) in self.sheets.iter_mut().enumerate() {
            if slot
                .as_ref()
                .is_some_and(|record| documents.contains(&record.document))
            {
                *slot = None;
                self.free_sheets
                    .push(u32::try_from(index + 1).expect("fewer than 2^32 stylesheets"));
            }
        }
        self.owner_sheets
            .retain(|_, handle| self.sheets[*handle as usize - 1].is_some());
        for document in documents {
            self.adopted_sheets.remove(document);
        }
    }

    pub fn set_link_source(&mut self, element: NodeId, source: Option<String>) {
        match source {
            Some(source) => self.link_sources.insert(element, source),
            None => self.link_sources.remove(&element),
        };
        self.sheets_version = self.sheets_version.wrapping_add(1);
    }

    pub fn sheet_for_owner(&mut self, element: NodeId) -> u32 {
        if !self.is_connected(element) {
            return 0;
        }
        let document = self.owner_document(element);
        self.collect_sheets(document);
        self.owner_sheets.get(&element).copied().unwrap_or(0)
    }

    pub fn document_sheets(&mut self, document: NodeId) -> Vec<u32> {
        self.collect_sheets(document)
            .into_iter()
            .filter(|&handle| {
                self.sheet(handle)
                    .is_some_and(|record| record.owner.is_some())
            })
            .collect()
    }

    pub fn create_sheet(&mut self, document: NodeId, media: Option<&str>) -> u32 {
        let sheet = self.parse_sheet(document, "", media);
        self.add_sheet(SheetRecord {
            document,
            owner: None,
            source: String::new(),
            sheet,
        })
    }

    pub fn replace_sheet(&mut self, handle: u32, source: &str) -> bool {
        let Some(record) = self.sheet(handle) else {
            return false;
        };
        let replacement = self.parse_sheet(record.document, source, None);
        let target = record.sheet.clone();
        let lock = self.store.style_lock.clone();
        let contents = replacement.0.contents.read_with(&lock.read()).clone();
        *target.0.contents.write_with(&mut lock.write()) = contents;
        self.sheets_version = self.sheets_version.wrapping_add(1);
        true
    }

    pub fn set_adopted_sheets(&mut self, document: NodeId, handles: Vec<u32>) {
        self.adopted_sheets.insert(document, handles);
        self.sheets_version = self.sheets_version.wrapping_add(1);
    }

    pub fn sheet_owner(&self, handle: u32) -> Option<NodeId> {
        self.sheet(handle).and_then(|record| record.owner)
    }

    pub fn set_sheet_disabled(&mut self, handle: u32, disabled: bool) {
        if let Some(record) = self.sheet(handle)
            && record.sheet.0.set_disabled(disabled)
        {
            self.sheets_version = self.sheets_version.wrapping_add(1);
        }
    }

    pub fn sheet_disabled(&self, handle: u32) -> bool {
        self.sheet(handle)
            .is_some_and(|record| record.sheet.0.disabled())
    }

    pub fn sheet_media(&self, handle: u32) -> String {
        let Some(record) = self.sheet(handle) else {
            return String::new();
        };
        let guard = self.store.style_lock.read();
        record.sheet.0.media.read_with(&guard).to_css_string()
    }

    fn rule_list(&self, handle: u32, parent: usize) -> Option<Arc<Locked<CssRules>>> {
        let record = self.sheet(handle)?;
        let guard = self.store.style_lock.read();
        let root = record.sheet.0.contents.read_with(&guard).rules.clone();
        if parent == 0 {
            return Some(root);
        }
        let rule = find_rule(&root, &guard, parent)?;
        child_rules(&rule, &guard)
    }

    fn rule(&self, handle: u32, key: usize) -> Option<CssRule> {
        let record = self.sheet(handle)?;
        let guard = self.store.style_lock.read();
        let root = record.sheet.0.contents.read_with(&guard).rules.clone();
        find_rule(&root, &guard, key)
    }

    pub fn sheet_rules(&self, handle: u32, parent: usize) -> Vec<(usize, u32)> {
        let Some(rules) = self.rule_list(handle, parent) else {
            return Vec::new();
        };
        let guard = self.store.style_lock.read();
        rules
            .read_with(&guard)
            .0
            .iter()
            .map(|rule| (rule_key(rule), rule.rule_type() as u32))
            .collect()
    }

    pub fn rule_text(&self, handle: u32, key: usize) -> String {
        let Some(rule) = self.rule(handle, key) else {
            return String::new();
        };
        let guard = self.store.style_lock.read();
        rule.to_css_string(&guard)
    }

    pub fn insert_rule(
        &mut self,
        handle: u32,
        parent: usize,
        text: &str,
        index: usize,
    ) -> Result<usize, DomError> {
        let rules = self.rule_list(handle, parent).ok_or(DomError::IndexSize)?;
        let record = self.sheet(handle).ok_or(DomError::InvalidState)?;
        let lock = self.store.style_lock.clone();
        let parsed = {
            let guard = lock.read();
            let contents = record.sheet.0.contents.read_with(&guard).clone();
            let containing = if parent == 0 {
                CssRuleTypes::default()
            } else {
                self.rule(handle, parent)
                    .map_or_else(CssRuleTypes::default, |rule| {
                        CssRuleTypes::from(rule.rule_type())
                    })
            };
            rules
                .read_with(&guard)
                .parse_rule_for_insert(
                    &lock,
                    text,
                    &contents,
                    index,
                    containing,
                    None,
                    None,
                    AllowImportRules::Yes,
                )
                .map_err(|error| mutate_error(&error))?
        };
        let key = rule_key(&parsed);
        let mut guard = lock.write();
        rules.write_with(&mut guard).0.insert(index, parsed);
        self.sheets_version = self.sheets_version.wrapping_add(1);
        Ok(key)
    }

    pub fn delete_rule(
        &mut self,
        handle: u32,
        parent: usize,
        index: usize,
    ) -> Result<(), DomError> {
        let rules = self.rule_list(handle, parent).ok_or(DomError::IndexSize)?;
        let lock = self.store.style_lock.clone();
        let mut guard = lock.write();
        rules
            .write_with(&mut guard)
            .remove_rule(index)
            .map_err(|error| mutate_error(&error))?;
        self.sheets_version = self.sheets_version.wrapping_add(1);
        Ok(())
    }

    pub fn rule_selector(&self, handle: u32, key: usize) -> String {
        let Some(CssRule::Style(rule)) = self.rule(handle, key) else {
            return String::new();
        };
        let guard = self.store.style_lock.read();
        rule.read_with(&guard).selectors.to_css_string()
    }

    pub fn set_rule_selector(&mut self, handle: u32, key: usize, text: &str) -> bool {
        let Some(CssRule::Style(rule)) = self.rule(handle, key) else {
            return false;
        };
        let Ok(selectors) = SelectorParser::parse_author_origin_no_namespace(text, &URL_DATA)
        else {
            return false;
        };
        let lock = self.store.style_lock.clone();
        let mut guard = lock.write();
        rule.write_with(&mut guard).selectors = selectors;
        self.sheets_version = self.sheets_version.wrapping_add(1);
        true
    }

    pub fn rule_declarations(&self, handle: u32, key: usize) -> Option<String> {
        let guard = self.store.style_lock.read();
        let block = match self.rule(handle, key)? {
            CssRule::Style(rule) => rule.read_with(&guard).block.clone(),
            CssRule::NestedDeclarations(rule) => rule.read_with(&guard).block.clone(),
            CssRule::Page(rule) => rule.read_with(&guard).block.clone(),
            _ => return None,
        };
        let mut text = String::new();
        block
            .read_with(&guard)
            .to_css(&mut text)
            .expect("writing to a String does not fail");
        Some(text)
    }

    pub fn set_rule_declarations(&mut self, handle: u32, key: usize, css: &str) -> bool {
        let Some(record) = self.sheet(handle) else {
            return false;
        };
        let mode = self.document(record.document).quirks_mode;
        let lock = self.store.style_lock.clone();
        let block = {
            let guard = lock.read();
            match self.rule(handle, key) {
                Some(CssRule::Style(rule)) => rule.read_with(&guard).block.clone(),
                Some(CssRule::NestedDeclarations(rule)) => rule.read_with(&guard).block.clone(),
                Some(CssRule::Page(rule)) => rule.read_with(&guard).block.clone(),
                _ => return false,
            }
        };
        let parsed = parse_style_attribute(css, &URL_DATA, None, quirks(mode), CssRuleType::Style);
        let mut guard = lock.write();
        *block.write_with(&mut guard) = parsed;
        self.sheets_version = self.sheets_version.wrapping_add(1);
        true
    }

    pub fn rule_condition(&self, handle: u32, key: usize) -> String {
        let Some(rule) = self.rule(handle, key) else {
            return String::new();
        };
        let guard = self.store.style_lock.read();
        match rule {
            CssRule::Media(rule) => rule.media_queries.read_with(&guard).to_css_string(),
            CssRule::Supports(rule) => rule.condition.to_css_string(),
            CssRule::Container(rule) => rule.conditions.to_css_string(),
            _ => String::new(),
        }
    }
}
