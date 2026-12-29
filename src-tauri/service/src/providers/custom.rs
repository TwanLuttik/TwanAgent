//! Model ids the user added in Settings, each tied to the provider they chose.
//!
//! The desktop app fills this table. A server leaves it empty and routes by prefix only.

use std::collections::HashMap;
use std::sync::{OnceLock, RwLock};

use super::ProviderId;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct CustomRoute {
    pub provider: ProviderId,
    /// Window the user entered. Zero means the provider's default.
    pub context_window: u64,
}

fn routes() -> &'static RwLock<HashMap<String, CustomRoute>> {
    static ROUTES: OnceLock<RwLock<HashMap<String, CustomRoute>>> = OnceLock::new();
    ROUTES.get_or_init(RwLock::default)
}

/// Add or replace routes. Entries are never dropped, so an old chat that still names a
/// removed model keeps going to the same provider.
pub fn install(entries: impl IntoIterator<Item = (String, CustomRoute)>) {
    let mut map = routes().write().unwrap_or_else(|err| err.into_inner());
    for (id, route) in entries {
        map.insert(id.trim().to_string(), route);
    }
}

pub fn route(id: &str) -> Option<CustomRoute> {
    let map = routes().read().unwrap_or_else(|err| err.into_inner());
    if map.is_empty() {
        return None;
    }
    map.get(id.trim()).copied()
}

/// Whether the user tied this id to `provider`.
pub fn claimed_by(id: &str, provider: ProviderId) -> bool {
    route(id).is_some_and(|route| route.provider == provider)
}

pub fn context_window(id: &str) -> Option<u64> {
    route(id)
        .map(|route| route.context_window)
        .filter(|window| *window > 0)
}

/// Output caps are sized for large windows and count against the window when budgeting.
/// A smaller custom window keeps three quarters of itself for input.
pub fn output_cap(id: &str, cap: u32) -> u32 {
    match context_window(id) {
        Some(window) => cap.min(u32::try_from(window / 4).unwrap_or(u32::MAX)),
        None => cap,
    }
}
