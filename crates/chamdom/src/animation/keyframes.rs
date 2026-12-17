use std::collections::HashMap;
use std::rc::Rc;

use selectors::matching::QuirksMode;
use style::Atom;
use style::context::{CascadeInputs, TreeCountingCaches};
use style::properties::animated_properties::{AnimationValue, AnimationValueMap};
use style::properties::{
    ComputedValues, FirstLineReparenting, Importance, LonghandId, OwnedPropertyDeclarationId,
    PropertyDeclaration, PropertyDeclarationBlock, PropertyDeclarationId, PropertyId,
    SourcePropertyDeclaration, parse_one_declaration_into,
};
use style::rule_cache::RuleCacheConditions;
use style::rule_tree::{CascadeLevel, CascadeOrigin, RuleCascadeFlags};
use style::selector_parser::PseudoElement;
use style::servo_arc::Arc;
use style::shared_lock::Locked;
use style::stylesheets::keyframes_rule::KeyframesStepValue;
use style::stylesheets::layer_rule::LayerOrder;
use style::stylesheets::{CssRule, CssRuleType, CssRules, Origin};
use style::values::animated::{Animate, Procedure};
use style::values::computed::TimingFunction;
use style::values::generics::easing::BeforeFlag;
use style::values::specified::animation::TimelineRangeName;
use style::values::specified::position::PositionTryFallbacksTryTactic;
use style_traits::{ParsingMode, ToCss};

use super::timing::{accumulation, interval};
use super::{
    Animations, Composite, Cx, EPSILON, Effect, Frame, FrameCache, Key, KeyframeText, Keyframes,
    PropertyTrack, composition, linear,
};
use crate::select::{ElementRef, URL_DATA};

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

pub(super) fn interpolate(
    from: &AnimationValue,
    to: &AnimationValue,
    progress: f64,
) -> AnimationValue {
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
fn build_tracks(frames: &[Frame]) -> Rc<[PropertyTrack]> {
    let mut index_by_property: HashMap<OwnedPropertyDeclarationId, usize> = HashMap::new();
    let mut tracks: Vec<PropertyTrack> = Vec::new();
    for frame in frames {
        for (property, value) in &frame.values {
            let track_index = if let Some(&index) = index_by_property.get(property) {
                index
            } else {
                let index = tracks.len();
                index_by_property.insert(property.clone(), index);
                tracks.push(PropertyTrack {
                    property: property.clone(),
                    offsets: Vec::new(),
                    steps: Vec::new(),
                });
                index
            };
            let track = &mut tracks[track_index];
            track.offsets.push(frame.offset);
            track
                .steps
                .push((frame.easing.clone(), frame.composite, Some(value.clone())));
        }
    }
    let linear_fn = linear();
    for track in &mut tracks {
        if !track.offsets.iter().any(|&offset| offset <= 0.0) {
            track.offsets.insert(0, 0.0);
            track
                .steps
                .insert(0, (linear_fn.clone(), Composite::Add, None));
        }
        if !track.offsets.iter().any(|&offset| offset >= 1.0) {
            track.offsets.push(1.0);
            track.steps.push((linear_fn.clone(), Composite::Add, None));
        }
    }
    tracks.into()
}

fn apply_tracks(
    tracks: &[PropertyTrack],
    progress: f64,
    iteration: u64,
    base: &ComputedValues,
    map: &mut AnimationValueMap,
) {
    for track in tracks {
        let Some(underlying) = map
            .get(&track.property)
            .cloned()
            .or_else(|| AnimationValue::from_computed_values(track.property.as_borrowed(), base))
        else {
            continue;
        };
        let composited = |index: usize| -> AnimationValue {
            let (_, composite, ref value) = track.steps[index];
            value.as_ref().map_or_else(
                || underlying.clone(),
                |value| composite_value(&underlying, value, composite),
            )
        };
        let last = (iteration > 0).then(|| composited(track.steps.len() - 1));
        let value_at = |index: usize| -> AnimationValue {
            let value = composited(index);
            match &last {
                Some(last) => last
                    .animate(&value, Procedure::Accumulate { count: iteration })
                    .unwrap_or(value),
                None => value,
            }
        };
        let value = match interval(&track.offsets, progress) {
            (start, Some(end)) => {
                let distance =
                    (progress - track.offsets[start]) / (track.offsets[end] - track.offsets[start]);
                let eased =
                    track.steps[start]
                        .0
                        .calculate_output(distance, BeforeFlag::Unset, EPSILON);
                interpolate(&value_at(start), &value_at(end), eased)
            }
            (only, None) => value_at(only),
        };
        map.insert(track.property.clone(), value);
    }
}

pub(super) fn cascade(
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

impl Animations {
    pub(super) fn effect_values(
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
            let tracks = self.cached_tracks(
                cx,
                element,
                effect_id,
                effect,
                base,
                parents,
                animation.named.as_deref(),
            );
            apply_tracks(
                &tracks,
                progress,
                accumulation(effect, &timing),
                base,
                &mut map,
            );
        }
        (!map.is_empty()).then(|| PropertyDeclarationBlock::from_animation_value_map(&map))
    }

    #[allow(clippy::too_many_arguments)]
    fn cached_tracks(
        &self,
        cx: &Cx<'_>,
        element: ElementRef<'_>,
        id: u32,
        effect: &Effect,
        base: &Arc<ComputedValues>,
        parents: (Option<&ComputedValues>, Option<&ComputedValues>),
        named: Option<&[f64; 14]>,
    ) -> Rc<[PropertyTrack]> {
        let pseudo = effect.target.and_then(|(_, pseudo)| pseudo);
        if matches!(effect.keyframes, Keyframes::Transition(_)) {
            let frames = Self::frames(cx, element, pseudo.as_ref(), effect, base, parents, named);
            return build_tracks(&frames);
        }
        let composite = [effect.composite, effect.css_composite];
        if let Some(cached) = self.frames.borrow().get(&id)
            && Arc::ptr_eq(&cached.base, base)
            && cached.named.as_ref() == named
            && cached.easing == effect.css_easing
            && cached.composite == composite
        {
            return cached.tracks.clone();
        }
        let frames = Self::frames(cx, element, pseudo.as_ref(), effect, base, parents, named);
        let tracks = build_tracks(&frames);
        self.frames.borrow_mut().insert(
            id,
            FrameCache {
                base: base.clone(),
                named: named.copied(),
                easing: effect.css_easing.clone(),
                composite,
                tracks: tracks.clone(),
            },
        );
        tracks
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
                let tracks = build_tracks(&frames);
                apply_tracks(
                    &tracks,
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

pub(super) type Parents<'a> = (Option<&'a ComputedValues>, Option<&'a ComputedValues>);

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

pub(super) const RANGE_NAMES: [&str; 7] = [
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

pub(super) fn property_name(property: &OwnedPropertyDeclarationId) -> String {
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

pub(super) fn rules_may_animate(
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
