//! Set, clear, and check the GitHub token. No op returns it.

use serde::Deserialize;
use serde_json::{json, Value};

use super::{args, Ctx, Done, Op};
use crate::error::Result;
use crate::github;

pub(super) const OPS: &[Op] = &[
    Op { name: "github.set", run: set },
    Op { name: "github.clear", run: clear },
    Op { name: "github.status", run: status },
];

#[derive(Deserialize)]
struct SetArgs {
    token: String,
}

fn status(ctx: &Ctx, _: Value) -> Result<Done> {
    Ok(Done { text: String::new(), data: json!({"set": github::is_set(&ctx.data)}) })
}

fn set(ctx: &Ctx, request: Value) -> Result<Done> {
    let req: SetArgs = args(request)?;
    github::store(&ctx.data, &req.token)?;
    status(ctx, Value::Null)
}

fn clear(ctx: &Ctx, _: Value) -> Result<Done> {
    github::clear(&ctx.data)?;
    status(ctx, Value::Null)
}

#[cfg(test)]
mod tests {
    use super::super::fs::testing::Temp;
    use super::*;

    #[test]
    fn ops_report_only_whether_it_is_set() {
        let t = Temp::new();
        let token = "ghp_0123456789abcdefghij";
        let reply = t.ok("github.set", json!({"token": token}));
        assert_eq!(reply.data, json!({"set": true}));
        assert!(!format!("{reply:?}").contains(token));
        assert_eq!(t.ok("github.status", json!({})).data["set"], true);
        assert!(!t.run("github.set", json!({"token": 5})).ok);
        assert_eq!(t.ok("github.clear", json!({})).data["set"], false);
    }
}
