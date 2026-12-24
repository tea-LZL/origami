//! Origami mail core: backend abstraction, sync engine, local store.
//!
//! This crate is UI-agnostic. The Tauri shell (`origami-app`) and the debug
//! CLI (`origami-cli`) both build on top of it. See `docs/PLAN.md`.

pub mod backend;
pub mod blob;
pub mod compose;
pub mod config;
pub mod error;
pub mod imap;
pub mod message;
pub mod model;
pub mod oauth;
pub mod prefetch_queue;
mod private_fs;
pub mod provider_hints;
pub mod redact;
pub mod rules;
pub mod security;
pub mod sieve;
pub mod smtp;
pub mod store;
pub mod sync;
pub mod threading;
pub mod verification_code;

pub use backend::{MailBackend, SmtpSender};

/// Abort the process when `ORIGAMI_CRASH_AT` names this point.
///
/// Debug/test builds only; release builds compile the check out. Used by the
/// crash-consistency harness to stop inside a transaction without unwinding.
#[doc(hidden)]
#[inline]
pub fn crash_point(name: &str) {
    #[cfg(debug_assertions)]
    if std::env::var("ORIGAMI_CRASH_AT").as_deref() == Ok(name) {
        std::process::abort();
    }
    let _ = name;
}
pub use error::{Error, Result};

/// Core crate version, surfaced to the UI for diagnostics.
pub fn version() -> &'static str {
    env!("CARGO_PKG_VERSION")
}
