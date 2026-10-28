use std::borrow::Cow;
use std::cell::{Cell, RefCell, RefMut};
use std::collections::HashSet;
use std::ptr::NonNull;

use html5ever::TokenizerResult;
use html5ever::tendril::{StrTendril, TendrilSink};
use html5ever::tokenizer::{BufferQueue, Tokenizer};
use html5ever::tree_builder::{
    ElemName, ElementFlags, NodeOrText, QuirksMode as ParserQuirksMode, TreeBuilder, TreeSink,
};
use html5ever::{
    Attribute as ParserAttribute, LocalName, Namespace, ParseOpts, QualName, local_name, ns,
};

use crate::element::Attribute;
use crate::shadow::{ShadowRootInit, ShadowRootMode, SlotAssignment};
use crate::tree::{Flags, NodeId, NodeType, QuirksMode, Tree};

struct Sink {
    tree: RefCell<Option<NonNull<Tree>>>,
    document: NodeId,
    annotation_xml_integration_points: RefCell<HashSet<NodeId>>,
    allow_shadow_roots: bool,
    line: Cell<u64>,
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
        }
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
    ) {
        if let Some(previous) =
            previous.filter(|&previous| tree.node_type(previous) == NodeType::Text)
        {
            tree.store.data_mut(previous).push_str(text);
        } else {
            let document = tree.owner_document(parent);
            let node = tree.create_text(document, text);
            tree.insert(node, parent, before);
        }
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
        let attributes = attributes
            .into_iter()
            .map(|attribute| Attribute {
                name: attribute.name,
                value: attribute.value.into(),
            })
            .collect();
        let script =
            name.local == local_name!("script") && (name.ns == ns!(html) || name.ns == ns!(svg));
        let element = self.tree().create_element(self.document, name, attributes);
        if script {
            self.tree()
                .store
                .set_flag(element, Flags::SCRIPT_STARTED, true);
        }
        if flags.mathml_annotation_xml_integration_point {
            self.annotation_xml_integration_points
                .borrow_mut()
                .insert(element);
        }
        element
    }

    fn create_comment(&self, text: StrTendril) -> NodeId {
        self.tree().create_comment(self.document, &text)
    }

    fn create_pi(&self, target: StrTendril, data: StrTendril) -> NodeId {
        self.tree()
            .create_processing_instruction(self.document, &target, &data)
    }

    fn append(&self, parent: &NodeId, child: NodeOrText<NodeId>) {
        let mut tree = self.tree();
        match child {
            NodeOrText::AppendNode(node) => {
                if !tree.is_inclusive_ancestor(node, *parent) {
                    tree.insert(node, *parent, None);
                }
            }
            NodeOrText::AppendText(text) => {
                let last = tree.last_child(*parent);
                if last.is_none()
                    && tree
                        .element(*parent)
                        .is_some_and(|element| element.name.local == local_name!("script"))
                {
                    let newlines = text.bytes().filter(|&byte| byte == b'\n').count() as u64;
                    let line = self.line.get().saturating_sub(newlines).max(1);
                    tree.script_lines
                        .insert(*parent, u32::try_from(line).unwrap_or(u32::MAX));
                }
                Self::append_text_after(&mut tree, *parent, last, &text, None);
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
        self.tree().store.document_mut(self.document).quirks_mode = match mode {
            ParserQuirksMode::Quirks => QuirksMode::Quirks,
            ParserQuirksMode::LimitedQuirks => QuirksMode::LimitedQuirks,
            ParserQuirksMode::NoQuirks => QuirksMode::NoQuirks,
        };
    }

    fn append_before_sibling(&self, sibling: &NodeId, child: NodeOrText<NodeId>) {
        let mut tree = self.tree();
        let parent = tree.parent(*sibling).expect("siblings have a parent");
        match child {
            NodeOrText::AppendNode(node) => {
                if !tree.is_inclusive_ancestor(node, parent) {
                    tree.insert(node, parent, Some(*sibling));
                }
            }
            NodeOrText::AppendText(text) => {
                let previous = tree.previous_sibling(*sibling);
                Self::append_text_after(&mut tree, parent, previous, &text, Some(*sibling));
            }
        }
    }

    fn add_attrs_if_missing(&self, target: &NodeId, attributes: Vec<ParserAttribute>) {
        let mut tree = self.tree();
        let element = tree.store.element_mut(*target);
        for attribute in attributes {
            if !element
                .attributes
                .iter()
                .any(|existing| existing.name == attribute.name)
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
        let mut tree = self.tree();
        if tree.is_inclusive_ancestor(*node, *new_parent) {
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
        let value = |name: &str| {
            attributes
                .iter()
                .find(|attribute| attribute.name.ns == ns!() && &*attribute.name.local == name)
                .map(|attribute| attribute.value.to_ascii_lowercase())
        };
        let mode = match value("shadowrootmode").as_deref() {
            Some("open") => ShadowRootMode::Open,
            Some("closed") => ShadowRootMode::Closed,
            _ => return false,
        };
        let init = ShadowRootInit {
            mode,
            delegates_focus: value("shadowrootdelegatesfocus").is_some(),
            slot_assignment: SlotAssignment::Named,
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

pub struct DocumentParser {
    tokenizer: Tokenizer<TreeBuilder<NodeId, Sink>>,
    input: BufferQueue,
    written: BufferQueue,
    closed: bool,
}

impl DocumentParser {
    fn feed(&self, tree: &mut Tree, input: &BufferQueue) -> Option<NodeId> {
        *self.tokenizer.sink.sink.tree.borrow_mut() = Some(NonNull::from(tree));
        let mut script = None;
        while !input.is_empty() {
            if let TokenizerResult::Script(node) = self.tokenizer.feed(input) {
                script = Some(node);
                break;
            }
        }
        *self.tokenizer.sink.sink.tree.borrow_mut() = None;
        script
    }
}

fn options(scripting: bool) -> ParseOpts {
    let mut options = ParseOpts::default();
    options.tree_builder.scripting_enabled = scripting;
    options
}

impl Tree {
    pub fn parse_html_document(&mut self, html: &str, scripting: bool) -> NodeId {
        let log = self.suspend_mutation_log();
        let document = self.create_document(false);
        html5ever::parse_document(Sink::new(self, document, true), options(scripting))
            .one(StrTendril::from(html));
        self.resume_mutation_log(log);
        document
    }

    pub fn parse_html_fragment(&mut self, context: NodeId, html: &str, scripting: bool) -> NodeId {
        self.parse_fragment(context, html, scripting, false)
    }

    pub fn parse_fragment(
        &mut self,
        context: NodeId,
        html: &str,
        scripting: bool,
        allow_shadow_roots: bool,
    ) -> NodeId {
        let log = self.suspend_mutation_log();
        let owner = self.owner_document(context);
        let scratch = self.create_document(false);
        let quirks_mode = self.document(owner).quirks_mode;
        self.store.document_mut(scratch).quirks_mode = quirks_mode;
        html5ever::driver::parse_fragment_for_element(
            Sink::new(self, scratch, allow_shadow_roots),
            options(scripting),
            context,
            scripting,
            None,
        )
        .one(StrTendril::from(html));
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

    pub fn open_parser(&mut self, document: NodeId, scripting: bool) {
        let options = options(scripting);
        let sink = Sink::new(self, document, true);
        *sink.tree.borrow_mut() = None;
        let parser = DocumentParser {
            tokenizer: Tokenizer::new(
                TreeBuilder::new(sink, options.tree_builder),
                options.tokenizer,
            ),
            input: BufferQueue::default(),
            written: BufferQueue::default(),
            closed: false,
        };
        self.parsers.insert(document, Box::new(parser));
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
        let mut script = parser.feed(self, &parser.written);
        if script.is_none() && !written_only {
            script = parser.feed(self, &parser.input);
        }
        if let Some(node) = script {
            self.parsers.insert(document, parser);
            return ParserStep::Script(node);
        }
        if written_only || !parser.closed {
            self.parsers.insert(document, parser);
            return ParserStep::Waiting;
        }
        *parser.tokenizer.sink.sink.tree.borrow_mut() = Some(NonNull::from(&mut *self));
        parser.tokenizer.end();
        *parser.tokenizer.sink.sink.tree.borrow_mut() = None;
        ParserStep::Finished
    }

    pub fn set_inner_html(&mut self, element: NodeId, html: &str) {
        self.replace_with_markup(element, html, false);
    }

    pub fn set_html_unsafe(&mut self, element: NodeId, html: &str) {
        self.replace_with_markup(element, html, true);
    }

    fn replace_with_markup(&mut self, element: NodeId, html: &str, allow_shadow_roots: bool) {
        let context = if self.is_shadow_root(element) {
            self.shadow_host(element).unwrap_or(element)
        } else {
            element
        };
        let fragment = self.parse_fragment(context, html, false, allow_shadow_roots);
        let target = self
            .element(element)
            .and_then(|element| element.template_contents)
            .unwrap_or(element);
        self.replace_all(target, Some(fragment));
        self.release_unreachable(fragment);
    }
}
