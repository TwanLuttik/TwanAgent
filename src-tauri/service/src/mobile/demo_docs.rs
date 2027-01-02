//! Sample documents of the demo gateway. Debug builds only.

use super::clean::base_name;
use super::doc_refs::{self, Form, Place, Ref};
use super::proto::{Doc, DocData, Message, RpcResult};

struct Sample {
    captain: &'static str,
    id: &'static str,
    /// Empty `path` marks an attachment.
    path: &'static str,
    name: &'static str,
    text: &'static str,
}

const SAMPLES: [Sample; 5] = [
    Sample {
        captain: "demo-atlas",
        id: "demo-doc-checkout",
        path: "docs/checkout.md",
        name: "",
        text: "# Checkout\n\nHow an order moves from the cart to a receipt.\n\n## Steps\n\n1. Reserve stock\n2. Look up earlier orders of the customer\n3. Charge the card\n\n| Step | Typical |\n| --- | --- |\n| Reserve | 40 ms |\n| Lookup | 1.6 s |\n\n> The lookup is the slow part. See the [index plan](plans/index.md#rollout).\n\n```sql\nSELECT * FROM orders WHERE customer_id = $1;\n```\n\nThis [private note](private.md) isn't mentioned in the chat, so it stays plain text.\n",
    },
    Sample {
        captain: "demo-atlas",
        id: "demo-doc-index",
        path: "docs/plans/index.md",
        name: "",
        text: "# Index plan\n\nAdd an index on `orders.customer_id`.\n\n## Rollout\n\n- [x] Measure the lookup\n- [ ] Build the index on staging\n- [ ] Measure again\n\nBack to [checkout](../checkout.md).\n",
    },
    Sample {
        captain: "demo-atlas",
        id: "demo-doc-readme",
        path: "README.md",
        name: "",
        text: "# Storefront\n\nRun `npm run dev` and open the shop.\n\nRead more in [the checkout guide](docs/checkout.md).\n",
    },
    Sample {
        captain: "demo-atlas",
        id: "demo-doc-brief",
        path: "",
        name: "brief.md",
        text: "# Brief\n\nCheckout should load in **under 500 ms** before the sale starts.\n",
    },
    Sample {
        captain: "demo-orion",
        id: "demo-doc-nightly",
        path: "docs/nightly.md",
        name: "",
        text: "# Nightly build\n\nAll jobs passed.\n\n- Build: 4 min\n- Tests: 9 min\n",
    },
];

impl Sample {
    fn name(&self) -> String {
        if self.name.is_empty() { base_name(self.path) } else { self.name.into() }
    }
    fn doc(&self, reference: &str, member: &str) -> Doc {
        Doc { id: self.id.into(), reference: reference.into(), name: self.name(), path: self.path.into(), member_id: member.into() }
    }
}

fn normal(base: &str, rel: &str) -> String {
    let mut parts: Vec<&str> = base.split('/').filter(|p| !p.is_empty()).collect();
    for p in rel.split('/') {
        match p {
            "" | "." => {}
            ".." => {
                parts.pop();
            }
            p => parts.push(p),
        }
    }
    parts.join("/")
}

fn list(captain: &str, base: &str, refs: Vec<Ref>, member: &str) -> Vec<Doc> {
    let mut out: Vec<Doc> = Vec::new();
    for r in refs {
        let Some(Place::Relative(p)) = doc_refs::read(&r) else { continue };
        let path = normal(base, &p);
        if out.iter().any(|d| d.reference == r.text) {
            continue;
        }
        if let Some(s) = SAMPLES.iter().find(|s| s.captain == captain && s.path == path) {
            out.push(s.doc(&r.text, member));
        }
    }
    out
}

/// Fill in the documents of seeded messages.
pub(crate) fn fill(captain: &str, member: &str, messages: &mut [Message]) {
    for m in messages.iter_mut().filter(|m| matches!(m.role.as_str(), "captain" | "member")) {
        let mut refs: Vec<Ref> = m.card.iter().flat_map(|k| super::map::rows(&k.data, "files")).map(|f| Ref { text: super::map::field(f, "path").into(), form: Form::Field }).collect();
        refs.extend(doc_refs::scan(&m.text));
        m.docs = list(captain, "", refs, member);
    }
}

pub(crate) fn open(captain: &str, id: &str, member: &str, at: i64) -> RpcResult<DocData> {
    let s = SAMPLES.iter().find(|s| s.captain == captain && s.id == id && (member.is_empty() || s.id == "demo-doc-checkout")).ok_or_else(super::docs::missing)?;
    let base = s.path.rsplit_once('/').map_or("", |(d, _)| d);
    let mut docs = list(captain, base, doc_refs::scan(s.text), member);
    if !member.is_empty() {
        docs.retain(|d| d.id == s.id);
    }
    Ok(DocData { id: s.id.into(), name: s.name(), path: s.path.into(), text: s.text.into(), bytes: s.text.len() as u64, modified_at: Some(at), truncated: false, docs })
}
