use rustc_hash::{FxHashMap, FxHashSet};
use std::borrow::Cow;
use std::cell::{Cell, RefCell, RefMut};
use std::ptr::NonNull;
use std::rc::Rc;

use html5ever::TokenizerResult;
use html5ever::interface::Tracer;
use html5ever::tendril::StrTendril;
use html5ever::tokenizer::{
    BufferQueue, TagKind, Token, TokenSink, TokenSinkResult, Tokenizer, TokenizerOpts,
};
use html5ever::tree_builder::{
    ElemName, ElementFlags, NodeOrText, QuirksMode as ParserQuirksMode, TreeBuilder, TreeSink,
};
use html5ever::{
    Attribute as ParserAttribute, LocalName, Namespace, ParseOpts, QualName, local_name, ns,
};

use crate::element::{Attribute, has_registry_attribute};
use crate::patch::Patch;
use crate::sanitize::{Sanitizer, SanitizerAction};
use crate::shadow::{ShadowRootInit, ShadowRootMode, SlotAssignment};
use crate::tree::{Flags, NodeId, NodeType, QuirksMode, Tree};

struct Sink {
    tree: RefCell<Option<NonNull<Tree>>>,
    document: NodeId,
    annotation_xml_integration_points: RefCell<FxHashSet<NodeId>>,
    allow_shadow_roots: bool,
    line: Cell<u64>,
    locator: Option<Locator>,
    run_scripts: bool,
    sanitizer: Option<Sanitizer>,
    actions: RefCell<FxHashMap<NodeId, SanitizerAction>>,
    redirects: RefCell<FxHashMap<NodeId, (NodeId, Option<NodeId>)>>,
    patches: RefCell<FxHashMap<NodeId, (NodeId, Patch, bool)>>,
    question: Cell<bool>,
    ending: Cell<bool>,
    bulk: bool,
    instruction: RefCell<Option<(String, String)>>,
    created: Cell<Option<NodeId>>,
}

#[derive(Default)]
pub struct FragmentOptions {
    pub allow_shadow_roots: bool,
    pub run_scripts: bool,
    pub sanitizer: Option<Sanitizer>,
}

#[derive(Clone, Copy)]
pub struct Position {
    pub offset: u32,
    pub line: u32,
    pub column: u32,
    byte: usize,
}

impl Position {
    const START: Self = Self {
        offset: 0,
        line: 1,
        column: 1,
        byte: 0,
    };

    fn advance(mut self, character: char) -> Self {
        let units = u32::try_from(character.len_utf16()).unwrap_or(1);
        self.offset += units;
        self.byte += character.len_utf8();
        if character == '\n' {
            self.line += 1;
            self.column = 1;
        } else {
            self.column += units;
        }
        self
    }
}

#[derive(Clone, Copy)]
pub struct Span {
    pub start: Position,
    pub end: Position,
}

pub struct NodeLocation {
    pub span: Span,
    pub start_tag: Option<Span>,
    pub end_tag: Option<Span>,
    pub attributes: Vec<(String, Span)>,
}

#[derive(Clone, PartialEq)]
enum TokenKind {
    StartTag(LocalName),
    EndTag(LocalName),
    Characters,
    Comment,
    EndOfFile,
    Other,
}

struct Locator {
    source: RefCell<String>,
    queue: BufferQueue,
    before: Cell<Position>,
    position: Cell<Position>,
    previous: Cell<Position>,
    token: RefCell<(TokenKind, Span)>,
    created: Cell<Option<NodeId>>,
    text: Cell<Option<NodeId>>,
    run: Cell<Option<Span>>,
    tracking: Cell<bool>,
}

impl Locator {
    fn new() -> Self {
        let empty = Span {
            start: Position::START,
            end: Position::START,
        };
        Self {
            source: RefCell::default(),
            queue: BufferQueue::default(),
            before: Cell::new(Position::START),
            position: Cell::new(Position::START),
            previous: Cell::new(Position::START),
            token: RefCell::new((TokenKind::Other, empty)),
            created: Cell::new(None),
            text: Cell::new(None),
            run: Cell::new(None),
            tracking: Cell::new(false),
        }
    }

    fn advance(&self, character: char) {
        self.source.borrow_mut().push(character);
        self.before.set(self.position.get());
        self.position.set(self.position.get().advance(character));
        self.queue.push_back(StrTendril::from_char(character));
    }

    fn consumed(&self) -> Position {
        if self.queue.is_empty() {
            self.position.get()
        } else {
            self.before.get()
        }
    }

    fn retreat(&self, unread: &str) {
        let mut source = self.source.borrow_mut();
        let kept = source.len() - unread.len();
        source.truncate(kept);
        let mut position = self.position.get();
        let units = u32::try_from(unread.encode_utf16().count()).unwrap_or(0);
        position.offset -= units;
        position.byte -= unread.len();
        let lines = u32::try_from(unread.matches('\n').count()).unwrap_or(0);
        if lines == 0 {
            position.column -= units;
        } else {
            position.line -= lines;
            let line = source.rsplit('\n').next().unwrap_or_default();
            position.column = 1 + u32::try_from(line.encode_utf16().count()).unwrap_or(0);
        }
        self.position.set(position);
        if self.previous.get().offset > position.offset {
            self.previous.set(position);
        }
    }

    fn begin(&self, kind: TokenKind) {
        let span = Span {
            start: self.previous.get(),
            end: self.consumed(),
        };
        if kind == TokenKind::Characters {
            let run = self
                .run
                .get()
                .filter(|run| run.end.offset == span.start.offset)
                .map_or(span, |run| Span {
                    start: run.start,
                    end: span.end,
                });
            self.run.set(Some(run));
        }
        *self.token.borrow_mut() = (kind, span);
        self.created.set(None);
    }

    fn current(&self, kind: &TokenKind) -> Option<Span> {
        let token = self.token.borrow();
        (token.0 == *kind).then_some(token.1)
    }

    fn start_tag(&self, local: &LocalName) -> Option<Span> {
        let token = self.token.borrow();
        match &token.0 {
            TokenKind::StartTag(name)
                if self.created.get().is_none() && name.eq_ignore_ascii_case(local) =>
            {
                Some(token.1)
            }
            _ => None,
        }
    }

    fn attributes(&self, tag: Span) -> Vec<(String, Span)> {
        let source = self.source.borrow();
        let text = &source[tag.start.byte..tag.end.byte];
        let bytes = text.as_bytes();
        let mut cursor_byte = 0_usize;
        let mut cursor_pos = tag.start;
        let mut at = |index: usize| {
            cursor_pos = text[cursor_byte..index]
                .chars()
                .fold(cursor_pos, Position::advance);
            cursor_byte = index;
            cursor_pos
        };
        let byte = |index: usize| bytes.get(index).copied().unwrap_or(b'>');
        let mut index = 1;
        while !matches!(
            byte(index),
            b'\t' | b'\n' | b'\x0c' | b'\r' | b' ' | b'/' | b'>'
        ) {
            index += 1;
        }
        let mut attributes: Vec<(String, Span)> = Vec::new();
        loop {
            while matches!(byte(index), b'\t' | b'\n' | b'\x0c' | b'\r' | b' ' | b'/') {
                index += 1;
            }
            if index >= bytes.len() || byte(index) == b'>' {
                break;
            }
            let start = index;
            index += 1;
            while !matches!(
                byte(index),
                b'\t' | b'\n' | b'\x0c' | b'\r' | b' ' | b'/' | b'>' | b'='
            ) {
                index += 1;
            }
            let name = text[start..index].to_ascii_lowercase();
            let mut next = index;
            while byte(next).is_ascii_whitespace() && next < bytes.len() {
                next += 1;
            }
            if byte(next) == b'=' {
                next += 1;
                while byte(next).is_ascii_whitespace() && next < bytes.len() {
                    next += 1;
                }
                let quote = byte(next);
                if quote == b'"' || quote == b'\'' {
                    next += 1;
                    while next < bytes.len() && byte(next) != quote {
                        next += 1;
                    }
                    next = (next + 1).min(bytes.len());
                } else {
                    while !byte(next).is_ascii_whitespace() && byte(next) != b'>' {
                        next += 1;
                    }
                }
                index = next;
            }
            if !attributes.iter().any(|(existing, _)| *existing == name) {
                let start_pos = at(start);
                let end_pos = at(index);
                attributes.push((
                    name,
                    Span {
                        start: start_pos,
                        end: end_pos,
                    },
                ));
            }
        }
        attributes
    }
}

struct HandleList(RefCell<Vec<NodeId>>);

impl Tracer for HandleList {
    type Handle = NodeId;

    fn trace_handle(&self, node: &NodeId) {
        self.0.borrow_mut().push(*node);
    }
}

struct Recorder {
    builder: TreeBuilder<NodeId, Sink>,
}

impl Recorder {
    fn tracking(&self) -> Option<&Locator> {
        self.builder
            .sink
            .locator
            .as_ref()
            .filter(|locator| locator.tracking.get())
    }

    fn held(&self) -> Vec<NodeId> {
        let list = HandleList(RefCell::default());
        self.builder.trace_handles(&list);
        list.0.into_inner()
    }

    fn close_released(&self, before: &[NodeId]) {
        let after = self.held();
        if before == after.as_slice() {
            return;
        }
        let mut delta = FxHashMap::<NodeId, isize>::with_capacity_and_hasher(
            before.len(),
            rustc_hash::FxBuildHasher,
        );
        for &node in before {
            *delta.entry(node).or_insert(0) += 1;
        }
        for node in after {
            *delta.entry(node).or_insert(0) -= 1;
        }
        for &node in before {
            let Some(remaining) = delta.get_mut(&node) else {
                continue;
            };
            if *remaining > 0 {
                *remaining = 0;
                self.builder.sink.close_located(node);
            }
        }
    }
}

impl TokenSink for Recorder {
    type Handle = NodeId;

    fn process_token(&self, token: Token, line_number: u64) -> TokenSinkResult<NodeId> {
        let closes_script = matches!(&token, Token::TagToken(tag)
            if tag.name == local_name!("script") && (tag.kind == TagKind::EndTag || tag.self_closing))
            && self
                .builder
                .adjusted_current_node_present_but_not_in_html_namespace();
        if closes_script {
            let mut before = self.held();
            self.builder.sink.created.set(None);
            let result = self.process(token, line_number);
            before.extend(self.builder.sink.created.get());
            return match self.closed_svg_script(&before) {
                Some(script) if matches!(result, TokenSinkResult::Continue) => {
                    TokenSinkResult::Script(script)
                }
                _ => result,
            };
        }
        self.process(token, line_number)
    }

    fn end(&self) {
        self.builder.end();
        self.builder.sink.close_patches(&[]);
    }

    fn adjusted_current_node_present_but_not_in_html_namespace(&self) -> bool {
        self.builder
            .adjusted_current_node_present_but_not_in_html_namespace()
    }
}

impl Recorder {
    fn closed_svg_script(&self, before: &[NodeId]) -> Option<NodeId> {
        let after = self.held();
        let mut closed = before.iter().filter(|node| !after.contains(node));
        let script = *closed.next()?;
        let tree = self.builder.sink.tree();
        let name = tree.qualified_name(script);
        (closed.next().is_none() && name.ns == ns!(svg) && name.local == local_name!("script"))
            .then_some(script)
    }

    fn process(&self, token: Token, line_number: u64) -> TokenSinkResult<NodeId> {
        let sink = &self.builder.sink;
        match &token {
            // HACK: html5ever has no processing instruction tokens and turns `<?` into a bogus
            // comment; only its parse error message tells that comment apart from `<!?` or `</?`.
            Token::ParseError(message) => {
                if message == "Saw ? in state TagOpen" {
                    sink.question.set(true);
                }
            }
            Token::CommentToken(text) if sink.question.replace(false) => {
                let instruction = processing_instruction(text);
                if sink.ending.get() && (instruction.is_some() || &**text == "?") {
                    return TokenSinkResult::Continue;
                }
                *sink.instruction.borrow_mut() = instruction;
                let result = self.record(token, line_number);
                sink.instruction.borrow_mut().take();
                return result;
            }
            _ => sink.question.set(false),
        }
        let result = self.record(token, line_number);
        if !sink.patches.borrow().is_empty() {
            sink.close_patches(&self.held());
        }
        result
    }

    fn record(&self, token: Token, line_number: u64) -> TokenSinkResult<NodeId> {
        let Some(locator) = self.tracking() else {
            return self.builder.process_token(token, line_number);
        };
        let kind = match &token {
            Token::ParseError(_) => return self.builder.process_token(token, line_number),
            Token::TagToken(tag) if tag.kind == TagKind::StartTag => {
                TokenKind::StartTag(tag.name.clone())
            }
            Token::TagToken(tag) => TokenKind::EndTag(tag.name.clone()),
            Token::CharacterTokens(_) => TokenKind::Characters,
            Token::CommentToken(_) => TokenKind::Comment,
            Token::EOFToken => TokenKind::EndOfFile,
            _ => TokenKind::Other,
        };
        let closes_root = matches!(&kind, TokenKind::EndTag(name)
            if *name == local_name!("body") || *name == local_name!("html"));
        locator.begin(kind);
        let before = self.held();
        let result = self.builder.process_token(token, line_number);
        self.close_released(&before);
        if closes_root {
            self.builder.sink.close_root(&before);
        }
        locator.previous.set(locator.consumed());
        result
    }
}

#[derive(Debug)]
pub struct ElementName {
    namespace: Namespace,
    local: LocalName,
}

impl ElemName for ElementName {
    fn ns(&self) -> &Namespace {
        &self.namespace
    }

    fn local_name(&self) -> &LocalName {
        &self.local
    }
}

impl Sink {
    fn new(tree: &mut Tree, document: NodeId, allow_shadow_roots: bool) -> Self {
        Self {
            tree: RefCell::new(Some(NonNull::from(tree))),
            document,
            annotation_xml_integration_points: RefCell::default(),
            allow_shadow_roots,
            line: Cell::new(1),
            locator: None,
            run_scripts: false,
            sanitizer: None,
            actions: RefCell::default(),
            redirects: RefCell::default(),
            patches: RefCell::default(),
            question: Cell::new(false),
            ending: Cell::new(false),
            bulk: false,
            instruction: RefCell::default(),
            created: Cell::new(None),
        }
    }

    fn adjusted(&self, parent: NodeId, before: Option<NodeId>) -> (NodeId, Option<NodeId>) {
        if let Some((_, patch, _)) = self.patches.borrow().get(&parent) {
            let end = patch
                .end
                .filter(|&end| self.tree().parent(end) == Some(patch.target));
            return (patch.target, end);
        }
        self.redirects
            .borrow()
            .get(&parent)
            .copied()
            .unwrap_or((parent, before))
    }

    fn insertable(
        &self,
        child: &NodeOrText<NodeId>,
        parent: NodeId,
        before: Option<NodeId>,
    ) -> bool {
        let tree = self.tree();
        match child {
            NodeOrText::AppendNode(node) => tree
                .ensure_pre_insert_validity(*node, parent, before)
                .is_ok(),
            NodeOrText::AppendText(_) => tree.node_type(parent) != NodeType::Document,
        }
    }

    fn admit(&self, node: NodeId, parent: NodeId, before: Option<NodeId>) -> bool {
        match self.actions.borrow().get(&node) {
            Some(SanitizerAction::Remove) => false,
            Some(SanitizerAction::ReplaceWithChildren) => {
                self.redirects.borrow_mut().insert(node, (parent, before));
                false
            }
            _ => !self.patch(node, parent),
        }
    }

    fn patch(&self, template: NodeId, scope: NodeId) -> bool {
        let mut tree = self.tree();
        let Some((name, contents, sanitize)) = tree.element(template).and_then(|element| {
            let sanitize = element
                .attribute(&ns!(), &LocalName::from("sanitize"))
                .is_some_and(|value| value.is_empty() || value.eq_ignore_ascii_case("sanitize"));
            (element.name.ns == ns!(html) && element.name.local == local_name!("template"))
                .then(|| element.attribute(&ns!(), &local_name!("for")))
                .flatten()
                .map(|name| (name.to_owned(), element.template_contents, sanitize))
        }) else {
            return false;
        };
        let document = tree.owner_document(scope);
        let scope = if tree.body(document) == Some(scope) {
            tree.parent(scope).unwrap_or(scope)
        } else {
            scope
        };
        let Some(patch) = tree.prepare_patch(scope, &name) else {
            return false;
        };
        if let Some(contents) = contents {
            self.patches
                .borrow_mut()
                .insert(contents, (template, patch, sanitize));
        }
        true
    }

    fn template_sanitizer(&self) -> Option<Rc<Sanitizer>> {
        if self
            .patches
            .borrow()
            .values()
            .any(|&(_, _, sanitize)| sanitize)
        {
            self.tree().safe_sanitizer.clone()
        } else {
            None
        }
    }

    fn close_patches(&self, held: &[NodeId]) {
        let closed: Vec<NodeId> = self
            .patches
            .borrow()
            .iter()
            .filter(|(_, (template, _, _))| !held.contains(template))
            .map(|(&contents, _)| contents)
            .collect();
        for contents in closed {
            let Some((_, patch, _)) = self.patches.borrow_mut().remove(&contents) else {
                continue;
            };
            let mut tree = self.tree();
            for marker in [Some(patch.start), patch.end].into_iter().flatten() {
                if tree.parent(marker).is_some() {
                    tree.remove(marker);
                }
            }
        }
    }

    fn tracking(&self) -> Option<&Locator> {
        self.locator
            .as_ref()
            .filter(|locator| locator.tracking.get())
    }

    fn close_located(&self, node: NodeId) {
        let Some(locator) = self.tracking() else {
            return;
        };
        let mut tree = self.tree();
        let local = tree.element(node).map(|element| element.name.local.clone());
        let Some(location) = tree.locations.get_mut(&node) else {
            return;
        };
        let (kind, span) = locator.token.borrow().clone();
        match kind {
            TokenKind::EndTag(name)
                if local.is_some_and(|local| name.eq_ignore_ascii_case(&local)) =>
            {
                location.end_tag = Some(span);
                location.span.end = span.end;
            }
            TokenKind::EndOfFile => {}
            _ if locator.created.get() == Some(node) => {}
            _ => location.span.end = span.start,
        }
    }

    fn close_root(&self, held: &[NodeId]) {
        let Some(locator) = self.tracking() else {
            return;
        };
        let (kind, span) = locator.token.borrow().clone();
        let mut tree = self.tree();
        let named = |tree: &Tree, local: LocalName| {
            held.iter().copied().find(|&node| {
                tree.element(node).is_some_and(|element| {
                    element.name.local == local && element.name.ns == ns!(html)
                })
            })
        };
        let html = named(&tree, local_name!("html"));
        let body = named(&tree, local_name!("body"));
        let (closing, other) = if kind == TokenKind::EndTag(local_name!("html")) {
            (html, body)
        } else {
            (body, None)
        };
        if let Some(location) = closing.and_then(|node| tree.locations.get_mut(&node))
            && location.end_tag.is_none()
        {
            location.end_tag = Some(span);
            location.span.end = span.end;
        }
        if let Some(location) = other.and_then(|node| tree.locations.get_mut(&node))
            && location.end_tag.is_none()
        {
            location.span.end = span.start;
        }
    }

    fn text_span(&self) -> Option<Span> {
        let locator = self.tracking()?;
        locator.current(&TokenKind::Characters).or_else(|| {
            let start = locator.token.borrow().1.start;
            locator
                .run
                .get()
                .filter(|run| run.end.offset == start.offset)
        })
    }

    fn tree(&self) -> RefMut<'_, Tree> {
        RefMut::map(self.tree.borrow_mut(), |slot| {
            let mut tree = slot.expect("the parser is attached to a tree while it runs");
            // SAFETY: the pointer comes from a `&mut Tree` whose owner does not touch the tree
            // until the parse step that uses this sink returns and detaches it, and the
            // `RefCell` guard keeps at most one reference alive at a time.
            unsafe { tree.as_mut() }
        })
    }

    fn append_text_after(
        tree: &mut Tree,
        parent: NodeId,
        previous: Option<NodeId>,
        text: &str,
        before: Option<NodeId>,
        span: Option<Span>,
    ) -> NodeId {
        if let Some(previous) =
            previous.filter(|&previous| tree.node_type(previous) == NodeType::Text)
        {
            tree.store
                .with_data_mut(previous, |data| data.push_str(text));
            if let Some(span) = span
                && let Some(location) = tree.locations.get_mut(&previous)
            {
                location.span.end = span.end;
            }
            previous
        } else {
            let document = tree.owner_document(parent);
            let node = tree.create_text(document, text);
            tree.insert(node, parent, before);
            if let Some(span) = span {
                tree.locations.insert(node, NodeLocation::new(span));
            }
            node
        }
    }

    fn note_text(&self, node: NodeId) {
        if let Some(locator) = self.tracking() {
            locator.text.set(Some(node));
        }
    }

    fn unread(&self, unread: &str) {
        let Some(locator) = self.locator.as_ref() else {
            return;
        };
        locator.retreat(unread);
        let end = locator.position.get();
        if let Some(node) = locator.text.get()
            && let Some(location) = self.tree().locations.get_mut(&node)
            && location.span.end.offset > end.offset
        {
            location.span.end = end;
        }
    }

    fn create_bulk_element(
        &self,
        name: QualName,
        attributes: Vec<ParserAttribute>,
        mathml_integration_point: bool,
    ) -> NodeId {
        let is_html = name.ns == ns!(html);
        let script = name.local == local_name!("script") && (is_html || name.ns == ns!(svg));
        let mut watched_open = is_html
            && (name.local == local_name!("dialog") || name.local == local_name!("details"));
        let mut has_is = false;
        let mut has_dir = false;
        let mut has_heading_offset = false;
        let mut null_registry = false;
        let mut id = None;
        let parsed_attrs: Vec<Attribute> = attributes
            .into_iter()
            .map(|attribute| {
                if attribute.name.ns == ns!() {
                    if attribute.name.local == local_name!("id") {
                        let val = &*attribute.value;
                        if !val.is_empty() {
                            id = Some(style::Atom::from(val));
                        }
                    } else if is_html && attribute.name.local == local_name!("dir") {
                        has_dir = true;
                    } else if is_html && &*attribute.name.local == "headingoffset" {
                        has_heading_offset = true;
                    } else if &*attribute.name.local == "is" {
                        has_is = true;
                    } else if &*attribute.name.local == "customelementregistry" {
                        null_registry = true;
                    } else if &*attribute.name.local == "autofocus" {
                        watched_open = true;
                    }
                }
                Attribute {
                    name: attribute.name,
                    value: attribute.value.into(),
                }
            })
            .collect();
        let mut tree = self.tree();
        let element = tree.create_element_parsed(
            self.document,
            name,
            parsed_attrs,
            has_is,
            has_dir,
            has_heading_offset,
            id,
        );
        self.created.set(Some(element));
        if script && !self.run_scripts {
            tree.store.set_flag(element, Flags::SCRIPT_STARTED, true);
        }
        if null_registry {
            tree.store.set_flag(element, Flags::NULL_REGISTRY, true);
        }
        if watched_open {
            tree.store
                .set_flag(self.document, Flags::WATCHED_OPEN, true);
        }
        if mathml_integration_point {
            self.annotation_xml_integration_points
                .borrow_mut()
                .insert(element);
        }
        element
    }
}

impl TreeSink for Sink {
    type Handle = NodeId;
    type Output = ();
    type ElemName<'b>
        = ElementName
    where
        Self: 'b;

    fn finish(self) {}

    fn parse_error(&self, _: Cow<'static, str>) {}

    fn get_document(&self) -> NodeId {
        self.document
    }

    fn elem_name<'b>(&'b self, target: &'b NodeId) -> ElementName {
        let tree = self.tree();
        let name = tree.qualified_name(*target);
        ElementName {
            namespace: name.ns.clone(),
            local: name.local.clone(),
        }
    }

    fn create_element(
        &self,
        name: QualName,
        attributes: Vec<ParserAttribute>,
        flags: ElementFlags,
    ) -> NodeId {
        if self.bulk && self.patches.borrow().is_empty() {
            return self.create_bulk_element(
                name,
                attributes,
                flags.mathml_annotation_xml_integration_point,
            );
        }
        let template = self.template_sanitizer();
        let sanitizers: Vec<&Sanitizer> =
            self.sanitizer.iter().chain(template.as_deref()).collect();
        let action = match sanitizers
            .iter()
            .map(|sanitizer| sanitizer.action(&name))
            .max()
        {
            Some(SanitizerAction::ReplaceWithChildren)
                if name.local == local_name!("template") && name.ns == ns!(html) =>
            {
                SanitizerAction::Remove
            }
            action => action.unwrap_or(SanitizerAction::Keep),
        };
        let attributes: Vec<Attribute> = attributes
            .into_iter()
            .filter(|attribute| {
                sanitizers.iter().all(|sanitizer| {
                    sanitizer.allows_attribute(&attribute.name, &attribute.value, &name)
                })
            })
            .map(|attribute| Attribute {
                name: attribute.name,
                value: attribute.value.into(),
            })
            .collect();
        let script =
            name.local == local_name!("script") && (name.ns == ns!(html) || name.ns == ns!(svg));
        let local = name.local.clone();
        let null_registry = has_registry_attribute(&attributes);
        let watched_open = (name.ns == ns!(html)
            && (name.local == local_name!("dialog") || name.local == local_name!("details")))
            || attributes.iter().any(|attribute| {
                attribute.name.ns == ns!() && &*attribute.name.local == "autofocus"
            });
        let element = self.tree().create_element(self.document, name, attributes);
        self.created.set(Some(element));
        if script && !self.run_scripts {
            self.tree()
                .store
                .set_flag(element, Flags::SCRIPT_STARTED, true);
        }
        if null_registry {
            self.tree()
                .store
                .set_flag(element, Flags::NULL_REGISTRY, true);
        }
        if watched_open {
            self.tree()
                .store
                .set_flag(self.document, Flags::WATCHED_OPEN, true);
        }
        if action != SanitizerAction::Keep {
            self.actions.borrow_mut().insert(element, action);
        }
        if flags.mathml_annotation_xml_integration_point {
            self.annotation_xml_integration_points
                .borrow_mut()
                .insert(element);
        }
        if let Some(locator) = self.tracking()
            && let Some(span) = locator.start_tag(&local)
        {
            let location = NodeLocation {
                start_tag: Some(span),
                attributes: locator.attributes(span),
                ..NodeLocation::new(span)
            };
            self.tree().locations.insert(element, location);
            locator.created.set(Some(element));
        }
        element
    }

    fn create_comment(&self, text: StrTendril) -> NodeId {
        let template = self.template_sanitizer();
        let mut sanitizers = self.sanitizer.iter().chain(template.as_deref());
        if let Some((target, data)) = self.instruction.borrow_mut().take() {
            let instruction =
                self.tree()
                    .create_processing_instruction(self.document, &target, &data);
            if sanitizers.any(|sanitizer| !sanitizer.allows_processing_instruction(&target)) {
                self.actions
                    .borrow_mut()
                    .insert(instruction, SanitizerAction::Remove);
            }
            return instruction;
        }
        let comment = self.tree().create_comment(self.document, &text);
        if sanitizers.any(|sanitizer| !sanitizer.comments) {
            self.actions
                .borrow_mut()
                .insert(comment, SanitizerAction::Remove);
        }
        if let Some(span) = self
            .tracking()
            .and_then(|locator| locator.current(&TokenKind::Comment))
        {
            self.tree()
                .locations
                .insert(comment, NodeLocation::new(span));
        }
        comment
    }

    fn create_pi(&self, target: StrTendril, data: StrTendril) -> NodeId {
        self.tree()
            .create_processing_instruction(self.document, &target, &data)
    }

    fn append(&self, parent: &NodeId, child: NodeOrText<NodeId>) {
        if self.bulk && self.patches.borrow().is_empty() && self.redirects.borrow().is_empty() {
            let mut tree = self.tree();
            let parent = *parent;
            let parent_type = tree.node_type(parent);
            match child {
                NodeOrText::AppendText(text) => {
                    if parent_type == NodeType::Document {
                        return;
                    }
                    let last = tree.last_child(parent);
                    if last.is_none()
                        && tree
                            .element(parent)
                            .is_some_and(|element| element.name.local == local_name!("script"))
                    {
                        let newlines = crate::simd::count_byte(text.as_bytes(), b'\n') as u64;
                        let line = self.line.get().saturating_sub(newlines).max(1);
                        tree.script_lines
                            .insert(parent, u32::try_from(line).unwrap_or(u32::MAX));
                    }
                    if let Some(previous) =
                        last.filter(|&previous| tree.node_type(previous) == NodeType::Text)
                    {
                        tree.store.append_text_data(previous, &text);
                    } else {
                        let document = tree.owner_document(parent);
                        let node = tree.create_text_in_slab(document, &text);
                        tree.append_parsed_text(node, parent);
                    }
                    return;
                }
                NodeOrText::AppendNode(node) => {
                    let is_patch_template = tree.is_html_element(node, &local_name!("template"))
                        && tree.element(node).is_some_and(|el| {
                            el.attribute(&ns!(), &LocalName::from("for")).is_some()
                        });
                    if !is_patch_template && self.actions.borrow().is_empty() {
                        let node_type = tree.node_type(node);
                        let valid = if parent_type != NodeType::Document
                            && node != parent
                            && !matches!(node_type, NodeType::Document | NodeType::DocumentType)
                            && tree.first_child(node).is_none()
                            && tree.parent(node).is_none()
                            && tree.element(node).is_none_or(|el| {
                                el.shadow_root.is_none() && el.template_contents.is_none()
                            }) {
                            true
                        } else {
                            tree.ensure_pre_insert_validity(node, parent, None).is_ok()
                        };
                        if !valid {
                            return;
                        }
                        tree.inherit_registry(parent, node);
                        tree.append_parsed_node(node, parent, true);
                        return;
                    }
                }
            }
        }
        let (parent, before) = self.adjusted(*parent, None);
        if before.is_some_and(|before| self.tree().parent(before) != Some(parent)) {
            return;
        }
        if let NodeOrText::AppendNode(node) = &child
            && !self.admit(*node, parent, before)
        {
            return;
        }
        if !self.insertable(&child, parent, before) {
            return;
        }
        let mut tree = self.tree();
        match child {
            NodeOrText::AppendNode(node) => {
                tree.inherit_registry(parent, node);
                tree.insert(node, parent, before);
            }
            NodeOrText::AppendText(text) => {
                let last = before.map_or_else(
                    || tree.last_child(parent),
                    |before| tree.previous_sibling(before),
                );
                if last.is_none()
                    && tree
                        .element(parent)
                        .is_some_and(|element| element.name.local == local_name!("script"))
                {
                    let newlines = crate::simd::count_byte(text.as_bytes(), b'\n') as u64;
                    let line = self.line.get().saturating_sub(newlines).max(1);
                    tree.script_lines
                        .insert(parent, u32::try_from(line).unwrap_or(u32::MAX));
                }
                let span = self.text_span();
                let node = Self::append_text_after(&mut tree, parent, last, &text, before, span);
                drop(tree);
                self.note_text(node);
            }
        }
    }

    fn set_current_line(&self, line: u64) {
        self.line.set(line);
    }

    fn append_based_on_parent_node(
        &self,
        element: &NodeId,
        previous: &NodeId,
        child: NodeOrText<NodeId>,
    ) {
        let has_parent = self.tree().parent(*element).is_some();
        if has_parent {
            self.append_before_sibling(element, child);
        } else {
            self.append(previous, child);
        }
    }

    fn append_doctype_to_document(
        &self,
        name: StrTendril,
        public_id: StrTendril,
        system_id: StrTendril,
    ) {
        let mut tree = self.tree();
        if tree.children(self.document).any(|child| {
            matches!(
                tree.node_type(child),
                NodeType::DocumentType | NodeType::Element
            )
        }) {
            return;
        }
        let doctype = tree.create_doctype(self.document, &name, &public_id, &system_id);
        tree.insert(doctype, self.document, None);
    }

    fn get_template_contents(&self, target: &NodeId) -> NodeId {
        self.tree()
            .element(*target)
            .and_then(|element| element.template_contents)
            .expect("template elements have contents")
    }

    fn same_node(&self, x: &NodeId, y: &NodeId) -> bool {
        x == y
    }

    fn set_quirks_mode(&self, mode: ParserQuirksMode) {
        let mut tree = self.tree();
        let empty_system_id = tree
            .children(self.document)
            .find(|&child| tree.node_type(child) == NodeType::DocumentType)
            .is_some_and(|doctype| {
                let doctype = tree.doctype(doctype);
                let public_id = doctype.public_id.to_ascii_lowercase();
                doctype.system_id.is_empty()
                    && (public_id.starts_with("-//w3c//dtd html 4.01 frameset//")
                        || public_id.starts_with("-//w3c//dtd html 4.01 transitional//"))
            });
        tree.store.document_mut(self.document).quirks_mode = match mode {
            ParserQuirksMode::Quirks => QuirksMode::Quirks,
            ParserQuirksMode::LimitedQuirks if empty_system_id => QuirksMode::Quirks,
            ParserQuirksMode::LimitedQuirks => QuirksMode::LimitedQuirks,
            ParserQuirksMode::NoQuirks => QuirksMode::NoQuirks,
        };
    }

    fn append_before_sibling(&self, sibling: &NodeId, child: NodeOrText<NodeId>) {
        let parent = self
            .tree()
            .parent(*sibling)
            .expect("siblings have a parent");
        let contents = self.tree().element(parent).and_then(|element| {
            (element.name.ns == ns!(html) && element.name.local == local_name!("template"))
                .then_some(element.template_contents)
                .flatten()
        });
        if let Some(contents) = contents {
            self.append(&contents, child);
            return;
        }
        if let NodeOrText::AppendNode(node) = &child
            && !self.admit(*node, parent, Some(*sibling))
        {
            return;
        }
        if !self.insertable(&child, parent, Some(*sibling)) {
            return;
        }
        let mut tree = self.tree();
        match child {
            NodeOrText::AppendNode(node) => {
                tree.inherit_registry(parent, node);
                tree.insert(node, parent, Some(*sibling));
            }
            NodeOrText::AppendText(text) => {
                let previous = tree.previous_sibling(*sibling);
                let span = self.text_span();
                let node = Self::append_text_after(
                    &mut tree,
                    parent,
                    previous,
                    &text,
                    Some(*sibling),
                    span,
                );
                drop(tree);
                self.note_text(node);
            }
        }
    }

    fn add_attrs_if_missing(&self, target: &NodeId, attributes: Vec<ParserAttribute>) {
        let template = self.template_sanitizer();
        let sanitizers: Vec<&Sanitizer> =
            self.sanitizer.iter().chain(template.as_deref()).collect();
        let mut tree = self.tree();
        let element = tree.store.element_mut(*target);
        for attribute in attributes {
            if !element
                .attributes
                .iter()
                .any(|existing| existing.name == attribute.name)
                && sanitizers.iter().all(|sanitizer| {
                    sanitizer.allows_attribute(&attribute.name, &attribute.value, &element.name)
                })
            {
                element.attributes.push(Attribute {
                    name: attribute.name,
                    value: attribute.value.into(),
                });
            }
        }
        element.refresh_selectors();
        tree.store.attribute_changed(*target);
    }

    fn remove_from_parent(&self, target: &NodeId) {
        self.tree().remove(*target);
    }

    fn reparent_children(&self, node: &NodeId, new_parent: &NodeId) {
        if self.actions.borrow().get(new_parent) == Some(&SanitizerAction::ReplaceWithChildren) {
            return;
        }
        let mut tree = self.tree();
        if tree.is_host_including_inclusive_ancestor(*node, *new_parent) {
            return;
        }
        while let Some(child) = tree.first_child(*node) {
            tree.insert(child, *new_parent, None);
        }
    }

    fn allow_declarative_shadow_roots(&self, _: &NodeId) -> bool {
        self.allow_shadow_roots
    }

    fn attach_declarative_shadow(
        &self,
        host: &NodeId,
        template: &NodeId,
        attributes: &[ParserAttribute],
    ) -> bool {
        let sanitizing = self.sanitizer.is_some() || self.template_sanitizer().is_some();
        if sanitizing
            && (self.actions.borrow().contains_key(template)
                || self.redirects.borrow().contains_key(host))
        {
            return false;
        }
        let sanitized = sanitizing.then(|| {
            self.tree()
                .element(*template)
                .map(|element| element.attributes.clone())
                .unwrap_or_default()
        });
        let value = |name: &str| match &sanitized {
            Some(sanitized) => sanitized
                .iter()
                .find(|attribute| attribute.name.ns == ns!() && &*attribute.name.local == name)
                .map(|attribute| attribute.value.to_ascii_lowercase()),
            None => attributes
                .iter()
                .find(|attribute| attribute.name.ns == ns!() && &*attribute.name.local == name)
                .map(|attribute| attribute.value.to_ascii_lowercase()),
        };
        let mode = match value("shadowrootmode").as_deref() {
            Some("open") => ShadowRootMode::Open,
            Some("closed") => ShadowRootMode::Closed,
            _ => return false,
        };
        let init = ShadowRootInit {
            mode,
            delegates_focus: value("shadowrootdelegatesfocus").is_some(),
            slot_assignment: if value("shadowrootslotassignment").as_deref() == Some("manual") {
                SlotAssignment::Manual
            } else {
                SlotAssignment::Named
            },
            clonable: value("shadowrootclonable").is_some(),
            serializable: value("shadowrootserializable").is_some(),
        };
        let mut tree = self.tree();
        if tree.shadow_root(*host).is_some() {
            return false;
        }
        let Ok(shadow) = tree.attach_shadow(*host, init, true) else {
            return false;
        };
        let reference_target = attributes.iter().find(|attribute| {
            attribute.name.ns == ns!() && &*attribute.name.local == "shadowrootreferencetarget"
        });
        tree.set_reference_target(
            shadow,
            reference_target.map(|attribute| attribute.value.to_string()),
        );
        if value("shadowrootcustomelementregistry").is_some() {
            tree.store.set_flag(shadow, Flags::NULL_REGISTRY, true);
        }
        let previous = tree
            .store
            .element_mut(*template)
            .template_contents
            .replace(shadow);
        if let Some(previous) = previous {
            tree.release_unreachable(previous);
        }
        true
    }

    fn mark_script_already_started(&self, node: &NodeId) {
        let tree = self.tree();
        if !self.run_scripts || tree.parent(*node).is_some() {
            tree.store.set_flag(*node, Flags::SCRIPT_STARTED, true);
        }
    }

    fn is_mathml_annotation_xml_integration_point(&self, handle: &NodeId) -> bool {
        self.annotation_xml_integration_points
            .borrow()
            .contains(handle)
    }
}

pub enum ParserStep {
    Script(NodeId),
    Waiting,
    Finished,
}

impl NodeLocation {
    const fn new(span: Span) -> Self {
        Self {
            span,
            start_tag: None,
            end_tag: None,
            attributes: Vec::new(),
        }
    }
}

pub struct DocumentParser {
    tokenizer: Tokenizer<Recorder>,
    input: BufferQueue,
    written: BufferQueue,
    closed: bool,
    pub(crate) target: Option<NodeId>,
}

impl DocumentParser {
    fn sink(&self) -> &Sink {
        &self.tokenizer.sink.builder.sink
    }

    fn attach(&self, tree: Option<&mut Tree>) {
        *self.sink().tree.borrow_mut() = tree.map(NonNull::from);
    }

    fn feed(&self, tree: &mut Tree, input: &BufferQueue, located: bool) -> Option<NodeId> {
        self.attach(Some(tree));
        let mut script = None;
        match self.sink().locator.as_ref().filter(|_| located) {
            Some(locator) => {
                locator.tracking.set(true);
                while let Some(character) = input.next() {
                    locator.advance(character);
                    let result = self.tokenizer.feed(&locator.queue);
                    let mut unread = String::new();
                    while let Some(rest) = locator.queue.pop_front() {
                        unread.push_str(&rest);
                    }
                    if !unread.is_empty() {
                        self.sink().unread(&unread);
                        input.push_front(StrTendril::from(unread));
                    }
                    if let TokenizerResult::Script(node) = result {
                        script = Some(node);
                        break;
                    }
                }
                locator.tracking.set(false);
            }
            None => {
                while !input.is_empty() {
                    if let TokenizerResult::Script(node) = self.tokenizer.feed(input) {
                        script = Some(node);
                        break;
                    }
                }
            }
        }
        self.attach(None);
        script
    }

    fn end(&self, tree: &mut Tree) {
        self.attach(Some(tree));
        if let Some(locator) = &self.sink().locator {
            locator.tracking.set(true);
        }
        self.sink().ending.set(true);
        self.tokenizer.end();
        self.attach(None);
    }
}

const fn is_html_space(character: char) -> bool {
    matches!(character, '\t' | '\n' | '\x0C' | ' ')
}

fn processing_instruction(comment: &str) -> Option<(String, String)> {
    let rest = comment.strip_prefix('?')?;
    if !rest.starts_with(|character: char| character.is_ascii_alphabetic() || character == '_') {
        return None;
    }
    let end = rest
        .find(|character: char| {
            !(character.is_ascii_alphanumeric() || matches!(character, '-' | '_'))
        })
        .unwrap_or(rest.len());
    let (target, after) = rest.split_at(end);
    if !(after.is_empty()
        || after.starts_with(|character: char| is_html_space(character) || character == '?'))
        || target.eq_ignore_ascii_case("xml")
        || target.eq_ignore_ascii_case("xml-stylesheet")
    {
        return None;
    }
    let data = after.trim_start_matches(is_html_space);
    Some((
        target.to_owned(),
        data.strip_suffix('?').unwrap_or(data).to_owned(),
    ))
}

fn options(scripting: bool) -> ParseOpts {
    let mut options = ParseOpts::default();
    options.tree_builder.scripting_enabled = scripting;
    options
}

fn run_parser(builder: TreeBuilder<NodeId, Sink>, options: TokenizerOpts, html: &str) {
    let tokenizer = Tokenizer::new(Recorder { builder }, options);
    tokenizer.feed_str_all(html);
    tokenizer.sink.builder.sink.ending.set(true);
    tokenizer.end();
}

impl Tree {
    pub fn set_safe_sanitizer(&mut self, sanitizer: Sanitizer) {
        self.safe_sanitizer = Some(Rc::new(sanitizer));
    }

    pub fn parse_html_document(&mut self, html: &str, scripting: bool) -> NodeId {
        self.parse_html_document_with(html, scripting, None, true)
    }

    pub fn parse_html_document_with(
        &mut self,
        html: &str,
        scripting: bool,
        sanitizer: Option<Sanitizer>,
        allow_shadow_roots: bool,
    ) -> NodeId {
        let log = self.suspend_mutation_log();
        let document = self.create_document(false);
        self.store.document_mut(document).declarative_shadow_roots = allow_shadow_roots;
        let bulk = sanitizer.is_none();
        if bulk && html.len() >= 4096 {
            self.store.reserve_for_parse(document, html.len());
        }
        let mut sink = Sink::new(self, document, allow_shadow_roots);
        sink.bulk = bulk;
        sink.sanitizer = sanitizer;
        let options = options(scripting);
        run_parser(
            TreeBuilder::new(sink, options.tree_builder),
            options.tokenizer,
            html,
        );
        if bulk {
            self.store.bump_tree_version(document);
        }
        self.resume_mutation_log(log);
        document
    }

    pub fn parse_html_fragment(&mut self, context: NodeId, html: &str, scripting: bool) -> NodeId {
        self.parse_fragment(context, html, scripting, FragmentOptions::default())
    }

    pub fn parse_fragment(
        &mut self,
        context: NodeId,
        html: &str,
        scripting: bool,
        fragment: FragmentOptions,
    ) -> NodeId {
        let log = self.suspend_mutation_log();
        let owner = self.owner_document(context);
        let (builder, scratch, options) = self.fragment_builder(context, scripting, fragment, true);
        run_parser(builder, options, html);
        let fragment = self.create_document_fragment(owner);
        if let Some(root) = self.document_element(scratch) {
            while let Some(child) = self.first_child(root) {
                self.insert(child, fragment, None);
            }
        }
        self.release_unreachable(scratch);
        self.resume_mutation_log(log);
        fragment
    }

    pub fn open_parser(&mut self, document: NodeId, scripting: bool, locations: bool) {
        let options = options(scripting && self.document(document).scripting);
        let allow_shadow_roots = self.document(document).declarative_shadow_roots;
        let mut sink = Sink::new(self, document, allow_shadow_roots);
        *sink.tree.borrow_mut() = None;
        sink.locator = locations.then(Locator::new);
        let parser = DocumentParser {
            tokenizer: Tokenizer::new(
                Recorder {
                    builder: TreeBuilder::new(sink, options.tree_builder),
                },
                options.tokenizer,
            ),
            input: BufferQueue::default(),
            written: BufferQueue::default(),
            closed: false,
            target: None,
        };
        self.parsers.insert(document, Box::new(parser));
    }

    fn fragment_builder(
        &mut self,
        context: NodeId,
        scripting: bool,
        fragment: FragmentOptions,
        shared_contents: bool,
    ) -> (TreeBuilder<NodeId, Sink>, NodeId, TokenizerOpts) {
        let owner = self.owner_document(context);
        let scratch = self.create_document(false);
        let quirks_mode = self.document(owner).quirks_mode;
        self.store.document_mut(scratch).quirks_mode = quirks_mode;
        let target = self
            .element(context)
            .and_then(|element| element.template_contents)
            .map_or(owner, |contents| self.owner_document(contents));
        if shared_contents {
            let template_owner = self.template_owner(target);
            self.store.document_mut(scratch).template_owner = Some(template_owner);
        }
        let scripting = scripting || self.document(target).scripting;
        let options = options(scripting);
        let form = self.inclusive_ancestors(context).find(|&node| {
            self.element(node).is_some_and(|element| {
                element.name.ns == ns!(html) && element.name.local == local_name!("form")
            })
        });
        let mut builder = TreeBuilder::new_for_fragment(
            Sink::new(self, scratch, fragment.allow_shadow_roots),
            context,
            form,
            options.tree_builder,
        );
        builder.sink.run_scripts = fragment.run_scripts;
        builder.sink.sanitizer = fragment.sanitizer;
        let state = builder.tokenizer_state_for_context_elem(scripting);
        let options = TokenizerOpts {
            initial_state: Some(state),
            ..options.tokenizer
        };
        (builder, scratch, options)
    }

    pub fn open_fragment_parser(
        &mut self,
        context: NodeId,
        parent: NodeId,
        before: Option<NodeId>,
        scripting: bool,
        fragment: FragmentOptions,
    ) -> NodeId {
        let (builder, scratch, options) = self.fragment_builder(context, scripting, fragment, true);
        if let Some(root) = self.document_element(scratch) {
            builder
                .sink
                .redirects
                .borrow_mut()
                .insert(root, (parent, before));
        }
        *builder.sink.tree.borrow_mut() = None;
        let parser = DocumentParser {
            tokenizer: Tokenizer::new(Recorder { builder }, options),
            input: BufferQueue::default(),
            written: BufferQueue::default(),
            closed: false,
            target: Some(self.owner_document(parent)),
        };
        self.parsers.insert(scratch, Box::new(parser));
        scratch
    }

    pub fn stop_parser(&mut self, document: NodeId) {
        if let Some(parser) = self.parsers.remove(&document) {
            self.finish_parser(document, &parser);
        }
    }

    fn finish_parser(&mut self, document: NodeId, parser: &DocumentParser) {
        parser.end(self);
        if parser.target.is_some() {
            self.release_unreachable(document);
        }
    }

    pub fn speculative_parse(&mut self, document: NodeId, context: NodeId) -> Option<NodeId> {
        let parser = self.parsers.get(&document)?;
        let mut html = String::new();
        for queue in [&parser.written, &parser.input] {
            let mut chunks = Vec::new();
            while let Some(chunk) = queue.pop_front() {
                html.push_str(&chunk);
                chunks.push(chunk);
            }
            for chunk in chunks {
                queue.push_back(chunk);
            }
        }
        let log = self.suspend_mutation_log();
        let fragment = FragmentOptions {
            allow_shadow_roots: true,
            ..FragmentOptions::default()
        };
        let (builder, scratch, options) = self.fragment_builder(context, true, fragment, false);
        run_parser(builder, options, &html);
        self.store.forget_resources_of(scratch);
        self.resume_mutation_log(log);
        Some(scratch)
    }

    pub fn node_location(&self, node: NodeId) -> Option<&NodeLocation> {
        self.locations.get(&node)
    }

    pub fn has_parser(&self, document: NodeId) -> bool {
        self.parsers.contains_key(&document)
    }

    pub fn parser_append(&mut self, document: NodeId, text: &str) {
        if let Some(parser) = self.parsers.get(&document) {
            parser.input.push_back(StrTendril::from(text));
        }
    }

    pub fn parser_write(&mut self, document: NodeId, text: &str) {
        if let Some(parser) = self.parsers.get(&document)
            && !text.is_empty()
        {
            parser.written.push_front(StrTendril::from(text));
        }
    }

    pub fn close_parser(&mut self, document: NodeId) {
        if let Some(parser) = self.parsers.get_mut(&document) {
            parser.closed = true;
        }
    }

    pub fn abort_parser(&mut self, document: NodeId) {
        self.parsers.remove(&document);
    }

    pub fn parser_step(&mut self, document: NodeId, written_only: bool) -> ParserStep {
        let Some(parser) = self.parsers.remove(&document) else {
            return ParserStep::Finished;
        };
        let mut script = parser.feed(self, &parser.written, false);
        if script.is_none() && !written_only {
            script = parser.feed(self, &parser.input, true);
        }
        if let Some(node) = script {
            self.parsers.insert(document, parser);
            return ParserStep::Script(node);
        }
        if written_only || !parser.closed {
            self.parsers.insert(document, parser);
            return ParserStep::Waiting;
        }
        self.finish_parser(document, &parser);
        ParserStep::Finished
    }

    pub fn set_inner_html(&mut self, element: NodeId, html: &str) {
        let context = if self.is_shadow_root(element) {
            self.shadow_host(element).unwrap_or(element)
        } else {
            element
        };
        let fragment = self.parse_fragment(context, html, false, FragmentOptions::default());
        let target = self
            .element(element)
            .and_then(|element| element.template_contents)
            .unwrap_or(element);
        self.replace_all(target, Some(fragment));
        self.release_unreachable(fragment);
    }
}
