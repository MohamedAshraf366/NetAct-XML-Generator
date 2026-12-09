//! NetAct local processing engine.
//!
//! A localhost-only HTTP service plus the streaming processing primitives the
//! website (or a local user) drives. The engine runs entirely on the user's
//! machine: no file bytes ever leave the computer except through the user's
//! own browser-initiated downloads.
//!
//! Implemented operations are reported honestly through `GET /capabilities`;
//! anything not listed there (notably the MDB fill writer) is *not* claimed.

pub mod archive;
pub mod auth;
pub mod config;
pub mod errors;
pub mod jobs;
pub mod scan;
pub mod server;
pub mod storage;

// Phase 4 spike modules (row production parity; not wired into the engine
// server). See docs/RUST-FILL-PARITY-REPORT.md.
pub mod fill_schema;
pub mod row_model;
pub mod row_producer;
pub mod value_conversion;
