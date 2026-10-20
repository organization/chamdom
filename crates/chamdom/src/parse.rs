use std::borrow::Cow;
use std::cell::RefCell;
use std::collections::HashSet;

use html5ever::tendril::{StrTendril, TendrilSink};
use html5ever::tree_builder::{
    ElemName, ElementFlags, NodeOrText, QuirksMode as ParserQuirksMode, TreeSink,
};
use html5ever::{Attribute as ParserAttribute, LocalName, Namespace, ParseOpts, QualName, ns};

use crate::element::Attribute;
use crate::shadow::{ShadowRootInit, ShadowRootMode, SlotAssignment};
use crate::tree::{NodeId, NodeType, QuirksMode, Tree};

struct Sink<'a> {
    tree: RefCell<&'a mut Tree>,
    document: NodeId,
    annotation_xml_integration_points: RefCell<HashSet<NodeId>>,
    allow_shadow_roots: bool,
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

impl<'a> Sink<'a> {
    fn new(tree: &'a mut Tree, document: NodeId, allow_shadow_roots: bool) -> Self {
        Self {
            tree: RefCell::new(tree),
            document,
            annotation_xml_integration_points: RefCell::default(),
            allow_shadow_roots,
        }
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

impl TreeSink for Sink<'_> {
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
        let tree = self.tree.borrow();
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
        let element = self
            .tree
            .borrow_mut()
            .create_element(self.document, name, attributes);
        if flags.mathml_annotation_xml_integration_point {
            self.annotation_xml_integration_points
                .borrow_mut()
                .insert(element);
        }
        element
    }

    fn create_comment(&self, text: StrTendril) -> NodeId {
        self.tree.borrow_mut().create_comment(self.document, &text)
    }

    fn create_pi(&self, target: StrTendril, data: StrTendril) -> NodeId {
        self.tree
            .borrow_mut()
            .create_processing_instruction(self.document, &target, &data)
    }

    fn append(&self, parent: &NodeId, child: NodeOrText<NodeId>) {
        let mut tree = self.tree.borrow_mut();
        match child {
            NodeOrText::AppendNode(node) => tree.insert(node, *parent, None),
            NodeOrText::AppendText(text) => {
                let last = tree.last_child(*parent);
                Self::append_text_after(&mut tree, *parent, last, &text, None);
            }
        }
    }

    fn append_based_on_parent_node(
        &self,
        element: &NodeId,
        previous: &NodeId,
        child: NodeOrText<NodeId>,
    ) {
        let has_parent = self.tree.borrow().parent(*element).is_some();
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
        let mut tree = self.tree.borrow_mut();
        let doctype = tree.create_doctype(self.document, &name, &public_id, &system_id);
        tree.insert(doctype, self.document, None);
    }

    fn get_template_contents(&self, target: &NodeId) -> NodeId {
        self.tree
            .borrow()
            .element(*target)
            .and_then(|element| element.template_contents)
            .expect("template elements have contents")
    }

    fn same_node(&self, x: &NodeId, y: &NodeId) -> bool {
        x == y
    }

    fn set_quirks_mode(&self, mode: ParserQuirksMode) {
        self.tree
            .borrow_mut()
            .store
            .document_mut(self.document)
            .quirks_mode = match mode {
            ParserQuirksMode::Quirks => QuirksMode::Quirks,
            ParserQuirksMode::LimitedQuirks => QuirksMode::LimitedQuirks,
            ParserQuirksMode::NoQuirks => QuirksMode::NoQuirks,
        };
    }

    fn append_before_sibling(&self, sibling: &NodeId, child: NodeOrText<NodeId>) {
        let mut tree = self.tree.borrow_mut();
        let parent = tree.parent(*sibling).expect("siblings have a parent");
        match child {
            NodeOrText::AppendNode(node) => tree.insert(node, parent, Some(*sibling)),
            NodeOrText::AppendText(text) => {
                let previous = tree.previous_sibling(*sibling);
                Self::append_text_after(&mut tree, parent, previous, &text, Some(*sibling));
            }
        }
    }

    fn add_attrs_if_missing(&self, target: &NodeId, attributes: Vec<ParserAttribute>) {
        let mut tree = self.tree.borrow_mut();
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
    }

    fn remove_from_parent(&self, target: &NodeId) {
        self.tree.borrow_mut().remove(*target);
    }

    fn reparent_children(&self, node: &NodeId, new_parent: &NodeId) {
        let mut tree = self.tree.borrow_mut();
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
        let mut tree = self.tree.borrow_mut();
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

fn options(scripting: bool) -> ParseOpts {
    let mut options = ParseOpts::default();
    options.tree_builder.scripting_enabled = scripting;
    options
}

impl Tree {
    pub fn parse_html_document(&mut self, html: &str, scripting: bool) -> NodeId {
        let document = self.create_document(false);
        html5ever::parse_document(Sink::new(self, document, true), options(scripting))
            .one(StrTendril::from(html));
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
