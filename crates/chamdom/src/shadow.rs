use html5ever::{local_name, ns};

use crate::names::is_valid_custom_element_name;
use crate::tree::{DomError, Field, Flags, NodeId, NodeType, Tree};

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ShadowRootMode {
    Open,
    Closed,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum SlotAssignment {
    Named,
    Manual,
}

#[derive(Clone, Copy, Debug)]
pub struct ShadowRootInit {
    pub mode: ShadowRootMode,
    pub delegates_focus: bool,
    pub slot_assignment: SlotAssignment,
    pub clonable: bool,
    pub serializable: bool,
}

#[derive(Clone, Copy, Debug)]
pub struct ShadowRootRecord {
    pub host: NodeId,
    pub init: ShadowRootInit,
    pub declarative: bool,
}

impl Tree {
    pub fn is_valid_shadow_host(&self, element: NodeId) -> bool {
        let Some(record) = self.element(element) else {
            return false;
        };
        record.name.ns == ns!(html)
            && (matches!(
                record.name.local,
                local_name!("article")
                    | local_name!("aside")
                    | local_name!("blockquote")
                    | local_name!("body")
                    | local_name!("div")
                    | local_name!("footer")
                    | local_name!("h1")
                    | local_name!("h2")
                    | local_name!("h3")
                    | local_name!("h4")
                    | local_name!("h5")
                    | local_name!("h6")
                    | local_name!("header")
                    | local_name!("main")
                    | local_name!("nav")
                    | local_name!("p")
                    | local_name!("section")
                    | local_name!("span")
            ) || is_valid_custom_element_name(&record.name.local))
    }

    pub fn attach_shadow(
        &mut self,
        host: NodeId,
        init: ShadowRootInit,
        declarative: bool,
    ) -> Result<NodeId, DomError> {
        if !self.is_valid_shadow_host(host) {
            return Err(DomError::NotSupported);
        }
        if let Some(existing) = self.shadow_root(host) {
            let record = self.shadow_record(existing);
            if !record.declarative || record.init.mode != init.mode {
                return Err(DomError::NotSupported);
            }
            self.replace_all(existing, None);
            self.store.shadow_record_mut(existing).declarative = false;
            return Ok(existing);
        }
        Ok(self.new_shadow_root(host, init, declarative))
    }

    pub fn attach_user_agent_shadow(&mut self, host: NodeId, init: ShadowRootInit) -> NodeId {
        self.shadow_root(host)
            .unwrap_or_else(|| self.new_shadow_root(host, init, false))
    }

    fn new_shadow_root(&mut self, host: NodeId, init: ShadowRootInit, declarative: bool) -> NodeId {
        let document = self.owner_document(host);
        let root = self.store.allocate(
            NodeType::DocumentFragment as u32 | Flags::SHADOW_ROOT,
            Some(document),
        );
        let index = self.store.store_shadow_root(ShadowRootRecord {
            host,
            init,
            declarative,
        });
        self.store.set(root, Field::Name, host.get());
        self.store.set(root, Field::Data, index);
        self.store.element_mut(host).shadow_root = Some(root);
        if self.is_connected(host) {
            self.store.set_flag(root, Flags::CONNECTED, true);
        }
        root
    }

    pub fn shadow_root(&self, host: NodeId) -> Option<NodeId> {
        self.element(host).and_then(|record| record.shadow_root)
    }

    pub fn reference_target(&self, root: NodeId) -> Option<&str> {
        self.store.reference_targets.get(&root).map(String::as_str)
    }

    pub fn set_reference_target(&mut self, root: NodeId, value: Option<String>) {
        match value {
            Some(value) => self.store.reference_targets.insert(root, value),
            None => self.store.reference_targets.remove(&root),
        };
    }

    pub fn shadow_record(&self, root: NodeId) -> &ShadowRootRecord {
        &self.store.shadow_roots[self.get(root, Field::Data) as usize]
    }

    pub fn shadow_host(&self, root: NodeId) -> Option<NodeId> {
        self.is_shadow_root(root)
            .then(|| NodeId::new(self.get(root, Field::Name)))
            .flatten()
    }

    pub fn shadow_including_root(&self, node: NodeId) -> NodeId {
        let mut root = self.root(node);
        while let Some(host) = self.shadow_host(root) {
            root = self.root(host);
        }
        root
    }

    pub fn set_shadow_declarative(&mut self, root: NodeId, declarative: bool) {
        self.store.shadow_record_mut(root).declarative = declarative;
    }

    pub fn shadow_including_inclusive_descendants(&self, node: NodeId) -> Vec<NodeId> {
        let mut nodes = Vec::new();
        let mut stack = vec![node];
        while let Some(current) = stack.pop() {
            nodes.push(current);
            let children: Vec<NodeId> = self.children(current).collect();
            stack.extend(children.into_iter().rev());
            if let Some(shadow) = self.shadow_root(current) {
                stack.push(shadow);
            }
        }
        nodes
    }
}
