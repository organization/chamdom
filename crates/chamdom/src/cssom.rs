use std::borrow::Cow;
use std::hash::{Hash, Hasher};
use std::mem;

use cssparser::Parser;
use html5ever::{QualName, local_name, ns};
use selectors::matching::QuirksMode;
use style::custom_properties::AttrTaint;
use style::parser::ParserContext;
use style::properties::declaration_block::SourcePropertyDeclarationUpdate;
use style::properties::{
    AliasId, AllShorthand, Importance, LonghandId, NonCustomPropertyId, PropertyDeclaration,
    PropertyDeclarationBlock, PropertyId, ShorthandId, SourcePropertyDeclaration,
    parse_one_declaration_into, parse_style_attribute, property_counts,
};
use style::servo_arc::Arc;
use style::stylesheets::supports_rule::parse_condition_or_declaration;
use style::stylesheets::{CssRuleType, CssRuleTypes, Origin, UrlExtraData};
use style_traits::ParsingMode;

use crate::element::{AttrValue, Attribute};
use crate::select::URL_DATA;
use crate::tree::{NodeId, QuirksMode as DocumentQuirksMode, Tree};

fn parse(css: &str, quirks: QuirksMode, url_data: &UrlExtraData) -> PropertyDeclarationBlock {
    crate::styling::enable_preferences();
    parse_style_attribute(css, url_data, None, quirks, CssRuleType::Style)
}

fn serialize(block: &PropertyDeclarationBlock) -> String {
    let mut text = String::new();
    block
        .to_css(&mut text)
        .expect("writing to a String does not fail");
    text
}

fn property(name: &str) -> Option<PropertyId> {
    PropertyId::parse_enabled_for_all_content(name).ok()
}

pub(crate) fn block_names(block: &PropertyDeclarationBlock) -> Vec<String> {
    block
        .declarations()
        .iter()
        .map(|declaration| declaration.id().name().into_owned())
        .collect()
}

pub(crate) fn block_value(block: &PropertyDeclarationBlock, name: &str) -> String {
    let Some(id) = property(name) else {
        return String::new();
    };
    let mut value = String::new();
    block
        .property_value_to_css(&id, &mut value)
        .expect("writing to a String does not fail");
    value
}

pub(crate) fn block_important(block: &PropertyDeclarationBlock, name: &str) -> bool {
    property(name).is_some_and(|id| block.property_priority(&id).important())
}

pub(crate) fn push_hint(
    block: &mut PropertyDeclarationBlock,
    name: &str,
    value: &str,
    unitless: bool,
) {
    let Some(id) = property(name) else {
        return;
    };
    let mut declarations = SourcePropertyDeclaration::default();
    let mode = if unitless {
        ParsingMode::ALLOW_UNITLESS_LENGTH
    } else {
        ParsingMode::DEFAULT
    };
    if parse_one_declaration_into(
        &mut declarations,
        id,
        value,
        Origin::Author,
        &URL_DATA,
        None,
        mode,
        QuirksMode::NoQuirks,
        CssRuleType::Style,
    )
    .is_ok()
    {
        block.extend(declarations.drain(), Importance::Normal);
    }
}

fn prepare_declaration(
    name: &str,
    value: &str,
    important: bool,
    quirks: QuirksMode,
    rule_type: CssRuleType,
    url_data: &UrlExtraData,
) -> Option<(SourcePropertyDeclaration, Importance)> {
    let id = property(name)?;
    if !id
        .non_custom_id()
        .map_or(rule_type != CssRuleType::PositionTry, |id| {
            id.allowed_in_rule(CssRuleTypes::from(rule_type))
        })
    {
        return None;
    }
    let mut declarations = SourcePropertyDeclaration::default();
    parse_one_declaration_into(
        &mut declarations,
        id,
        value,
        Origin::Author,
        url_data,
        None,
        ParsingMode::DEFAULT,
        quirks,
        rule_type,
    )
    .ok()?;
    let importance = if important {
        Importance::Important
    } else {
        Importance::Normal
    };
    Some((declarations, importance))
}

const INLINE_DECL_CACHE_SLOTS: usize = 128;

#[derive(Clone)]
pub(crate) struct CachedDeclaration {
    name: String,
    value: String,
    quirks: QuirksMode,
    declarations: Vec<PropertyDeclaration>,
}

fn cache_slot(name: &str, value: &str, quirks: QuirksMode) -> usize {
    let mut hasher = std::collections::hash_map::DefaultHasher::new();
    name.hash(&mut hasher);
    value.hash(&mut hasher);
    u8::from(matches!(quirks, QuirksMode::Quirks)).hash(&mut hasher);
    u8::from(matches!(quirks, QuirksMode::LimitedQuirks)).hash(&mut hasher);
    usize::try_from(hasher.finish()).unwrap_or(0) & (INLINE_DECL_CACHE_SLOTS - 1)
}

pub(crate) fn declaration_set(
    mut block: PropertyDeclarationBlock,
    name: &str,
    value: &str,
    important: bool,
    quirks: QuirksMode,
    rule_type: CssRuleType,
    url_data: &UrlExtraData,
) -> Option<PropertyDeclarationBlock> {
    let (mut declarations, importance) =
        prepare_declaration(name, value, important, quirks, rule_type, url_data)?;
    let mut updates = SourcePropertyDeclarationUpdate::default();
    if !block.prepare_for_update(&declarations, importance, &mut updates) {
        return None;
    }
    block.update(declarations.drain(), importance, &mut updates);
    Some(block)
}

fn declaration_remove(
    mut block: PropertyDeclarationBlock,
    name: &str,
) -> Option<(PropertyDeclarationBlock, String)> {
    let id = property(name)?;
    let first = block.first_declaration_to_remove(&id)?;
    let mut removed = String::new();
    block
        .property_value_to_css(&id, &mut removed)
        .expect("writing to a String does not fail");
    block.remove_property(&id, first);
    Some((block, removed))
}

pub fn css_supports(text: &str) -> bool {
    supports_condition(text) || supports_condition(&format!("({text})"))
}

fn supports_condition(text: &str) -> bool {
    crate::styling::enable_preferences();
    let mut parser = Parser::new(text);
    let mut context = ParserContext::new(
        Origin::Author,
        &URL_DATA,
        Some(CssRuleType::Style),
        ParsingMode::DEFAULT,
        QuirksMode::NoQuirks,
        Cow::default(),
        None,
        None,
        AttrTaint::default(),
    );
    parser
        .parse_entirely(parse_condition_or_declaration)
        .is_ok_and(|condition| condition.eval(&mut context))
}

pub fn css_supports_declaration(name: &str, value: &str) -> bool {
    crate::styling::enable_preferences();
    declaration_set(
        PropertyDeclarationBlock::new(),
        name,
        value,
        false,
        QuirksMode::NoQuirks,
        CssRuleType::Style,
        &URL_DATA,
    )
    .is_some()
}

impl Tree {
    fn quirks_for(&self, context: NodeId) -> QuirksMode {
        match self.document(self.owner_document(context)).quirks_mode {
            DocumentQuirksMode::NoQuirks => QuirksMode::NoQuirks,
            DocumentQuirksMode::LimitedQuirks => QuirksMode::LimitedQuirks,
            DocumentQuirksMode::Quirks => QuirksMode::Quirks,
        }
    }

    fn parse_style(&self, context: NodeId, css: &str) -> PropertyDeclarationBlock {
        parse(
            css,
            self.quirks_for(context),
            &self.document_base(self.owner_document(context)),
        )
    }

    pub fn style_text(&mut self, context: NodeId, inline: Option<NodeId>, css: &str) -> String {
        if inline.is_none() {
            return self.read_style(context, css, serialize);
        }
        let block = self.parse_style(context, css);
        self.keep_inline_style(inline, block)
    }

    fn read_style<R>(
        &self,
        element: NodeId,
        css: &str,
        read: impl FnOnce(&PropertyDeclarationBlock) -> R,
    ) -> R {
        match self
            .element(element)
            .and_then(|record| record.inline_style.as_ref())
        {
            Some((source, block)) if source == css => {
                read(block.read_with(&self.store.style_lock.read()))
            }
            _ => read(&self.parse_style(element, css)),
        }
    }

    fn style_block(
        &self,
        context: NodeId,
        inline: Option<NodeId>,
        css: &str,
    ) -> PropertyDeclarationBlock {
        match inline {
            Some(element) if element == context => self.read_style(element, css, Clone::clone),
            _ => self.parse_style(context, css),
        }
    }

    fn keep_inline_style(
        &mut self,
        inline: Option<NodeId>,
        block: PropertyDeclarationBlock,
    ) -> String {
        let text = serialize(&block);
        if let Some(element) = inline.filter(|&element| self.element(element).is_some()) {
            let block = Arc::new(self.store.style_lock.wrap(block));
            self.store.element_mut(element).inline_style = Some((text.clone(), block));
        }
        text
    }

    pub fn style_names(&self, context: NodeId, css: &str) -> Vec<String> {
        self.read_style(context, css, block_names)
    }

    pub fn style_value(&self, context: NodeId, css: &str, name: &str) -> String {
        self.read_style(context, css, |block| block_value(block, name))
    }

    pub fn style_important(&self, context: NodeId, css: &str, name: &str) -> bool {
        self.read_style(context, css, |block| block_important(block, name))
    }

    pub fn style_set(
        &mut self,
        context: NodeId,
        inline: Option<NodeId>,
        css: &str,
        name: &str,
        value: &str,
        important: bool,
    ) -> Option<String> {
        let block = self.style_block(context, inline, css);
        let block = declaration_set(
            block,
            name,
            value,
            important,
            self.quirks_for(context),
            CssRuleType::Style,
            &self.document_base(self.owner_document(context)),
        )?;
        Some(self.keep_inline_style(inline, block))
    }

    pub fn set_inline_style(
        &mut self,
        element: NodeId,
        name: &str,
        value: &str,
        important: bool,
    ) -> Option<String> {
        let quirks = self.quirks_for(element);
        let document = self.owner_document(element);
        let importance = if important {
            Importance::Important
        } else {
            Importance::Normal
        };
        let mut declarations = None;
        let cacheable = !value.as_bytes().contains(&b'(');
        let slot = if cacheable {
            let slot = cache_slot(name, value, quirks);
            if let Some(Some(entry)) = self.inline_decl_cache.get(slot)
                && entry.quirks == quirks
                && entry.name == name
                && entry.value == value
            {
                let mut decls = SourcePropertyDeclaration::default();
                for decl in &entry.declarations {
                    decls.declarations.push(decl.clone());
                }
                declarations = Some(decls);
            }
            Some(slot)
        } else {
            None
        };
        let mut url_data: Option<UrlExtraData> = None;
        let mut declarations = if let Some(decls) = declarations {
            decls
        } else {
            let base = url_data.get_or_insert_with(|| self.document_base(document));
            let (decls, _) =
                prepare_declaration(name, value, important, quirks, CssRuleType::Style, base)?;
            if let Some(slot) = slot
                && matches!(decls.all_shorthand, AllShorthand::NotSet)
            {
                if self.inline_decl_cache.is_empty() {
                    self.inline_decl_cache.resize(INLINE_DECL_CACHE_SLOTS, None);
                }
                self.inline_decl_cache[slot] = Some(CachedDeclaration {
                    name: name.to_owned(),
                    value: value.to_owned(),
                    quirks,
                    declarations: decls.declarations.to_vec(),
                });
            }
            decls
        };
        let css = self.get_attribute_ns(element, None, "style").unwrap_or("");
        let mut updates = SourcePropertyDeclarationUpdate::default();
        let cached = self
            .element(element)
            .and_then(|record| record.inline_style.as_ref())
            .filter(|(source, _)| source == css)
            .map(|(_, block)| block.clone());
        let mut block = if let Some(existing) = cached {
            let lock = self.store.style_lock.read();
            let guard = existing.read_with(&lock);
            if !guard.prepare_for_update(&declarations, importance, &mut updates) {
                return None;
            }
            guard.clone()
        } else if css.is_empty() {
            let parsed = PropertyDeclarationBlock::new();
            if !parsed.prepare_for_update(&declarations, importance, &mut updates) {
                return None;
            }
            parsed
        } else {
            let base = url_data.get_or_insert_with(|| self.document_base(document));
            let parsed = parse(css, quirks, base);
            if !parsed.prepare_for_update(&declarations, importance, &mut updates) {
                return None;
            }
            parsed
        };
        block.update(declarations.drain(), importance, &mut updates);
        let text = serialize(&block);
        let style_ns = ns!();
        let style_local = local_name!("style");
        let tracked = self.will_change_attribute(element, &style_ns, &style_local);
        if self.element(element).is_some() {
            let wrapped = Arc::new(self.store.style_lock.wrap(block));
            let record = self.store.element_mut(element);
            match record.attributes.iter_mut().find(|attribute| {
                attribute.name.ns == style_ns && attribute.name.local == style_local
            }) {
                Some(attribute) => attribute.value.set(&text),
                None => record.attributes.push(Attribute {
                    name: QualName::new(None, style_ns.clone(), style_local.clone()),
                    value: AttrValue::from(text.as_str()),
                }),
            }
            record.inline_style = Some((text.clone(), wrapped));
            self.store
                .attribute_changed_for(element, &style_ns, &style_local);
            self.style_changed(tracked);
        }
        Some(text)
    }

    pub fn style_remove(
        &mut self,
        context: NodeId,
        inline: Option<NodeId>,
        css: &str,
        name: &str,
    ) -> Option<(String, String)> {
        let (block, removed) = declaration_remove(self.style_block(context, inline, css), name)?;
        Some((self.keep_inline_style(inline, block), removed))
    }
}

pub fn css_property_names() -> Vec<&'static str> {
    crate::styling::enable_preferences();
    let longhands = (0..property_counts::LONGHANDS).map(|index| {
        let index = u16::try_from(index).expect("property counts fit in u16");
        // SAFETY: LonghandId is a fieldless #[repr(u16)] enum whose variants are numbered
        // consecutively from 0 to property_counts::LONGHANDS - 1.
        NonCustomPropertyId::from(unsafe { mem::transmute::<u16, LonghandId>(index) })
    });
    let shorthands = (0..property_counts::SHORTHANDS).map(|index| {
        let index = u16::try_from(index).expect("property counts fit in u16");
        // SAFETY: ShorthandId is a fieldless #[repr(u16)] enum whose variants are numbered
        // consecutively from 0 to property_counts::SHORTHANDS - 1.
        NonCustomPropertyId::from(unsafe { mem::transmute::<u16, ShorthandId>(index) })
    });
    let aliases = (0..property_counts::ALIASES).map(|index| {
        let index = u16::try_from(index).expect("property counts fit in u16");
        // SAFETY: AliasId is a fieldless #[repr(u16)] enum whose variants are numbered
        // consecutively from 0 to property_counts::ALIASES - 1.
        NonCustomPropertyId::from(unsafe { mem::transmute::<u16, AliasId>(index) })
    });
    longhands
        .chain(shorthands)
        .chain(aliases)
        .filter(|id| id.allowed_in_rule(CssRuleType::Style.into()))
        .map(NonCustomPropertyId::name)
        .filter(|name| PropertyId::parse_enabled_for_all_content(name).is_ok())
        .collect()
}
