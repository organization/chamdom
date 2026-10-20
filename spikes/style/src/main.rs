mod document;
mod layout;
mod stylo;

use std::time::Instant;

use chamdom::{Atoms, Kind, NodeId, Tree};
use selectors::matching::QuirksMode;
use style::context::{
    RegisteredSpeculativePainter, RegisteredSpeculativePainters, SharedStyleContext,
};
use style::device::Device;
use style::device::servo::FontMetricsProvider;
use style::dom::TElement;
use style::font_metrics::FontMetrics;
use style::global_style_data::GLOBAL_STYLE_DATA;
use style::media_queries::{MediaList, MediaType};
use style::properties::style_structs::Font;
use style::properties::{ComputedValues, LonghandId, PropertyDeclarationId};
use style::queries::values::PrefersColorScheme;
use style::selector_parser::SnapshotMap;
use style::servo::media_features::PointerCapabilities;
use style::servo_arc::Arc;
use style::shared_lock::StylesheetGuards;
use style::stylesheets::{AllowImportRules, DocumentStyleSheet, Origin, Stylesheet, UrlExtraData};
use style::stylist::Stylist;
use style::thread_state::{self, ThreadState};
use style::traversal::DomTraversal;
use style::traversal_flags::TraversalFlags;
use style::values::computed::font::GenericFontFamily;
use style::values::computed::{CSSPixelLength, Length};
use style::values::specified::font::QueryFontMetricsFlags;
use taffy::Size;

use crate::document::Document;
use crate::layout::LayoutTree;
use crate::stylo::{Element, RecalcStyle};

const USER_AGENT_CSS: &str = "html, body, div { display: block } body { margin: 8px }";
const AUTHOR_CSS: &str = "
    body { margin: 0; color: rgb(255, 0, 0) }
    #app { display: flex; width: 300px; height: 50px; padding: 5px }
    .a { flex: 1 }
    .b { width: 100px }
    div:has(> .b) { border-left: 2px solid }
";

#[derive(Debug)]
struct FixedFontMetrics;

impl FontMetricsProvider for FixedFontMetrics {
    fn query_font_metrics(
        &self,
        _: bool,
        _: &Font,
        _: CSSPixelLength,
        _: QueryFontMetricsFlags,
    ) -> FontMetrics {
        FontMetrics::default()
    }

    fn base_size_for_generic(&self, _: GenericFontFamily) -> Length {
        Length::new(16.0)
    }
}

struct NoPainters;

impl RegisteredSpeculativePainters for NoPainters {
    fn get(&self, _: &style::Atom) -> Option<&dyn RegisteredSpeculativePainter> {
        None
    }
}

fn build(atoms: &mut Atoms) -> (Tree, NodeId) {
    let mut tree = Tree::default();
    let document = tree.create_document();
    let mut element = |tree: &mut Tree, parent: NodeId, name: &str, attributes: &[(&str, &str)]| {
        let node = tree.create_element(atoms.intern(name));
        for (name, value) in attributes {
            tree.set_attribute(node, atoms.intern(name), value);
        }
        tree.append_child(parent, node).expect("valid tree");
        node
    };
    let html = element(&mut tree, document, "html", &[]);
    let body = element(&mut tree, html, "body", &[]);
    let app = element(&mut tree, body, "div", &[("id", "app")]);
    let a = element(&mut tree, app, "div", &[("class", "a")]);
    let b = element(&mut tree, app, "div", &[("class", "b")]);
    for (parent, text) in [(a, "A"), (b, "B")] {
        let text = tree.create_text(text);
        tree.append_child(parent, text).expect("valid tree");
    }
    (tree, document)
}

fn stylesheet(document: &Document, css: &str, origin: Origin) -> DocumentStyleSheet {
    let url = UrlExtraData::from(url::Url::parse("about:blank").expect("valid url"));
    let media = Arc::new(document.lock.wrap(MediaList::empty()));
    DocumentStyleSheet(Arc::new(Stylesheet::from_str(
        css,
        url,
        origin,
        media,
        document.lock.clone(),
        None,
        None,
        QuirksMode::NoQuirks,
        AllowImportRules::No,
    )))
}

fn device() -> Device {
    let size = euclid::Size2D::new(800.0, 600.0);
    Device::new(
        MediaType::screen(),
        QuirksMode::NoQuirks,
        size,
        euclid::Size2D::new(800.0, 600.0),
        euclid::Scale::new(1.0),
        Box::new(FixedFontMetrics),
        ComputedValues::initial_values_with_font_override(Font::initial_values()),
        PrefersColorScheme::Light,
        PointerCapabilities::empty(),
        PointerCapabilities::empty(),
    )
}

fn resolve(document: &Document) -> std::time::Duration {
    style_config::set_pref!("layout.css.has-selector.enabled", true);
    let start = Instant::now();
    thread_state::enter(ThreadState::LAYOUT);
    let mut stylist = Stylist::new(device(), QuirksMode::NoQuirks);
    let guard = document.lock.read();
    stylist.append_stylesheet(
        stylesheet(document, USER_AGENT_CSS, Origin::UserAgent),
        &guard,
    );
    stylist.append_stylesheet(stylesheet(document, AUTHOR_CSS, Origin::Author), &guard);
    let guards = StylesheetGuards::same(&guard);
    let root = Element::of(document, document.document_element()).expect("html element");
    let snapshots = SnapshotMap::new();
    stylist.flush(&guards).process_style(root, Some(&snapshots));
    let context = SharedStyleContext {
        traversal_flags: TraversalFlags::empty(),
        stylist: &stylist,
        options: GLOBAL_STYLE_DATA.options.clone(),
        guards,
        visited_styles_enabled: false,
        animations: style::animation::DocumentAnimationSet::default(),
        current_time_for_animations: 0.0,
        snapshot_map: &snapshots,
        registered_speculative_painters: &NoPainters,
    };
    let token = RecalcStyle::pre_traverse(root, &context);
    if token.should_traverse() {
        style::driver::traverse_dom(&RecalcStyle::new(context), token, None);
    }
    thread_state::exit(ThreadState::LAYOUT);
    start.elapsed()
}

fn computed(element: Element<'_>, property: LonghandId) -> String {
    element
        .borrow_data()
        .expect("styled")
        .styles
        .primary()
        .computed_value_to_string(PropertyDeclarationId::Longhand(property))
}

fn main() {
    let mut atoms = Atoms::default();
    let (tree, root) = build(&mut atoms);
    let document = Document::new(tree, root, &atoms);
    let style_time = resolve(&document);
    let start = Instant::now();
    let layout = LayoutTree::compute(
        &document,
        Size {
            width: 800.0,
            height: 600.0,
        },
    );
    let layout_time = start.elapsed();

    for node in document
        .tree
        .descendants(root)
        .filter(|&node| document.tree.kind(node) == Kind::Element)
    {
        let element = Element::of(&document, node).expect("element");
        let info = document.element(node).expect("element");
        let box_ = layout.layout(node);
        println!(
            "<{}{}> display={} width={} color={} border-left-width={} | box x={} y={} w={} h={}",
            info.name,
            info.id
                .as_ref()
                .map(|id| format!("#{id}"))
                .unwrap_or_default()
                + &info
                    .classes
                    .iter()
                    .fold(String::new(), |selector, class| selector + "." + class),
            computed(element, LonghandId::Display),
            computed(element, LonghandId::Width),
            computed(element, LonghandId::Color),
            computed(element, LonghandId::BorderLeftWidth),
            box_.location.x,
            box_.location.y,
            box_.size.width,
            box_.size.height,
        );
    }
    println!("style: {style_time:?}, layout: {layout_time:?}");
}
