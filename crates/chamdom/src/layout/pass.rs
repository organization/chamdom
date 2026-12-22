use parley::{AlignmentOptions, Layout as TextLayout, PositionedLayoutItem};
use style::Atom;
use style::properties::ComputedValues;
use style::values::computed::CSSPixelLength;
use style::values::computed::ContainerType;
use style::values::computed::length_percentage::CalcLengthPercentage;
use style::values::specified::box_::Contain;
use stylo_taffy::{TaffyStyloStyle, WritingModeExt};
use taffy::{
    AvailableSpace, AxisStaticEdge, AxisStaticPosition, BlockContext, BoxSizing, CacheTree,
    CalcHandle, CoreStyle, DetailedGridInfo, FlexDirection, FlexboxContainerStyle, Layout,
    LayoutBlockContainer, LayoutContainingBlock, LayoutFlexboxContainer, LayoutGridContainer,
    LayoutInput, LayoutOutput, LayoutPartialTree, Line, MaybeMath, MaybeResolve, OofCandidate,
    OofPositioningArea, Point, Rect, RequestedAxis, ResolveOrZero, RunMode, ScrollableOverflow,
    Size, SizingMode, TraversePartialTree, TraverseTree, compute_block_layout,
    compute_cached_layout, compute_flexbox_layout, compute_grid_layout, compute_hidden_layout,
    compute_leaf_layout, compute_oof_layout,
};

use super::text_style::alignment;
use super::{InlinePerformed, Kind, Layer, LayoutBox, relative_offset, takes_size_containment};
use crate::ensure_sufficient_stack;

pub(super) fn taffy_id(index: usize) -> taffy::NodeId {
    taffy::NodeId::from(index)
}

pub(super) fn box_index(node: taffy::NodeId) -> usize {
    usize::from(node)
}

fn inline_index(id: u64) -> usize {
    usize::try_from(id).expect("inline box ids are box indices")
}

fn resolve_calc(calc: CalcHandle, basis: f32) -> f32 {
    // SAFETY: stylo_taffy only hands taffy pointers to the `CalcLengthPercentage` values of the
    // styles it wraps, and those styles outlive the layout pass.
    let calc = unsafe { &*calc.ptr().cast::<CalcLengthPercentage>() };
    calc.resolve(CSSPixelLength::new(basis)).px()
}

fn size_containment(style: &ComputedValues) -> Size<bool> {
    let style = style.get_box();
    if !takes_size_containment(style.display) {
        return Size {
            width: false,
            height: false,
        };
    }
    Size {
        width: style.container_type.is_size_container_type()
            || style.contain.contains(Contain::INLINE_SIZE),
        height: style.container_type.intersects(ContainerType::SIZE)
            || style.contain.contains(Contain::BLOCK_SIZE),
    }
}

fn set_inline_sizes(text: &mut TextLayout<u32>, sizes: &[Size<f32>]) {
    for (index, size) in sizes.iter().enumerate() {
        text.edit_inline_box(index, |inline_box| {
            inline_box.width = size.width;
            inline_box.height = size.height;
        });
    }
}

pub(super) fn break_lines(text: &mut TextLayout<u32>, width: f32, style: &ComputedValues) {
    text.set_alignment(
        alignment(style.get_inherited_text().slow_clone_text_align()),
        AlignmentOptions::default(),
    );
    text.break_all_lines(Some(width));
}

pub(super) fn to_physical(item: &mut LayoutBox, container_width: f32) {
    item.layout = item.logical;
    let mode = item.context;
    if !mode.is_vertical() {
        return;
    }
    let layout = &mut item.layout;
    let size = layout.size.transpose();
    layout.location = Point {
        x: if mode.is_vertical_lr() {
            layout.location.y
        } else {
            container_width - layout.location.y - size.width
        },
        y: layout.location.x,
    };
    layout.size = size;
    layout.scrollbar_size = layout.scrollbar_size.transpose();
    layout.border = mode.physical_rect(layout.border);
    layout.padding = mode.physical_rect(layout.padding);
    layout.margin = mode.physical_rect(layout.margin);
}

pub(super) fn place(boxes: &mut [LayoutBox], root: usize, root_parent: Point<f32>) {
    let mut stack = vec![(root, root_parent)];
    while let Some((index, parent)) = stack.pop() {
        let location = boxes[index].layout.location;
        let origin = Point {
            x: parent.x + location.x,
            y: parent.y + location.y,
        };
        boxes[index].origin = origin;
        let width = boxes[index].layout.size.width;
        for position in (0..boxes[index].hoisted.len()).rev() {
            let child = boxes[index].hoisted[position];
            to_physical(&mut boxes[child], width);
            stack.push((child, origin));
        }
        for position in (0..boxes[index].children.len()).rev() {
            let child = boxes[index].children[position];
            if !boxes[child].out_of_flow {
                to_physical(&mut boxes[child], width);
                stack.push((child, origin));
            }
        }
    }
}

pub(super) struct Pass<'a> {
    pub(super) boxes: &'a mut [LayoutBox],
}

type ChildIds<'a> =
    std::iter::Map<std::iter::Copied<std::slice::Iter<'a, usize>>, fn(usize) -> taffy::NodeId>;

impl Pass<'_> {
    fn style(&self, node: taffy::NodeId) -> TaffyStyloStyle<&ComputedValues> {
        let item = &self.boxes[box_index(node)];
        TaffyStyloStyle::new(&*item.style, item.flags)
    }

    fn item_style(&self, node: taffy::NodeId) -> TaffyStyloStyle<&ComputedValues> {
        let item = &self.boxes[box_index(node)];
        let mut style = TaffyStyloStyle::new_in(&*item.style, item.flags, item.context);
        style.align_axis_is_inline = item.parent.is_some_and(|parent| {
            let parent = &self.boxes[parent];
            parent.kind == Kind::Flex
                && matches!(
                    TaffyStyloStyle::new(&*parent.style, parent.flags).flex_direction(),
                    FlexDirection::Column | FlexDirection::ColumnReverse
                )
        });
        style
    }

    fn is_orthogonal(&self, node: taffy::NodeId) -> bool {
        let item = &self.boxes[box_index(node)];
        item.context.is_vertical() != item.style.writing_mode.is_vertical()
    }

    fn reverses_block(&self, node: taffy::NodeId, mut output: LayoutOutput) -> LayoutOutput {
        let item = &self.boxes[box_index(node)];
        if item.context.block_start_physical_side()
            != item.style.writing_mode.block_start_physical_side()
        {
            std::mem::swap(&mut output.top_margin, &mut output.bottom_margin);
        }
        output
    }

    fn orthogonal_layout(&mut self, node: taffy::NodeId, inputs: LayoutInput) -> LayoutOutput {
        let inputs = LayoutInput {
            axis: inputs.axis.transpose(),
            known_dimensions: inputs.known_dimensions.transpose(),
            known_dimensions_are_definite: inputs.known_dimensions_are_definite.transpose(),
            parent_size: inputs.parent_size.transpose(),
            available_space: inputs.available_space.transpose(),
            vertical_margins_are_collapsible: Line::FALSE,
            ..inputs
        };
        let output = ensure_sufficient_stack(|| {
            compute_cached_layout(self, node, inputs, |tree, node, inputs| {
                tree.dispatch(node, inputs, None)
            })
        });
        let mut outer = LayoutOutput::from_outer_size(output.size.transpose());
        outer.oof_candidates = output.oof_candidates;
        let context = self.boxes[box_index(node)].context;
        for candidate in outer.oof_candidates.as_mut_slice() {
            candidate.static_position = candidate.static_position.transpose();
            self.boxes[box_index(candidate.node)].context = context;
        }
        outer
    }

    fn dispatch(
        &mut self,
        node: taffy::NodeId,
        mut inputs: LayoutInput,
        block_context: Option<&mut BlockContext<'_>>,
    ) -> LayoutOutput {
        if inputs.run_mode == RunMode::PerformHiddenLayout {
            return compute_hidden_layout(self, node);
        }
        let contained = size_containment(&self.boxes[box_index(node)].style);
        let unknown = Size {
            width: contained.width && inputs.known_dimensions.width.is_none(),
            height: contained.height && inputs.known_dimensions.height.is_none(),
        };
        if unknown.width || unknown.height {
            let empty = compute_leaf_layout(
                LayoutInput {
                    run_mode: RunMode::ComputeSize,
                    axis: RequestedAxis::Both,
                    ..inputs
                },
                &self.style(node),
                resolve_calc,
                |_, _| Size::ZERO,
            )
            .size;
            if unknown.width {
                inputs.known_dimensions.width = Some(empty.width);
            }
            if unknown.height {
                inputs.known_dimensions.height = Some(empty.height);
            }
        }
        let mut output = match self.boxes[box_index(node)].kind {
            Kind::Replaced => {
                let item = &self.boxes[box_index(node)];
                let intrinsic = item.style.writing_mode.logical_size(item.intrinsic);
                let fills_width = item.fills_width;
                let keeps_ratio = item.keeps_ratio;
                let has_content = !item.children.is_empty();
                let style = self.style(node);
                let leaf = compute_leaf_layout(inputs, &style, resolve_calc, |known, available| {
                    match (known.width, known.height, available.width) {
                        (None, _, AvailableSpace::Definite(width)) if fills_width => Size {
                            width,
                            height: known
                                .height
                                .unwrap_or(width * intrinsic.height / intrinsic.width),
                        },
                        (Some(width), None, _) if keeps_ratio => Size {
                            width,
                            height: width * intrinsic.height / intrinsic.width,
                        },
                        (None, Some(height), _) if keeps_ratio => Size {
                            width: height * intrinsic.width / intrinsic.height,
                            height,
                        },
                        _ => Size {
                            width: known.width.unwrap_or(intrinsic.width),
                            height: known.height.unwrap_or(intrinsic.height),
                        },
                    }
                });
                if has_content && inputs.run_mode == RunMode::PerformLayout {
                    let mut content = compute_block_layout(
                        self,
                        node,
                        LayoutInput {
                            known_dimensions: leaf.size.map(Some),
                            ..inputs
                        },
                        None,
                    );
                    content.size = leaf.size;
                    content
                } else {
                    leaf
                }
            }
            Kind::Inline => self.inline_layout(node, inputs),
            Kind::Flex => compute_flexbox_layout(self, node, inputs),
            Kind::Grid => compute_grid_layout(self, node, inputs),
            Kind::FlowRoot => compute_block_layout(self, node, inputs, None),
            Kind::Flow => compute_block_layout(self, node, inputs, block_context),
        };
        if inputs.run_mode == RunMode::PerformLayout {
            let mut top_layer = Vec::new();
            let candidates = output.oof_candidates.take();
            for &candidate in &candidates {
                let item = &mut self.boxes[box_index(candidate.node)];
                item.candidate = Some(candidate);
                if item.layer == Layer::Top && self.boxes[box_index(node)].parent.is_some() {
                    top_layer.push(candidate);
                } else {
                    output.oof_candidates.push(candidate);
                }
            }
            compute_oof_layout(self, node, &mut output);
            for candidate in top_layer {
                output.oof_candidates.push(candidate);
            }
        }
        output
    }

    #[allow(clippy::too_many_lines)]
    fn inline_layout(&mut self, node: taffy::NodeId, inputs: LayoutInput) -> LayoutOutput {
        let index = box_index(node);
        let style = TaffyStyloStyle::new(self.boxes[index].style.clone(), self.boxes[index].flags);
        let parent_width = inputs.parent_size.width;
        let padding = style.padding().resolve_or_zero(parent_width, resolve_calc);
        let border = style.border().resolve_or_zero(parent_width, resolve_calc);
        let inset = padding + border;
        let edges = inset.sum_axes();
        let adjustment = if style.box_sizing() == BoxSizing::ContentBox {
            edges
        } else {
            Size::ZERO
        };
        let (size, min, max) = match inputs.sizing_mode {
            SizingMode::ContentSize => (inputs.known_dimensions, Size::NONE, Size::NONE),
            SizingMode::InherentSize => {
                let ratio = style.aspect_ratio();
                let size = style
                    .size()
                    .maybe_resolve(inputs.parent_size, resolve_calc)
                    .maybe_apply_aspect_ratio(ratio)
                    .maybe_add(adjustment);
                let min = style
                    .min_size()
                    .maybe_resolve(inputs.parent_size, resolve_calc)
                    .maybe_apply_aspect_ratio(ratio)
                    .maybe_add(adjustment);
                let max = style
                    .max_size()
                    .maybe_resolve(inputs.parent_size, resolve_calc)
                    .maybe_add(adjustment);
                (
                    inputs.known_dimensions.or(size.maybe_clamp(min, max)),
                    min,
                    max,
                )
            }
        };
        let available = size.width.map_or(
            match inputs.available_space.width {
                AvailableSpace::Definite(width) => {
                    AvailableSpace::Definite((width - edges.width).max(0.0))
                }
                other => other,
            },
            |width| {
                AvailableSpace::Definite(
                    (width.maybe_clamp(min.width, max.width) - edges.width).max(0.0),
                )
            },
        );
        let child_inputs = LayoutInput {
            known_dimensions: Size::NONE,
            parent_size: Size {
                width: available.into_option(),
                height: None,
            },
            available_space: Size {
                width: available,
                height: AvailableSpace::MaxContent,
            },
            sizing_mode: SizingMode::InherentSize,
            run_mode: RunMode::ComputeSize,
            vertical_margins_are_collapsible: Line::FALSE,
            ..inputs
        };
        let Some(mut text) = self.boxes[index].text.take() else {
            return LayoutOutput::from_outer_size(edges);
        };
        let ids: Vec<usize> = text
            .inline_boxes()
            .map(|inline_box| inline_index(inline_box.id))
            .collect();
        let mut sizes = Vec::with_capacity(ids.len());
        for &child in &ids {
            let margin = self
                .item_style(taffy_id(child))
                .margin()
                .resolve_or_zero(child_inputs.parent_size.width, resolve_calc);
            let output = self.compute_child_layout(taffy_id(child), child_inputs);
            sizes.push(Size {
                width: output.size.width + margin.left + margin.right,
                height: output.size.height + margin.top + margin.bottom,
            });
        }
        set_inline_sizes(&mut text, &sizes);
        let width = match available {
            AvailableSpace::Definite(width) if size.width.is_none() => {
                let widths = text.calculate_content_widths();
                widths.max.min(width.max(widths.min))
            }
            AvailableSpace::Definite(width) => width,
            AvailableSpace::MinContent => text.calculate_content_widths().min,
            AvailableSpace::MaxContent => text.calculate_content_widths().max,
        };
        break_lines(&mut text, width, &self.boxes[index].style);
        let content = Size {
            width: match available {
                AvailableSpace::Definite(_) => width,
                _ => text.width(),
            },
            height: text.height(),
        };
        let outer = Size {
            width: size
                .width
                .unwrap_or(content.width + edges.width)
                .maybe_clamp(min.width, max.width)
                .max(edges.width),
            height: size
                .height
                .unwrap_or(content.height + edges.height)
                .maybe_clamp(min.height, max.height)
                .max(edges.height),
        };
        if inputs.run_mode != RunMode::PerformLayout {
            let item = &mut self.boxes[index];
            item.was_measured = true;
            if let Some((width, sizes)) = item
                .performed
                .as_ref()
                .filter(|&performed| *performed != (width, sizes))
            {
                set_inline_sizes(&mut text, sizes);
                break_lines(&mut text, *width, &item.style);
            }
            item.text = Some(text);
            return LayoutOutput::from_outer_size(outer);
        }
        self.boxes[index].performed = Some((width, sizes));
        self.boxes[index].performed_inline = Some(InlinePerformed {
            definite_width: size.width.is_some(),
            text_width: text.width(),
            text_height: text.height(),
        });
        let mut placed = Vec::new();
        for line in text.lines() {
            for entry in line.items() {
                if let PositionedLayoutItem::InlineBox(inline_box) = entry {
                    placed.push(inline_box);
                }
            }
        }
        let anchored: Vec<(usize, Point<f32>)> = text
            .floated_boxes()
            .map(|anchor| {
                let (x, y) = text
                    .primary_caret(anchor.index)
                    .map_or((0.0, 0.0), |(line, x)| (x, line.metrics().baseline));
                (inline_index(anchor.id), Point { x, y })
            })
            .collect();
        let in_flow = placed.len();
        let mut output = LayoutOutput::from_outer_size(outer);
        let child_parent = Size {
            width: Some(content.width),
            height: size.height.map(|height| (height - edges.height).max(0.0)),
        };
        for (order, inline_box) in placed.into_iter().enumerate() {
            let child = inline_index(inline_box.id);
            let node = taffy_id(child);
            let child_style = self.item_style(node);
            let position = child_style.position();
            let margin = child_style
                .margin()
                .resolve_or_zero(child_parent.width, resolve_calc);
            let child_padding = child_style
                .padding()
                .resolve_or_zero(child_parent.width, resolve_calc);
            let child_border = child_style
                .border()
                .resolve_or_zero(child_parent.width, resolve_calc);
            let order = u32::try_from(order).unwrap_or(u32::MAX);
            let known = Size {
                width: (inline_box.width - margin.left - margin.right).max(0.0),
                height: (inline_box.height - margin.top - margin.bottom).max(0.0),
            };
            let mut child_output = self.compute_child_layout(
                node,
                LayoutInput {
                    known_dimensions: known.map(Some),
                    run_mode: RunMode::PerformLayout,
                    ..child_inputs
                },
            );
            let relative = if position == taffy::Position::Relative {
                let item = &self.boxes[child];
                let mode = item.context;
                let basis = mode.logical_size(child_parent.map(|size| size.unwrap_or(0.0)));
                let offset = relative_offset(&item.style, basis);
                match (mode.is_vertical(), mode.is_vertical_lr()) {
                    (false, _) => offset,
                    (true, true) => offset.transpose(),
                    (true, false) => Point {
                        x: offset.y,
                        y: -offset.x,
                    },
                }
            } else {
                Point::ZERO
            };
            let location = Point {
                x: inset.left + inline_box.x + margin.left + relative.x,
                y: inset.top + inline_box.y + margin.top + relative.y,
            };
            child_output.oof_candidates.translate(location);
            output
                .oof_candidates
                .append(&mut child_output.oof_candidates);
            self.set_unrounded_layout(
                node,
                &Layout {
                    order,
                    location,
                    size: child_output.size,
                    scrollable_overflow_rect: child_output.scrollable_overflow_rect,
                    scrollbar_size: Size::ZERO,
                    border: child_border,
                    padding: child_padding,
                    margin,
                },
            );
        }
        for (order, (child, anchor)) in anchored.into_iter().enumerate() {
            let node = taffy_id(child);
            output.oof_candidates.push(OofCandidate {
                node,
                order: u32::try_from(in_flow + order).unwrap_or(u32::MAX),
                position: self.item_style(node).position(),
                static_position: Point {
                    x: AxisStaticPosition::from_edge(inset.left + anchor.x, AxisStaticEdge::Start),
                    y: AxisStaticPosition::from_edge(inset.top + anchor.y, AxisStaticEdge::Start),
                },
            });
        }
        output.oof_positioning_area = Some(OofPositioningArea {
            size: Size {
                width: outer.width - border.left - border.right,
                height: outer.height - border.top - border.bottom,
            },
            offset: Point {
                x: border.left,
                y: border.top,
            },
        });
        output.scrollable_overflow_rect = ScrollableOverflow::new(
            Rect {
                left: 0.0,
                top: 0.0,
                right: inset.left + content.width.max(text.width()),
                bottom: inset.top + content.height,
            },
            Point { x: false, y: false },
        );
        self.boxes[index].text = Some(text);
        output
    }
}

impl TraversePartialTree for Pass<'_> {
    type ChildIter<'b>
        = ChildIds<'b>
    where
        Self: 'b;

    fn child_ids(&self, node: taffy::NodeId) -> Self::ChildIter<'_> {
        self.boxes[box_index(node)]
            .children
            .iter()
            .copied()
            .map(taffy_id as fn(usize) -> taffy::NodeId)
    }

    fn child_count(&self, node: taffy::NodeId) -> usize {
        self.boxes[box_index(node)].children.len()
    }

    fn get_child_id(&self, node: taffy::NodeId, index: usize) -> taffy::NodeId {
        taffy_id(self.boxes[box_index(node)].children[index])
    }
}

impl TraverseTree for Pass<'_> {}

impl LayoutPartialTree for Pass<'_> {
    type CoreContainerStyle<'b>
        = TaffyStyloStyle<&'b ComputedValues>
    where
        Self: 'b;

    type CustomIdent = Atom;

    fn get_core_container_style(&self, node: taffy::NodeId) -> Self::CoreContainerStyle<'_> {
        self.style(node)
    }

    fn resolve_calc_value(&self, calc: CalcHandle, basis: f32) -> f32 {
        resolve_calc(calc, basis)
    }

    fn set_unrounded_layout(&mut self, node: taffy::NodeId, layout: &Layout) {
        let item = &mut self.boxes[box_index(node)];
        item.layout = *layout;
        item.logical = *layout;
    }

    fn compute_child_layout(&mut self, node: taffy::NodeId, inputs: LayoutInput) -> LayoutOutput {
        if self.is_orthogonal(node) {
            return self.orthogonal_layout(node, inputs);
        }
        let output = ensure_sufficient_stack(|| {
            compute_cached_layout(self, node, inputs, |tree, node, inputs| {
                tree.dispatch(node, inputs, None)
            })
        });
        self.reverses_block(node, output)
    }
}

impl LayoutContainingBlock for Pass<'_> {
    type OofItemStyle<'b>
        = TaffyStyloStyle<&'b ComputedValues>
    where
        Self: 'b;

    fn get_oof_item_style(&self, node: taffy::NodeId) -> Self::OofItemStyle<'_> {
        self.item_style(node)
    }

    fn get_oof_anchor_center(&self, node: taffy::NodeId) -> Point<Option<f32>> {
        self.boxes[box_index(node)].anchor_center
    }

    fn get_oof_overflow_limit(&self, node: taffy::NodeId) -> Option<Rect<f32>> {
        self.boxes[box_index(node)].overflow_limit
    }

    fn clear_hoisted_children(&mut self, node: taffy::NodeId) {
        self.boxes[box_index(node)].hoisted.clear();
    }

    fn add_hoisted_children(&mut self, node: taffy::NodeId, hoisted: &[taffy::NodeId]) {
        self.boxes[box_index(node)]
            .hoisted
            .extend(hoisted.iter().copied().map(box_index));
    }
}

impl CacheTree for Pass<'_> {
    fn cache_get(&self, node: taffy::NodeId, input: &LayoutInput) -> Option<LayoutOutput> {
        self.boxes[box_index(node)].cache.get(input)
    }

    fn cache_store(&mut self, node: taffy::NodeId, input: &LayoutInput, output: LayoutOutput) {
        self.boxes[box_index(node)].cache.store(input, output);
    }

    fn cache_clear(&mut self, node: taffy::NodeId) {
        self.boxes[box_index(node)].cache.clear();
    }
}

impl LayoutBlockContainer for Pass<'_> {
    type BlockContainerStyle<'b>
        = TaffyStyloStyle<&'b ComputedValues>
    where
        Self: 'b;

    type BlockItemStyle<'b>
        = TaffyStyloStyle<&'b ComputedValues>
    where
        Self: 'b;

    fn get_block_container_style(&self, node: taffy::NodeId) -> Self::BlockContainerStyle<'_> {
        self.style(node)
    }

    fn get_block_child_style(&self, node: taffy::NodeId) -> Self::BlockItemStyle<'_> {
        self.item_style(node)
    }

    fn compute_block_child_layout(
        &mut self,
        node: taffy::NodeId,
        inputs: LayoutInput,
        block_context: Option<&mut BlockContext<'_>>,
    ) -> LayoutOutput {
        if self.is_orthogonal(node) {
            return self.orthogonal_layout(node, inputs);
        }
        let output = ensure_sufficient_stack(|| {
            compute_cached_layout(self, node, inputs, |tree, node, inputs| {
                tree.dispatch(node, inputs, block_context)
            })
        });
        self.reverses_block(node, output)
    }
}

impl LayoutFlexboxContainer for Pass<'_> {
    type FlexboxContainerStyle<'b>
        = TaffyStyloStyle<&'b ComputedValues>
    where
        Self: 'b;

    type FlexboxItemStyle<'b>
        = TaffyStyloStyle<&'b ComputedValues>
    where
        Self: 'b;

    fn get_flexbox_container_style(&self, node: taffy::NodeId) -> Self::FlexboxContainerStyle<'_> {
        self.style(node)
    }

    fn get_flexbox_child_style(&self, node: taffy::NodeId) -> Self::FlexboxItemStyle<'_> {
        self.item_style(node)
    }
}

impl LayoutGridContainer for Pass<'_> {
    type GridContainerStyle<'b>
        = TaffyStyloStyle<&'b ComputedValues>
    where
        Self: 'b;

    type GridItemStyle<'b>
        = TaffyStyloStyle<&'b ComputedValues>
    where
        Self: 'b;

    fn get_grid_container_style(&self, node: taffy::NodeId) -> Self::GridContainerStyle<'_> {
        self.style(node)
    }

    fn get_grid_child_style(&self, node: taffy::NodeId) -> Self::GridItemStyle<'_> {
        self.item_style(node)
    }

    fn set_detailed_grid_info(&mut self, node: taffy::NodeId, info: DetailedGridInfo<Atom>) {
        self.boxes[box_index(node)].grid = Some(Box::new(info));
    }
}
