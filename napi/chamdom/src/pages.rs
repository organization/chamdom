use std::cell::RefCell;
use std::mem;
use std::ptr::{self, NonNull};
use std::sync::atomic::AtomicU32;

use chamdom::{Page, Tree};
use napi::bindgen_prelude::{Env, Error, Result, Status, Unknown};
use napi::sys;

#[derive(Default)]
struct Buffers {
    envs: Vec<sys::napi_env>,
    references: Vec<sys::napi_ref>,
}

thread_local! {
    static BUFFERS: RefCell<Buffers> = RefCell::default();
}

fn check(status: sys::napi_status, call: &str) {
    assert_eq!(status, sys::Status::napi_ok, "{call} failed");
}

fn allocate(len: usize) -> Page {
    BUFFERS.with_borrow_mut(|buffers| {
        let env = *buffers
            .envs
            .last()
            .expect("the tree only lives while an env is attached");
        let mut data = ptr::null_mut();
        let mut buffer = ptr::null_mut();
        let mut reference = ptr::null_mut();
        // SAFETY: `env` is attached to this thread, and the tree only grows inside a call from
        // JS, where a handle scope is open.
        unsafe {
            check(
                sys::napi_create_arraybuffer(
                    env,
                    len * mem::size_of::<AtomicU32>(),
                    &raw mut data,
                    &raw mut buffer,
                ),
                "napi_create_arraybuffer",
            );
            check(
                sys::napi_create_reference(env, buffer, 1, &raw mut reference),
                "napi_create_reference",
            );
        }
        buffers.references.push(reference);
        let cells = NonNull::new(data.cast::<AtomicU32>())
            .filter(|cells| cells.is_aligned())
            .expect("ArrayBuffer memory is aligned for u32");
        // SAFETY: a new ArrayBuffer is zeroed, and the store of a fixed-length ArrayBuffer does
        // not move. `reference` keeps the buffer alive until `detach` has dropped the tree, and
        // JS only runs on this thread while no Rust code touches the page.
        unsafe { Page::from_raw(NonNull::slice_from_raw_parts(cells, len)) }
    })
}

fn hand_over(from: sys::napi_env, to: sys::napi_env, references: &mut [sys::napi_ref]) {
    let mut scope = ptr::null_mut();
    // SAFETY: both envs are attached to this thread and share its isolate, and every reference
    // was created in `from`.
    unsafe {
        check(
            sys::napi_open_handle_scope(to, &raw mut scope),
            "napi_open_handle_scope",
        );
        for reference in references {
            let mut buffer = ptr::null_mut();
            let mut moved = ptr::null_mut();
            check(
                sys::napi_get_reference_value(from, *reference, &raw mut buffer),
                "napi_get_reference_value",
            );
            check(
                sys::napi_create_reference(to, buffer, 1, &raw mut moved),
                "napi_create_reference",
            );
            check(
                sys::napi_delete_reference(from, *reference),
                "napi_delete_reference",
            );
            *reference = moved;
        }
        check(
            sys::napi_close_handle_scope(to, scope),
            "napi_close_handle_scope",
        );
    }
}

pub fn attach(env: &Env) -> Result<()> {
    let raw = env.raw();
    let first = BUFFERS.with_borrow_mut(|buffers| {
        if let Some(&owner) = buffers.envs.last() {
            hand_over(owner, raw, &mut buffers.references);
        }
        buffers.envs.push(raw);
        buffers.envs.len() == 1
    });
    if first {
        crate::TREE.set(Tree::with_pages(allocate));
    }
    env.add_env_cleanup_hook(raw, detach)?;
    Ok(())
}

fn detach(env: sys::napi_env) {
    let references = BUFFERS.with_borrow_mut(|buffers| {
        let owner = buffers.envs.last() == Some(&env);
        buffers.envs.retain(|&other| other != env);
        match buffers.envs.last() {
            Some(&next) if owner => hand_over(env, next, &mut buffers.references),
            Some(_) => {}
            None => return Some(mem::take(&mut buffers.references)),
        }
        None
    });
    let Some(references) = references else { return };
    drop(crate::TREE.take());
    crate::reset_external_memory();
    for reference in references {
        // SAFETY: `env` is alive while its cleanup hook runs, it created `reference`, and the
        // tree that used the buffer is gone.
        check(
            unsafe { sys::napi_delete_reference(env, reference) },
            "napi_delete_reference",
        );
    }
}

pub fn share(env: &Env, index: usize) -> Result<Unknown<'_>> {
    BUFFERS.with_borrow(|buffers| {
        let (Some(&owner), Some(&reference)) = (buffers.envs.last(), buffers.references.get(index))
        else {
            return Err(Error::new(Status::InvalidArg, "no such page"));
        };
        let mut buffer = ptr::null_mut();
        // SAFETY: `owner` is attached to this thread and created `reference`.
        napi::check_status!(unsafe {
            sys::napi_get_reference_value(owner, reference, &raw mut buffer)
        })?;
        // SAFETY: `buffer` is a live ArrayBuffer in the isolate that `env` belongs to.
        Ok(unsafe { Unknown::from_raw_unchecked(env.raw(), buffer) })
    })
}
