use html5ever::{LocalName, QualName, local_name, ns};

use crate::element::{Attribute, ElementRecord};
use crate::ensure_sufficient_stack;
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

fn is_void_name(name: &QualName) -> bool {
    name.ns == ns!(html) && VOID.contains(&name.local)
}

fn is_raw_text_name(name: &QualName, scripting: bool) -> bool {
    name.ns == ns!(html)
        && (RAW_TEXT.contains(&name.local) || (name.local == local_name!("noscript") && scripting))
}

fn push_tag_name(name: &QualName, out: &mut String) {
    if matches!(name.ns, ns!(html) | ns!(svg) | ns!(mathml)) {
        out.push_str(&name.local);
    } else if let Some(prefix) = &name.prefix {
        out.push_str(prefix);
        out.push(':');
        out.push_str(&name.local);
    } else {
        out.push_str(&name.local);
    }
}

fn push_close_tag(name: &QualName, out: &mut String) {
    out.push_str("</");
    push_tag_name(name, out);
    out.push('>');
}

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
        let mut out = String::with_capacity(if self.first_child(self.container(node)).is_some() {
            4096
        } else {
            64
        });
        if !self.serializes_as_void(node) {
            if serializable || !roots.is_empty() {
                self.serialize_shadow_root(node, shadows, &mut out);
            }
            self.serialize_children(node, shadows, &mut out);
        }
        out
    }

    pub fn outer_html(&self, node: NodeId) -> String {
        let mut out = String::with_capacity(if self.first_child(node).is_some() {
            4096
        } else {
            64
        });
        self.serialize_node(node, &mut out);
        out
    }

    fn serializes_as_void(&self, node: NodeId) -> bool {
        self.element(node)
            .is_some_and(|element| is_void_name(&element.name))
    }

    fn container(&self, node: NodeId) -> NodeId {
        self.element(node)
            .and_then(|element| element.template_contents)
            .unwrap_or(node)
    }

    fn serialize_node(&self, node: NodeId, out: &mut String) {
        let kind = self.node_type(node);
        if kind == NodeType::Element {
            let element = self.element(node).expect("an element");
            self.write_open_element(node, element, out);
            if !is_void_name(&element.name) {
                self.serialize_children(node, ShadowRoots::default(), out);
                push_close_tag(&element.name, out);
            }
            return;
        }
        let raw = matches!(kind, NodeType::Text | NodeType::CDataSection)
            && self
                .parent(node)
                .and_then(|parent| self.element(parent))
                .is_some_and(|parent| {
                    let scripting = self.document(self.owner_document(node)).scripting;
                    is_raw_text_name(&parent.name, scripting)
                });
        self.write_non_element(node, kind, raw, out);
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
        let scripting = self.document(self.owner_document(root)).scripting;
        let mut raw = self
            .element(root)
            .is_some_and(|el| is_raw_text_name(&el.name, scripting));
        let mut open_elements: Vec<(NodeId, &QualName, bool)> = Vec::new();
        let mut next = self.first_child(self.container(root));
        loop {
            if let Some(node) = next {
                let kind = self.node_type(node);
                if kind == NodeType::Element {
                    let element = self.element(node).expect("an element");
                    self.write_open_element(node, element, out);
                    if !is_void_name(&element.name) {
                        if shadows.serializable || !shadows.roots.is_empty() {
                            ensure_sufficient_stack(|| {
                                self.serialize_shadow_root(node, shadows, out);
                            });
                        }
                        let container = element.template_contents.unwrap_or(node);
                        if let Some(child) = self.first_child(container) {
                            open_elements.push((node, &element.name, raw));
                            raw = element.template_contents.is_none()
                                && is_raw_text_name(
                                    &element.name,
                                    element.name.local == local_name!("noscript")
                                        && self.document(self.owner_document(node)).scripting,
                                );
                            next = Some(child);
                            continue;
                        }
                        push_close_tag(&element.name, out);
                    }
                } else {
                    self.write_non_element(node, kind, raw, out);
                }
                next = self.next_sibling(node);
            } else if let Some((element, name, prev_raw)) = open_elements.pop() {
                push_close_tag(name, out);
                raw = prev_raw;
                next = self.next_sibling(element);
            } else {
                return;
            }
        }
    }

    fn write_open_element(&self, node: NodeId, element: &ElementRecord, out: &mut String) {
        out.push('<');
        push_tag_name(&element.name, out);
        if !self.is_values.is_empty()
            && let Some(is) = self.is_values.get(&node)
            && !element
                .attributes
                .iter()
                .any(|attribute| attribute.name.ns == ns!() && &*attribute.name.local == "is")
        {
            out.push_str(" is=\"");
            escape_attribute(out, is);
            out.push('"');
        }
        for attribute in &element.attributes {
            out.push(' ');
            push_attribute_name(attribute, out);
            out.push_str("=\"");
            escape_attribute(out, &attribute.value);
            out.push('"');
        }
        out.push('>');
    }

    fn write_non_element(&self, node: NodeId, kind: NodeType, raw: bool, out: &mut String) {
        match kind {
            NodeType::Element => unreachable!(),
            NodeType::Text | NodeType::CDataSection => {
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
        _ => {
            if let Some(prefix) = &name.prefix {
                out.push_str(prefix);
                out.push(':');
                out.push_str(&name.local);
            } else {
                out.push_str(&name.local);
            }
        }
    }
}
