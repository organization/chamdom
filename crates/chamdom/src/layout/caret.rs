use std::ops::Range;

use parley::{
    Cluster, Cursor, FontMetrics, Layout as TextLayout, OverflowWrap, PositionedLayoutItem,
};

use html5ever::{local_name, ns};

use super::text_style::{line_height, text_style};
use super::{
    DocumentLayout, LayoutBox, base_direction, border_box, padding_box, text_rect, with_text,
};

fn nearest_text_box(layout: &DocumentLayout, start: usize, x: f32, y: f32) -> Option<usize> {
    let mut best: Option<(f32, usize)> = None;
    let mut stack = vec![start];
    while let Some(index) = stack.pop() {
        let item = &layout.boxes[index];
        stack.extend(item.children.iter().copied());
        if item.text.is_none() {
            continue;
        }
        let outer = border_box(item);
        let dx = (outer.left - x).max(x - outer.right).max(0.0);
        let dy = (outer.top - y).max(y - outer.bottom).max(0.0);
        let distance = dx.hypot(dy);
        if best.is_none_or(|(current, _)| distance < current) {
            best = Some((distance, index));
        }
    }
    best.map(|(_, index)| index)
}
use crate::tree::{NodeId, NodeType, Tree};

pub(crate) fn utf16_to_byte(text: &str, offset: usize) -> usize {
    let mut units = 0;
    for (index, character) in text.char_indices() {
        if units >= offset {
            return index;
        }
        units += character.len_utf16();
    }
    text.len()
}

pub(crate) fn byte_to_utf16(text: &str, byte: usize) -> usize {
    text.char_indices()
        .take_while(|&(index, _)| index < byte)
        .map(|(_, character)| character.len_utf16())
        .sum()
}

pub(crate) fn index_at(layout: &TextLayout<u32>, x: f32, y: f32) -> usize {
    Cursor::from_point(layout, x, y).index()
}

pub(crate) struct PlacedCluster<'a> {
    pub cluster: Cluster<'a, u32>,
    pub x: f32,
    pub baseline: f32,
    pub ascent: f32,
    pub descent: f32,
}

pub(crate) fn content_area(metrics: &FontMetrics) -> (f32, f32) {
    (metrics.ascent.round(), metrics.descent.round())
}

pub(crate) fn visual_clusters(layout: &TextLayout<u32>, quantize: bool) -> Vec<PlacedCluster<'_>> {
    let mut placed = Vec::new();
    for line in layout.lines() {
        let line_metrics = line.metrics();
        let mut start = line_metrics.offset + line_metrics.inline_min_coord;
        let mut glyph_runs = line
            .items()
            .filter_map(|item| match item {
                PositionedLayoutItem::GlyphRun(glyph_run) => Some(glyph_run),
                PositionedLayoutItem::InlineBox(_) => None,
            })
            .peekable();
        for run in line.runs() {
            let mut x = start;
            start += run.advance();
            let mut baseline = None;
            while let Some(glyph_run) =
                glyph_runs.next_if(|glyph_run| glyph_run.run().index() == run.index())
            {
                baseline.get_or_insert(glyph_run.baseline());
            }
            let Some(baseline) = baseline else {
                continue;
            };
            let metrics = run.font_metrics();
            let (ascent, descent) = if quantize {
                content_area(metrics)
            } else {
                (metrics.ascent, metrics.descent)
            };
            for cluster in run.visual_clusters() {
                let advance = cluster.advance();
                placed.push(PlacedCluster {
                    cluster,
                    x,
                    baseline,
                    ascent,
                    descent,
                });
                x += advance;
            }
        }
    }
    placed
}

pub(crate) fn range_rects(
    layout: &TextLayout<u32>,
    range: Range<usize>,
    brush: Option<u32>,
    quantize: bool,
) -> Vec<[f32; 4]> {
    let mut rects: Vec<[f32; 4]> = Vec::new();
    let mut caret = None;
    let mut metrics = None;
    let mut previous: Option<bool> = None;
    for placed in visual_clusters(layout, quantize) {
        let cluster = &placed.cluster;
        if brush.is_some_and(|brush| cluster.style().brush != brush) {
            previous = None;
            continue;
        }
        let (ascent, descent) = *metrics.get_or_insert((placed.ascent, placed.descent));
        let top = placed.baseline - ascent;
        let height = ascent + descent;
        let advance = cluster.advance();
        let text = cluster.text_range();
        let rtl = cluster.is_rtl();
        if text.start == range.start {
            caret = Some([
                if rtl { placed.x + advance } else { placed.x },
                top,
                0.0,
                height,
            ]);
        } else if text.end == range.start && caret.is_none() {
            caret = Some([
                if rtl { placed.x } else { placed.x + advance },
                top,
                0.0,
                height,
            ]);
        }
        if !(range.start < text.end && text.start < range.end) {
            previous = None;
            continue;
        }
        match rects.last_mut() {
            #[allow(clippy::float_cmp)]
            Some(last) if previous == Some(rtl) && last[1] == top => {
                last[2] = placed.x + advance - last[0];
            }
            _ => rects.push([placed.x, top, advance, height]),
        }
        previous = Some(rtl);
    }
    if range.is_empty() {
        return caret.into_iter().collect();
    }
    rects
}

fn clusters(layout: &TextLayout<u32>) -> impl Iterator<Item = Cluster<'_, u32>> {
    layout
        .lines()
        .flat_map(|line| line.runs().collect::<Vec<_>>())
        .flat_map(|run| run.clusters().collect::<Vec<_>>())
}

fn brush_at(layout: &TextLayout<u32>, index: usize) -> Option<u32> {
    clusters(layout)
        .find(|cluster| cluster.text_range().contains(&index))
        .or_else(|| clusters(layout).find(|cluster| cluster.text_range().end == index))
        .map(|cluster| cluster.style().brush)
}

struct ControlText<'a> {
    item: &'a LayoutBox,
    text: TextLayout<u32>,
    shift: [f32; 2],
}

fn control_text<'a>(
    item: &'a LayoutBox,
    value: &str,
    wrap: bool,
    scroll: [f32; 2],
    fonts: u32,
) -> ControlText<'a> {
    let layout = &item.layout;
    let content = [
        layout.size.width
            - layout.border.left
            - layout.border.right
            - layout.padding.left
            - layout.padding.right,
        layout.size.height
            - layout.border.top
            - layout.border.bottom
            - layout.padding.top
            - layout.padding.bottom,
    ];
    let mut style = text_style(item.element.get(), &item.style);
    if wrap && style.overflow_wrap == OverflowWrap::Normal {
        style.overflow_wrap = OverflowWrap::BreakWord;
    }
    let text = with_text(fonts, |fonts, layout| {
        let mut builder = layout.tree_builder(fonts, 1.0, true, &style);
        builder.set_base_direction(base_direction(&item.style));
        builder.push_text(value);
        let mut text = TextLayout::new();
        builder.build_into(&mut text);
        text.break_all_lines(wrap.then_some(content[0].max(0.0)));
        text
    });
    let height = if value.is_empty() {
        line_height(&item.style)
    } else {
        text.height()
    };
    let center = if wrap {
        0.0
    } else {
        ((content[1] - height) / 2.0).max(0.0)
    };
    ControlText {
        item,
        text,
        shift: [-scroll[0], center - scroll[1]],
    }
}

fn control_index(
    item: &LayoutBox,
    value: &str,
    wrap: bool,
    scroll: [f32; 2],
    fonts: u32,
    x: f32,
    y: f32,
) -> u32 {
    let control = control_text(item, value, wrap, scroll, fonts);
    let [left, top, _, _] = text_rect(item, control.shift[0], control.shift[1], 0.0, 0.0);
    let byte = index_at(&control.text, x - left, y - top);
    u32::try_from(byte_to_utf16(value, byte)).unwrap_or(u32::MAX)
}

impl Tree {
    pub fn control_text_rects(
        &mut self,
        element: NodeId,
        value: &str,
        start: u32,
        end: u32,
        wrap: bool,
    ) -> Vec<[f32; 4]> {
        let document = self.owner_document(element);
        if !self.is_connected(element) || self.document_layout(document).is_none() {
            return Vec::new();
        }
        let scroll = self.scroll_position(element);
        let Some(layout) = self.layouts.get(&document) else {
            return Vec::new();
        };
        let Some(item) = layout
            .principal
            .get(&element)
            .map(|&index| &layout.boxes[index])
        else {
            return Vec::new();
        };
        let control = control_text(item, value, wrap, scroll, layout.key.font_set);
        let range = utf16_to_byte(value, start as usize)..utf16_to_byte(value, end as usize);
        let mut rects = range_rects(&control.text, range.clone(), None, true);
        if rects.is_empty() && range.is_empty() {
            rects.push([0.0, 0.0, 0.0, line_height(&item.style)]);
        }
        rects
            .into_iter()
            .map(|[x, y, width, height]| {
                text_rect(
                    control.item,
                    x + control.shift[0],
                    y + control.shift[1],
                    width,
                    height,
                )
            })
            .collect()
    }

    pub fn control_index_at(
        &mut self,
        element: NodeId,
        value: &str,
        x: f32,
        y: f32,
        wrap: bool,
    ) -> u32 {
        let document = self.owner_document(element);
        if self.document_layout(document).is_none() {
            return 0;
        }
        let scroll = self.scroll_position(element);
        let Some(layout) = self.layouts.get(&document) else {
            return 0;
        };
        layout.principal.get(&element).map_or(0, |&index| {
            control_index(
                &layout.boxes[index],
                value,
                wrap,
                scroll,
                layout.key.font_set,
                x,
                y,
            )
        })
    }

    fn scroll_position(&self, element: NodeId) -> [f32; 2] {
        self.store
            .scroll_positions
            .get(&element)
            .map_or([0.0, 0.0], |entry| entry.0)
    }

    pub fn caret_position_from_point(
        &mut self,
        document: NodeId,
        x: f32,
        y: f32,
    ) -> Option<(NodeId, u32)> {
        let hits = self.elements_from_point(document, x, y);
        let layout = self.layouts.get(&document)?;
        if let Some(&control) = hits.first()
            && let Some(offset) = self.control_offset(layout, control, x, y)
        {
            return Some((control, offset));
        }
        let index = hits
            .iter()
            .find_map(|element| {
                layout.inline_roots.get(element).copied().or_else(|| {
                    layout
                        .principal
                        .get(element)
                        .copied()
                        .filter(|&index| layout.boxes[index].text.is_some())
                })
            })
            .or_else(|| {
                let start = *layout.principal.get(hits.first()?)?;
                nearest_text_box(layout, start, x, y)
            })?;
        let item = &layout.boxes[index];
        let text = item.text.as_deref()?;
        let outer = padding_box(item);
        let byte = index_at(
            text,
            x - outer.left - item.layout.padding.left,
            y - outer.top - item.layout.padding.top,
        );
        let node = NodeId::new(brush_at(text, byte)?)?;
        if self.node_type(node) != NodeType::Text {
            return None;
        }
        let offset = byte_to_utf16(self.data(node), layout.dom_offset(node, byte)?);
        Some((node, u32::try_from(offset).unwrap_or(u32::MAX)))
    }

    fn control_offset(
        &self,
        layout: &DocumentLayout,
        control: NodeId,
        x: f32,
        y: f32,
    ) -> Option<u32> {
        let record = self.element(control)?;
        let multiline = self.is_html_element(control, &local_name!("textarea"));
        let text_input = self.is_html_element(control, &local_name!("input"))
            && record
                .attribute(&ns!(), &local_name!("type"))
                .is_none_or(|kind| {
                    matches!(
                        kind.to_ascii_lowercase().as_str(),
                        "text" | "search" | "url" | "tel" | "email" | "password" | ""
                    )
                });
        if !multiline && !text_input {
            return None;
        }
        let value = self
            .store
            .control_values
            .get(&control)
            .cloned()
            .unwrap_or_else(|| {
                if multiline {
                    self.children(control)
                        .filter(|&child| self.node_type(child) == NodeType::Text)
                        .map(|child| self.data(child))
                        .collect()
                } else {
                    record
                        .attribute(&ns!(), &local_name!("value"))
                        .unwrap_or("")
                        .to_owned()
                }
            });
        let item = &layout.boxes[*layout.principal.get(&control)?];
        let scroll = self.scroll_position(control);
        Some(control_index(
            item,
            &value,
            multiline,
            scroll,
            layout.key.font_set,
            x,
            y,
        ))
    }

    pub fn text_range_rects(&mut self, node: NodeId, start: u32, end: u32) -> Vec<[f32; 4]> {
        let document = self.owner_document(node);
        if !self.is_connected(node) || self.document_layout(document).is_none() {
            return Vec::new();
        }
        let Some(layout) = self.layouts.get(&document) else {
            return Vec::new();
        };
        let Some(&root) = layout.inline_roots.get(&node) else {
            return Vec::new();
        };
        let item = &layout.boxes[root];
        let shift = self.sticky_shift(layout, document, root);
        let Some(text) = item.text.as_deref() else {
            return Vec::new();
        };
        let data = self.data(node);
        let offset = |utf16: u32| layout.layout_offset(node, utf16_to_byte(data, utf16 as usize));
        let (Some(start), Some(end)) = (offset(start), offset(end)) else {
            return Vec::new();
        };
        range_rects(text, start..end, Some(node.get()), true)
            .into_iter()
            .map(|[x, y, width, height]| {
                let [x, y, width, height] = text_rect(item, x, y, width, height);
                [x + shift.x, y + shift.y, width, height]
            })
            .collect()
    }
}
