use euclid::default::Transform3D;
use html5ever::{local_name, ns};
use parley::PositionedLayoutItem;
use style::Atom;
use style::computed_values::position::T as Position;
use style::computed_values::transform_style::T as TransformStyle;
use style::logical_geometry::PhysicalSide;
use style::properties::{ComputedValues, LonghandId, PropertyId};
use style::values::computed::position::Inset;
use style::values::computed::transform::{Matrix3D, TransformOperation};
use style::values::computed::{CSSPixelLength, Perspective, TransformBox};
use style::values::generics::transform::{GenericRotate, GenericScale, GenericTranslate};
use style::values::specified::box_::{Contain, DisplayInside, DisplayOutside, WillChangeBits};
use style_traits::ToCss;
use stylo_taffy::TaffyStyloStyle;
use taffy::{CoreStyle, DetailedGridTracksInfo, GridItemStyle, Rect, Size};

use super::scroll::{is_scroll_container, scroll_origin_is_end, scroll_size};
use super::{
    DocumentLayout, Kind, LayoutBox, Metrics, border_box, box_transform, caret, content_box,
    content_size, inline_flow, opposite, padding_box, physical_rect, relative_offset, text_rect,
    unite,
};
use crate::tree::{NodeId, NodeType, Tree};

fn grid_area(container: &LayoutBox, item: &LayoutBox, area: Rect<f32>) -> Option<Rect<f32>> {
    let grid = container.grid.as_deref()?;
    let mode = container.style.writing_mode;
    let origin = container.origin;
    let size = container.layout.size;
    let local = Rect {
        left: area.left - origin.x,
        right: area.right - origin.x,
        top: area.top - origin.y,
        bottom: area.bottom - origin.y,
    };
    let block = if mode.is_vertical_lr() {
        (local.left, local.right)
    } else {
        (size.width - local.right, size.width - local.left)
    };
    let logical = if mode.is_vertical() {
        Rect {
            left: local.top,
            right: local.bottom,
            top: block.0,
            bottom: block.1,
        }
    } else {
        local
    };
    let style = TaffyStyloStyle::new_in(&*item.style, item.flags, item.context);
    let resolved = grid.resolve_absolute_grid_area(
        style.grid_row(),
        style.grid_column(),
        TaffyStyloStyle::new(&*container.style, container.flags).direction(),
        logical,
    );
    let physical = if !mode.is_vertical() {
        resolved
    } else if mode.is_vertical_lr() {
        Rect {
            left: resolved.top,
            right: resolved.bottom,
            top: resolved.left,
            bottom: resolved.right,
        }
    } else {
        Rect {
            left: size.width - resolved.bottom,
            right: size.width - resolved.top,
            top: resolved.left,
            bottom: resolved.right,
        }
    };
    Some(Rect {
        left: physical.left + origin.x,
        right: physical.right + origin.x,
        top: physical.top + origin.y,
        bottom: physical.bottom + origin.y,
    })
}

pub(super) fn containing_area(layout: &DocumentLayout, index: usize) -> Rect<f32> {
    if let Some(anchored) = layout.anchored.get(&index) {
        return anchored.area;
    }
    let (width, height) = layout.key.viewport;
    let initial = Rect {
        left: 0.0,
        right: width,
        top: 0.0,
        bottom: height,
    };
    let ancestors = std::iter::successors(layout.boxes[index].parent, |&parent| {
        layout.boxes[parent].parent
    })
    .map(|parent| &layout.boxes[parent]);
    match layout.boxes[index].style.get_box().position {
        Position::Absolute | Position::Fixed => {
            let Some(container) = layout.containers[index] else {
                return initial;
            };
            let container = &layout.boxes[container];
            let area = padding_box(container);
            let area = Rect {
                right: area.right - container.layout.scrollbar_size.width,
                bottom: area.bottom - container.layout.scrollbar_size.height,
                ..area
            };
            grid_area(container, &layout.boxes[index], area).unwrap_or(area)
        }
        Position::Sticky => ancestors
            .filter(|ancestor| is_scroll_container(ancestor))
            .map(content_box)
            .next()
            .unwrap_or(initial),
        _ => ancestors
            .filter(|ancestor| ancestor.kind != Kind::Inline)
            .map(content_box)
            .next()
            .unwrap_or(initial),
    }
}

fn track_list(tracks: &DetailedGridTracksInfo<Atom>) -> String {
    if tracks.positions.is_empty() {
        return "none".to_owned();
    }
    let names = |line: usize| {
        let names: Vec<&str> = tracks
            .names_for_line(line)
            .iter()
            .map(|name| &**name)
            .collect();
        (!names.is_empty()).then(|| format!("[{}]", names.join(" ")))
    };
    let mut items = Vec::new();
    for (line, track) in tracks.positions.iter().enumerate() {
        items.extend(names(line));
        items.push(CSSPixelLength::new(track.end - track.start).to_css_string());
    }
    items.extend(names(tracks.positions.len()));
    items.join(" ")
}

fn resolved_inset(layout: &DocumentLayout, index: usize, side: PhysicalSide) -> Option<f32> {
    let item = &layout.boxes[index];
    let position = item.style.get_box().position;
    if position == Position::Static {
        return None;
    }
    let insets = item.style.get_position();
    let inset = |side| match side {
        PhysicalSide::Top => &insets.top,
        PhysicalSide::Right => &insets.right,
        PhysicalSide::Bottom => &insets.bottom,
        PhysicalSide::Left => &insets.left,
    };
    let area = containing_area(layout, index);
    let basis = CSSPixelLength::new(
        if matches!(side, PhysicalSide::Top | PhysicalSide::Bottom) {
            area.bottom - area.top
        } else {
            area.right - area.left
        },
    );
    let resolve = |side| match inset(side) {
        Inset::LengthPercentage(value) => Some(value.resolve(basis).px()),
        _ => None,
    };
    if !matches!(inset(side), Inset::Auto) {
        return resolve(side);
    }
    match position {
        Position::Relative => {
            if matches!(inset(opposite(side)), Inset::Auto) {
                Some(0.0)
            } else {
                resolve(opposite(side)).map(|value| -value)
            }
        }
        Position::Absolute | Position::Fixed => {
            let outer = border_box(item);
            let margin = item.layout.margin;
            Some(match side {
                PhysicalSide::Top => outer.top - margin.top - area.top,
                PhysicalSide::Right => area.right - outer.right - margin.right,
                PhysicalSide::Bottom => area.bottom - outer.bottom - margin.bottom,
                PhysicalSide::Left => outer.left - margin.left - area.left,
            })
        }
        _ => None,
    }
}

impl Tree {
    pub fn layout_metrics(&mut self, element: NodeId, pseudo: Option<&str>) -> Option<Metrics> {
        if !self.is_connected(element) || self.node_type(element) != NodeType::Element {
            return None;
        }
        let document = self.owner_document(element);
        self.document_layout(document)?;
        let layout = self.layouts.get(&document)?;
        let principal = match pseudo {
            Some(_) => Some(layout.box_of(element, pseudo)?),
            None => layout.principal.get(&element).copied(),
        };
        if pseudo.is_some()
            && principal
                .is_some_and(|index| layout.boxes[index].style.get_box().display.is_contents())
        {
            return None;
        }
        if let Some(index) = principal {
            let item = &layout.boxes[index];
            let size = item.layout.size;
            let border = item.layout.border;
            let padding = item.layout.padding;
            let margin = item.layout.margin;
            let end = scroll_origin_is_end(item);
            let extent = if pseudo.is_none() && self.document_element(document) == Some(element) {
                layout.extent
            } else {
                Size::ZERO
            };
            let shift = self.sticky_shift(layout, document, index);
            return Some(Metrics {
                rect: [
                    item.origin.x + shift.x,
                    item.origin.y + shift.y,
                    size.width,
                    size.height,
                ],
                border: [border.top, border.right, border.bottom, border.left],
                padding: [padding.top, padding.right, padding.bottom, padding.left],
                margin: [margin.top, margin.right, margin.bottom, margin.left],
                scroll: scroll_size(layout, index, extent),
                scroll_from_end: [end.x, end.y],
                inline: item.kind != Kind::Replaced && inline_flow(item.style.get_box().display),
            });
        }
        let rects = self.fragments(layout, element);
        let union = rects.into_iter().reduce(|a, b| {
            let left = a[0].min(b[0]);
            let top = a[1].min(b[1]);
            let right = (a[0] + a[2]).max(b[0] + b[2]);
            let bottom = (a[1] + a[3]).max(b[1] + b[3]);
            [left, top, right - left, bottom - top]
        })?;
        Some(Metrics {
            rect: union,
            border: [0.0; 4],
            padding: [0.0; 4],
            margin: [0.0; 4],
            scroll: [0.0; 2],
            scroll_from_end: [false; 2],
            inline: true,
        })
    }

    pub fn resolved_value(
        &mut self,
        element: NodeId,
        property: &str,
        pseudo: Option<&str>,
    ) -> Option<String> {
        if !self.is_connected(element) || self.node_type(element) != NodeType::Element {
            return None;
        }
        let document = self.owner_document(element);
        self.document_layout(document)?;
        let layout = self.layouts.get(&document)?;
        let index = layout.box_of(element, pseudo)?;
        let item = &layout.boxes[index];
        let pixels = |value: f32| CSSPixelLength::new(value).to_css_string();
        let size = item.layout.size;
        let style = item.style.get_box();
        let reference = if matches!(
            style.transform_box,
            TransformBox::ContentBox | TransformBox::FillBox
        ) {
            content_size(item)
        } else {
            size
        };
        let PropertyId::NonCustom(id) = PropertyId::parse_enabled_for_all_content(property).ok()?
        else {
            return None;
        };
        match id.longhand_or_shorthand().ok()? {
            LonghandId::GridTemplateColumns => Some(track_list(&item.grid.as_deref()?.columns)),
            LonghandId::GridTemplateRows => Some(track_list(&item.grid.as_deref()?.rows)),
            LonghandId::Transform => {
                if style.transform.0.is_empty() {
                    return None;
                }
                let reference = euclid::default::Rect::new(
                    euclid::default::Point2D::origin(),
                    euclid::default::Size2D::new(
                        CSSPixelLength::new(reference.width),
                        CSSPixelLength::new(reference.height),
                    ),
                );
                let (matrix, _) = style
                    .transform
                    .to_transform_3d_matrix(Some(&reference))
                    .ok()?;
                let matrix = Matrix3D::from(matrix);
                Some(match matrix.into_2d() {
                    Ok(flat) => TransformOperation::Matrix(flat).to_css_string(),
                    Err(()) => TransformOperation::Matrix3D(matrix).to_css_string(),
                })
            }
            LonghandId::TransformOrigin => {
                let origin = &style.transform_origin;
                let mut value = format!(
                    "{} {}",
                    pixels(
                        origin
                            .horizontal
                            .resolve(CSSPixelLength::new(reference.width))
                            .px()
                    ),
                    pixels(
                        origin
                            .vertical
                            .resolve(CSSPixelLength::new(reference.height))
                            .px()
                    ),
                );
                if origin.depth.px() != 0.0 {
                    value.push(' ');
                    value.push_str(&pixels(origin.depth.px()));
                }
                Some(value)
            }
            LonghandId::PerspectiveOrigin => {
                let origin = &style.perspective_origin;
                Some(format!(
                    "{} {}",
                    pixels(
                        origin
                            .horizontal
                            .resolve(CSSPixelLength::new(size.width))
                            .px()
                    ),
                    pixels(
                        origin
                            .vertical
                            .resolve(CSSPixelLength::new(size.height))
                            .px()
                    ),
                ))
            }
            LonghandId::Top => resolved_inset(layout, index, PhysicalSide::Top).map(pixels),
            LonghandId::Right => resolved_inset(layout, index, PhysicalSide::Right).map(pixels),
            LonghandId::Bottom => resolved_inset(layout, index, PhysicalSide::Bottom).map(pixels),
            LonghandId::Left => resolved_inset(layout, index, PhysicalSide::Left).map(pixels),
            _ => None,
        }
    }

    pub fn containing_block(&mut self, element: NodeId) -> Option<NodeId> {
        if !self.is_connected(element) || self.node_type(element) != NodeType::Element {
            return None;
        }
        let document = self.owner_document(element);
        self.document_layout(document)?;
        let layout = self.layouts.get(&document)?;
        let Some(&index) = layout.principal.get(&element) else {
            return std::iter::successors(self.layout_parent(element), |&node| {
                self.layout_parent(node)
            })
            .find(|node| layout.principal.contains_key(node));
        };
        if layout.boxes[index].out_of_flow {
            return layout.containers[index].map(|container| layout.boxes[container].element);
        }
        std::iter::successors(layout.boxes[index].parent, |&parent| {
            layout.boxes[parent].parent
        })
        .map(|parent| layout.boxes[parent].element)
        .find(|&ancestor| ancestor != element)
    }

    pub fn layout_bounding_rect(&mut self, element: NodeId) -> Option<[f64; 4]> {
        let metrics = self.layout_metrics(element, None)?;
        let [x, y, width, height] = metrics.rect.map(f64::from);
        let document = self.owner_document(element);
        let has_transforms = self
            .layouts
            .get(&document)
            .is_some_and(|layout| layout.has_transforms_or_drawables);
        if has_transforms && let Some(matrix) = self.layout_transform(element) {
            let corners = [
                (x, y),
                (x + width, y),
                (x, y + height),
                (x + width, y + height),
            ];
            let mut min_x = f64::INFINITY;
            let mut min_y = f64::INFINITY;
            let mut max_x = f64::NEG_INFINITY;
            let mut max_y = f64::NEG_INFINITY;
            for (px, py) in corners {
                let w = matrix[3] * px + matrix[7] * py + matrix[15];
                let tx = (matrix[0] * px + matrix[4] * py + matrix[12]) / w;
                let ty = (matrix[1] * px + matrix[5] * py + matrix[13]) / w;
                min_x = min_x.min(tx);
                min_y = min_y.min(ty);
                max_x = max_x.max(tx);
                max_y = max_y.max(ty);
            }
            return Some([min_x, min_y, max_x - min_x, max_y - min_y]);
        }
        Some([x, y, width, height])
    }

    pub fn layout_transform(&mut self, element: NodeId) -> Option<[f64; 16]> {
        if !self.is_connected(element) {
            return None;
        }
        let document = self.owner_document(element);
        self.document_layout(document)?;
        let layout = self.layouts.get(&document)?;
        if !layout.has_transforms_or_drawables {
            return None;
        }
        let mut matrix: Option<Transform3D<f64>> = None;
        let mut node = Some(element);
        while let Some(current) = node {
            if let Some((mapping, canvas)) = self.inline_drawable_mapping(layout, current) {
                matrix = Some(matrix.map_or(mapping, |inner| inner.then(&mapping)));
                node = Some(canvas);
                continue;
            }
            if let Some(&index) = layout.principal.get(&current) {
                if let Some(own) = box_transform(&layout.boxes[index]) {
                    matrix = Some(matrix.map_or(own, |inner| inner.then(&own)));
                }
                if layout.boxes[index].drawable.is_root()
                    && let Some((mapping, canvas)) = self.drawable_mapping(layout, index)
                {
                    matrix = Some(matrix.map_or(mapping, |inner| inner.then(&mapping)));
                    node = Some(canvas);
                    continue;
                }
            }
            node = self.layout_parent(current);
        }
        matrix.map(|matrix| matrix.to_array())
    }

    pub fn layout_client_rects(&mut self, element: NodeId) -> Vec<[f32; 4]> {
        if !self.is_connected(element)
            || !matches!(
                self.node_type(element),
                NodeType::Element | NodeType::Text | NodeType::CDataSection
            )
        {
            return Vec::new();
        }
        let document = self.owner_document(element);
        if self.document_layout(document).is_none() {
            return Vec::new();
        }
        let Some(layout) = self.layouts.get(&document) else {
            return Vec::new();
        };
        if let Some(&index) = layout.principal.get(&element) {
            let item = &layout.boxes[index];
            let shift = self.sticky_shift(layout, document, index);
            return vec![[
                item.origin.x + shift.x,
                item.origin.y + shift.y,
                item.layout.size.width,
                item.layout.size.height,
            ]];
        }
        self.fragments(layout, element)
    }

    pub(super) fn fragments(&self, layout: &DocumentLayout, element: NodeId) -> Vec<[f32; 4]> {
        let Some(&root) = layout.inline_roots.get(&element) else {
            return Vec::new();
        };
        let item = &layout.boxes[root];
        let mut shift = self.sticky_shift(layout, self.owner_document(element), root);
        let basis = content_size(item);
        for ancestor in std::iter::successors(Some(element), |&node| self.layout_parent(node))
            .take_while(|&ancestor| ancestor != item.element)
        {
            if let Some(style) = layout.styles.get(&ancestor) {
                let offset = relative_offset(style, basis);
                shift.x += offset.x;
                shift.y += offset.y;
            }
        }
        let shifted = |[x, y, width, height]: [f32; 4]| [x + shift.x, y + shift.y, width, height];
        let Some(text) = item.text.as_deref() else {
            if self.node_type(element) == NodeType::Element {
                return vec![shifted(text_rect(item, 0.0, 0.0, 0.0, 0.0))];
            }
            return Vec::new();
        };
        let inside = |node: u32| {
            NodeId::new(node).is_some_and(|node| {
                std::iter::successors(Some(node), |&node| self.layout_parent(node))
                    .take_while(|&ancestor| ancestor != item.element)
                    .any(|ancestor| ancestor == element)
            })
        };
        let mut rects = Vec::new();
        for line in text.lines() {
            let mut runs: Option<Rect<f32>> = None;
            let mut boxes: Option<Rect<f32>> = None;
            for entry in line.items() {
                match entry {
                    PositionedLayoutItem::GlyphRun(run) => {
                        if !inside(run.style().brush) {
                            continue;
                        }
                        let (ascent, descent) = caret::content_area(run.run().font_metrics());
                        let rect = text_rect(
                            item,
                            run.offset(),
                            run.baseline() - ascent,
                            run.advance(),
                            ascent + descent,
                        );
                        runs = Some(unite(runs, physical_rect(rect)));
                    }
                    PositionedLayoutItem::InlineBox(inline_box) => {
                        let Ok(child) = usize::try_from(inline_box.id) else {
                            continue;
                        };
                        let owner = layout.boxes[child].element;
                        if !inside(owner.get())
                            || (owner == element
                                && layout.generated.get(&(owner, 2)) == Some(&child))
                        {
                            continue;
                        }
                        let rect = text_rect(
                            item,
                            inline_box.x,
                            inline_box.y,
                            inline_box.width,
                            inline_box.height,
                        );
                        boxes = Some(unite(boxes, physical_rect(rect)));
                    }
                }
            }
            let line_rect = match (runs, boxes) {
                (Some(runs), Some(boxes)) if item.style.writing_mode.is_vertical() => Rect {
                    top: runs.top.min(boxes.top),
                    bottom: runs.bottom.max(boxes.bottom),
                    ..runs
                },
                (Some(runs), Some(boxes)) => Rect {
                    left: runs.left.min(boxes.left),
                    right: runs.right.max(boxes.right),
                    ..runs
                },
                (runs, boxes) => match runs.or(boxes) {
                    Some(rect) => rect,
                    None => continue,
                },
            };
            rects.push(shifted([
                line_rect.left,
                line_rect.top,
                line_rect.right - line_rect.left,
                line_rect.bottom - line_rect.top,
            ]));
        }
        rects
    }

    #[allow(clippy::too_many_lines)]
    pub fn offset_parent(&mut self, element: NodeId, in_top_layer: bool) -> Option<NodeId> {
        if !self.is_connected(element) || self.node_type(element) != NodeType::Element {
            return None;
        }
        let document = self.owner_document(element);
        let boxless = if self.layout_metrics(element, None).is_some() {
            false
        } else {
            let is_table_row = self.computed_style(element).is_some_and(|style| {
                let display = style.get_box().display;
                matches!(
                    (display.outside(), display.inside()),
                    (DisplayOutside::InternalTable, _)
                ) && matches!(
                    display.inside(),
                    DisplayInside::TableRow
                        | DisplayInside::TableRowGroup
                        | DisplayInside::TableHeaderGroup
                        | DisplayInside::TableFooterGroup
                )
            });
            !(is_table_row && self.is_being_rendered(element))
        };
        if boxless
            || self.document_element(document) == Some(element)
            || self.is_html_element(element, &local_name!("body"))
        {
            return None;
        }
        let own_pos = self
            .computed_style(element)
            .map_or(Position::Static, |style| style.get_box().position);
        let viewport_fixed = |tree: &mut Self, node: NodeId| {
            let pos = tree
                .computed_style(node)
                .map_or(Position::Static, |style| style.get_box().position);
            pos == Position::Fixed && tree.containing_block(node).is_none()
        };
        if own_pos == Position::Fixed && self.containing_block(element).is_none() {
            return None;
        }
        if in_top_layer {
            return self.body(document);
        }
        let body = self.body(document);
        let hidden = |tree: &Self, ancestor: NodeId| {
            let root = tree.root(ancestor);
            if !tree.is_shadow_root(root) {
                return false;
            }
            let mut node = Some(element);
            while let Some(current) = node {
                if current == root {
                    return false;
                }
                node = if tree.is_shadow_root(current) {
                    tree.shadow_host(current)
                } else {
                    tree.parent(current)
                };
            }
            true
        };
        let flat_parent = |tree: &Self, node: NodeId| {
            tree.store.assigned_slot(node).or_else(|| {
                let parent = tree.parent(node)?;
                tree.shadow_host(parent).or(Some(parent))
            })
        };
        let contains_absolute = |style: &ComputedValues| {
            let box_style = style.get_box();
            let effects = style.get_effects();
            !box_style.transform.0.is_empty()
                || box_style.translate != GenericTranslate::None
                || box_style.rotate != GenericRotate::None
                || box_style.scale != GenericScale::None
                || box_style.perspective != Perspective::None
                || !effects.filter.0.is_empty()
                || !effects.backdrop_filter.0.is_empty()
                || box_style.transform_style == TransformStyle::Preserve3d
                || box_style
                    .contain
                    .intersects(Contain::PAINT | Contain::LAYOUT)
                || box_style
                    .will_change
                    .bits
                    .intersects(WillChangeBits::TRANSFORM | WillChangeBits::PERSPECTIVE)
                || (!box_style.will_change.bits.is_empty()
                    && box_style
                        .will_change
                        .to_css_string()
                        .split(',')
                        .map(str::trim)
                        .any(|feature| {
                            matches!(
                                feature,
                                "transform"
                                    | "translate"
                                    | "rotate"
                                    | "scale"
                                    | "perspective"
                                    | "filter"
                            )
                        }))
        };
        let mut ancestor = flat_parent(self, element);
        while let Some(node) = ancestor {
            if self.node_type(node) != NodeType::Element {
                break;
            }
            if hidden(self, node) {
                if viewport_fixed(self, node) {
                    return None;
                }
                ancestor = flat_parent(self, node);
                continue;
            }
            let matched = if Some(node) == body
                || (own_pos == Position::Static
                    && self.element(node).is_some_and(|el| {
                        el.name.ns == ns!(html)
                            && matches!(
                                el.name.local,
                                local_name!("td") | local_name!("th") | local_name!("table")
                            )
                    })) {
                true
            } else {
                self.computed_style(node).is_some_and(|style| {
                    style.get_box().position != Position::Static || contains_absolute(&style)
                })
            };
            if matched {
                return Some(node);
            }
            ancestor = flat_parent(self, node);
        }
        None
    }
}
