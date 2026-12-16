//! Kinds of mention that other modules find.
//! A module registers a [`SearchHook`] when the server starts.
//! `mentions.search` then asks it, as the caller, for hits of its kind, after people and pages.
//! Tasks registers `task`, which its engine finds.

use std::fmt::Debug;
use std::future::Future;
use std::pin::Pin;
use std::sync::{PoisonError, RwLock};

use omz_core::{Actor, AppState, Result};

/// What a hook is asked.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct HookQuery {
    /// The caller's words, trimmed. Empty asks for everything; a hook may then answer nothing.
    pub q: String,
    /// How many of its hits, best first, to skip.
    pub offset: usize,
    /// The most hits to answer after those.
    pub take: usize,
}

/// One thing to mention, of the hook's kind.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct HookHit {
    /// The id stored in the markup, `@[label](<kind>:<id>)`.
    pub id: String,
    /// The name shown after `@`.
    pub label: String,
    /// A second line, such as a task's ref.
    pub detail: String,
    /// The app path that opens it.
    pub url: String,
}

pub type HookFuture<'a> = Pin<Box<dyn Future<Output = Result<Vec<HookHit>>> + Send + 'a>>;

/// A kind of mention a module finds on its own.
pub trait SearchHook: Debug + Send + Sync + 'static {
    /// The kind, as written in markup: `task` in `@[Pour the slab](task:<id>)`.
    /// `person` and `doc` belong to the mentions module and stay its own.
    fn kind(&self) -> &'static str;
    /// The module that must be on for the kind to add hits.
    fn module(&self) -> &'static str;
    /// The permission that lets the caller search the kind, named when they lack it.
    fn permission(&self) -> &'static str;
    /// Whether the caller may search the kind.
    fn readable_by(&self, actor: &Actor) -> bool;
    /// The hits for `query`, found as `actor`.
    /// An error leaves the kind out of the answer, so people and pages still come back.
    fn search<'a>(
        &'a self,
        state: &'a AppState,
        actor: &'a Actor,
        query: &'a HookQuery,
    ) -> HookFuture<'a>;
}

static HOOKS: RwLock<Vec<&'static dyn SearchHook>> = RwLock::new(Vec::new());

/// Adds `hook`, in place of a hook registered before with the same kind.
pub fn register(hook: &'static dyn SearchHook) {
    let mut hooks = HOOKS.write().unwrap_or_else(PoisonError::into_inner);
    match hooks.iter_mut().find(|known| known.kind() == hook.kind()) {
        Some(known) => *known = hook,
        None => hooks.push(hook),
    }
}

/// The hook of `kind`, when one is registered.
pub fn find(kind: &str) -> Option<&'static dyn SearchHook> {
    all().into_iter().find(|hook| hook.kind() == kind)
}

/// Every registered hook, in the order they were first registered.
pub(crate) fn all() -> Vec<&'static dyn SearchHook> {
    HOOKS.read().unwrap_or_else(PoisonError::into_inner).clone()
}
