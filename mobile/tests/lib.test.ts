import assert from "node:assert/strict";
import { test } from "node:test";
import { readCard } from "../src/lib/cards.ts";
import { explainPairing } from "../src/lib/errors.ts";
import { inline, parseMarkdown, plain } from "../src/lib/markdown.ts";
import { ConnectError } from "../src/protocol/connection.ts";
import { demoClient } from "../src/demo/backend.ts";
import { random, until } from "./fake-gateway.ts";

test("markdown", () => {
  const b = parseMarkdown("# Title\n\nHello **bold** and `x`\n\n- one\n  - two\n1. three\n\n```js\nlet a\n```\n> quote\n\n| a | b |\n|---|---|\n| 1 | 2 |\n\n---");
  assert.deepEqual(b.map((x) => x.t), ["h", "p", "li", "li", "li", "code", "quote", "table", "hr"]);
  assert.deepEqual(inline("a _b_ snake_case_name"), [{ text: "a " }, { i: true, text: "b" }, { text: " snake_case_name" }]);
  assert.equal(inline("see https://example.com.")[1].href, "https://example.com");
  assert.equal(inline("[x](https://e.com)")[0].href, "https://e.com");
  assert.equal(inline("\\*no\\*")[0].text, "*no*");
  assert.equal(plain("## **Hi** [there](u)"), "Hi there");
});

test("cards tolerate junk", () => {
  assert.equal(readCard({ kind: "hologram", title: "x", data: {} }), null);
  assert.equal(readCard({ kind: "stats", title: "x", data: null }), null);
  assert.equal(readCard({ kind: "chart", title: "x", data: { points: [{ label: "a", value: "no" }] } }), null);
  const c = readCard({ kind: "stats", title: "x", data: { stats: [{ label: "a", value: 3, extra: 1 }, 7] } });
  assert.equal(c?.kind === "stats" && c.stats[0].value, "3");
});

test("unreachable mentions Tailscale", () => {
  assert.match(explainPairing(new ConnectError("timeout", ""), ["ws://100.80.0.1:8742/mobile/v1"]).tips.join(" "), /Tailscale/);
});

test("demo backend runs through the manager", async (t) => {
  const c = demoClient(random);
  t.after(() => c.stop());
  c.start();
  await until(() => c.getState().hosts.some((h) => h.phase === "relayed") && c.getState().captains.length === 7);
  c.open("desk", "juno");
  await until(() => c.getState().chat?.phase === "live");
  await c.loadOlder();
  await c.approve("a1", true);
  assert.equal(c.getState().chat?.chat?.approvals.length, 0);
  await c.send("hi");
  await until(() => c.getState().chat?.pending.length === 0);
});
