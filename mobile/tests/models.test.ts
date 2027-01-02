import assert from "node:assert/strict";
import test from "node:test";
import { applySnapshot, applyUpdate } from "../src/client/chat-state.ts";
import { demoClient } from "../src/demo/backend.ts";
import { DEMO_MODEL, DEMO_MODELS } from "../src/demo/models.ts";
import { effortFor, orderedEfforts, preview, summarize, windowLabel } from "../src/lib/models.ts";
import * as norm from "../src/protocol/normalize.ts";
import { random, until } from "./fake-gateway.ts";

test("older hosts offer no model settings", () => {
  const old = applySnapshot(null, norm.snapshot({ captain: { id: "a" }, reset: true }))!;
  assert.equal(old.model, undefined);
  const now = applySnapshot(null, norm.snapshot({ captain: { id: "a" }, reset: true, model: DEMO_MODEL }))!;
  assert.deepEqual(now.model, DEMO_MODEL);
  const next = applyUpdate(now, norm.update({ captain_id: "a", model: { ...DEMO_MODEL, effort: "low" } }))!;
  assert.equal(next.model?.effort, "low");
  assert.equal(applyUpdate(next, norm.update({ captain_id: "a", model: null }))!.model, undefined);
});

test("choices carry over only what the model offers", () => {
  const from = { ...DEMO_MODEL, effort: "xhigh", context_window: 500000 };
  assert.deepEqual(preview(DEMO_MODELS, from, { model: "grok-4.5" }), { model: "grok-4.5", effort: "high", context_window: 500000, provider: "xai" });
  assert.deepEqual(preview(DEMO_MODELS, from, { model: "claude-haiku-4-5" }), { model: "claude-haiku-4-5", effort: "high", context_window: 200000, provider: "anthropic" });
  const beta = { ...DEMO_MODELS[0].models[0], id: "grok-5-beta", efforts: [{ id: "max", label: "Max" }], default_effort: "medium" };
  assert.equal(effortFor(beta, "xhigh"), "max");
  assert.deepEqual(orderedEfforts(DEMO_MODELS[0].models[0].efforts).map((e) => e.id), ["low", "medium", "high", "xhigh"]);
  assert.deepEqual([256000, 1048576, 1500000, null].map(windowLabel), ["256K", "1M", "1.5M", ""]);
});

test("the summary names the choice and flags unavailable models", () => {
  assert.deepEqual(summarize(DEMO_MODELS, DEMO_MODEL), { name: "Grok 4.7", effort: "High", provider: "xai", problem: "" });
  assert.equal(summarize(undefined, DEMO_MODEL).problem, "");
  assert.match(summarize(DEMO_MODELS, { ...DEMO_MODEL, model: "gone" }).problem, /no longer offered/);
  assert.match(summarize(DEMO_MODELS, { ...DEMO_MODEL, model: "deepseek-flash" }).problem, /DeepSeek isn't connected/);
  assert.equal(summarize(DEMO_MODELS, { ...DEMO_MODEL, model: "" }).name, "Choose model");
});

test("the client lists and changes models", async (t) => {
  const c = demoClient(random);
  t.after(() => c.stop());
  c.start();
  await until(() => c.getState().captains.length > 0);
  c.open("desk", "juno");
  await until(() => c.getState().chat?.phase === "live");
  assert.equal(c.heldModels(), undefined);
  assert.equal((await c.models()).length, DEMO_MODELS.length);
  assert.equal(c.heldModels()?.[0].id, "xai");
  await c.setModel({ model: "claude-opus-5-5", effort: "max" });
  assert.equal(c.getState().chat?.chat?.model?.effort, "max");
  await assert.rejects(c.setModel({ model: "deepseek-flash" }), { code: "unavailable" });
  assert.equal(c.getState().chat?.chat?.model?.model, "claude-opus-5-5");
});
