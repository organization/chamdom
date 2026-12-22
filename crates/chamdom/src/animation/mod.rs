mod api;
mod keyframes;
mod lifecycle;
mod timing;

pub use api::{AnimationChange, KeyframeInput, KeyframeOutput};
pub use keyframes::animatable_property;
pub(crate) use keyframes::recascade;
pub use timing::parse_easing;

use rustc_hash::FxHashSet;
use std::borrow::Cow;
use std::cell::RefCell;
use std::collections::{HashMap, HashSet};
use std::rc::Rc;

use selectors::matching::QuirksMode;
use style::Atom;
use style::parser::ParserContext;
use style::properties::animated_properties::AnimationValue;
use style::properties::longhands::animation_composition::computed_value::single_value::T as AnimationComposition;
use style::properties::{ComputedValues, OwnedPropertyDeclarationId, PropertyDeclarationBlock};
use style::selector_parser::PseudoElement;
use style::servo_arc::Arc;
use style::shared_lock::{SharedRwLock, StylesheetGuards};
use style::stylesheets::{CssRuleType, Origin};
use style::stylist::Stylist;
use style::substitution::AttrTaint;
use style::values::computed::TimingFunction;
use style::values::generics::easing::TimingKeyword;
use style_traits::ParsingMode;

use self::keyframes::property_name;
use crate::select::URL_DATA;
use crate::tree::NodeId;

pub(crate) type Key = (NodeId, Option<PseudoElement>);

type KeyframeText = (
    f64,
    Option<(usize, f64)>,
    String,
    Option<Composite>,
    Vec<(String, String)>,
);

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

pub(super) struct PropertyTrack {
    property: OwnedPropertyDeclarationId,
    offsets: Vec<f64>,
    steps: Vec<(TimingFunction, Composite, Option<AnimationValue>)>,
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
    tracks: Rc<[PropertyTrack]>,
}

pub const OVERRIDE_DELAY: u32 = 1;

pub const OVERRIDE_FILL: u32 = 1 << 2;

pub const OVERRIDE_ITERATIONS: u32 = 1 << 4;

pub const OVERRIDE_DURATION: u32 = 1 << 5;

pub const OVERRIDE_DIRECTION: u32 = 1 << 6;

#[derive(Default)]
pub struct BeforeChangeEntry {
    primary: Option<Arc<ComputedValues>>,
    pseudos: Option<Vec<(PseudoElement, Arc<ComputedValues>)>>,
}

impl BeforeChangeEntry {
    fn is_empty(&self) -> bool {
        self.primary.is_none() && self.pseudos.as_ref().is_none_or(Vec::is_empty)
    }
}

#[derive(Default)]
pub struct BeforeChange(HashMap<NodeId, BeforeChangeEntry>);

impl BeforeChange {
    pub(crate) fn insert(&mut self, (node, pseudo): Key, style: Arc<ComputedValues>) {
        let entry = self.0.entry(node).or_default();
        match pseudo {
            None => entry.primary = Some(style),
            Some(pseudo) => {
                let list = entry.pseudos.get_or_insert_with(Vec::new);
                match list.iter_mut().find(|(other, _)| *other == pseudo) {
                    Some(slot) => slot.1 = style,
                    None => list.push((pseudo, style)),
                }
            }
        }
    }

    fn get(&self, (node, pseudo): &Key) -> Option<&Arc<ComputedValues>> {
        let entry = self.0.get(node)?;
        match pseudo {
            None => entry.primary.as_ref(),
            Some(pseudo) => entry
                .pseudos
                .as_ref()?
                .iter()
                .find(|(other, _)| other == pseudo)
                .map(|(_, style)| style),
        }
    }

    fn remove(&mut self, (node, pseudo): &Key) {
        if let Some(entry) = self.0.get_mut(node) {
            match pseudo {
                None => entry.primary = None,
                Some(pseudo) => {
                    if let Some(list) = &mut entry.pseudos {
                        list.retain(|(other, _)| other != pseudo);
                    }
                }
            }
            if entry.is_empty() {
                self.0.remove(node);
            }
        }
    }

    fn forget(&mut self, nodes: &FxHashSet<NodeId>) {
        if self.0.is_empty() {
            return;
        }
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

    pub fn has_document(&self, document: NodeId) -> bool {
        self.documents.contains(&document)
    }

    pub fn forget_nodes(&mut self, released: &FxHashSet<NodeId>) {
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
        if !self.after_change.is_empty() {
            if released.len() < self.after_change.len() {
                for node in released {
                    self.after_change.remove(node);
                }
            } else {
                self.after_change.retain(|node, _| !released.contains(node));
            }
        }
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
            if !list.is_empty() {
                list.retain(|(node, _), _| !released.contains(node));
            }
        }
        for animation in self.records.values_mut() {
            if animation
                .owner
                .is_some_and(|(node, _)| released.contains(&node))
            {
                animation.owner = None;
            }
        }
        if !self.documents.is_empty() {
            self.documents.retain(|node| !released.contains(node));
        }
        if !self.timelines.is_empty() {
            self.timelines
                .retain(|key, _| NodeId::new(*key).is_none_or(|node| !released.contains(&node)));
        }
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

    pub fn is_empty(&self) -> bool {
        self.changes.is_empty()
            && self.before_change.0.is_empty()
            && self.after_change.is_empty()
            && self.completed.is_empty()
            && self.effects.is_empty()
            && self.css.is_empty()
            && self.transitions.is_empty()
            && self.records.is_empty()
            && self.documents.is_empty()
            && self.timelines.is_empty()
    }

    pub fn has_style_state(&self) -> bool {
        !self.before_change.0.is_empty()
            || !self.after_change.is_empty()
            || !self.completed.is_empty()
            || !self.css.is_empty()
            || !self.transitions.is_empty()
    }

    pub fn has_node_state(&self, node: NodeId) -> bool {
        self.before_change.0.contains_key(&node)
            || self.after_change.contains_key(&node)
            || [
                None,
                Some(PseudoElement::Before),
                Some(PseudoElement::After),
            ]
            .into_iter()
            .any(|pseudo| {
                let key = (node, pseudo);
                self.completed.contains_key(&key)
                    || self.css.contains_key(&key)
                    || self.transitions.contains_key(&key)
            })
    }

    pub fn disconnect_slice(&mut self, nodes: &[NodeId]) {
        if nodes.is_empty() {
            return;
        }
        let set: FxHashSet<NodeId> = nodes.iter().copied().collect();
        self.disconnect(&set);
    }

    pub fn disconnect(&mut self, nodes: &FxHashSet<NodeId>) {
        self.before_change.forget(nodes);
        if !self.after_change.is_empty() {
            if nodes.len() < self.after_change.len() {
                for node in nodes {
                    self.after_change.remove(node);
                }
            } else {
                self.after_change.retain(|node, _| !nodes.contains(node));
            }
        }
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

    pub(crate) fn rendered_key(key: Key) -> (u32, Option<String>) {
        (key.0.get(), rendered_pseudo(key.1))
    }
}
