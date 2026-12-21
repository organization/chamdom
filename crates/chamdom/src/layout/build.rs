use std::borrow::Cow;
use std::cell::OnceCell;
use std::collections::hash_map::DefaultHasher;
use std::collections::{HashMap, HashSet};
use std::hash::{Hash, Hasher};
use std::sync::atomic::Ordering::Relaxed;

use html5ever::{local_name, ns};
use parley::{FloatedBox, InlineBox, Layout as TextLayout, StyleProperty, WhiteSpaceCollapse};
use style::computed_values::position::T as Position;
use style::logical_geometry::WritingMode;
use style::properties::ComputedValues;
use style::selector_parser::PseudoElement;
use style::servo::restyle_damage::ServoRestyleDamage;
use style::servo_arc::Arc;
use style::stylesheets::container_rule::ContainerScrollState;
use style::values::computed::ContainerType;
use style::values::generics::counters::{Content, ContentItem};
use style::values::specified::box_::{DisplayInside, DisplayOutside};
use style_dom::ElementState;
use stylo_taffy::{StyleFlags, TaffyStyloStyle, WritingModeExt};
use taffy::{AvailableSpace, Cache, CoreStyle, Layout, Point, Size, compute_root_layout};

use super::anchor::uses_anchors;
use super::paint::Drawable;
use super::pass::{Pass, place, taffy_id, to_physical};
use super::replaced::{fills_width, keeps_ratio, replaced_size};
use super::table::TableWrapper;
use super::text_style::{text_style, transform_text, vertical_align, white_space_collapse};
use super::{
    DocumentLayout, Kind, Layer, LayoutBox, LayoutKey, base_direction, content_size, inline_flow,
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

type Styles = HashMap<NodeId, Arc<ComputedValues>>;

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
    styles: &'a Styles,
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
    slot: Option<usize>,
    free: Vec<usize>,
    fresh: Vec<usize>,
    reusable: HashMap<NodeId, usize>,
}

fn blank(element: NodeId, style: Arc<ComputedValues>) -> LayoutBox {
    LayoutBox {
        element,
        style,
        flags: StyleFlags::empty(),
        kind: Kind::Flow,
        children: Vec::new(),
        hoisted: Vec::new(),
        out_of_flow: false,
        text: None,
        performed: None,
        intrinsic: Size::ZERO,
        fills_width: false,
        keeps_ratio: false,
        cache: Cache::new(),
        layout: Layout::default(),
        logical: Layout::default(),
        origin: Point::ZERO,
        parent: None,
        context: WritingMode::empty(),
        grid: None,
        drawable: Drawable::None,
        candidate: None,
        anchor_center: Point { x: None, y: None },
        overflow_limit: None,
        layer: Layer::Document,
        scrollable_overflow: OnceCell::new(),
    }
}

impl<'a> Builder<'a> {
    fn new(
        tree: &'a Tree,
        document: NodeId,
        styles: &'a Styles,
        wrappers: &'a HashMap<NodeId, TableWrapper>,
        generated: &'a Generated,
        layout: &mut DocumentLayout,
    ) -> Self {
        Builder {
            tree,
            document,
            styles,
            wrappers,
            generated,
            boxes: std::mem::take(&mut layout.boxes),
            principal: std::mem::take(&mut layout.principal),
            inline_roots: std::mem::take(&mut layout.inline_roots),
            text_offsets: std::mem::take(&mut layout.text_offsets),
            generated_text: std::mem::take(&mut layout.generated_text),
            generated_boxes: std::mem::take(&mut layout.generated),
            blocks: HashMap::new(),
            queue: Vec::new(),
            texts: Vec::new(),
            glyphs: 0,
            after_space: false,
            slot: None,
            free: std::mem::take(&mut layout.free),
            fresh: Vec::new(),
            reusable: HashMap::new(),
        }
    }

    fn finish(mut self, layout: &mut DocumentLayout) -> Vec<usize> {
        for &parent in &self.fresh {
            let mode = self.boxes[parent].style.writing_mode;
            for position in 0..self.boxes[parent].children.len() {
                let child = self.boxes[parent].children[position];
                let child = &mut self.boxes[child];
                if child.context != mode {
                    child.cache.clear();
                }
                child.parent = Some(parent);
                child.context = mode;
            }
        }
        layout.boxes = self.boxes;
        layout.principal = self.principal;
        layout.inline_roots = self.inline_roots;
        layout.text_offsets = self.text_offsets;
        layout.generated_text = self.generated_text;
        layout.generated = self.generated_boxes;
        layout.free = self.free;
        self.fresh
    }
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
                ElementState::from_bits_truncate(
                    record.0.state.load(std::sync::atomic::Ordering::Relaxed),
                )
                .intersects(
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
        let replaced = kind == Kind::Replaced;
        let item = LayoutBox {
            flags: if replaced {
                StyleFlags::IS_REPLACED
            } else {
                StyleFlags::empty()
            },
            kind,
            out_of_flow,
            intrinsic,
            fills_width: replaced && fills_width(self.tree, element),
            keeps_ratio: replaced && keeps_ratio(self.tree, element, intrinsic),
            drawable: if replaced && self.tree.is_drawable_canvas(element) {
                Drawable::Canvas
            } else {
                Drawable::None
            },
            layer,
            ..blank(element, style)
        };
        let index = if let Some(index) = self.slot.take().or_else(|| self.free.pop()) {
            self.boxes[index] = item;
            index
        } else {
            self.boxes.push(item);
            self.boxes.len() - 1
        };
        self.fresh.push(index);
        index
    }

    fn element_box(&mut self, element: NodeId) -> Option<usize> {
        if let Some(index) = self.reusable.remove(&element) {
            return Some(index);
        }
        let style = self.styles.get(&element)?.clone();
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
        let style = self.tree.principal_style(self.document, style, replaced);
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
                    if is_out_of_flow(&style) {
                        builder.push_floated_box(out_of_flow_box(child));
                    } else {
                        builder.push_inline_box(inline_box(child, &style));
                    }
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
                        builder.push_floated_box(out_of_flow_box(child));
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
                    builder.push_inline_box(inline_box(child, &style));
                }
            }
        }
    }
}

fn inline_box(child: usize, style: &ComputedValues) -> InlineBox {
    InlineBox {
        id: child as u64,
        index: 0,
        width: 0.0,
        height: 0.0,
        baseline: None,
        vertical_align: vertical_align(style),
    }
}

fn out_of_flow_box(child: usize) -> FloatedBox {
    FloatedBox {
        id: child as u64,
        index: 0,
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
        previous: Option<Box<DocumentLayout>>,
    ) -> (
        DocumentLayout,
        HashMap<NodeId, [f32; 2]>,
        HashMap<NodeId, ContainerScrollState>,
    ) {
        let (mut styles, mut generated) = self.collect_styles(root);
        let wrappers = self.emulate_tables(document, &mut styles);
        let key = self.layout_key(document);
        let signatures = self.signatures(&styles, previous.as_deref(), key);
        let reused = previous.and_then(|previous| {
            let mut sources = Sources {
                styles: &mut styles,
                generated: &mut generated,
                wrappers: &wrappers,
                signatures: &signatures,
            };
            self.rebuild_changed(*previous, document, root, key, &mut sources)
        });
        let mut layout = reused.unwrap_or_else(|| {
            let mut layout = DocumentLayout::new(key);
            let mut builder =
                Builder::new(self, document, &styles, &wrappers, &generated, &mut layout);
            builder.element_box(root);
            builder.drain();
            builder.finish(&mut layout);
            layout
        });
        layout.key = key;
        layout.signatures = signatures;
        let root_box = layout.principal.get(&root).copied();
        layout.sticky = layout
            .boxes
            .iter()
            .any(|item| item.style.get_box().position == Position::Sticky);
        self.mark_paint_roots(&mut layout);
        for item in &mut layout.boxes {
            item.scrollable_overflow = OnceCell::new();
        }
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
            if layout
                .boxes
                .iter()
                .any(|item| item.out_of_flow && uses_anchors(&item.style))
            {
                layout.containers = out_of_flow_containers(&layout.boxes);
                layout.styles = std::mem::take(&mut styles);
                let memory = std::mem::take(&mut self.anchor_memory);
                self.anchor_memory =
                    self.position_anchored(&mut layout, document, root_box, memory);
                styles = std::mem::take(&mut layout.styles);
            } else if !self.anchor_memory.is_empty() {
                let mut memory = std::mem::take(&mut self.anchor_memory);
                memory.retain(|&(element, _), _| self.owner_document(element) != document);
                self.anchor_memory = memory;
            }
            layout.extent = Size::ZERO;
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

    fn principal_style(
        &self,
        document: NodeId,
        style: Arc<ComputedValues>,
        replaced: bool,
    ) -> Arc<ComputedValues> {
        if replaced || !inline_flow(style.get_box().display) || is_out_of_flow(&style) {
            return style;
        }
        self.derived_style(document, &style, |builder| {
            builder.reset_margin_struct();
            builder.reset_padding_struct();
            builder.reset_border_struct();
        })
    }

    fn signatures(
        &self,
        styles: &Styles,
        previous: Option<&DocumentLayout>,
        key: LayoutKey,
    ) -> HashMap<NodeId, [u64; 2]> {
        let layer =
            (ElementState::POPOVER_OPEN | ElementState::MODAL | ElementState::FULLSCREEN).bits();
        let moved = previous
            .is_none_or(|previous| (previous.key.tree, previous.key.data) != (key.tree, key.data));
        styles
            .iter()
            .map(|(&node, style)| {
                let record = self.element(node);
                let flat = record.is_none_or(|record| {
                    record.shadow_root.is_some()
                        || matches!(
                            record.name.local,
                            local_name!("slot") | local_name!("template")
                        )
                });
                let old = previous.and_then(|previous| previous.signatures.get(&node));
                let content = match old {
                    Some(old) if !moved && !flat => old[0],
                    _ => {
                        let mut hasher = DefaultHasher::new();
                        let mut add = |child: NodeId| match self.node_type(child) {
                            NodeType::Text => (child, self.data(child)).hash(&mut hasher),
                            NodeType::Element => child.hash(&mut hasher),
                            _ => {}
                        };
                        if flat {
                            self.layout_children(node).for_each(&mut add);
                        } else {
                            self.children(node).for_each(&mut add);
                        }
                        hasher.finish()
                    }
                };
                let mut hasher = DefaultHasher::new();
                let intrinsic = replaced_size(self, node, style);
                (
                    intrinsic.map(|size| (size.width.to_bits(), size.height.to_bits())),
                    fills_width(self, node),
                    intrinsic.is_some_and(|size| keeps_ratio(self, node, size)),
                    self.is_drawable_canvas(node),
                    record.map(|record| record.state.load(Relaxed) & layer),
                )
                    .hash(&mut hasher);
                (node, [content, hasher.finish()])
            })
            .collect()
    }

    fn changed_elements(
        &self,
        layout: &DocumentLayout,
        sources: &mut Sources<'_>,
    ) -> Option<(Vec<NodeId>, Restyled)> {
        let mut dirty = Vec::new();
        let mut restyled = HashSet::new();
        for (&node, style) in sources.styles.iter_mut() {
            let Some(old) = layout.styles.get(&node) else {
                dirty.push(node);
                continue;
            };
            let mut change = style_change(old, style);
            if let Some(wrapper) = sources.wrappers.get(&node) {
                let wrapped = layout
                    .principal
                    .get(&node)
                    .map_or(Change::Layout, |&index| {
                        style_change(&layout.boxes[index].style, &wrapper.style)
                    });
                if change.max(wrapped) != Change::Same {
                    change = Change::Layout;
                }
            }
            match change {
                Change::Same => *style = old.clone(),
                Change::Paint => {
                    restyled.insert((node, None));
                }
                Change::Layout => dirty.push(node),
            }
            if layout.signatures.get(&node) != sources.signatures.get(&node) {
                dirty.push(node);
            }
        }
        for &node in layout.styles.keys() {
            if !sources.styles.contains_key(&node) && self.in_flat_tree(node) {
                dirty.push(node);
            }
        }
        let nodes: HashSet<NodeId> = sources
            .generated
            .keys()
            .chain(layout.generated_styles.keys())
            .copied()
            .filter(|node| sources.styles.contains_key(node))
            .collect();
        for node in nodes {
            let old = layout.generated_styles.get(&node);
            let mut new = sources.generated.get_mut(&node);
            for which in 0..3 {
                let before = old.and_then(|old| old[which].as_ref());
                let after = new.as_mut().and_then(|new| new[which].as_mut());
                let change = match (before, after) {
                    (None, None) => Change::Same,
                    (Some((old_style, old_text)), Some((style, text))) if old_text == text => {
                        let change = style_change(old_style, style);
                        if change == Change::Same {
                            *style = old_style.clone();
                        }
                        change
                    }
                    _ => Change::Layout,
                };
                match change {
                    Change::Same => {}
                    Change::Paint => {
                        restyled.insert((node, Some(which)));
                    }
                    Change::Layout if which < 2 => dirty.push(node),
                    Change::Layout => dirty.push(self.layout_parent(node)?),
                }
            }
        }
        Some((dirty, restyled))
    }

    fn self_contained(
        &self,
        layout: &DocumentLayout,
        element: NodeId,
        sources: &Sources<'_>,
    ) -> Option<usize> {
        let &index = layout.principal.get(&element)?;
        let old = layout.styles.get(&element)?;
        let new = sources.styles.get(&element)?;
        let item = &layout.boxes[index];
        (item.parent.is_some()
            && Arc::ptr_eq(&item.style, old)
            && !sources.wrappers.contains_key(&element)
            && new.get_box().display.outside() != DisplayOutside::TableCaption
            && outer_equal(old, new)
            && (item.kind == Kind::Replaced) == replaced_size(self, element, new).is_some())
        .then_some(index)
    }

    fn rebuild_root(
        &self,
        layout: &DocumentLayout,
        mut element: NodeId,
        sources: &Sources<'_>,
    ) -> Option<(NodeId, usize)> {
        loop {
            if let Some(index) = self.self_contained(layout, element, sources) {
                return Some((element, index));
            }
            element = self.layout_parent(element)?;
            if self.node_type(element) != NodeType::Element {
                return None;
            }
        }
    }

    fn plan(
        &self,
        layout: &DocumentLayout,
        dirty: Vec<NodeId>,
        sources: &Sources<'_>,
    ) -> Option<Plan> {
        let mut roots = Vec::new();
        for element in dirty {
            roots.push(self.rebuild_root(layout, element, sources)?);
        }
        roots.sort_unstable_by_key(|&(_, index)| index);
        roots.dedup();
        let marked: HashSet<NodeId> = roots.iter().map(|&(element, _)| element).collect();
        let reusable = |element: NodeId| {
            !marked.contains(&element) && self.self_contained(layout, element, sources).is_some()
        };
        let principal_of = |index: usize| {
            let element = layout.boxes[index].element;
            (layout.principal.get(&element) == Some(&index)).then_some(element)
        };
        roots.retain(|&(_, index)| {
            let mut current = layout.boxes[index].parent;
            while let Some(ancestor) = current {
                if let Some(element) = principal_of(ancestor) {
                    if marked.contains(&element) {
                        return false;
                    }
                    if reusable(element) {
                        return true;
                    }
                }
                current = layout.boxes[ancestor].parent;
            }
            true
        });
        let mut dead = vec![false; layout.boxes.len()];
        let mut detached = HashMap::new();
        for &(_, index) in &roots {
            let mut stack = vec![index];
            while let Some(current) = stack.pop() {
                dead[current] = true;
                for &child in &layout.boxes[current].children {
                    match principal_of(child) {
                        Some(element) if reusable(element) => {
                            detached.insert(element, child);
                        }
                        _ => stack.push(child),
                    }
                }
            }
        }
        Some(Plan {
            roots,
            detached,
            dead,
        })
    }

    fn rebuild_changed(
        &self,
        mut layout: DocumentLayout,
        document: NodeId,
        root: NodeId,
        key: LayoutKey,
        sources: &mut Sources<'_>,
    ) -> Option<DocumentLayout> {
        let old = layout.key;
        if (old.fonts, old.font_set, old.viewport) != (key.fonts, key.font_set, key.viewport)
            || !layout.anchored.is_empty()
            || layout.boxes.iter().any(|item| {
                item.drawable.is_canvas()
                    || item.drawable.is_root()
                    || (item.out_of_flow && uses_anchors(&item.style))
            })
        {
            return None;
        }
        let root_box = *layout.principal.get(&root)?;
        let (dirty, restyled) = self.changed_elements(&layout, sources)?;
        let Plan {
            roots,
            detached,
            dead,
        } = self.plan(&layout, dirty, sources)?;
        let parents: Vec<Option<usize>> = roots
            .iter()
            .map(|&(_, index)| layout.boxes[index].parent)
            .collect();
        let slots: HashSet<usize> = roots.iter().map(|&(_, index)| index).collect();
        let inert = self.anonymous_style(document, &layout.boxes[root_box].style);
        release(&mut layout, &dead, &slots, &inert);
        let (fresh, unused) = {
            let mut builder = Builder::new(
                self,
                document,
                sources.styles,
                sources.wrappers,
                sources.generated,
                &mut layout,
            );
            builder.reusable = detached;
            for &(element, index) in &roots {
                builder.slot = Some(index);
                builder.element_box(element);
                builder.drain();
                if builder.slot.is_some() {
                    return None;
                }
            }
            let unused = std::mem::take(&mut builder.reusable);
            (builder.finish(&mut layout), unused)
        };
        for (&(_, index), &parent) in roots.iter().zip(&parents) {
            layout.boxes[index].parent = parent;
            if let Some(parent) = parent {
                layout.boxes[index].context = layout.boxes[parent].style.writing_mode;
            }
            let mut current = parent;
            while let Some(ancestor) = current {
                layout.boxes[ancestor].cache.clear();
                current = layout.boxes[ancestor].parent;
            }
        }
        if !unused.is_empty() {
            let mut dead = vec![false; layout.boxes.len()];
            let mut stack: Vec<usize> = unused.into_values().collect();
            while let Some(current) = stack.pop() {
                dead[current] = true;
                stack.extend(layout.boxes[current].children.iter().copied());
            }
            release(&mut layout, &dead, &HashSet::new(), &inert);
        }
        if fresh.iter().any(|&index| {
            let item = &layout.boxes[index];
            item.out_of_flow && uses_anchors(&item.style)
        }) {
            return None;
        }
        self.restyle_boxes(&mut layout, document, &fresh, &restyled, sources);
        if !roots.is_empty() && layout.boxes.iter().any(|item| is_floating(&item.style)) {
            for item in &mut layout.boxes {
                item.cache.clear();
            }
        }
        Some(layout)
    }

    fn restyle_boxes(
        &self,
        layout: &mut DocumentLayout,
        document: NodeId,
        fresh: &[usize],
        restyled: &Restyled,
        sources: &Sources<'_>,
    ) {
        if restyled.is_empty() {
            return;
        }
        let mut built = vec![false; layout.boxes.len()];
        for &index in fresh {
            built[index] = true;
        }
        let mut swapped = vec![false; layout.boxes.len()];
        for &(element, which) in restyled {
            let index = match which {
                None => layout.principal.get(&element),
                Some(which) => layout.generated.get(&(element, which)),
            };
            let Some(&index) = index.filter(|&&index| !built[index]) else {
                continue;
            };
            let style = match which {
                None => self.principal_style(
                    document,
                    sources.styles[&element].clone(),
                    layout.boxes[index].kind == Kind::Replaced,
                ),
                Some(which) => match &sources.generated[&element][which] {
                    Some((style, _)) => style.clone(),
                    None => continue,
                },
            };
            layout.boxes[index].style = style;
            swapped[index] = true;
        }
        for index in 0..layout.boxes.len() {
            let item = &layout.boxes[index];
            let element = item.element;
            let Some(parent) = item.parent.filter(|&parent| swapped[parent]) else {
                continue;
            };
            if built[index]
                || swapped[index]
                || layout.boxes[parent].element != element
                || layout.principal.get(&element) == Some(&index)
                || (0..3).any(|which| layout.generated.get(&(element, which)) == Some(&index))
            {
                continue;
            }
            layout.boxes[index].style = self.anonymous_style(document, &layout.boxes[parent].style);
        }
    }
}

type Restyled = HashSet<(NodeId, Option<usize>)>;

struct Plan {
    roots: Vec<(NodeId, usize)>,
    detached: HashMap<NodeId, usize>,
    dead: Vec<bool>,
}

struct Sources<'a> {
    styles: &'a mut Styles,
    generated: &'a mut Generated,
    wrappers: &'a HashMap<NodeId, TableWrapper>,
    signatures: &'a HashMap<NodeId, [u64; 2]>,
}

#[derive(Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
enum Change {
    Same,
    Paint,
    Layout,
}

fn style_change(old: &Arc<ComputedValues>, new: &Arc<ComputedValues>) -> Change {
    if Arc::ptr_eq(old, new) {
        return Change::Same;
    }
    let damage = ServoRestyleDamage::compute_style_difference::<ElementRef<'_>>(old, new).damage;
    if damage.contains(ServoRestyleDamage::RELAYOUT)
        || old.writing_mode != new.writing_mode
        || old.effective_zoom != new.effective_zoom
    {
        Change::Layout
    } else if damage.is_empty() {
        Change::Same
    } else {
        Change::Paint
    }
}

fn outer_equal(old: &ComputedValues, new: &ComputedValues) -> bool {
    let (before, after) = (old.get_box(), new.get_box());
    before.display == after.display
        && before.position == after.position
        && before.float == after.float
        && vertical_align(old) == vertical_align(new)
}

fn release(
    layout: &mut DocumentLayout,
    dead: &[bool],
    slots: &HashSet<usize>,
    inert: &Arc<ComputedValues>,
) {
    let gone = |index: usize| dead.get(index).copied().unwrap_or(false);
    let dead_count = dead.iter().fold(0_usize, |acc, &d| acc + usize::from(d));
    if dead_count * 4 < layout.principal.len() {
        for (index, &is_dead) in dead.iter().enumerate() {
            if !is_dead {
                continue;
            }
            let element = layout.boxes[index].element;
            if layout.principal.get(&element) == Some(&index) {
                layout.principal.remove(&element);
            }
            for which in 0..3 {
                if layout.generated.get(&(element, which)) == Some(&index) {
                    layout.generated.remove(&(element, which));
                }
            }
            layout.generated_text.remove(&index);
            if layout.inline_roots.get(&element) == Some(&index) {
                layout.inline_roots.remove(&element);
                layout.text_offsets.remove(&element);
            }
        }
    } else {
        layout.principal.retain(|_, index| !gone(*index));
        layout.generated.retain(|_, index| !gone(*index));
        layout.generated_text.retain(|index, _| !gone(*index));
        let DocumentLayout {
            inline_roots,
            text_offsets,
            ..
        } = layout;
        inline_roots.retain(|node, index| {
            if gone(*index) {
                text_offsets.remove(node);
            }
            !gone(*index)
        });
    }
    for (index, _) in dead.iter().enumerate().filter(|&(_, &gone)| gone) {
        if !slots.contains(&index) {
            layout.boxes[index] = blank(layout.boxes[index].element, inert.clone());
            layout.free.push(index);
        }
    }
}
