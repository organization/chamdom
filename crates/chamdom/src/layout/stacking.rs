use style::computed_values::isolation::T as Isolation;
use style::computed_values::mix_blend_mode::T as MixBlendMode;
use style::computed_values::position::T as Position;
use style::properties::ComputedValues;
use style::values::computed::{Image, Perspective};
use style::values::generics::basic_shape::GenericClipPath;
use style::values::generics::position::GenericZIndex;
use style::values::specified::box_::{Contain, WillChangeBits};
use stylo_taffy::TaffyStyloStyle;
use taffy::{CoreStyle, Overflow, Point};

use super::{DocumentLayout, Kind, box_transform};
use crate::tree::{NodeId, Tree};

fn z_index(style: &ComputedValues) -> Option<i32> {
    match style.get_position().z_index {
        GenericZIndex::Integer(value) => Some(value),
        GenericZIndex::Auto => None,
    }
}

fn creates_stacking_context(layout: &DocumentLayout, index: usize) -> bool {
    let item = &layout.boxes[index];
    let style = &*item.style;
    let box_style = style.get_box();
    let effects = style.get_effects();
    let grid_or_flex_item = !item.out_of_flow
        && item
            .parent
            .is_some_and(|parent| matches!(layout.boxes[parent].kind, Kind::Flex | Kind::Grid));
    (z_index(style).is_some() && (box_style.position != Position::Static || grid_or_flex_item))
        || matches!(box_style.position, Position::Fixed | Position::Sticky)
        || effects.opacity < 1.0
        || box_transform(item).is_some()
        || box_style.perspective != Perspective::None
        || !effects.filter.0.is_empty()
        || !effects.backdrop_filter.0.is_empty()
        || effects.mix_blend_mode != MixBlendMode::Normal
        || box_style.isolation == Isolation::Isolate
        || !matches!(style.get_svg().clip_path, GenericClipPath::None)
        || style
            .get_svg()
            .mask_image
            .0
            .iter()
            .any(|image| !matches!(image, Image::None))
        || box_style
            .contain
            .intersects(Contain::PAINT | Contain::LAYOUT)
        || box_style.container_type.is_size_container_type()
        || box_style.will_change.bits.intersects(
            WillChangeBits::STACKING_CONTEXT_UNCONDITIONAL
                | WillChangeBits::TRANSFORM
                | WillChangeBits::OPACITY
                | WillChangeBits::PERSPECTIVE,
        )
}

pub(super) struct StackingOrder<T> {
    pub(super) nested: Vec<(usize, T)>,
    pub(super) negative: Vec<(usize, T)>,
    pub(super) flows: Vec<Vec<(usize, T)>>,
    pub(super) positioned: Vec<(usize, T, Option<usize>)>,
    pub(super) positive: Vec<(usize, T)>,
}

pub(super) fn stacking_order<T>(
    layout: &DocumentLayout,
    children: Vec<(usize, T)>,
    mut descend: impl FnMut(usize, &T) -> Vec<(usize, T)>,
) -> StackingOrder<T> {
    let mut order = StackingOrder {
        nested: Vec::new(),
        negative: Vec::new(),
        flows: vec![Vec::new()],
        positioned: Vec::new(),
        positive: Vec::new(),
    };
    let mut layered = Vec::new();
    let mut stack: Vec<(usize, T, usize)> = children
        .into_iter()
        .rev()
        .map(|(index, value)| (index, value, 0))
        .collect();
    while let Some((index, value, owner)) = stack.pop() {
        let item = &layout.boxes[index];
        if item.drawable.is_root() {
            order.nested.push((index, value));
            continue;
        }
        if creates_stacking_context(layout, index) {
            match z_index(&item.style).unwrap_or(0) {
                0 => order.positioned.push((index, value, None)),
                z => layered.push((z, (index, value))),
            }
            continue;
        }
        let nested = descend(index, &value);
        let owner = if item.style.get_box().position == Position::Static {
            order.flows[owner].push((index, value));
            owner
        } else {
            order.flows.push(Vec::new());
            let flow = order.flows.len() - 1;
            order.positioned.push((index, value, Some(flow)));
            flow
        };
        stack.extend(
            nested
                .into_iter()
                .rev()
                .map(|(index, value)| (index, value, owner)),
        );
    }
    layered.sort_by_key(|&(z, _)| z);
    for (z, entry) in layered {
        if z < 0 {
            order.negative.push(entry);
        } else {
            order.positive.push(entry);
        }
    }
    order
}

pub(super) fn overflow_clips(
    tree: &Tree,
    layout: &DocumentLayout,
    document: NodeId,
    index: usize,
) -> Point<bool> {
    let item = &layout.boxes[index];
    let overflow = TaffyStyloStyle::new(&*item.style, item.flags).overflow();
    let scroller = tree.is_element_scroller(layout, document, index);
    let clips = |overflow: Overflow| {
        overflow == Overflow::Clip || (scroller && overflow != Overflow::Visible)
    };
    Point {
        x: clips(overflow.x),
        y: clips(overflow.y),
    }
}
