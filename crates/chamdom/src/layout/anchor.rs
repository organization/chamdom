use std::collections::HashMap;

use style::Atom;
use style::computed_values::position::T as Position;
use style::logical_geometry::{LogicalAxis, PhysicalAxis, PhysicalSide, WritingMode};
use style::properties::{ComputedValues, StyleBuilder};
use style::rule_tree::CascadeLevel;
use style::servo_arc::Arc;
use style::style_adjuster::{has_anchor_functions, resolve_anchor_functions};
use style::values::DashedIdent;
use style::values::computed::length_percentage::AnchorResolver;
use style::values::computed::position::{AnchorSide, Inset};
use style::values::computed::{CSSPixelLength, Length, LengthPercentage, Margin};
use style::values::generics::length::AnchorSizeKeyword;
use style::values::generics::position::{AnchorSideKeyword, TreeScoped};
use style::values::specified::align::{AlignFlags, SelfAlignment};
use style::values::specified::position::{
    PositionAnchorKeyword, PositionArea, PositionAreaAxis, PositionAreaKeyword, PositionTryOrder,
};
use stylo_taffy::TaffyStyloStyle;
use taffy::{
    ContainingBlockClaims, CoreStyle, OofPositioningArea, Point, Rect, Size,
    compute_oof_layout_for_area,
};

use super::{
    DocumentLayout, Kind, LayoutBox, Pass, border_box, containing_area, margin_box, place,
    taffy_id, to_physical,
};
use crate::select::ElementRef;
use crate::tree::{NodeId, Tree};

const SIDES: [PhysicalSide; 4] = [
    PhysicalSide::Top,
    PhysicalSide::Right,
    PhysicalSide::Bottom,
    PhysicalSide::Left,
];

pub(crate) struct Anchored {
    pub(crate) area: Rect<f32>,
    pub(crate) computed: Arc<ComputedValues>,
}

struct Named {
    index: usize,
    root: Option<NodeId>,
}

struct Context {
    order: Vec<usize>,
    containers: Vec<Option<usize>>,
    names: HashMap<Atom, Vec<Named>>,
    named_boxes: HashMap<usize, Vec<Atom>>,
}

struct Prepared {
    used: Arc<ComputedValues>,
    computed: Arc<ComputedValues>,
    area: Rect<f32>,
    center: Point<Option<f32>>,
    imcb: Rect<f32>,
}

fn self_alignment_is_normal(value: SelfAlignment) -> bool {
    matches!(value.0.value(), AlignFlags::NORMAL | AlignFlags::AUTO)
}

fn uses_anchors(style: &ComputedValues) -> bool {
    let position = style.get_position();
    has_anchor_functions(position, style.get_margin())
        || !position.position_area.is_none()
        || !position.position_try_fallbacks.value.is_none()
        || position.justify_self.0.value() == AlignFlags::ANCHOR_CENTER
        || position.align_self.0.value() == AlignFlags::ANCHOR_CENTER
}

fn is_absolutely_positioned(style: &ComputedValues) -> bool {
    matches!(
        style.get_box().position,
        Position::Absolute | Position::Fixed
    )
}

fn axis_start_is_physical_start(mode: WritingMode, horizontal: bool) -> bool {
    let inline = mode.inline_start_physical_side();
    let block = mode.block_start_physical_side();
    let side = if horizontal == matches!(inline, PhysicalSide::Left | PhysicalSide::Right) {
        inline
    } else {
        block
    };
    matches!(side, PhysicalSide::Left | PhysicalSide::Top)
}

fn rect_side(rect: Rect<f32>, side: PhysicalSide) -> f32 {
    match side {
        PhysicalSide::Top => rect.top,
        PhysicalSide::Right => rect.right,
        PhysicalSide::Bottom => rect.bottom,
        PhysicalSide::Left => rect.left,
    }
}

fn opposite(side: PhysicalSide) -> PhysicalSide {
    match side {
        PhysicalSide::Top => PhysicalSide::Bottom,
        PhysicalSide::Right => PhysicalSide::Left,
        PhysicalSide::Bottom => PhysicalSide::Top,
        PhysicalSide::Left => PhysicalSide::Right,
    }
}

fn is_horizontal(side: PhysicalSide) -> bool {
    matches!(side, PhysicalSide::Left | PhysicalSide::Right)
}

fn logical_area(owner: &LayoutBox, mode: WritingMode, area: Rect<f32>) -> OofPositioningArea {
    let left = area.left - owner.origin.x;
    let top = area.top - owner.origin.y;
    let width = area.right - area.left;
    let height = area.bottom - area.top;
    if !mode.is_vertical() {
        return OofPositioningArea {
            size: Size { width, height },
            offset: Point { x: left, y: top },
        };
    }
    let block = if mode.is_vertical_lr() {
        left
    } else {
        owner.layout.size.width - left - width
    };
    OofPositioningArea {
        size: Size {
            width: height,
            height: width,
        },
        offset: Point { x: top, y: block },
    }
}

fn logical_point(
    owner: &LayoutBox,
    mode: WritingMode,
    point: Point<Option<f32>>,
) -> Point<Option<f32>> {
    let x = point.x.map(|x| x - owner.origin.x);
    let y = point.y.map(|y| y - owner.origin.y);
    if !mode.is_vertical() {
        return Point { x, y };
    }
    Point {
        x: y,
        y: if mode.is_vertical_lr() {
            x
        } else {
            x.map(|x| owner.layout.size.width - x)
        },
    }
}

fn track_bits(keyword: PositionAreaKeyword) -> u8 {
    keyword.track().map_or(0b111, |track| track as u8)
}

fn region_axis(bits: u8, cb: (f32, f32), anchor: (f32, f32)) -> (f32, f32) {
    let lines = [cb.0.min(anchor.0), anchor.0, anchor.1, cb.1.max(anchor.1)];
    let first = (0..3).find(|track| bits & (1 << track) != 0).unwrap_or(0);
    let last = (0..3)
        .rev()
        .find(|track| bits & (1 << track) != 0)
        .unwrap_or(2);
    (lines[first], lines[last + 1])
}

fn physical_keywords(area: PositionArea) -> (PositionAreaKeyword, PositionAreaKeyword) {
    let first_vertical = area.first.axis() == PositionAreaAxis::Vertical;
    let second_horizontal = area.second.axis() == PositionAreaAxis::Horizontal;
    if first_vertical || second_horizontal {
        (area.second, area.first)
    } else {
        (area.first, area.second)
    }
}

fn alignment_towards(start: bool, inline: bool, cb_mode: WritingMode) -> AlignFlags {
    let physical_start_is_start = if inline {
        !cb_mode.intersects(WritingMode::INLINE_REVERSED)
    } else {
        !cb_mode.is_vertical_rl()
    };
    if start == physical_start_is_start {
        AlignFlags::START
    } else {
        AlignFlags::END
    }
}

impl Context {
    fn new(tree: &Tree, layout: &DocumentLayout, root: usize) -> Self {
        let count = layout.boxes.len();
        let mut order = vec![usize::MAX; count];
        let mut stack = vec![root];
        let mut position = 0;
        while let Some(index) = stack.pop() {
            order[index] = position;
            position += 1;
            stack.extend(layout.boxes[index].children.iter().rev().copied());
        }
        let mut containers = vec![None; count];
        for (container, item) in layout.boxes.iter().enumerate() {
            for &child in &item.hoisted {
                let claims = TaffyStyloStyle::new(&*item.style, item.flags).is_containing_block();
                let claimed = if layout.boxes[child].style.get_box().position == Position::Fixed {
                    claims.fixed
                } else {
                    claims.absolute
                };
                containers[child] = (item.parent.is_some() || claimed).then_some(container);
            }
        }
        for (container, item) in containers.iter_mut().zip(&layout.boxes) {
            if !item.out_of_flow {
                *container =
                    std::iter::successors(item.parent, |&parent| layout.boxes[parent].parent)
                        .find(|&ancestor| layout.boxes[ancestor].kind != Kind::Inline);
            }
        }
        let mut entries: Vec<(usize, &LayoutBox)> = layout
            .principal
            .values()
            .map(|&index| (index, &layout.boxes[index]))
            .filter(|(_, item)| !item.style.get_box().anchor_name.value.0.is_empty())
            .collect();
        entries.sort_by_key(|&(index, _)| order[index]);
        let mut names: HashMap<Atom, Vec<Named>> = HashMap::new();
        let mut named_boxes: HashMap<usize, Vec<Atom>> = HashMap::new();
        for (index, item) in entries {
            let anchor_name = &item.style.get_box().anchor_name;
            let root = tree.scope_root(item.element, anchor_name.scope);
            for name in anchor_name.value.0.iter() {
                names
                    .entry(name.0.clone())
                    .or_default()
                    .push(Named { index, root });
                named_boxes.entry(index).or_default().push(name.0.clone());
            }
        }
        Self {
            order,
            containers,
            names,
            named_boxes,
        }
    }

    fn acceptable(&self, layout: &DocumentLayout, anchor: usize, positioned: usize) -> bool {
        let target = self.containers[positioned];
        let mut current = anchor;
        loop {
            if current == positioned {
                return false;
            }
            if self.containers[current] == target {
                return !layout.boxes[current].out_of_flow
                    || self.order[current] < self.order[positioned];
            }
            match self.containers[current] {
                Some(container) => current = container,
                None => return false,
            }
        }
    }
}

impl Tree {
    fn shadow_including_contains(&self, outer: Option<NodeId>, inner: Option<NodeId>) -> bool {
        let mut current = inner;
        loop {
            if current == outer {
                return true;
            }
            let Some(root) = current else {
                return false;
            };
            current = self
                .shadow_host(root)
                .and_then(|host| self.tree_scope(host));
        }
    }

    fn tree_scope(&self, node: NodeId) -> Option<NodeId> {
        let root = self.root(node);
        self.store.is_shadow_root(root).then_some(root)
    }

    fn flat_contains(&self, ancestor: NodeId, node: NodeId) -> bool {
        std::iter::successors(self.layout_parent(node), |&parent| {
            self.layout_parent(parent)
        })
        .any(|parent| parent == ancestor)
    }

    fn in_anchor_scope(
        &self,
        layout: &DocumentLayout,
        anchor: NodeId,
        name: &Atom,
        root: Option<NodeId>,
        positioned: NodeId,
    ) -> bool {
        let all = Atom::from("all");
        let mut current = Some(anchor);
        while let Some(node) = current {
            if let Some(style) = layout.styles.get(&node) {
                let scope = &style.get_box().anchor_scope;
                if !scope.is_none()
                    && scope
                        .value
                        .0
                        .iter()
                        .any(|item| item.0 == all || item.0 == *name)
                    && self.scope_root(node, scope.scope) == root
                {
                    return self.flat_contains(node, positioned);
                }
            }
            current = self.layout_parent(node);
        }
        true
    }

    fn named_anchor(
        &self,
        layout: &DocumentLayout,
        context: &Context,
        name: &Atom,
        scope: CascadeLevel,
        positioned: usize,
    ) -> Option<usize> {
        let element = layout.boxes[positioned].element;
        let reference = self.scope_root(element, scope);
        let candidates = context.names.get(name)?;
        let valid = |named: &Named| {
            self.shadow_including_contains(named.root, reference)
                && context.acceptable(layout, named.index, positioned)
                && self.in_anchor_scope(
                    layout,
                    layout.boxes[named.index].element,
                    name,
                    named.root,
                    element,
                )
        };
        for ancestor in std::iter::successors(self.layout_parent(element), |&node| {
            self.layout_parent(node)
        }) {
            let Some(&index) = layout.principal.get(&ancestor) else {
                continue;
            };
            if context.named_boxes.contains_key(&index)
                && let Some(named) = candidates.iter().find(|named| named.index == index)
                && valid(named)
            {
                return Some(index);
            }
        }
        candidates
            .iter()
            .rev()
            .find(|named| valid(named))
            .map(|named| named.index)
    }

    fn implicit_anchor(&self, element: NodeId) -> Option<NodeId> {
        if let Some(&anchor) = self.implicit_anchors.get(&element) {
            return Some(anchor);
        }
        ElementRef::new(&self.store, element)
            .is_some_and(ElementRef::is_select_picker)
            .then(|| self.shadow_host(self.root(element)))
            .flatten()
    }

    fn default_anchor(
        &self,
        layout: &DocumentLayout,
        context: &Context,
        positioned: usize,
        style: &ComputedValues,
    ) -> Option<usize> {
        let position = style.get_position();
        let anchor = &position.position_anchor;
        match &anchor.value {
            PositionAnchorKeyword::None => None,
            PositionAnchorKeyword::Normal if position.position_area.is_none() => None,
            PositionAnchorKeyword::Normal | PositionAnchorKeyword::Auto => {
                let implicit = self.implicit_anchor(layout.boxes[positioned].element)?;
                let &index = layout.principal.get(&implicit)?;
                context
                    .acceptable(layout, index, positioned)
                    .then_some(index)
            }
            PositionAnchorKeyword::Ident(name) => {
                self.named_anchor(layout, context, &name.0, anchor.scope, positioned)
            }
        }
    }

    pub(super) fn position_anchored(
        &self,
        layout: &mut DocumentLayout,
        document: NodeId,
        root: usize,
    ) {
        if !layout
            .boxes
            .iter()
            .any(|item| item.out_of_flow && uses_anchors(&item.style))
        {
            return;
        }
        let context = Context::new(self, layout, root);
        self.anchor_descendants(layout, &context, document, root);
    }

    fn anchor_descendants(
        &self,
        layout: &mut DocumentLayout,
        context: &Context,
        document: NodeId,
        index: usize,
    ) {
        let children = layout.boxes[index].children.clone();
        for child in children {
            if !layout.boxes[child].out_of_flow {
                crate::ensure_sufficient_stack(|| {
                    self.anchor_descendants(layout, context, document, child);
                });
            }
        }
        let hoisted = layout.boxes[index].hoisted.clone();
        for child in hoisted {
            if uses_anchors(&layout.boxes[child].style) {
                self.anchor_box(layout, context, document, index, child);
            }
            crate::ensure_sufficient_stack(|| {
                self.anchor_descendants(layout, context, document, child);
            });
        }
    }

    fn position_options(
        &self,
        document: NodeId,
        element: NodeId,
        base: &Arc<ComputedValues>,
    ) -> Vec<Arc<ComputedValues>> {
        let mut options = vec![base.clone()];
        if !base.get_position().position_try_fallbacks.value.is_none() {
            options.extend(self.position_try_styles(document, element, base));
        }
        options
    }

    fn anchor_box(
        &self,
        layout: &mut DocumentLayout,
        context: &Context,
        document: NodeId,
        container: usize,
        index: usize,
    ) {
        let Some(candidate) = layout.boxes[index].candidate else {
            return;
        };
        let element = layout.boxes[index].element;
        let base = layout.boxes[index].style.clone();
        let cb_mode = layout.boxes[container].style.writing_mode;
        let cb = containing_area(layout, index);
        let mut prepared: Vec<Prepared> = self
            .position_options(document, element, &base)
            .iter()
            .map(|option| self.prepare(layout, context, document, index, option, (cb, cb_mode)))
            .collect();
        let order = base.get_position().position_try_order;
        if order != PositionTryOrder::Normal {
            let horizontal = match order {
                PositionTryOrder::MostWidth => true,
                PositionTryOrder::MostHeight => false,
                PositionTryOrder::MostBlockSize => cb_mode.is_vertical(),
                PositionTryOrder::MostInlineSize | PositionTryOrder::Normal => {
                    !cb_mode.is_vertical()
                }
            };
            let size = |imcb: &Rect<f32>| {
                if horizontal {
                    imcb.right - imcb.left
                } else {
                    imcb.bottom - imcb.top
                }
            };
            prepared.sort_by(|a, b| size(&b.imcb).total_cmp(&size(&a.imcb)));
        }
        let count = prepared.len();
        let chosen = prepared
            .iter()
            .position(|option| {
                lay_out_anchored(layout, container, index, candidate, option);
                count == 1 || fits(layout, index, option.imcb)
            })
            .unwrap_or_else(|| {
                lay_out_anchored(layout, container, index, candidate, &prepared[0]);
                0
            });
        let option = &prepared[chosen];
        layout.anchored.insert(
            index,
            Anchored {
                area: option.area,
                computed: option.computed.clone(),
            },
        );
    }

    fn prepare(
        &self,
        layout: &DocumentLayout,
        context: &Context,
        document: NodeId,
        index: usize,
        option: &Arc<ComputedValues>,
        (cb, cb_mode): (Rect<f32>, WritingMode),
    ) -> Prepared {
        let self_mode = option.writing_mode;
        let default = self.default_anchor(layout, context, index, option);
        let anchor = default.map(|anchor| border_box(&layout.boxes[anchor]));
        let position = option.get_position();
        let region = (!position.position_area.is_none())
            .then_some(anchor)
            .flatten()
            .map(|anchor| {
                position_area_region(position.position_area, cb, anchor, cb_mode, self_mode)
            });
        let area = region.map_or(cb, |(_, _, region)| region);
        let mut query = Query {
            tree: self,
            layout,
            context,
            index,
            area,
            cb_mode,
            self_mode,
            default,
        };
        let computed = self.derived_style(document, option, |builder| {
            resolve_anchor_functions(builder, &mut query);
        });
        let mut center = Point { x: None, y: None };
        let used = self.derived_style(document, &computed, |builder| {
            if let Some((x, y, _)) = region {
                apply_area_alignment(builder, x, y, cb_mode);
            }
            if let Some(anchor) = anchor {
                center = apply_anchor_center(builder, anchor, cb_mode);
            }
        });
        let imcb = inset_modified_area(&used, area);
        Prepared {
            used,
            computed,
            area,
            center,
            imcb,
        }
    }

    pub(crate) fn anchored_style(&mut self, element: NodeId) -> Option<Arc<ComputedValues>> {
        let style = self.computed_style(element)?;
        if !is_absolutely_positioned(&style) || !uses_anchors(&style) {
            return None;
        }
        let document = self.owner_document(element);
        let layout = self.document_layout(document)?;
        let index = layout.principal.get(&element)?;
        Some(layout.anchored.get(index)?.computed.clone())
    }
}

fn position_area_region(
    area: PositionArea,
    cb: Rect<f32>,
    anchor: Rect<f32>,
    cb_mode: WritingMode,
    self_mode: WritingMode,
) -> (PositionAreaKeyword, PositionAreaKeyword, Rect<f32>) {
    let (x, y) = physical_keywords(area.to_physical(cb_mode, self_mode));
    let horizontal = region_axis(
        track_bits(x),
        (cb.left, cb.right),
        (anchor.left, anchor.right),
    );
    let vertical = region_axis(
        track_bits(y),
        (cb.top, cb.bottom),
        (anchor.top, anchor.bottom),
    );
    (
        x,
        y,
        Rect {
            left: horizontal.0,
            right: horizontal.1,
            top: vertical.0,
            bottom: vertical.1,
        },
    )
}

fn apply_area_alignment(
    builder: &mut StyleBuilder,
    x: PositionAreaKeyword,
    y: PositionAreaKeyword,
    cb_mode: WritingMode,
) {
    let inline_horizontal = !cb_mode.is_vertical();
    for (keyword, horizontal) in [(x, true), (y, false)] {
        let inline = horizontal == inline_horizontal;
        let (start, end) = if horizontal {
            (PhysicalSide::Left, PhysicalSide::Right)
        } else {
            (PhysicalSide::Top, PhysicalSide::Bottom)
        };
        let position = builder.get_position();
        let start_auto = matches!(position.get_inset(start), Inset::Auto);
        let end_auto = matches!(position.get_inset(end), Inset::Auto);
        let current = if inline {
            position.justify_self
        } else {
            position.align_self
        };
        if !self_alignment_is_normal(current) {
            continue;
        }
        let flags = if start_auto == end_auto {
            let axis = if inline {
                LogicalAxis::Inline
            } else {
                LogicalAxis::Block
            };
            keyword
                .to_self_alignment(axis, &cb_mode)
                .unwrap_or(AlignFlags::NORMAL)
        } else {
            alignment_towards(end_auto, inline, cb_mode) | AlignFlags::UNSAFE
        };
        if inline {
            builder
                .mutate_position()
                .set_justify_self(SelfAlignment(flags));
        } else {
            builder
                .mutate_position()
                .set_align_self(SelfAlignment(flags));
        }
    }
    zero_auto(builder, &SIDES);
}

fn apply_anchor_center(
    builder: &mut StyleBuilder,
    anchor: Rect<f32>,
    cb_mode: WritingMode,
) -> Point<Option<f32>> {
    let inline_horizontal = !cb_mode.is_vertical();
    let position = builder.get_position();
    let centered = [
        (position.justify_self, inline_horizontal),
        (position.align_self, !inline_horizontal),
    ];
    let mut center = Point { x: None, y: None };
    for (alignment, horizontal) in centered {
        if alignment.0.value() != AlignFlags::ANCHOR_CENTER {
            continue;
        }
        if horizontal {
            center.x = Some(f32::midpoint(anchor.left, anchor.right));
            zero_auto(builder, &[PhysicalSide::Left, PhysicalSide::Right]);
        } else {
            center.y = Some(f32::midpoint(anchor.top, anchor.bottom));
            zero_auto(builder, &[PhysicalSide::Top, PhysicalSide::Bottom]);
        }
    }
    center
}

fn inset_modified_area(style: &ComputedValues, area: Rect<f32>) -> Rect<f32> {
    let resolve = |side: PhysicalSide| {
        let basis = if is_horizontal(side) {
            area.right - area.left
        } else {
            area.bottom - area.top
        };
        match style.get_position().get_inset(side) {
            Inset::LengthPercentage(value) => value.resolve(CSSPixelLength::new(basis)).px(),
            _ => 0.0,
        }
    };
    Rect {
        left: area.left + resolve(PhysicalSide::Left),
        right: area.right - resolve(PhysicalSide::Right),
        top: area.top + resolve(PhysicalSide::Top),
        bottom: area.bottom - resolve(PhysicalSide::Bottom),
    }
}

fn fits(layout: &DocumentLayout, index: usize, imcb: Rect<f32>) -> bool {
    const EPSILON: f32 = 0.01;
    if imcb.right < imcb.left || imcb.bottom < imcb.top {
        return false;
    }
    let outer = margin_box(&layout.boxes[index]);
    outer.left >= imcb.left - EPSILON
        && outer.right <= imcb.right + EPSILON
        && outer.top >= imcb.top - EPSILON
        && outer.bottom <= imcb.bottom + EPSILON
}

fn lay_out_anchored(
    layout: &mut DocumentLayout,
    owner: usize,
    index: usize,
    candidate: taffy::OofCandidate,
    option: &Prepared,
) {
    layout.boxes[index].style = option.used.clone();
    let mode = layout.boxes[index].context;
    layout.boxes[index].anchor_center = logical_point(&layout.boxes[owner], mode, option.center);
    let mut stack = vec![index];
    while let Some(current) = stack.pop() {
        layout.boxes[current].cache.clear();
        stack.extend(layout.boxes[current].children.iter().copied());
        stack.extend(layout.boxes[current].hoisted.iter().copied());
    }
    let area = logical_area(&layout.boxes[owner], mode, option.area);
    let owner_box = &layout.boxes[owner];
    let direction = TaffyStyloStyle::new(&*owner_box.style, owner_box.flags).direction();
    let claims = ContainingBlockClaims {
        absolute: candidate.position == taffy::Position::Absolute,
        fixed: candidate.position == taffy::Position::Fixed,
    };
    let mut pass = Pass {
        boxes: &mut layout.boxes,
    };
    compute_oof_layout_for_area(
        &mut pass,
        taffy_id(owner),
        &[candidate],
        area,
        direction,
        claims,
    );
    let width = layout.boxes[owner].layout.size.width;
    to_physical(&mut layout.boxes[index], width);
    let origin = layout.boxes[owner].origin;
    place(&mut layout.boxes, index, origin);
}

fn zero_auto(builder: &mut StyleBuilder, sides: &[PhysicalSide]) {
    for &side in sides {
        if matches!(builder.get_position().get_inset(side), Inset::Auto) {
            builder.mutate_position().set_inset(
                side,
                Inset::LengthPercentage(LengthPercentage::new_length(Length::new(0.0))),
            );
        }
        if matches!(builder.get_margin().get_margin(side), Margin::Auto) {
            builder.mutate_margin().set_margin(
                side,
                Margin::LengthPercentage(LengthPercentage::new_length(Length::new(0.0))),
            );
        }
    }
}

struct Query<'a> {
    tree: &'a Tree,
    layout: &'a DocumentLayout,
    context: &'a Context,
    index: usize,
    area: Rect<f32>,
    cb_mode: WritingMode,
    self_mode: WritingMode,
    default: Option<usize>,
}

impl Query<'_> {
    fn target(&self, name: &TreeScoped<DashedIdent>) -> Option<usize> {
        if name.value.0.is_empty() {
            return self.default;
        }
        self.tree.named_anchor(
            self.layout,
            self.context,
            &name.value.0,
            name.scope,
            self.index,
        )
    }
}

impl AnchorResolver for Query<'_> {
    fn anchor(
        &mut self,
        name: &TreeScoped<DashedIdent>,
        side: &AnchorSide,
        property: PhysicalSide,
    ) -> Option<Length> {
        let target = self.target(name)?;
        let rect = border_box(&self.layout.boxes[target]);
        let horizontal = is_horizontal(property);
        let (low, high) = if horizontal {
            (rect.left, rect.right)
        } else {
            (rect.top, rect.bottom)
        };
        let (keyword, percentage) = side.keyword_and_percentage();
        let logical = |mode: WritingMode, end: bool| {
            let forward = axis_start_is_physical_start(mode, horizontal);
            if forward == end { high } else { low }
        };
        let position = match keyword {
            AnchorSideKeyword::Inside => rect_side(rect, property),
            AnchorSideKeyword::Outside => rect_side(rect, opposite(property)),
            AnchorSideKeyword::Top => rect.top,
            AnchorSideKeyword::Right => rect.right,
            AnchorSideKeyword::Bottom => rect.bottom,
            AnchorSideKeyword::Left => rect.left,
            AnchorSideKeyword::Start | AnchorSideKeyword::Center => {
                let start = logical(self.cb_mode, false);
                let end = logical(self.cb_mode, true);
                start + (end - start) * percentage.0
            }
            AnchorSideKeyword::End => logical(self.cb_mode, true),
            AnchorSideKeyword::SelfStart => logical(self.self_mode, false),
            AnchorSideKeyword::SelfEnd => logical(self.self_mode, true),
        };
        let value = match property {
            PhysicalSide::Left => position - self.area.left,
            PhysicalSide::Right => self.area.right - position,
            PhysicalSide::Top => position - self.area.top,
            PhysicalSide::Bottom => self.area.bottom - position,
        };
        Some(Length::new(value))
    }

    fn anchor_size(
        &mut self,
        name: &TreeScoped<DashedIdent>,
        size: AnchorSizeKeyword,
        axis: PhysicalAxis,
    ) -> Option<Length> {
        let target = self.target(name)?;
        let rect = border_box(&self.layout.boxes[target]);
        let horizontal = match size {
            AnchorSizeKeyword::None => axis == PhysicalAxis::Horizontal,
            AnchorSizeKeyword::Width => true,
            AnchorSizeKeyword::Height => false,
            AnchorSizeKeyword::Block => self.cb_mode.is_vertical(),
            AnchorSizeKeyword::Inline => !self.cb_mode.is_vertical(),
            AnchorSizeKeyword::SelfBlock => self.self_mode.is_vertical(),
            AnchorSizeKeyword::SelfInline => !self.self_mode.is_vertical(),
        };
        Some(Length::new(if horizontal {
            rect.right - rect.left
        } else {
            rect.bottom - rect.top
        }))
    }
}
