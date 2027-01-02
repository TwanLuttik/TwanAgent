//! Mobile companion gateway. See docs/mobile-protocol.md.

pub mod captains;
pub mod clean;
pub mod crypto;
#[cfg(any(test, debug_assertions))]
pub mod demo;
#[cfg(debug_assertions)]
mod demo_real;
mod feed;
pub mod gateway;
mod images;
pub mod live;
mod map;
pub mod models;
pub mod net;
pub mod proto;
pub mod server;
#[cfg(test)]
mod tests;
#[cfg(test)]
mod vectors;
mod window;
