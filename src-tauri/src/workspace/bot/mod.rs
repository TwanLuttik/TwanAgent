//! Desktop door for a bot. Placement and the local project store stay here.
//! Shared bot logic lives in `twanagent_service::bot`.

include!("place.rs");
include!("commands.rs");
include!("project.rs");
include!("run.rs");
include!("tests.rs");
