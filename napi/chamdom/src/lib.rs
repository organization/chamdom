#![allow(clippy::needless_pass_by_value)]

pub mod canvas;
#[cfg(not(target_family = "wasm"))]
mod pages;
pub mod websocket;

#[cfg(not(target_family = "wasm"))]
use std::cell::Cell;
use std::cell::RefCell;
use std::collections::HashMap;
use std::rc::Rc;

#[cfg(target_family = "wasm")]
use chamdom::Page;
use chamdom::{
    DomError, FragmentOptions, NameContext, NaturalSize, NodeId, ParserStep, QuirksMode, Sanitizer,
    SanitizerElement, SanitizerName, Selectors, SourceFit, Tree,
};
use napi::Either;
use napi::bindgen_prelude::{
    BigInt, Env, Float64Array, FromNapiValue, Null, Result, TypeName, Uint8Array, Uint32Array,
    ValidateNapiValue, ValueType,
};
use napi_derive::napi;

pub struct StackStr {
    buf: [u8; 128],
    len: usize,
    heap: Option<String>,
}

impl std::ops::Deref for StackStr {
    type Target = str;

    fn deref(&self) -> &str {
        match &self.heap {
            Some(heap) => heap,
            // SAFETY: napi_get_value_string_utf8 always writes valid UTF-8 up to `self.len`.
            None => unsafe { std::str::from_utf8_unchecked(&self.buf[..self.len]) },
        }
    }
}

impl TypeName for StackStr {
    fn type_name() -> &'static str {
        "String"
    }

    fn value_type() -> ValueType {
        ValueType::String
    }
}

impl ValidateNapiValue for StackStr {
    unsafe fn validate(
        env: napi::sys::napi_env,
        napi_val: napi::sys::napi_value,
    ) -> Result<napi::sys::napi_value> {
        // SAFETY: delegates type validation to String::validate with the same env/napi_val.
        unsafe { String::validate(env, napi_val) }
    }
}

impl FromNapiValue for StackStr {
    unsafe fn from_napi_value(
        env: napi::sys::napi_env,
        napi_val: napi::sys::napi_value,
    ) -> Result<Self> {
        let mut buf = [0u8; 128];
        let mut written = 0usize;
        // SAFETY: `env` and `napi_val` are valid for this N-API call, and `buf` is writable for `buf.len()` bytes.
        let status = unsafe {
            napi::sys::napi_get_value_string_utf8(
                env,
                napi_val,
                buf.as_mut_ptr().cast(),
                buf.len(),
                &raw mut written,
            )
        };
        if status != napi::sys::Status::napi_ok {
            return Err(napi::Error::new(
                status.into(),
                "Failed to read UTF-8 string",
            ));
        }
        if written < buf.len() - 4 {
            return Ok(Self {
                buf,
                len: written,
                heap: None,
            });
        }
        // SAFETY: falls back to napi-rs String decoding when input may have been truncated.
        let heap = unsafe { String::from_napi_value(env, napi_val)? };
        Ok(Self {
            buf,
            len: 0,
            heap: Some(heap),
        })
    }
}

thread_local! {
    static TREE: RefCell<Tree> = RefCell::default();
    static SELECTORS: RefCell<HashMap<String, std::result::Result<Rc<Selectors>, DomError>>> =
        RefCell::default();
    #[cfg(not(target_family = "wasm"))]
    static REPORTED_EXTERNAL_BYTES: Cell<i64> = const { Cell::new(0) };
}

#[cfg(not(target_family = "wasm"))]
pub(crate) fn sync_external_memory(env: Env, tree: &Tree) {
    const THRESHOLD: i64 = 4096;
    tree.note_memory();
    let current = i64::try_from(tree.estimated_memory_bytes()).unwrap_or(i64::MAX);
    let reported = REPORTED_EXTERNAL_BYTES.get();
    let delta = current - reported;
    if (delta.abs() >= THRESHOLD || (current == 0 && reported != 0))
        && env.adjust_external_memory(delta).is_ok()
    {
        REPORTED_EXTERNAL_BYTES.set(current);
    }
}

#[cfg(target_family = "wasm")]
pub(crate) fn sync_external_memory(_: Env, tree: &Tree) {
    tree.note_memory();
}

#[cfg(not(target_family = "wasm"))]
pub(crate) fn reset_external_memory() {
    REPORTED_EXTERNAL_BYTES.set(0);
}

const SELECTOR_CACHE_LIMIT: usize = 4096;

fn with<R>(f: impl FnOnce(&mut Tree) -> R) -> R {
    TREE.with_borrow_mut(f)
}

fn node(raw: u32) -> NodeId {
    NodeId::new(raw).expect("JS passes a non-zero node id")
}

fn optional(raw: u32) -> Option<NodeId> {
    NodeId::new(raw)
}

fn code(error: DomError) -> i32 {
    -(error as i32) - 1
}

fn status(result: std::result::Result<(), DomError>) -> i32 {
    result.err().map_or(0, code)
}

fn id_or_error(result: std::result::Result<NodeId, DomError>) -> i32 {
    result.map_or_else(code, |node| node.get().cast_signed())
}

fn found(node: Option<NodeId>) -> u32 {
    node.map_or(0, NodeId::get)
}

type Shared<'env> = napi::bindgen_prelude::Unknown<'env>;

#[cfg(target_family = "wasm")]
#[link(wasm_import_module = "emnapi")]
unsafe extern "C" {
    fn emnapi_create_memory_view(
        env: napi::sys::napi_env,
        kind: i32,
        data: *mut std::ffi::c_void,
        len: usize,
        finalize: napi::sys::napi_finalize,
        hint: *mut std::ffi::c_void,
        result: *mut napi::sys::napi_value,
    ) -> napi::sys::napi_status;

    fn emnapi_sync_memory(
        env: napi::sys::napi_env,
        js_to_wasm: bool,
        value: *mut napi::sys::napi_value,
        offset: usize,
        len: usize,
    ) -> napi::sys::napi_status;
}

#[cfg(target_family = "wasm")]
pub(crate) fn write_back<T: napi::bindgen_prelude::ToNapiValue>(env: &Env, array: T) -> Result<()> {
    // SAFETY: `array` came from JS during this call, so the value it refers to is alive.
    let mut value = unsafe { napi::bindgen_prelude::ToNapiValue::to_napi_value(env.raw(), array) }?;
    // SAFETY: emnapi gave Rust a copy of the JS buffer in wasm memory; this copies it back.
    napi::check_status!(unsafe {
        emnapi_sync_memory(env.raw(), false, &raw mut value, 0, usize::MAX)
    })
}

#[cfg(not(target_family = "wasm"))]
#[allow(clippy::unnecessary_wraps, clippy::trivially_copy_pass_by_ref)]
pub(crate) fn write_back<T>(_: &Env, _: T) -> Result<()> {
    Ok(())
}

#[cfg(target_family = "wasm")]
fn share(env: &Env, page: Page) -> Result<Shared<'_>> {
    use std::ffi::c_void;
    use std::mem;

    use napi::bindgen_prelude::Error;

    const UINT32_ARRAY: i32 = 6;

    unsafe extern "C" fn release(_: napi::sys::napi_env, _: *mut c_void, hint: *mut c_void) {
        // SAFETY: `hint` is the box `share` leaked for this view.
        drop(unsafe { Box::from_raw(hint.cast::<Page>()) });
    }

    let data = page.as_ptr().cast_mut().cast::<c_void>();
    let len = mem::size_of_val(&*page);
    let hint = Box::into_raw(Box::new(page));
    let mut view = std::ptr::null_mut();
    // SAFETY: the finalizer owns `page`, so the allocation outlives the view. On
    // wasm32-wasip1-threads linear memory is a SharedArrayBuffer, so growing it does not detach
    // the view, and pages never move.
    let status = unsafe {
        emnapi_create_memory_view(
            env.raw(),
            UINT32_ARRAY,
            data,
            len,
            Some(release),
            hint.cast(),
            &raw mut view,
        )
    };
    if status != napi::sys::Status::napi_ok {
        // SAFETY: emnapi did not attach the finalizer, so the box is still ours.
        drop(unsafe { Box::from_raw(hint) });
        return Err(Error::new(
            status.into(),
            "emnapi_create_memory_view failed",
        ));
    }
    // SAFETY: `view` is the Uint32Array emnapi just created in this env.
    Ok(unsafe { Shared::from_raw_unchecked(env.raw(), view) })
}

#[cfg(target_family = "wasm")]
#[napi(catch_unwind, ts_return_type = "ArrayBuffer | Uint32Array")]
pub fn header(env: &Env) -> Result<Shared<'_>> {
    share(env, with(|tree| tree.header().clone()))
}

#[cfg(target_family = "wasm")]
#[napi(catch_unwind, ts_return_type = "ArrayBuffer | Uint32Array")]
pub fn page(env: &Env, index: u32) -> Result<Shared<'_>> {
    share(env, with(|tree| tree.pages()[index as usize].clone()))
}

#[cfg(not(target_family = "wasm"))]
#[napi(module_exports)]
pub fn attach(env: &Env) -> Result<()> {
    pages::attach(env)
}

#[cfg(not(target_family = "wasm"))]
#[napi(catch_unwind, ts_return_type = "ArrayBuffer | Uint32Array")]
pub fn header(env: &Env) -> Result<Shared<'_>> {
    pages::share(env, 0)
}

#[cfg(not(target_family = "wasm"))]
#[napi(catch_unwind, ts_return_type = "ArrayBuffer | Uint32Array")]
pub fn page(env: &Env, index: u32) -> Result<Shared<'_>> {
    pages::share(env, index as usize + 1)
}

#[napi(catch_unwind)]
pub fn local_name(id: u32) -> String {
    with(|tree| tree.names().get(id).to_string())
}

#[napi(catch_unwind)]
pub fn create_document(env: &Env, xml: bool) -> u32 {
    with(|tree| {
        let document = tree.create_document(xml).get();
        sync_external_memory(*env, tree);
        document
    })
}

#[napi(catch_unwind)]
pub fn set_content_type(document: u32, content_type: String) {
    with(|tree| tree.set_content_type(node(document), &content_type));
}

#[napi(catch_unwind)]
pub fn set_document_base(document: u32, fallback: String, base: Option<String>) {
    with(|tree| tree.set_document_base(node(document), &fallback, base.as_deref()));
}

#[napi(catch_unwind)]
pub fn set_default_language(document: u32, language: String) {
    with(|tree| tree.set_default_language(node(document), &language));
}

#[napi(catch_unwind)]
pub fn set_scripting(document: u32, scripting: bool) {
    with(|tree| tree.set_scripting(node(document), scripting));
}

#[napi(catch_unwind)]
pub fn document_scripting(document: u32) -> bool {
    with(|tree| tree.document(node(document)).scripting)
}

#[napi(catch_unwind)]
pub fn set_declarative_shadow_roots(document: u32, allow: bool) {
    with(|tree| tree.set_declarative_shadow_roots(node(document), allow));
}

#[napi(catch_unwind)]
pub fn prescan_meta_charset(text: String) -> Option<String> {
    chamdom::prescan_meta_charset(&text, |label| {
        encoding_rs::Encoding::for_label(label.as_bytes()).is_some()
    })
}

#[napi(catch_unwind)]
pub fn parse_html(
    env: &Env,
    html: String,
    scripting: bool,
    allow_shadow_roots: Option<bool>,
) -> u32 {
    with(|tree| {
        let document = tree
            .parse_html_document_with(&html, scripting, None, allow_shadow_roots != Some(false))
            .get();
        sync_external_memory(*env, tree);
        document
    })
}

#[napi(catch_unwind)]
pub fn parse_html_bytes(
    env: &Env,
    html: Uint8Array,
    scripting: bool,
    allow_shadow_roots: Option<bool>,
) -> u32 {
    let bytes = html.as_ref();
    let raw = bytes.strip_prefix(&[0xEF, 0xBB, 0xBF]).unwrap_or(bytes);
    let text = String::from_utf8_lossy(raw);
    with(|tree| {
        let document = tree
            .parse_html_document_with(&text, scripting, None, allow_shadow_roots != Some(false))
            .get();
        sync_external_memory(*env, tree);
        document
    })
}

#[napi(catch_unwind)]
pub fn parsed_shadow_roots(root: u32) -> Vec<u32> {
    with(|tree| tree.parsed_shadow_roots(node(root)))
}

#[napi(object)]
pub struct SanitizerNameInput {
    pub name: String,
    pub namespace: Either<String, Null>,
}

#[napi(object)]
pub struct SanitizerElementInput {
    pub name: String,
    pub namespace: Either<String, Null>,
    pub attributes: Option<Vec<SanitizerNameInput>>,
    pub remove_attributes: Option<Vec<SanitizerNameInput>>,
}

#[napi(object)]
pub struct SanitizerTargetInput {
    pub target: String,
}

#[napi(object)]
pub struct SanitizerInput {
    pub elements: Option<Vec<SanitizerElementInput>>,
    pub remove_elements: Option<Vec<SanitizerNameInput>>,
    pub replace_with_children_elements: Option<Vec<SanitizerNameInput>>,
    pub attributes: Option<Vec<SanitizerNameInput>>,
    pub remove_attributes: Option<Vec<SanitizerNameInput>>,
    pub processing_instructions: Option<Vec<SanitizerTargetInput>>,
    pub remove_processing_instructions: Option<Vec<SanitizerTargetInput>>,
    pub comments: Option<bool>,
    pub data_attributes: Option<bool>,
    #[napi(js_name = "javascriptURLs")]
    pub javascript_urls: Option<bool>,
}

fn sanitizer_name(name: String, namespace: Either<String, Null>) -> SanitizerName {
    SanitizerName {
        name,
        namespace: match namespace {
            Either::A(namespace) => Some(namespace),
            Either::B(_) => None,
        },
    }
}

fn sanitizer_names(list: Option<Vec<SanitizerNameInput>>) -> Option<Vec<SanitizerName>> {
    list.map(|list| {
        list.into_iter()
            .map(|item| sanitizer_name(item.name, item.namespace))
            .collect()
    })
}

fn sanitizer_targets(list: Option<Vec<SanitizerTargetInput>>) -> Option<Vec<String>> {
    list.map(|list| list.into_iter().map(|item| item.target).collect())
}

fn sanitizer(input: SanitizerInput) -> Sanitizer {
    Sanitizer {
        elements: input.elements.map(|elements| {
            elements
                .into_iter()
                .map(|element| SanitizerElement {
                    name: sanitizer_name(element.name, element.namespace),
                    attributes: sanitizer_names(element.attributes),
                    remove_attributes: sanitizer_names(element.remove_attributes),
                })
                .collect()
        }),
        remove_elements: sanitizer_names(input.remove_elements).unwrap_or_default(),
        replace_with_children_elements: sanitizer_names(input.replace_with_children_elements)
            .unwrap_or_default(),
        attributes: sanitizer_names(input.attributes),
        remove_attributes: sanitizer_names(input.remove_attributes).unwrap_or_default(),
        processing_instructions: sanitizer_targets(input.processing_instructions),
        remove_processing_instructions: sanitizer_targets(input.remove_processing_instructions)
            .unwrap_or_default(),
        comments: input.comments == Some(true),
        data_attributes: input.data_attributes == Some(true),
        javascript_urls: input.javascript_urls == Some(true),
        ..Default::default()
    }
}

#[napi(catch_unwind)]
pub fn set_safe_sanitizer(config: SanitizerInput) {
    with(|tree| tree.set_safe_sanitizer(sanitizer(config)));
}

#[napi(catch_unwind)]
pub fn parse_html_sanitized(env: &Env, html: String, config: Option<SanitizerInput>) -> u32 {
    with(|tree| {
        let document = tree
            .parse_html_document_with(&html, false, config.map(sanitizer), true)
            .get();
        sync_external_memory(*env, tree);
        document
    })
}

#[napi(catch_unwind)]
pub fn parse_fragment(
    context: u32,
    html: String,
    allow_shadow_roots: bool,
    run_scripts: bool,
    config: Option<SanitizerInput>,
) -> u32 {
    let options = FragmentOptions {
        allow_shadow_roots,
        run_scripts,
        sanitizer: config.map(sanitizer),
    };
    with(|tree| {
        tree.parse_fragment(node(context), &html, false, options)
            .get()
    })
}

#[napi(catch_unwind)]
pub fn open_parser(document: u32, scripting: bool, locations: Option<bool>) {
    with(|tree| tree.open_parser(node(document), scripting, locations == Some(true)));
}

#[napi(object)]
pub struct SourceSpan {
    pub start_line: u32,
    pub start_col: u32,
    pub start_offset: u32,
    pub end_line: u32,
    pub end_col: u32,
    pub end_offset: u32,
}

#[napi(object)]
pub struct AttributeSpan {
    pub name: String,
    pub span: SourceSpan,
}

#[napi(object)]
pub struct NodeSourceLocation {
    pub span: SourceSpan,
    pub start_tag: Option<SourceSpan>,
    pub end_tag: Option<SourceSpan>,
    pub attributes: Vec<AttributeSpan>,
}

const fn source_span(span: chamdom::Span) -> SourceSpan {
    SourceSpan {
        start_line: span.start.line,
        start_col: span.start.column,
        start_offset: span.start.offset,
        end_line: span.end.line,
        end_col: span.end.column,
        end_offset: span.end.offset,
    }
}

#[napi(catch_unwind)]
pub fn node_location(id: u32) -> Option<NodeSourceLocation> {
    with(|tree| {
        tree.node_location(node(id))
            .map(|location| NodeSourceLocation {
                span: source_span(location.span),
                start_tag: location.start_tag.map(source_span),
                end_tag: location.end_tag.map(source_span),
                attributes: location
                    .attributes
                    .iter()
                    .map(|(name, span)| AttributeSpan {
                        name: name.clone(),
                        span: source_span(*span),
                    })
                    .collect(),
            })
    })
}

#[napi(catch_unwind)]
pub fn has_parser(document: u32) -> bool {
    with(|tree| tree.has_parser(node(document)))
}

#[napi(catch_unwind)]
pub fn parser_append(document: u32, text: String) {
    with(|tree| tree.parser_append(node(document), &text));
}

#[napi(catch_unwind)]
pub fn parser_write(document: u32, text: String) {
    with(|tree| tree.parser_write(node(document), &text));
}

#[napi(catch_unwind)]
pub fn close_parser(document: u32) {
    with(|tree| tree.close_parser(node(document)));
}

#[napi(catch_unwind)]
pub fn open_fragment_parser(
    context: u32,
    parent: u32,
    before: u32,
    scripting: bool,
    config: Option<SanitizerInput>,
) -> u32 {
    let options = FragmentOptions {
        allow_shadow_roots: true,
        run_scripts: false,
        sanitizer: config.map(sanitizer),
    };
    with(|tree| {
        tree.open_fragment_parser(
            node(context),
            node(parent),
            optional(before),
            scripting,
            options,
        )
        .get()
    })
}

#[napi(catch_unwind)]
pub fn stop_parser(document: u32) {
    with(|tree| tree.stop_parser(node(document)));
}

#[napi(catch_unwind)]
pub fn abort_parser(document: u32) {
    with(|tree| tree.abort_parser(node(document)));
}

#[napi(catch_unwind)]
pub fn parser_step(env: &Env, document: u32, written_only: bool) -> i32 {
    with(|tree| {
        let step = match tree.parser_step(node(document), written_only) {
            ParserStep::Script(script) => script.get().cast_signed(),
            ParserStep::Waiting => 0,
            ParserStep::Finished => -1,
        };
        sync_external_memory(*env, tree);
        step
    })
}

#[napi(catch_unwind)]
pub fn speculative_parse(document: u32, context: u32) -> u32 {
    with(|tree| {
        tree.speculative_parse(node(document), node(context))
            .map_or(0, NodeId::get)
    })
}

#[napi(catch_unwind)]
pub fn set_inner_html(env: &Env, element: u32, html: String) {
    with(|tree| {
        tree.set_inner_html(node(element), &html);
        sync_external_memory(*env, tree);
    });
}

#[napi(catch_unwind)]
pub fn inner_html(target: u32) -> String {
    with(|tree| tree.inner_html(node(target)))
}

#[napi(catch_unwind)]
pub fn encoding_for_label(label: String) -> Option<String> {
    encoding_rs::Encoding::for_label(label.as_bytes()).map(|encoding| encoding.name().to_owned())
}

#[napi(catch_unwind)]
pub fn decode_text(bytes: Uint8Array, label: String) -> String {
    let encoding = encoding_rs::Encoding::for_label(label.as_bytes()).unwrap_or(encoding_rs::UTF_8);
    encoding.decode_with_bom_removal(&bytes).0.into_owned()
}

#[napi(catch_unwind)]
pub fn encode_text(text: String, label: String) -> Uint8Array {
    let encoding = encoding_rs::Encoding::for_label(label.as_bytes()).unwrap_or(encoding_rs::UTF_8);
    Uint8Array::new(encoding.encode(&text).0.into_owned())
}

#[napi(catch_unwind)]
pub fn get_html(
    target: u32,
    serializable: bool,
    roots: Vec<u32>,
    registry_roots: Vec<u32>,
) -> String {
    let roots: Vec<NodeId> = roots.into_iter().filter_map(NodeId::new).collect();
    let registry_roots: Vec<NodeId> = registry_roots.into_iter().filter_map(NodeId::new).collect();
    with(|tree| tree.get_html(node(target), serializable, &roots, &registry_roots))
}

#[napi(catch_unwind)]
pub fn outer_html(target: u32) -> String {
    with(|tree| tree.outer_html(node(target)))
}

#[napi(catch_unwind)]
pub fn create_element(document: u32, #[napi(ts_arg_type = "string")] local_name: StackStr) -> i32 {
    with(|tree| id_or_error(tree.document_create_element(node(document), &local_name)))
}

#[napi(catch_unwind)]
pub fn create_element_ns(document: u32, namespace: Option<String>, qualified_name: String) -> i32 {
    with(|tree| {
        id_or_error(tree.create_element_ns(node(document), namespace.as_deref(), &qualified_name))
    })
}

#[napi(catch_unwind)]
pub fn create_text(document: u32, data: String) -> u32 {
    with(|tree| tree.create_text(node(document), &data).get())
}

#[napi(catch_unwind)]
pub fn create_comment(document: u32, data: String) -> u32 {
    with(|tree| tree.create_comment(node(document), &data).get())
}

#[napi(catch_unwind)]
pub fn create_cdata_section(document: u32, data: String) -> i32 {
    with(|tree| id_or_error(tree.document_create_cdata_section(node(document), &data)))
}

#[napi(catch_unwind)]
pub fn create_processing_instruction(document: u32, target: String, data: String) -> i32 {
    with(|tree| {
        id_or_error(tree.document_create_processing_instruction(node(document), &target, &data))
    })
}

#[napi(catch_unwind)]
pub fn create_document_fragment(document: u32) -> u32 {
    with(|tree| tree.create_document_fragment(node(document)).get())
}

#[napi(catch_unwind)]
pub fn create_doctype(document: u32, name: String, public_id: String, system_id: String) -> i32 {
    with(|tree| {
        id_or_error(tree.create_document_type(node(document), &name, &public_id, &system_id))
    })
}

#[napi(catch_unwind)]
pub fn insert_before(parent: u32, child: u32, reference: u32) -> i32 {
    with(|tree| status(tree.insert_before(node(parent), node(child), optional(reference))))
}

#[napi(catch_unwind)]
pub fn replace_child(parent: u32, child: u32, replaced: u32) -> i32 {
    with(|tree| status(tree.replace_child(node(parent), node(child), node(replaced))))
}

#[napi(catch_unwind)]
pub fn remove_child(parent: u32, child: u32) -> i32 {
    with(|tree| status(tree.remove_child(node(parent), node(child))))
}

#[napi(catch_unwind)]
pub fn adopt(target: u32, document: u32) {
    with(|tree| tree.adopt(node(target), node(document)));
}

#[napi(catch_unwind)]
pub fn clone_node(target: u32, deep: bool) -> u32 {
    with(|tree| {
        let target = node(target);
        let document = tree.owner_document(target);
        tree.clone_node(target, document, deep).get()
    })
}

#[napi(catch_unwind)]
pub fn qualified_name(element: u32) -> String {
    with(|tree| chamdom::qualified_name(tree.qualified_name(node(element))))
}

#[napi(catch_unwind)]
pub fn set_prefix(element: u32, prefix: Option<String>) {
    with(|tree| tree.set_prefix(node(element), prefix.as_deref()));
}

#[napi(catch_unwind)]
pub fn set_is_value(element: u32, value: String) {
    with(|tree| tree.set_is_value(node(element), value));
}

#[napi(catch_unwind)]
pub fn namespace_uri(element: u32) -> Option<String> {
    with(|tree| {
        let namespace = &tree.qualified_name(node(element)).ns;
        (!namespace.is_empty()).then(|| namespace.to_string())
    })
}

#[napi(catch_unwind)]
pub fn prefix(element: u32) -> Option<String> {
    with(|tree| {
        tree.qualified_name(node(element))
            .prefix
            .as_ref()
            .map(ToString::to_string)
    })
}

#[napi(catch_unwind)]
pub fn get_attribute(
    element: u32,
    #[napi(ts_arg_type = "string")] name: StackStr,
) -> Option<String> {
    with(|tree| tree.get_attribute(node(element), &name).map(str::to_owned))
}

#[napi(catch_unwind)]
pub fn get_attribute_ns(
    element: u32,
    #[napi(ts_arg_type = "string | undefined | null")] namespace: Option<StackStr>,
    #[napi(ts_arg_type = "string")] local_name: StackStr,
) -> Option<String> {
    with(|tree| {
        tree.get_attribute_ns(node(element), namespace.as_deref(), &local_name)
            .map(str::to_owned)
    })
}

#[napi(catch_unwind)]
pub fn set_attribute(
    element: u32,
    #[napi(ts_arg_type = "string")] name: StackStr,
    #[napi(ts_arg_type = "string")] value: StackStr,
) -> i32 {
    with(
        |tree| match tree.set_attribute(node(element), &name, &value) {
            Ok(status) => i32::from(status),
            Err(error) => code(error),
        },
    )
}

#[napi(catch_unwind)]
pub fn replace_attribute(
    element: u32,
    namespace: Option<String>,
    prefix: Option<String>,
    local_name: String,
    value: String,
) {
    with(|tree| {
        tree.replace_attribute(
            node(element),
            namespace.as_deref(),
            prefix.as_deref(),
            &local_name,
            &value,
        );
    });
}

#[napi(catch_unwind)]
pub fn set_attribute_ns(
    element: u32,
    #[napi(ts_arg_type = "string | undefined | null")] namespace: Option<StackStr>,
    #[napi(ts_arg_type = "string")] qualified_name: StackStr,
    #[napi(ts_arg_type = "string")] value: StackStr,
) -> i32 {
    with(|tree| {
        status(tree.set_attribute_ns(node(element), namespace.as_deref(), &qualified_name, &value))
    })
}

#[napi(catch_unwind)]
pub fn remove_attribute(element: u32, #[napi(ts_arg_type = "string")] name: StackStr) -> bool {
    with(|tree| tree.remove_attribute(node(element), &name))
}

#[napi(catch_unwind)]
pub fn remove_attribute_ns(
    element: u32,
    #[napi(ts_arg_type = "string | undefined | null")] namespace: Option<StackStr>,
    #[napi(ts_arg_type = "string")] local_name: StackStr,
) -> bool {
    with(|tree| tree.remove_attribute_ns(node(element), namespace.as_deref(), &local_name))
}

#[napi(catch_unwind)]
pub fn token_list_add(
    element: u32,
    #[napi(ts_arg_type = "string")] local_name: StackStr,
    #[napi(ts_arg_type = "string")] token: StackStr,
) -> bool {
    with(|tree| tree.token_list_add(node(element), &local_name, &token))
}

#[napi(catch_unwind)]
pub fn token_list_remove(
    element: u32,
    #[napi(ts_arg_type = "string")] local_name: StackStr,
    #[napi(ts_arg_type = "string")] token: StackStr,
) -> bool {
    with(|tree| tree.token_list_remove(node(element), &local_name, &token))
}

#[napi(catch_unwind)]
pub fn class_list_add(element: u32, #[napi(ts_arg_type = "string")] token: StackStr) -> u32 {
    with(|tree| tree.class_list_add(node(element), &token))
}

#[napi(catch_unwind)]
pub fn class_list_remove(element: u32, #[napi(ts_arg_type = "string")] token: StackStr) -> u32 {
    with(|tree| tree.class_list_remove(node(element), &token))
}

#[napi(catch_unwind)]
pub fn toggle_attribute(
    element: u32,
    #[napi(ts_arg_type = "string")] name: StackStr,
    force: Option<bool>,
) -> i32 {
    with(|tree| {
        tree.toggle_attribute(node(element), &name, force)
            .map_or_else(code, i32::from)
    })
}

#[napi(catch_unwind)]
pub fn attribute_names(element: u32) -> Vec<String> {
    with(|tree| {
        tree.attributes(node(element))
            .iter()
            .map(chamdom::Attribute::qualified_name)
            .collect()
    })
}

#[napi(catch_unwind)]
pub fn text_content(target: u32) -> Option<String> {
    with(|tree| tree.text_content(node(target)))
}

#[napi(catch_unwind)]
pub fn set_text_content(target: u32, #[napi(ts_arg_type = "string")] value: StackStr) {
    with(|tree| tree.set_text_content(node(target), &value));
}

#[napi(catch_unwind)]
pub fn data(target: u32) -> String {
    with(|tree| tree.data(node(target)).to_owned())
}

#[napi(catch_unwind)]
pub fn set_data(target: u32, #[napi(ts_arg_type = "string")] value: StackStr) {
    with(|tree| tree.set_data(node(target), &value));
}

#[napi(catch_unwind)]
pub fn processing_instruction_target(target: u32) -> String {
    with(|tree| tree.processing_instruction_target(node(target)).to_owned())
}

#[napi(catch_unwind)]
pub fn doctype(target: u32) -> Vec<String> {
    with(|tree| {
        let doctype = tree.doctype(node(target));
        vec![
            doctype.name.clone(),
            doctype.public_id.clone(),
            doctype.system_id.clone(),
        ]
    })
}

#[napi(catch_unwind)]
pub fn template_source(document: u32) -> u32 {
    with(|tree| found(tree.document(node(document)).template_source))
}

#[napi(catch_unwind)]
pub fn element_by_id(root: u32, #[napi(ts_arg_type = "string")] id: StackStr) -> u32 {
    with(|tree| found(tree.element_by_id(node(root), &id)))
}

#[napi(catch_unwind)]
pub fn elements_by_tag_name(
    root: u32,
    #[napi(ts_arg_type = "string")] qualified_name: StackStr,
    html_doc: bool,
) -> Uint32Array {
    with(|tree| {
        Uint32Array::new(
            tree.elements_by_tag_name(node(root), &qualified_name, html_doc)
                .into_iter()
                .map(NodeId::get)
                .collect(),
        )
    })
}

#[napi(catch_unwind)]
pub fn elements_by_class_name(
    root: u32,
    #[napi(ts_arg_type = "string")] class_names: StackStr,
) -> Uint32Array {
    with(|tree| {
        Uint32Array::new(
            tree.elements_by_class_name(node(root), &class_names)
                .into_iter()
                .map(NodeId::get)
                .collect(),
        )
    })
}

#[napi(catch_unwind)]
pub fn offset_parent(element: u32, in_top_layer: bool) -> u32 {
    with(|tree| found(tree.offset_parent(node(element), in_top_layer)))
}

#[napi(catch_unwind)]
pub fn named_candidates(document: u32, name: String) -> Vec<u32> {
    with(|tree| {
        tree.named_candidates(node(document), &name)
            .into_iter()
            .map(NodeId::get)
            .collect()
    })
}

fn select<R>(
    selectors: &str,
    f: impl FnOnce(&Tree, &Selectors) -> R,
) -> std::result::Result<R, DomError> {
    let parsed = SELECTORS.with_borrow_mut(|cache| {
        if let Some(parsed) = cache.get(selectors) {
            return parsed.clone();
        }
        if cache.len() >= SELECTOR_CACHE_LIMIT {
            cache.clear();
        }
        let parsed = Selectors::parse(selectors).map(Rc::new);
        cache.insert(selectors.to_owned(), parsed.clone());
        parsed
    })?;
    Ok(with(|tree| f(tree, &parsed)))
}

#[napi(catch_unwind)]
pub fn query_selector(root: u32, #[napi(ts_arg_type = "string")] selectors: StackStr) -> i32 {
    select(&selectors, |tree, selectors| {
        found(tree.query_selector(node(root), selectors))
    })
    .map_or_else(code, u32::cast_signed)
}

#[napi(catch_unwind)]
pub fn query_selector_all(
    root: u32,
    #[napi(ts_arg_type = "string")] selectors: StackStr,
) -> Option<Uint32Array> {
    select(&selectors, |tree, selectors| {
        tree.query_selector_all(node(root), selectors)
            .into_iter()
            .map(NodeId::get)
            .collect::<Vec<_>>()
    })
    .ok()
    .map(Uint32Array::new)
}

#[napi(catch_unwind)]
pub fn matches(element: u32, #[napi(ts_arg_type = "string")] selectors: StackStr) -> i32 {
    select(&selectors, |tree, selectors| {
        tree.matches(node(element), selectors)
    })
    .map_or_else(code, i32::from)
}

#[napi(catch_unwind)]
pub fn closest(element: u32, #[napi(ts_arg_type = "string")] selectors: StackStr) -> i32 {
    select(&selectors, |tree, selectors| {
        found(tree.closest(node(element), selectors))
    })
    .map_or_else(code, u32::cast_signed)
}

#[napi(catch_unwind)]
pub fn attributes(element: u32) -> Vec<String> {
    with(|tree| {
        tree.attributes(node(element))
            .iter()
            .flat_map(|attribute| {
                [
                    attribute.name.ns.to_string(),
                    attribute
                        .name
                        .prefix
                        .as_ref()
                        .map(ToString::to_string)
                        .unwrap_or_default(),
                    attribute.name.local.to_string(),
                    attribute.value.to_string(),
                ]
            })
            .collect()
    })
}

#[napi(catch_unwind)]
pub fn quirks_mode(document: u32) -> u32 {
    with(|tree| match tree.document(node(document)).quirks_mode {
        QuirksMode::NoQuirks => 0,
        QuirksMode::LimitedQuirks => 1,
        QuirksMode::Quirks => 2,
    })
}

#[napi(catch_unwind)]
pub fn ensure_pre_insert_validity(child: u32, parent: u32, reference: u32) -> i32 {
    with(|tree| {
        status(tree.ensure_pre_insert_validity(node(child), node(parent), optional(reference)))
    })
}

#[napi(catch_unwind)]
pub fn set_control_value(element: u32, value: String) {
    with(|tree| tree.set_control_value(node(element), value));
}

#[napi(catch_unwind)]
#[allow(clippy::cast_possible_truncation)]
pub fn set_scroll_position(element: u32, left: f64, top: f64, scrolled: u32) {
    with(|tree| tree.set_scroll_position(node(element), [left as f32, top as f32], scrolled as u8));
}

#[napi(catch_unwind)]
#[allow(clippy::cast_possible_truncation)]
pub fn layout_snap_destination(element: u32, left: f64, top: f64) -> Vec<f64> {
    with(|tree| {
        tree.snap_destination(node(element), [left as f32, top as f32])
            .map(f64::from)
            .to_vec()
    })
}

#[napi(catch_unwind)]
pub fn set_assigned_nodes(slot: u32, nodes: Vec<u32>) {
    with(|tree| tree.set_assigned_nodes(node(slot), nodes.into_iter().map(node).collect()));
}

#[napi(catch_unwind)]
pub fn ensure_replace_all_validity(child: u32, parent: u32) -> i32 {
    with(|tree| status(tree.ensure_replace_all_validity(node(child), node(parent))))
}

#[napi(catch_unwind)]
pub fn replace_all(parent: u32, child: u32) {
    with(|tree| tree.replace_all(node(parent), optional(child)));
}

#[napi(catch_unwind)]
pub fn clone_node_into(target: u32, document: u32, deep: bool) -> u32 {
    with(|tree| tree.clone_node(node(target), node(document), deep).get())
}

#[napi(catch_unwind)]
pub fn is_valid_attribute_local_name(name: String) -> bool {
    chamdom::is_valid_attribute_local_name(&name)
}

#[napi(catch_unwind)]
pub fn validate_and_extract(
    namespace: Option<String>,
    qualified_name: String,
    element: bool,
) -> Either<Vec<String>, i32> {
    let context = if element {
        NameContext::Element
    } else {
        NameContext::Attribute
    };
    match chamdom::validate_and_extract(namespace.as_deref(), &qualified_name, context) {
        Ok((namespace, prefix, local)) => Either::A(vec![
            namespace.to_string(),
            prefix.map(|prefix| prefix.to_string()).unwrap_or_default(),
            local.to_string(),
        ]),
        Err(error) => Either::B(code(error)),
    }
}

#[napi(catch_unwind)]
pub fn template_contents(element: u32) -> u32 {
    with(|tree| {
        found(
            tree.element(node(element))
                .and_then(chamdom::ElementRecord::template_contents),
        )
    })
}

#[napi(catch_unwind)]
pub fn set_mutation_log(enabled: bool) {
    with(|tree| tree.set_mutation_log(enabled));
}

#[napi(catch_unwind)]
pub fn drain_mutation_log(env: &Env, mut buffer: Uint32Array) -> Result<u32> {
    // SAFETY: JS is blocked on this synchronous call, so nothing else touches the buffer.
    let slice = unsafe { buffer.as_mut() };
    let count = u32::try_from(with(|tree| tree.drain_mutation_log(slice))).unwrap_or(u32::MAX);
    write_back(env, &mut buffer)?;
    Ok(count)
}

#[napi(catch_unwind)]
pub fn move_before(parent: u32, child: u32, reference: u32) -> i32 {
    with(|tree| status(tree.move_before(node(parent), node(child), optional(reference))))
}

#[napi(catch_unwind)]
pub fn attach_shadow(host: u32, flags: u32) -> i32 {
    let init = chamdom::ShadowRootInit {
        mode: if flags & 1 == 0 {
            chamdom::ShadowRootMode::Open
        } else {
            chamdom::ShadowRootMode::Closed
        },
        delegates_focus: flags & 2 != 0,
        slot_assignment: if flags & 4 == 0 {
            chamdom::SlotAssignment::Named
        } else {
            chamdom::SlotAssignment::Manual
        },
        clonable: flags & 8 != 0,
        serializable: flags & 16 != 0,
    };
    if flags & 32 != 0 {
        return with(|tree| {
            tree.attach_user_agent_shadow(node(host), init)
                .get()
                .cast_signed()
        });
    }
    with(|tree| id_or_error(tree.attach_shadow(node(host), init, false)))
}

#[napi(catch_unwind)]
pub fn shadow_root(host: u32) -> u32 {
    with(|tree| found(tree.shadow_root(node(host))))
}

#[napi(catch_unwind)]
pub fn shadow_reference_target(root: u32) -> Option<String> {
    with(|tree| tree.reference_target(node(root)).map(str::to_owned))
}

#[napi(catch_unwind)]
pub fn set_shadow_reference_target(root: u32, value: Option<String>) {
    with(|tree| tree.set_reference_target(node(root), value));
}

#[napi(catch_unwind)]
pub fn shadow_info(root: u32) -> Vec<u32> {
    with(|tree| {
        let record = tree.shadow_record(node(root));
        vec![
            u32::from(record.init.mode == chamdom::ShadowRootMode::Closed),
            u32::from(record.init.delegates_focus),
            u32::from(record.init.slot_assignment == chamdom::SlotAssignment::Manual),
            u32::from(record.init.clonable),
            u32::from(record.init.serializable),
            u32::from(record.declarative),
        ]
    })
}

#[napi(catch_unwind)]
pub fn is_valid_shadow_host(element: u32) -> bool {
    with(|tree| tree.is_valid_shadow_host(node(element)))
}

#[napi(catch_unwind)]
pub fn css_supports(text: String) -> bool {
    chamdom::css_supports(&text)
}

#[napi(catch_unwind)]
pub fn css_supports_declaration(name: String, value: String) -> bool {
    chamdom::css_supports_declaration(&name, &value)
}

#[napi(catch_unwind)]
pub fn style_text(
    context: u32,
    inline: u32,
    #[napi(ts_arg_type = "string")] css: StackStr,
) -> String {
    with(|tree| tree.style_text(node(context), NodeId::new(inline), &css))
}

#[napi(catch_unwind)]
pub fn style_text_commit(
    context: u32,
    element: u32,
    #[napi(ts_arg_type = "string")] css: StackStr,
) -> String {
    with(|tree| {
        let element = node(element);
        let text = tree.style_text(node(context), Some(element), &css);
        let _ = tree.set_attribute_ns(element, None, "style", &text);
        text
    })
}

#[napi(catch_unwind)]
pub fn style_names(context: u32, css: String) -> Vec<String> {
    with(|tree| tree.style_names(node(context), &css))
}

#[napi(catch_unwind)]
pub fn style_value(
    context: u32,
    #[napi(ts_arg_type = "string")] css: StackStr,
    #[napi(ts_arg_type = "string")] name: StackStr,
) -> String {
    with(|tree| tree.style_value(node(context), &css, &name))
}

#[napi(catch_unwind)]
pub fn style_important(
    context: u32,
    #[napi(ts_arg_type = "string")] css: StackStr,
    #[napi(ts_arg_type = "string")] name: StackStr,
) -> bool {
    with(|tree| tree.style_important(node(context), &css, &name))
}

#[napi(catch_unwind)]
pub fn style_set(
    context: u32,
    inline: u32,
    css: String,
    name: String,
    value: String,
    important: bool,
) -> Option<String> {
    with(|tree| {
        tree.style_set(
            node(context),
            NodeId::new(inline),
            &css,
            &name,
            &value,
            important,
        )
    })
}

#[napi(catch_unwind)]
pub fn set_inline_style(
    element: u32,
    #[napi(ts_arg_type = "string")] name: StackStr,
    #[napi(ts_arg_type = "string")] value: StackStr,
    important: bool,
) -> Option<String> {
    with(|tree| tree.set_inline_style(node(element), &name, &value, important))
}

#[napi(catch_unwind)]
pub fn style_remove(context: u32, inline: u32, css: String, name: String) -> Option<Vec<String>> {
    with(|tree| {
        tree.style_remove(node(context), NodeId::new(inline), &css, &name)
            .map(|(text, removed)| vec![text, removed])
    })
}

#[napi(catch_unwind)]
pub fn set_element_state(element: u32, state: BigInt) {
    with(|tree| tree.set_element_state(node(element), state.get_u64().1));
}

#[napi(catch_unwind)]
pub fn set_custom_states(element: u32, states: Vec<String>) {
    with(|tree| tree.set_custom_states(node(element), &states));
}

#[napi(catch_unwind)]
pub fn is_being_rendered(element: u32) -> bool {
    with(|tree| tree.is_being_rendered(node(element)))
}

#[napi(catch_unwind)]
pub fn layout_metrics(
    env: &Env,
    element: u32,
    mut buffer: Float64Array,
    pseudo: Option<String>,
) -> Result<bool> {
    // SAFETY: JS is blocked on this synchronous call, so nothing else touches the buffer.
    let out = unsafe { buffer.as_mut() };
    let found = with(|tree| {
        let Some(metrics) = tree.layout_metrics(node(element), pseudo.as_deref()) else {
            return false;
        };
        let values = metrics
            .rect
            .iter()
            .chain(&metrics.border)
            .chain(&metrics.padding)
            .chain(&metrics.margin)
            .chain(&metrics.scroll)
            .map(|&value| f64::from(value))
            .chain(
                metrics
                    .scroll_from_end
                    .iter()
                    .chain([&metrics.inline])
                    .map(|&flag| if flag { 1.0 } else { 0.0 }),
            );
        for (slot, value) in out.iter_mut().zip(values) {
            *slot = value;
        }
        true
    });
    write_back(env, &mut buffer)?;
    Ok(found)
}

#[napi(catch_unwind)]
pub fn layout_bounding_rect(env: &Env, element: u32, mut buffer: Float64Array) -> Result<bool> {
    // SAFETY: JS is blocked on this synchronous call, so nothing else touches the buffer.
    let out = unsafe { buffer.as_mut() };
    let found = with(|tree| {
        let Some(rect) = tree.layout_bounding_rect(node(element)) else {
            return false;
        };
        for (slot, value) in out.iter_mut().zip(rect) {
            *slot = value;
        }
        true
    });
    write_back(env, &mut buffer)?;
    Ok(found)
}

#[napi(catch_unwind)]
pub fn layout_transform(element: u32) -> Vec<f64> {
    with(|tree| {
        tree.layout_transform(node(element))
            .map(Vec::from)
            .unwrap_or_default()
    })
}

#[napi(catch_unwind)]
pub fn layout_client_rects(element: u32) -> Vec<f64> {
    with(|tree| {
        tree.layout_client_rects(node(element))
            .iter()
            .flatten()
            .map(|&value| f64::from(value))
            .collect()
    })
}

#[napi(catch_unwind)]
pub fn elements_from_point(document: u32, x: f64, y: f64) -> Vec<u32> {
    #[allow(clippy::cast_possible_truncation)]
    with(|tree| {
        tree.elements_from_point(node(document), x as f32, y as f32)
            .into_iter()
            .map(NodeId::get)
            .collect()
    })
}

#[napi(catch_unwind)]
pub fn caret_position_from_point(document: u32, x: f64, y: f64) -> Vec<u32> {
    #[allow(clippy::cast_possible_truncation)]
    with(|tree| {
        tree.caret_position_from_point(node(document), x as f32, y as f32)
            .map(|(node, offset)| vec![node.get(), offset])
            .unwrap_or_default()
    })
}

#[napi(catch_unwind)]
pub fn layout_text_rects(text: u32, start: u32, end: u32) -> Vec<f64> {
    with(|tree| {
        tree.text_range_rects(node(text), start, end)
            .iter()
            .flatten()
            .map(|&value| f64::from(value))
            .collect()
    })
}

#[napi(catch_unwind)]
pub fn control_text_rects(
    element: u32,
    value: String,
    start: u32,
    end: u32,
    wrap: bool,
) -> Vec<f64> {
    with(|tree| {
        tree.control_text_rects(node(element), &value, start, end, wrap)
            .iter()
            .flatten()
            .map(|&value| f64::from(value))
            .collect()
    })
}

#[napi(catch_unwind)]
pub fn control_index_at(element: u32, value: String, x: f64, y: f64, wrap: bool) -> u32 {
    #[allow(clippy::cast_possible_truncation)]
    with(|tree| tree.control_index_at(node(element), &value, x as f32, y as f32, wrap))
}

#[napi(object)]
pub struct PendingImport {
    pub id: u32,
    pub url: String,
    pub sheet: u32,
    pub parent: u32,
}

#[napi(object)]
pub struct FontFaceRule {
    pub sheet: u32,
    pub text: String,
}

#[napi(catch_unwind)]
pub fn font_faces(document: u32) -> Vec<FontFaceRule> {
    with(|tree| {
        tree.font_faces(node(document))
            .into_iter()
            .map(|(sheet, text)| FontFaceRule { sheet, text })
            .collect()
    })
}

#[napi(catch_unwind)]
#[allow(clippy::cast_possible_truncation)]
pub fn register_font(
    family: String,
    data: Uint8Array,
    weight: f64,
    style: f64,
    stretch: f64,
) -> Option<u32> {
    chamdom::register_font(
        &family,
        data.to_vec(),
        [weight as f32, style as f32, stretch as f32],
    )
}

#[napi(catch_unwind)]
pub fn release_font(face: u32) {
    chamdom::release_font(face);
}

#[napi(catch_unwind)]
pub fn derive_font_set(base: u32) -> u32 {
    chamdom::derive_font_set(base)
}

#[napi(catch_unwind)]
pub fn set_font_faces(set: u32, faces: Vec<u32>) {
    chamdom::set_font_faces(set, faces);
}

#[napi(catch_unwind)]
pub fn release_font_set(set: u32) {
    chamdom::release_font_set(set);
}

#[napi(object)]
pub struct FontOptions {
    pub system: bool,
    pub faces: Vec<String>,
    pub data: Vec<Uint8Array>,
    pub generic: Vec<String>,
    pub families: Vec<Vec<String>>,
}

#[napi(catch_unwind)]
pub fn font_set(options: FontOptions) -> u32 {
    chamdom::font_set(chamdom::FontSetup {
        system: options.system,
        faces: options.faces,
        data: options
            .data
            .iter()
            .map(|bytes| std::sync::Arc::new(bytes.to_vec()))
            .collect(),
        generic: options.generic.into_iter().zip(options.families).collect(),
    })
}

#[napi(catch_unwind)]
pub fn set_document_fonts(document: u32, fonts: u32) {
    with(|tree| tree.set_document_fonts(node(document), fonts));
}

#[napi(object)]
pub struct CharacterReference {
    pub length: u32,
    pub value: String,
}

#[napi(catch_unwind)]
pub fn character_reference(input: String) -> Option<CharacterReference> {
    chamdom::character_reference(&input).map(|(length, value)| CharacterReference {
        length: u32::try_from(length).unwrap_or(u32::MAX),
        value,
    })
}

#[napi(catch_unwind)]
#[allow(clippy::cast_possible_truncation)]
pub fn set_image_size(element: u32, natural: Option<Vec<f64>>) {
    let size = natural.map(|values| {
        let value = |index: usize| {
            values
                .get(index)
                .copied()
                .filter(|value| value.is_finite() && *value >= 0.0)
                .map(|value| value as f32)
        };
        NaturalSize {
            width: value(0),
            height: value(1),
            ratio: value(2).filter(|ratio| *ratio > 0.0),
        }
    });
    with(|tree| tree.set_image_size(node(element), size));
}

#[napi(catch_unwind)]
pub fn record_position_options(document: u32) {
    with(|tree| tree.record_position_options(node(document)));
}

#[napi(catch_unwind)]
pub fn set_implicit_anchor(element: u32, anchor: u32) {
    with(|tree| tree.set_implicit_anchor(node(element), NodeId::new(anchor)));
}

#[napi(catch_unwind)]
pub fn take_imports(document: u32) -> Vec<PendingImport> {
    with(|tree| {
        tree.take_imports(node(document))
            .into_iter()
            .map(|import| PendingImport {
                id: import.id,
                url: import.url,
                sheet: import.sheet,
                parent: import.parent,
            })
            .collect()
    })
}

#[napi(object)]
pub struct ImportInfo {
    pub href: String,
    pub media: String,
    pub layer: Option<String>,
    pub supports: Option<String>,
    pub sheet: u32,
    pub failed: bool,
}

#[napi(catch_unwind)]
pub fn import_info(sheet: u32, key: u32) -> Option<ImportInfo> {
    with(|tree| {
        tree.import_info(sheet, key).map(|info| ImportInfo {
            href: info.href,
            media: info.media,
            layer: info.layer,
            supports: info.supports,
            sheet: info.sheet,
            failed: info.failed,
        })
    })
}

#[napi(catch_unwind)]
pub fn resolve_import(id: u32, text: Option<String>) -> Vec<String> {
    with(|tree| tree.resolve_import(id, text.as_deref()))
}

#[napi(object)]
pub struct StyleBlock {
    pub source: String,
    pub errors: Vec<String>,
    pub imports: Vec<String>,
}

#[napi(catch_unwind)]
pub fn update_style_block(element: u32) -> StyleBlock {
    with(|tree| {
        let update = tree.update_style_block(node(element));
        StyleBlock {
            source: update.source,
            errors: update.errors,
            imports: update.imports,
        }
    })
}

#[napi(catch_unwind)]
pub fn css_property_names() -> Vec<&'static str> {
    chamdom::css_property_names()
}

#[napi(catch_unwind)]
pub fn pseudo_element_name(text: String) -> Option<String> {
    chamdom::pseudo_element_name(&text)
}

#[napi(catch_unwind)]
pub fn computed_custom_property_names(element: u32, pseudo: Option<String>) -> Vec<String> {
    with(|tree| tree.computed_custom_property_names(node(element), pseudo.as_deref()))
}

#[napi(catch_unwind)]
pub fn computed_value(
    element: u32,
    #[napi(ts_arg_type = "string")] property: StackStr,
    #[napi(ts_arg_type = "string | undefined | null")] pseudo: Option<StackStr>,
) -> Option<String> {
    with(|tree| tree.computed_value(node(element), &property, pseudo.as_deref()))
}

#[napi(catch_unwind)]
pub fn physical_property(element: u32, property: String, pseudo: Option<String>) -> Option<String> {
    with(|tree| tree.physical_property(node(element), &property, pseudo.as_deref()))
        .map(str::to_owned)
}

#[napi(catch_unwind)]
pub fn in_flat_tree(node_id: u32) -> bool {
    with(|tree| tree.in_flat_tree(node(node_id)))
}

#[napi(catch_unwind)]
pub fn containing_block(element: u32) -> u32 {
    with(|tree| found(tree.containing_block(node(element))))
}

#[napi(catch_unwind)]
pub fn resolved_value(element: u32, property: String, pseudo: Option<String>) -> Option<String> {
    with(|tree| tree.resolved_value(node(element), &property, pseudo.as_deref()))
}

#[napi(catch_unwind)]
pub fn match_media(document: u32, query: String) -> bool {
    with(|tree| tree.match_media(node(document), &query))
}

#[napi(catch_unwind)]
pub fn source_size(document: u32, sizes: String) -> Vec<f64> {
    let size = with(|tree| tree.source_size(node(document), &sizes));
    vec![
        f64::from(size.width),
        size.height.map_or(f64::NAN, f64::from),
        match size.fit {
            None => 0.0,
            Some(SourceFit::Contain) => 1.0,
            Some(SourceFit::Cover) => 2.0,
        },
    ]
}

#[napi(catch_unwind)]
pub fn set_preference(document: u32, name: String, value: String) {
    with(|tree| tree.set_preference(node(document), &name, &value));
}

#[napi(catch_unwind)]
pub fn match_container(element: u32, query: String) -> bool {
    with(|tree| tree.match_container(node(element), &query))
}

#[napi(catch_unwind)]
pub fn container_query_text(document: u32, query: String) -> String {
    with(|tree| tree.container_query_text(node(document), &query))
}

#[napi(catch_unwind)]
pub fn media_text(document: u32, query: String) -> String {
    with(|tree| tree.media_text(node(document), &query))
}

#[napi(catch_unwind)]
#[allow(clippy::cast_possible_truncation)]
pub fn set_viewport(document: u32, width: f64, height: f64, screen_width: f64, screen_height: f64) {
    with(|tree| {
        tree.set_viewport(
            node(document),
            (width as f32, height as f32),
            (screen_width as f32, screen_height as f32),
        );
    });
}

#[napi(catch_unwind)]
pub fn script_line(script: u32) -> u32 {
    with(|tree| tree.script_line(node(script)))
}

#[napi(catch_unwind)]
pub fn take_resources() -> Uint32Array {
    Uint32Array::new(with(Tree::take_resources))
}

#[napi(catch_unwind)]
pub fn take_removed_frames() -> Uint32Array {
    Uint32Array::new(with(Tree::take_removed_frames))
}

#[napi(catch_unwind)]
pub fn set_link_source(element: u32, source: Option<String>, url: Option<String>) {
    with(|tree| tree.set_link_source(node(element), source, url.as_deref()));
}

#[napi(catch_unwind)]
pub fn sheet_for_owner(element: u32) -> u32 {
    with(|tree| tree.sheet_for_owner(node(element)))
}

#[napi(catch_unwind)]
pub fn document_sheets(document: u32) -> Uint32Array {
    Uint32Array::new(with(|tree| tree.document_sheets(node(document))))
}

#[napi(catch_unwind)]
pub fn create_sheet(document: u32, media: Option<String>, base: Option<String>) -> u32 {
    with(|tree| tree.create_sheet(node(document), media.as_deref(), base.as_deref()))
}

#[napi(catch_unwind)]
pub fn replace_sheet(sheet: u32, source: String) -> bool {
    with(|tree| tree.replace_sheet(sheet, &source))
}

#[napi(catch_unwind)]
pub fn set_adopted_sheets(document: u32, sheets: Vec<u32>) {
    with(|tree| tree.set_adopted_sheets(node(document), sheets));
}

#[napi(catch_unwind)]
pub fn sheet_owner(sheet: u32) -> u32 {
    with(|tree| found(tree.sheet_owner(sheet)))
}

#[napi(catch_unwind)]
pub fn sheet_disabled(sheet: u32) -> bool {
    with(|tree| tree.sheet_disabled(sheet))
}

#[napi(catch_unwind)]
pub fn set_sheet_disabled(sheet: u32, disabled: bool) {
    with(|tree| tree.set_sheet_disabled(sheet, disabled));
}

#[napi(catch_unwind)]
pub fn sheet_media(sheet: u32) -> String {
    with(|tree| tree.sheet_media(sheet))
}

#[napi(catch_unwind)]
pub fn sheet_rules(sheet: u32, parent: u32) -> Vec<u32> {
    with(|tree| {
        tree.sheet_rules(sheet, parent)
            .into_iter()
            .flat_map(|(key, kind)| [key, kind])
            .collect()
    })
}

#[napi(catch_unwind)]
pub fn retain_sheet(sheet: u32) {
    with(|tree| tree.retain_sheet(sheet));
}

#[napi(catch_unwind)]
pub fn release_sheet(sheet: u32) {
    with(|tree| tree.release_sheet(sheet));
}

#[napi(catch_unwind)]
pub fn forget_rule(sheet: u32, key: u32) {
    with(|tree| tree.forget_rule(sheet, key));
}

#[napi(catch_unwind)]
pub fn rule_text(sheet: u32, key: u32) -> String {
    with(|tree| tree.rule_text(sheet, key))
}

#[napi(catch_unwind)]
pub fn insert_rule(sheet: u32, parent: u32, text: String, index: u32) -> i32 {
    with(|tree| status(tree.insert_rule(sheet, parent, &text, index as usize)))
}

#[napi(catch_unwind)]
pub fn delete_rule(sheet: u32, parent: u32, index: u32) -> i32 {
    with(|tree| status(tree.delete_rule(sheet, parent, index as usize)))
}

#[napi(catch_unwind)]
pub fn rule_selector(sheet: u32, key: u32) -> String {
    with(|tree| tree.rule_selector(sheet, key))
}

#[napi(catch_unwind)]
pub fn set_rule_selector(sheet: u32, key: u32, text: String) -> bool {
    with(|tree| tree.set_rule_selector(sheet, key, &text))
}

#[napi(catch_unwind)]
pub fn rule_declarations(sheet: u32, key: u32) -> Option<String> {
    with(|tree| tree.rule_declarations(sheet, key))
}

#[napi(catch_unwind)]
pub fn rule_style_names(sheet: u32, key: u32) -> Vec<String> {
    with(|tree| tree.rule_style_names(sheet, key))
}

#[napi(catch_unwind)]
pub fn rule_style_value(sheet: u32, key: u32, name: String) -> String {
    with(|tree| tree.rule_style_value(sheet, key, &name))
}

#[napi(catch_unwind)]
pub fn rule_style_important(sheet: u32, key: u32, name: String) -> bool {
    with(|tree| tree.rule_style_important(sheet, key, &name))
}

#[napi(catch_unwind)]
pub fn counter_style_descriptor(sheet: u32, key: u32, name: String) -> String {
    with(|tree| tree.counter_style_descriptor(sheet, key, &name))
}

#[napi(catch_unwind)]
pub fn set_counter_style_descriptor(sheet: u32, key: u32, name: String, value: String) {
    with(|tree| tree.set_counter_style_descriptor(sheet, key, &name, &value));
}

#[napi(catch_unwind)]
pub fn font_face_text(sheet: u32, key: u32) -> String {
    with(|tree| tree.font_face_text(sheet, key))
}

#[napi(catch_unwind)]
pub fn set_font_face_text(sheet: u32, key: u32, text: String) {
    with(|tree| tree.set_font_face_text(sheet, key, &text));
}

#[napi(catch_unwind)]
pub fn font_face_names(sheet: u32, key: u32) -> Vec<String> {
    with(|tree| tree.font_face_names(sheet, key))
}

#[napi(catch_unwind)]
pub fn font_face_descriptor(sheet: u32, key: u32, name: String) -> String {
    with(|tree| tree.font_face_descriptor(sheet, key, &name))
}

#[napi(catch_unwind)]
pub fn set_font_face_descriptor(sheet: u32, key: u32, name: String, value: String) -> bool {
    with(|tree| tree.set_font_face_descriptor(sheet, key, &name, &value))
}

#[napi(catch_unwind)]
pub fn remove_font_face_descriptor(sheet: u32, key: u32, name: String) -> String {
    with(|tree| tree.remove_font_face_descriptor(sheet, key, &name))
}

#[napi(catch_unwind)]
pub fn set_rule_declarations(sheet: u32, key: u32, css: String) -> bool {
    with(|tree| tree.set_rule_declarations(sheet, key, &css))
}

#[napi(catch_unwind)]
pub fn set_keyframes_name(sheet: u32, key: u32, name: String) {
    with(|tree| tree.set_keyframes_name(sheet, key, &name));
}

#[napi(catch_unwind)]
pub fn append_keyframe(sheet: u32, key: u32, text: String) {
    with(|tree| tree.append_keyframe(sheet, key, &text));
}

#[napi(catch_unwind)]
pub fn delete_keyframe(sheet: u32, key: u32, selector: String) {
    with(|tree| tree.delete_keyframe(sheet, key, &selector));
}

#[napi(catch_unwind)]
pub fn find_keyframe(sheet: u32, key: u32, selector: String) -> u32 {
    with(|tree| tree.find_keyframe(sheet, key, &selector))
}

#[napi(catch_unwind)]
pub fn set_media(sheet: u32, key: u32, text: String) -> bool {
    with(|tree| tree.set_media(sheet, key, &text))
}

#[napi(catch_unwind)]
pub fn rule_scope(sheet: u32, key: u32) -> Vec<Option<String>> {
    with(|tree| tree.rule_scope(sheet, key))
}

#[napi(catch_unwind)]
pub fn rule_names(sheet: u32, key: u32) -> Vec<String> {
    with(|tree| tree.rule_names(sheet, key))
}

#[napi(catch_unwind)]
pub fn rule_condition(sheet: u32, key: u32) -> String {
    with(|tree| tree.rule_condition(sheet, key))
}

#[napi(catch_unwind)]
pub fn set_rule_property(
    sheet: u32,
    key: u32,
    name: String,
    value: String,
    important: bool,
) -> bool {
    with(|tree| tree.set_rule_property(sheet, key, &name, &value, important))
}

#[napi(catch_unwind)]
pub fn rule_matches(sheet: u32, key: u32) -> bool {
    with(|tree| tree.rule_matches(sheet, key))
}

#[napi(catch_unwind)]
pub fn rule_container_conditions(sheet: u32, key: u32) -> Vec<String> {
    with(|tree| tree.rule_container_conditions(sheet, key))
}

#[napi(catch_unwind)]
pub fn take_adopted() -> Uint32Array {
    Uint32Array::new(with(Tree::take_adopted))
}

#[napi(catch_unwind)]
pub fn is_template_owner(document: u32) -> bool {
    with(|tree| tree.is_template_owner(node(document)))
}

#[napi(catch_unwind)]
pub fn connected_frames() -> Uint32Array {
    Uint32Array::new(with(|tree| {
        tree.connected_frames()
            .into_iter()
            .map(NodeId::get)
            .collect()
    }))
}

#[napi(catch_unwind)]
pub fn release_detached(env: &Env, root: u32) -> Uint32Array {
    Uint32Array::new(with(|tree| {
        let released = tree
            .release_detached(node(root))
            .into_iter()
            .map(NodeId::get)
            .collect();
        sync_external_memory(*env, tree);
        released
    }))
}

#[napi(catch_unwind)]
pub fn release_documents(env: &Env, documents: Vec<u32>) -> Uint32Array {
    let documents: Vec<NodeId> = documents.into_iter().filter_map(NodeId::new).collect();
    Uint32Array::new(with(|tree| {
        let released = tree
            .release_documents(&documents)
            .into_iter()
            .map(NodeId::get)
            .collect();
        sync_external_memory(*env, tree);
        released
    }))
}

#[napi(catch_unwind)]
pub fn estimated_memory_bytes() -> i64 {
    with(|tree| i64::try_from(tree.estimated_memory_bytes()).unwrap_or(i64::MAX))
}

#[napi(catch_unwind)]
pub fn parse_xml(env: &Env, xml: String) -> Either<u32, String> {
    with(|tree| match tree.parse_xml_document(&xml) {
        Ok(document) => {
            sync_external_memory(*env, tree);
            Either::A(document.get())
        }
        Err(message) => Either::B(message),
    })
}

#[napi(catch_unwind)]
pub fn serialize_xml(target: u32, require_well_formed: bool) -> Either<String, i32> {
    with(
        |tree| match tree.serialize_xml(node(target), require_well_formed) {
            Ok(markup) => Either::A(markup),
            Err(error) => Either::B(code(error)),
        },
    )
}

#[napi(catch_unwind)]
pub fn serialize_xml_children(target: u32, require_well_formed: bool) -> Either<String, i32> {
    with(
        |tree| match tree.serialize_xml_children(node(target), require_well_formed) {
            Ok(markup) => Either::A(markup),
            Err(error) => Either::B(code(error)),
        },
    )
}

#[napi(object)]
pub struct KeyframeData {
    pub offset: f64,
    pub range: String,
    pub range_offset: f64,
    pub easing: String,
    pub composite: u32,
    pub properties: Vec<String>,
    pub values: Vec<String>,
}

#[napi(object)]
pub struct AnimationChangeData {
    pub kind: u32,
    pub id: u32,
    pub effect: u32,
    pub element: u32,
    pub pseudo: Option<String>,
    pub name: String,
    pub paused: bool,
    pub values: Vec<String>,
}

#[napi(catch_unwind)]
pub fn parse_easing(text: String) -> Option<String> {
    chamdom::parse_easing(&text).map(|(_, text)| text)
}

#[napi(catch_unwind)]
pub fn animatable_property(name: String) -> Option<String> {
    chamdom::animatable_property(&name)
}

#[napi(catch_unwind)]
pub fn animation_create() -> u32 {
    with(Tree::animation_create)
}

#[napi(catch_unwind)]
pub fn animation_set_effect(id: u32, effect: u32) {
    with(|tree| tree.animation_set_effect(id, (effect != 0).then_some(effect)));
}

#[napi(catch_unwind)]
pub fn animation_set_timeline(
    id: u32,
    document: u32,
    timeline: u32,
    origin: f64,
    range_start: f64,
    range_end: f64,
) {
    with(|tree| {
        tree.animation_set_timeline(
            id,
            optional(document),
            timeline,
            origin,
            [range_start, range_end],
        );
    });
}

#[napi(catch_unwind)]
pub fn animation_css_index(id: u32) -> i32 {
    with(|tree| tree.animation_css_index(id))
}

#[napi(catch_unwind)]
pub fn animation_set_named_ranges(id: u32, values: Vec<f64>) {
    with(|tree| tree.animation_set_named_ranges(id, &values));
}

#[napi(catch_unwind)]
pub fn animation_set_removed(id: u32, removed: bool) {
    with(|tree| tree.animation_set_removed(id, removed));
}

#[napi(catch_unwind)]
pub fn effect_set_iteration_composite(id: u32, accumulate: bool) {
    with(|tree| tree.effect_set_iteration_composite(id, accumulate));
}

#[napi(catch_unwind)]
pub fn effect_target_properties(id: u32) -> Vec<String> {
    with(|tree| tree.effect_target_properties(id))
}

#[napi(catch_unwind)]
pub fn animation_set_timing(id: u32, start: f64, hold: f64, rate: f64) {
    with(|tree| tree.animation_set_timing(id, start, hold, rate));
}

#[napi(catch_unwind)]
pub fn animation_disown(id: u32) {
    with(|tree| tree.animation_disown(id));
}

#[napi(catch_unwind)]
pub fn animation_drop(id: u32) {
    with(|tree| tree.animation_drop(id));
}

#[napi(catch_unwind)]
pub fn animation_commit_values(id: u32) -> Option<Vec<String>> {
    with(|tree| tree.animation_commit_values(id)).map(|values| {
        values
            .into_iter()
            .flat_map(|(name, value)| [name, value])
            .collect()
    })
}

#[napi(catch_unwind)]
pub fn effect_create() -> u32 {
    with(Tree::effect_create)
}

#[napi(catch_unwind)]
pub fn effect_drop(id: u32) {
    with(|tree| tree.effect_drop(id));
}

#[napi(catch_unwind)]
pub fn effect_set_target(id: u32, element: u32, pseudo: Option<String>) {
    with(|tree| tree.effect_set_target(id, optional(element), pseudo.as_deref()));
}

#[napi(catch_unwind)]
pub fn effect_set_timing(id: u32, values: Vec<f64>, easing: String, overridden: u32) {
    with(|tree| tree.effect_set_timing(id, &values, &easing, overridden));
}

#[napi(catch_unwind)]
pub fn effect_timing(id: u32) -> Option<Vec<Either<f64, String>>> {
    with(|tree| tree.effect_timing(id)).map(|(values, easing)| {
        values
            .into_iter()
            .map(Either::A)
            .chain([Either::B(easing)])
            .collect()
    })
}

#[napi(catch_unwind)]
pub fn effect_computed_timing(
    id: u32,
    local: f64,
    rate: f64,
    length: f64,
    inclusive: bool,
) -> Float64Array {
    Float64Array::new(with(|tree| {
        tree.effect_computed_timing(id, local, rate, length, inclusive)
    }))
}

#[napi(catch_unwind)]
pub fn effect_set_composite(id: u32, composite: u32) {
    with(|tree| tree.effect_set_composite(id, composite));
}

#[napi(catch_unwind)]
pub fn effect_set_keyframes(id: u32, keyframes: Vec<KeyframeData>) {
    let keyframes = keyframes
        .into_iter()
        .map(|keyframe| chamdom::KeyframeInput {
            offset: keyframe.offset,
            range: keyframe.range,
            range_offset: keyframe.range_offset,
            easing: keyframe.easing,
            composite: keyframe.composite,
            properties: keyframe.properties,
            values: keyframe.values,
        })
        .collect();
    with(|tree| tree.effect_set_keyframes(id, keyframes));
}

#[napi(catch_unwind)]
pub fn effect_keyframes(id: u32) -> Vec<KeyframeData> {
    with(|tree| tree.effect_keyframes(id))
        .into_iter()
        .map(|keyframe| KeyframeData {
            offset: keyframe.offset,
            range: keyframe.range,
            range_offset: keyframe.range_offset,
            easing: keyframe.easing,
            composite: keyframe.composite,
            properties: keyframe.properties,
            values: keyframe.values,
        })
        .collect()
}

#[napi(catch_unwind)]
pub fn has_animation_changes() -> bool {
    with(|tree| tree.has_animation_changes())
}

#[napi(catch_unwind)]
pub fn take_animation_changes() -> Vec<AnimationChangeData> {
    with(Tree::take_animation_changes)
        .into_iter()
        .map(|change| AnimationChangeData {
            kind: change.kind,
            id: change.id,
            effect: change.effect,
            element: change.element,
            pseudo: change.pseudo,
            name: change.name,
            paused: change.paused,
            values: change.values,
        })
        .collect()
}

#[napi(catch_unwind)]
pub fn set_timeline_time(timeline: u32, time: f64) {
    with(|tree| tree.set_timeline_time(timeline, time));
}

#[napi(catch_unwind)]
pub fn flush_animations(document: u32) {
    with(|tree| tree.flush_animations(node(document)));
}

#[napi(catch_unwind)]
pub fn may_animate(document: u32) -> bool {
    with(|tree| tree.may_animate(node(document)))
}

#[napi(catch_unwind)]
pub fn note_may_animate(document: u32) {
    with(|tree| tree.note_may_animate(node(document)));
}

#[napi(catch_unwind)]
pub fn registrable_domain(host: String) -> Option<String> {
    psl::domain_str(&host).map(str::to_owned)
}
