//! SovNAS encryption formats, version 2.
//!
//! The normative spec is `docs/encryption.md`; names here follow it.  This
//! library does no I/O and gets its randomness from the caller, so the same
//! code runs in the daemon, on the command line and in the browser.
//!
//! Everything that opens something returns an `Option`: `None` means "not
//! ours, wrong key, or tampered with", which are deliberately one answer.

#![forbid(unsafe_code)]

pub mod dir;
pub mod file;
pub mod lan;
pub mod names;
pub mod prim;
pub mod ring;
pub mod share;

pub use prim::{Key, Rng};
