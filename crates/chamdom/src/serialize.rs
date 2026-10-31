use html5ever::{LocalName, local_name, ns};

use crate::element::{Attribute, qualified_name};
use crate::escape::{escape_attribute, escape_text};
use crate::shadow::{ShadowRootMode, SlotAssignment};
use crate::tree::{NodeId, NodeType, Tree};

#[derive(Clone, Copy, Default)]
struct ShadowRoots<'a> {
    serializable: bool,
    roots: &'a [NodeId],
    registry_roots: &'a [NodeId],
}

const VOID: [LocalName; 18] = [
    local_name!("area"),
    local_name!("base"),
    local_name!("basefont"),
    local_name!("bgsound"),
    local_name!("br"),
    local_name!("col"),
    local_name!("embed"),
    local_name!("frame"),
    local_name!("hr"),
    local_name!("img"),
    local_name!("input"),
    local_name!("keygen"),
    local_name!("link"),
    local_name!("meta"),
    local_name!("param"),
    local_name!("source"),
    local_name!("track"),
    local_name!("wbr"),
];

const RAW_TEXT: [LocalName; 7] = [
    local_name!("style"),
    local_name!("script"),
    local_name!("xmp"),
    local_name!("iframe"),
    local_name!("noembed"),
    local_name!("noframes"),
    local_name!("plaintext"),
];

impl Tree {
    pub fn inner_html(&self, node: NodeId) -> String {
        self.get_html(node, false, &[], &[])
    }

    pub fn get_html(
        &self,
        node: NodeId,
        serializable: bool,
        roots: &[NodeId],
        registry_roots: &[NodeId],
    ) -> String {
        let shadows = ShadowRoots {
            serializable,
            roots,
            registry_roots,
        };
        let mut out = String::new();
        if !self.serializes_as_void(node) {
            if serializable || !roots.is_empty() {
                self.serialize_shadow_root(node, shadows, &mut out);
            }
            self.serialize_children(node, shadows, &mut out);
        }
        out
    }

    pub fn outer_html(&self, node: NodeId) -> String {
        let mut out = String::new();
        self.serialize_node(node, &mut out);
        out
    }

    fn serializes_as_void(&self, node: NodeId) -> bool {
        self.element(node).is_some_and(|element| {
            element.name.ns == ns!(html) && VOID.contains(&element.name.local)
        })
    }

    fn container(&self, node: NodeId) -> NodeId {
        self.element(node)
            .and_then(|element| element.template_contents)
            .unwrap_or(node)
    }

    fn serialize_node(&self, node: NodeId, out: &mut String) {
        self.open(node, out);
        if self.node_type(node) == NodeType::Element && !self.serializes_as_void(node) {
            self.serialize_children(node, ShadowRoots::default(), out);
            self.close(node, out);
        }
    }

    fn serialize_shadow_root(&self, host: NodeId, shadows: ShadowRoots, out: &mut String) {
        let Some(root) = self.shadow_root(host) else {
            return;
        };
        let init = self.shadow_record(root).init;
        if !(shadows.serializable && init.serializable || shadows.roots.contains(&root)) {
            return;
        }
        out.push_str(match init.mode {
            ShadowRootMode::Open => "<template shadowrootmode=\"open\"",
            ShadowRootMode::Closed => "<template shadowrootmode=\"closed\"",
        });
        if init.delegates_focus {
            out.push_str(" shadowrootdelegatesfocus=\"\"");
        }
        if init.serializable {
            out.push_str(" shadowrootserializable=\"\"");
        }
        if init.slot_assignment == SlotAssignment::Manual {
            out.push_str(" shadowrootslotassignment=\"manual\"");
        }
        if init.clonable {
            out.push_str(" shadowrootclonable=\"\"");
        }
        if let Some(target) = self.reference_target(root) {
            out.push_str(" shadowrootreferencetarget=\"");
            escape_attribute(out, target);
            out.push('"');
        }
        if shadows.registry_roots.contains(&root) {
            out.push_str(" shadowrootcustomelementregistry=\"\"");
        }
        out.push('>');
        self.serialize_children(root, shadows, out);
        out.push_str("</template>");
    }

    fn serialize_children(&self, root: NodeId, shadows: ShadowRoots, out: &mut String) {
        let mut open_elements = Vec::new();
        let mut next = self.first_child(self.container(root));
        loop {
            if let Some(node) = next {
                self.open(node, out);
                if self.node_type(node) == NodeType::Element && !self.serializes_as_void(node) {
                    if shadows.serializable || !shadows.roots.is_empty() {
                        self.serialize_shadow_root(node, shadows, out);
                    }
                    if let Some(child) = self.first_child(self.container(node)) {
                        open_elements.push(node);
                        next = Some(child);
                        continue;
                    }
                    self.close(node, out);
                }
                next = self.next_sibling(node);
            } else if let Some(element) = open_elements.pop() {
                self.close(element, out);
                next = self.next_sibling(element);
            } else {
                return;
            }
        }
    }

    fn tag_name(&self, element: NodeId) -> String {
        let name = self.qualified_name(element);
        if matches!(name.ns, ns!(html) | ns!(svg) | ns!(mathml)) {
            name.local.to_string()
        } else {
            qualified_name(name)
        }
    }

    fn open(&self, node: NodeId, out: &mut String) {
        match self.node_type(node) {
            NodeType::Element => {
                out.push('<');
                out.push_str(&self.tag_name(node));
                if let Some(is) = self.is_values.get(&node)
                    && !self.attributes(node).iter().any(|attribute| {
                        attribute.name.ns == ns!() && &*attribute.name.local == "is"
                    })
                {
                    out.push_str(" is=\"");
                    escape_attribute(out, is);
                    out.push('"');
                }
                for attribute in self.attributes(node) {
                    out.push(' ');
                    push_attribute_name(attribute, out);
                    out.push_str("=\"");
                    escape_attribute(out, &attribute.value);
                    out.push('"');
                }
                out.push('>');
            }
            NodeType::Text | NodeType::CDataSection => {
                let raw = self
                    .parent(node)
                    .and_then(|parent| self.element(parent))
                    .is_some_and(|parent| {
                        parent.name.ns == ns!(html)
                            && (RAW_TEXT.contains(&parent.name.local)
                                || (parent.name.local == local_name!("noscript")
                                    && self.document(self.owner_document(node)).scripting))
                    });
                if raw {
                    out.push_str(self.data(node));
                } else {
                    escape_text(out, self.data(node));
                }
            }
            NodeType::Comment => {
                out.push_str("<!--");
                out.push_str(self.data(node));
                out.push_str("-->");
            }
            NodeType::ProcessingInstruction => {
                out.push_str("<?");
                out.push_str(self.processing_instruction_target(node));
                out.push(' ');
                out.push_str(self.data(node));
                out.push_str("?>");
            }
            NodeType::DocumentType => {
                out.push_str("<!DOCTYPE ");
                out.push_str(&self.doctype(node).name);
                out.push('>');
            }
            NodeType::Document | NodeType::DocumentFragment => {
                self.serialize_children(node, ShadowRoots::default(), out);
            }
        }
    }

    fn close(&self, element: NodeId, out: &mut String) {
        out.push_str("</");
        out.push_str(&self.tag_name(element));
        out.push('>');
    }
}

fn push_attribute_name(attribute: &Attribute, out: &mut String) {
    let name = &attribute.name;
    match name.ns {
        ns!() => out.push_str(&name.local),
        ns!(xml) => {
            out.push_str("xml:");
            out.push_str(&name.local);
        }
        ns!(xmlns) if name.local == local_name!("xmlns") => out.push_str("xmlns"),
        ns!(xmlns) => {
            out.push_str("xmlns:");
            out.push_str(&name.local);
        }
        ns!(xlink) => {
            out.push_str("xlink:");
            out.push_str(&name.local);
        }
        _ => out.push_str(&attribute.qualified_name()),
    }
}
