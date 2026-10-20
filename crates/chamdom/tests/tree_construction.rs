use std::collections::BTreeSet;
use std::fmt::Write;
use std::fs;
use std::path::Path;

use chamdom::{LocalName, Namespace, NodeId, NodeType, QualName, Tree};
use html5ever::ns;

const RESOURCES: &str = "../../third_party/wpt/html/syntax/parsing/resources";
const EXPECTED_FAILURES: &str = "tests/tree_construction.expected-failures";

struct Case {
    data: String,
    fragment: Option<String>,
    scripting: Option<bool>,
    document: String,
}

fn section<'a>(test: &'a str, marker: &str) -> Option<&'a str> {
    let start = test
        .find(&format!("\n{marker}\n"))
        .map(|index| index + marker.len() + 1)?;
    let rest = &test[start..];
    let end = [
        "\n#errors\n",
        "\n#new-errors\n",
        "\n#document-fragment\n",
        "\n#script-off\n",
        "\n#script-on\n",
        "\n#document\n",
    ]
    .iter()
    .filter_map(|next| rest.find(next))
    .min()
    .unwrap_or(rest.len());
    Some(rest[..end].strip_prefix('\n').unwrap_or_default())
}

fn cases(contents: &str) -> Vec<Case> {
    let mut starts: Vec<usize> = ["\n\n#data\n", "\n\n#description\n"]
        .iter()
        .flat_map(|marker| contents.match_indices(marker).map(|(index, _)| index + 1))
        .collect();
    starts.push(0);
    starts.sort_unstable();
    starts.push(contents.len());
    starts
        .windows(2)
        .map(|range| format!("\n{}", &contents[range[0]..range[1]]))
        .filter_map(|test| {
            let data = section(&test, "#data")?.to_owned();
            let document_start = test.find("\n#document\n")? + "\n#document\n".len();
            Some(Case {
                data,
                fragment: section(&test, "#document-fragment").map(str::to_owned),
                scripting: if test.contains("\n#script-on\n") {
                    Some(true)
                } else if test.contains("\n#script-off\n") {
                    Some(false)
                } else {
                    None
                },
                document: test[document_start..].trim_end_matches('\n').to_owned(),
            })
        })
        .collect()
}

fn designator(namespace: &Namespace) -> &'static str {
    match *namespace {
        ns!(svg) => "svg ",
        ns!(mathml) => "math ",
        ns!(xlink) => "xlink ",
        ns!(xml) => "xml ",
        ns!(xmlns) => "xmlns ",
        _ => "",
    }
}

fn dump(tree: &Tree, parent: NodeId, depth: usize, out: &mut String) {
    for child in tree.children(parent) {
        let indent = "  ".repeat(depth);
        match tree.node_type(child) {
            NodeType::Element => {
                let name = tree.qualified_name(child);
                writeln!(out, "| {indent}<{}{}>", designator(&name.ns), name.local).unwrap();
                let mut attributes: Vec<(String, &str)> = tree
                    .attributes(child)
                    .iter()
                    .map(|attribute| {
                        (
                            format!("{}{}", designator(&attribute.name.ns), attribute.name.local),
                            attribute.value.as_str(),
                        )
                    })
                    .collect();
                attributes.sort_by(|a, b| a.0.encode_utf16().cmp(b.0.encode_utf16()));
                for (name, value) in attributes {
                    writeln!(out, "| {indent}  {name}=\"{value}\"").unwrap();
                }
                if let Some(contents) = tree
                    .element(child)
                    .and_then(chamdom::ElementRecord::template_contents)
                {
                    writeln!(out, "| {indent}  content").unwrap();
                    dump(tree, contents, depth + 2, out);
                } else {
                    dump(tree, child, depth + 1, out);
                }
            }
            NodeType::Text | NodeType::CDataSection => {
                writeln!(out, "| {indent}\"{}\"", tree.data(child)).unwrap();
            }
            NodeType::Comment => writeln!(out, "| {indent}<!-- {} -->", tree.data(child)).unwrap(),
            NodeType::ProcessingInstruction => {
                writeln!(
                    out,
                    "| {indent}<?{} {}?>",
                    tree.processing_instruction_target(child),
                    tree.data(child)
                )
                .unwrap();
            }
            NodeType::DocumentType => {
                let doctype = tree.doctype(child);
                if doctype.public_id.is_empty() && doctype.system_id.is_empty() {
                    writeln!(out, "| {indent}<!DOCTYPE {}>", doctype.name).unwrap();
                } else {
                    writeln!(
                        out,
                        "| {indent}<!DOCTYPE {} \"{}\" \"{}\">",
                        doctype.name, doctype.public_id, doctype.system_id
                    )
                    .unwrap();
                }
            }
            NodeType::Document | NodeType::DocumentFragment => dump(tree, child, depth, out),
        }
    }
}

fn run(case: &Case, scripting: bool) -> String {
    let mut tree = Tree::default();
    let root = match &case.fragment {
        Some(context) => {
            let (namespace, local) = match context.split_once(' ') {
                Some(("svg", local)) => (ns!(svg), local),
                Some(("math", local)) => (ns!(mathml), local),
                _ => (ns!(html), context.as_str()),
            };
            let document = tree.create_document(false);
            let element = tree.create_element(
                document,
                QualName::new(None, namespace, LocalName::from(local)),
                Vec::new(),
            );
            tree.parse_html_fragment(element, &case.data, scripting)
        }
        None => tree.parse_html_document(&case.data, scripting),
    };
    let mut out = String::new();
    dump(&tree, root, 0, &mut out);
    out.trim_end_matches('\n').to_owned()
}

#[test]
fn tree_construction() {
    let resources = Path::new(RESOURCES);
    assert!(
        resources.is_dir(),
        "run scripts/fetch-wpt.sh to download the web-platform-tests checkout"
    );
    let expected: BTreeSet<String> = fs::read_to_string(EXPECTED_FAILURES)
        .unwrap_or_default()
        .lines()
        .filter(|line| !line.is_empty())
        .map(str::to_owned)
        .collect();
    let mut files: Vec<_> = fs::read_dir(resources)
        .unwrap()
        .map(|entry| entry.unwrap().path())
        .filter(|path| path.extension().is_some_and(|extension| extension == "dat"))
        .collect();
    files.sort();
    let mut failures = BTreeSet::new();
    let mut total = 0;
    for file in files {
        let name = file.file_name().unwrap().to_string_lossy().into_owned();
        for (index, case) in cases(&fs::read_to_string(&file).unwrap())
            .iter()
            .enumerate()
        {
            for scripting in case
                .scripting
                .map_or_else(|| vec![false, true], |scripting| vec![scripting])
            {
                total += 1;
                if run(case, scripting) != case.document {
                    failures.insert(format!(
                        "{name}:{index}:{}",
                        if scripting { "script-on" } else { "script-off" }
                    ));
                }
            }
        }
    }
    let unexpected: Vec<_> = failures.difference(&expected).collect();
    let fixed: Vec<_> = expected.difference(&failures).collect();
    println!(
        "{} of {total} tree construction runs pass",
        total - failures.len()
    );
    assert!(
        unexpected.is_empty() && fixed.is_empty(),
        "new failures: {unexpected:#?}\nnow passing: {fixed:#?}"
    );
}
