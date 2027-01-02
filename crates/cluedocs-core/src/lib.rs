//! ClueDocs core engine.
//!
//! This crate is deliberately independent of Tauri and any webview. It owns
//! document discovery, format extraction, the local SQLite index, successive
//! scoped search, investigation persistence, copying, and evidence exports.

pub mod copy;
pub mod engine;
pub mod error;
pub mod export;
pub mod extract;
pub mod model;
pub mod normalize;
pub mod pathing;
pub mod scope;
pub mod search;
pub mod store;

pub use engine::Engine;
pub use error::{ClueDocsError, Result};
pub use model::*;

