use std::sync::atomic::Ordering::Relaxed;

use selectors::SelectorList;
use selectors::parser::{Combinator, Component, ParseRelative};
use style::Atom;
use style::computed_value_flags::ComputedValueFlags;
use style::context::CascadeInputs;
use style::dom::TNode;
use style::properties::StyleBuilder;
use style::properties::{
    ComputedValues, Importance, LonghandId, PropertyDeclarationBlock, PropertyDeclarationId,
    PropertyId,
};
use style::rule_tree::CascadeLevel;
use style::selector_parser::{PseudoElement, SelectorParser};
use style::servo_arc::Arc;
use style::shared_lock::StylesheetGuards;
use style::stylesheets::{CssRuleType, Namespaces, Origin};
use style::stylist::{RuleInclusion, Stylist};
use style::thread_state::{self, ThreadState};
use style::values::resolved;
use style::values::specified::position::PositionTryFallbacksItem;

use super::cache::ancestors_rendered;
use super::element::NodeRef;
use super::setup::{USER_AGENT, enable_preferences};
use crate::animation::Cx;
use crate::select::{ElementRef, STATE_KNOWN, URL_DATA};
use crate::tree::{NodeId, Tree};

pub fn parse_pseudo(text: &str) -> Option<PseudoElement> {
    if !text.starts_with(':') {
        return None;
    }
    let mut tokens = cssparser::Parser::new(text);
    let mut trailing_space = false;
    while let Ok(token) = tokens.next_including_whitespace() {
        trailing_space = matches!(token, cssparser::Token::WhiteSpace(_));
    }
    if trailing_space {
        return None;
    }
    enable_preferences();
    let namespaces = Namespaces::default();
    let parser = SelectorParser {
        stylesheet_origin: Origin::Author,
        namespaces: &namespaces,
        url_data: &URL_DATA,
        for_supports_rule: false,
    };
    let list = cssparser::Parser::new(text)
        .parse_entirely(|input| SelectorList::parse(&parser, input, ParseRelative::No))
        .ok()?;
    let [selector] = list.slice() else {
        return None;
    };
    let mut pseudo = None;
    for component in selector.iter_raw_match_order() {
        match component {
            Component::PseudoElement(found) if pseudo.is_none() => pseudo = Some(*found),
            Component::Combinator(Combinator::PseudoElement) => {}
            _ => return None,
        }
    }
    pseudo.filter(|pseudo| {
        pseudo.names_one_element() && !matches!(pseudo, PseudoElement::UnknownWebkit(..))
    })
}

pub fn pseudo_element_name(text: &str) -> Option<String> {
    parse_pseudo(text).map(|pseudo| cssparser::ToCss::to_css_string(&pseudo))
}

impl Tree {
    pub fn computed_style(&mut self, element: NodeId) -> Option<Arc<ComputedValues>> {
        let style = self.resolve(element, true)?;
        if style.flags.intersects(
            ComputedValueFlags::SELF_OR_ANCESTOR_HAS_SIZE_CONTAINER_TYPE
                | ComputedValueFlags::SELF_OR_ANCESTOR_HAS_SCROLL_STATE_CONTAINER_TYPE,
        ) && self.settle_containers(self.owner_document(element))
        {
            return self.resolve(element, true);
        }
        Some(style)
    }

    pub fn is_being_rendered(&mut self, element: NodeId) -> bool {
        if !self.is_connected(element) || !self.in_flat_tree(element) {
            return false;
        }
        let mut current = Some(element);
        while let Some(node) = current {
            if if node == element {
                self.computed_style(node)
            } else {
                self.resolve(node, false)
            }
            .is_none_or(|style| style.get_box().display.is_none())
            {
                return false;
            }
            current = self.inheritance_parent(node);
        }
        true
    }

    pub(crate) fn derived_style(
        &self,
        document: NodeId,
        base: &ComputedValues,
        edit: impl FnOnce(&mut StyleBuilder<'_>),
    ) -> Arc<ComputedValues> {
        let device = self.styles[&document].stylist.device();
        let mut builder = StyleBuilder::for_derived_style(device, None, base, None);
        edit(&mut builder);
        builder.build()
    }

    pub(crate) fn scope_root(&self, element: NodeId, scope: CascadeLevel) -> Option<NodeId> {
        let element = ElementRef::new(&self.store, element)?;
        scope
            .get_shadow_root_for_scoped(element)
            .map(|root| root.id)
    }

    pub(crate) fn position_try_styles(
        &self,
        document: NodeId,
        element: NodeId,
        base: &ComputedValues,
    ) -> Vec<(Arc<ComputedValues>, PositionTryFallbacksItem)> {
        let Some(target) = ElementRef::new(&self.store, element) else {
            return Vec::new();
        };
        let style = &self.styles[&document];
        let author = self.store.style_lock.read();
        let ua = USER_AGENT.lock.read();
        let guards = StylesheetGuards {
            author: &author,
            ua_or_user: &ua,
        };
        let fallbacks = &base.get_position().position_try_fallbacks;
        thread_state::enter(ThreadState::LAYOUT);
        let styles = fallbacks
            .value
            .0
            .iter()
            .filter_map(|item| {
                style
                    .stylist
                    .resolve_position_try(base, &guards, fallbacks.scope, target, item)
                    .map(|resolved| (resolved, item.clone()))
            })
            .collect();
        thread_state::exit(ThreadState::LAYOUT);
        styles
    }

    pub(crate) fn anonymous_style(
        &self,
        document: NodeId,
        parent: &ComputedValues,
    ) -> Arc<ComputedValues> {
        let style = &self.styles[&document];
        let author = self.store.style_lock.read();
        let ua = USER_AGENT.lock.read();
        let guards = StylesheetGuards {
            author: &author,
            ua_or_user: &ua,
        };
        style.stylist.style_for_anonymous::<ElementRef<'_>>(
            &guards,
            &PseudoElement::ServoAnonymousBox,
            parent,
        )
    }

    pub fn set_custom_states(&mut self, element: NodeId, states: &[String]) {
        if self.store.element(element).is_some() {
            self.store.element_mut(element).custom_states = states
                .iter()
                .map(|state| Atom::from(state.as_str()))
                .collect();
            self.store.bump_attribute_version(element);
        }
    }

    pub fn set_element_state(&mut self, element: NodeId, state: u64) {
        let state = state | STATE_KNOWN;
        if self
            .store
            .element(element)
            .is_none_or(|record| record.state.load(Relaxed) == state)
        {
            return;
        }
        let tracked = self.will_change_state(element, state);
        if let Some(record) = self.store.element(element) {
            record.state.store(state, Relaxed);
        }
        self.store.bump_attribute_version(element);
        self.style_changed(tracked);
    }

    pub fn computed_pseudo_style(
        &mut self,
        element: NodeId,
        pseudo: &PseudoElement,
    ) -> Option<Arc<ComputedValues>> {
        let primary = self.computed_style(element)?;
        self.pseudo_style(element, *pseudo, &primary)
    }

    fn eager_pseudo_style(
        &self,
        element: NodeId,
        pseudo: PseudoElement,
    ) -> Option<Arc<ComputedValues>> {
        let index = match pseudo {
            PseudoElement::Before => 0,
            PseudoElement::After => 1,
            PseudoElement::FirstLetter => 2,
            PseudoElement::FirstLine => 3,
            _ => return None,
        };
        let style = self.styles.get(&self.owner_document(element))?;
        style.pseudos.get(&element)?[index].clone()
    }

    pub(crate) fn unanimated_pseudo_style(
        &self,
        element: NodeId,
        pseudo: PseudoElement,
        primary: &ComputedValues,
    ) -> Option<Arc<ComputedValues>> {
        let found = self.eager_pseudo_style(element, pseudo);
        let reparent = matches!(
            pseudo,
            PseudoElement::FirstLetter | PseudoElement::FirstLine
        );
        if !reparent && found.is_some() {
            return found;
        }
        let style = self.styles.get(&self.owner_document(element))?;
        let author = self.store.style_lock.read();
        let ua = USER_AGENT.lock.read();
        let guards = StylesheetGuards {
            author: &author,
            ua_or_user: &ua,
        };
        let target = ElementRef::new(&self.store, element)?;
        if reparent {
            let inputs = CascadeInputs::new_from_style(&*found?);
            thread_state::enter(ThreadState::LAYOUT);
            let result = style.stylist.compute_pseudo_element_style_with_inputs(
                inputs,
                &pseudo,
                &guards,
                Some(primary),
                Some(target),
            );
            thread_state::exit(ThreadState::LAYOUT);
            return Some(result);
        }
        let writing_mode = primary.writing_mode;
        let same_pseudo = |candidate: &PseudoElement| match (*candidate, pseudo) {
            (PseudoElement::ScrollButton(rule), PseudoElement::ScrollButton(wanted)) => rule
                .physical_side(writing_mode)
                .is_none_or(|side| Some(side) == wanted.physical_side(writing_mode)),
            _ => *candidate == pseudo,
        };
        thread_state::enter(ThreadState::LAYOUT);
        let result = style.stylist.lazily_compute_pseudo_element_style(
            &guards,
            target,
            &pseudo,
            RuleInclusion::All,
            primary,
            false,
            Some(&same_pseudo),
        );
        thread_state::exit(ThreadState::LAYOUT);
        result
    }

    pub(crate) fn pseudo_style(
        &mut self,
        element: NodeId,
        pseudo: PseudoElement,
        primary: &Arc<ComputedValues>,
    ) -> Option<Arc<ComputedValues>> {
        if let Some(found) = self.eager_pseudo_style(element, pseudo) {
            return Some(found);
        }
        let computed = self.unanimated_pseudo_style(element, pseudo, primary)?;
        let document = self.owner_document(element);
        let style = self.styles.get(&document)?;
        let author = self.store.style_lock.read();
        let ua = USER_AGENT.lock.read();
        let guards = StylesheetGuards {
            author: &author,
            ua_or_user: &ua,
        };
        let target = ElementRef::new(&self.store, element)?;
        let cx = Cx {
            stylist: &style.stylist,
            guards: &guards,
            lock: &self.store.style_lock,
            document,
        };
        let rendered =
            !primary.get_box().display.is_none() && ancestors_rendered(&style.cache, target);
        thread_state::enter(ThreadState::LAYOUT);
        let result = self.animations.process(
            &cx,
            target,
            Some(pseudo),
            computed,
            Some(primary),
            Some(primary),
            rendered,
        );
        thread_state::exit(ThreadState::LAYOUT);
        Some(result)
    }

    pub fn match_container(&mut self, element: NodeId, query: &str) -> bool {
        if !self.is_connected(element) {
            return false;
        }
        let document = self.owner_document(element);
        let quirks = self.document(document).quirks_mode;
        let Some(conditions) = crate::sheets::parse_container_query(query, quirks) else {
            return false;
        };
        if self.computed_style(element).is_none() {
            return false;
        }
        let (Some(style), Some(target)) = (
            self.styles.get(&document),
            ElementRef::new(&self.store, element),
        ) else {
            return false;
        };
        thread_state::enter(ThreadState::LAYOUT);
        let matches = conditions.iter().any(|condition| {
            condition
                .matches(
                    &style.stylist,
                    target,
                    None,
                    &mut ComputedValueFlags::empty(),
                )
                .to_bool(false)
        });
        thread_state::exit(ThreadState::LAYOUT);
        matches
    }

    fn style_of(&mut self, element: NodeId, pseudo: Option<&str>) -> Option<Arc<ComputedValues>> {
        match pseudo {
            None => self.computed_style(element),
            Some(name) => self.computed_pseudo_style(element, &parse_pseudo(name)?),
        }
    }

    pub fn physical_property(
        &mut self,
        element: NodeId,
        property: &str,
        pseudo: Option<&str>,
    ) -> Option<&'static str> {
        let style = self.style_of(element, pseudo)?;
        let longhand = PropertyId::parse_enabled_for_all_content(property)
            .ok()?
            .longhand_id()?;
        Some(longhand.to_physical(style.writing_mode).name())
    }

    pub fn computed_custom_property_names(
        &mut self,
        element: NodeId,
        pseudo: Option<&str>,
    ) -> Vec<String> {
        let Some(style) = self.style_of(element, pseudo) else {
            return Vec::new();
        };
        let properties = style.custom_properties();
        (0..)
            .map_while(|index| properties.property_at(index))
            .filter(|(_, value)| value.is_some())
            .map(|(name, _)| format!("--{name}"))
            .collect()
    }

    pub fn computed_value(
        &mut self,
        element: NodeId,
        property: &str,
        pseudo: Option<&str>,
    ) -> Option<String> {
        let style = self.style_of(element, pseudo)?;
        let style = self
            .anchored_style(element, pseudo, &style)
            .unwrap_or(style);
        let id = match PropertyId::parse_enabled_for_all_content(property).ok()? {
            PropertyId::NonCustom(property) => PropertyId::NonCustom(property.unaliased()),
            custom @ PropertyId::Custom(_) => custom,
        };
        if id
            .non_custom_id()
            .is_some_and(|id| !id.allowed_in_rule(CssRuleType::Style.into()))
        {
            return Some(String::new());
        }
        match &id {
            PropertyId::NonCustom(property) => {
                let longhands: Vec<LonghandId> =
                    match property.as_longhand() {
                        Some(LonghandId::Size) => vec![LonghandId::Width, LonghandId::Height],
                        Some(longhand) => {
                            return Some(style.computed_value_to_string(
                                PropertyDeclarationId::Longhand(longhand),
                            ));
                        }
                        None => property.as_shorthand()?.longhands().collect(),
                    };
                let mut context = resolved::Context {
                    style: &style,
                    for_property: id.clone(),
                    current_longhand: None,
                };
                let mut block = PropertyDeclarationBlock::new();
                for longhand in longhands {
                    block.push(
                        style.computed_or_resolved_declaration(longhand, Some(&mut context)),
                        Importance::Normal,
                    );
                }
                let mut value = String::new();
                block
                    .property_value_to_css(&id, &mut value)
                    .expect("writing to a String does not fail");
                Some(value)
            }
            PropertyId::Custom(name) => {
                Some(style.computed_value_to_string(PropertyDeclarationId::Custom(name)))
            }
        }
    }

    pub(crate) fn stylist(&self, document: NodeId) -> Option<&Stylist> {
        self.styles.get(&document).map(|style| &style.stylist)
    }

    pub(crate) fn inheritance_parent(&self, element: NodeId) -> Option<NodeId> {
        NodeRef::new(&self.store, element)
            .traversal_parent()
            .map(|parent| parent.0.node())
    }
}
