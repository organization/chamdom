use std::collections::HashSet;

use style::computed_value_flags::ComputedValueFlags;
use style::properties::ComputedValues;
use style::rule_tree::RuleCascadeFlags;
use style::shared_lock::StylesheetGuards;

use super::keyframes::{
    Parents, RANGE_NAMES, cascade, parse_keyframe_block, property_name, rules_may_animate,
};
use super::timing::parse_easing;
use super::{
    Animations, Change, Composite, Cx, Direction, Fill, Key, Keyframe, Keyframes, Kind, Timing,
    linear,
};
use crate::select::ElementRef;
use crate::tree::{NodeId, Store, Tree};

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
