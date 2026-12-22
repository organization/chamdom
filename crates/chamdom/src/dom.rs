use html5ever::{LocalName, Namespace, Prefix, QualName, local_name, ns};
use style::Atom;

use crate::element::{AttrValue, Attribute, ElementRecord};
use crate::ensure_sufficient_stack;
use crate::names::{
    NameContext, NamespaceKind, is_valid_attribute_local_name, is_valid_custom_element_name,
    is_valid_doctype_name, is_valid_element_local_name, is_xml_name, validate_and_extract,
};
use crate::tree::{
    Doctype, DomError, Field, Flags, Header, INLINE_LOG_CAP, NodeId, NodeType, Store, Tree, to_u32,
};

pub const LOG_RANGE_INSERT: u32 = 1;
pub const LOG_REMOVE: u32 = 2;
pub const LOG_INSERTED: u32 = 3;
pub const LOG_RECORD: u32 = 4;
pub const LOG_ADOPTED: u32 = 5;
pub const LOG_MOVE_REMOVE: u32 = 6;
pub const LOG_MOVED: u32 = 7;

impl Tree {
    pub fn create_document(&mut self, xml: bool) -> NodeId {
        let index = self.store.store_document();
        let flags = if xml { Flags::XML_DOCUMENT } else { 0 };
        let document = self
            .store
            .allocate(NodeType::Document as u32 | Flags::CONNECTED | flags, None);
        self.store.set(document, Field::Data, index);
        let content_type = if xml { "application/xml" } else { "text/html" };
        self.set_content_type(document, content_type);
        document
    }

    pub fn set_content_type(&mut self, document: NodeId, content_type: &str) {
        content_type.clone_into(&mut self.store.document_mut(document).content_type);
    }

    pub fn document_create_element(
        &mut self,
        document: NodeId,
        local_name: &str,
    ) -> Result<NodeId, DomError> {
        if !is_valid_element_local_name(local_name) {
            return Err(DomError::InvalidCharacter);
        }
        let html = !self.is_xml_document(document);
        let local = if html {
            crate::simd::ascii_lowercase_cow(local_name)
        } else {
            std::borrow::Cow::Borrowed(local_name)
        };
        let namespace = if html || self.document(document).content_type == "application/xhtml+xml" {
            ns!(html)
        } else {
            ns!()
        };
        Ok(self.create_element(
            document,
            QualName::new(None, namespace, LocalName::from(&*local)),
            Vec::new(),
        ))
    }

    pub fn document_create_cdata_section(
        &mut self,
        document: NodeId,
        data: &str,
    ) -> Result<NodeId, DomError> {
        if !self.is_xml_document(document) {
            return Err(DomError::NotSupported);
        }
        if data.contains("]]>") {
            return Err(DomError::InvalidCharacter);
        }
        Ok(self.create_cdata_section(document, data))
    }

    pub fn document_create_processing_instruction(
        &mut self,
        document: NodeId,
        target: &str,
        data: &str,
    ) -> Result<NodeId, DomError> {
        if !is_xml_name(target) || data.contains("?>") {
            return Err(DomError::InvalidCharacter);
        }
        Ok(self.create_processing_instruction(document, target, data))
    }

    pub fn create_document_type(
        &mut self,
        document: NodeId,
        name: &str,
        public_id: &str,
        system_id: &str,
    ) -> Result<NodeId, DomError> {
        if !is_valid_doctype_name(name) {
            return Err(DomError::InvalidCharacter);
        }
        Ok(self.create_doctype(document, name, public_id, system_id))
    }

    pub fn create_element(
        &mut self,
        document: NodeId,
        name: QualName,
        attributes: Vec<Attribute>,
    ) -> NodeId {
        let not_defined = name.ns == ns!(html)
            && (is_valid_custom_element_name(&name.local)
                || attributes
                    .iter()
                    .any(|attribute| attribute.name.ns == ns!() && &*attribute.name.local == "is"));
        let mut has_dir = false;
        let mut has_heading_offset = false;
        if name.ns == ns!(html) {
            for attribute in &attributes {
                if attribute.name.ns == ns!() {
                    if attribute.name.local == local_name!("dir") {
                        has_dir = true;
                    } else if &*attribute.name.local == "headingoffset" {
                        has_heading_offset = true;
                    }
                }
            }
        }
        let id = attributes
            .iter()
            .find(|attribute| {
                attribute.name.ns == ns!() && attribute.name.local == local_name!("id")
            })
            .map(|attribute| attribute.value.as_str())
            .filter(|id| !id.is_empty())
            .map(Atom::from);
        self.create_element_parsed(
            document,
            name,
            attributes,
            not_defined,
            has_dir,
            has_heading_offset,
            id,
        )
    }

    #[allow(clippy::too_many_arguments)]
    pub(crate) fn create_element_parsed(
        &mut self,
        document: NodeId,
        name: QualName,
        attributes: Vec<Attribute>,
        has_is: bool,
        has_dir: bool,
        has_heading_offset: bool,
        id: Option<Atom>,
    ) -> NodeId {
        let namespace = NamespaceKind::of(&name.ns) as u32;
        let prefixed = if name.prefix.is_some() {
            Flags::PREFIXED
        } else {
            0
        };
        let is_template = name.ns == ns!(html) && name.local == local_name!("template");
        let not_defined =
            name.ns == ns!(html) && (has_is || is_valid_custom_element_name(&name.local));
        let needs_hook = !attributes.is_empty() || matches!(name.ns, ns!(html) | ns!(svg));
        let kind = NodeType::Element as u32
            | namespace << Flags::NAMESPACE_SHIFT
            | prefixed
            | if not_defined { Flags::NOT_DEFINED } else { 0 };
        let name_id = self.store.names.intern(&name.local);
        let element = self.store.allocate_with(kind, Some(document), name_id, 0);
        let data = self.store.store_element_parsed(
            element,
            name,
            attributes,
            has_dir,
            has_heading_offset,
            id,
        );
        self.store.set(element, Field::Data, data);
        if needs_hook && self.store.needs_connect_hook(element) {
            self.store.set_flag(element, Flags::CONNECT_HOOK, true);
        }
        if is_template {
            let owner = self.template_owner(document);
            let contents = self.create_document_fragment(owner);
            self.store.set(contents, Field::Name, element.get());
            self.store.element_mut(element).template_contents = Some(contents);
        }
        element
    }

    pub(crate) fn template_owner(&mut self, document: NodeId) -> NodeId {
        if let Some(owner) = self.document(document).template_owner
            && self.is_live_document(owner)
            && self.document(owner).template_owner == Some(owner)
        {
            return owner;
        }
        let owner = self.create_document(self.is_xml_document(document));
        self.store.document_mut(owner).template_owner = Some(owner);
        self.store.document_mut(owner).template_source = Some(document);
        self.store.document_mut(document).template_owner = Some(owner);
        owner
    }

    fn create_character_data(&mut self, document: NodeId, kind: NodeType, data: &str) -> NodeId {
        let node = self.store.allocate(kind as u32, Some(document));
        let index = self.store.store_text(data.to_owned());
        self.store.set(node, Field::Data, index);
        node
    }

    pub fn create_text(&mut self, document: NodeId, data: &str) -> NodeId {
        self.create_character_data(document, NodeType::Text, data)
    }

    pub(crate) fn create_text_in_slab(&mut self, document: NodeId, data: &str) -> NodeId {
        let index = self.store.store_text_in_slab(document, data);
        self.store
            .allocate_with(NodeType::Text as u32, Some(document), 0, index)
    }

    pub fn create_comment(&mut self, document: NodeId, data: &str) -> NodeId {
        self.create_character_data(document, NodeType::Comment, data)
    }

    pub fn create_cdata_section(&mut self, document: NodeId, data: &str) -> NodeId {
        self.create_character_data(document, NodeType::CDataSection, data)
    }

    pub fn create_processing_instruction(
        &mut self,
        document: NodeId,
        target: &str,
        data: &str,
    ) -> NodeId {
        let node = self.create_character_data(document, NodeType::ProcessingInstruction, data);
        let target = self.store.names.intern(&LocalName::from(target));
        self.store.set(node, Field::Name, target);
        node
    }

    pub fn processing_instruction_target(&self, node: NodeId) -> &str {
        self.store.names.get(self.get(node, Field::Name))
    }

    pub fn create_document_fragment(&mut self, document: NodeId) -> NodeId {
        self.store
            .allocate(NodeType::DocumentFragment as u32, Some(document))
    }

    pub fn create_doctype(
        &mut self,
        document: NodeId,
        name: &str,
        public_id: &str,
        system_id: &str,
    ) -> NodeId {
        let index = self.store.store_doctype(Doctype {
            name: name.to_owned(),
            public_id: public_id.to_owned(),
            system_id: system_id.to_owned(),
        });
        let node = self
            .store
            .allocate(NodeType::DocumentType as u32, Some(document));
        self.store.set(node, Field::Data, index);
        node
    }

    pub fn create_element_ns(
        &mut self,
        document: NodeId,
        namespace: Option<&str>,
        qualified_name: &str,
    ) -> Result<NodeId, DomError> {
        let (namespace, prefix, local) =
            validate_and_extract(namespace, qualified_name, NameContext::Element)?;
        Ok(self.create_element(
            document,
            QualName::new(prefix, namespace, local),
            Vec::new(),
        ))
    }

    pub fn set_prefix(&mut self, element: NodeId, prefix: Option<&str>) {
        self.store.element_mut(element).name.prefix = prefix.map(Prefix::from);
        self.store
            .set_flag(element, Flags::PREFIXED, prefix.is_some());
    }

    pub fn set_is_value(&mut self, element: NodeId, value: String) {
        self.is_values.insert(element, value);
    }

    fn element_has_html_names(&self, element: NodeId) -> bool {
        self.qualified_name(element).ns == ns!(html)
            && !self.is_xml_document(self.owner_document(element))
    }

    pub fn document_element(&self, document: NodeId) -> Option<NodeId> {
        self.children(document)
            .find(|&child| self.node_type(child) == NodeType::Element)
    }

    pub fn first_html_child(&self, parent: NodeId, local: &LocalName) -> Option<NodeId> {
        self.children(parent)
            .find(|&child| self.is_html_element(child, local))
    }

    pub fn body(&self, document: NodeId) -> Option<NodeId> {
        let html = self.document_element(document)?;
        self.children(html).find(|&child| {
            self.is_html_element(child, &local_name!("body"))
                || self.is_html_element(child, &local_name!("frameset"))
        })
    }

    pub fn head(&self, document: NodeId) -> Option<NodeId> {
        self.first_html_child(self.document_element(document)?, &local_name!("head"))
    }

    pub fn element_by_id(&self, root: NodeId, id: &str) -> Option<NodeId> {
        if self.is_connected(root) {
            let id = Atom::from(id);
            let mut found = self.store.named.get(&id)?.iter().filter(|&node| {
                node != root
                    && self.element(node).and_then(ElementRecord::id) == Some(&id)
                    && self.is_inclusive_ancestor(root, node)
            });
            let first = found.next()?;
            if found.all(|other| other == first) {
                return Some(first);
            }
        }
        self.descendants(root).find(|&node| {
            self.element(node)
                .and_then(|element| element.id())
                .is_some_and(|own| &**own == id)
        })
    }

    pub fn named_candidates(&self, document: NodeId, name: &str) -> Vec<NodeId> {
        let mut found: Vec<NodeId> = self
            .store
            .named
            .get(&Atom::from(name))
            .into_iter()
            .flat_map(crate::tree::NamedBucket::iter)
            .filter(|&node| self.root(node) == document)
            .collect();
        found.sort_unstable();
        found.dedup();
        found
    }

    pub fn ensure_pre_insert_validity(
        &self,
        node: NodeId,
        parent: NodeId,
        child: Option<NodeId>,
    ) -> Result<(), DomError> {
        self.insertion_validity(node, parent, child, |_| false)
    }

    pub fn ensure_replace_all_validity(
        &self,
        node: NodeId,
        parent: NodeId,
    ) -> Result<(), DomError> {
        self.insertion_validity(node, parent, None, |_| true)
    }

    fn insertion_validity(
        &self,
        node: NodeId,
        parent: NodeId,
        child: Option<NodeId>,
        ignored: impl Fn(NodeId) -> bool + Copy,
    ) -> Result<(), DomError> {
        use NodeType::{Document, DocumentFragment, DocumentType, Element, Text};
        let parent_type = self.node_type(parent);
        if !matches!(parent_type, Document | DocumentFragment | Element)
            || self.is_host_including_inclusive_ancestor(node, parent)
        {
            return Err(DomError::HierarchyRequest);
        }
        if child.is_some_and(|child| self.parent(child) != Some(parent)) {
            return Err(DomError::NotFound);
        }
        let node_type = self.node_type(node);
        if matches!(node_type, Document)
            || (matches!(node_type, Text | NodeType::CDataSection) && parent_type == Document)
            || (node_type == DocumentType && parent_type != Document)
        {
            return Err(DomError::HierarchyRequest);
        }
        if parent_type == Document && !self.document_accepts(parent, node, child, ignored) {
            return Err(DomError::HierarchyRequest);
        }
        Ok(())
    }

    fn document_accepts(
        &self,
        document: NodeId,
        node: NodeId,
        child: Option<NodeId>,
        ignored: impl Fn(NodeId) -> bool + Copy,
    ) -> bool {
        let is_element = |node: NodeId| self.node_type(node) == NodeType::Element;
        let is_doctype = |node: NodeId| self.node_type(node) == NodeType::DocumentType;
        let others = || {
            self.children(document)
                .filter(move |&other| !ignored(other))
        };
        let doctype_follows = child.is_some_and(|child| {
            std::iter::successors(self.next_sibling(child), |&next| self.next_sibling(next))
                .any(is_doctype)
        });
        let element_precedes = child.is_some_and(|child| {
            std::iter::successors(self.previous_sibling(child), |&previous| {
                self.previous_sibling(previous)
            })
            .filter(|&previous| !ignored(previous))
            .any(is_element)
        });
        let element_slot_free =
            || !others().any(is_element) && !child.is_some_and(is_doctype) && !doctype_follows;
        match self.node_type(node) {
            NodeType::DocumentFragment => {
                let elements = self
                    .children(node)
                    .filter(|&child| is_element(child))
                    .count();
                let has_text = self.children(node).any(|child| {
                    matches!(
                        self.node_type(child),
                        NodeType::Text | NodeType::CDataSection
                    )
                });
                !has_text && (elements == 0 || (elements == 1 && element_slot_free()))
            }
            NodeType::Element => element_slot_free(),
            NodeType::DocumentType => {
                !others().any(is_doctype)
                    && !element_precedes
                    && (child.is_some() || !others().any(is_element))
            }
            _ => true,
        }
    }

    pub fn insert_before(
        &mut self,
        parent: NodeId,
        node: NodeId,
        child: Option<NodeId>,
    ) -> Result<(), DomError> {
        self.ensure_pre_insert_validity(node, parent, child)?;
        let child = if child == Some(node) {
            self.next_sibling(node)
        } else {
            child
        };
        self.insert(node, parent, child);
        Ok(())
    }

    pub fn replace_child(
        &mut self,
        parent: NodeId,
        node: NodeId,
        child: NodeId,
    ) -> Result<(), DomError> {
        self.insertion_validity(node, parent, Some(child), |other| other == child)?;
        let mut reference = self.next_sibling(child);
        if reference == Some(node) {
            reference = self.next_sibling(node);
        }
        let mut previous = self.previous_sibling(child);
        if previous == Some(node) {
            previous = self.previous_sibling(node);
        }
        self.adopt(node, self.owner_document(parent));
        let removed = [child];
        let removed: &[NodeId] = if self.parent(child).is_some() {
            self.remove_node(child, true);
            &removed
        } else {
            &[]
        };
        let added = self.inserted_nodes(node);
        self.insert_node(node, parent, reference, true);
        self.log_record(parent, &added, removed, previous, reference);
        Ok(())
    }

    pub fn move_before(
        &mut self,
        parent: NodeId,
        node: NodeId,
        child: Option<NodeId>,
    ) -> Result<(), DomError> {
        use NodeType::{Document, DocumentType, Element, Text};
        if self.shadow_including_root(parent) != self.shadow_including_root(node)
            || self.is_host_including_inclusive_ancestor(node, parent)
        {
            return Err(DomError::HierarchyRequest);
        }
        if child.is_some_and(|child| self.parent(child) != Some(parent)) {
            return Err(DomError::NotFound);
        }
        let node_type = self.node_type(node);
        let parent_type = self.node_type(parent);
        if !(node_type == Element || node_type.is_character_data())
            || (matches!(node_type, Text | NodeType::CDataSection) && parent_type == Document)
        {
            return Err(DomError::HierarchyRequest);
        }
        if parent_type == Document && node_type == Element {
            let doctype_follows = child.is_some_and(|child| {
                std::iter::successors(Some(child), |&next| self.next_sibling(next))
                    .any(|sibling| self.node_type(sibling) == DocumentType)
            });
            if self
                .children(parent)
                .any(|existing| existing != node && self.node_type(existing) == Element)
                || doctype_follows
            {
                return Err(DomError::HierarchyRequest);
            }
        }
        let child = if child == Some(node) {
            self.next_sibling(node)
        } else {
            child
        };
        let old_parent = self.parent(node).ok_or(DomError::HierarchyRequest)?;
        let old_previous = self.previous_sibling(node);
        let old_next = self.next_sibling(node);
        if self.store.log.is_some() {
            let index = to_u32(self.index(node));
            let link = |node: Option<NodeId>| node.map_or(0, NodeId::get);
            self.store.push_log(&[
                LOG_MOVE_REMOVE,
                node.get(),
                old_parent.get(),
                index,
                link(old_previous),
                link(old_next),
            ]);
        }
        self.unlink(node, old_parent);
        self.store.bump_base_version();
        if let Some(child) = child {
            self.log_range_insert(parent, child, 1);
        }
        let previous = child.map_or_else(
            || self.last_child(parent),
            |child| self.previous_sibling(child),
        );
        self.link(node, parent, previous, child);
        if self.is_connected(parent) {
            let mut owners_changed = false;
            let mut meta_changed = false;
            for descendant in self.inclusive_descendants(node) {
                if self.store.owns_sheet(descendant) {
                    owners_changed = true;
                }
                if self
                    .store
                    .is_element_named(descendant, &local_name!("meta"))
                {
                    meta_changed = true;
                }
                if owners_changed && meta_changed {
                    break;
                }
            }
            if owners_changed {
                self.store.bump_owners_version(parent);
            }
            if meta_changed {
                self.store.bump_meta_version(parent);
            }
        }
        self.store.push_log(&[LOG_MOVED, node.get()]);
        self.log_record(old_parent, &[], &[node], old_previous, old_next);
        self.log_record(parent, &[node], &[], previous, child);
        self.mark_layout_dirty(parent, true);
        Ok(())
    }

    fn unlink(&mut self, node: NodeId, parent: NodeId) {
        let previous = self.previous_sibling(node);
        let next = self.next_sibling(node);
        match previous {
            Some(previous) => self.store.set_link(previous, Field::NextSibling, next),
            None => self.store.set_link(parent, Field::FirstChild, next),
        }
        match next {
            Some(next) => self.store.set_link(next, Field::PreviousSibling, previous),
            None => self.store.set_link(parent, Field::LastChild, previous),
        }
        self.store.set_link(node, Field::Parent, None);
        self.store.set_link(node, Field::PreviousSibling, None);
        self.store.set_link(node, Field::NextSibling, None);
        self.store.bump_tree_version(parent);
    }

    fn link(
        &mut self,
        node: NodeId,
        parent: NodeId,
        previous: Option<NodeId>,
        child: Option<NodeId>,
    ) {
        self.store.set_link(node, Field::Parent, Some(parent));
        self.store.set_link(node, Field::PreviousSibling, previous);
        self.store.set_link(node, Field::NextSibling, child);
        match previous {
            Some(previous) => self
                .store
                .set_link(previous, Field::NextSibling, Some(node)),
            None => self.store.set_link(parent, Field::FirstChild, Some(node)),
        }
        match child {
            Some(child) => self
                .store
                .set_link(child, Field::PreviousSibling, Some(node)),
            None => self.store.set_link(parent, Field::LastChild, Some(node)),
        }
        self.store.bump_tree_version(parent);
    }

    fn link_parsed_last(&mut self, node: NodeId, parent: NodeId) {
        let previous = self.last_child(parent);
        self.store.set_link(node, Field::Parent, Some(parent));
        self.store.set_link(node, Field::PreviousSibling, previous);
        self.store.set_link(node, Field::NextSibling, None);
        match previous {
            Some(previous) => self
                .store
                .set_link(previous, Field::NextSibling, Some(node)),
            None => self.store.set_link(parent, Field::FirstChild, Some(node)),
        }
        self.store.set_link(parent, Field::LastChild, Some(node));
    }

    pub(crate) fn append_parsed_text(&mut self, node: NodeId, parent: NodeId) {
        if self.store.log.is_some()
            || self.parent(node).is_some()
            || self.owner_document(node) != self.owner_document(parent)
            || self.tracked_document(parent).is_some()
        {
            self.insert(node, parent, None);
            return;
        }
        self.children_changed(parent, true);
        self.link_parsed_last(node, parent);
        if self.is_connected(parent) {
            self.store.set_flag(node, Flags::CONNECTED, true);
        }
    }

    pub(crate) fn append_parsed_node(&mut self, node: NodeId, parent: NodeId, bulk: bool) {
        if !bulk
            || self.store.log.is_some()
            || self.parent(node).is_some()
            || self.first_child(node).is_some()
            || self.owner_document(node) != self.owner_document(parent)
            || self.node_type(node) == NodeType::DocumentFragment
            || self.tracked_document(parent).is_some()
            || self
                .element(node)
                .is_some_and(|el| el.shadow_root.is_some() || el.template_contents.is_some())
        {
            self.insert(node, parent, None);
            return;
        }
        self.children_changed(parent, true);
        self.link_parsed_last(node, parent);
        if self.is_connected(parent) {
            self.store.set_flag(node, Flags::CONNECTED, true);
            if let Some(element) = self.store.element(node) {
                let is_frame = Store::is_frame_record(element);
                let is_resource = Store::is_resource_record(element);
                let is_base =
                    element.name.ns == ns!(html) && element.name.local == local_name!("base");
                let owns_sheet = Store::owns_sheet_record(element);
                let is_meta = (element.name.ns == ns!(html) || element.name.ns == ns!(svg))
                    && element.name.local == local_name!("meta");
                let is_drawable = Store::is_drawable_canvas_record(element);
                let keys = [
                    element.id.clone(),
                    element
                        .attribute(&ns!(), &local_name!("name"))
                        .filter(|name| !name.is_empty())
                        .map(Atom::from),
                ];
                if is_frame {
                    self.store.bump_frames_version();
                    self.store.connected_frames.insert(node);
                }
                if is_resource {
                    self.store.record_resource(node);
                }
                if is_base {
                    self.store.bump_base_version();
                }
                if owns_sheet {
                    self.store.bump_owners_version(node);
                }
                if is_meta {
                    self.store.bump_meta_version(node);
                }
                if is_drawable {
                    self.store.drawable_canvases.insert(node);
                }
                if keys != [None, None] {
                    self.store.index_named_keys(node, keys);
                }
            }
        }
    }

    pub fn remove_child(&mut self, parent: NodeId, child: NodeId) -> Result<(), DomError> {
        if self.parent(child) != Some(parent) {
            return Err(DomError::NotFound);
        }
        self.remove(child);
        Ok(())
    }

    pub fn replace_all(&mut self, parent: NodeId, node: Option<NodeId>) {
        let logging = self.store.log.is_some();
        let removed: Vec<NodeId> = if logging {
            self.children(parent).collect()
        } else {
            Vec::new()
        };
        let old_empty = self.first_child(parent).is_none();
        let mut any_element = node.is_some_and(|n| {
            let ty = self.node_type(n);
            ty == NodeType::Element || ty == NodeType::DocumentFragment
        });
        let added = node
            .map(|node| self.inserted_nodes(node))
            .unwrap_or_default();
        let mut batch = Vec::new();
        while let Some(child) = self.first_child(parent) {
            if !any_element && self.node_type(child) == NodeType::Element {
                any_element = true;
            }
            self.remove_node(child, true);
            if !logging {
                self.collect_unreachable(child, &mut batch);
            }
        }
        if !batch.is_empty() {
            self.forget_nodes(&batch);
        }
        if let Some(node) = node {
            self.insert_node(node, parent, None, true);
        }
        let new_empty = self.first_child(parent).is_none();
        let full = any_element
            || old_empty != new_empty
            || self.node_type(parent) != NodeType::Element
            || self.store.has_shadow_roots();
        self.mark_layout_dirty(parent, full);
        if !added.is_empty() || !removed.is_empty() {
            self.log_record(parent, &added, &removed, None, None);
        }
    }

    fn inserted_nodes(&self, node: NodeId) -> Vec<NodeId> {
        if self.store.log.is_none() {
            return Vec::new();
        }
        if self.node_type(node) == NodeType::DocumentFragment {
            self.children(node).collect()
        } else {
            vec![node]
        }
    }

    pub(crate) fn insert(&mut self, node: NodeId, parent: NodeId, child: Option<NodeId>) {
        self.insert_node(node, parent, child, false);
    }

    pub(crate) fn remove(&mut self, node: NodeId) {
        self.remove_node(node, false);
    }

    fn children_changed(&mut self, parent: NodeId, inserted: bool) {
        if inserted
            && self.is_connected(parent)
            && self.store.is_element_named(parent, &local_name!("script"))
        {
            self.store.record_resource(parent);
        }
        if self.store.is_element_named(parent, &local_name!("style")) {
            if let Some(handle) = self.owner_sheets.remove(&parent) {
                self.detach_sheet(handle);
            }
            if self.is_connected(parent) {
                self.store.record_resource(parent);
            }
        }
    }

    fn insert_node(&mut self, node: NodeId, parent: NodeId, child: Option<NodeId>, suppress: bool) {
        if self.node_type(node) != NodeType::DocumentFragment {
            self.children_changed(parent, true);
            if let Some(child) = child {
                self.log_range_insert(parent, child, 1);
            }
            let previous = child.map_or_else(
                || self.last_child(parent),
                |child| self.previous_sibling(child),
            );
            self.insert_one(node, parent, child);
            if !suppress {
                self.log_record(parent, &[node], &[], previous, child);
            }
            return;
        }
        let nodes: Vec<NodeId> = self.children(node).collect();
        if nodes.is_empty() {
            return;
        }
        self.children_changed(parent, true);
        for &child_node in &nodes {
            self.remove_node(child_node, true);
        }
        self.log_record(node, &[], &nodes, None, None);
        if let Some(child) = child {
            self.log_range_insert(parent, child, nodes.len());
        }
        let previous = child.map_or_else(
            || self.last_child(parent),
            |child| self.previous_sibling(child),
        );
        for &child_node in &nodes {
            self.insert_one(child_node, parent, child);
        }
        if !suppress {
            self.log_record(parent, &nodes, &[], previous, child);
        }
    }

    fn insert_one(&mut self, node: NodeId, parent: NodeId, child: Option<NodeId>) {
        let document = self.owner_document(parent);
        self.adopt(node, document);
        let previous = child.map_or_else(
            || self.last_child(parent),
            |child| self.previous_sibling(child),
        );
        let tracked = self.will_change_children(parent);
        self.link(node, parent, previous, child);
        if self.is_connected(parent) {
            self.set_connected(node, true);
        } else if self.inclusive_descendants(node).any(|descendant| {
            self.flags(descendant) & Flags::CONNECT_HOOK != 0 && self.store.owns_sheet(descendant)
        }) {
            self.store.bump_owners_version(parent);
        }
        self.inserted_node(tracked, node, parent);
        let full = self.node_type(node) == NodeType::Element
            || self.node_type(parent) != NodeType::Element
            || self.store.has_shadow_roots();
        self.mark_layout_dirty(parent, full);
        self.store.push_log(&[LOG_INSERTED, node.get()]);
    }

    fn remove_node(&mut self, node: NodeId, suppress: bool) {
        let Some(parent) = self.parent(node) else {
            return;
        };
        let previous = self.previous_sibling(node);
        let next = self.next_sibling(node);
        if self.store.log.is_some() {
            let index = to_u32(self.index(node));
            let link = |node: Option<NodeId>| node.map_or(0, NodeId::get);
            self.store.push_log(&[
                LOG_REMOVE,
                node.get(),
                parent.get(),
                index,
                link(previous),
                link(next),
            ]);
        }
        let is_element = self.node_type(node) == NodeType::Element;
        let tracked = self.will_remove_node(node, parent);
        self.unlink(node, parent);
        if self.is_connected(node) {
            self.set_connected(node, false);
        } else if self.inclusive_descendants(node).any(|descendant| {
            self.flags(descendant) & Flags::CONNECT_HOOK != 0 && self.store.owns_sheet(descendant)
        }) {
            self.store.bump_owners_version(parent);
        }
        self.removed_node(tracked, parent, next, is_element);
        let full = is_element
            || self.node_type(parent) != NodeType::Element
            || self.store.has_shadow_roots();
        self.mark_layout_dirty(parent, full);
        self.children_changed(parent, false);
        if !suppress {
            self.log_record(parent, &[], &[node], previous, next);
        }
    }

    fn log_range_insert(&mut self, parent: NodeId, child: NodeId, count: usize) {
        if self.store.log.is_some() {
            let index = to_u32(self.index(child));
            self.store
                .push_log(&[LOG_RANGE_INSERT, parent.get(), index, to_u32(count)]);
        }
    }

    fn log_record(
        &mut self,
        target: NodeId,
        added: &[NodeId],
        removed: &[NodeId],
        previous: Option<NodeId>,
        next: Option<NodeId>,
    ) {
        if self.store.log.is_none() {
            return;
        }
        let header = [
            LOG_RECORD,
            target.get(),
            previous.map_or(0, NodeId::get),
            next.map_or(0, NodeId::get),
            to_u32(added.len()),
            to_u32(removed.len()),
        ];
        if added.len() <= 1 && removed.len() <= 1 {
            let mut buf = [0u32; 8];
            buf[..6].copy_from_slice(&header);
            let mut len = 6;
            if let Some(&node) = added.first() {
                buf[len] = node.get();
                len += 1;
            }
            if let Some(&node) = removed.first() {
                buf[len] = node.get();
                len += 1;
            }
            self.store.push_log(&buf[..len]);
            return;
        }
        self.store.push_log(&header);
        for &node in added {
            self.store.push_log(&[node.get()]);
        }
        for &node in removed {
            self.store.push_log(&[node.get()]);
        }
    }

    pub fn set_mutation_log(&mut self, enabled: bool) {
        if !enabled {
            self.store.log = None;
            self.store.set_mutation_log_len(0);
        } else if self.store.log.is_none() {
            self.store.log = Some(Vec::new());
            self.store.set_mutation_log_len(0);
        }
    }

    pub fn drain_mutation_log(&mut self, buffer: &mut [u32]) -> usize {
        if self.store.log.is_none() {
            return 0;
        }
        let cur = self.store.header_value(Header::MutationLogLen) as usize;
        if cur == 0 {
            if let Some(log) = &mut self.store.log {
                log.clear();
            }
            return 0;
        }
        if cur <= INLINE_LOG_CAP {
            if cur <= buffer.len() {
                for (idx, dst) in buffer[..cur].iter_mut().enumerate() {
                    *dst = self.store.inline_log_at(idx);
                }
                self.store.set_mutation_log_len(0);
                if let Some(log) = &mut self.store.log {
                    log.clear();
                }
            }
            return cur;
        }
        let Some(log) = &mut self.store.log else {
            return 0;
        };
        let length = log.len();
        if length <= buffer.len() {
            buffer[..length].copy_from_slice(log);
            log.clear();
            self.store.set_mutation_log_len(0);
        }
        length
    }

    pub(crate) fn suspend_mutation_log(&mut self) -> Option<Vec<u32>> {
        let mut log = self.store.log.take()?;
        let cur = self.store.header_value(Header::MutationLogLen) as usize;
        if cur == 0 {
            log.clear();
        } else if cur <= INLINE_LOG_CAP {
            log.clear();
            log.extend((0..cur).map(|idx| self.store.inline_log_at(idx)));
        }
        self.store.set_mutation_log_len(0);
        Some(log)
    }

    pub(crate) fn resume_mutation_log(&mut self, log: Option<Vec<u32>>) {
        let Some(mut vec) = log else {
            self.store.log = None;
            self.store.set_mutation_log_len(0);
            return;
        };
        if vec.len() <= INLINE_LOG_CAP {
            let len = vec.len();
            for (idx, &val) in vec.iter().enumerate() {
                self.store.set_inline_log_at(idx, val);
            }
            vec.clear();
            self.store.set_mutation_log_len(len);
            self.store.log = Some(vec);
        } else {
            let len = vec.len();
            self.store.set_mutation_log_len(len);
            self.store.log = Some(vec);
        }
    }

    fn set_connected(&mut self, node: NodeId, connected: bool) {
        let mut frames = Vec::new();
        let mut resources = Vec::new();
        let mut named = Vec::new();
        let mut drawables = Vec::new();
        let mut disconnected_anim = Vec::new();
        let track_anim = !connected && self.animations.has_style_state();
        let mut owners_changed = false;
        let mut meta_changed = false;
        let animations = &self.animations;
        let mut visit = |store: &Store, descendant: NodeId| {
            let kind = store.flags(descendant);
            store.set(
                descendant,
                Field::Kind,
                if connected {
                    kind | Flags::CONNECTED
                } else {
                    kind & !Flags::CONNECTED
                },
            );
            if kind & Flags::CONNECT_HOOK != 0 {
                if store.is_frame(descendant) {
                    frames.push(descendant);
                }
                if connected && store.is_resource(descendant) {
                    resources.push(descendant);
                }
                if store.is_html_element(descendant, &local_name!("base")) {
                    store.bump_base_version();
                }
                if store.owns_sheet(descendant) {
                    owners_changed = true;
                }
                if store.is_element_named(descendant, &local_name!("meta")) {
                    meta_changed = true;
                }
                if store.is_drawable_canvas_element(descendant)
                    || (!connected && store.drawable_canvases.contains(&descendant))
                {
                    drawables.push(descendant);
                }
                if (connected && store.named_keys(descendant) != [None, None])
                    || (!connected && store.is_named_indexed(descendant))
                {
                    named.push(descendant);
                }
            }
            if track_anim && animations.has_node_state(descendant) {
                disconnected_anim.push(descendant);
            }
        };
        if self.store.shadow_roots.is_empty() {
            for descendant in self.inclusive_descendants(node) {
                visit(&self.store, descendant);
            }
        } else {
            for descendant in self.shadow_including_inclusive_descendants(node) {
                visit(&self.store, descendant);
            }
        }
        if owners_changed {
            self.store.bump_owners_version(node);
        }
        if meta_changed {
            self.store.bump_meta_version(node);
        }
        if !frames.is_empty() {
            self.store.bump_frames_version();
        }
        for frame in frames {
            if connected {
                self.store.connected_frames.insert(frame);
            } else {
                self.store.connected_frames.remove(&frame);
                self.store.record_removed_frame(frame);
            }
        }
        for canvas in drawables {
            self.store.update_drawable_canvas(canvas, connected);
        }
        for resource in resources {
            self.store.record_resource(resource);
        }
        for element in named {
            self.store.index_named(element, connected);
        }
        if !disconnected_anim.is_empty() {
            self.animations.disconnect_slice(&disconnected_anim);
        }
    }

    pub fn adopt(&mut self, node: NodeId, document: NodeId) {
        if self.parent(node).is_some() {
            self.remove_node(node, false);
        }
        let old_document = self.owner_document(node);
        if old_document == document {
            return;
        }
        let tracked = [
            self.tracked_document(old_document),
            self.tracked_document(document),
        ];
        self.store.bump_attribute_version(old_document);
        self.store.bump_attribute_version(document);
        for document in tracked {
            self.style_changed(document);
        }
        let descendants = self.shadow_including_inclusive_descendants(node);
        for descendant in descendants {
            self.store.set_owner_document(descendant, document);
            if self.flags(descendant) & Flags::WRAPPED != 0 {
                self.store.record_adopted(descendant, old_document);
            }
            if let Some(contents) = self
                .element(descendant)
                .and_then(|element| element.template_contents)
            {
                let owner = self.template_owner(document);
                ensure_sufficient_stack(|| self.adopt(contents, owner));
            }
        }
        self.store
            .push_log(&[LOG_ADOPTED, node.get(), old_document.get()]);
    }

    fn collect_unreachable(&mut self, root: NodeId, batch: &mut Vec<NodeId>) {
        let owner = self.owner_document(root);
        if self.parent(root).is_some()
            || self.parsers.contains_key(&owner)
            || self
                .parsers
                .values()
                .any(|parser| parser.target == Some(owner))
        {
            return;
        }
        let nodes = self.shadow_including_inclusive_descendants(root);
        if nodes
            .iter()
            .any(|&node| self.flags(node) & Flags::WRAPPED != 0)
        {
            return;
        }
        for &node in &nodes {
            if let Some(contents) = self
                .element(node)
                .and_then(|element| element.template_contents)
            {
                self.store.set(contents, Field::Name, 0);
                ensure_sufficient_stack(|| self.collect_unreachable(contents, batch));
            }
        }
        batch.extend(nodes);
    }

    pub(crate) fn release_unreachable(&mut self, root: NodeId) {
        let mut nodes = Vec::new();
        self.collect_unreachable(root, &mut nodes);
        if !nodes.is_empty() {
            self.forget_nodes(&nodes);
        }
    }

    fn release_unreachable_into(&mut self, root: NodeId, released: &mut Vec<NodeId>) {
        let before = released.len();
        self.collect_unreachable(root, released);
        if released.len() > before {
            let slice = released[before..].to_vec();
            self.forget_nodes(&slice);
        }
    }

    pub fn release_detached(&mut self, root: NodeId) -> Vec<NodeId> {
        let flags = self.flags(root);
        if flags & Flags::TYPE == 0
            || flags & Flags::GROUP_ROOT == 0
            || flags & (Flags::CONNECTED | Flags::SHADOW_ROOT) != 0
            || self.node_type(root) == NodeType::Document
        {
            return Vec::new();
        }
        self.store.set_flag(root, Flags::GROUP_ROOT, false);
        let mut released = Vec::new();
        self.release_unreachable_into(root, &mut released);
        released
    }

    pub fn get_attribute(&self, element: NodeId, qualified_name: &str) -> Option<&str> {
        let record = self.element(element)?;
        let attribute = if self.element_has_html_names(element) {
            record.attribute_by_qualified_name(&crate::simd::ascii_lowercase_cow(qualified_name))
        } else {
            record.attribute_by_qualified_name(qualified_name)
        };
        attribute.map(|attribute| attribute.value.as_str())
    }

    pub fn get_attribute_ns(
        &self,
        element: NodeId,
        namespace: Option<&str>,
        local: &str,
    ) -> Option<&str> {
        let namespace = Namespace::from(namespace.unwrap_or_default());
        self.element(element)?
            .attribute(&namespace, &LocalName::from(local))
    }

    pub fn attributes(&self, element: NodeId) -> &[Attribute] {
        self.element(element)
            .map_or(&[], |element| element.attributes.as_slice())
    }

    pub fn set_attribute(
        &mut self,
        element: NodeId,
        qualified_name: &str,
        value: &str,
    ) -> Result<u8, DomError> {
        if !is_valid_attribute_local_name(qualified_name) {
            return Err(DomError::InvalidCharacter);
        }
        let lowered;
        let qualified_name = if self.element_has_html_names(element) {
            lowered = crate::simd::ascii_lowercase_cow(qualified_name);
            &*lowered
        } else {
            qualified_name
        };
        let existing = self
            .attributes(element)
            .iter()
            .enumerate()
            .find(|(_, attribute)| attribute.has_qualified_name(qualified_name))
            .map(|(index, attribute)| {
                (
                    index,
                    attribute.name.ns.clone(),
                    attribute.name.local.clone(),
                    attribute.name.ns == ns!() && attribute.name.prefix.is_none(),
                    attribute.value == value,
                )
            });
        let (ns, local, status) = if let Some((index, ns, local, plain, same)) = existing {
            if same {
                return Ok(if plain { 2 } else { 1 });
            }
            let tracked = self.will_change_attribute(element, &ns, &local);
            let record = self.store.element_mut(element);
            let attribute = &mut record.attributes[index];
            attribute.value.set(value);
            record.refresh_selector_for(&ns, &local);
            self.store.attribute_changed_for(element, &ns, &local);
            self.style_changed(tracked);
            return Ok(u8::from(!plain));
        } else {
            (ns!(), LocalName::from(qualified_name), 0u8)
        };
        let tracked = self.will_change_attribute(element, &ns, &local);
        let record = self.store.element_mut(element);
        record.attributes.push(Attribute {
            name: QualName::new(None, ns.clone(), local.clone()),
            value: AttrValue::from(value),
        });
        record.refresh_selector_for(&ns, &local);
        self.store.attribute_changed_for(element, &ns, &local);
        self.style_changed(tracked);
        Ok(status)
    }

    pub fn set_attribute_ns(
        &mut self,
        element: NodeId,
        namespace: Option<&str>,
        qualified_name: &str,
        value: &str,
    ) -> Result<(), DomError> {
        let (namespace, prefix, local) =
            validate_and_extract(namespace, qualified_name, NameContext::Attribute)?;
        let tracked = self.will_change_attribute(element, &namespace, &local);
        let record = self.store.element_mut(element);
        match record
            .attributes
            .iter_mut()
            .find(|attribute| attribute.name.ns == namespace && attribute.name.local == local)
        {
            Some(attribute) => attribute.value.set(value),
            None => record.attributes.push(Attribute {
                name: QualName::new(prefix, namespace.clone(), local.clone()),
                value: AttrValue::from(value),
            }),
        }
        record.refresh_selector_for(&namespace, &local);
        self.store
            .attribute_changed_for(element, &namespace, &local);
        self.style_changed(tracked);
        Ok(())
    }

    pub fn token_list_add(&mut self, element: NodeId, local_name: &str, token: &str) -> bool {
        let local = if local_name == "class" {
            local_name!("class")
        } else {
            LocalName::from(local_name)
        };
        let ns = ns!();
        let existing = match self.element(element) {
            Some(record) => record
                .attributes
                .iter()
                .enumerate()
                .find(|(_, attribute)| attribute.name.ns == ns && attribute.name.local == local)
                .map(|(index, attribute)| (index, attribute.value == token)),
            None => return false,
        };
        if let Some((_, true)) = existing {
            return true;
        }
        let tracked = self.will_change_attribute(element, &ns, &local);
        let record = self.store.element_mut(element);
        if let Some((index, _)) = existing {
            let attribute = &mut record.attributes[index];
            if attribute.value.is_empty() {
                attribute.value.set(token);
            } else if !attribute
                .value
                .as_bytes()
                .iter()
                .any(|&b| matches!(b, b'\t' | b'\n' | b'\x0c' | b'\r' | b' '))
            {
                if attribute.value != token {
                    attribute.value.push(' ');
                    attribute.value.push_str(token);
                }
            } else {
                let mut seen = Vec::new();
                for part in attribute.value.split(['\t', '\n', '\x0c', '\r', ' ']) {
                    if !part.is_empty() && !seen.contains(&part) {
                        seen.push(part);
                    }
                }
                if !seen.contains(&token) {
                    seen.push(token);
                }
                attribute.value = AttrValue::from(seen.join(" "));
            }
        } else {
            record.attributes.push(Attribute {
                name: QualName::new(None, ns.clone(), local.clone()),
                value: AttrValue::from(token),
            });
        }
        record.refresh_selector_for(&ns, &local);
        self.store.attribute_changed_for(element, &ns, &local);
        self.style_changed(tracked);
        true
    }

    pub fn token_list_remove(&mut self, element: NodeId, local_name: &str, token: &str) -> bool {
        let local = if local_name == "class" {
            local_name!("class")
        } else {
            LocalName::from(local_name)
        };
        let ns = ns!();
        let Some((index, unchanged)) = self
            .attributes(element)
            .iter()
            .enumerate()
            .find(|(_, attribute)| attribute.name.ns == ns && attribute.name.local == local)
            .map(|(index, attribute)| {
                let same = attribute.value.is_empty()
                    || (!attribute
                        .value
                        .as_bytes()
                        .iter()
                        .any(|&b| matches!(b, b'\t' | b'\n' | b'\x0c' | b'\r' | b' '))
                        && attribute.value != token);
                (index, same)
            })
        else {
            return false;
        };
        if unchanged {
            return true;
        }
        let tracked = self.will_change_attribute(element, &ns, &local);
        let record = self.store.element_mut(element);
        let attribute = &mut record.attributes[index];
        if attribute.value == token {
            attribute.value.clear();
        } else {
            let mut seen = Vec::new();
            for part in attribute.value.split(['\t', '\n', '\x0c', '\r', ' ']) {
                if !part.is_empty() && part != token && !seen.contains(&part) {
                    seen.push(part);
                }
            }
            attribute.value = AttrValue::from(seen.join(" "));
        }
        record.refresh_selector_for(&ns, &local);
        self.store.attribute_changed_for(element, &ns, &local);
        self.style_changed(tracked);
        true
    }

    pub fn class_list_add(&mut self, element: NodeId, token: &str) -> u32 {
        if token.is_empty() {
            return 2;
        }
        if token
            .as_bytes()
            .iter()
            .any(|&b| matches!(b, b'\t' | b'\n' | b'\x0c' | b'\r' | b' '))
        {
            return 3;
        }
        u32::from(self.token_list_add(element, "class", token))
    }

    pub fn class_list_remove(&mut self, element: NodeId, token: &str) -> u32 {
        if token.is_empty() {
            return 2;
        }
        if token
            .as_bytes()
            .iter()
            .any(|&b| matches!(b, b'\t' | b'\n' | b'\x0c' | b'\r' | b' '))
        {
            return 3;
        }
        u32::from(self.token_list_remove(element, "class", token))
    }

    pub fn replace_attribute(
        &mut self,
        element: NodeId,
        namespace: Option<&str>,
        prefix: Option<&str>,
        local: &str,
        value: &str,
    ) {
        let name = QualName::new(
            prefix.map(Prefix::from),
            Namespace::from(namespace.unwrap_or_default()),
            LocalName::from(local),
        );
        let tracked = self.will_change_attribute(element, &name.ns, &name.local);
        let ns = name.ns.clone();
        let local = name.local.clone();
        let record = self.store.element_mut(element);
        match record
            .attributes
            .iter_mut()
            .find(|attribute| attribute.name.ns == name.ns && attribute.name.local == name.local)
        {
            Some(attribute) => {
                attribute.name = name;
                attribute.value.set(value);
            }
            None => record.attributes.push(Attribute {
                name,
                value: AttrValue::from(value),
            }),
        }
        record.refresh_selector_for(&ns, &local);
        self.store.attribute_changed_for(element, &ns, &local);
        self.style_changed(tracked);
    }

    pub fn remove_attribute(&mut self, element: NodeId, qualified_name: &str) -> bool {
        let qualified_name = if self.element_has_html_names(element) {
            crate::simd::ascii_lowercase_cow(qualified_name)
        } else {
            std::borrow::Cow::Borrowed(qualified_name)
        };
        let Some((index, ns, local)) = self
            .attributes(element)
            .iter()
            .enumerate()
            .find(|(_, attribute)| attribute.has_qualified_name(&qualified_name))
            .map(|(index, attribute)| {
                (
                    index,
                    attribute.name.ns.clone(),
                    attribute.name.local.clone(),
                )
            })
        else {
            return false;
        };
        let tracked = self.will_change_attribute(element, &ns, &local);
        let record = self.store.element_mut(element);
        record.attributes.remove(index);
        record.refresh_selector_for(&ns, &local);
        self.store.attribute_changed_for(element, &ns, &local);
        self.style_changed(tracked);
        true
    }

    pub fn remove_attribute_ns(
        &mut self,
        element: NodeId,
        namespace: Option<&str>,
        local: &str,
    ) -> bool {
        let namespace = Namespace::from(namespace.unwrap_or_default());
        let local = LocalName::from(local);
        let Some(index) = self
            .attributes(element)
            .iter()
            .position(|attribute| attribute.name.ns == namespace && attribute.name.local == local)
        else {
            return false;
        };
        let tracked = self.will_change_attribute(element, &namespace, &local);
        let record = self.store.element_mut(element);
        record.attributes.remove(index);
        record.refresh_selector_for(&namespace, &local);
        self.store
            .attribute_changed_for(element, &namespace, &local);
        self.style_changed(tracked);
        true
    }

    pub fn toggle_attribute(
        &mut self,
        element: NodeId,
        qualified_name: &str,
        force: Option<bool>,
    ) -> Result<bool, DomError> {
        if !is_valid_attribute_local_name(qualified_name) {
            return Err(DomError::InvalidCharacter);
        }
        let present = self.get_attribute(element, qualified_name).is_some();
        match (present, force) {
            (false, None | Some(true)) => {
                self.set_attribute(element, qualified_name, "")?;
                Ok(true)
            }
            (true, None | Some(false)) => {
                self.remove_attribute(element, qualified_name);
                Ok(false)
            }
            (present, Some(_)) => Ok(present),
        }
    }

    pub fn text_content(&self, node: NodeId) -> Option<String> {
        match self.node_type(node) {
            NodeType::Document | NodeType::DocumentType => None,
            NodeType::Element | NodeType::DocumentFragment => Some(self.descendant_text(node)),
            _ => Some(self.data(node).to_owned()),
        }
    }

    pub fn descendant_text(&self, node: NodeId) -> String {
        self.store.descendant_text(node)
    }

    pub fn set_text_content(&mut self, node: NodeId, value: &str) {
        match self.node_type(node) {
            NodeType::Document | NodeType::DocumentType => {}
            NodeType::Element | NodeType::DocumentFragment => {
                let text =
                    (!value.is_empty()).then(|| self.create_text(self.owner_document(node), value));
                self.replace_all(node, text);
            }
            _ => self.set_data(node, value),
        }
    }

    pub fn set_data(&mut self, node: NodeId, value: &str) {
        let emptiness_changed = self.data(node).is_empty() != value.is_empty()
            && matches!(
                self.node_type(node),
                NodeType::Text | NodeType::CDataSection
            );
        self.store
            .with_data_mut(node, |data| value.clone_into(data));
        if let Some(parent) = self.parent(node) {
            self.children_changed(parent, false);
            let full = self.node_type(parent) != NodeType::Element
                || emptiness_changed
                || self.store.has_shadow_roots();
            self.mark_layout_dirty(parent, full);
            if emptiness_changed || self.may_affect_auto_direction(parent) {
                let tracked = self.will_change_emptiness(parent);
                self.store.bump_attribute_version(node);
                self.style_changed(tracked);
            }
        }
    }

    pub(crate) fn may_affect_auto_direction(&self, node: NodeId) -> bool {
        let mut current = Some(node);
        while let Some(node) = current {
            if let Some(element) = self.element(node)
                && (element.shadow_root.is_some()
                    || (element.name.ns == ns!(html)
                        && (element.name.local == local_name!("bdi")
                            || element
                                .attribute(&ns!(), &local_name!("dir"))
                                .is_some_and(|dir| dir.eq_ignore_ascii_case("auto")))))
            {
                return true;
            }
            current = if self.store.is_shadow_root(node) {
                self.shadow_host(node)
            } else {
                self.parent(node)
            };
        }
        false
    }

    pub fn clone_node(&mut self, node: NodeId, document: NodeId, deep: bool) -> NodeId {
        self.clone_into(node, document, deep, None)
    }

    fn clone_into(
        &mut self,
        node: NodeId,
        document: NodeId,
        deep: bool,
        parent: Option<NodeId>,
    ) -> NodeId {
        let copy = match self.node_type(node) {
            NodeType::Element => {
                let record = self.element(node).expect("an element");
                let (name, attributes) = (record.name.clone(), record.attributes.clone());
                let template_contents = record.template_contents;
                let copy = self.create_element(document, name, attributes);
                if let Some(is) = self.is_values.get(&node).cloned() {
                    self.is_values.insert(copy, is);
                }
                if self.flags(node) & Flags::SCRIPT_STARTED != 0 {
                    self.set_flag(copy, Flags::SCRIPT_STARTED, true);
                }
                if let (true, Some(contents), Some(copied)) = (
                    deep,
                    template_contents,
                    self.element(copy)
                        .and_then(|element| element.template_contents),
                ) {
                    let owner = self.owner_document(copied);
                    let children: Vec<NodeId> = self.children(contents).collect();
                    for child in children {
                        ensure_sufficient_stack(|| {
                            self.clone_into(child, owner, true, Some(copied));
                        });
                    }
                }
                if let Some(shadow) = self.shadow_root(node) {
                    let record = *self.shadow_record(shadow);
                    if record.init.clonable
                        && let Ok(copied) =
                            self.attach_shadow(copy, record.init, record.declarative)
                    {
                        let target = self.reference_target(shadow).map(str::to_owned);
                        self.set_reference_target(copied, target);
                        let children: Vec<NodeId> = self.children(shadow).collect();
                        for child in children {
                            ensure_sufficient_stack(|| {
                                self.clone_into(child, document, true, Some(copied));
                            });
                        }
                    }
                }
                copy
            }
            NodeType::Document => {
                let copy = self.create_document(self.is_xml_document(node));
                let allow = self.document(node).declarative_shadow_roots;
                self.store.document_mut(copy).declarative_shadow_roots = allow;
                copy
            }
            NodeType::DocumentType => {
                let doctype = self.doctype(node);
                let (name, public_id, system_id) = (
                    doctype.name.clone(),
                    doctype.public_id.clone(),
                    doctype.system_id.clone(),
                );
                self.create_doctype(document, &name, &public_id, &system_id)
            }
            NodeType::DocumentFragment => self.create_document_fragment(document),
            NodeType::ProcessingInstruction => {
                let (target, data) = (
                    self.processing_instruction_target(node).to_owned(),
                    self.data(node).to_owned(),
                );
                self.create_processing_instruction(document, &target, &data)
            }
            kind => {
                let data = self.data(node).to_owned();
                self.create_character_data(document, kind, &data)
            }
        };
        let early = parent.filter(|&parent| !self.is_connected(parent));
        if let Some(parent) = early {
            self.insert(copy, parent, None);
        }
        if deep {
            let copy_document = if self.node_type(copy) == NodeType::Document {
                copy
            } else {
                document
            };
            let children: Vec<NodeId> = self.children(node).collect();
            for child in children {
                ensure_sufficient_stack(|| {
                    self.clone_into(child, copy_document, true, Some(copy));
                });
            }
        }
        if let (Some(parent), None) = (parent, early) {
            self.insert(copy, parent, None);
        }
        copy
    }

    pub fn elements_by_tag_name(&self, root: NodeId, qualified_name: &str) -> Vec<NodeId> {
        let mut out = Vec::new();
        if qualified_name == "*" {
            for node in self.descendants(root) {
                if self.node_type(node) == NodeType::Element {
                    out.push(node);
                }
            }
            return out;
        }
        let doc = if self.node_type(root) == NodeType::Document {
            root
        } else {
            self.owner_document(root)
        };
        let html_doc = !self.is_xml_document(doc);
        let lowered = crate::simd::ascii_lowercase_cow(qualified_name);
        let has_colon = qualified_name.contains(':');
        let local_target = (!has_colon).then(|| LocalName::from(qualified_name));
        let lowered_target = (!has_colon).then(|| LocalName::from(&*lowered));
        for node in self.descendants(root) {
            let Some(el) = self.element(node) else {
                continue;
            };
            let matched = if !has_colon && el.name.prefix.is_none() {
                if html_doc && el.name.ns == ns!(html) {
                    lowered_target.as_ref() == Some(&el.name.local)
                } else {
                    local_target.as_ref() == Some(&el.name.local)
                }
            } else {
                let target = if html_doc && el.name.ns == ns!(html) {
                    &*lowered
                } else {
                    qualified_name
                };
                crate::element::qualified_name(&el.name) == target
            };
            if matched {
                out.push(node);
            }
        }
        out
    }

    pub fn elements_by_class_name(&self, root: NodeId, class_names: &str) -> Vec<NodeId> {
        let mut wanted: Vec<&str> = Vec::new();
        for token in class_names.split(['\t', '\n', '\x0c', '\r', ' ']) {
            if !token.is_empty() && !wanted.contains(&token) {
                wanted.push(token);
            }
        }
        if wanted.is_empty() {
            return Vec::new();
        }
        let doc = if self.node_type(root) == NodeType::Document {
            root
        } else {
            self.owner_document(root)
        };
        let quirks = self.document(doc).quirks_mode == crate::tree::QuirksMode::Quirks;
        let class_local = local_name!("class");
        let empty_ns = ns!();
        let mut out = Vec::new();
        for node in self.descendants(root) {
            let Some(el) = self.element(node) else {
                continue;
            };
            let Some(value) = el.attribute(&empty_ns, &class_local) else {
                continue;
            };
            if value.is_empty() {
                continue;
            }
            let matched = if quirks {
                wanted.iter().all(|target| {
                    value
                        .split(['\t', '\n', '\x0c', '\r', ' '])
                        .any(|tok| !tok.is_empty() && tok.eq_ignore_ascii_case(target))
                })
            } else {
                wanted.iter().all(|target| {
                    value
                        .split(['\t', '\n', '\x0c', '\r', ' '])
                        .any(|tok| tok == *target)
                })
            };
            if matched {
                out.push(node);
            }
        }
        out
    }
}
