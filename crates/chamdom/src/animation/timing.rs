use cssparser::Parser;
use style::parser::Parse;
use style::stylesheets::CssRuleType;
use style::values::computed::TimingFunction;
use style::values::generics::easing::BeforeFlag;
use style::values::specified::TimingFunction as SpecifiedTimingFunction;
use style_traits::ToCss;

use super::{
    Animation, Animations, ComputedTiming, Direction, EPSILON, Effect, Fill, Phase, Timing,
    parser_context,
};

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

#[allow(clippy::float_cmp)]
pub(super) fn interval(offsets: &[f64], progress: f64) -> (usize, Option<usize>) {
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
pub(super) fn accumulation(effect: &Effect, timing: &ComputedTiming) -> u64 {
    match timing.iteration {
        Some(iteration) if effect.accumulate && iteration.is_finite() && iteration > 0.0 => {
            iteration as u64
        }
        _ => 0,
    }
}

impl Animations {
    pub(super) fn current_time(&self, animation: &Animation) -> Option<f64> {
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

    pub(super) fn sample(
        &self,
        animation: &Animation,
        effect: &Effect,
        inclusive: bool,
    ) -> ComputedTiming {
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
}
