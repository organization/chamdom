use std::cell::RefCell;
use std::collections::HashMap;

use euclid::default::Transform3D;
use style::Atom;
use style::computed_values::box_sizing::T as BoxSizing;
use style::computed_values::overflow_x::T as Overflow;
use style::computed_values::position::T as Position;
use style::logical_geometry::{LogicalAxis, PhysicalAxis, PhysicalSide, WritingMode};
use style::properties::{ComputedValues, StyleBuilder};
use style::rule_tree::CascadeLevel;
use style::servo_arc::Arc;
use style::style_adjuster::{has_anchor_functions, resolve_anchor_functions};
use style::values::DashedIdent;
use style::values::computed::ContainerType;
use style::values::computed::length_percentage::AnchorResolver;
use style::values::computed::position::{AnchorSide, Inset};
use style::values::computed::{
    CSSPixelLength, Length, LengthPercentage, Margin, MaxSize, Size as StyleSize,
};
use style::values::generics::NonNegative;
use style::values::generics::length::AnchorSizeKeyword;
use style::values::generics::position::{AnchorSideKeyword, TreeScoped};
use style::values::specified::align::{AlignFlags, SelfAlignment};
use style::values::specified::position::{
    PositionAnchorKeyword, PositionArea, PositionAreaAxis, PositionAreaKeyword,
    PositionTryFallbacksItem, PositionTryOrder,
};
use stylo_taffy::TaffyStyloStyle;
use taffy::{
    ContainingBlockClaims, CoreStyle, OofPositioningArea, Point, Rect, Size,
    compute_oof_layout_for_area,
};

use super::{
    DocumentLayout, LayoutBox, Pass, border_box, box_transform, containing_area, content_size,
    is_scroll_container, margin_box, place, relative_offset, taffy_id, to_physical,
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
    scroll: Option<AnchorScroll>,
    pub(crate) options: usize,
    fallback: Option<PositionTryFallbacksItem>,
    cb_mode: WritingMode,
}

impl DocumentLayout {
    pub(super) fn anchored_containers(
        &self,
    ) -> HashMap<NodeId, (WritingMode, Option<PositionTryFallbacksItem>)> {
        self.anchored
            .iter()
            .filter(|&(&index, _)| {
                let item = &self.boxes[index];
                self.principal.get(&item.element) == Some(&index)
                    && item
                        .style
                        .get_box()
                        .container_type
                        .intersects(ContainerType::ANCHORED)
            })
            .map(|(&index, anchored)| {
                (
                    self.boxes[index].element,
                    (anchored.cb_mode, anchored.fallback.clone()),
                )
            })
            .collect()
    }
}

pub(crate) type BoxKey = (NodeId, usize);

fn box_key(layout: &DocumentLayout, index: usize) -> BoxKey {
    let element = layout.boxes[index].element;
    if layout.principal.get(&element) == Some(&index) {
        return (element, 0);
    }
    layout
        .generated
        .iter()
        .find(|&(_, &generated)| generated == index)
        .map_or((element, usize::MAX), |(&(element, which), _)| {
            (element, which + 1)
        })
}

pub(crate) struct AnchorMemory {
    base: Arc<ComputedValues>,
    sheets: u32,
    successful: Option<usize>,
    option: usize,
    offsets: HashMap<NodeId, Point<f32>>,
}

impl AnchorMemory {
    fn matches(&self, base: &ComputedValues, sheets: u32, options: usize) -> bool {
        self.sheets == sheets
            && self.option < options
            && self.successful.is_none_or(|option| option < options)
            && self.base.get_box().position == base.get_box().position
            && self.base.get_position() == base.get_position()
            && self.base.get_margin() == base.get_margin()
    }
}

#[derive(Clone, Copy, PartialEq)]
struct Scroller {
    element: NodeId,
    axes: Point<bool>,
}

#[derive(Clone)]
struct AnchorScroll {
    scrollers: Vec<Scroller>,
    remembered: Point<f32>,
    axes: Point<bool>,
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
    previous: RefCell<HashMap<BoxKey, AnchorMemory>>,
    next: RefCell<HashMap<BoxKey, AnchorMemory>>,
}

struct Prepared {
    used: Arc<ComputedValues>,
    computed: Arc<ComputedValues>,
    area: Rect<f32>,
    center: Point<Option<f32>>,
    imcb: Rect<f32>,
    limit: Rect<f32>,
    scroll: Option<AnchorScroll>,
    offsets: HashMap<NodeId, Point<f32>>,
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
        || matches!(
            position.position_anchor.value,
            PositionAnchorKeyword::Auto
                | PositionAnchorKeyword::Ident(_)
                | PositionAnchorKeyword::MatchParent
        )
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
    fn new(
        tree: &Tree,
        layout: &DocumentLayout,
        root: usize,
        previous: HashMap<BoxKey, AnchorMemory>,
    ) -> Self {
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
                *container = item.parent;
            }
        }
        let mut entries: Vec<(usize, &LayoutBox)> = layout
            .principal
            .values()
            .chain(layout.generated.values())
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
            previous: RefCell::new(previous),
            next: RefCell::new(HashMap::new()),
        }
    }

    fn scrollers(
        &self,
        layout: &DocumentLayout,
        anchor: usize,
        positioned: usize,
    ) -> Vec<Scroller> {
        let target = self.containers[positioned];
        let mut scrollers = Vec::new();
        let mut current = anchor;
        while let Some(container) = self.containers[current] {
            if Some(container) == target {
                break;
            }
            let item = &layout.boxes[container];
            if is_scroll_container(item) {
                let scrollable =
                    |overflow: Overflow| matches!(overflow, Overflow::Auto | Overflow::Scroll);
                let overflow = item.style.get_box();
                scrollers.push(Scroller {
                    element: item.element,
                    axes: Point {
                        x: scrollable(overflow.overflow_x),
                        y: scrollable(overflow.overflow_y),
                    },
                });
            }
            current = container;
        }
        let fixed = |index: usize| layout.boxes[index].style.get_box().position == Position::Fixed;
        if target.is_none()
            && fixed(positioned)
            && self.containers[current].is_none()
            && layout.boxes[current].parent.is_none()
        {
            scrollers.push(Scroller {
                element: layout.boxes[current].element,
                axes: Point { x: true, y: true },
            });
        }
        scrollers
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
    fn scroll_sum(&self, scrollers: &[Scroller]) -> Point<f32> {
        scrollers.iter().fold(Point::ZERO, |sum, scroller| {
            let [x, y] = self
                .store
                .scroll_positions
                .get(&scroller.element)
                .map_or([0.0; 2], |&(offset, _)| offset);
            Point {
                x: sum.x + if scroller.axes.x { x } else { 0.0 },
                y: sum.y + if scroller.axes.y { y } else { 0.0 },
            }
        })
    }

    fn anchor_rect(
        &self,
        layout: &DocumentLayout,
        context: &Context,
        anchor: usize,
        positioned: usize,
        offsets: &mut HashMap<NodeId, Point<f32>>,
    ) -> Rect<f32> {
        let rect = transformed_rect(layout, context, anchor, positioned);
        let scroll = *offsets
            .entry(layout.boxes[anchor].element)
            .or_insert_with(|| self.scroll_sum(&context.scrollers(layout, anchor, positioned)));
        Rect {
            left: rect.left - scroll.x,
            right: rect.right - scroll.x,
            top: rect.top - scroll.y,
            bottom: rect.bottom - scroll.y,
        }
    }

    pub(super) fn anchor_shift(&self, anchored: &Anchored) -> Point<f32> {
        anchored
            .scroll
            .as_ref()
            .map_or(Point::ZERO, |scroll| self.scroll_shift(scroll))
    }

    fn scroll_shift(&self, scroll: &AnchorScroll) -> Point<f32> {
        let now = self.scroll_sum(&scroll.scrollers);
        Point {
            x: if scroll.axes.x {
                scroll.remembered.x - now.x
            } else {
                0.0
            },
            y: if scroll.axes.y {
                scroll.remembered.y - now.y
            } else {
                0.0
            },
        }
    }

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

    fn scoping_ancestor(
        &self,
        layout: &DocumentLayout,
        node: NodeId,
        name: &Atom,
        root: Option<NodeId>,
    ) -> Option<NodeId> {
        let all = Atom::from("all");
        std::iter::successors(Some(node), |&node| self.layout_parent(node)).find(|&node| {
            layout.styles.get(&node).is_some_and(|style| {
                let scope = &style.get_box().anchor_scope;
                !scope.is_none()
                    && scope
                        .value
                        .0
                        .iter()
                        .any(|item| item.0 == all || item.0 == *name)
                    && self.scope_root(node, scope.scope) == root
            })
        })
    }

    fn in_anchor_scope(
        &self,
        layout: &DocumentLayout,
        anchor: NodeId,
        name: &Atom,
        (root, reference): (Option<NodeId>, Option<NodeId>),
        positioned: NodeId,
    ) -> bool {
        self.scoping_ancestor(layout, anchor, name, root)
            .is_none_or(|scope| self.flat_contains(scope, positioned))
            && self
                .scoping_ancestor(layout, positioned, name, reference)
                .is_none_or(|scope| scope == anchor || self.flat_contains(scope, anchor))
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
                    (named.root, reference),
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
                let element = layout.boxes[positioned].element;
                let implicit = if layout.principal.get(&element) == Some(&positioned) {
                    self.implicit_anchor(element)?
                } else {
                    element
                };
                let &index = layout.principal.get(&implicit)?;
                context
                    .acceptable(layout, index, positioned)
                    .then_some(index)
            }
            PositionAnchorKeyword::Ident(name) => {
                self.named_anchor(layout, context, &name.0, anchor.scope, positioned)
            }
            PositionAnchorKeyword::MatchParent => {
                let element = layout.boxes[positioned].element;
                let parent = if layout.principal.get(&element) == Some(&positioned) {
                    self.layout_parent(element)
                        .and_then(|parent| layout.principal.get(&parent))
                } else {
                    layout.principal.get(&element)
                };
                let &parent = parent?;
                let anchor =
                    self.default_anchor(layout, context, parent, &layout.boxes[parent].style)?;
                context
                    .acceptable(layout, anchor, positioned)
                    .then_some(anchor)
            }
        }
    }

    pub(super) fn position_anchored(
        &self,
        layout: &mut DocumentLayout,
        document: NodeId,
        root: usize,
        memory: HashMap<BoxKey, AnchorMemory>,
    ) -> HashMap<BoxKey, AnchorMemory> {
        let (mut kept, previous): (HashMap<_, _>, HashMap<_, _>) = memory
            .into_iter()
            .partition(|&((element, _), _)| self.owner_document(element) != document);
        if !layout
            .boxes
            .iter()
            .any(|item| item.out_of_flow && uses_anchors(&item.style))
        {
            return kept;
        }
        let context = Context::new(self, layout, root, previous);
        self.anchor_descendants(layout, &context, document, root);
        kept.extend(context.next.into_inner());
        kept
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
    ) -> Vec<(Arc<ComputedValues>, Option<PositionTryFallbacksItem>)> {
        let mut options = vec![(base.clone(), None)];
        if !base.get_position().position_try_fallbacks.value.is_none() {
            options.extend(
                self.position_try_styles(document, element, base)
                    .into_iter()
                    .map(|(style, item)| (style, Some(item))),
            );
        }
        options
    }

    fn anchored_containing_block(
        &self,
        layout: &DocumentLayout,
        context: &Context,
        container: usize,
        index: usize,
        base: &ComputedValues,
    ) -> Rect<f32> {
        let cb = containing_area(layout, index);
        if is_scroll_container(&layout.boxes[container])
            && layout.boxes[container].parent.is_some()
            && self.default_anchor(layout, context, index, base).is_some()
        {
            return scrollable_containing_block(layout, container, cb);
        }
        cb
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
        let cb = self.anchored_containing_block(layout, context, container, index, &base);
        let options = self.position_options(document, element, &base);
        let previous = context
            .previous
            .borrow_mut()
            .remove(&box_key(layout, index))
            .filter(|memory| memory.matches(&base, self.sheets_version, options.len()));
        let current = previous.as_ref().and_then(|memory| memory.successful);
        let single = options.len() == 1;
        let remembered = |position: usize| {
            previous
                .as_ref()
                .filter(|memory| memory.option == position && (single || current == Some(position)))
                .map(|memory| memory.offsets.clone())
                .unwrap_or_default()
        };
        let mut prepared: Vec<Prepared> = options
            .iter()
            .enumerate()
            .map(|(position, (option, _))| {
                self.prepare(
                    layout,
                    context,
                    document,
                    index,
                    option,
                    (cb, cb_mode),
                    remembered(position),
                )
            })
            .collect();
        let order = try_order(&prepared, base.get_position().position_try_order, cb_mode);
        let attempt = |layout: &mut DocumentLayout, option: &Prepared| {
            lay_out_anchored(layout, container, index, candidate, option);
            let shift = option
                .scroll
                .as_ref()
                .map_or(Point::ZERO, |scroll| self.scroll_shift(scroll));
            single || fits(layout, index, option.imcb, shift)
        };
        let fresh = |layout: &DocumentLayout, position: usize| {
            self.prepare(
                layout,
                context,
                document,
                index,
                &options[position].0,
                (cb, cb_mode),
                HashMap::new(),
            )
        };
        let mut found = current.filter(|&position| attempt(layout, &prepared[position]));
        if found.is_none()
            && let Some(position) = current
        {
            prepared[position] = fresh(layout, position);
            found = attempt(layout, &prepared[position]).then_some(position);
        }
        if found.is_none() {
            found = order
                .iter()
                .copied()
                .filter(|&position| Some(position) != current)
                .find(|&position| attempt(layout, &prepared[position]));
        }
        let chosen = found.unwrap_or_else(|| current.unwrap_or(order[0]));
        if found.is_none() {
            if current.is_none() {
                prepared[chosen] = fresh(layout, chosen);
            }
            lay_out_anchored(layout, container, index, candidate, &prepared[chosen]);
        }
        let option = &prepared[chosen];
        layout.anchored.insert(
            index,
            Anchored {
                area: option.area,
                computed: option.computed.clone(),
                scroll: option.scroll.clone(),
                options: prepared.len(),
                fallback: options[chosen].1.clone(),
                cb_mode,
            },
        );
        context.next.borrow_mut().insert(
            box_key(layout, index),
            AnchorMemory {
                base,
                sheets: self.sheets_version,
                successful: current,
                option: chosen,
                offsets: option.offsets.clone(),
            },
        );
    }

    #[allow(clippy::too_many_arguments)]
    fn prepare(
        &self,
        layout: &DocumentLayout,
        context: &Context,
        document: NodeId,
        index: usize,
        option: &Arc<ComputedValues>,
        (cb, cb_mode): (Rect<f32>, WritingMode),
        mut offsets: HashMap<NodeId, Point<f32>>,
    ) -> Prepared {
        let self_mode = option.writing_mode;
        let default = self.default_anchor(layout, context, index, option);
        let anchor =
            default.map(|anchor| self.anchor_rect(layout, context, anchor, index, &mut offsets));
        let scrollers = default.map(|anchor| context.scrollers(layout, anchor, index));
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
            scrollers: scrollers.clone().unwrap_or_default(),
            axes: Point {
                x: region.is_some(),
                y: region.is_some(),
            },
            offsets,
        };
        let computed = self.derived_style(document, option, |builder| {
            resolve_anchor_functions(builder, &mut query);
        });
        let mut axes = query.axes;
        let offsets = query.offsets;
        let mut center = Point { x: None, y: None };
        let used = self.derived_style(document, &computed, |builder| {
            if let Some((x, y, _)) = region {
                apply_area_alignment(builder, x, y, cb_mode);
            }
            if let Some(anchor) = anchor {
                center = apply_anchor_center(builder, anchor, cb_mode);
            }
        });
        axes.x |= center.x.is_some();
        axes.y |= center.y.is_some();
        let scroll = default
            .zip(scrollers)
            .map(|(anchor, scrollers)| AnchorScroll {
                remembered: offsets
                    .get(&layout.boxes[anchor].element)
                    .copied()
                    .unwrap_or(Point::ZERO),
                scrollers,
                axes,
            });
        let imcb = inset_modified_area(&used, area);
        let used = self.stretch_limits(document, used, imcb, area);
        Prepared {
            used,
            computed,
            area,
            center,
            imcb,
            limit: cb,
            scroll,
            offsets,
        }
    }

    fn stretch_limits(
        &self,
        document: NodeId,
        style: Arc<ComputedValues>,
        imcb: Rect<f32>,
        area: Rect<f32>,
    ) -> Arc<ComputedValues> {
        let stretches =
            |size: &StyleSize| matches!(size, StyleSize::Stretch | StyleSize::WebkitFillAvailable);
        let max_stretches =
            |size: &MaxSize| matches!(size, MaxSize::Stretch | MaxSize::WebkitFillAvailable);
        let position = style.get_position();
        if !stretches(&position.min_width)
            && !stretches(&position.min_height)
            && !max_stretches(&position.max_width)
            && !max_stretches(&position.max_height)
        {
            return style;
        }
        let basis = CSSPixelLength::new(area.right - area.left);
        let margin = |side: PhysicalSide| match style.get_margin().get_margin(side) {
            Margin::LengthPercentage(value) => value.resolve(basis).px(),
            _ => 0.0,
        };
        let content_box = style.get_position().box_sizing == BoxSizing::ContentBox;
        let edges = |start: PhysicalSide, end: PhysicalSide| {
            if !content_box {
                return 0.0;
            }
            let padding = style.get_padding();
            let border = style.get_border();
            [start, end]
                .iter()
                .map(|&side| {
                    let padding = match side {
                        PhysicalSide::Top => &padding.padding_top,
                        PhysicalSide::Right => &padding.padding_right,
                        PhysicalSide::Bottom => &padding.padding_bottom,
                        PhysicalSide::Left => &padding.padding_left,
                    };
                    let width = match side {
                        PhysicalSide::Top => &border.border_top_width,
                        PhysicalSide::Right => &border.border_right_width,
                        PhysicalSide::Bottom => &border.border_bottom_width,
                        PhysicalSide::Left => &border.border_left_width,
                    };
                    padding.0.resolve(basis).px() + width.0.to_f32_px()
                })
                .sum::<f32>()
        };
        let width = (imcb.right
            - imcb.left
            - margin(PhysicalSide::Left)
            - margin(PhysicalSide::Right)
            - edges(PhysicalSide::Left, PhysicalSide::Right))
        .max(0.0);
        let height = (imcb.bottom
            - imcb.top
            - margin(PhysicalSide::Top)
            - margin(PhysicalSide::Bottom)
            - edges(PhysicalSide::Top, PhysicalSide::Bottom))
        .max(0.0);
        let length = |value: f32| NonNegative(LengthPercentage::new_length(Length::new(value)));
        self.derived_style(document, &style, |builder| {
            let position = builder.mutate_position();
            if stretches(&position.min_width) {
                position.set_min_width(StyleSize::LengthPercentage(length(width)));
            }
            if stretches(&position.min_height) {
                position.set_min_height(StyleSize::LengthPercentage(length(height)));
            }
            if max_stretches(&position.max_width) {
                position.set_max_width(MaxSize::LengthPercentage(length(width)));
            }
            if max_stretches(&position.max_height) {
                position.set_max_height(MaxSize::LengthPercentage(length(height)));
            }
        })
    }

    pub fn record_position_options(&mut self, document: NodeId) {
        if self
            .layouts
            .get(&document)
            .is_some_and(|layout| layout.anchored.is_empty())
        {
            return;
        }
        let Some(layout) = self.document_layout(document) else {
            return;
        };
        let keys: Vec<BoxKey> = layout
            .anchored
            .keys()
            .map(|&index| box_key(layout, index))
            .collect();
        for key in keys {
            if let Some(memory) = self.anchor_memory.get_mut(&key) {
                memory.successful = Some(memory.option);
            }
        }
    }

    pub(crate) fn anchored_style(
        &mut self,
        element: NodeId,
        pseudo: Option<&str>,
        style: &ComputedValues,
    ) -> Option<Arc<ComputedValues>> {
        if !is_absolutely_positioned(style) || !uses_anchors(style) {
            return None;
        }
        let document = self.owner_document(element);
        let layout = self.document_layout(document)?;
        let index = layout.box_of(element, pseudo)?;
        Some(layout.anchored.get(&index)?.computed.clone())
    }
}

fn try_order(prepared: &[Prepared], order: PositionTryOrder, cb_mode: WritingMode) -> Vec<usize> {
    let mut positions: Vec<usize> = (0..prepared.len()).collect();
    let horizontal = match order {
        PositionTryOrder::Normal => return positions,
        PositionTryOrder::MostWidth => true,
        PositionTryOrder::MostHeight => false,
        PositionTryOrder::MostBlockSize => cb_mode.is_vertical(),
        PositionTryOrder::MostInlineSize => !cb_mode.is_vertical(),
    };
    let size = |imcb: &Rect<f32>| {
        if horizontal {
            imcb.right - imcb.left
        } else {
            imcb.bottom - imcb.top
        }
    };
    positions.sort_by(|&a, &b| size(&prepared[b].imcb).total_cmp(&size(&prepared[a].imcb)));
    positions
}

fn scrollable_containing_block(
    layout: &DocumentLayout,
    container: usize,
    cb: Rect<f32>,
) -> Rect<f32> {
    let item = &layout.boxes[container];
    let basis = content_size(item);
    let padding = item.layout.padding;
    item.children
        .iter()
        .map(|&child| &layout.boxes[child])
        .filter(|child| !child.out_of_flow)
        .fold(cb, |area, child| {
            let outer = margin_box(child);
            let shift = relative_offset(&child.style, basis);
            Rect {
                right: area.right.max(outer.right - shift.x + padding.right),
                bottom: area.bottom.max(outer.bottom - shift.y + padding.bottom),
                ..area
            }
        })
}

fn transformed_rect(
    layout: &DocumentLayout,
    context: &Context,
    anchor: usize,
    positioned: usize,
) -> Rect<f32> {
    let rect = border_box(&layout.boxes[anchor]);
    let target = context.containers[positioned];
    let mut matrix: Option<Transform3D<f64>> = None;
    let mut current = Some(anchor);
    while let Some(index) = current {
        if Some(index) == target {
            break;
        }
        if let Some(own) = box_transform(&layout.boxes[index]) {
            matrix = Some(matrix.map_or(own, |inner| inner.then(&own)));
        }
        current = context.containers[index];
    }
    let Some(matrix) = matrix else {
        return rect;
    };
    let corners = [
        (rect.left, rect.top),
        (rect.right, rect.top),
        (rect.right, rect.bottom),
        (rect.left, rect.bottom),
    ]
    .map(|(x, y)| {
        matrix
            .transform_point2d(euclid::default::Point2D::new(f64::from(x), f64::from(y)))
            .map_or((x, y), |point| {
                #[allow(clippy::cast_possible_truncation)]
                (point.x as f32, point.y as f32)
            })
    });
    corners.iter().fold(
        Rect {
            left: f32::INFINITY,
            right: f32::NEG_INFINITY,
            top: f32::INFINITY,
            bottom: f32::NEG_INFINITY,
        },
        |bounds, &(x, y)| Rect {
            left: bounds.left.min(x),
            right: bounds.right.max(x),
            top: bounds.top.min(y),
            bottom: bounds.bottom.max(y),
        },
    )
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

fn fits(layout: &DocumentLayout, index: usize, imcb: Rect<f32>, shift: Point<f32>) -> bool {
    const EPSILON: f32 = 0.01;
    if imcb.right < imcb.left || imcb.bottom < imcb.top {
        return false;
    }
    let outer = margin_box(&layout.boxes[index]);
    outer.left + shift.x >= imcb.left - EPSILON
        && outer.right + shift.x <= imcb.right + EPSILON
        && outer.top + shift.y >= imcb.top - EPSILON
        && outer.bottom + shift.y <= imcb.bottom + EPSILON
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
    let limit = logical_area(&layout.boxes[owner], mode, option.limit);
    layout.boxes[index].overflow_limit = Some(Rect {
        left: limit.offset.x,
        right: limit.offset.x + limit.size.width,
        top: limit.offset.y,
        bottom: limit.offset.y + limit.size.height,
    });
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
    scrollers: Vec<Scroller>,
    axes: Point<bool>,
    offsets: HashMap<NodeId, Point<f32>>,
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
        let rect = self.tree.anchor_rect(
            self.layout,
            self.context,
            target,
            self.index,
            &mut self.offsets,
        );
        let horizontal = is_horizontal(property);
        if self.default.is_some() {
            let nearest = |scrollers: &[Scroller]| {
                scrollers
                    .iter()
                    .find(|scroller| {
                        if horizontal {
                            scroller.axes.x
                        } else {
                            scroller.axes.y
                        }
                    })
                    .map(|scroller| scroller.element)
            };
            let theirs = self.context.scrollers(self.layout, target, self.index);
            if nearest(&theirs) == nearest(&self.scrollers) {
                if horizontal {
                    self.axes.x = true;
                } else {
                    self.axes.y = true;
                }
            }
        }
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
