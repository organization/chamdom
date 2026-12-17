use std::borrow::Cow;
use std::cell::RefCell;
use std::collections::{HashMap, HashSet};

use cssparser::ToCss as _;
use cssparser::{BasicParseErrorKind, Delimiter, ParseErrorKind, Parser, SourceLocation, Token};
use html5ever::{local_name, ns};
use selectors::SelectorList;
use selectors::matching::QuirksMode as SelectorQuirksMode;
use selectors::parser::{ParseRelative, SelectorParseErrorKind};
use style::counter_style::{
    CounterStyleRule, DescriptorId as CounterStyleDescriptorId, parse_counter_style_name_definition,
};
use style::custom_properties::AttrTaint;
use style::dom::AttributeTracker;
use style::error_reporting::{ContextualParseError, ParseErrorReporter};
use style::font_face::{FontFaceRule, parse_font_face_block};
use style::media_queries::MediaList;
use style::parser::Parse;
use style::parser::ParserContext;
use style::properties::font_face::DescriptorId;
use style::properties::{PropertyDeclarationBlock, parse_style_attribute};
use style::queries::{FeatureType, QueryCondition};
use style::selector_parser::SelectorParser;
use style::servo_arc::Arc;
use style::shared_lock::{Locked, SharedRwLock, SharedRwLockReadGuard, ToCssWithGuard};
use style::stylesheets::container_rule::ContainerCondition;
use style::stylesheets::font_feature_values_rule::FFVDeclaration;
use style::stylesheets::import_rule::{ImportLayer, ImportSheet, ImportSupportsCondition};
use style::stylesheets::keyframes_rule::{Keyframe, KeyframeSelectors};
use style::stylesheets::scope_rule::ScopeBounds;
use style::stylesheets::{
    AllowImportRules, CssRule, CssRuleType, CssRuleTypes, CssRules, CustomMediaCondition,
    CustomMediaEvaluator, DocumentStyleSheet, ImportRule, Origin, RulesMutateError, Stylesheet,
    StylesheetLoader,
};
use style::stylesheets::{KeyframesRule, PageRule, PageSelectors, UrlExtraData};
use style::values::computed::{Context, ToComputedValue};
use style::values::specified::Length;
use style::values::{CssUrl, KeyframesName};
use style_traits::{ParseError, ParsingMode, StyleParseErrorKind, ToCss};

use crate::select::URL_DATA;
use crate::styling::{DEFAULT_VIEWPORT, make_device};
use crate::tree::{DomError, Header, NodeId, NodeType, QuirksMode, Tree, forget};

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum SourceFit {
    Contain,
    Cover,
}

#[derive(Clone, Copy, Debug, PartialEq)]
pub struct SourceSize {
    pub width: f32,
    pub height: Option<f32>,
    pub fit: Option<SourceFit>,
}

pub(crate) struct ImportRecord {
    sheet: u32,
    parent: u32,
    child: u32,
    url: String,
    rule: Arc<Locked<ImportRule>>,
    failed: bool,
}

pub struct ImportInfo {
    pub href: String,
    pub media: String,
    pub layer: Option<String>,
    pub supports: Option<String>,
    pub sheet: u32,
    pub failed: bool,
}

pub struct PendingImport {
    pub id: u32,
    pub url: String,
    pub sheet: u32,
    pub parent: u32,
}

type ImportRequests = Vec<(String, Arc<Locked<ImportRule>>)>;

#[derive(Default)]
pub struct StyleBlockUpdate {
    pub source: String,
    pub errors: Vec<String>,
    pub imports: Vec<String>,
}

#[derive(Default)]
pub(crate) struct ErrorCollector(RefCell<Vec<String>>);

impl ParseErrorReporter for ErrorCollector {
    fn report_error(
        &self,
        _url: &UrlExtraData,
        location: SourceLocation,
        error: ContextualParseError,
    ) {
        if !breaks_syntax(&error) {
            return;
        }
        self.0.borrow_mut().push(format!(
            "{}:{}: {error}",
            location.line + 1,
            location.column
        ));
    }
}

const CSS_AT_RULES: [&str; 45] = [
    "annotation",
    "bottom-center",
    "bottom-left",
    "bottom-left-corner",
    "bottom-right",
    "bottom-right-corner",
    "character-variant",
    "charset",
    "color-profile",
    "container",
    "counter-style",
    "custom-media",
    "document",
    "font-face",
    "font-feature-values",
    "font-palette-values",
    "function",
    "historical-forms",
    "import",
    "keyframes",
    "layer",
    "left-bottom",
    "left-middle",
    "left-top",
    "media",
    "namespace",
    "ornaments",
    "page",
    "position-try",
    "property",
    "right-bottom",
    "right-middle",
    "right-top",
    "scope",
    "starting-style",
    "styleset",
    "stylistic",
    "supports",
    "swash",
    "top-center",
    "top-left",
    "top-left-corner",
    "top-right",
    "top-right-corner",
    "view-transition",
];

fn breaks_syntax(error: &ContextualParseError) -> bool {
    let (ContextualParseError::InvalidRule(slice, error)
    | ContextualParseError::UnsupportedRule(slice, error)) = error
    else {
        return false;
    };
    match &error.kind {
        ParseErrorKind::Basic(BasicParseErrorKind::AtRuleInvalid) => {
            let name = slice
                .trim_start()
                .trim_start_matches('@')
                .split(|c: char| !(c.is_alphanumeric() || c == '-' || c == '_'))
                .next()
                .unwrap_or_default();
            !name.starts_with('-')
                && !CSS_AT_RULES
                    .iter()
                    .any(|known| known.eq_ignore_ascii_case(name))
        }
        ParseErrorKind::Custom(StyleParseErrorKind::SelectorError(
            SelectorParseErrorKind::UnexpectedIdent
            | SelectorParseErrorKind::UnsupportedPseudoClassOrElement,
        )) => false,
        ParseErrorKind::Custom(StyleParseErrorKind::SelectorError(
            SelectorParseErrorKind::EmptySelector,
        )) => !matches!(
            Parser::new(slice).next(),
            Ok(Token::CurlyBracketBlock) | Err(_)
        ),
        _ => true,
    }
}

fn specified_url(url: &CssUrl) -> String {
    let css = url.to_css_string();
    let inner = css
        .strip_prefix("url(")
        .and_then(|rest| rest.strip_suffix(')'))
        .unwrap_or_default();
    Parser::new(inner)
        .expect_string()
        .map(ToString::to_string)
        .unwrap_or_default()
}

struct ImportCollector {
    quirks: SelectorQuirksMode,
    requests: RefCell<ImportRequests>,
}

impl ImportCollector {
    const fn new(quirks: SelectorQuirksMode) -> Self {
        Self {
            quirks,
            requests: RefCell::new(Vec::new()),
        }
    }
}

impl StylesheetLoader for ImportCollector {
    fn request_stylesheet(
        &self,
        url: CssUrl,
        location: SourceLocation,
        lock: &SharedRwLock,
        media: Arc<Locked<MediaList>>,
        supports: Option<ImportSupportsCondition>,
        layer: ImportLayer,
        scope: Option<ScopeBounds>,
    ) -> Arc<Locked<ImportRule>> {
        let refused = supports
            .as_ref()
            .is_some_and(|condition| !condition.enabled);
        let href = specified_url(&url);
        let stylesheet = if refused {
            ImportSheet::Refused
        } else {
            ImportSheet::Sheet(Arc::new(Stylesheet::from_str(
                "",
                url.url()
                    .map_or_else(|| URL_DATA.clone(), |url| UrlExtraData(url.clone())),
                Origin::Author,
                media,
                lock.clone(),
                None,
                None,
                self.quirks,
                AllowImportRules::Yes,
            )))
        };
        let rule = Arc::new(lock.wrap(ImportRule {
            url,
            stylesheet,
            supports,
            layer,
            scope,
            source_location: location,
        }));
        if !refused {
            self.requests.borrow_mut().push((href, rule.clone()));
        }
        rule
    }
}

pub(crate) struct SheetRecord {
    pub(crate) document: NodeId,
    pub(crate) owner: Option<NodeId>,
    pub(crate) source: String,
    pub(crate) media: Option<String>,
    pub(crate) sheet: DocumentStyleSheet,
    wrappers: u32,
    rules: HashMap<u32, RuleEntry>,
    rule_ids: HashMap<usize, u32>,
}

impl SheetRecord {
    fn new(
        document: NodeId,
        owner: Option<NodeId>,
        source: String,
        media: Option<String>,
        sheet: DocumentStyleSheet,
    ) -> Self {
        Self {
            document,
            owner,
            source,
            media,
            sheet,
            wrappers: 0,
            rules: HashMap::new(),
            rule_ids: HashMap::new(),
        }
    }

    fn rule_id(&mut self, entry: RuleEntry, next: &mut u32) -> u32 {
        *self.rule_ids.entry(entry.key()).or_insert_with(|| {
            *next += 1;
            self.rules.insert(*next, entry);
            *next
        })
    }

    fn forget_rules(&mut self) {
        self.rules.clear();
        self.rule_ids.clear();
    }
}

#[derive(Clone)]
enum RuleEntry {
    Rule(CssRule),
    Keyframe(Arc<Locked<Keyframe>>),
}

impl RuleEntry {
    fn key(&self) -> usize {
        match self {
            Self::Rule(rule) => rule_key(rule),
            Self::Keyframe(keyframe) => keyframe.heap_ptr() as usize,
        }
    }
}

const fn quirks(mode: QuirksMode) -> SelectorQuirksMode {
    match mode {
        QuirksMode::NoQuirks => SelectorQuirksMode::NoQuirks,
        QuirksMode::LimitedQuirks => SelectorQuirksMode::LimitedQuirks,
        QuirksMode::Quirks => SelectorQuirksMode::Quirks,
    }
}

fn rule_key(rule: &CssRule) -> usize {
    let pointer = match rule {
        CssRule::Style(rule) => rule.heap_ptr(),
        CssRule::Namespace(rule) => rule.heap_ptr(),
        CssRule::Import(rule) => rule.heap_ptr(),
        CssRule::Media(rule) => rule.heap_ptr(),
        CssRule::CustomMedia(rule) => rule.heap_ptr(),
        CssRule::Container(rule) => rule.heap_ptr(),
        CssRule::FontFace(rule) => rule.heap_ptr(),
        CssRule::FontFeatureValues(rule) => rule.heap_ptr(),
        CssRule::FontPaletteValues(rule) => rule.heap_ptr(),
        CssRule::CounterStyle(rule) => rule.heap_ptr(),
        CssRule::Keyframes(rule) => rule.heap_ptr(),
        CssRule::Margin(rule) => rule.heap_ptr(),
        CssRule::Supports(rule) => rule.heap_ptr(),
        CssRule::Page(rule) => rule.heap_ptr(),
        CssRule::Property(rule) => rule.heap_ptr(),
        CssRule::Document(rule) => rule.heap_ptr(),
        CssRule::LayerBlock(rule) => rule.heap_ptr(),
        CssRule::LayerStatement(rule) => rule.heap_ptr(),
        CssRule::Scope(rule) => rule.heap_ptr(),
        CssRule::StartingStyle(rule) => rule.heap_ptr(),
        CssRule::AppearanceBase(rule) => rule.heap_ptr(),
        CssRule::PositionTry(rule) => rule.heap_ptr(),
        CssRule::NestedDeclarations(rule) => rule.heap_ptr(),
        CssRule::ViewTransition(rule) => rule.heap_ptr(),
    };
    pointer as usize
}

fn child_rules(rule: &CssRule, guard: &SharedRwLockReadGuard) -> Option<Arc<Locked<CssRules>>> {
    match rule {
        CssRule::Media(rule) => Some(rule.rules.clone()),
        CssRule::Supports(rule) => Some(rule.rules.clone()),
        CssRule::Container(rule) => Some(rule.rules.clone()),
        CssRule::LayerBlock(rule) => Some(rule.rules.clone()),
        CssRule::Scope(rule) => Some(rule.rules.clone()),
        CssRule::StartingStyle(rule) => Some(rule.rules.clone()),
        CssRule::Document(rule) => Some(rule.rules.clone()),
        CssRule::AppearanceBase(rule) => Some(rule.rules.clone()),
        CssRule::Page(rule) => Some(rule.read_with(guard).rules.clone()),
        CssRule::Style(rule) => rule.read_with(guard).rules.clone(),
        _ => None,
    }
}

type Nesting = (CssRuleTypes, Option<CssRuleType>);

fn nested(context: Nesting, rule_type: CssRuleType) -> Nesting {
    let (mut types, relative) = context;
    types.insert(rule_type);
    let relative = if matches!(rule_type, CssRuleType::Style | CssRuleType::Scope) {
        Some(rule_type)
    } else {
        relative
    };
    (types, relative)
}

fn enclosing_nesting(
    rules: &Locked<CssRules>,
    guard: &SharedRwLockReadGuard,
    key: usize,
    context: Nesting,
) -> Option<Nesting> {
    for rule in &rules.read_with(guard).0 {
        if rule_key(rule) == key {
            return Some(context);
        }
        if let Some(children) = child_rules(rule, guard)
            && let Some(found) =
                enclosing_nesting(&children, guard, key, nested(context, rule.rule_type()))
        {
            return Some(found);
        }
    }
    None
}

const KEYFRAME_RULE: u32 = 8;

const fn mutate_error(error: &RulesMutateError) -> DomError {
    match *error {
        RulesMutateError::Syntax => DomError::Syntax,
        RulesMutateError::IndexSize => DomError::IndexSize,
        RulesMutateError::HierarchyRequest => DomError::HierarchyRequest,
        RulesMutateError::InvalidState => DomError::InvalidState,
    }
}

fn parse_media(text: &str, mode: QuirksMode) -> MediaList {
    let context = ParserContext::new(
        Origin::Author,
        &URL_DATA,
        Some(CssRuleType::Media),
        ParsingMode::DEFAULT,
        quirks(mode),
        Cow::default(),
        None,
        None,
        AttrTaint::default(),
    );
    let mut context = context;
    MediaList::parse(&mut context, &mut Parser::new(text))
}

pub(crate) fn parse_container_query(
    text: &str,
    mode: QuirksMode,
) -> Option<Vec<ContainerCondition>> {
    let context = ParserContext::new(
        Origin::Author,
        &URL_DATA,
        Some(CssRuleType::Container),
        ParsingMode::DEFAULT,
        quirks(mode),
        Cow::default(),
        None,
        None,
        AttrTaint::default(),
    );
    Parser::new(text)
        .parse_entirely(|input| {
            input.parse_comma_separated(|input| ContainerCondition::parse(&context, input))
        })
        .ok()
}

impl Tree {
    pub fn container_query_text(&self, document: NodeId, query: &str) -> String {
        parse_container_query(query, self.document(document).quirks_mode).map_or_else(
            String::new,
            |conditions| {
                conditions
                    .iter()
                    .map(ToCss::to_css_string)
                    .collect::<Vec<_>>()
                    .join(", ")
            },
        )
    }

    pub fn media_text(&self, document: NodeId, query: &str) -> String {
        parse_media(query, self.document(document).quirks_mode).to_css_string()
    }

    pub fn source_size(&self, document: NodeId, sizes: &str) -> SourceSize {
        let record = self.document(document);
        let viewport = record.viewport.unwrap_or(DEFAULT_VIEWPORT);
        let mode = quirks(record.quirks_mode);
        let device = make_device(record);
        let context = ParserContext::new(
            Origin::Author,
            &URL_DATA,
            Some(CssRuleType::Style),
            ParsingMode::DEFAULT,
            mode,
            Cow::default(),
            None,
            None,
            AttrTaint::default(),
        );
        let value = |input: &mut Parser| -> Result<_, ParseError> {
            let fit = input
                .try_parse(|input| {
                    input
                        .expect_ident_matching("contain")
                        .map(|()| SourceFit::Contain)
                })
                .or_else(|_| {
                    input.try_parse(|input| {
                        input
                            .expect_ident_matching("cover")
                            .map(|()| SourceFit::Cover)
                    })
                })
                .ok();
            let width = Length::parse_non_negative(&context, input)?;
            let height = match fit {
                Some(_) => Some(Length::parse_non_negative(&context, input)?),
                None => None,
            };
            Ok((fit, width, height))
        };
        let mut input = Parser::new(sizes);
        Context::for_media_query_evaluation(&device, mode, |computed| {
            loop {
                let size = input.parse_until_before(Delimiter::Comma, |input| {
                    let conditional = input.try_parse(|input| {
                        let condition = QueryCondition::parse(&context, input, FeatureType::Media)?;
                        Ok((Some(condition), value(input)?))
                    });
                    conditional.or_else(|_: ParseError| Ok((None, value(input)?)))
                });
                if let Ok((condition, (fit, width, height))) = size {
                    let width = width.to_computed_value(computed).px();
                    let height = height.map(|height| height.to_computed_value(computed).px());
                    let matches = condition.is_none_or(|condition| {
                        condition
                            .matches(
                                computed,
                                &mut CustomMediaEvaluator::none(),
                                &mut AttributeTracker::new_dummy(),
                            )
                            .to_bool(false)
                    });
                    if matches && width >= 0.0 && height.is_none_or(|height| height >= 0.0) {
                        return SourceSize { width, height, fit };
                    }
                }
                if input.next().is_err() {
                    return SourceSize {
                        width: viewport.0,
                        height: None,
                        fit: None,
                    };
                }
            }
        })
    }

    pub fn match_media(&self, document: NodeId, query: &str) -> bool {
        let record = self.document(document);
        let device = make_device(record);
        parse_media(query, record.quirks_mode).evaluate(
            &device,
            quirks(record.quirks_mode),
            &mut CustomMediaEvaluator::none(),
        )
    }

    fn parse_sheet(
        &self,
        document: NodeId,
        source: &str,
        media: Option<&str>,
        imports: bool,
        errors: Option<&ErrorCollector>,
        base: UrlExtraData,
    ) -> (DocumentStyleSheet, ImportRequests) {
        let mode = self.document(document).quirks_mode;
        let lock = &self.store.style_lock;
        let media = media.map_or_else(MediaList::empty, |media| parse_media(media, mode));
        let collector = ImportCollector::new(quirks(mode));
        let sheet = DocumentStyleSheet(
            Arc::new(Stylesheet::from_str(
                source,
                base,
                Origin::Author,
                Arc::new(lock.wrap(media)),
                lock.clone(),
                imports.then_some(&collector as &dyn StylesheetLoader),
                errors.map(|errors| errors as &dyn ParseErrorReporter),
                quirks(mode),
                AllowImportRules::Yes,
            )),
            None,
        );
        (sheet, collector.requests.into_inner())
    }

    fn register_imports(&mut self, sheet: u32, parent: u32, requests: ImportRequests) {
        let Some(document) = self.sheet(sheet).map(|record| record.document) else {
            return;
        };
        for (url, rule) in requests {
            let child = match &rule.read_with(&self.store.style_lock.read()).stylesheet {
                ImportSheet::Sheet(child) => Some(child.clone()),
                _ => None,
            };
            let child = child.map_or(0, |child| {
                self.add_sheet(SheetRecord::new(
                    document,
                    None,
                    String::new(),
                    None,
                    DocumentStyleSheet(child, None),
                ))
            });
            self.next_import += 1;
            self.imports.insert(
                self.next_import,
                ImportRecord {
                    sheet,
                    parent,
                    child,
                    url,
                    rule,
                    failed: false,
                },
            );
            self.pending_imports.push(self.next_import);
        }
    }

    pub fn take_imports(&mut self, document: NodeId) -> Vec<PendingImport> {
        self.prepare_styles(document);
        let (mine, rest): (Vec<u32>, Vec<u32>) = std::mem::take(&mut self.pending_imports)
            .into_iter()
            .filter(|id| self.imports.contains_key(id))
            .partition(|id| {
                self.sheet(self.imports[id].sheet)
                    .is_some_and(|sheet| sheet.document == document)
            });
        self.pending_imports = rest;
        mine.into_iter()
            .map(|id| {
                let record = &self.imports[&id];
                PendingImport {
                    id,
                    url: record.url.clone(),
                    sheet: record.sheet,
                    parent: record.parent,
                }
            })
            .collect()
    }

    pub fn resolve_import(&mut self, id: u32, text: Option<&str>) -> Vec<String> {
        let Some(record) = self.imports.get_mut(&id) else {
            return Vec::new();
        };
        record.failed = text.is_none();
        let rule = record.rule.clone();
        let Some(text) = text else {
            return Vec::new();
        };
        let sheet = record.sheet;
        let child_handle = record.child;
        let Some(document) = self.sheet(sheet).map(|record| record.document) else {
            return Vec::new();
        };
        let mode = self.document(document).quirks_mode;
        let lock = self.store.style_lock.clone();
        let target = match &rule.read_with(&lock.read()).stylesheet {
            ImportSheet::Sheet(child) => child.clone(),
            _ => return Vec::new(),
        };
        let collector = ImportCollector::new(quirks(mode));
        let errors = ErrorCollector::default();
        let base = target.contents.read_with(&lock.read()).url_data.clone();
        let parsed = Stylesheet::from_str(
            text,
            base,
            Origin::Author,
            target.media.clone(),
            lock.clone(),
            Some(&collector),
            Some(&errors),
            quirks(mode),
            AllowImportRules::Yes,
        );
        let contents = parsed.contents.read_with(&lock.read()).clone();
        *target.contents.write_with(&mut lock.write()) = contents;
        if let Some(record) = self.sheets.get_mut(&child_handle) {
            text.clone_into(&mut record.source);
        }
        self.register_imports(child_handle, id, collector.requests.into_inner());
        self.touch_sheets(document);
        errors.0.into_inner()
    }

    fn touch_sheets(&mut self, document: NodeId) {
        self.sheets_version = self.sheets_version.wrapping_add(1);
        self.store.bump_sheets_version(document);
        self.animations.forget_frames();
    }

    fn touch_sheet(&mut self, handle: u32) {
        if let Some(document) = self.sheet(handle).map(|record| record.document) {
            self.touch_sheets(document);
        }
    }

    fn add_sheet(&mut self, record: SheetRecord) -> u32 {
        let document = record.document;
        self.next_sheet += 1;
        let handle = self.next_sheet;
        self.sheets.insert(handle, record);
        self.touch_sheets(document);
        handle
    }

    fn sheet_base(&self, handle: u32) -> UrlExtraData {
        self.sheet(handle).map_or_else(
            || URL_DATA.clone(),
            |record| {
                record
                    .sheet
                    .0
                    .contents
                    .read_with(&self.store.style_lock.read())
                    .url_data
                    .clone()
            },
        )
    }

    pub fn set_document_base(&mut self, document: NodeId, fallback: &str, base: Option<&str>) {
        let parse = |url: &str| url::Url::parse(url).ok().map(UrlExtraData::from);
        let record = self.store.document_mut(document);
        record.fallback_base = parse(fallback);
        record.base_override = base.and_then(parse);
        record.base_cache.take();
    }

    pub(crate) fn document_base(&self, document: NodeId) -> UrlExtraData {
        let key = self.store.header_value(Header::BaseVersion);
        let record = self.document(document);
        if let Some((cached, base)) = &*record.base_cache.borrow()
            && *cached == key
        {
            return base.clone();
        }
        let fallback = record
            .fallback_base
            .clone()
            .unwrap_or_else(|| URL_DATA.clone());
        let href = self.descendants(document).find_map(|node| {
            let element = self.element(node)?;
            (element.name.ns == ns!(html) && element.name.local == local_name!("base"))
                .then(|| element.attribute(&ns!(), &local_name!("href")))
                .flatten()
        });
        let base = match href {
            Some(href) => fallback
                .0
                .join(href)
                .ok()
                .filter(|url| !matches!(url.scheme(), "data" | "javascript"))
                .map_or(fallback, UrlExtraData::from),
            None => record.base_override.clone().unwrap_or(fallback),
        };
        *record.base_cache.borrow_mut() = Some((key, base.clone()));
        base
    }

    pub(crate) fn sheet(&self, handle: u32) -> Option<&SheetRecord> {
        self.sheets.get(&handle)
    }

    fn owners(&self, root: NodeId) -> Vec<(NodeId, String, Option<String>)> {
        self.descendants(root)
            .filter_map(|node| {
                self.owner_source(node)
                    .map(|(source, media)| (node, source, media))
            })
            .collect()
    }

    fn owner_source(&self, node: NodeId) -> Option<(String, Option<String>)> {
        let element = self.element(node)?;
        let media = element
            .attribute(&ns!(), &local_name!("media"))
            .map(str::to_owned);
        if element.name.local == local_name!("style")
            && (element.name.ns == ns!(html) || element.name.ns == ns!(svg))
        {
            let kind = element.attribute(&ns!(), &local_name!("type"));
            if kind.is_some_and(|kind| !kind.is_empty() && !kind.eq_ignore_ascii_case("text/css")) {
                return None;
            }
            let source = self
                .children(node)
                .filter(|&child| {
                    matches!(
                        self.node_type(child),
                        NodeType::Text | NodeType::CDataSection
                    )
                })
                .map(|child| self.data(child))
                .collect();
            return Some((source, media));
        }
        if element.name.ns == ns!(html) && element.name.local == local_name!("link") {
            return self
                .link_sources
                .get(&node)
                .map(|(source, _)| (source.clone(), media));
        }
        None
    }

    fn owner_sheet_current(
        &self,
        owner: NodeId,
        source: &str,
        media: Option<&str>,
        document: NodeId,
    ) -> Option<u32> {
        self.owner_sheets.get(&owner).copied().filter(|&handle| {
            self.sheet(handle).is_some_and(|record| {
                record.source == source
                    && record.media.as_deref() == media
                    && record.document == document
            })
        })
    }

    fn install_owner_sheet(
        &mut self,
        document: NodeId,
        owner: NodeId,
        source: &str,
        media: Option<&str>,
        errors: Option<&ErrorCollector>,
    ) -> u32 {
        if let Some(old) = self.owner_sheets.get(&owner).copied() {
            self.detach_sheet(old);
        }
        let base = match self.link_sources.get(&owner) {
            Some((_, Some(url))) => url.clone(),
            _ => self.document_base(document),
        };
        let (sheet, requests) = self.parse_sheet(document, source, media, true, errors, base);
        if self.starts_disabled(document, owner) {
            sheet.0.set_disabled(true);
        }
        let handle = self.add_sheet(SheetRecord::new(
            document,
            Some(owner),
            source.to_owned(),
            media.map(str::to_owned),
            sheet,
        ));
        self.register_imports(handle, 0, requests);
        self.owner_sheets.insert(owner, handle);
        handle
    }

    fn starts_disabled(&mut self, document: NodeId, owner: NodeId) -> bool {
        let Some(element) = self.element(owner) else {
            return false;
        };
        let Some(title) = element
            .attribute(&ns!(), &local_name!("title"))
            .filter(|title| !title.is_empty())
            .map(str::to_owned)
        else {
            return false;
        };
        let alternate = element.name.local == local_name!("link")
            && element
                .attribute(&ns!(), &local_name!("rel"))
                .is_some_and(|rel| {
                    rel.split_ascii_whitespace()
                        .any(|token| token.eq_ignore_ascii_case("alternate"))
                });
        let preferred = self.preferred_sheet_sets.entry(document).or_default();
        if preferred.is_empty() && !alternate {
            preferred.clone_from(&title);
        }
        alternate || *preferred != title
    }

    pub fn update_style_block(&mut self, element: NodeId) -> StyleBlockUpdate {
        let mut update = StyleBlockUpdate::default();
        if !self.is_connected(element) {
            return update;
        }
        let Some((source, media)) = self.owner_source(element) else {
            return update;
        };
        let document = self.owner_document(element);
        if self
            .owner_sheet_current(element, &source, media.as_deref(), document)
            .is_some()
        {
            return update;
        }
        let errors = ErrorCollector::default();
        let handle =
            self.install_owner_sheet(document, element, &source, media.as_deref(), Some(&errors));
        update.errors = errors.0.into_inner();
        let mut imports: Vec<(&u32, &ImportRecord)> = self
            .imports
            .iter()
            .filter(|(_, import)| import.sheet == handle)
            .collect();
        imports.sort_unstable_by_key(|&(id, _)| id);
        update.imports = imports
            .into_iter()
            .map(|(_, import)| import.url.clone())
            .collect();
        update.source = source;
        update
    }

    fn sheet_list_key(&self, root: NodeId) -> [u32; 2] {
        let versions = self.store.versions(self.owner_document(root));
        [versions.owners.get(), versions.sheets.get()]
    }

    pub(crate) fn collect_sheets(&mut self, root: NodeId) -> Vec<u32> {
        if let Some((key, handles)) = self.sheet_lists.get(&root)
            && *key == self.sheet_list_key(root)
        {
            return handles.clone();
        }
        let handles = self.gather_sheets(root);
        self.sheet_lists
            .insert(root, (self.sheet_list_key(root), handles.clone()));
        handles
    }

    fn gather_sheets(&mut self, root: NodeId) -> Vec<u32> {
        let document = self.owner_document(root);
        let owners = self.owners(root);
        let owner_ids: HashSet<NodeId> = owners.iter().map(|(node, ..)| *node).collect();
        let mut handles = Vec::with_capacity(owners.len());
        for (owner, source, media) in &owners {
            let handle = self
                .owner_sheet_current(*owner, source, media.as_deref(), document)
                .unwrap_or_else(|| {
                    self.install_owner_sheet(document, *owner, source, media.as_deref(), None)
                });
            handles.push(handle);
        }
        let stale: Vec<NodeId> = self
            .owner_sheets
            .iter()
            .filter(|&(owner, &handle)| {
                self.sheet(handle)
                    .is_some_and(|record| record.document == document)
                    && !owner_ids.contains(owner)
                    && (self.root(*owner) == root
                        || (root == document && !self.is_connected(*owner)))
            })
            .map(|(&owner, _)| owner)
            .collect();
        for owner in stale {
            if let Some(handle) = self.owner_sheets.remove(&owner) {
                self.detach_sheet(handle);
            }
        }
        if let Some(adopted) = self.adopted_sheets.get(&root) {
            handles.extend(
                adopted
                    .iter()
                    .copied()
                    .filter(|&handle| self.sheet(handle).is_some()),
            );
        }
        handles
    }

    pub(crate) fn detach_sheet(&mut self, handle: u32) {
        self.touch_sheet(handle);
        if let Some(record) = self.sheets.get_mut(&handle) {
            record.owner = None;
        }
        self.free_unused_sheet(handle);
    }

    pub fn retain_sheet(&mut self, handle: u32) {
        if let Some(record) = self.sheets.get_mut(&handle) {
            record.wrappers += 1;
        }
    }

    pub fn release_sheet(&mut self, handle: u32) {
        if let Some(record) = self.sheets.get_mut(&handle) {
            record.wrappers = record.wrappers.saturating_sub(1);
            if record.wrappers == 0 {
                record.forget_rules();
            }
        }
        self.free_unused_sheet(handle);
    }

    pub fn forget_rule(&mut self, handle: u32, key: u32) {
        if let Some(record) = self.sheets.get_mut(&handle)
            && let Some(entry) = record.rules.remove(&key)
        {
            record.rule_ids.remove(&entry.key());
        }
    }

    fn free_unused_sheet(&mut self, handle: u32) {
        let mut unused = vec![handle];
        while let Some(handle) = unused.pop() {
            let Some(record) = self.sheet(handle) else {
                continue;
            };
            if record.owner.is_some()
                || record.wrappers > 0
                || self.imports.values().any(|import| import.child == handle)
                || self
                    .adopted_sheets
                    .values()
                    .any(|handles| handles.contains(&handle))
            {
                continue;
            }
            self.sheets.remove(&handle);
            let imports: Vec<u32> = self
                .imports
                .iter()
                .filter(|(_, import)| import.sheet == handle)
                .map(|(&id, _)| id)
                .collect();
            for id in imports {
                if let Some(import) = self.imports.remove(&id) {
                    unused.push(import.child);
                }
            }
        }
    }

    pub(crate) fn release_sheets(&mut self, documents: &[NodeId]) {
        let document_set: HashSet<NodeId> = documents.iter().copied().collect();
        self.sheets
            .retain(|_, record| !document_set.contains(&record.document));
        self.imports
            .retain(|_, import| self.sheets.contains_key(&import.sheet));
        self.owner_sheets
            .retain(|_, handle| self.sheets.contains_key(handle));
        for document in documents {
            self.adopted_sheets.remove(document);
            self.preferred_sheet_sets.remove(document);
        }
    }

    pub(crate) fn forget_owner(&mut self, node: NodeId) {
        forget(&mut self.link_sources, node);
        forget(&mut self.script_lines, node);
        forget(&mut self.image_sizes, node);
        forget(&mut self.is_values, node);
        forget(&mut self.adopted_sheets, node);
        forget(&mut self.sheet_lists, node);
        if let Some(handle) = forget(&mut self.owner_sheets, node) {
            self.detach_sheet(handle);
        }
    }

    pub fn set_link_source(&mut self, element: NodeId, source: Option<String>, url: Option<&str>) {
        match source {
            Some(source) => {
                let url = url.and_then(|url| url::Url::parse(url).ok().map(UrlExtraData::from));
                self.link_sources.insert(element, (source, url))
            }
            None => self.link_sources.remove(&element),
        };
        self.touch_sheets(self.owner_document(element));
    }

    pub fn sheet_for_owner(&mut self, element: NodeId) -> u32 {
        if !self.is_connected(element) {
            return 0;
        }
        self.collect_sheets(self.root(element));
        self.owner_sheets.get(&element).copied().unwrap_or(0)
    }

    pub fn document_sheets(&mut self, document: NodeId) -> Vec<u32> {
        self.collect_sheets(document)
            .into_iter()
            .filter(|&handle| {
                self.sheet(handle)
                    .is_some_and(|record| record.owner.is_some())
            })
            .collect()
    }

    pub fn create_sheet(
        &mut self,
        document: NodeId,
        media: Option<&str>,
        base: Option<&str>,
    ) -> u32 {
        let base = base
            .and_then(|base| url::Url::parse(base).ok().map(UrlExtraData::from))
            .unwrap_or_else(|| self.document_base(document));
        let (sheet, _) = self.parse_sheet(document, "", media, false, None, base);
        self.add_sheet(SheetRecord::new(document, None, String::new(), None, sheet))
    }

    pub fn replace_sheet(&mut self, handle: u32, source: &str) -> bool {
        let Some(record) = self.sheet(handle) else {
            return false;
        };
        let target = record.sheet.clone();
        let lock = self.store.style_lock.clone();
        let base = target.0.contents.read_with(&lock.read()).url_data.clone();
        let (replacement, _) = self.parse_sheet(record.document, source, None, false, None, base);
        let contents = replacement.0.contents.read_with(&lock.read()).clone();
        *target.0.contents.write_with(&mut lock.write()) = contents;
        if let Some(record) = self.sheets.get_mut(&handle) {
            record.forget_rules();
        }
        self.touch_sheet(handle);
        true
    }

    pub fn set_adopted_sheets(&mut self, root: NodeId, handles: Vec<u32>) {
        self.adopted_sheets.insert(root, handles);
        self.touch_sheets(self.owner_document(root));
    }

    pub fn sheet_owner(&self, handle: u32) -> Option<NodeId> {
        self.sheet(handle).and_then(|record| record.owner)
    }

    pub fn set_sheet_disabled(&mut self, handle: u32, disabled: bool) {
        if let Some(record) = self.sheet(handle)
            && record.sheet.0.set_disabled(disabled)
        {
            self.touch_sheet(handle);
        }
    }

    pub fn sheet_disabled(&self, handle: u32) -> bool {
        self.sheet(handle)
            .is_some_and(|record| record.sheet.0.disabled())
    }

    pub fn sheet_media(&self, handle: u32) -> String {
        let Some(record) = self.sheet(handle) else {
            return String::new();
        };
        let guard = self.store.style_lock.read();
        record.sheet.0.media.read_with(&guard).to_css_string()
    }

    pub fn set_media(&mut self, handle: u32, key: u32, text: &str) -> bool {
        let Some(record) = self.sheet(handle) else {
            return false;
        };
        let list = parse_media(text, self.document(record.document).quirks_mode);
        let target = if key == 0 {
            Some(record.sheet.0.media.clone())
        } else {
            let guard = self.store.style_lock.read();
            match self.rule(handle, key) {
                Some(CssRule::Media(rule)) => Some(rule.media_queries.clone()),
                Some(CssRule::CustomMedia(rule)) => match &rule.condition {
                    CustomMediaCondition::MediaList(list) => Some(list.clone()),
                    _ => None,
                },
                Some(CssRule::Import(rule)) => match &rule.read_with(&guard).stylesheet {
                    ImportSheet::Sheet(child) => Some(child.media.clone()),
                    _ => None,
                },
                _ => None,
            }
        };
        let Some(target) = target else {
            return false;
        };
        let mut guard = self.store.style_lock.write();
        *target.write_with(&mut guard) = list;
        drop(guard);
        self.touch_sheet(handle);
        true
    }

    fn rule_list(&self, handle: u32, parent: u32) -> Option<Arc<Locked<CssRules>>> {
        let record = self.sheet(handle)?;
        let guard = self.store.style_lock.read();
        if parent == 0 {
            return Some(record.sheet.0.contents.read_with(&guard).rules.clone());
        }
        child_rules(&self.rule(handle, parent)?, &guard)
    }

    fn nesting(&self, handle: u32, key: u32) -> Nesting {
        let (Some(record), Some(rule)) = (self.sheet(handle), self.rule(handle, key)) else {
            return Nesting::default();
        };
        let guard = self.store.style_lock.read();
        let root = record.sheet.0.contents.read_with(&guard).rules.clone();
        enclosing_nesting(&root, &guard, rule_key(&rule), Nesting::default()).unwrap_or_default()
    }

    fn ensure_rule_list(&self, handle: u32, parent: u32) -> Option<Arc<Locked<CssRules>>> {
        if let Some(rules) = self.rule_list(handle, parent) {
            return Some(rules);
        }
        let Some(CssRule::Style(rule)) = self.rule(handle, parent) else {
            return None;
        };
        let lock = &self.store.style_lock;
        let rules = CssRules::new(Vec::new(), lock);
        rule.write_with(&mut lock.write()).rules = Some(rules.clone());
        Some(rules)
    }

    fn keyframe(&self, handle: u32, key: u32) -> Option<Arc<Locked<Keyframe>>> {
        match self.sheet(handle)?.rules.get(&key)? {
            RuleEntry::Keyframe(keyframe) => Some(keyframe.clone()),
            RuleEntry::Rule(_) => None,
        }
    }

    fn rule_ids(&mut self, handle: u32, entries: Vec<(RuleEntry, u32)>) -> Vec<(u32, u32)> {
        let Some(record) = self.sheets.get_mut(&handle) else {
            return Vec::new();
        };
        entries
            .into_iter()
            .map(|(entry, kind)| (record.rule_id(entry, &mut self.next_rule), kind))
            .collect()
    }

    fn keyframes(&self, handle: u32, key: u32) -> Option<Arc<Locked<KeyframesRule>>> {
        match self.rule(handle, key)? {
            CssRule::Keyframes(rule) => Some(rule),
            _ => None,
        }
    }

    pub fn set_keyframes_name(&mut self, handle: u32, key: u32, name: &str) {
        let Some(rule) = self.keyframes(handle, key) else {
            return;
        };
        let lock = self.store.style_lock.clone();
        rule.write_with(&mut lock.write()).name = KeyframesName::from_ident(name);
        self.touch_sheet(handle);
    }

    pub fn append_keyframe(&mut self, handle: u32, key: u32, text: &str) {
        let (Some(record), Some(rule)) = (self.sheet(handle), self.keyframes(handle, key)) else {
            return;
        };
        let lock = self.store.style_lock.clone();
        let parsed = {
            let guard = lock.read();
            let contents = record.sheet.0.contents.read_with(&guard).clone();
            Keyframe::parse(text, &contents, &lock)
        };
        if let Ok(keyframe) = parsed {
            rule.write_with(&mut lock.write()).keyframes.push(keyframe);
            self.touch_sheet(handle);
        }
    }

    pub fn delete_keyframe(&mut self, handle: u32, key: u32, selector: &str) {
        let Some(rule) = self.keyframes(handle, key) else {
            return;
        };
        let lock = self.store.style_lock.clone();
        let index = rule
            .read_with(&lock.read())
            .find_rule(&lock.read(), selector);
        if let Some(index) = index {
            rule.write_with(&mut lock.write()).keyframes.remove(index);
            self.touch_sheet(handle);
        }
    }

    pub fn find_keyframe(&mut self, handle: u32, key: u32, selector: &str) -> u32 {
        let Some(rule) = self.keyframes(handle, key) else {
            return 0;
        };
        let found = {
            let guard = self.store.style_lock.read();
            let rule = rule.read_with(&guard);
            rule.find_rule(&guard, selector)
                .map(|index| rule.keyframes[index].clone())
        };
        found.map_or(0, |keyframe| {
            self.rule_ids(handle, vec![(RuleEntry::Keyframe(keyframe), KEYFRAME_RULE)])[0].0
        })
    }

    fn rule(&self, handle: u32, key: u32) -> Option<CssRule> {
        match self.sheet(handle)?.rules.get(&key)? {
            RuleEntry::Rule(rule) => Some(rule.clone()),
            RuleEntry::Keyframe(_) => None,
        }
    }

    pub fn sheet_rules(&mut self, handle: u32, parent: u32) -> Vec<(u32, u32)> {
        let entries: Vec<(RuleEntry, u32)> = if parent != 0
            && let Some(rule) = self.keyframes(handle, parent)
        {
            let guard = self.store.style_lock.read();
            rule.read_with(&guard)
                .keyframes
                .iter()
                .map(|keyframe| (RuleEntry::Keyframe(keyframe.clone()), KEYFRAME_RULE))
                .collect()
        } else {
            let Some(rules) = self.rule_list(handle, parent) else {
                return Vec::new();
            };
            let guard = self.store.style_lock.read();
            rules
                .read_with(&guard)
                .0
                .iter()
                .map(|rule| (RuleEntry::Rule(rule.clone()), rule.rule_type() as u32))
                .collect()
        };
        self.rule_ids(handle, entries)
    }

    pub fn font_faces(&mut self, document: NodeId) -> Vec<(u32, String)> {
        fn visit(
            rules: &Locked<CssRules>,
            guard: &SharedRwLockReadGuard,
            handle: u32,
            out: &mut HashMap<*const std::ffi::c_void, (u32, String)>,
        ) {
            for rule in &rules.read_with(guard).0 {
                if let CssRule::FontFace(face) = rule {
                    out.insert(face.heap_ptr(), (handle, rule.to_css_string(guard)));
                } else if let Some(children) = child_rules(rule, guard) {
                    visit(&children, guard, handle, out);
                }
            }
        }
        let handles = self.collect_sheets(document);
        let mut faces = HashMap::new();
        {
            let guard = self.store.style_lock.read();
            for handle in handles {
                if let Some(record) = self.sheet(handle) {
                    let contents = record.sheet.0.contents.read_with(&guard);
                    visit(&contents.rules, &guard, handle, &mut faces);
                }
            }
        }
        if faces.is_empty() {
            return Vec::new();
        }
        self.author_font_faces(document)
            .iter()
            .filter_map(|rule| faces.remove(rule))
            .collect()
    }

    pub fn rule_text(&self, handle: u32, key: u32) -> String {
        let guard = self.store.style_lock.read();
        if let Some(rule) = self.rule(handle, key) {
            return rule.to_css_string(&guard);
        }
        self.keyframe(handle, key)
            .map(|keyframe| keyframe.read_with(&guard).to_css_string(&guard))
            .unwrap_or_default()
    }

    pub fn insert_rule(
        &mut self,
        handle: u32,
        parent: u32,
        text: &str,
        index: usize,
    ) -> Result<(), DomError> {
        let rules = self
            .ensure_rule_list(handle, parent)
            .ok_or(DomError::IndexSize)?;
        let record = self.sheet(handle).ok_or(DomError::InvalidState)?;
        let lock = self.store.style_lock.clone();
        let collector = ImportCollector::new(quirks(self.document(record.document).quirks_mode));
        let (containing, relative) = match self.rule(handle, parent) {
            Some(rule) => nested(self.nesting(handle, parent), rule.rule_type()),
            _ => Nesting::default(),
        };
        let parsed = {
            let guard = lock.read();
            let contents = record.sheet.0.contents.read_with(&guard).clone();
            rules
                .read_with(&guard)
                .parse_rule_for_insert(
                    &lock,
                    text,
                    &contents,
                    index,
                    containing,
                    relative,
                    record
                        .owner
                        .is_some()
                        .then_some(&collector as &dyn StylesheetLoader),
                    AllowImportRules::Yes,
                )
                .map_err(|error| mutate_error(&error))?
        };
        self.register_imports(handle, 0, collector.requests.into_inner());
        let mut guard = lock.write();
        rules.write_with(&mut guard).0.insert(index, parsed);
        drop(guard);
        self.touch_sheet(handle);
        Ok(())
    }

    pub fn delete_rule(&mut self, handle: u32, parent: u32, index: usize) -> Result<(), DomError> {
        let rules = self.rule_list(handle, parent).ok_or(DomError::IndexSize)?;
        let lock = self.store.style_lock.clone();
        let mut guard = lock.write();
        rules
            .write_with(&mut guard)
            .remove_rule(index)
            .map_err(|error| mutate_error(&error))?;
        self.touch_sheet(handle);
        Ok(())
    }

    pub fn rule_selector(&self, handle: u32, key: u32) -> String {
        let guard = self.store.style_lock.read();
        match self.rule(handle, key) {
            Some(CssRule::Style(rule)) => rule.read_with(&guard).selectors.to_css_string(),
            Some(CssRule::Page(rule)) => rule.read_with(&guard).selectors.to_css_string(),
            Some(_) => String::new(),
            None => self
                .keyframe(handle, key)
                .map(|keyframe| keyframe.read_with(&guard).selector.to_css_string())
                .unwrap_or_default(),
        }
    }

    pub fn set_rule_selector(&mut self, handle: u32, key: u32, text: &str) -> bool {
        let rule = match self.rule(handle, key) {
            Some(CssRule::Style(rule)) => rule,
            Some(CssRule::Page(rule)) => return self.set_page_selector(handle, &rule, text),
            Some(_) => return false,
            None => return self.set_keyframe_selector(handle, key, text),
        };
        let relative = match self.nesting(handle, key).1 {
            Some(CssRuleType::Style) => ParseRelative::ForNesting,
            Some(CssRuleType::Scope) => ParseRelative::ForScope,
            _ => ParseRelative::No,
        };
        let Some(record) = self.sheet(handle) else {
            return false;
        };
        let namespaces = record
            .sheet
            .0
            .contents
            .read_with(&self.store.style_lock.read())
            .namespaces
            .clone();
        let parser = SelectorParser {
            stylesheet_origin: Origin::Author,
            namespaces: &namespaces,
            url_data: &URL_DATA,
            for_supports_rule: false,
        };
        let Ok(selectors) =
            Parser::new(text).parse_entirely(|input| SelectorList::parse(&parser, input, relative))
        else {
            return false;
        };
        let lock = self.store.style_lock.clone();
        let mut guard = lock.write();
        rule.write_with(&mut guard).selectors = selectors;
        self.touch_sheet(handle);
        true
    }

    fn set_keyframe_selector(&mut self, handle: u32, key: u32, text: &str) -> bool {
        let Some(keyframe) = self.keyframe(handle, key) else {
            return false;
        };
        let Ok(selector) = Parser::new(text).parse_entirely(KeyframeSelectors::parse) else {
            return false;
        };
        let lock = self.store.style_lock.clone();
        keyframe.write_with(&mut lock.write()).selector = selector;
        self.touch_sheet(handle);
        true
    }

    fn set_page_selector(&mut self, handle: u32, rule: &Arc<Locked<PageRule>>, text: &str) -> bool {
        let context = ParserContext::new(
            Origin::Author,
            &URL_DATA,
            Some(CssRuleType::Page),
            ParsingMode::DEFAULT,
            SelectorQuirksMode::NoQuirks,
            Cow::default(),
            None,
            None,
            AttrTaint::default(),
        );
        let mut parser = Parser::new(text);
        let selectors = if parser.is_exhausted() {
            PageSelectors::default()
        } else {
            let Ok(selectors) =
                parser.parse_entirely(|input| PageSelectors::parse(&context, input))
            else {
                return false;
            };
            selectors
        };
        let lock = self.store.style_lock.clone();
        let mut guard = lock.write();
        rule.write_with(&mut guard).selectors = selectors;
        self.touch_sheet(handle);
        true
    }

    fn declaration_block(
        &self,
        handle: u32,
        key: u32,
    ) -> Option<Arc<Locked<PropertyDeclarationBlock>>> {
        let guard = self.store.style_lock.read();
        match self.rule(handle, key) {
            Some(CssRule::Style(rule)) => Some(rule.read_with(&guard).block.clone()),
            Some(CssRule::NestedDeclarations(rule)) => Some(rule.read_with(&guard).block.clone()),
            Some(CssRule::Page(rule)) => Some(rule.read_with(&guard).block.clone()),
            Some(CssRule::Margin(rule)) => Some(rule.block.clone()),
            Some(CssRule::PositionTry(rule)) => Some(rule.read_with(&guard).block.clone()),
            Some(_) => None,
            None => self
                .keyframe(handle, key)
                .map(|keyframe| keyframe.read_with(&guard).block.clone()),
        }
    }

    pub fn rule_declarations(&self, handle: u32, key: u32) -> Option<String> {
        let block = self.declaration_block(handle, key)?;
        let guard = self.store.style_lock.read();
        let mut text = String::new();
        block
            .read_with(&guard)
            .to_css(&mut text)
            .expect("writing to a String does not fail");
        Some(text)
    }

    fn read_rule_block<T>(
        &self,
        handle: u32,
        key: u32,
        read: impl FnOnce(&PropertyDeclarationBlock) -> T,
    ) -> Option<T> {
        let block = self.declaration_block(handle, key)?;
        let guard = self.store.style_lock.read();
        Some(read(block.read_with(&guard)))
    }

    pub fn rule_style_names(&self, handle: u32, key: u32) -> Vec<String> {
        self.read_rule_block(handle, key, crate::cssom::block_names)
            .unwrap_or_default()
    }

    pub fn rule_style_value(&self, handle: u32, key: u32, name: &str) -> String {
        self.read_rule_block(handle, key, |block| crate::cssom::block_value(block, name))
            .unwrap_or_default()
    }

    pub fn rule_style_important(&self, handle: u32, key: u32, name: &str) -> bool {
        self.read_rule_block(handle, key, |block| {
            crate::cssom::block_important(block, name)
        })
        .unwrap_or_default()
    }

    fn counter_style_rule(&self, handle: u32, key: u32) -> Option<Arc<Locked<CounterStyleRule>>> {
        match self.rule(handle, key)? {
            CssRule::CounterStyle(rule) => Some(rule),
            _ => None,
        }
    }

    pub fn counter_style_descriptor(&self, handle: u32, key: u32, name: &str) -> String {
        let Some(rule) = self.counter_style_rule(handle, key) else {
            return String::new();
        };
        let guard = self.store.style_lock.read();
        let rule = rule.read_with(&guard);
        if name == "name" {
            return rule.name().to_css_string();
        }
        let Ok(id) = Parser::new(name).parse_entirely(CounterStyleDescriptorId::parse) else {
            return String::new();
        };
        let mut value = String::new();
        rule.descriptors()
            .get(id, &mut value)
            .expect("writing to a String does not fail");
        value
    }

    pub fn set_counter_style_descriptor(
        &mut self,
        handle: u32,
        key: u32,
        name: &str,
        value: &str,
    ) -> bool {
        let (Some(rule), Some(context)) = (
            self.counter_style_rule(handle, key),
            self.font_face_context(handle),
        ) else {
            return false;
        };
        let lock = self.store.style_lock.clone();
        let mut guard = lock.write();
        let rule = rule.write_with(&mut guard);
        let changed = if name == "name" {
            match Parser::new(value).parse_entirely(parse_counter_style_name_definition) {
                Ok(name) => {
                    rule.set_name(name);
                    true
                }
                Err(_) => false,
            }
        } else {
            Parser::new(name)
                .parse_entirely(CounterStyleDescriptorId::parse)
                .ok()
                .and_then(|id| {
                    rule.set_descriptor(id, &context, &mut Parser::new(value))
                        .ok()
                })
                .unwrap_or(false)
        };
        drop(guard);
        if changed {
            self.touch_sheet(handle);
        }
        changed
    }

    fn font_face_rule(&self, handle: u32, key: u32) -> Option<Arc<Locked<FontFaceRule>>> {
        match self.rule(handle, key)? {
            CssRule::FontFace(rule) => Some(rule),
            _ => None,
        }
    }

    fn font_face_context(&self, handle: u32) -> Option<ParserContext<'static>> {
        let mode = self.document(self.sheet(handle)?.document).quirks_mode;
        Some(ParserContext::new(
            Origin::Author,
            &URL_DATA,
            Some(CssRuleType::FontFace),
            ParsingMode::DEFAULT,
            quirks(mode),
            Cow::default(),
            None,
            None,
            AttrTaint::default(),
        ))
    }

    pub fn font_face_text(&self, handle: u32, key: u32) -> String {
        let Some(rule) = self.font_face_rule(handle, key) else {
            return String::new();
        };
        let guard = self.store.style_lock.read();
        rule.read_with(&guard)
            .descriptors
            .to_css_string()
            .trim_end()
            .to_owned()
    }

    pub fn font_face_names(&self, handle: u32, key: u32) -> Vec<String> {
        let Some(rule) = self.font_face_rule(handle, key) else {
            return Vec::new();
        };
        let guard = self.store.style_lock.read();
        let descriptors = &rule.read_with(&guard).descriptors;
        (0..descriptors.len())
            .filter_map(|index| descriptors.at(index))
            .map(|id| id.name().to_owned())
            .collect()
    }

    pub fn font_face_descriptor(&self, handle: u32, key: u32, name: &str) -> String {
        let (Some(rule), Some(id)) = (self.font_face_rule(handle, key), descriptor_id(name)) else {
            return String::new();
        };
        let guard = self.store.style_lock.read();
        let mut value = String::new();
        rule.read_with(&guard)
            .descriptors
            .get(id, &mut value)
            .expect("writing to a String does not fail");
        value
    }

    pub fn set_font_face_descriptor(
        &mut self,
        handle: u32,
        key: u32,
        name: &str,
        value: &str,
    ) -> bool {
        let (Some(rule), Some(id), Some(context)) = (
            self.font_face_rule(handle, key),
            descriptor_id(name),
            self.font_face_context(handle),
        ) else {
            return false;
        };
        let lock = self.store.style_lock.clone();
        let mut parser = Parser::new(value);
        let set = rule
            .write_with(&mut lock.write())
            .descriptors
            .set(id, &context, &mut parser)
            .is_ok();
        if set {
            self.touch_sheet(handle);
        }
        set
    }

    pub fn remove_font_face_descriptor(&mut self, handle: u32, key: u32, name: &str) -> String {
        let previous = self.font_face_descriptor(handle, key, name);
        if let (Some(rule), Some(id)) = (self.font_face_rule(handle, key), descriptor_id(name)) {
            let lock = self.store.style_lock.clone();
            if rule.write_with(&mut lock.write()).descriptors.remove(id) {
                self.touch_sheet(handle);
            }
        }
        previous
    }

    pub fn set_font_face_text(&mut self, handle: u32, key: u32, text: &str) {
        let (Some(rule), Some(context)) = (
            self.font_face_rule(handle, key),
            self.font_face_context(handle),
        ) else {
            return;
        };
        let mut parser = Parser::new(text);
        let parsed =
            parse_font_face_block(&context, &mut parser, SourceLocation { line: 0, column: 0 });
        let lock = self.store.style_lock.clone();
        rule.write_with(&mut lock.write()).descriptors = parsed.descriptors;
        self.touch_sheet(handle);
    }

    fn declarations_rule_type(&self, handle: u32, key: u32) -> CssRuleType {
        match self.rule(handle, key) {
            Some(CssRule::Page(_)) => CssRuleType::Page,
            Some(CssRule::PositionTry(_)) => CssRuleType::PositionTry,
            Some(_) => CssRuleType::Style,
            None => CssRuleType::Keyframe,
        }
    }

    pub fn set_rule_property(
        &mut self,
        handle: u32,
        key: u32,
        name: &str,
        value: &str,
        important: bool,
    ) -> bool {
        let (Some(record), Some(block)) = (self.sheet(handle), self.declaration_block(handle, key))
        else {
            return false;
        };
        let mode = quirks(self.document(record.document).quirks_mode);
        let current = block.read_with(&self.store.style_lock.read()).clone();
        let rule_type = self.declarations_rule_type(handle, key);
        let base = self.sheet_base(handle);
        let Some(updated) =
            crate::cssom::declaration_set(current, name, value, important, mode, rule_type, &base)
        else {
            return false;
        };
        let lock = self.store.style_lock.clone();
        *block.write_with(&mut lock.write()) = updated;
        self.touch_sheet(handle);
        true
    }

    pub fn set_rule_declarations(&mut self, handle: u32, key: u32, css: &str) -> bool {
        let Some(record) = self.sheet(handle) else {
            return false;
        };
        let mode = self.document(record.document).quirks_mode;
        let Some(block) = self.declaration_block(handle, key) else {
            return false;
        };
        let rule_type = self.declarations_rule_type(handle, key);
        let base = self.sheet_base(handle);
        let parsed = parse_style_attribute(css, &base, None, quirks(mode), rule_type);
        let lock = self.store.style_lock.clone();
        *block.write_with(&mut lock.write()) = parsed;
        self.touch_sheet(handle);
        true
    }

    pub fn import_info(&self, handle: u32, key: u32) -> Option<ImportInfo> {
        let Some(CssRule::Import(rule)) = self.rule(handle, key) else {
            return None;
        };
        let guard = self.store.style_lock.read();
        let import = rule.read_with(&guard);
        let media = match &import.stylesheet {
            ImportSheet::Sheet(child) => child.media.read_with(&guard).to_css_string(),
            _ => String::new(),
        };
        let layer = match &import.layer {
            ImportLayer::None => None,
            ImportLayer::Anonymous => Some(String::new()),
            ImportLayer::Named(name) => Some(name.to_css_string()),
        };
        let (sheet, failed) = self
            .imports
            .values()
            .find(|record| Arc::ptr_eq(&record.rule, &rule))
            .map_or((0, false), |record| (record.child, record.failed));
        Some(ImportInfo {
            href: specified_url(&import.url),
            media,
            layer,
            supports: import
                .supports
                .as_ref()
                .map(|supports| supports.condition.to_css_string()),
            sheet,
            failed,
        })
    }

    pub fn rule_scope(&self, handle: u32, key: u32) -> Vec<Option<String>> {
        match self.rule(handle, key) {
            Some(CssRule::Scope(rule)) => vec![
                rule.bounds
                    .start
                    .as_ref()
                    .map(cssparser::ToCss::to_css_string),
                rule.bounds
                    .end
                    .as_ref()
                    .map(cssparser::ToCss::to_css_string),
            ],
            _ => Vec::new(),
        }
    }

    pub fn rule_names(&self, handle: u32, key: u32) -> Vec<String> {
        let Some(rule) = self.rule(handle, key) else {
            return Vec::new();
        };
        let guard = self.store.style_lock.read();
        match rule {
            CssRule::LayerBlock(rule) => {
                vec![
                    rule.name
                        .as_ref()
                        .map(ToCss::to_css_string)
                        .unwrap_or_default(),
                ]
            }
            CssRule::LayerStatement(rule) => rule.names.iter().map(ToCss::to_css_string).collect(),
            CssRule::Keyframes(rule) => vec![rule.read_with(&guard).name.as_atom().to_string()],
            CssRule::FontPaletteValues(rule) => {
                let list = |items: Vec<String>| items.join(", ");
                vec![
                    rule.name.0.to_string(),
                    list(rule.family_names.iter().map(ToCss::to_css_string).collect()),
                    rule.base_palette
                        .as_ref()
                        .map(ToCss::to_css_string)
                        .unwrap_or_default(),
                    list(
                        rule.override_colors
                            .iter()
                            .map(ToCss::to_css_string)
                            .collect(),
                    ),
                ]
            }
            CssRule::FontFeatureValues(rule) => {
                fn block<T: ToCss>(declarations: &[FFVDeclaration<T>]) -> String {
                    declarations
                        .iter()
                        .map(|item| format!("{}\u{2}{}", item.name, item.value.to_css_string()))
                        .collect::<Vec<_>>()
                        .join("\u{1}")
                }
                vec![
                    rule.family_names.to_css_string(),
                    block(&rule.annotation),
                    block(&rule.ornaments),
                    block(&rule.stylistic),
                    block(&rule.swash),
                    block(&rule.character_variant),
                    block(&rule.styleset),
                    block(&rule.historical_forms),
                ]
            }
            CssRule::PositionTry(rule) => vec![rule.read_with(&guard).name.to_css_string()],
            CssRule::Margin(rule) => vec![rule.name().to_owned()],
            CssRule::Namespace(rule) => vec![
                rule.prefix
                    .as_ref()
                    .map(|prefix| prefix.0.to_string())
                    .unwrap_or_default(),
                rule.url.to_string(),
            ],
            CssRule::CustomMedia(rule) => vec![
                rule.name.to_css_string(),
                match rule.condition {
                    CustomMediaCondition::True => "true",
                    CustomMediaCondition::False => "false",
                    CustomMediaCondition::MediaList(_) => "",
                }
                .to_owned(),
            ],
            _ => Vec::new(),
        }
    }

    pub fn rule_condition(&self, handle: u32, key: u32) -> String {
        let Some(rule) = self.rule(handle, key) else {
            return String::new();
        };
        let guard = self.store.style_lock.read();
        match rule {
            CssRule::Media(rule) => rule.media_queries.read_with(&guard).to_css_string(),
            CssRule::CustomMedia(rule) => match &rule.condition {
                CustomMediaCondition::MediaList(list) => list.read_with(&guard).to_css_string(),
                _ => String::new(),
            },
            CssRule::Supports(rule) => rule.condition.to_css_string(),
            CssRule::Container(rule) => rule.conditions.to_css_string(),
            _ => String::new(),
        }
    }

    pub fn rule_matches(&self, handle: u32, key: u32) -> bool {
        match self.rule(handle, key) {
            Some(CssRule::Media(rule)) => {
                let Some(record) = self.sheet(handle) else {
                    return false;
                };
                let document = self.document(record.document);
                let device = make_device(document);
                rule.media_queries
                    .read_with(&self.store.style_lock.read())
                    .evaluate(
                        &device,
                        quirks(document.quirks_mode),
                        &mut CustomMediaEvaluator::none(),
                    )
            }
            Some(CssRule::Supports(rule)) => rule.enabled,
            _ => false,
        }
    }

    pub fn rule_container_conditions(&self, handle: u32, key: u32) -> Vec<String> {
        let Some(CssRule::Container(rule)) = self.rule(handle, key) else {
            return Vec::new();
        };
        rule.conditions
            .0
            .iter()
            .flat_map(|condition| {
                let name = condition.name();
                [
                    if name.is_none() {
                        String::new()
                    } else {
                        name.to_css_string()
                    },
                    condition
                        .query_condition()
                        .map(ToCss::to_css_string)
                        .unwrap_or_default(),
                ]
            })
            .collect()
    }
}

fn descriptor_id(name: &str) -> Option<DescriptorId> {
    Parser::new(name).parse_entirely(DescriptorId::parse).ok()
}
