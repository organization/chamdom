use std::borrow::Cow;
use std::cell::OnceCell;
use std::collections::HashMap;

use html5ever::{local_name, ns};
use parley::{InlineBox, InlineBoxKind, Layout as TextLayout, StyleProperty, WhiteSpaceCollapse};
use style::computed_values::position::T as Position;
use style::dom::TElement;
use style::logical_geometry::WritingMode;
use style::properties::ComputedValues;
use style::selector_parser::PseudoElement;
use style::servo_arc::Arc;
use style::stylesheets::container_rule::ContainerScrollState;
use style::values::computed::ContainerType;
use style::values::generics::counters::{Content, ContentItem};
use style::values::specified::box_::DisplayInside;
use style_dom::ElementState;
use stylo_taffy::{StyleFlags, TaffyStyloStyle, WritingModeExt};
use taffy::{AvailableSpace, Cache, CoreStyle, Layout, Point, Size, compute_root_layout};

use super::paint::Drawable;
use super::pass::{Pass, place, taffy_id, to_physical};
use super::replaced::{fills_width, keeps_ratio, replaced_size};
use super::table::TableWrapper;
use super::text_style::{text_style, transform_text, vertical_align, white_space_collapse};
use super::{
    DocumentLayout, Kind, Layer, LayoutBox, base_direction, content_size, inline_flow,
    inline_outside, is_floating, is_out_of_flow, is_white_space, with_text,
};
use crate::ensure_sufficient_stack;
use crate::select::ElementRef;
use crate::tree::{NodeId, NodeType, Store, Tree};

// HACK: parley resolves nested span styles recursively and panics past u16::MAX styles, so inline
// elements nested deeper than this keep their ancestor's text style.
const MAX_INLINE_DEPTH: usize = 256;

// HACK: an inline box without text of its own gets a zero-width character, which parley shapes to an
// empty run with the box's font metrics, so the box still gets a position and a line fragment. A
// word joiner adds no line break opportunity; after white space, where the line can already break,
// a zero-width space keeps the break before the box's position instead of removing it.
const EMPTY_INLINE_MARKER: &str = "\u{2060}";

const EMPTY_INLINE_MARKER_AFTER_SPACE: &str = "\u{200b}";

fn out_of_flow_containers(boxes: &[LayoutBox]) -> Vec<Option<usize>> {
    let mut containers = vec![None; boxes.len()];
    for (container, item) in boxes.iter().enumerate().rev() {
        let claims = TaffyStyloStyle::new(&*item.style, item.flags).is_containing_block();
        for &child in &item.hoisted {
            let claimed = if boxes[child].style.get_box().position == Position::Fixed {
                claims.fixed
            } else {
                claims.absolute
            };
            containers[child] = (item.parent.is_some() || claimed).then_some(container);
        }
    }
    containers
}

#[derive(Clone, Copy)]
enum Item {
    Text(NodeId),
    Element(NodeId),
    Generated(NodeId, usize),
}

pub(super) type Generated = HashMap<NodeId, [Option<(Arc<ComputedValues>, String)>; 3]>;

fn generated_text(style: &ComputedValues) -> Option<String> {
    if style.get_box().display.is_none() {
        return None;
    }
    let Content::Items(items) = &style.get_counters().content else {
        return None;
    };
    let mut text = String::new();
    for item in &items.items[..items.alt_start.min(items.items.len())] {
        match item {
            ContentItem::String(value) => text.push_str(value),
            ContentItem::Counter(..) | ContentItem::Counters(..) => text.push('0'),
            ContentItem::OpenQuote => text.push('\u{201c}'),
            ContentItem::CloseQuote => text.push('\u{201d}'),
            _ => {}
        }
    }
    Some(text)
}

struct Builder<'a> {
    tree: &'a Tree,
    document: NodeId,
    styles: &'a HashMap<NodeId, Arc<ComputedValues>>,
    wrappers: &'a HashMap<NodeId, TableWrapper>,
    generated: &'a Generated,
    boxes: Vec<LayoutBox>,
    principal: HashMap<NodeId, usize>,
    inline_roots: HashMap<NodeId, usize>,
    text_offsets: HashMap<NodeId, Vec<[usize; 3]>>,
    generated_text: HashMap<usize, Vec<(std::ops::Range<usize>, usize)>>,
    generated_boxes: HashMap<(NodeId, usize), usize>,
    blocks: HashMap<NodeId, bool>,
    queue: Vec<(usize, NodeId)>,
    texts: Vec<(usize, String)>,
    glyphs: usize,
    after_space: bool,
}

impl Builder<'_> {
    fn font_set(&self) -> u32 {
        self.tree.document(self.document).fonts
    }

    fn push(
        &mut self,
        element: NodeId,
        anonymous: bool,
        style: Arc<ComputedValues>,
        kind: Kind,
    ) -> usize {
        let out_of_flow = !anonymous && is_out_of_flow(&style);
        let layer = if out_of_flow
            && !matches!(
                style.pseudo(),
                Some(PseudoElement::Before | PseudoElement::After | PseudoElement::InterestButton)
            )
            && ElementRef::new(&self.tree.store, element).is_some_and(|record| {
                record.state().intersects(
                    ElementState::POPOVER_OPEN | ElementState::MODAL | ElementState::FULLSCREEN,
                )
            }) {
            Layer::Top
        } else {
            Layer::Document
        };
        let intrinsic = if kind == Kind::Replaced {
            replaced_size(self.tree, element, &style).unwrap_or(Size::ZERO)
        } else {
            Size::ZERO
        };
        let flags = if kind == Kind::Replaced {
            StyleFlags::IS_REPLACED
        } else {
            StyleFlags::empty()
        };
        self.boxes.push(LayoutBox {
            element,
            style,
            flags,
            kind,
            children: Vec::new(),
            hoisted: Vec::new(),
            out_of_flow,
            text: None,
            intrinsic,
            fills_width: kind == Kind::Replaced && fills_width(self.tree, element),
            keeps_ratio: kind == Kind::Replaced && keeps_ratio(self.tree, element, intrinsic),
            cache: Cache::new(),
            layout: Layout::default(),
            origin: Point::ZERO,
            parent: None,
            context: WritingMode::empty(),
            grid: None,
            drawable: if kind == Kind::Replaced && self.tree.is_drawable_canvas(element) {
                Drawable::Canvas
            } else {
                Drawable::None
            },
            candidate: None,
            anchor_center: Point { x: None, y: None },
            overflow_limit: None,
            layer,
            scrollable_overflow: OnceCell::new(),
        });
        self.boxes.len() - 1
    }

    fn element_box(&mut self, element: NodeId) -> Option<usize> {
        let mut style = self.styles.get(&element)?.clone();
        let display = style.get_box().display;
        if display.is_none() || display.is_contents() {
            return None;
        }
        if let Some(wrapper) = self.wrappers.get(&element) {
            let index = self.push(element, false, wrapper.style.clone(), Kind::FlowRoot);
            self.principal.insert(element, index);
            for &caption in &wrapper.before {
                if let Some(child) = self.element_box(caption) {
                    self.boxes[index].children.push(child);
                }
            }
            let grid = self.push(element, true, style, Kind::Grid);
            self.boxes[index].children.push(grid);
            self.queue.push((grid, element));
            for &caption in &wrapper.after {
                if let Some(child) = self.element_box(caption) {
                    self.boxes[index].children.push(child);
                }
            }
            return Some(index);
        }
        let replaced = replaced_size(self.tree, element, &style).is_some();
        if !replaced && inline_flow(display) && !is_out_of_flow(&style) {
            style = self.tree.derived_style(self.document, &style, |builder| {
                builder.reset_margin_struct();
                builder.reset_padding_struct();
                builder.reset_border_struct();
            });
        }
        let kind = if replaced {
            Kind::Replaced
        } else {
            match display.inside() {
                DisplayInside::Flex | DisplayInside::TableRow => Kind::Flex,
                DisplayInside::Grid => Kind::Grid,
                DisplayInside::FlowRoot | DisplayInside::TableCell | DisplayInside::Table => {
                    Kind::FlowRoot
                }
                _ => Kind::Flow,
            }
        };
        let index = self.push(element, false, style, kind);
        self.principal.insert(element, index);
        if kind != Kind::Replaced || self.boxes[index].drawable.is_canvas() {
            self.queue.push((index, element));
        }
        Some(index)
    }

    fn drain(&mut self) {
        loop {
            if let Some((index, element)) = self.queue.pop() {
                match self.boxes[index].kind {
                    Kind::Flex | Kind::Grid => self.build_items(index, element),
                    _ => self.build_flow(index, element),
                }
            } else if let Some((index, text)) = self.texts.pop() {
                self.build_text(index, &text);
            } else {
                break;
            }
        }
    }

    fn generated(&self, element: NodeId, which: usize) -> Option<&(Arc<ComputedValues>, String)> {
        self.generated.get(&element)?[which].as_ref()
    }

    fn flatten(&self, node: NodeId, items: &mut Vec<Item>) {
        if self.generated(node, 0).is_some() {
            items.push(Item::Generated(node, 0));
        }
        self.flatten_children(node, items);
        if self.generated(node, 1).is_some() {
            items.push(Item::Generated(node, 1));
        }
    }

    fn flatten_children(&self, node: NodeId, items: &mut Vec<Item>) {
        for child in self.tree.layout_children(node) {
            match self.tree.node_type(child) {
                NodeType::Text => items.push(Item::Text(child)),
                NodeType::Element => {
                    let Some(style) = self.styles.get(&child) else {
                        continue;
                    };
                    if style.get_box().display.is_contents() {
                        ensure_sufficient_stack(|| self.flatten(child, items));
                    } else {
                        items.push(Item::Element(child));
                    }
                    if self.generated(child, 2).is_some() {
                        items.push(Item::Generated(child, 2));
                    }
                }
                _ => {}
            }
        }
    }

    fn contains_block(&mut self, element: NodeId) -> bool {
        if let Some(&known) = self.blocks.get(&element) {
            return known;
        }
        let mut items = Vec::new();
        self.flatten(element, &mut items);
        let result = items.iter().any(|item| self.item_is_block(*item));
        self.blocks.insert(element, result);
        result
    }

    fn item_is_block(&mut self, item: Item) -> bool {
        match item {
            Item::Text(_) => false,
            Item::Element(child) => self.is_block_level(child),
            Item::Generated(element, which) => {
                self.generated(element, which).is_some_and(|(style, _)| {
                    !is_out_of_flow(style)
                        && !is_floating(style)
                        && !inline_outside(style.get_box().display)
                })
            }
        }
    }

    fn generated_box(&mut self, element: NodeId, which: usize) -> Option<usize> {
        let (style, text) = self.generated(element, which)?.clone();
        let display = style.get_box().display;
        let kind = match display.inside() {
            DisplayInside::Flex => Kind::Flex,
            DisplayInside::Grid => Kind::Grid,
            DisplayInside::FlowRoot | DisplayInside::TableCell | DisplayInside::Table => {
                Kind::FlowRoot
            }
            _ => Kind::Flow,
        };
        let index = self.push(element, false, style, kind);
        self.generated_boxes.insert((element, which), index);
        if !text.is_empty() {
            self.texts.push((index, text));
        }
        Some(index)
    }

    fn build_text(&mut self, index: usize, text: &str) {
        let style = self.boxes[index].style.clone();
        let brush = self.boxes[index].element.get();
        let layout = with_text(self.font_set(), |fonts, layout| {
            let mut builder = layout.tree_builder(fonts, 1.0, true, &text_style(brush, &style));
            builder.set_base_direction(base_direction(&style));
            builder.push_text(&transform_text(text, &style));
            let mut layout = TextLayout::new();
            builder.build_into(&mut layout);
            layout
        });
        self.boxes[index].kind = Kind::Inline;
        self.boxes[index].text = Some(Box::new(layout));
    }

    fn is_block_level(&mut self, element: NodeId) -> bool {
        let Some(style) = self.styles.get(&element) else {
            return false;
        };
        if is_out_of_flow(style) || is_floating(style) {
            return false;
        }
        let display = style.get_box().display;
        if !inline_outside(display) {
            return true;
        }
        inline_flow(display)
            && replaced_size(self.tree, element, style).is_none()
            && ensure_sufficient_stack(|| self.contains_block(element))
    }

    fn is_collapsible(&self, text: NodeId) -> bool {
        let collapses = self
            .tree
            .parent(text)
            .and_then(|parent| self.styles.get(&parent))
            .is_none_or(|style| {
                white_space_collapse(style.get_inherited_text().white_space_collapse)
                    == WhiteSpaceCollapse::Collapse
            });
        collapses
            && self
                .tree
                .data(text)
                .bytes()
                .all(|byte| matches!(byte, b' ' | b'\t' | b'\n' | b'\r' | b'\x0c'))
    }

    fn anonymous(&mut self, parent: usize, items: &[Item]) {
        if items.iter().all(|item| match item {
            Item::Text(text) => self.is_collapsible(*text),
            Item::Element(_) | Item::Generated(..) => false,
        }) {
            return;
        }
        let element = self.boxes[parent].element;
        let style = self
            .tree
            .anonymous_style(self.document, &self.boxes[parent].style);
        let index = self.push(element, true, style, Kind::Inline);
        self.boxes[parent].children.push(index);
        self.build_inline(index, items);
    }

    fn build_drawable_content(&mut self, index: usize, element: NodeId) {
        let mut items = Vec::new();
        self.flatten_children(element, &mut items);
        let mut run = Vec::new();
        for item in items {
            match item {
                Item::Text(_) => run.push(item),
                Item::Element(child) => {
                    self.anonymous(index, &run);
                    run.clear();
                    if let Some(child_box) = self.element_box(child) {
                        self.boxes[index].children.push(child_box);
                    }
                }
                Item::Generated(..) => {}
            }
        }
        self.anonymous(index, &run);
    }

    fn build_flow(&mut self, index: usize, element: NodeId) {
        if self.boxes[index].kind == Kind::Replaced {
            self.build_drawable_content(index, element);
            return;
        }
        let mut items = Vec::new();
        self.flatten(element, &mut items);
        let has_block = items.iter().any(|item| self.item_is_block(*item));
        let floats_only = !has_block
            && items.iter().any(|item| match *item {
                Item::Element(child) => is_floating(&self.styles[&child]),
                _ => false,
            })
            && items.iter().all(|item| match *item {
                Item::Text(text) => self.is_collapsible(text),
                Item::Element(child) => {
                    let style = &self.styles[&child];
                    is_floating(style) || is_out_of_flow(style)
                }
                Item::Generated(..) => false,
            });
        if !has_block && !floats_only {
            self.build_inline(index, &items);
            return;
        }
        let mut run = Vec::new();
        for item in items {
            let block = match item {
                Item::Text(_) => false,
                Item::Element(child) => {
                    let style = &self.styles[&child];
                    floats_only
                        || self.is_block_level(child)
                        || (run.is_empty() && is_out_of_flow(style))
                }
                Item::Generated(..) => self.item_is_block(item),
            };
            if block {
                self.flush_run(index, &run);
                run.clear();
                let child_box = match item {
                    Item::Element(child) => self.element_box(child),
                    Item::Generated(element, which) => self.generated_box(element, which),
                    Item::Text(_) => None,
                };
                if let Some(child_box) = child_box {
                    self.boxes[index].children.push(child_box);
                }
            } else {
                run.push(item);
            }
        }
        self.flush_run(index, &run);
    }

    fn flush_run(&mut self, parent: usize, run: &[Item]) {
        let floats = run.iter().any(|item| match *item {
            Item::Element(child) => is_floating(&self.styles[&child]),
            _ => false,
        });
        let blank = run.iter().all(|item| match *item {
            Item::Text(text) => self.is_collapsible(text),
            Item::Element(child) => is_floating(&self.styles[&child]),
            Item::Generated(..) => false,
        });
        if !(floats && blank) {
            self.anonymous(parent, run);
            return;
        }
        for item in run {
            if let Item::Element(child) = *item
                && let Some(child_box) = self.element_box(child)
            {
                self.boxes[parent].children.push(child_box);
            }
        }
    }

    fn build_items(&mut self, index: usize, element: NodeId) {
        let mut items = Vec::new();
        self.flatten(element, &mut items);
        let captions = self
            .wrappers
            .get(&element)
            .map(|wrapper| [&wrapper.before[..], &wrapper.after[..]]);
        let mut run = Vec::new();
        for item in items {
            let child_box = match item {
                Item::Text(_) => {
                    run.push(item);
                    continue;
                }
                Item::Element(child)
                    if captions
                        .is_some_and(|lists| lists.iter().any(|list| list.contains(&child))) =>
                {
                    continue;
                }
                Item::Element(child) => {
                    self.anonymous(index, &run);
                    self.element_box(child)
                }
                Item::Generated(element, which) => {
                    self.anonymous(index, &run);
                    self.generated_box(element, which)
                }
            };
            run.clear();
            if let Some(child_box) = child_box {
                self.boxes[index].children.push(child_box);
            }
        }
        self.anonymous(index, &run);
    }

    fn build_inline(&mut self, index: usize, items: &[Item]) {
        let root_style = self.boxes[index].style.clone();
        let brush = self.boxes[index].element.get();
        let mut content = false;
        let layout = with_text(self.font_set(), |fonts, layout| {
            let mut builder =
                layout.tree_builder(fonts, 1.0, true, &text_style(brush, &root_style));
            builder.set_base_direction(base_direction(&root_style));
            self.after_space = false;
            for item in items {
                self.push_inline(&mut builder, index, item, &mut content, 0);
            }
            let mut layout = TextLayout::new();
            builder.build_into(&mut layout);
            layout
        });
        self.boxes[index].kind = Kind::Inline;
        if content {
            self.boxes[index].text = Some(Box::new(layout));
        } else {
            self.boxes[index].kind = Kind::Flow;
        }
    }

    fn push_inline_element(
        &mut self,
        builder: &mut parley::TreeBuilder<'_, u32>,
        root: usize,
        element: NodeId,
        style: &ComputedValues,
        content: &mut bool,
        depth: usize,
    ) {
        self.inline_roots.insert(element, root);
        let styled = depth < MAX_INLINE_DEPTH;
        if styled {
            builder.push_style_span(text_style(element.get(), style));
        }
        let mut items = Vec::new();
        self.flatten(element, &mut items);
        let glyphs = self.glyphs;
        for child in &items {
            ensure_sufficient_stack(|| {
                self.push_inline(builder, root, child, content, depth + 1);
            });
        }
        if self.glyphs == glyphs {
            builder.push_style_modification_span(&[StyleProperty::Brush(element.get())]);
            builder.push_text(if self.after_space {
                EMPTY_INLINE_MARKER_AFTER_SPACE
            } else {
                EMPTY_INLINE_MARKER
            });
            self.after_space = false;
            builder.pop_style_span();
        }
        if styled {
            builder.pop_style_span();
        }
    }

    fn push_inline(
        &mut self,
        builder: &mut parley::TreeBuilder<'_, u32>,
        root: usize,
        item: &Item,
        content: &mut bool,
        depth: usize,
    ) {
        match *item {
            Item::Text(text) => {
                self.inline_roots.insert(text, root);
                if !self.is_collapsible(text) {
                    *content = true;
                    self.glyphs += 1;
                }
                let data = self.tree.data(text);
                if !data.is_empty() {
                    self.after_space = data.ends_with(is_white_space);
                }
                let style = self
                    .tree
                    .parent(text)
                    .and_then(|parent| self.styles.get(&parent));
                builder.push_style_modification_span(&[StyleProperty::Brush(text.get())]);
                self.text_offsets.insert(
                    text,
                    push_mapped(builder, data, style.map(|style| &**style)),
                );
                builder.pop_style_span();
            }
            Item::Generated(element, which) => {
                let Some((style, text)) = self.generated(element, which).cloned() else {
                    return;
                };
                let display = style.get_box().display;
                if inline_flow(display) && !is_out_of_flow(&style) {
                    *content |= !text.is_empty();
                    self.glyphs += usize::from(!text.is_empty());
                    if !text.is_empty() {
                        self.after_space = text.ends_with(is_white_space);
                    }
                    builder.push_style_span(text_style(element.get(), &style));
                    let start = builder.text().len();
                    builder.push_text(&transform_text(&text, &style));
                    let end = builder.text().len();
                    self.generated_text
                        .entry(root)
                        .or_default()
                        .push((start..end, which));
                    builder.pop_style_span();
                } else if let Some(child) = self.generated_box(element, which) {
                    *content = true;
                    self.boxes[root].children.push(child);
                    builder.push_inline_box(inline_box(child, is_out_of_flow(&style), &style));
                }
            }
            Item::Element(element) => {
                let Some(style) = self.styles.get(&element).cloned() else {
                    return;
                };
                let display = style.get_box().display;
                let replaced = replaced_size(self.tree, element, &style).is_some();
                if is_out_of_flow(&style) {
                    if let Some(child) = self.element_box(element) {
                        self.boxes[root].children.push(child);
                        builder.push_inline_box(inline_box(child, true, &style));
                    }
                } else if self.tree.is_html_element(element, &local_name!("br")) {
                    self.inline_roots.insert(element, root);
                    *content = true;
                    self.glyphs += 1;
                    self.after_space = true;
                    builder.push_style_modification_span(&[
                        StyleProperty::Brush(element.get()),
                        StyleProperty::WhiteSpaceCollapse(WhiteSpaceCollapse::Preserve),
                    ]);
                    builder.push_text(EMPTY_INLINE_MARKER);
                    builder.push_text("\n");
                    builder.pop_style_span();
                } else if inline_flow(display) && !replaced {
                    self.push_inline_element(builder, root, element, &style, content, depth);
                } else if let Some(child) = self.element_box(element) {
                    *content = true;
                    self.boxes[root].children.push(child);
                    builder.push_inline_box(inline_box(child, false, &style));
                }
            }
        }
    }
}

fn inline_box(child: usize, out_of_flow: bool, style: &ComputedValues) -> InlineBox {
    InlineBox {
        id: child as u64,
        kind: if out_of_flow {
            InlineBoxKind::OutOfFlow
        } else {
            InlineBoxKind::InFlow
        },
        index: 0,
        width: 0.0,
        height: 0.0,
        baseline: None,
        vertical_align: vertical_align(style),
    }
}

fn push_mapped(
    builder: &mut parley::TreeBuilder<'_, u32>,
    text: &str,
    style: Option<&ComputedValues>,
) -> Vec<[usize; 3]> {
    let mut offsets = Vec::new();
    let mut start = 0;
    while let Some(first) = text[start..].chars().next() {
        let white = is_white_space(first);
        let end = text[start..]
            .find(|character| is_white_space(character) != white)
            .map_or(text.len(), |length| start + length);
        let chunk = style.map_or(Cow::Borrowed(&text[start..end]), |style| {
            transform_text(&text[start..end], style)
        });
        let before = builder.text().len();
        builder.push_text(&chunk);
        let after = builder.text().len();
        let kept = if after - before >= chunk.len() {
            chunk.len()
        } else {
            0
        };
        offsets.push([start, after - kept, kept]);
        start = end;
    }
    offsets
}

impl Tree {
    fn has_interest_button(&self, node: NodeId) -> bool {
        self.element(node).is_some_and(|record| {
            record
                .attribute(&ns!(), &html5ever::LocalName::from("interestfor"))
                .is_some()
                && match record.name.ns {
                    ns!(html) => {
                        matches!(record.name.local, local_name!("a") | local_name!("button"))
                    }
                    ns!(svg) => record.name.local == local_name!("a"),
                    _ => false,
                }
        })
    }

    fn collect_styles(
        &mut self,
        root: NodeId,
    ) -> (HashMap<NodeId, Arc<ComputedValues>>, Generated) {
        let mut styles = HashMap::new();
        let mut generated = HashMap::new();
        for (node, style) in self.resolve_tree(root, Store::layout_children) {
            let [before, after] = self.generated_styles(node);
            let interest_button = self
                .has_interest_button(node)
                .then(|| self.computed_pseudo_style(node, &PseudoElement::InterestButton))
                .flatten();
            let content = [before, after, interest_button].map(|pseudo| {
                pseudo.and_then(|pseudo| generated_text(&pseudo).map(|text| (pseudo, text)))
            });
            if content.iter().any(Option::is_some) {
                generated.insert(node, content);
            }
            styles.insert(node, style);
        }
        (styles, generated)
    }

    #[allow(clippy::type_complexity, clippy::too_many_lines)]
    pub(super) fn build_layout(
        &mut self,
        document: NodeId,
        root: NodeId,
    ) -> (
        DocumentLayout,
        HashMap<NodeId, [f32; 2]>,
        HashMap<NodeId, ContainerScrollState>,
    ) {
        let (mut styles, generated) = self.collect_styles(root);
        let wrappers = self.emulate_tables(document, &mut styles);
        let key = self.layout_key(document);
        let mut builder = Builder {
            tree: self,
            document,
            styles: &styles,
            wrappers: &wrappers,
            generated: &generated,
            boxes: Vec::new(),
            principal: HashMap::new(),
            inline_roots: HashMap::new(),
            text_offsets: HashMap::new(),
            generated_text: HashMap::new(),
            generated_boxes: HashMap::new(),
            blocks: HashMap::new(),
            queue: Vec::new(),
            texts: Vec::new(),
            glyphs: 0,
            after_space: false,
        };
        let root_box = builder.element_box(root);
        builder.drain();
        for parent in 0..builder.boxes.len() {
            let mode = builder.boxes[parent].style.writing_mode;
            for position in 0..builder.boxes[parent].children.len() {
                let child = builder.boxes[parent].children[position];
                builder.boxes[child].parent = Some(parent);
                builder.boxes[child].context = mode;
            }
        }
        let mut layout = DocumentLayout {
            boxes: builder.boxes,
            principal: builder.principal,
            inline_roots: builder.inline_roots,
            text_offsets: builder.text_offsets,
            generated_text: builder.generated_text,
            generated: builder.generated_boxes,
            containers: Vec::new(),
            key,
            extent: Size::ZERO,
            sticky: false,
            styles: HashMap::new(),
            generated_styles: HashMap::new(),
            anchored: HashMap::new(),
        };
        layout.sticky = layout
            .boxes
            .iter()
            .any(|item| item.style.get_box().position == Position::Sticky);
        self.mark_paint_roots(&mut layout);
        if let Some(root_box) = root_box {
            let (width, height) = key.viewport;
            let mode = layout.boxes[root_box].style.writing_mode;
            layout.boxes[root_box].context = mode;
            let mut pass = Pass {
                boxes: &mut layout.boxes,
            };
            compute_root_layout(
                &mut pass,
                taffy_id(root_box),
                mode.logical_size(Size {
                    width: AvailableSpace::Definite(width),
                    height: AvailableSpace::Definite(height),
                }),
            );
            to_physical(&mut layout.boxes[root_box], width);
            place(&mut layout.boxes, root_box, Point::ZERO);
            layout.containers = out_of_flow_containers(&layout.boxes);
            layout.styles = std::mem::take(&mut styles);
            let memory = std::mem::take(&mut self.anchor_memory);
            self.anchor_memory = self.position_anchored(&mut layout, document, root_box, memory);
            styles = std::mem::take(&mut layout.styles);
            for item in &layout.boxes {
                layout.extent.width = layout
                    .extent
                    .width
                    .max(item.origin.x + item.layout.size.width);
                layout.extent.height = layout
                    .extent
                    .height
                    .max(item.origin.y + item.layout.size.height);
            }
        }
        let sizes = styles
            .iter()
            .filter(|(_, style)| {
                style
                    .get_box()
                    .container_type
                    .intersects(ContainerType::SIZE | ContainerType::INLINE_SIZE)
            })
            .filter_map(|(node, _)| {
                let content = content_size(&layout.boxes[*layout.principal.get(node)?]);
                Some((*node, [content.width, content.height]))
            })
            .collect();
        let scroll_states = styles
            .iter()
            .filter(|(_, style)| {
                style
                    .get_box()
                    .container_type
                    .intersects(ContainerType::SCROLL_STATE)
            })
            .filter_map(|(node, _)| {
                let index = *layout.principal.get(node)?;
                Some((*node, self.scroll_state(&layout, document, *node, index)))
            })
            .collect();
        layout.styles = styles;
        layout.generated_styles = generated;
        layout.containers = out_of_flow_containers(&layout.boxes);
        (layout, sizes, scroll_states)
    }
}
