//! Mobile companion gateway. See docs/mobile-protocol.md.

pub mod captains;
pub mod clean;
pub mod crypto;
#[cfg(any(test, debug_assertions))]
pub mod demo;
#[cfg(debug_assertions)]
mod demo_real;
#[cfg(any(test, debug_assertions))]
mod demo_usage;
#[cfg(any(test, debug_assertions))]
mod demo_docs;
mod doc_refs;
mod docs;
mod feed;
pub mod gateway;
mod images;
pub mod live;
mod map;
pub mod models;
pub mod net;
mod news;
pub mod proto;
pub mod server;
pub mod settings;
#[cfg(any(test, debug_assertions))]
mod demo_settings;
#[cfg(test)]
mod settings_tests;
#[cfg(test)]
mod tests;
pub mod usage;
#[cfg(test)]
mod vectors;
mod window;
