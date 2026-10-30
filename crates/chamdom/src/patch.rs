use crate::tree::{NodeId, NodeType, Tree};

#[derive(Clone, Copy)]
pub struct Patch {
    pub target: NodeId,
    pub start: NodeId,
    pub end: Option<NodeId>,
}

const fn is_space(character: char) -> bool {
    matches!(character, '\t' | '\n' | '\x0C' | '\r' | ' ')
}

fn unescape(raw: &str) -> Option<String> {
    let mut value = String::new();
    let mut rest = raw;
    while let Some(index) = rest.find('&') {
        value.push_str(&rest[..index]);
        let end = rest[index..].find(';')? + index;
        let reference = &rest[index + 1..end];
        let character = match reference {
            "lt" => '<',
            "gt" => '>',
            "amp" => '&',
            "quot" => '"',
            "apos" => '\'',
            _ => {
                let number = reference.strip_prefix('#')?;
                let code = match number.strip_prefix('x') {
                    Some(hex) => u32::from_str_radix(hex, 16).ok()?,
                    None => number.parse().ok()?,
                };
                char::from_u32(code)?
            }
        };
        value.push(character);
        rest = &rest[end + 1..];
    }
    value.push_str(rest);
    Some(value)
}

pub fn pseudo_attribute(data: &str, name: &str) -> Option<String> {
    let mut found = None;
    let mut rest = data.trim_start_matches(is_space);
    while !rest.is_empty() {
        let end = rest.find(|character: char| is_space(character) || character == '=')?;
        let key = &rest[..end];
        rest = rest[end..]
            .trim_start_matches(is_space)
            .strip_prefix('=')?
            .trim_start_matches(is_space);
        let quote = rest
            .chars()
            .next()
            .filter(|&quote| quote == '"' || quote == '\'')?;
        let close = rest[1..].find(quote)? + 1;
        let raw = &rest[1..close];
        if key.is_empty() || raw.contains('<') {
            return None;
        }
        let value = unescape(raw)?;
        if key == name {
            found = Some(value);
        }
        rest = &rest[close + 1..];
        if !rest.is_empty() && !rest.starts_with(is_space) {
            return None;
        }
        rest = rest.trim_start_matches(is_space);
    }
    found
}

impl Tree {
    fn is_processing_instruction(&self, node: NodeId, target: &str) -> bool {
        self.node_type(node) == NodeType::ProcessingInstruction
            && self.processing_instruction_target(node) == target
    }

    fn find_markers(&self, scope: NodeId, name: &str) -> Option<(NodeId, Option<NodeId>)> {
        for node in self.descendants(scope) {
            if self.node_type(node) != NodeType::ProcessingInstruction
                || pseudo_attribute(self.data(node), "name").as_deref() != Some(name)
            {
                continue;
            }
            if self.is_processing_instruction(node, "marker") {
                return Some((node, Some(node)));
            }
            if self.is_processing_instruction(node, "start") {
                let mut nesting = 0;
                let mut sibling = self.next_sibling(node);
                while let Some(current) = sibling {
                    if self.is_processing_instruction(current, "start") {
                        nesting += 1;
                    } else if self.is_processing_instruction(current, "end") {
                        if nesting == 0 {
                            return Some((node, Some(current)));
                        }
                        nesting -= 1;
                    }
                    sibling = self.next_sibling(current);
                }
                return Some((node, None));
            }
        }
        None
    }

    pub(crate) fn prepare_patch(&mut self, scope: NodeId, name: &str) -> Option<Patch> {
        if name.is_empty() {
            return None;
        }
        let (start, end) = self.find_markers(scope, name)?;
        let target = self.parent(start)?;
        if end != Some(start) {
            let mut removed = Vec::new();
            let mut current = self.next_sibling(start);
            while let Some(node) = current.filter(|&node| Some(node) != end) {
                removed.push(node);
                current = self.next_sibling(node);
            }
            for node in removed {
                if self.parent(node).is_some() {
                    self.remove(node);
                }
            }
        }
        Some(Patch { target, start, end })
    }
}
