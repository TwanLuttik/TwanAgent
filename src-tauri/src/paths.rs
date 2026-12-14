//! Path text shared with `twanagent-service`.
//!
//! `is_under` is the one check for "this file is inside that folder." The service
//! file resolver uses the same function, so `/foo` does not count as the parent of `/foo-bar`.

pub use twanagent_service::{is_under, native_source, relative_to, same_dir};
