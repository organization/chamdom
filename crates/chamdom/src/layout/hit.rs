use euclid::default::Transform3D;
use parley::PositionedLayoutItem;
use style::computed_values::position::T as Position;
use style::computed_values::visibility::T as Visibility;
use stylo_taffy::TaffyStyloStyle;
use taffy::CoreStyle;

use super::stacking::{overflow_clips, stacking_order};
use super::{DocumentLayout, box_transform, caret, padding_box, paint, paint_children, text_rect};
use crate::ensure_sufficient_stack;
use crate::tree::{NodeId, NodeType, Tree};

#[allow(clippy::cast_possible_truncation)]
fn untransform(matrix: &Transform3D<f64>, x: f32, y: f32) -> Option<(f32, f32)> {
    let (px, py) = (f64::from(x), f64::from(y));
    let row_x = (matrix.m11 - px * matrix.m14, matrix.m21 - px * matrix.m24);
    let row_y = (matrix.m12 - py * matrix.m14, matrix.m22 - py * matrix.m24);
    let target = (px * matrix.m44 - matrix.m41, py * matrix.m44 - matrix.m42);
    let det = row_x.0 * row_y.1 - row_x.1 * row_y.0;
    if det.abs() < 1e-9 {
        return None;
    }
    Some((
        ((target.0 * row_y.1 - row_x.1 * target.1) / det) as f32,
        ((row_x.0 * target.1 - target.0 * row_y.0) / det) as f32,
    ))
}

impl Tree {
    pub fn elements_from_point(&mut self, document: NodeId, x: f32, y: f32) -> Vec<NodeId> {
        let mut hits = Vec::new();
        let Some(root) = self.document_element(document) else {
            return hits;
        };
        if self.document_layout(document).is_some()
            && let Some(layout) = self.layouts.get(&document)
            && let Some(&start) = layout.principal.get(&root)
        {
            self.hit_context(layout, start, x, y, &mut hits);
        }
        if hits.last() != Some(&root) {
            hits.push(root);
        }
        hits
    }

    pub(super) fn hit_context(
        &self,
        layout: &DocumentLayout,
        context: usize,
        x: f32,
        y: f32,
        hits: &mut Vec<NodeId>,
    ) {
        let (x, y) = match box_transform(&layout.boxes[context]) {
            Some(matrix) => match untransform(&matrix, x, y) {
                Some(point) => point,
                None => return,
            },
            None => (x, y),
        };
        let document = self.owner_document(layout.boxes[context].element);
        let order = stacking_order(
            layout,
            self.hit_children(layout, document, context, (x, y)),
            |index, &point| self.hit_children(layout, document, index, point),
        );
        for &(index, (x, y)) in order.positive.iter().rev() {
            ensure_sufficient_stack(|| self.hit_context(layout, index, x, y, hits));
        }
        for &(index, (x, y), flow) in order.positioned.iter().rev() {
            match flow {
                Some(flow) => {
                    for &(index, (x, y)) in order.flows[flow].iter().rev() {
                        self.hit_box(layout, index, x, y, hits);
                    }
                    self.hit_box(layout, index, x, y, hits);
                }
                None => ensure_sufficient_stack(|| self.hit_context(layout, index, x, y, hits)),
            }
        }
        for &(index, (x, y)) in order.flows[0].iter().rev() {
            self.hit_box(layout, index, x, y, hits);
        }
        for &(index, (x, y)) in order.negative.iter().rev() {
            ensure_sufficient_stack(|| self.hit_context(layout, index, x, y, hits));
        }
        self.hit_box(layout, context, x, y, hits);
    }

    fn hit_children(
        &self,
        layout: &DocumentLayout,
        document: NodeId,
        index: usize,
        (x, y): (f32, f32),
    ) -> Vec<(usize, (f32, f32))> {
        let item = &layout.boxes[index];
        let clips = overflow_clips(self, layout, document, index);
        let port = padding_box(item);
        if (clips.x && !(x >= port.left && x < port.right))
            || (clips.y && !(y >= port.top && y < port.bottom))
        {
            return Vec::new();
        }
        let scroller = self.is_element_scroller(layout, document, index);
        let scroll = |element: Option<NodeId>| {
            element
                .and_then(|element| self.store.scroll_positions.get(&element))
                .map_or([0.0; 2], |&(offset, _)| offset)
        };
        let [left, top] = if scroller {
            scroll(Some(item.element))
        } else {
            [0.0; 2]
        };
        let fixed_root = item.parent.is_none()
            && !TaffyStyloStyle::new(&*item.style, item.flags)
                .is_containing_block()
                .fixed;
        let viewport = scroll(self.document_element(document));
        paint_children(layout, index)
            .map(|child| {
                let stuck = self.sticky_offset(layout, document, child);
                let [left, top] = if fixed_root
                    && layout.boxes[child].style.get_box().position == Position::Fixed
                {
                    [-viewport[0], -viewport[1]]
                } else {
                    [left, top]
                };
                (child, (x + left - stuck.x, y + top - stuck.y))
            })
            .collect()
    }

    fn hit_box(
        &self,
        layout: &DocumentLayout,
        index: usize,
        x: f32,
        y: f32,
        hits: &mut Vec<NodeId>,
    ) {
        let item = &layout.boxes[index];
        let size = item.layout.size;
        let inside = x >= item.origin.x
            && y >= item.origin.y
            && x < item.origin.x + size.width
            && y < item.origin.y + size.height;
        if !inside
            || paint::outside_border_radius(item, x, y)
            || item.style.get_inherited_box().visibility != Visibility::Visible
            || item.style.get_inherited_ui().pointer_events
                == style::computed_values::pointer_events::T::None
        {
            return;
        }
        if item.drawable.is_canvas() {
            self.hit_drawables(layout, index, x, y, hits);
        }
        if let Some(hit) = self.hit_text(layout, index, x, y) {
            hits.push(hit);
            let mut ancestor = self.layout_parent(hit);
            while let Some(current) = ancestor
                && current != item.element
            {
                if layout.inline_roots.get(&current) == Some(&index) {
                    hits.push(current);
                }
                ancestor = self.layout_parent(current);
            }
        }
        hits.push(item.element);
    }

    fn hit_text(&self, layout: &DocumentLayout, index: usize, x: f32, y: f32) -> Option<NodeId> {
        let item = &layout.boxes[index];
        let text = item.text.as_deref()?;
        let brush = text.lines().find_map(|line| {
            line.items().find_map(|entry| match entry {
                PositionedLayoutItem::GlyphRun(run) => {
                    let (ascent, descent) = caret::content_area(run.run().font_metrics());
                    let [left, top, width, height] = text_rect(
                        item,
                        run.offset(),
                        run.baseline() - ascent,
                        run.advance(),
                        ascent + descent,
                    );
                    (x >= left && y >= top && x < left + width && y < top + height)
                        .then(|| run.style().brush)
                }
                PositionedLayoutItem::InlineBox(_) => None,
            })
        });
        let Some(node) = brush.and_then(NodeId::new) else {
            let mut hit = item.element;
            for (&element, &owner) in &layout.inline_roots {
                if owner == index
                    && self.node_type(element) == NodeType::Element
                    && self.fragments(layout, element).iter().any(|rect| {
                        x >= rect[0]
                            && y >= rect[1]
                            && x < rect[0] + rect[2]
                            && y < rect[1] + rect[3]
                    })
                    && self
                        .inclusive_ancestors(element)
                        .any(|ancestor| ancestor == hit)
                {
                    hit = element;
                }
            }
            return (hit != item.element).then_some(hit);
        };
        if self.node_type(node) != NodeType::Text {
            return (node != item.element).then_some(node);
        }
        let parent = self.parent(node)?;
        let hit = if self.node_type(parent) == NodeType::Element {
            parent
        } else {
            self.shadow_host(parent)?
        };
        (hit != item.element).then_some(hit)
    }
}
