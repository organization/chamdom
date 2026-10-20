#![allow(clippy::needless_pass_by_value)]

use std::cell::RefCell;
use std::mem;

use chamdom::{Atoms, DomError, Field, NodeId, Page, Tree};
use napi::bindgen_prelude::{ArrayBuffer, Env, Error, Result};
use napi_derive::napi;

thread_local! {
    static ATOMS: RefCell<Atoms> = RefCell::default();
    static TREES: RefCell<Vec<Tree>> = const { RefCell::new(Vec::new()) };
}

const FIELDS: [Field; Field::COUNT] = [
    Field::Parent,
    Field::FirstChild,
    Field::LastChild,
    Field::PreviousSibling,
    Field::NextSibling,
    Field::Kind,
    Field::Name,
    Field::ChildVersion,
];

fn with_tree<R>(store: u32, f: impl FnOnce(&mut Tree) -> R) -> R {
    TREES.with_borrow_mut(|trees| f(&mut trees[store as usize]))
}

fn node(raw: u32) -> NodeId {
    NodeId::new(raw).expect("JS passes a non-zero node id")
}

fn status(result: std::result::Result<(), DomError>) -> u32 {
    match result {
        Ok(()) => 0,
        Err(DomError::HierarchyRequest) => 1,
        Err(DomError::NotFound) => 2,
    }
}

fn share(env: &Env, page: Page) -> Result<ArrayBuffer<'_>> {
    let data = page.as_ptr().cast_mut().cast::<u8>();
    let len = mem::size_of_val(&*page);
    // SAFETY: the finalizer owns `page`, so the allocation outlives the ArrayBuffer.
    // Rust touches the memory through atomics and only while JS is not running.
    let buffer =
        unsafe { ArrayBuffer::from_external(env, data, len, page, |_, page: Page| drop(page)) }?;
    if buffer.as_ptr() == data.cast_const() {
        Ok(buffer)
    } else {
        Err(Error::from_reason(
            "chamdom needs a runtime that allows external ArrayBuffers",
        ))
    }
}

#[napi]
pub fn create_store() -> u32 {
    TREES.with_borrow_mut(|trees| {
        let mut tree = Tree::default();
        tree.create_document();
        trees.push(tree);
        u32::try_from(trees.len() - 1).expect("fewer than u32::MAX stores")
    })
}

#[napi]
pub fn intern(name: String) -> u32 {
    ATOMS.with_borrow_mut(|atoms| atoms.intern(&name))
}

#[napi]
pub fn header(env: &Env, store: u32) -> Result<ArrayBuffer<'_>> {
    share(env, with_tree(store, |tree| tree.header().clone()))
}

#[napi]
pub fn page(env: &Env, store: u32, index: u32) -> Result<ArrayBuffer<'_>> {
    share(
        env,
        with_tree(store, |tree| tree.pages()[index as usize].clone()),
    )
}

#[napi]
pub fn reserve(store: u32, slots: u32) {
    with_tree(store, |tree| tree.reserve(slots as usize));
}

#[napi]
pub fn get(store: u32, id: u32, field: u32) -> u32 {
    with_tree(store, |tree| tree.get(node(id), FIELDS[field as usize]))
}

#[napi]
pub fn create_element(store: u32, name: u32) -> u32 {
    with_tree(store, |tree| tree.create_element(name).get())
}

#[napi]
pub fn create_text(store: u32, data: String) -> u32 {
    with_tree(store, |tree| tree.create_text(&data).get())
}

#[napi]
pub fn insert_before(store: u32, parent: u32, id: u32, child: u32) -> u32 {
    with_tree(store, |tree| {
        status(tree.insert_before(node(parent), node(id), NodeId::new(child)))
    })
}

#[napi]
pub fn remove_child(store: u32, parent: u32, child: u32) -> u32 {
    with_tree(store, |tree| {
        status(tree.remove_child(node(parent), node(child)))
    })
}

#[napi]
pub fn get_attribute(store: u32, element: u32, name: u32) -> Option<String> {
    with_tree(store, |tree| {
        tree.attribute(node(element), name).map(str::to_owned)
    })
}

#[napi]
pub fn set_attribute(store: u32, element: u32, name: u32, value: String) {
    with_tree(store, |tree| {
        tree.set_attribute(node(element), name, &value);
    });
}

#[napi]
pub fn text_content(store: u32, id: u32) -> Option<String> {
    with_tree(store, |tree| tree.text_content(node(id)))
}

#[napi]
pub fn set_text_content(store: u32, id: u32, value: String) {
    with_tree(store, |tree| tree.set_text_content(node(id), &value));
}
