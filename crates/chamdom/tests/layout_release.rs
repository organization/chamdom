use chamdom::{LocalName, NodeId, QualName, Selectors, Tree};
use html5ever::ns;

fn select(tree: &Tree, root: NodeId, selector: &str) -> NodeId {
    let selectors = Selectors::parse(selector).expect("valid selector");
    tree.query_selector(root, &selectors)
        .expect("matching element")
}

fn replace_html(tree: &mut Tree, target: NodeId, html: &str) {
    let fragment = tree.parse_html_fragment(target, html, false);
    tree.replace_all(target, Some(fragment));
}

#[test]
fn layout_survives_replacing_nested_svg_after_layout() {
    let mut tree = Tree::default();
    let doc = tree.parse_html_document(
        r#"<!doctype html><body><div contenteditable="false"><div class="i"><svg><path/></svg><span>E</span></div><div class="h"></div><div class="b"></div></div></body>"#,
        false,
    );
    let host = select(&tree, doc, ".h");
    let icon = select(&tree, doc, ".i");
    let box_el = select(&tree, doc, ".b");

    let before = tree.layout_bounding_rect(box_el);
    assert!(before.is_some());

    replace_html(&mut tree, host, "<div>a</div>");
    replace_html(&mut tree, icon, "<svg><path/></svg><span>Done</span>");

    let after = tree.layout_bounding_rect(box_el);
    assert!(after.is_some());
}

#[test]
fn layout_and_style_handle_recycled_slots_after_nested_replace() {
    let mut tree = Tree::default();
    let doc = tree.parse_html_document(
        r#"<!doctype html><body><div class="i"><div><b></b></div><span>E</span></div><div class="b">text</div></body>"#,
        false,
    );
    let icon = select(&tree, doc, ".i");
    let box_el = select(&tree, doc, ".b");

    assert!(tree.layout_bounding_rect(box_el).is_some());
    assert!(tree.computed_style(box_el).is_some());

    replace_html(&mut tree, icon, "");

    // Allocate fresh elements so freed slots are recycled before querying layout and style.
    let reused = tree.create_element(
        doc,
        QualName::new(None, ns!(html), LocalName::from("span")),
        Vec::new(),
    );
    let fragment = tree.parse_html_fragment(icon, "<section><p>reused</p></section>", false);
    tree.replace_all(icon, Some(fragment));
    let _ = reused;

    let section = select(&tree, icon, "section");
    let paragraph = select(&tree, icon, "p");
    assert!(tree.computed_style(section).is_some());
    assert!(tree.computed_style(paragraph).is_some());
    assert!(tree.layout_bounding_rect(box_el).is_some());
    assert!(tree.layout_bounding_rect(paragraph).is_some());
}

#[test]
fn layout_survives_releasing_snapshotted_element() {
    let mut tree = Tree::default();
    let doc = tree.parse_html_document(
        r#"<!doctype html><head><style>.hot:hover { color: red; }</style></head><body><div class="i"><span class="hot"><b>label</b></span></div><div class="b">ok</div></body>"#,
        false,
    );
    let icon = select(&tree, doc, ".i");
    let hot = select(&tree, doc, ".hot");
    let box_el = select(&tree, doc, ".b");

    assert!(tree.layout_bounding_rect(box_el).is_some());
    assert!(tree.computed_style(hot).is_some());

    // Record a snapshot for `hot` inside PendingRestyle, then remove and release its subtree.
    tree.set_element_state(hot, 1 << 1);
    tree.set_attribute(hot, "data-x", "1")
        .expect("set attribute");
    replace_html(&mut tree, icon, "<em>new</em>");

    let replacement = select(&tree, icon, "em");
    assert!(tree.computed_style(replacement).is_some());
    assert!(tree.layout_bounding_rect(box_el).is_some());
    assert!(tree.layout_bounding_rect(replacement).is_some());
}
