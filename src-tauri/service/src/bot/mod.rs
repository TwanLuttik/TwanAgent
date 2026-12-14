//! A bot lives in the machine data directory, not in a project.
//!
//! The desktop and `twanagent-server` both call this module. Do not copy these
//! helpers into either side. The notes folder is `bots/<id>/`. The record is
//! `bot-records/<id>.json`, outside that folder, so file tools cannot edit it.
//! Task transcripts stay in the project store. The record only keeps an index.

include!("record.rs");
include!("notes.rs");
include!("lift.rs");
include!("task.rs");
include!("turn.rs");
include!("frames.rs");
include!("tests.rs");
