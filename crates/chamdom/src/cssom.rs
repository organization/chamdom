use std::borrow::Cow;

use cssparser::Parser;
use selectors::matching::QuirksMode;
use style::custom_properties::AttrTaint;
use style::parser::ParserContext;
use style::properties::{
    Importance, PropertyDeclarationBlock, PropertyId, SourcePropertyDeclaration,
    parse_one_declaration_into, parse_style_attribute,
};
use style::stylesheets::supports_rule::parse_condition_or_declaration;
use style::stylesheets::{CssRuleType, Origin};
use style_traits::ParsingMode;

use crate::select::URL_DATA;
use crate::tree::{NodeId, QuirksMode as DocumentQuirksMode, Tree};

fn parse(css: &str, quirks: QuirksMode) -> PropertyDeclarationBlock {
    crate::styling::enable_preferences();
    parse_style_attribute(css, &URL_DATA, None, quirks, CssRuleType::Style)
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

fn declaration_text(css: &str, quirks: QuirksMode) -> String {
    serialize(&parse(css, quirks))
}

fn declaration_names(css: &str, quirks: QuirksMode) -> Vec<String> {
    parse(css, quirks)
        .declarations()
        .iter()
        .map(|declaration| declaration.id().name().into_owned())
        .collect()
}

fn declaration_value(css: &str, name: &str, quirks: QuirksMode) -> String {
    let Some(id) = property(name) else {
        return String::new();
    };
    let mut value = String::new();
    parse(css, quirks)
        .property_value_to_css(&id, &mut value)
        .expect("writing to a String does not fail");
    value
}

fn declaration_important(css: &str, name: &str, quirks: QuirksMode) -> bool {
    property(name).is_some_and(|id| parse(css, quirks).property_priority(&id).important())
}

fn declaration_set(
    css: &str,
    name: &str,
    value: &str,
    important: bool,
    quirks: QuirksMode,
) -> Option<String> {
    let id = property(name)?;
    let mut declarations = SourcePropertyDeclaration::default();
    parse_one_declaration_into(
        &mut declarations,
        id,
        value,
        Origin::Author,
        &URL_DATA,
        None,
        ParsingMode::DEFAULT,
        quirks,
        CssRuleType::Style,
    )
    .ok()?;
    let mut block = parse(css, quirks);
    let importance = if important {
        Importance::Important
    } else {
        Importance::Normal
    };
    block.extend(declarations.drain(), importance);
    Some(serialize(&block))
}

fn declaration_remove(css: &str, name: &str, quirks: QuirksMode) -> Option<(String, String)> {
    let id = property(name)?;
    let mut block = parse(css, quirks);
    let first = block.first_declaration_to_remove(&id)?;
    let mut removed = String::new();
    block
        .property_value_to_css(&id, &mut removed)
        .expect("writing to a String does not fail");
    block.remove_property(&id, first);
    Some((serialize(&block), removed))
}

pub fn css_supports(text: &str) -> bool {
    supports_condition(text) || supports_condition(&format!("({text})"))
}

fn supports_condition(text: &str) -> bool {
    crate::styling::enable_preferences();
    let mut parser = Parser::new(text);
    let context = ParserContext::new(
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
        .is_ok_and(|condition| condition.eval(&context))
}

pub fn css_supports_declaration(name: &str, value: &str) -> bool {
    crate::styling::enable_preferences();
    declaration_set("", name, value, false, QuirksMode::NoQuirks).is_some()
}

impl Tree {
    fn quirks_for(&self, context: NodeId) -> QuirksMode {
        match self.document(self.owner_document(context)).quirks_mode {
            DocumentQuirksMode::NoQuirks => QuirksMode::NoQuirks,
            DocumentQuirksMode::LimitedQuirks => QuirksMode::LimitedQuirks,
            DocumentQuirksMode::Quirks => QuirksMode::Quirks,
        }
    }

    pub fn style_text(&self, context: NodeId, css: &str) -> String {
        declaration_text(css, self.quirks_for(context))
    }

    pub fn style_names(&self, context: NodeId, css: &str) -> Vec<String> {
        declaration_names(css, self.quirks_for(context))
    }

    pub fn style_value(&self, context: NodeId, css: &str, name: &str) -> String {
        declaration_value(css, name, self.quirks_for(context))
    }

    pub fn style_important(&self, context: NodeId, css: &str, name: &str) -> bool {
        declaration_important(css, name, self.quirks_for(context))
    }

    pub fn style_set(
        &self,
        context: NodeId,
        css: &str,
        name: &str,
        value: &str,
        important: bool,
    ) -> Option<String> {
        declaration_set(css, name, value, important, self.quirks_for(context))
    }

    pub fn style_remove(&self, context: NodeId, css: &str, name: &str) -> Option<(String, String)> {
        declaration_remove(css, name, self.quirks_for(context))
    }
}
