use std::borrow::Cow;
use std::cell::RefCell;
use std::collections::{HashMap, HashSet};
use std::rc::Rc;

use cssparser::Parser;
use selectors::matching::QuirksMode;
use style::Atom;
use style::computed_value_flags::ComputedValueFlags;
use style::context::{CascadeInputs, TreeCountingCaches};
use style::custom_properties::AttrTaint;
use style::dom::TNode;
use style::parser::{Parse, ParserContext};
use style::properties::animated_properties::{AnimationValue, AnimationValueMap};
use style::properties::longhands::animation_composition::computed_value::single_value::T as AnimationComposition;
use style::properties::longhands::animation_direction::computed_value::single_value::T as AnimationDirection;
use style::properties::longhands::animation_fill_mode::computed_value::single_value::T as AnimationFillMode;
use style::properties::longhands::animation_play_state::computed_value::single_value::T as AnimationPlayState;
use style::properties::{
    ComputedValues, FirstLineReparenting, Importance, LonghandId, OwnedPropertyDeclarationId,
    PropertyDeclaration, PropertyDeclarationBlock, PropertyDeclarationId, PropertyId,
    SourcePropertyDeclaration, parse_one_declaration_into,
};
use style::rule_cache::RuleCacheConditions;
use style::rule_tree::{CascadeLevel, CascadeOrigin, RuleCascadeFlags, RuleTree};
use style::selector_parser::PseudoElement;
use style::servo_arc::Arc;
use style::shared_lock::{Locked, SharedRwLock, StylesheetGuards};
use style::stylesheets::keyframes_rule::KeyframesStepValue;
use style::stylesheets::layer_rule::LayerOrder;
use style::stylesheets::{CssRule, CssRuleType, CssRules, Origin};
use style::stylist::Stylist;
use style::values::animated::{Animate, Procedure};
use style::values::computed::TimingFunction;
use style::values::generics::easing::{BeforeFlag, TimingKeyword};
use style::values::specified::TimingFunction as SpecifiedTimingFunction;
use style::values::specified::TransitionBehavior;
use style::values::specified::animation::TimelineRangeName;
use style::values::specified::position::PositionTryFallbacksTryTactic;
use style_traits::{ParsingMode, ToCss};

use crate::select::{ElementRef, URL_DATA};
use crate::tree::{NodeId, Store, Tree};

pub(crate) type Key = (NodeId, Option<PseudoElement>);

type KeyframeText = (
    f64,
    Option<(usize, f64)>,
    String,
    Option<Composite>,
    Vec<(String, String)>,
);

type PseudoStyle = (Option<PseudoElement>, Arc<ComputedValues>);

const EPSILON: f64 = 1e-7;

const fn linear() -> TimingFunction {
    TimingFunction::Keyword(TimingKeyword::Linear)
}

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum Fill {
    None,
    Forwards,
    Backwards,
    Both,
    Auto,
}

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum Direction {
    Normal,
    Reverse,
    Alternate,
    AlternateReverse,
}

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum Composite {
    Replace,
    Add,
    Accumulate,
}

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum Phase {
    Before,
    Active,
    After,
    Idle,
}

#[derive(Clone)]
pub struct Timing {
    pub delay: f64,
    pub end_delay: f64,
    pub fill: Fill,
    pub iteration_start: f64,
    pub iterations: f64,
    pub duration: f64,
    pub direction: Direction,
    pub easing: TimingFunction,
    pub easing_text: String,
}

impl Default for Timing {
    fn default() -> Self {
        Self {
            delay: 0.0,
            end_delay: 0.0,
            fill: Fill::Auto,
            iteration_start: 0.0,
            iterations: 1.0,
            duration: f64::NAN,
            direction: Direction::Normal,
            easing: linear(),
            easing_text: "linear".to_owned(),
        }
    }
}

pub struct ComputedTiming {
    pub end_time: f64,
    pub active_duration: f64,
    pub active_time: Option<f64>,
    pub progress: Option<f64>,
    pub iteration: Option<f64>,
    pub phase: Phase,
}

impl Timing {
    #[must_use]
    pub fn normalized(&self, length: f64) -> Self {
        let mut timing = self.clone();
        if self.duration.is_nan() {
            timing.delay = 0.0;
            timing.end_delay = 0.0;
            timing.duration = if self.iterations > 0.0 && self.iterations.is_finite() {
                length / self.iterations
            } else {
                0.0
            };
            return timing;
        }
        let end = self.delay + self.duration * self.iterations + self.end_delay;
        if end > 0.0 && end.is_finite() {
            let scale = length / end;
            timing.delay *= scale;
            timing.end_delay *= scale;
            timing.duration *= scale;
        } else {
            timing.delay = 0.0;
            timing.end_delay = 0.0;
            timing.duration = 0.0;
        }
        timing
    }
}

#[allow(clippy::float_cmp)]
pub fn computed_timing(
    timing: &Timing,
    local: Option<f64>,
    rate: f64,
    inclusive: bool,
) -> ComputedTiming {
    let duration = if timing.duration.is_nan() {
        0.0
    } else {
        timing.duration
    };
    let active_duration = if duration == 0.0 || timing.iterations == 0.0 {
        0.0
    } else {
        duration * timing.iterations
    };
    let end_time = (timing.delay + active_duration + timing.end_delay).max(0.0);
    let mut result = ComputedTiming {
        end_time,
        active_duration,
        active_time: None,
        progress: None,
        iteration: None,
        phase: Phase::Idle,
    };
    let Some(local) = local else {
        return result;
    };
    let backwards = rate < 0.0;
    let before_active = timing.delay.min(end_time).max(0.0);
    let active_after = (timing.delay + active_duration).min(end_time).max(0.0);
    let phase = if local < before_active || (backwards && !inclusive && local == before_active) {
        Phase::Before
    } else if local > active_after || (!backwards && !inclusive && local == active_after) {
        Phase::After
    } else {
        Phase::Active
    };
    result.phase = phase;
    let active_time = match phase {
        Phase::Before => matches!(timing.fill, Fill::Backwards | Fill::Both)
            .then(|| (local - timing.delay).max(0.0)),
        Phase::Active => Some(local - timing.delay),
        Phase::After => matches!(timing.fill, Fill::Forwards | Fill::Both)
            .then(|| (local - timing.delay).min(active_duration).max(0.0)),
        Phase::Idle => None,
    };
    result.active_time = active_time;
    let Some(active_time) = active_time else {
        return result;
    };
    let mut overall = if duration == 0.0 {
        if phase == Phase::Before {
            0.0
        } else {
            timing.iterations
        }
    } else {
        active_time / duration
    };
    overall += timing.iteration_start;
    let mut simple = if overall.is_infinite() {
        timing.iteration_start % 1.0
    } else {
        overall % 1.0
    };
    if simple == 0.0
        && matches!(phase, Phase::Active | Phase::After)
        && active_time == active_duration
        && timing.iterations != 0.0
    {
        simple = 1.0;
    }
    let iteration = if phase == Phase::After && timing.iterations.is_infinite() {
        f64::INFINITY
    } else if simple == 1.0 {
        overall.floor() - 1.0
    } else {
        overall.floor()
    };
    let forwards = match timing.direction {
        Direction::Normal => true,
        Direction::Reverse => false,
        Direction::Alternate | Direction::AlternateReverse => {
            let count = if timing.direction == Direction::AlternateReverse {
                iteration + 1.0
            } else {
                iteration
            };
            count.is_infinite() || count % 2.0 == 0.0
        }
    };
    let directed = if forwards { simple } else { 1.0 - simple };
    let before_flag =
        if (phase == Phase::Before && forwards) || (phase == Phase::After && !forwards) {
            BeforeFlag::Set
        } else {
            BeforeFlag::Unset
        };
    result.progress = Some(
        timing
            .easing
            .calculate_output(directed, before_flag, EPSILON),
    );
    result.iteration = Some(iteration);
    result
}

fn parser_context(rule_type: CssRuleType) -> ParserContext<'static> {
    ParserContext::new(
        Origin::Author,
        &URL_DATA,
        Some(rule_type),
        ParsingMode::DEFAULT,
        QuirksMode::NoQuirks,
        Cow::default(),
        None,
        None,
        AttrTaint::default(),
    )
}

pub fn parse_easing(text: &str) -> Option<(TimingFunction, String)> {
    crate::styling::enable_preferences();
    let context = parser_context(CssRuleType::Style);
    let mut parser = Parser::new(text);
    let specified = parser
        .parse_entirely(|input| SpecifiedTimingFunction::parse(&context, input))
        .ok()?;
    Some((
        specified.to_computed_value_without_context(),
        specified.to_css_string(),
    ))
}

pub fn animatable_property(name: &str) -> Option<String> {
    crate::styling::enable_preferences();
    let id = PropertyId::parse_enabled_for_all_content(name).ok()?;
    let animatable = match &id {
        PropertyId::NonCustom(property) => {
            let property = property.unaliased();
            match property.longhand_or_shorthand() {
                Ok(longhand) => longhand.is_animatable(),
                Err(shorthand) => shorthand.longhands().any(LonghandId::is_animatable),
            }
        }
        PropertyId::Custom(_) => true,
    };
    animatable.then(|| match id {
        PropertyId::NonCustom(property) => property.unaliased().name().to_owned(),
        PropertyId::Custom(name) => format!("--{name}"),
    })
}

pub struct Keyframe {
    pub offset: f64,
    pub range: Option<(usize, f64)>,
    pub easing: TimingFunction,
    pub composite: Option<Composite>,
    pub block: PropertyDeclarationBlock,
}

pub struct TransitionFrames {
    pub property: OwnedPropertyDeclarationId,
    pub from: AnimationValue,
    pub to: AnimationValue,
    pub easing: TimingFunction,
    pub reversing_start: AnimationValue,
    pub shortening: f64,
}

pub enum Keyframes {
    Script(Vec<Keyframe>),
    Css(Atom),
    Transition(Box<TransitionFrames>),
}

pub struct Effect {
    pub target: Option<Key>,
    pub timing: Timing,
    pub composite: Composite,
    pub accumulate: bool,
    pub keyframes: Keyframes,
    pub overridden: u32,
    pub css_easing: TimingFunction,
    pub css_composite: Composite,
}

pub enum Kind {
    Script,
    Animation {
        name: Atom,
        index: usize,
        paused: bool,
        timeline: [String; 3],
    },
    Transition {
        property: OwnedPropertyDeclarationId,
        generation: u64,
    },
}

pub struct Animation {
    pub effect: Option<u32>,
    pub timeline: Option<(u32, f64)>,
    pub range: Option<(f64, f64)>,
    pub named: Option<Box<[f64; 14]>>,
    pub removed: bool,
    pub start: Option<f64>,
    pub hold: Option<f64>,
    pub rate: f64,
    pub kind: Kind,
    pub owner: Option<Key>,
    pub sequence: u64,
}

pub enum Change {
    Animation {
        id: u32,
        effect: u32,
        key: Key,
        name: String,
        paused: bool,
    },
    Transition {
        id: u32,
        effect: u32,
        key: Key,
        property: String,
    },
    PlayState {
        id: u32,
        paused: bool,
    },
    Cancel {
        id: u32,
    },
    Timeline {
        id: u32,
        values: [String; 3],
    },
}

pub(crate) struct Cx<'a> {
    pub stylist: &'a Stylist,
    pub guards: &'a StylesheetGuards<'a>,
    pub lock: &'a SharedRwLock,
    pub document: NodeId,
}

struct Frame {
    offset: f64,
    easing: TimingFunction,
    composite: Composite,
    values: Vec<(OwnedPropertyDeclarationId, AnimationValue)>,
}

struct FrameCache {
    base: Arc<ComputedValues>,
    named: Option<[f64; 14]>,
    easing: TimingFunction,
    composite: [Composite; 2],
    frames: Rc<[Frame]>,
}

pub const OVERRIDE_DELAY: u32 = 1;
pub const OVERRIDE_FILL: u32 = 1 << 2;
pub const OVERRIDE_ITERATIONS: u32 = 1 << 4;
pub const OVERRIDE_DURATION: u32 = 1 << 5;
pub const OVERRIDE_DIRECTION: u32 = 1 << 6;

#[derive(Default)]
pub struct BeforeChange(HashMap<NodeId, Vec<PseudoStyle>>);

impl BeforeChange {
    pub(crate) fn insert(&mut self, (node, pseudo): Key, style: Arc<ComputedValues>) {
        let styles = self.0.entry(node).or_default();
        match styles.iter_mut().find(|(other, _)| *other == pseudo) {
            Some(entry) => entry.1 = style,
            None => styles.push((pseudo, style)),
        }
    }

    fn get(&self, (node, pseudo): &Key) -> Option<&Arc<ComputedValues>> {
        self.0
            .get(node)?
            .iter()
            .find(|(other, _)| other == pseudo)
            .map(|(_, style)| style)
    }

    fn remove(&mut self, (node, pseudo): &Key) {
        if let Some(styles) = self.0.get_mut(node) {
            styles.retain(|(other, _)| other != pseudo);
            if styles.is_empty() {
                self.0.remove(node);
            }
        }
    }

    fn forget(&mut self, nodes: &HashSet<NodeId>) {
        if nodes.len() < self.0.len() {
            for node in nodes {
                self.0.remove(node);
            }
        } else {
            self.0.retain(|node, _| !nodes.contains(node));
        }
    }
}

#[derive(Default)]
pub struct Animations {
    pub(crate) effects: HashMap<u32, Effect>,
    pub(crate) records: HashMap<u32, Animation>,
    next_id: u32,
    sequence: u64,
    generation: u64,
    targets: HashMap<Key, Vec<u32>>,
    users: HashMap<u32, u32>,
    indexed: HashMap<u32, Key>,
    css: HashMap<Key, Vec<u32>>,
    transitions: HashMap<Key, Vec<u32>>,
    completed: HashMap<Key, Vec<(OwnedPropertyDeclarationId, AnimationValue)>>,
    pub(crate) before_change: BeforeChange,
    after_change: HashMap<NodeId, Arc<ComputedValues>>,
    timelines: HashMap<u32, f64>,
    pub(crate) changes: Vec<Change>,
    pub(crate) documents: HashSet<NodeId>,
    frames: RefCell<HashMap<u32, FrameCache>>,
}

fn composite_value(
    underlying: &AnimationValue,
    value: &AnimationValue,
    composite: Composite,
) -> AnimationValue {
    let procedure = match composite {
        Composite::Replace => return value.clone(),
        Composite::Add => Procedure::Add,
        Composite::Accumulate => Procedure::Accumulate { count: 1 },
    };
    underlying
        .animate(value, procedure)
        .unwrap_or_else(|()| value.clone())
}

fn interpolate(from: &AnimationValue, to: &AnimationValue, progress: f64) -> AnimationValue {
    from.animate(to, Procedure::Interpolate { progress })
        .unwrap_or_else(|()| {
            if progress < 0.5 {
                from.clone()
            } else {
                to.clone()
            }
        })
}

#[allow(clippy::float_cmp)]
fn interval(offsets: &[f64], progress: f64) -> (usize, Option<usize>) {
    let zeros = offsets.iter().filter(|&&offset| offset == 0.0).count();
    let ones = offsets.iter().filter(|&&offset| offset == 1.0).count();
    if progress < 0.0 && zeros > 1 {
        return (0, None);
    }
    if progress >= 1.0 && ones > 1 {
        return (offsets.len() - 1, None);
    }
    let start = offsets
        .iter()
        .rposition(|&offset| offset <= progress && offset < 1.0)
        .or_else(|| offsets.iter().rposition(|&offset| offset == 0.0))
        .unwrap_or(0);
    (start, (start + 1 < offsets.len()).then_some(start + 1))
}

#[allow(clippy::cast_possible_truncation, clippy::cast_sign_loss)]
fn accumulation(effect: &Effect, timing: &ComputedTiming) -> u64 {
    match timing.iteration {
        Some(iteration) if effect.accumulate && iteration.is_finite() && iteration > 0.0 => {
            iteration as u64
        }
        _ => 0,
    }
}

#[allow(clippy::float_cmp)]
fn apply_frames(
    frames: &[Frame],
    progress: f64,
    iteration: u64,
    base: &ComputedValues,
    map: &mut AnimationValueMap,
) {
    let linear = linear();
    let mut properties: Vec<&OwnedPropertyDeclarationId> = Vec::new();
    for frame in frames {
        for (property, _) in &frame.values {
            if !properties.contains(&property) {
                properties.push(property);
            }
        }
    }
    for property in properties {
        let Some(underlying) = map
            .get(property)
            .cloned()
            .or_else(|| AnimationValue::from_computed_values(property.as_borrowed(), base))
        else {
            continue;
        };
        let mut specific: Vec<(f64, &TimingFunction, Composite, Option<&AnimationValue>)> = frames
            .iter()
            .filter_map(|frame| {
                frame
                    .values
                    .iter()
                    .find(|(id, _)| id == property)
                    .map(|(_, value)| (frame.offset, &frame.easing, frame.composite, Some(value)))
            })
            .collect();
        if specific.is_empty() {
            continue;
        }
        if !specific.iter().any(|frame| frame.0 <= 0.0) {
            specific.insert(0, (0.0, &linear, Composite::Add, None));
        }
        if !specific.iter().any(|frame| frame.0 >= 1.0) {
            specific.push((1.0, &linear, Composite::Add, None));
        }
        let composited = |index: usize| -> AnimationValue {
            let (_, _, composite, value) = specific[index];
            value.map_or_else(
                || underlying.clone(),
                |value| composite_value(&underlying, value, composite),
            )
        };
        let last = (iteration > 0).then(|| composited(specific.len() - 1));
        let value_at = |index: usize| -> AnimationValue {
            let value = composited(index);
            match &last {
                Some(last) => last
                    .animate(&value, Procedure::Accumulate { count: iteration })
                    .unwrap_or(value),
                None => value,
            }
        };
        let offsets: Vec<f64> = specific.iter().map(|frame| frame.0).collect();
        let value = match interval(&offsets, progress) {
            (start, Some(end)) => {
                let distance = (progress - offsets[start]) / (offsets[end] - offsets[start]);
                let eased =
                    specific[start]
                        .1
                        .calculate_output(distance, BeforeFlag::Unset, EPSILON);
                interpolate(&value_at(start), &value_at(end), eased)
            }
            (only, None) => value_at(only),
        };
        map.insert(property.clone(), value);
    }
}

fn cascade(
    cx: &Cx<'_>,
    element: ElementRef<'_>,
    pseudo: Option<&PseudoElement>,
    base: &ComputedValues,
    blocks: [Option<&Arc<Locked<PropertyDeclarationBlock>>>; 2],
    parents: (Option<&ComputedValues>, Option<&ComputedValues>),
    flags: RuleCascadeFlags,
) -> Arc<ComputedValues> {
    let mut rules = base.rules().clone();
    let tree = cx.stylist.rule_tree();
    let mut important = false;
    for (origin, block) in [CascadeOrigin::Animations, CascadeOrigin::Transitions]
        .into_iter()
        .zip(blocks)
    {
        if let Some(node) = tree.update_rule_at_level(
            CascadeLevel::new(origin),
            LayerOrder::root(),
            block.map(Arc::borrow_arc),
            &rules,
            cx.guards,
            &mut important,
        ) {
            rules = node;
        }
    }
    let mut inputs = CascadeInputs::new_from_style(base);
    inputs.rules = Some(rules);
    inputs.included_cascade_flags = flags;
    cx.stylist.cascade_style_and_visited(
        Some(element),
        pseudo,
        &inputs,
        cx.guards,
        parents.0,
        parents.1,
        FirstLineReparenting::No,
        &PositionTryFallbacksTryTactic::default(),
        None,
        &mut RuleCacheConditions::default(),
        &mut TreeCountingCaches::default(),
    )
}

fn block_values(
    cx: &Cx<'_>,
    element: ElementRef<'_>,
    pseudo: Option<&PseudoElement>,
    base: &ComputedValues,
    parents: (Option<&ComputedValues>, Option<&ComputedValues>),
    block: PropertyDeclarationBlock,
) -> Vec<(OwnedPropertyDeclarationId, AnimationValue)> {
    let ids: Vec<OwnedPropertyDeclarationId> = block
        .declarations()
        .iter()
        .map(|declaration| declaration.id().to_physical(base.writing_mode).to_owned())
        .collect();
    if ids.is_empty() {
        return Vec::new();
    }
    let block = Arc::new(cx.lock.wrap(block));
    let style = cascade(
        cx,
        element,
        pseudo,
        base,
        [Some(&block), None],
        parents,
        RuleCascadeFlags::empty(),
    );
    let mut values: Vec<(OwnedPropertyDeclarationId, AnimationValue)> = Vec::new();
    for id in ids {
        if values.iter().any(|(existing, _)| *existing == id) {
            continue;
        }
        if let Some(value) = AnimationValue::from_computed_values(id.as_borrowed(), &style) {
            values.push((id, value));
        }
    }
    values
}

fn animatable_block<'a>(
    declarations: impl Iterator<Item = &'a PropertyDeclaration>,
) -> PropertyDeclarationBlock {
    let mut block = PropertyDeclarationBlock::new();
    for declaration in declarations {
        if declaration.id().is_animatable() {
            block.push(declaration.clone(), Importance::Normal);
        }
    }
    block
}

const fn composition(value: AnimationComposition) -> Composite {
    match value {
        AnimationComposition::Replace => Composite::Replace,
        AnimationComposition::Add => Composite::Add,
        AnimationComposition::Accumulate => Composite::Accumulate,
    }
}

fn rendered_pseudo(pseudo: Option<PseudoElement>) -> Option<String> {
    pseudo.map(|pseudo| cssparser::ToCss::to_css_string(&pseudo))
}

impl Animations {
    fn new_id(&mut self) -> u32 {
        self.next_id += 1;
        self.next_id
    }

    fn next_sequence(&mut self) -> u64 {
        self.sequence += 1;
        self.sequence
    }

    pub fn create_animation(&mut self) -> u32 {
        let id = self.new_id();
        let sequence = self.next_sequence();
        self.records.insert(
            id,
            Animation {
                effect: None,
                timeline: None,
                range: None,
                named: None,
                removed: false,
                start: None,
                hold: None,
                rate: 1.0,
                kind: Kind::Script,
                owner: None,
                sequence,
            },
        );
        id
    }

    pub fn create_effect(&mut self) -> u32 {
        let id = self.new_id();
        self.effects.insert(
            id,
            Effect {
                target: None,
                timing: Timing::default(),
                composite: Composite::Replace,
                accumulate: false,
                keyframes: Keyframes::Script(Vec::new()),
                overridden: 0,
                css_easing: linear(),
                css_composite: Composite::Replace,
            },
        );
        id
    }

    fn reindex(&mut self, id: u32) {
        if let Some(old) = self.indexed.remove(&id)
            && let Some(list) = self.targets.get_mut(&old)
        {
            list.retain(|&other| other != id);
            if list.is_empty() {
                self.targets.remove(&old);
            }
        }
        let Some(key) = self
            .records
            .get(&id)
            .and_then(|animation| self.effects.get(&animation.effect?)?.target)
        else {
            return;
        };
        self.targets.entry(key).or_default().push(id);
        self.indexed.insert(id, key);
    }

    fn reindex_effect(&mut self, effect: u32) {
        if let Some(&id) = self.users.get(&effect) {
            self.reindex(id);
        }
    }

    pub fn drop_animation(&mut self, id: u32) {
        let Some(animation) = self.records.remove(&id) else {
            return;
        };
        self.reindex(id);
        if let Some(owner) = animation.owner {
            for lists in [&mut self.css, &mut self.transitions] {
                if let Some(list) = lists.get_mut(&owner) {
                    list.retain(|&other| other != id);
                    if list.is_empty() {
                        lists.remove(&owner);
                    }
                }
            }
        }
        if let Some(effect) = animation.effect
            && self.users.get(&effect) == Some(&id)
        {
            self.users.remove(&effect);
        }
        if let Some(effect) = animation.effect
            && !self.users.contains_key(&effect)
            && matches!(
                self.effects.get(&effect).map(|effect| &effect.keyframes),
                Some(Keyframes::Css(_) | Keyframes::Transition(_))
            )
        {
            self.effects.remove(&effect);
        }
    }

    pub fn drop_effect(&mut self, id: u32) {
        if !self.users.contains_key(&id) {
            self.effects.remove(&id);
            self.frames.get_mut().remove(&id);
        }
    }

    pub fn set_animation_effect(&mut self, id: u32, effect: Option<u32>) -> bool {
        let Some(animation) = self.records.get_mut(&id) else {
            return false;
        };
        if animation.effect == effect {
            return false;
        }
        if let Some(old) = std::mem::replace(&mut animation.effect, effect)
            && self.users.get(&old) == Some(&id)
        {
            self.users.remove(&old);
        }
        if let Some(effect) = effect {
            self.users.insert(effect, id);
        }
        self.reindex(id);
        true
    }

    pub fn set_animation_timeline(
        &mut self,
        id: u32,
        document: Option<NodeId>,
        timeline: Option<(u32, f64)>,
        range: Option<(f64, f64)>,
    ) -> bool {
        let Some(animation) = self.records.get_mut(&id) else {
            return false;
        };
        let changed = animation.timeline != timeline || animation.range != range;
        animation.timeline = timeline;
        animation.range = range;
        if let Some(document) = document {
            self.documents.insert(document);
        }
        changed
    }

    pub fn set_animation_named_ranges(&mut self, id: u32, values: &[f64]) -> bool {
        let Some(animation) = self.records.get_mut(&id) else {
            return false;
        };
        let named = <[f64; 14]>::try_from(values).ok().map(Box::new);
        let changed = animation.named != named;
        animation.named = named;
        changed
    }

    pub fn set_animation_removed(&mut self, id: u32, removed: bool) -> bool {
        self.records
            .get_mut(&id)
            .is_some_and(|animation| std::mem::replace(&mut animation.removed, removed) != removed)
    }

    #[allow(clippy::float_cmp)]
    pub fn set_animation_timing(
        &mut self,
        id: u32,
        start: Option<f64>,
        hold: Option<f64>,
        rate: f64,
    ) -> bool {
        let Some(animation) = self.records.get_mut(&id) else {
            return false;
        };
        let changed = animation.start != start || animation.hold != hold || animation.rate != rate;
        animation.start = start;
        animation.hold = hold;
        animation.rate = rate;
        changed
    }

    pub fn disown(&mut self, id: u32) {
        let Some(animation) = self.records.get_mut(&id) else {
            return;
        };
        let Some(owner) = animation.owner.take() else {
            return;
        };
        for lists in [&mut self.css, &mut self.transitions] {
            if let Some(list) = lists.get_mut(&owner) {
                list.retain(|&other| other != id);
                if list.is_empty() {
                    lists.remove(&owner);
                }
            }
        }
    }

    pub fn set_effect_target(&mut self, id: u32, target: Option<Key>) -> bool {
        let Some(effect) = self.effects.get_mut(&id) else {
            return false;
        };
        if effect.target == target {
            return false;
        }
        effect.target = target;
        self.frames.get_mut().remove(&id);
        self.reindex_effect(id);
        true
    }

    pub fn effect_mut(&mut self, id: u32) -> Option<&mut Effect> {
        self.frames.get_mut().remove(&id);
        self.effects.get_mut(&id)
    }

    pub(crate) fn forget_frames(&mut self) {
        self.frames.get_mut().clear();
    }

    pub fn effect(&self, id: u32) -> Option<&Effect> {
        self.effects.get(&id)
    }

    pub fn set_timeline_time(&mut self, key: u32, time: Option<f64>) -> Vec<NodeId> {
        let previous = self.timelines.get(&key).copied();
        match time {
            Some(time) => self.timelines.insert(key, time),
            None => self.timelines.remove(&key),
        };
        if previous == time {
            return Vec::new();
        }
        let mut targets: Vec<NodeId> = self
            .records
            .values()
            .filter(|animation| {
                animation
                    .timeline
                    .is_some_and(|(timeline, _)| timeline == key)
                    && animation.hold.is_none()
                    && animation.start.is_some()
            })
            .filter_map(|animation| self.effects.get(&animation.effect?)?.target)
            .map(|(node, _)| node)
            .collect();
        targets.sort_unstable();
        targets.dedup();
        targets
    }

    fn current_time(&self, animation: &Animation) -> Option<f64> {
        if let Some(hold) = animation.hold {
            return Some(hold);
        }
        let start = animation.start?;
        let (timeline, origin) = animation.timeline?;
        let time = self.timelines.get(&timeline)? - origin;
        Some((time - start) * animation.rate)
    }

    fn at_boundary(&self, animation: &Animation) -> bool {
        animation.range.is_some()
            && animation.timeline.is_some_and(|(timeline, _)| {
                self.timelines
                    .get(&timeline)
                    .is_some_and(|&time| (time - 100.0).abs() < EPSILON || time.abs() < EPSILON)
            })
    }

    fn sample(&self, animation: &Animation, effect: &Effect, inclusive: bool) -> ComputedTiming {
        let local = self.current_time(animation);
        let inclusive = inclusive || self.at_boundary(animation);
        match animation.range {
            Some((start, end)) => computed_timing(
                &effect.timing.normalized(end - start),
                local,
                animation.rate,
                inclusive,
            ),
            None => computed_timing(&effect.timing, local, animation.rate, inclusive),
        }
    }

    pub fn has_document(&self, document: NodeId) -> bool {
        self.documents.contains(&document)
    }

    pub fn forget_nodes(&mut self, released: &HashSet<NodeId>) {
        let mut unannounced = Vec::new();
        self.changes.retain(|change| match change {
            Change::Animation { id, key, .. } | Change::Transition { id, key, .. }
                if released.contains(&key.0) =>
            {
                unannounced.push(*id);
                false
            }
            _ => true,
        });
        for id in unannounced {
            self.drop_animation(id);
        }
        self.before_change.forget(released);
        self.after_change.retain(|node, _| !released.contains(node));
        if !self.completed.is_empty() {
            self.completed
                .retain(|(node, _), _| !released.contains(node));
        }
        let effects: Vec<u32> = self
            .effects
            .iter()
            .filter(|(_, effect)| {
                effect
                    .target
                    .is_some_and(|(node, _)| released.contains(&node))
            })
            .map(|(&id, _)| id)
            .collect();
        for effect in effects {
            self.set_effect_target(effect, None);
        }
        for list in [&mut self.css, &mut self.transitions] {
            list.retain(|(node, _), _| !released.contains(node));
        }
        for animation in self.records.values_mut() {
            if animation
                .owner
                .is_some_and(|(node, _)| released.contains(&node))
            {
                animation.owner = None;
            }
        }
        self.documents.retain(|node| !released.contains(node));
        self.timelines
            .retain(|key, _| NodeId::new(*key).is_none_or(|node| !released.contains(&node)));
    }

    fn style_owners(&self) -> Vec<NodeId> {
        let mut nodes: Vec<NodeId> = self
            .css
            .keys()
            .chain(self.transitions.keys())
            .map(|(node, _)| *node)
            .collect();
        nodes.sort_unstable();
        nodes.dedup();
        nodes
    }

    pub fn has_style_state(&self) -> bool {
        !self.before_change.0.is_empty() || !self.css.is_empty() || !self.transitions.is_empty()
    }

    pub fn disconnect(&mut self, nodes: &HashSet<NodeId>) {
        self.before_change.forget(nodes);
        self.after_change.retain(|node, _| !nodes.contains(node));
        if !self.completed.is_empty() {
            self.completed.retain(|(node, _), _| !nodes.contains(node));
        }
        let keys: Vec<Key> = self
            .css
            .keys()
            .chain(self.transitions.keys())
            .filter(|(node, _)| nodes.contains(node))
            .copied()
            .collect();
        for key in keys {
            for id in self.css.remove(&key).unwrap_or_default() {
                self.cancel_by_style(id);
            }
            for id in self.transitions.remove(&key).unwrap_or_default() {
                self.cancel_by_style(id);
            }
        }
    }

    fn cancel_by_style(&mut self, id: u32) {
        if let Some(animation) = self.records.get_mut(&id) {
            animation.start = None;
            animation.hold = None;
            animation.owner = None;
            self.changes.push(Change::Cancel { id });
        }
    }

    pub fn computed(
        &self,
        effect: u32,
        local: Option<f64>,
        rate: f64,
        length: Option<f64>,
        inclusive: bool,
    ) -> Option<(ComputedTiming, Timing)> {
        let timing = &self.effects.get(&effect)?.timing;
        let timing = length.map_or_else(|| timing.clone(), |length| timing.normalized(length));
        Some((computed_timing(&timing, local, rate, inclusive), timing))
    }

    fn is_active(&self, key: &Key) -> bool {
        self.targets.contains_key(key)
            || self.css.contains_key(key)
            || self.transitions.contains_key(key)
            || self.completed.contains_key(key)
    }

    pub(crate) fn node_is_active(&self, node: NodeId) -> bool {
        [
            None,
            Some(PseudoElement::Before),
            Some(PseudoElement::After),
        ]
        .into_iter()
        .any(|pseudo| self.is_active(&(node, pseudo)))
    }

    #[allow(clippy::too_many_arguments)]
    pub(crate) fn process(
        &mut self,
        cx: &Cx<'_>,
        element: ElementRef<'_>,
        pseudo: Option<PseudoElement>,
        base: Arc<ComputedValues>,
        parent: Option<&ComputedValues>,
        layout_parent: Option<&ComputedValues>,
        rendered: bool,
    ) -> Arc<ComputedValues> {
        let key = (element.0.node(), pseudo);
        let ui = base.get_ui();
        let inherited = self.parent_after_change(element, pseudo.as_ref());
        if !ui.specifies_animations()
            && !ui.specifies_transitions()
            && !self.is_active(&key)
            && inherited.is_none()
        {
            if pseudo.is_none() && !self.after_change.is_empty() {
                self.after_change.remove(&key.0);
            }
            if rendered {
                self.before_change.insert(key, base.clone());
            } else {
                self.before_change.remove(&key);
            }
            return base;
        }
        self.documents.insert(cx.document);
        let parents = (parent, layout_parent);
        let before = self
            .before_change
            .get(&key)
            .filter(|style| !style.get_box().display.is_none())
            .cloned()
            .map(|old| self.at_current_time(cx, element, key, old, parents));
        self.update_css_animations(cx, element, key, &base, rendered);
        let animations = self
            .effect_values(cx, element, key, &base, parents, false)
            .map(|block| Arc::new(cx.lock.wrap(block)));
        let after_change = if animations.is_some() || inherited.is_some() {
            let after_parents = inherited.as_deref().map_or(parents, |style| {
                let layout = match (parent, layout_parent) {
                    (Some(parent), Some(layout)) if !std::ptr::eq(parent, layout) => layout,
                    _ => style,
                };
                (Some(style), Some(layout))
            });
            cascade(
                cx,
                element,
                pseudo.as_ref(),
                &base,
                [animations.as_ref(), None],
                after_parents,
                RuleCascadeFlags::empty(),
            )
        } else {
            base.clone()
        };
        let transitions_rendered = rendered && !after_change.get_box().display.is_none();
        self.update_transitions(
            cx,
            element,
            key,
            before,
            &after_change,
            parents,
            transitions_rendered,
        );
        let transitions = self.effect_values(cx, element, key, &base, parents, true);
        let inherits = transitions.as_ref().is_some_and(|block| {
            block
                .declarations()
                .iter()
                .any(|declaration| match declaration.id() {
                    PropertyDeclarationId::Longhand(id) => id.inherited(),
                    PropertyDeclarationId::Custom(_) => true,
                })
        });
        let transitions = transitions.map(|block| Arc::new(cx.lock.wrap(block)));
        let result = if inherited.is_none() && transitions.is_none() {
            after_change.clone()
        } else if animations.is_none() && transitions.is_none() {
            base.clone()
        } else {
            cascade(
                cx,
                element,
                pseudo.as_ref(),
                &base,
                [animations.as_ref(), transitions.as_ref()],
                parents,
                RuleCascadeFlags::empty(),
            )
        };
        if pseudo.is_none() {
            if inherits || inherited.is_some() {
                self.after_change.insert(key.0, after_change);
            } else {
                self.after_change.remove(&key.0);
            }
        }
        if transitions_rendered {
            self.before_change.insert(key, base);
        } else {
            self.before_change.remove(&key);
        }
        result
    }

    fn parent_after_change(
        &self,
        element: ElementRef<'_>,
        pseudo: Option<&PseudoElement>,
    ) -> Option<Arc<ComputedValues>> {
        if self.after_change.is_empty() {
            return None;
        }
        let parent = match pseudo {
            Some(_) => element.0.node(),
            None => element.as_node_ref().traversal_parent()?.0.node(),
        };
        self.after_change.get(&parent).cloned()
    }

    fn at_current_time(
        &self,
        cx: &Cx<'_>,
        element: ElementRef<'_>,
        key: Key,
        old: Arc<ComputedValues>,
        parents: (Option<&ComputedValues>, Option<&ComputedValues>),
    ) -> Arc<ComputedValues> {
        if !self.targets.contains_key(&key) {
            return old;
        }
        let blocks = [false, true].map(|transitions| {
            self.effect_values(cx, element, key, &old, parents, transitions)
                .map(|block| Arc::new(cx.lock.wrap(block)))
        });
        if blocks.iter().all(Option::is_none) {
            return old;
        }
        cascade(
            cx,
            element,
            key.1.as_ref(),
            &old,
            [blocks[0].as_ref(), blocks[1].as_ref()],
            parents,
            RuleCascadeFlags::empty(),
        )
    }

    fn update_css_animations(
        &mut self,
        cx: &Cx<'_>,
        element: ElementRef<'_>,
        key: Key,
        base: &ComputedValues,
        rendered: bool,
    ) {
        let ui = base.get_ui();
        let names: Vec<(usize, Atom)> = if rendered {
            ui.animation_name_iter()
                .enumerate()
                .filter_map(|(index, name)| Some((index, name.as_atom()?.clone())))
                .filter(|(_, name)| cx.stylist.lookup_keyframes(name, element).is_some())
                .collect()
        } else {
            Vec::new()
        };
        let mut old = self.css.remove(&key).unwrap_or_default();
        old.retain(|id| self.records.contains_key(id));
        let mut current = Vec::with_capacity(names.len());
        let mut matched: Vec<Option<u32>> = vec![None; names.len()];
        for (slot, (_, name)) in names.iter().enumerate().rev() {
            let existing = old.iter().rposition(|id| {
                matches!(&self.records[id].kind, Kind::Animation { name: other, .. } if other == name)
            });
            matched[slot] = existing.map(|position| old.remove(position));
        }
        for ((index, name), existing) in names.into_iter().zip(matched) {
            let paused = ui.animation_play_state_mod(index) == AnimationPlayState::Paused;
            let id = existing.unwrap_or_else(|| {
                let timeline = ui.animation_timeline_mod(index).to_css_string();
                let attached = timeline == "auto" || timeline == "none";
                self.create_css_animation(cx, key, &name, index, paused, attached)
            });
            self.update_css_animation(id, base, index, paused);
            current.push(id);
        }
        for id in old {
            self.cancel_by_style(id);
        }
        if !current.is_empty() {
            self.css.insert(key, current);
        }
    }

    fn create_css_animation(
        &mut self,
        cx: &Cx<'_>,
        key: Key,
        name: &Atom,
        index: usize,
        paused: bool,
        attached: bool,
    ) -> u32 {
        let effect = self.create_effect();
        let id = self.new_id();
        let sequence = self.next_sequence();
        if let Some(record) = self.effects.get_mut(&effect) {
            record.target = Some(key);
            record.keyframes = Keyframes::Css(name.clone());
        }
        self.records.insert(
            id,
            Animation {
                effect: Some(effect),
                timeline: Some((cx.document.get(), 0.0)),
                range: None,
                named: None,
                removed: false,
                start: None,
                hold: attached.then_some(0.0),
                rate: 1.0,
                kind: Kind::Animation {
                    name: name.clone(),
                    index,
                    paused,
                    timeline: [
                        String::from("auto"),
                        String::from("normal"),
                        String::from("normal"),
                    ],
                },
                owner: Some(key),
                sequence,
            },
        );
        self.users.insert(effect, id);
        self.reindex(id);
        self.changes.push(Change::Animation {
            id,
            effect,
            key,
            name: name.to_string(),
            paused,
        });
        id
    }

    fn update_css_animation(&mut self, id: u32, base: &ComputedValues, index: usize, paused: bool) {
        let ui = base.get_ui();
        let Some(animation) = self.records.get_mut(&id) else {
            return;
        };
        if let Kind::Animation {
            index: current,
            paused: style_paused,
            timeline,
            ..
        } = &mut animation.kind
        {
            *current = index;
            let values = [
                ui.animation_timeline_mod(index).to_css_string(),
                ui.animation_range_start_mod(index).to_css_string(),
                ui.animation_range_end_mod(index).to_css_string(),
            ];
            if *timeline != values {
                timeline.clone_from(&values);
                self.changes.push(Change::Timeline { id, values });
            }
            if *style_paused != paused {
                *style_paused = paused;
                self.changes.push(Change::PlayState { id, paused });
            }
        }
        let Some(effect) = animation
            .effect
            .and_then(|effect| self.effects.get_mut(&effect))
        else {
            return;
        };
        let overridden = effect.overridden;
        let timing = &mut effect.timing;
        if overridden & OVERRIDE_DURATION == 0 {
            let duration = ui.animation_duration_mod(index);
            timing.duration = if duration.is_auto() {
                f64::NAN
            } else {
                f64::from(duration.seconds()) * 1000.0
            };
        }
        if overridden & OVERRIDE_DELAY == 0 {
            timing.delay = f64::from(ui.animation_delay_mod(index).seconds()) * 1000.0;
        }
        if overridden & OVERRIDE_ITERATIONS == 0 {
            timing.iterations = f64::from(ui.animation_iteration_count_mod(index).0);
        }
        if overridden & OVERRIDE_DIRECTION == 0 {
            timing.direction = match ui.animation_direction_mod(index) {
                AnimationDirection::Normal => Direction::Normal,
                AnimationDirection::Reverse => Direction::Reverse,
                AnimationDirection::Alternate => Direction::Alternate,
                AnimationDirection::AlternateReverse => Direction::AlternateReverse,
            };
        }
        if overridden & OVERRIDE_FILL == 0 {
            timing.fill = match ui.animation_fill_mode_mod(index) {
                AnimationFillMode::None => Fill::None,
                AnimationFillMode::Forwards => Fill::Forwards,
                AnimationFillMode::Backwards => Fill::Backwards,
                AnimationFillMode::Both => Fill::Both,
            };
        }
        effect.css_easing = ui.animation_timing_function_mod(index);
        effect.css_composite = composition(ui.animation_composition_mod(index));
    }

    fn ordered(&self, key: Key, transitions: bool, include: Option<u32>) -> Vec<u32> {
        let Some(list) = self.targets.get(&key) else {
            return Vec::new();
        };
        let mut ids: Vec<(u8, u64, String, u32)> = list
            .iter()
            .filter_map(|&id| {
                let animation = self.records.get(&id)?;
                if animation.removed && include != Some(id) {
                    return None;
                }
                let owned = animation.owner.is_some();
                let entry = match &animation.kind {
                    Kind::Transition {
                        property,
                        generation,
                    } if owned => {
                        if !transitions {
                            return None;
                        }
                        (0, *generation, property_name(property), id)
                    }
                    _ if transitions => return None,
                    Kind::Animation { index, .. } if owned => (1, *index as u64, String::new(), id),
                    _ => (2, animation.sequence, String::new(), id),
                };
                Some(entry)
            })
            .collect();
        ids.sort_unstable();
        ids.into_iter().map(|(.., id)| id).collect()
    }

    fn effect_values(
        &self,
        cx: &Cx<'_>,
        element: ElementRef<'_>,
        key: Key,
        base: &Arc<ComputedValues>,
        parents: (Option<&ComputedValues>, Option<&ComputedValues>),
        transitions: bool,
    ) -> Option<PropertyDeclarationBlock> {
        let mut map = AnimationValueMap::default();
        for id in self.ordered(key, transitions, None) {
            let animation = &self.records[&id];
            let Some((effect_id, effect)) = animation
                .effect
                .and_then(|id| Some((id, self.effects.get(&id)?)))
            else {
                continue;
            };
            let timing = self.sample(animation, effect, false);
            let Some(progress) = timing.progress else {
                continue;
            };
            let frames = self.cached_frames(
                cx,
                element,
                effect_id,
                effect,
                base,
                parents,
                animation.named.as_deref(),
            );
            apply_frames(
                &frames,
                progress,
                accumulation(effect, &timing),
                base,
                &mut map,
            );
        }
        (!map.is_empty()).then(|| PropertyDeclarationBlock::from_animation_value_map(&map))
    }

    #[allow(clippy::too_many_arguments)]
    fn cached_frames(
        &self,
        cx: &Cx<'_>,
        element: ElementRef<'_>,
        id: u32,
        effect: &Effect,
        base: &Arc<ComputedValues>,
        parents: (Option<&ComputedValues>, Option<&ComputedValues>),
        named: Option<&[f64; 14]>,
    ) -> Rc<[Frame]> {
        let pseudo = effect.target.and_then(|(_, pseudo)| pseudo);
        if matches!(effect.keyframes, Keyframes::Transition(_)) {
            return Self::frames(cx, element, pseudo.as_ref(), effect, base, parents, named).into();
        }
        let composite = [effect.composite, effect.css_composite];
        if let Some(cached) = self.frames.borrow().get(&id)
            && Arc::ptr_eq(&cached.base, base)
            && cached.named.as_ref() == named
            && cached.easing == effect.css_easing
            && cached.composite == composite
        {
            return cached.frames.clone();
        }
        let frames: Rc<[Frame]> =
            Self::frames(cx, element, pseudo.as_ref(), effect, base, parents, named).into();
        self.frames.borrow_mut().insert(
            id,
            FrameCache {
                base: base.clone(),
                named: named.copied(),
                easing: effect.css_easing.clone(),
                composite,
                frames: frames.clone(),
            },
        );
        frames
    }

    #[allow(clippy::too_many_arguments)]
    fn frames(
        cx: &Cx<'_>,
        element: ElementRef<'_>,
        pseudo: Option<&PseudoElement>,
        effect: &Effect,
        base: &ComputedValues,
        parents: (Option<&ComputedValues>, Option<&ComputedValues>),
        named: Option<&[f64; 14]>,
    ) -> Vec<Frame> {
        let mut frames = Self::unsorted_frames(cx, element, pseudo, effect, base, parents, named);
        frames.sort_by(|a, b| a.offset.total_cmp(&b.offset));
        frames
    }

    #[allow(clippy::float_cmp, clippy::too_many_arguments)]
    fn unsorted_frames(
        cx: &Cx<'_>,
        element: ElementRef<'_>,
        pseudo: Option<&PseudoElement>,
        effect: &Effect,
        base: &ComputedValues,
        parents: (Option<&ComputedValues>, Option<&ComputedValues>),
        named: Option<&[f64; 14]>,
    ) -> Vec<Frame> {
        match &effect.keyframes {
            Keyframes::Script(keyframes) => keyframes
                .iter()
                .filter_map(|keyframe| {
                    let offset = match keyframe.range {
                        Some((index, fraction)) => timeline_offset(named, index, fraction)?,
                        None => keyframe.offset,
                    };
                    Some(Frame {
                        offset,
                        easing: keyframe.easing.clone(),
                        composite: keyframe.composite.unwrap_or(effect.composite),
                        values: block_values(
                            cx,
                            element,
                            pseudo,
                            base,
                            parents,
                            animatable_block(keyframe.block.declarations().iter()),
                        ),
                    })
                })
                .collect(),
            Keyframes::Transition(frames) => vec![
                Frame {
                    offset: 0.0,
                    easing: linear(),
                    composite: Composite::Replace,
                    values: vec![(frames.property.clone(), frames.from.clone())],
                },
                Frame {
                    offset: 1.0,
                    easing: linear(),
                    composite: Composite::Replace,
                    values: vec![(frames.property.clone(), frames.to.clone())],
                },
            ],
            Keyframes::Css(name) => {
                let Some(KeyframeGroups { groups, ranged, .. }) =
                    explicit_keyframe_groups(cx, element, effect, name, base, parents, named, true)
                else {
                    return Vec::new();
                };
                groups
                    .into_iter()
                    .chain(ranged)
                    .filter(|group| !group.offset.is_nan())
                    .map(|group| Frame {
                        offset: group.offset,
                        easing: group.easing,
                        composite: group.composite.unwrap_or(effect.css_composite),
                        values: group.values,
                    })
                    .collect()
            }
        }
    }

    fn transition_value(&self, id: u32) -> Option<(AnimationValue, f64)> {
        let animation = self.records.get(&id)?;
        let effect = self.effects.get(&animation.effect?)?;
        let Keyframes::Transition(frames) = &effect.keyframes else {
            return None;
        };
        let eased = self
            .sample(animation, effect, false)
            .progress
            .unwrap_or(1.0);
        Some((interpolate(&frames.from, &frames.to, eased), eased))
    }

    fn transition_finished(&self, id: u32) -> Option<bool> {
        let animation = self.records.get(&id)?;
        self.current_time(animation)?;
        let effect = self.effects.get(&animation.effect?)?;
        let timing = self.sample(animation, effect, false);
        Some(timing.phase == Phase::After && animation.rate >= 0.0)
    }

    #[allow(clippy::too_many_arguments)]
    fn update_transitions(
        &mut self,
        cx: &Cx<'_>,
        element: ElementRef<'_>,
        key: Key,
        before: Option<Arc<ComputedValues>>,
        after: &Arc<ComputedValues>,
        parents: (Option<&ComputedValues>, Option<&ComputedValues>),
        rendered: bool,
    ) {
        let mut running = self.transitions.remove(&key).unwrap_or_default();
        if !rendered {
            for id in running {
                self.cancel_by_style(id);
            }
            self.completed.remove(&key);
            return;
        }
        let mut completed = self.completed.remove(&key).unwrap_or_default();
        running.retain(|&id| match self.transition_finished(id) {
            Some(true) => {
                if let Some(effect) = self.records[&id].effect
                    && let Some(Keyframes::Transition(frames)) =
                        self.effects.get(&effect).map(|effect| &effect.keyframes)
                {
                    completed.push((frames.property.clone(), frames.to.clone()));
                }
                false
            }
            Some(false) => self.records[&id].owner == Some(key),
            None => false,
        });
        let before = before.or_else(|| {
            (after.get_ui().specifies_transitions() && RuleTree::has_starting_style(after.rules()))
                .then(|| {
                    cascade(
                        cx,
                        element,
                        key.1.as_ref(),
                        after,
                        [None, None],
                        parents,
                        RuleCascadeFlags::STARTING_STYLE,
                    )
                })
                .filter(|style| !style.get_box().display.is_none())
        });
        let mut matched: Vec<OwnedPropertyDeclarationId> = Vec::new();
        if let Some(before) = before {
            let mut properties: Vec<_> = after.transition_properties().collect();
            properties.reverse();
            let generation = self.generation + 1;
            let mut started = false;
            for transition in properties {
                let property = transition
                    .property
                    .as_borrowed()
                    .to_physical(after.writing_mode)
                    .to_owned();
                if matched.contains(&property) {
                    continue;
                }
                matched.push(property.clone());
                started |= self.consider_transition(
                    cx,
                    key,
                    &property,
                    transition.index,
                    &before,
                    after,
                    &mut running,
                    &mut completed,
                    generation,
                );
            }
            if started {
                self.generation = generation;
            }
        }
        running.retain(|&id| {
            let keep = matches!(&self.records[&id].kind, Kind::Transition { property, .. } if matched.contains(property));
            if !keep {
                self.cancel_by_style(id);
            }
            keep
        });
        completed.retain(|(property, _)| matched.contains(property));
        if !running.is_empty() {
            self.transitions.insert(key, running);
        }
        if !completed.is_empty() {
            self.completed.insert(key, completed);
        }
    }

    #[allow(clippy::too_many_arguments, clippy::too_many_lines)]
    fn consider_transition(
        &mut self,
        cx: &Cx<'_>,
        key: Key,
        property: &OwnedPropertyDeclarationId,
        index: usize,
        before: &ComputedValues,
        after: &ComputedValues,
        running: &mut Vec<u32>,
        completed: &mut Vec<(OwnedPropertyDeclarationId, AnimationValue)>,
        generation: u64,
    ) -> bool {
        let ui = after.get_ui();
        let allow_discrete = ui.transition_behavior_mod(index) == TransitionBehavior::AllowDiscrete;
        let id = property.as_borrowed();
        let (Some(from), Some(to)) = (
            AnimationValue::from_computed_values(id, before),
            AnimationValue::from_computed_values(id, after),
        ) else {
            return false;
        };
        let duration = f64::from(ui.transition_duration_mod(index).seconds()) * 1000.0;
        let delay = f64::from(ui.transition_delay_mod(index).seconds()) * 1000.0;
        let easing = ui.transition_timing_function_mod(index);
        let discrete = match id {
            PropertyDeclarationId::Longhand(longhand) => longhand.is_discrete_animatable(),
            PropertyDeclarationId::Custom(_) => false,
        };
        let transitionable = id.is_animatable()
            && (allow_discrete || !discrete)
            && (allow_discrete || from.interpolable_with(&to));
        let combined = duration.max(0.0) + delay;
        let existing = running.iter().position(|&id| {
            matches!(&self.records[&id].kind, Kind::Transition { property: other, .. } if other == property)
        });
        let finished = completed.iter().position(|(other, _)| other == property);
        if existing.is_none()
            && from != to
            && transitionable
            && finished.is_none_or(|position| completed[position].1 != to)
            && combined > 0.0
        {
            if let Some(position) = finished {
                completed.remove(position);
            }
            let id = self.start_transition(
                cx,
                key,
                TransitionFrames {
                    property: property.clone(),
                    from: from.clone(),
                    to,
                    easing,
                    reversing_start: from,
                    shortening: 1.0,
                },
                delay,
                duration,
                generation,
            );
            running.push(id);
            return true;
        }
        if let Some(position) = finished
            && completed[position].1 != to
        {
            completed.remove(position);
        }
        let Some(position) = existing else {
            return false;
        };
        let old = running[position];
        let Some(effect) = self.records[&old].effect else {
            return false;
        };
        let (old_to, old_start, old_shortening) =
            match self.effects.get(&effect).map(|effect| &effect.keyframes) {
                Some(Keyframes::Transition(frames)) => (
                    frames.to.clone(),
                    frames.reversing_start.clone(),
                    frames.shortening,
                ),
                _ => return false,
            };
        if old_to == to {
            return false;
        }
        let Some((current, eased)) = self.transition_value(old) else {
            return false;
        };
        running.remove(position);
        self.cancel_by_style(old);
        if current == to
            || !(transitionable && (allow_discrete || current.interpolable_with(&to)))
            || combined <= 0.0
        {
            return false;
        }
        let frames = if old_start == to {
            let shortening = (eased * old_shortening + (1.0 - old_shortening))
                .abs()
                .clamp(0.0, 1.0);
            let delay = if delay >= 0.0 {
                delay
            } else {
                shortening * delay
            };
            let id = self.start_transition(
                cx,
                key,
                TransitionFrames {
                    property: property.clone(),
                    from: current,
                    to,
                    easing,
                    reversing_start: old_to,
                    shortening,
                },
                delay,
                duration * shortening,
                generation,
            );
            running.push(id);
            return true;
        } else {
            TransitionFrames {
                property: property.clone(),
                from: current.clone(),
                to,
                easing,
                reversing_start: current,
                shortening: 1.0,
            }
        };
        let id = self.start_transition(cx, key, frames, delay, duration, generation);
        running.push(id);
        true
    }

    fn start_transition(
        &mut self,
        cx: &Cx<'_>,
        key: Key,
        frames: TransitionFrames,
        delay: f64,
        duration: f64,
        generation: u64,
    ) -> u32 {
        let effect = self.create_effect();
        let property = property_name(&frames.property);
        let owned = frames.property.clone();
        if let Some(record) = self.effects.get_mut(&effect) {
            record.target = Some(key);
            record.timing.delay = delay;
            record.timing.duration = duration.max(0.0);
            record.timing.fill = Fill::Backwards;
            record.timing.easing_text = frames.easing.to_css_string();
            record.timing.easing = frames.easing.clone();
            record.keyframes = Keyframes::Transition(Box::new(frames));
        }
        let id = self.new_id();
        let sequence = self.next_sequence();
        self.records.insert(
            id,
            Animation {
                effect: Some(effect),
                timeline: Some((cx.document.get(), 0.0)),
                range: None,
                named: None,
                removed: false,
                start: None,
                hold: Some(0.0),
                rate: 1.0,
                kind: Kind::Transition {
                    property: owned,
                    generation,
                },
                owner: Some(key),
                sequence,
            },
        );
        self.users.insert(effect, id);
        self.reindex(id);
        self.changes.push(Change::Transition {
            id,
            effect,
            key,
            property,
        });
        id
    }

    pub fn commit_values(
        &self,
        cx: &Cx<'_>,
        element: ElementRef<'_>,
        id: u32,
        base: &ComputedValues,
        parents: (Option<&ComputedValues>, Option<&ComputedValues>),
    ) -> Vec<(String, String)> {
        let Some(animation) = self.records.get(&id) else {
            return Vec::new();
        };
        let Some(effect) = animation
            .effect
            .and_then(|effect| self.effects.get(&effect))
        else {
            return Vec::new();
        };
        let Some(key) = effect.target else {
            return Vec::new();
        };
        let mut map = AnimationValueMap::default();
        let mut properties: Vec<OwnedPropertyDeclarationId> = Vec::new();
        for other in self.ordered(key, false, Some(id)) {
            let candidate = &self.records[&other];
            let Some(candidate_effect) = candidate
                .effect
                .and_then(|effect| self.effects.get(&effect))
            else {
                continue;
            };
            let frames = Self::frames(
                cx,
                element,
                key.1.as_ref(),
                candidate_effect,
                base,
                parents,
                candidate.named.as_deref(),
            );
            if other == id {
                for frame in &frames {
                    for (property, _) in &frame.values {
                        if !properties.contains(property) {
                            properties.push(property.clone());
                        }
                    }
                }
            }
            let timing = self.sample(candidate, candidate_effect, true);
            if let Some(progress) = timing.progress {
                apply_frames(
                    &frames,
                    progress,
                    accumulation(candidate_effect, &timing),
                    base,
                    &mut map,
                );
            }
            if other == id {
                break;
            }
        }
        properties
            .into_iter()
            .filter_map(|property| {
                let value = map.get(&property).cloned().or_else(|| {
                    AnimationValue::from_computed_values(property.as_borrowed(), base)
                })?;
                let declaration = value.uncompute();
                let mut block = PropertyDeclarationBlock::new();
                block.push(declaration, Importance::Normal);
                let mut text = String::new();
                block
                    .property_value_to_css(&property_id(&property), &mut text)
                    .ok()?;
                Some((property_name(&property), text))
            })
            .collect()
    }

    pub fn keyframe_texts(
        &self,
        cx: Option<(&Cx<'_>, ElementRef<'_>, &ComputedValues, Parents<'_>)>,
        id: u32,
    ) -> Vec<KeyframeText> {
        let Some(effect) = self.effects.get(&id) else {
            return Vec::new();
        };
        match &effect.keyframes {
            Keyframes::Css(name) => {
                let Some((cx, element, base, parents)) = cx else {
                    return Vec::new();
                };
                let named = self
                    .users
                    .get(&id)
                    .and_then(|animation| self.records.get(animation)?.named.as_deref());
                css_keyframe_groups(cx, element, effect, name, base, parents, named)
                    .into_iter()
                    .map(|group| {
                        (
                            group.offset,
                            group.range,
                            group.easing.to_css_string(),
                            group.composite,
                            group
                                .values
                                .iter()
                                .map(|(property, value)| {
                                    (property_name(property), serialize_value(property, value))
                                })
                                .collect(),
                        )
                    })
                    .collect()
            }
            Keyframes::Transition(frames) => [
                (0.0, &frames.from, "linear".to_owned()),
                (1.0, &frames.to, "linear".to_owned()),
            ]
            .into_iter()
            .map(|(offset, value, easing)| {
                (
                    offset,
                    None,
                    easing,
                    None,
                    vec![(
                        property_name(&frames.property),
                        serialize_value(&frames.property, value),
                    )],
                )
            })
            .collect(),
            Keyframes::Script(_) => Vec::new(),
        }
    }

    pub fn target_properties(
        &self,
        cx: &Cx<'_>,
        element: ElementRef<'_>,
        effect: u32,
        base: &ComputedValues,
    ) -> Vec<OwnedPropertyDeclarationId> {
        let Some(effect) = self.effects.get(&effect) else {
            return Vec::new();
        };
        let mut properties: Vec<OwnedPropertyDeclarationId> = Vec::new();
        let mut add = |declaration: &PropertyDeclaration| {
            let id = declaration.id();
            if id.is_animatable() {
                let id = id.to_physical(base.writing_mode).to_owned();
                if !properties.contains(&id) {
                    properties.push(id);
                }
            }
        };
        match &effect.keyframes {
            Keyframes::Script(keyframes) => {
                for keyframe in keyframes {
                    keyframe.block.declarations().iter().for_each(&mut add);
                }
            }
            Keyframes::Css(name) => {
                if let Some(keyframes) = cx.stylist.lookup_keyframes(name, element) {
                    for step in keyframes
                        .steps
                        .iter()
                        .chain(&keyframes.steps_with_range_name)
                    {
                        if let KeyframesStepValue::Declarations { block } = &step.value {
                            block
                                .read_with(cx.guards.author)
                                .normal_declaration_iter()
                                .for_each(&mut add);
                        }
                    }
                }
            }
            Keyframes::Transition(frames) => properties.push(frames.property.clone()),
        }
        properties
    }

    pub(crate) fn rendered_key(key: Key) -> (u32, Option<String>) {
        (key.0.get(), rendered_pseudo(key.1))
    }
}

pub(crate) fn recascade(
    cx: &Cx<'_>,
    element: ElementRef<'_>,
    pseudo: PseudoElement,
    style: &ComputedValues,
    parent: Option<&ComputedValues>,
    layout_parent: Option<&ComputedValues>,
) -> Arc<ComputedValues> {
    cascade(
        cx,
        element,
        Some(&pseudo),
        style,
        [None, None],
        (parent, layout_parent),
        RuleCascadeFlags::empty(),
    )
}

type Parents<'a> = (Option<&'a ComputedValues>, Option<&'a ComputedValues>);

struct KeyframeGroup {
    offset: f64,
    range: Option<(usize, f64)>,
    easing: TimingFunction,
    composite: Option<Composite>,
    values: Vec<(OwnedPropertyDeclarationId, AnimationValue)>,
}

struct KeyframeGroups {
    groups: Vec<KeyframeGroup>,
    ranged: Vec<KeyframeGroup>,
    animated: Vec<OwnedPropertyDeclarationId>,
}

#[allow(clippy::float_cmp, clippy::too_many_arguments)]
fn explicit_keyframe_groups(
    cx: &Cx<'_>,
    element: ElementRef<'_>,
    effect: &Effect,
    name: &Atom,
    base: &ComputedValues,
    parents: Parents<'_>,
    named: Option<&[f64; 14]>,
    custom: bool,
) -> Option<KeyframeGroups> {
    let keyframes = cx.stylist.lookup_keyframes(name, element)?;
    let pseudo = effect.target.and_then(|(_, pseudo)| pseudo);
    let guard = &cx.guards.author;
    let mut groups: Vec<KeyframeGroup> = Vec::new();
    let mut ranged: Vec<KeyframeGroup> = Vec::new();
    let mut animated: Vec<OwnedPropertyDeclarationId> = Vec::new();
    for step in keyframes
        .steps
        .iter()
        .chain(&keyframes.steps_with_range_name)
    {
        let KeyframesStepValue::Declarations { block } = &step.value else {
            continue;
        };
        let percentage = f64::from(step.start_offset.percentage.0);
        let range = range_index(step.start_offset.range_name).map(|index| (index, percentage));
        let easing = step.get_animation_timing_function(guard).map_or_else(
            || effect.css_easing.clone(),
            |easing| easing.to_computed_value_without_context(),
        );
        let composite = step.get_animation_composition(guard).map(composition);
        let declarations = block.read_with(guard);
        let values = block_values(
            cx,
            element,
            pseudo.as_ref(),
            base,
            parents,
            animatable_block(
                declarations
                    .normal_declaration_iter()
                    .filter(|declaration| {
                        custom || !matches!(declaration.id(), PropertyDeclarationId::Custom(_))
                    }),
            ),
        );
        let resolved =
            range.is_none_or(|(index, fraction)| timeline_offset(named, index, fraction).is_some());
        for (property, _) in &values {
            if resolved && !animated.contains(property) {
                animated.push(property.clone());
            }
        }
        if let Some((index, fraction)) = range {
            let mut merged = Vec::new();
            if let Some(position) = ranged.iter().position(|group| {
                group.range == range && group.easing == easing && group.composite == composite
            }) {
                merged = ranged.remove(position).values;
            }
            for (property, value) in values {
                merged.retain(|(other, _)| *other != property);
                merged.push((property, value));
            }
            ranged.push(KeyframeGroup {
                offset: timeline_offset(named, index, fraction).unwrap_or(f64::NAN),
                range,
                easing,
                composite,
                values: merged,
            });
            continue;
        }
        let index = groups
            .iter()
            .position(|group| {
                group.offset == percentage && group.easing == easing && group.composite == composite
            })
            .unwrap_or_else(|| {
                groups.push(KeyframeGroup {
                    offset: percentage,
                    range: None,
                    easing,
                    composite,
                    values: Vec::new(),
                });
                groups.len() - 1
            });
        for (property, value) in values {
            for group in groups.iter_mut().filter(|group| group.offset == percentage) {
                group.values.retain(|(other, _)| *other != property);
            }
            groups[index].values.push((property, value));
        }
    }
    Some(KeyframeGroups {
        groups,
        ranged,
        animated,
    })
}

#[allow(clippy::float_cmp)]
fn css_keyframe_groups(
    cx: &Cx<'_>,
    element: ElementRef<'_>,
    effect: &Effect,
    name: &Atom,
    base: &ComputedValues,
    parents: Parents<'_>,
    named: Option<&[f64; 14]>,
) -> Vec<KeyframeGroup> {
    let Some(KeyframeGroups {
        mut groups,
        mut ranged,
        animated,
    }) = explicit_keyframe_groups(cx, element, effect, name, base, parents, named, false)
    else {
        return Vec::new();
    };
    if animated.is_empty() && ranged.iter().all(|group| group.values.is_empty()) {
        return Vec::new();
    }
    for offset in [0.0, 1.0] {
        let reaches = |group: &KeyframeGroup| {
            if offset == 0.0 {
                group.offset <= 0.0
            } else {
                group.offset >= 1.0
            }
        };
        let missing: Vec<(OwnedPropertyDeclarationId, AnimationValue)> = animated
            .iter()
            .filter(|property| {
                !groups.iter().chain(&ranged).any(|group| {
                    reaches(group) && group.values.iter().any(|(other, _)| other == *property)
                })
            })
            .filter_map(|property| {
                AnimationValue::from_computed_values(property.as_borrowed(), base)
                    .map(|value| (property.clone(), value))
            })
            .collect();
        if missing.is_empty() {
            continue;
        }
        if let Some(group) = groups.iter_mut().find(|group| {
            group.offset == offset && group.easing == effect.css_easing && group.composite.is_none()
        }) {
            group.values.extend(missing);
            continue;
        }
        let at = groups
            .iter()
            .rposition(|group| group.offset <= offset)
            .map_or(0, |index| index + 1);
        groups.insert(
            at,
            KeyframeGroup {
                offset,
                range: None,
                easing: effect.css_easing.clone(),
                composite: Some(Composite::Replace),
                values: missing,
            },
        );
    }
    if ranged.iter().all(|group| !group.offset.is_nan()) {
        ranged.sort_by(|a, b| a.offset.total_cmp(&b.offset));
    }
    groups.extend(ranged);
    groups
}

const fn range_index(name: TimelineRangeName) -> Option<usize> {
    match name {
        TimelineRangeName::Cover => Some(0),
        TimelineRangeName::Contain => Some(1),
        TimelineRangeName::Entry => Some(2),
        TimelineRangeName::Exit => Some(3),
        TimelineRangeName::EntryCrossing => Some(4),
        TimelineRangeName::ExitCrossing => Some(5),
        TimelineRangeName::Scroll => Some(6),
        TimelineRangeName::Normal | TimelineRangeName::None => None,
    }
}

const RANGE_NAMES: [&str; 7] = [
    "cover",
    "contain",
    "entry",
    "exit",
    "entry-crossing",
    "exit-crossing",
    "scroll",
];

fn timeline_offset(named: Option<&[f64; 14]>, index: usize, fraction: f64) -> Option<f64> {
    let named = named?;
    let (start, end) = (named[index * 2], named[index * 2 + 1]);
    let offset = start + fraction * (end - start);
    offset.is_finite().then_some(offset)
}

fn serialize_value(property: &OwnedPropertyDeclarationId, value: &AnimationValue) -> String {
    let mut block = PropertyDeclarationBlock::new();
    block.push(value.uncompute(), Importance::Normal);
    let mut text = String::new();
    let _ = block.property_value_to_css(&property_id(property), &mut text);
    text
}

fn property_name(property: &OwnedPropertyDeclarationId) -> String {
    match property {
        OwnedPropertyDeclarationId::Longhand(id) => id.name().to_owned(),
        OwnedPropertyDeclarationId::Custom(name) => format!("--{name}"),
    }
}

fn property_id(property: &OwnedPropertyDeclarationId) -> PropertyId {
    match property {
        OwnedPropertyDeclarationId::Longhand(id) => PropertyId::NonCustom((*id).into()),
        OwnedPropertyDeclarationId::Custom(name) => PropertyId::Custom(name.clone()),
    }
}

pub fn parse_keyframe_block(properties: &[String], values: &[String]) -> PropertyDeclarationBlock {
    crate::styling::enable_preferences();
    let mut block = PropertyDeclarationBlock::new();
    for (name, value) in properties.iter().zip(values) {
        let Ok(id) = PropertyId::parse_enabled_for_all_content(name) else {
            continue;
        };
        let mut declarations = SourcePropertyDeclaration::default();
        if parse_one_declaration_into(
            &mut declarations,
            id,
            value,
            Origin::Author,
            &URL_DATA,
            None,
            ParsingMode::DEFAULT,
            QuirksMode::NoQuirks,
            CssRuleType::Style,
        )
        .is_err()
        {
            continue;
        }
        block.extend(declarations.drain(), Importance::Normal);
    }
    block
}

fn rules_may_animate(
    rules: &CssRules,
    guard: &style::shared_lock::SharedRwLockReadGuard<'_>,
) -> bool {
    rules.0.iter().any(|rule| match rule {
        CssRule::Keyframes(_) => true,
        CssRule::Style(rule) => {
            let rule = rule.read_with(guard);
            block_may_animate(rule.block.read_with(guard))
                || rule
                    .rules
                    .as_ref()
                    .is_some_and(|rules| rules_may_animate(rules.read_with(guard), guard))
        }
        CssRule::NestedDeclarations(rule) => {
            block_may_animate(rule.read_with(guard).block.read_with(guard))
        }
        CssRule::Media(rule) => rules_may_animate(rule.rules.read_with(guard), guard),
        CssRule::Supports(rule) => rules_may_animate(rule.rules.read_with(guard), guard),
        CssRule::Container(rule) => rules_may_animate(rule.rules.read_with(guard), guard),
        CssRule::LayerBlock(rule) => rules_may_animate(rule.rules.read_with(guard), guard),
        CssRule::Scope(rule) => rules_may_animate(rule.rules.read_with(guard), guard),
        CssRule::StartingStyle(rule) => rules_may_animate(rule.rules.read_with(guard), guard),
        CssRule::Document(rule) => rules_may_animate(rule.rules.read_with(guard), guard),
        _ => false,
    })
}

fn block_may_animate(block: &PropertyDeclarationBlock) -> bool {
    block.declarations().iter().any(|declaration| {
        let name = declaration.id().name();
        name.starts_with("animation") || name.starts_with("transition")
    })
}

pub struct AnimationChange {
    pub kind: u32,
    pub id: u32,
    pub effect: u32,
    pub element: u32,
    pub pseudo: Option<String>,
    pub name: String,
    pub paused: bool,
    pub values: Vec<String>,
}

pub struct KeyframeInput {
    pub offset: f64,
    pub range: String,
    pub range_offset: f64,
    pub easing: String,
    pub composite: u32,
    pub properties: Vec<String>,
    pub values: Vec<String>,
}

pub struct KeyframeOutput {
    pub offset: f64,
    pub range: String,
    pub range_offset: f64,
    pub easing: String,
    pub composite: u32,
    pub properties: Vec<String>,
    pub values: Vec<String>,
}

#[allow(clippy::cast_possible_truncation, clippy::cast_sign_loss)]
const fn fill_from(value: f64) -> Fill {
    match value as u8 {
        0 => Fill::None,
        1 => Fill::Forwards,
        2 => Fill::Backwards,
        3 => Fill::Both,
        _ => Fill::Auto,
    }
}

#[allow(clippy::cast_possible_truncation, clippy::cast_sign_loss)]
const fn direction_from(value: f64) -> Direction {
    match value as u8 {
        1 => Direction::Reverse,
        2 => Direction::Alternate,
        3 => Direction::AlternateReverse,
        _ => Direction::Normal,
    }
}

const fn composite_from(value: u32) -> Option<Composite> {
    match value {
        0 => Some(Composite::Replace),
        1 => Some(Composite::Add),
        2 => Some(Composite::Accumulate),
        _ => None,
    }
}

const fn nullable(value: f64) -> Option<f64> {
    if value.is_nan() { None } else { Some(value) }
}

impl Tree {
    fn animation_target(&self, id: u32) -> Option<NodeId> {
        self.effect_target(self.animations.records.get(&id)?.effect?)
            .map(|(node, _)| node)
    }

    fn touch_target(&self, target: Option<NodeId>) {
        if let Some(target) = target {
            self.store.bump_attribute_version(target);
        }
    }

    pub fn animation_create(&mut self) -> u32 {
        self.animations.create_animation()
    }

    pub fn animation_set_effect(&mut self, id: u32, effect: Option<u32>) {
        let previous = self.animation_target(id);
        if self.animations.set_animation_effect(id, effect) {
            self.touch_target(previous);
            self.touch_target(self.animation_target(id));
        }
    }

    pub fn animation_set_timeline(
        &mut self,
        id: u32,
        document: Option<NodeId>,
        timeline: u32,
        origin: f64,
        range: [f64; 2],
    ) {
        let range = (!range[0].is_nan() && !range[1].is_nan()).then_some((range[0], range[1]));
        let changed = self.animations.set_animation_timeline(
            id,
            document,
            (timeline != 0).then_some((timeline, origin)),
            range,
        );
        if changed {
            self.touch_target(self.animation_target(id));
        }
    }

    #[allow(clippy::cast_possible_truncation, clippy::cast_possible_wrap)]
    pub fn animation_css_index(&self, id: u32) -> i32 {
        match self
            .animations
            .records
            .get(&id)
            .map(|animation| &animation.kind)
        {
            Some(Kind::Animation { index, .. }) => *index as i32,
            Some(Kind::Transition { generation, .. }) => *generation as i32,
            _ => -1,
        }
    }

    pub fn animation_set_named_ranges(&mut self, id: u32, values: &[f64]) {
        if self.animations.set_animation_named_ranges(id, values) {
            self.touch_target(self.animation_target(id));
        }
    }

    pub fn animation_set_removed(&mut self, id: u32, removed: bool) {
        if self.animations.set_animation_removed(id, removed) {
            self.touch_target(self.animation_target(id));
        }
    }

    pub fn effect_set_iteration_composite(&mut self, id: u32, accumulate: bool) {
        if let Some(effect) = self.animations.effect_mut(id) {
            effect.accumulate = accumulate;
        }
        self.touch_target(self.effect_target(id).map(|(node, _)| node));
    }

    pub fn animation_set_timing(&mut self, id: u32, start: f64, hold: f64, rate: f64) {
        if self
            .animations
            .set_animation_timing(id, nullable(start), nullable(hold), rate)
        {
            self.touch_target(self.animation_target(id));
        }
    }

    pub fn animation_disown(&mut self, id: u32) {
        self.animations.disown(id);
        self.touch_target(self.animation_target(id));
    }

    pub fn animation_drop(&mut self, id: u32) {
        self.animations.drop_animation(id);
    }

    pub fn effect_create(&mut self) -> u32 {
        self.animations.create_effect()
    }

    pub fn effect_drop(&mut self, id: u32) {
        self.animations.drop_effect(id);
    }

    pub fn effect_set_target(&mut self, id: u32, element: Option<NodeId>, pseudo: Option<&str>) {
        let pseudo = pseudo.and_then(crate::styling::parse_pseudo);
        let target = element
            .filter(|&element| self.element(element).is_some())
            .map(|element| (element, pseudo));
        let previous = self.effect_target(id).map(|(node, _)| node);
        if self.animations.set_effect_target(id, target) {
            self.touch_target(previous);
            self.touch_target(target.map(|(node, _)| node));
        }
    }

    pub fn effect_set_timing(&mut self, id: u32, values: &[f64], easing: &str, overridden: u32) {
        let Some((function, text)) = parse_easing(easing) else {
            return;
        };
        let Some(effect) = self.animations.effect_mut(id) else {
            return;
        };
        let [
            delay,
            end_delay,
            fill,
            iteration_start,
            iterations,
            duration,
            direction,
        ] = values
        else {
            return;
        };
        effect.timing = Timing {
            delay: *delay,
            end_delay: *end_delay,
            fill: fill_from(*fill),
            iteration_start: *iteration_start,
            iterations: *iterations,
            duration: *duration,
            direction: direction_from(*direction),
            easing: function,
            easing_text: text,
        };
        effect.overridden |= overridden;
        self.touch_target(self.effect_target(id).map(|(node, _)| node));
    }

    pub fn effect_timing(&self, id: u32) -> Option<(Vec<f64>, String)> {
        let timing = &self.animations.effect(id)?.timing;
        Some((
            vec![
                timing.delay,
                timing.end_delay,
                f64::from(timing.fill as u8),
                timing.iteration_start,
                timing.iterations,
                timing.duration,
                f64::from(timing.direction as u8),
            ],
            timing.easing_text.clone(),
        ))
    }

    pub fn effect_computed_timing(
        &self,
        id: u32,
        local: f64,
        rate: f64,
        length: f64,
        inclusive: bool,
    ) -> Vec<f64> {
        let Some((timing, specified)) =
            self.animations
                .computed(id, nullable(local), rate, nullable(length), inclusive)
        else {
            return Vec::new();
        };
        vec![
            timing.end_time,
            timing.active_duration,
            timing.active_time.unwrap_or(f64::NAN),
            timing.progress.unwrap_or(f64::NAN),
            timing.iteration.unwrap_or(f64::NAN),
            f64::from(timing.phase as u8),
            specified.duration,
            specified.delay,
            specified.end_delay,
        ]
    }

    pub fn effect_set_composite(&mut self, id: u32, composite: u32) {
        if let Some(effect) = self.animations.effect_mut(id) {
            effect.composite = composite_from(composite).unwrap_or(Composite::Replace);
        }
        self.touch_target(self.effect_target(id).map(|(node, _)| node));
    }

    pub fn effect_set_keyframes(&mut self, id: u32, keyframes: Vec<KeyframeInput>) {
        let frames = keyframes
            .into_iter()
            .map(|keyframe| Keyframe {
                offset: keyframe.offset,
                range: RANGE_NAMES
                    .iter()
                    .position(|name| *name == keyframe.range)
                    .map(|index| (index, keyframe.range_offset / 100.0)),
                easing: parse_easing(&keyframe.easing).map_or_else(linear, |(easing, _)| easing),
                composite: composite_from(keyframe.composite),
                block: parse_keyframe_block(&keyframe.properties, &keyframe.values),
            })
            .collect();
        if let Some(effect) = self.animations.effect_mut(id) {
            effect.keyframes = Keyframes::Script(frames);
        }
        self.touch_target(self.effect_target(id).map(|(node, _)| node));
    }

    pub fn effect_keyframes(&mut self, id: u32) -> Vec<KeyframeOutput> {
        let css = matches!(
            self.animations.effect(id).map(|effect| &effect.keyframes),
            Some(Keyframes::Css(_))
        );
        let texts = match self.effect_target(id) {
            Some(key) if css => self
                .with_target(key, |animations, cx, target, base, parents| {
                    animations.keyframe_texts(Some((cx, target, base, parents)), id)
                })
                .unwrap_or_default(),
            _ => self.animations.keyframe_texts(None, id),
        };
        texts
            .into_iter()
            .map(|(offset, range, easing, composite, values)| {
                let (properties, values) = values.into_iter().unzip();
                KeyframeOutput {
                    offset,
                    range: range
                        .map_or_else(String::new, |(index, _)| RANGE_NAMES[index].to_owned()),
                    range_offset: range.map_or(f64::NAN, |(_, fraction)| fraction * 100.0),
                    easing,
                    composite: composite.map_or(3, |composite| composite as u32),
                    properties,
                    values,
                }
            })
            .collect()
    }

    pub fn take_animation_changes(&mut self) -> Vec<AnimationChange> {
        std::mem::take(&mut self.animations.changes)
            .into_iter()
            .map(|change| match change {
                Change::Animation {
                    id,
                    effect,
                    key,
                    name,
                    paused,
                } => {
                    let (element, pseudo) = Animations::rendered_key(key);
                    AnimationChange {
                        kind: 0,
                        id,
                        effect,
                        element,
                        pseudo,
                        name,
                        paused,
                        values: Vec::new(),
                    }
                }
                Change::Transition {
                    id,
                    effect,
                    key,
                    property,
                } => {
                    let (element, pseudo) = Animations::rendered_key(key);
                    AnimationChange {
                        kind: 1,
                        id,
                        effect,
                        element,
                        pseudo,
                        name: property,
                        paused: false,
                        values: Vec::new(),
                    }
                }
                Change::PlayState { id, paused } => AnimationChange {
                    kind: 2,
                    id,
                    effect: 0,
                    element: 0,
                    pseudo: None,
                    name: String::new(),
                    paused,
                    values: Vec::new(),
                },
                Change::Cancel { id } => AnimationChange {
                    kind: 3,
                    id,
                    effect: 0,
                    element: 0,
                    pseudo: None,
                    name: String::new(),
                    paused: false,
                    values: Vec::new(),
                },
                Change::Timeline { id, values } => AnimationChange {
                    kind: 4,
                    id,
                    effect: 0,
                    element: 0,
                    pseudo: None,
                    name: String::new(),
                    paused: false,
                    values: values.into(),
                },
            })
            .collect()
    }

    pub fn has_animation_changes(&self) -> bool {
        !self.animations.changes.is_empty()
    }

    pub fn set_timeline_time(&mut self, timeline: u32, time: f64) {
        for target in self.animations.set_timeline_time(timeline, nullable(time)) {
            self.touch_target(Some(target));
        }
    }

    pub fn note_may_animate(&mut self, document: NodeId) {
        self.animations.documents.insert(document);
    }

    pub fn flush_animations(&mut self, document: NodeId) {
        let Some(root) = self.document_element(document) else {
            return;
        };
        let resolved = self.resolve_tree(root, Store::layout_children);
        let containers = resolved.iter().any(|(_, style)| {
            style.flags.intersects(
                ComputedValueFlags::SELF_OR_ANCESTOR_HAS_SIZE_CONTAINER_TYPE
                    | ComputedValueFlags::SELF_OR_ANCESTOR_HAS_SCROLL_STATE_CONTAINER_TYPE,
            )
        });
        for (node, _) in resolved {
            self.generated_styles(node);
        }
        if containers {
            self.settle_containers(document);
        }
        for node in self.animations.style_owners() {
            if self.owner_document(node) == document {
                self.is_being_rendered(node);
            }
        }
    }

    fn with_target<R>(
        &mut self,
        (element, pseudo): Key,
        run: impl FnOnce(&Animations, &Cx<'_>, ElementRef<'_>, &ComputedValues, Parents<'_>) -> R,
    ) -> Option<R> {
        let document = self.owner_document(element);
        let primary = self.computed_style(element)?;
        let style = match pseudo {
            Some(pseudo) => self.computed_pseudo_style(element, &pseudo)?,
            None => primary.clone(),
        };
        let parent = match pseudo {
            Some(_) => Some(primary),
            None => self
                .inheritance_parent(element)
                .and_then(|parent| self.resolve(parent, false)),
        };
        let stylist = self.stylist(document)?;
        let author = self.store.style_lock.read();
        let ua = crate::styling::user_agent_guard();
        let guards = StylesheetGuards {
            author: &author,
            ua_or_user: &ua,
        };
        let cx = Cx {
            stylist,
            guards: &guards,
            lock: &self.store.style_lock,
            document,
        };
        let target = ElementRef::new(&self.store, element)?;
        style::thread_state::enter(style::thread_state::ThreadState::LAYOUT);
        let parents = (parent.as_deref(), parent.as_deref());
        let base = cascade(
            &cx,
            target,
            pseudo.as_ref(),
            &style,
            [None, None],
            parents,
            RuleCascadeFlags::empty(),
        );
        let result = run(&self.animations, &cx, target, &base, parents);
        style::thread_state::exit(style::thread_state::ThreadState::LAYOUT);
        Some(result)
    }

    fn effect_target(&self, effect: u32) -> Option<Key> {
        self.animations.effect(effect)?.target
    }

    pub fn animation_commit_values(&mut self, id: u32) -> Option<Vec<(String, String)>> {
        let key = self
            .animations
            .records
            .get(&id)
            .and_then(|animation| self.effect_target(animation.effect?))?;
        if !self.is_being_rendered(key.0) {
            return None;
        }
        self.with_target(key, |animations, cx, target, base, parents| {
            animations.commit_values(cx, target, id, base, parents)
        })
    }

    pub fn effect_target_properties(&mut self, effect: u32) -> Vec<String> {
        let Some(key) = self.effect_target(effect) else {
            return Vec::new();
        };
        self.with_target(key, |animations, cx, target, base, _| {
            animations
                .target_properties(cx, target, effect, base)
                .iter()
                .map(property_name)
                .collect()
        })
        .unwrap_or_default()
    }

    pub fn may_animate(&mut self, document: NodeId) -> bool {
        if self.animations.has_document(document) {
            return true;
        }
        if self.animated_sheets.0 != self.sheets_version {
            let guard = self.store.style_lock.read();
            let documents: HashSet<NodeId> = self
                .sheets
                .values()
                .filter(|record| {
                    rules_may_animate(
                        record
                            .sheet
                            .0
                            .contents
                            .read_with(&guard)
                            .rules
                            .read_with(&guard),
                        &guard,
                    )
                })
                .map(|record| record.document)
                .collect();
            drop(guard);
            self.animated_sheets = (self.sheets_version, documents);
        }
        self.animated_sheets.1.contains(&document)
    }
}
