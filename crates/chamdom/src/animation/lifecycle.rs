use std::collections::{HashMap, HashSet};

use style::Atom;
use style::dom::TNode;
use style::properties::animated_properties::AnimationValue;
use style::properties::longhands::animation_direction::computed_value::single_value::T as AnimationDirection;
use style::properties::longhands::animation_fill_mode::computed_value::single_value::T as AnimationFillMode;
use style::properties::longhands::animation_play_state::computed_value::single_value::T as AnimationPlayState;
use style::properties::{ComputedValues, OwnedPropertyDeclarationId, PropertyDeclarationId};
use style::rule_tree::{RuleCascadeFlags, RuleTree};
use style::selector_parser::PseudoElement;
use style::servo_arc::Arc;
use style::values::specified::TransitionBehavior;
use style_traits::ToCss;

use super::keyframes::{cascade, interpolate, property_name};
use super::{
    Animation, Animations, Change, Cx, Direction, Fill, Key, Keyframes, Kind, OVERRIDE_DELAY,
    OVERRIDE_DIRECTION, OVERRIDE_DURATION, OVERRIDE_FILL, OVERRIDE_ITERATIONS, Phase,
    TransitionFrames, composition,
};
use crate::select::ElementRef;

impl Animations {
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
        let mut running_map: HashMap<OwnedPropertyDeclarationId, u32> =
            HashMap::with_capacity(running.len());
        for &id in &running {
            if let Kind::Transition { property, .. } = &self.records[&id].kind {
                running_map.insert(property.clone(), id);
            }
        }
        let mut completed: HashMap<OwnedPropertyDeclarationId, AnimationValue> =
            completed.into_iter().collect();
        let mut cancelled: HashSet<u32> = HashSet::new();
        let mut added: Vec<u32> = Vec::new();
        let mut matched: HashSet<OwnedPropertyDeclarationId> = HashSet::new();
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
                if !matched.insert(property.clone()) {
                    continue;
                }
                started |= self.consider_transition(
                    cx,
                    key,
                    &property,
                    transition.index,
                    &before,
                    after,
                    &mut running_map,
                    &mut cancelled,
                    &mut added,
                    &mut completed,
                    generation,
                );
            }
            if started {
                self.generation = generation;
            }
        }
        running.retain(|&id| {
            if cancelled.contains(&id) {
                return false;
            }
            let keep = matches!(&self.records[&id].kind, Kind::Transition { property, .. } if matched.contains(property));
            if !keep {
                self.cancel_by_style(id);
            }
            keep
        });
        running.extend(added);
        completed.retain(|property, _| matched.contains(property));
        if !running.is_empty() {
            self.transitions.insert(key, running);
        }
        if !completed.is_empty() {
            self.completed.insert(key, completed.into_iter().collect());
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
        running_map: &mut HashMap<OwnedPropertyDeclarationId, u32>,
        cancelled: &mut HashSet<u32>,
        added: &mut Vec<u32>,
        completed: &mut HashMap<OwnedPropertyDeclarationId, AnimationValue>,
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
        let existing = running_map.get(property).copied();
        let finished_matches_to = completed.get(property).map(|value| value == &to);
        if existing.is_none()
            && from != to
            && transitionable
            && finished_matches_to != Some(true)
            && combined > 0.0
        {
            if finished_matches_to.is_some() {
                completed.remove(property);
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
            running_map.insert(property.clone(), id);
            added.push(id);
            return true;
        }
        if finished_matches_to == Some(false) {
            completed.remove(property);
        }
        let Some(old) = existing else {
            return false;
        };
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
        running_map.remove(property);
        cancelled.insert(old);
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
            running_map.insert(property.clone(), id);
            added.push(id);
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
        running_map.insert(property.clone(), id);
        added.push(id);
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
}
