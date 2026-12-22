use style::computed_values::position::T as Position;
use style::logical_geometry::PhysicalSide;
use style::properties::ComputedValues;
use style::stylesheets::container_rule::ContainerScrollState;
use style::values::computed::CSSPixelLength;
use style::values::computed::position::Inset;
use style::values::generics::length::GenericLengthPercentageOrAuto;
use style::values::specified::box_::{DisplayInside, ScrollSnapAlign};
use style_traits::ToCss;
use stylo_taffy::{TaffyStyloStyle, WritingModeExt};
use taffy::{
    CoreStyle, Direction, FlexDirection, FlexWrap, FlexboxContainerStyle, Overflow, Point, Rect,
    Size,
};

use super::{
    DocumentLayout, Kind, LayoutBox, border_box, content_box, has_area, margin_box, opposite,
    padding_box, paint_children, text_rect, unite,
};
use crate::ensure_sufficient_stack;
use crate::tree::{NodeId, Tree};

pub(super) fn is_scroll_container(item: &LayoutBox) -> bool {
    if item.kind == Kind::Replaced {
        return false;
    }
    let overflow = TaffyStyloStyle::new(&*item.style, item.flags).overflow();
    overflow.x.is_scroll_container() || overflow.y.is_scroll_container()
}

pub(super) fn scroll_origin_is_end(item: &LayoutBox) -> Point<bool> {
    let mode = item.style.writing_mode;
    let inline = mode.inline_start_physical_side();
    let block = mode.block_start_physical_side();
    let sides = if item.style.get_box().display.inside() == DisplayInside::Flex {
        let style = TaffyStyloStyle::new(&*item.style, item.flags);
        let (main, cross) = match style.flex_direction() {
            FlexDirection::Row => (inline, block),
            FlexDirection::RowReverse => (opposite(inline), block),
            FlexDirection::Column => (block, inline),
            FlexDirection::ColumnReverse => (opposite(block), inline),
        };
        if style.flex_wrap() == FlexWrap::WrapReverse {
            [main, opposite(cross)]
        } else {
            [main, cross]
        }
    } else {
        [inline, block]
    };
    Point {
        x: sides.contains(&PhysicalSide::Right),
        y: sides.contains(&PhysicalSide::Bottom),
    }
}

fn line_boxes(item: &LayoutBox) -> Option<Rect<f32>> {
    let text = item.text.as_deref()?;
    let size = item.style.writing_mode.logical_size(item.layout.size);
    let edges = item
        .style
        .writing_mode
        .logical_size((item.layout.border + item.layout.padding).sum_axes());
    let inline = (size.width - edges.width).max(0.0);
    let rtl = TaffyStyloStyle::new(&*item.style, item.flags).direction() == Direction::Rtl;
    text.lines()
        .map(|line| {
            let metrics = line.metrics();
            let start = metrics.offset + if rtl { metrics.hanging_advance } else { 0.0 };
            let end = start + metrics.advance - metrics.hanging_advance;
            let left = start.min(0.0);
            let [x, y, width, height] = text_rect(
                item,
                left,
                metrics.block_min_coord,
                end.max(inline) - left,
                metrics.block_max_coord - metrics.block_min_coord,
            );
            Rect {
                left: x,
                right: x + width,
                top: y,
                bottom: y + height,
            }
        })
        .reduce(Rect::union)
}

fn scroll_padding(style: &ComputedValues, side: PhysicalSide, basis: f32) -> f32 {
    let padding = style.get_padding();
    let value = match side {
        PhysicalSide::Top => &padding.scroll_padding_top,
        PhysicalSide::Right => &padding.scroll_padding_right,
        PhysicalSide::Bottom => &padding.scroll_padding_bottom,
        PhysicalSide::Left => &padding.scroll_padding_left,
    };
    match value {
        GenericLengthPercentageOrAuto::LengthPercentage(value) => {
            value.0.resolve(CSSPixelLength::new(basis)).px()
        }
        GenericLengthPercentageOrAuto::Auto => 0.0,
    }
}

fn scroll_margin(style: &ComputedValues, side: PhysicalSide) -> f32 {
    let margin = style.get_margin();
    match side {
        PhysicalSide::Top => margin.scroll_margin_top.px(),
        PhysicalSide::Right => margin.scroll_margin_right.px(),
        PhysicalSide::Bottom => margin.scroll_margin_bottom.px(),
        PhysicalSide::Left => margin.scroll_margin_left.px(),
    }
}

pub(super) fn scroll_size(layout: &DocumentLayout, index: usize, extent: Size<f32>) -> [f32; 2] {
    let item = &layout.boxes[index];
    let own = padding_box(item);
    let overflow = scrollable_overflow(layout, index).map_or(own, |area| area.union(own));
    let end = scroll_origin_is_end(item);
    [
        if end.x {
            own.right - overflow.left
        } else {
            overflow.right - own.left
        }
        .max(own.right - own.left)
        .max(extent.width),
        if end.y {
            own.bottom - overflow.top
        } else {
            overflow.bottom - own.top
        }
        .max(own.bottom - own.top)
        .max(extent.height),
    ]
}

fn scrollable_overflow(layout: &DocumentLayout, index: usize) -> Option<Rect<f32>> {
    *layout.boxes[index].scrollable_overflow.get_or_init(|| {
        layout.has_scrollable_overflow.set(true);
        own_scrollable_overflow(layout, index)
    })
}

fn own_scrollable_overflow(layout: &DocumentLayout, index: usize) -> Option<Rect<f32>> {
    let item = &layout.boxes[index];
    let own = padding_box(item);
    let scroller = is_scroll_container(item);
    let end = scroll_origin_is_end(item);
    let items_have_margin_areas = matches!(item.kind, Kind::Flex | Kind::Grid);
    let lines = line_boxes(item);
    let mut area = has_area(own).then_some(own);
    if let Some(lines) = lines {
        area = Some(unite(area, lines));
    }
    let mut inflow = lines;
    for child in paint_children(layout, index) {
        let child_box = &layout.boxes[child];
        let outer = border_box(child_box);
        let unreachable = (if end.x {
            outer.left > own.right
        } else {
            outer.right < own.left
        }) || (if end.y {
            outer.top > own.bottom
        } else {
            outer.bottom < own.top
        });
        if scroller && unreachable {
            continue;
        }
        if has_area(outer) {
            area = Some(unite(area, outer));
            if !child_box.out_of_flow {
                inflow = Some(unite(inflow, margin_box(child_box)));
            }
        }
        if items_have_margin_areas && !child_box.out_of_flow {
            area = Some(unite(area, margin_box(child_box)));
        }
        let style = TaffyStyloStyle::new(&*child_box.style, child_box.flags);
        if is_scroll_container(child_box) || style.contain().contains_scrollable_overflow() {
            continue;
        }
        let overflow = child_box.style.writing_mode.logical_point(style.overflow());
        let Some(mut inner) = ensure_sufficient_stack(|| scrollable_overflow(layout, child)) else {
            continue;
        };
        let clip = padding_box(child_box);
        if overflow.x != Overflow::Visible {
            inner.left = inner.left.max(clip.left);
            inner.right = inner.right.min(clip.right);
        }
        if overflow.y != Overflow::Visible {
            inner.top = inner.top.max(clip.top);
            inner.bottom = inner.bottom.min(clip.bottom);
        }
        if has_area(inner) {
            area = Some(unite(area, inner));
        }
    }
    if scroller && let Some(inflow) = inflow {
        let padding = item.layout.padding;
        area = Some(unite(
            area,
            Rect {
                left: inflow.left - padding.left,
                right: inflow.right + padding.right,
                top: inflow.top - padding.top,
                bottom: inflow.bottom + padding.bottom,
            },
        ));
    }
    area
}

impl Tree {
    pub(super) fn is_element_scroller(
        &self,
        layout: &DocumentLayout,
        document: NodeId,
        index: usize,
    ) -> bool {
        let item = &layout.boxes[index];
        item.parent.is_some()
            && is_scroll_container(item)
            && (Some(item.element) != self.body(document)
                || self
                    .document_element(document)
                    .and_then(|html| layout.principal.get(&html))
                    .is_some_and(|&root| {
                        let root = &layout.boxes[root];
                        let overflow = TaffyStyloStyle::new(&*root.style, root.flags).overflow();
                        overflow.x != Overflow::Visible || overflow.y != Overflow::Visible
                    }))
    }

    fn scrollport(
        &self,
        layout: &DocumentLayout,
        document: NodeId,
        index: usize,
    ) -> (usize, Rect<f32>) {
        let scroller = std::iter::successors(layout.boxes[index].parent, |&parent| {
            layout.boxes[parent].parent
        })
        .find(|&ancestor| self.is_element_scroller(layout, document, ancestor));
        let offset = |element: Option<NodeId>| {
            element
                .and_then(|element| self.store.scroll_positions.get(&element))
                .map_or([0.0; 2], |&(offset, _)| offset)
        };
        if let Some(scroller) = scroller {
            let port = padding_box(&layout.boxes[scroller]);
            let [x, y] = offset(Some(layout.boxes[scroller].element));
            return (
                scroller,
                Rect {
                    left: port.left + x,
                    right: port.right + x,
                    top: port.top + y,
                    bottom: port.bottom + y,
                },
            );
        }
        let (width, height) = layout.key.viewport;
        let [x, y] = offset(self.document_element(document));
        (
            usize::MAX,
            Rect {
                left: x,
                right: x + width,
                top: y,
                bottom: y + height,
            },
        )
    }

    pub(super) fn sticky_offset(
        &self,
        layout: &DocumentLayout,
        document: NodeId,
        index: usize,
    ) -> Point<f32> {
        let item = &layout.boxes[index];
        if item.style.get_box().position != Position::Sticky {
            return Point::ZERO;
        }
        let (_, port) = self.scrollport(layout, document, index);
        let Some(container) =
            std::iter::successors(item.parent, |&parent| layout.boxes[parent].parent)
                .find(|&ancestor| layout.boxes[ancestor].kind != Kind::Inline)
        else {
            return Point::ZERO;
        };
        let area = content_box(&layout.boxes[container]);
        let area = if is_scroll_container(&layout.boxes[container]) {
            scrollable_overflow(layout, container).map_or(area, |overflow| overflow.union(area))
        } else {
            area
        };
        let outer = border_box(item);
        let margin = item.layout.margin;
        let insets = item.style.get_position();
        let inset = |value: &Inset, basis: f32| match value {
            Inset::LengthPercentage(value) => Some(value.resolve(CSSPixelLength::new(basis)).px()),
            _ => None,
        };
        let axis = |start: Option<f32>,
                    end: Option<f32>,
                    port: (f32, f32),
                    outer: (f32, f32),
                    area: (f32, f32),
                    margin: (f32, f32)| {
            let mut shift = 0.0_f32;
            if let Some(start) = start
                && outer.0 < port.0 + start
            {
                shift = (port.0 + start - outer.0)
                    .min(area.1 - margin.1 - outer.1)
                    .max(0.0);
            }
            if let Some(end) = end
                && outer.1 + shift > port.1 - end
            {
                shift = (port.1 - end - outer.1)
                    .max(area.0 + margin.0 - outer.0)
                    .min(shift);
            }
            shift
        };
        let width = port.right - port.left;
        let height = port.bottom - port.top;
        Point {
            x: axis(
                inset(&insets.left, width),
                inset(&insets.right, width),
                (port.left, port.right),
                (outer.left, outer.right),
                (area.left, area.right),
                (margin.left, margin.right),
            ),
            y: axis(
                inset(&insets.top, height),
                inset(&insets.bottom, height),
                (port.top, port.bottom),
                (outer.top, outer.bottom),
                (area.top, area.bottom),
                (margin.top, margin.bottom),
            ),
        }
    }

    pub(super) fn sticky_shift(
        &self,
        layout: &DocumentLayout,
        document: NodeId,
        index: usize,
    ) -> Point<f32> {
        if !layout.sticky && layout.anchored.is_empty() {
            return Point::ZERO;
        }
        std::iter::successors(Some(index), |&parent| layout.boxes[parent].parent).fold(
            Point::ZERO,
            |shift, box_index| {
                let sticky = if layout.sticky {
                    self.sticky_offset(layout, document, box_index)
                } else {
                    Point::ZERO
                };
                let anchored = layout
                    .anchored
                    .get(&box_index)
                    .map_or(Point::ZERO, |anchored| self.anchor_shift(anchored));
                Point {
                    x: shift.x + sticky.x + anchored.x,
                    y: shift.y + sticky.y + anchored.y,
                }
            },
        )
    }

    fn snap_container<'a>(
        &self,
        layout: &'a DocumentLayout,
        document: NodeId,
        scroller: usize,
    ) -> Option<&'a LayoutBox> {
        if scroller == usize::MAX {
            let html = self.document_element(document)?;
            return layout
                .principal
                .get(&html)
                .map(|&index| &layout.boxes[index]);
        }
        layout.boxes.get(scroller)
    }

    fn snapport(&self, layout: &DocumentLayout, document: NodeId, scroller: usize) -> Rect<f32> {
        let port = if scroller == usize::MAX {
            let (width, height) = layout.key.viewport;
            Rect {
                left: 0.0,
                right: width,
                top: 0.0,
                bottom: height,
            }
        } else {
            padding_box(&layout.boxes[scroller])
        };
        let Some(item) = self.snap_container(layout, document, scroller) else {
            return port;
        };
        let width = port.right - port.left;
        let height = port.bottom - port.top;
        Rect {
            left: port.left + scroll_padding(&item.style, PhysicalSide::Left, width),
            right: port.right - scroll_padding(&item.style, PhysicalSide::Right, width),
            top: port.top + scroll_padding(&item.style, PhysicalSide::Top, height),
            bottom: port.bottom - scroll_padding(&item.style, PhysicalSide::Bottom, height),
        }
    }

    fn snap_positions(
        &self,
        layout: &DocumentLayout,
        document: NodeId,
        scroller: usize,
        target: usize,
    ) -> Point<Option<f32>> {
        let Some(container) = self.snap_container(layout, document, scroller) else {
            return Point { x: None, y: None };
        };
        let item = &layout.boxes[target];
        let align = item.style.get_box().scroll_snap_align.to_css_string();
        let mut words = align.split_whitespace();
        let block = words.next().unwrap_or("none").to_owned();
        let inline = words.next().map_or_else(|| block.clone(), str::to_owned);
        let (x, y) = if container.style.writing_mode.is_vertical() {
            (block, inline)
        } else {
            (inline, block)
        };
        let port = self.snapport(layout, document, scroller);
        let outer = border_box(item);
        let area = Rect {
            left: outer.left - scroll_margin(&item.style, PhysicalSide::Left),
            right: outer.right + scroll_margin(&item.style, PhysicalSide::Right),
            top: outer.top - scroll_margin(&item.style, PhysicalSide::Top),
            bottom: outer.bottom + scroll_margin(&item.style, PhysicalSide::Bottom),
        };
        let position = |keyword: &str, start: f32, end: f32, from: f32, to: f32| match keyword {
            "start" => Some(start - from),
            "end" => Some(end - to),
            "center" => Some((start + end - from - to) / 2.0),
            _ => None,
        };
        Point {
            x: position(&x, area.left, area.right, port.left, port.right),
            y: position(&y, area.top, area.bottom, port.top, port.bottom),
        }
    }

    fn snap_axes(
        &self,
        layout: &DocumentLayout,
        document: NodeId,
        scroller: usize,
    ) -> (Point<bool>, bool) {
        let Some(item) = self.snap_container(layout, document, scroller) else {
            return (Point { x: false, y: false }, false);
        };
        let value = item.style.get_box().scroll_snap_type.to_css_string();
        let vertical = item.style.writing_mode.is_vertical();
        let axes = match value.split_whitespace().next().unwrap_or("none") {
            "x" => Point { x: true, y: false },
            "y" => Point { x: false, y: true },
            "block" => Point {
                x: vertical,
                y: !vertical,
            },
            "inline" => Point {
                x: !vertical,
                y: vertical,
            },
            "both" => Point { x: true, y: true },
            _ => Point { x: false, y: false },
        };
        (axes, value.contains("mandatory"))
    }

    fn scroll_limits(
        &self,
        layout: &DocumentLayout,
        document: NodeId,
        scroller: usize,
    ) -> [f32; 2] {
        if scroller == usize::MAX {
            let Some(&index) = self
                .document_element(document)
                .and_then(|html| layout.principal.get(&html))
            else {
                return [0.0; 2];
            };
            let scroll = scroll_size(layout, index, layout.extent);
            let (width, height) = layout.key.viewport;
            return [(scroll[0] - width).max(0.0), (scroll[1] - height).max(0.0)];
        }
        let own = padding_box(&layout.boxes[scroller]);
        let scroll = scroll_size(layout, scroller, Size::ZERO);
        [
            (scroll[0] - (own.right - own.left)).max(0.0),
            (scroll[1] - (own.bottom - own.top)).max(0.0),
        ]
    }

    pub fn snap_destination(&mut self, element: NodeId, offset: [f32; 2]) -> [f32; 2] {
        let document = self.owner_document(element);
        if self.document_layout(document).is_none() {
            return offset;
        }
        let Some(layout) = self.layouts.get(&document) else {
            return offset;
        };
        let scroller = if self.document_element(document) == Some(element) {
            usize::MAX
        } else if let Some(&index) = layout.principal.get(&element) {
            index
        } else {
            return offset;
        };
        let (axes, mandatory) = self.snap_axes(layout, document, scroller);
        if !axes.x && !axes.y {
            return offset;
        }
        let port = self.snapport(layout, document, scroller);
        let limits = self.scroll_limits(layout, document, scroller);
        let enabled = [axes.x, axes.y];
        let mut best: [Option<f32>; 2] = [None, None];
        let none_align = ScrollSnapAlign::none();
        for target in 0..layout.boxes.len() {
            if layout.boxes[target].style.get_box().scroll_snap_align == none_align
                || self.scrollport(layout, document, target).0 != scroller
            {
                continue;
            }
            let positions = self.snap_positions(layout, document, scroller, target);
            for (axis, position) in [positions.x, positions.y].into_iter().enumerate() {
                let Some(position) = position.filter(|_| enabled[axis]) else {
                    continue;
                };
                let position = position.clamp(0.0, limits[axis]);
                if best[axis].is_none_or(|current| {
                    (position - offset[axis]).abs() < (current - offset[axis]).abs()
                }) {
                    best[axis] = Some(position);
                }
            }
        }
        let size = [port.right - port.left, port.bottom - port.top];
        let mut result = offset;
        for axis in 0..2 {
            if let Some(position) = best[axis]
                && (mandatory || (position - offset[axis]).abs() <= size[axis] / 2.0)
            {
                result[axis] = position;
            }
        }
        result
    }

    fn snapped(&self, layout: &DocumentLayout, document: NodeId, index: usize) -> Point<bool> {
        if layout.boxes[index]
            .style
            .get_box()
            .scroll_snap_align
            .to_css_string()
            == "none"
        {
            return Point { x: false, y: false };
        }
        let (scroller, _) = self.scrollport(layout, document, index);
        let (axes, _) = self.snap_axes(layout, document, scroller);
        let element = if scroller == usize::MAX {
            self.document_element(document)
        } else {
            Some(layout.boxes[scroller].element)
        };
        let offset = element
            .and_then(|element| self.store.scroll_positions.get(&element))
            .map_or([0.0; 2], |&(offset, _)| offset);
        let limits = self.scroll_limits(layout, document, scroller);
        let positions = self.snap_positions(layout, document, scroller, index);
        let matches = |position: Option<f32>, axis: usize| {
            position.is_some_and(|position| {
                (position.clamp(0.0, limits[axis]) - offset[axis]).abs() < 0.5
            })
        };
        Point {
            x: axes.x && matches(positions.x, 0),
            y: axes.y && matches(positions.y, 1),
        }
    }

    pub(super) fn scroll_state(
        &self,
        layout: &DocumentLayout,
        document: NodeId,
        element: NodeId,
        index: usize,
    ) -> ContainerScrollState {
        let item = &layout.boxes[index];
        let stuck = self.sticky_offset(layout, document, index);
        let mut state = ContainerScrollState::empty();
        state.set(ContainerScrollState::STUCK_TOP, stuck.y > 0.0);
        state.set(ContainerScrollState::STUCK_BOTTOM, stuck.y < 0.0);
        state.set(ContainerScrollState::STUCK_LEFT, stuck.x > 0.0);
        state.set(ContainerScrollState::STUCK_RIGHT, stuck.x < 0.0);
        let snapped = self.snapped(layout, document, index);
        state.set(ContainerScrollState::SNAPPED_X, snapped.x);
        state.set(ContainerScrollState::SNAPPED_Y, snapped.y);
        let html = self.document_element(document);
        let propagated = self.body(document) == Some(element)
            && html
                .and_then(|html| layout.principal.get(&html))
                .is_some_and(|&root| {
                    let root = &layout.boxes[root];
                    let overflow = TaffyStyloStyle::new(&*root.style, root.flags).overflow();
                    overflow.x == Overflow::Visible && overflow.y == Overflow::Visible
                });
        let (client, scroll, end) = if html == Some(element) {
            let (width, height) = layout.key.viewport;
            (
                [width, height],
                scroll_size(layout, index, layout.extent),
                Point { x: false, y: false },
            )
        } else if is_scroll_container(item) && !propagated {
            let own = padding_box(item);
            let scroll = scroll_size(layout, index, Size::ZERO);
            (
                [
                    (own.right - own.left).round(),
                    (own.bottom - own.top).round(),
                ],
                [scroll[0].round(), scroll[1].round()],
                scroll_origin_is_end(item),
            )
        } else {
            return state;
        };
        let (offset, scrolled) = self
            .store
            .scroll_positions
            .get(&element)
            .copied()
            .unwrap_or_default();
        let range = |axis: usize, from_end: bool| {
            let limit = (scroll[axis] - client[axis]).max(0.0);
            if from_end {
                [-limit, 0.0]
            } else {
                [0.0, limit]
            }
        };
        let [left, right] = range(0, end.x);
        let [top, bottom] = range(1, end.y);
        state |= ContainerScrollState::from_bits_truncate(u16::from(scrolled) << 4);
        state.set(ContainerScrollState::SCROLLABLE_TOP, offset[1] > top);
        state.set(ContainerScrollState::SCROLLABLE_BOTTOM, offset[1] < bottom);
        state.set(ContainerScrollState::SCROLLABLE_LEFT, offset[0] > left);
        state.set(ContainerScrollState::SCROLLABLE_RIGHT, offset[0] < right);
        state
    }

    pub fn set_scroll_position(&mut self, element: NodeId, offset: [f32; 2], scrolled: u8) {
        if self
            .store
            .scroll_positions
            .insert(element, (offset, scrolled))
            == Some((offset, scrolled))
        {
            return;
        }
        let document = self.owner_document(element);
        if self.layouts.get(&document).is_some_and(|layout| {
            layout
                .anchored
                .values()
                .any(|anchored| anchored.options > 1)
        }) {
            self.store.bump_data_version(document);
        }
        if !self.layout_fresh(document) {
            return;
        }
        let (Some(layout), Some(states)) = (
            self.layouts.get(&document),
            self.store.container_scroll_states.get(&document),
        ) else {
            return;
        };
        let changed: Vec<(NodeId, ContainerScrollState)> = states
            .iter()
            .filter_map(|(&container, &old)| {
                let &index = layout.principal.get(&container)?;
                let state = self.scroll_state(layout, document, container, index);
                (state != old).then_some((container, state))
            })
            .collect();
        if changed.is_empty() {
            return;
        }
        if let Some(states) = self.store.container_scroll_states.get_mut(&document) {
            states.extend(changed);
        }
        self.store.bump_attribute_version(document);
    }
}
