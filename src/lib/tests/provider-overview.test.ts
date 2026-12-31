import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { parseAccountUsage, type AccountUsage } from "../account-usage.ts";
import { claudeUsageFor, cliSignedIn, cliUpdate, offlineHint, providerOverview, usageView, usageWindowName } from "../provider-overview.ts";

const now = Date.parse("2026-07-20T12:00:00Z");
const usage = (over: Record<string, unknown> = {}): AccountUsage =>
  parseAccountUsage({
    provider: "anthropic",
    connected: true,
    label: "dev@example.com",
    windows: [
      { id: "five_hour", label: "5h", used_percent: 0, resets_at: "2026-07-20T15:00:00Z" },
      { id: "seven_day", label: "7d", used_percent: 85, resets_at: "2026-07-23T12:00:00Z" },
    ],
    ...over,
  })!;
const cli = { installed: true, path: "/bin/cli", version: "1.0", logged_in: true, email: "dev@example.com" };
const none = { saved: false, env: false };
const saved = { saved: true, env: false };
const base = { hasCli: true, envName: "KEY" };

describe("usageView", () => {
  it("shows every limit, not only the tightest", () => {
    const view = usageView("anthropic", usage(), now);
    assert.equal(view?.kind, "bars");
    if (view?.kind !== "bars") return;
    assert.deepEqual(
      view.bars.map((bar) => [bar.label, bar.text, bar.reset, bar.tone]),
      [
        ["5-hour limit", "0% used", "Resets in 3h", "normal"],
        ["Weekly limit", "85% used", "Resets in 3d", "warn"],
      ],
    );
  });

  it("turns MiniMax percent left into percent used", () => {
    const view = usageView("minimax", usage({ windows: [{ id: "w", label: "Week", used_percent: 40, resets_at: null }] }), now);
    assert.equal(view?.kind === "bars" && view.bars[0].used, 60);
    assert.equal(view?.kind === "bars" && view.bars[0].reset, "No reset scheduled");
  });

  it("falls back to credits", () => {
    const credits = usageView("xai", usage({ windows: [], balance_cents: 1250, balance_currency: "USD" }), now);
    assert.equal(credits?.kind === "credit" && credits.label, "credits left");
    assert.equal(usageView("anthropic", usage({ windows: [], credit_status: "api" }), now)?.kind, "credit");
    assert.equal(usageView("openai", usage({ windows: [] }), now), null);
    assert.equal(usageView("openai", usage({ connected: false }), now), null);
    assert.equal(usageView("openai", null, now), null);
  });

  it("names known windows and keeps the rest", () => {
    assert.equal(usageWindowName("seven_day_opus", "Opus"), "Opus weekly limit");
    assert.equal(usageWindowName("extra", "Extra"), "Extra usage");
    assert.equal(usageWindowName("tokens", "Tokens"), "Tokens");
  });
});

describe("claudeUsageFor", () => {
  const own = usage({ account_id: "default", fetched_at: "2026-07-20T11:50:00Z" });
  const fresh = usage({ fetched_at: "2026-07-20T12:00:00Z" });

  it("prefers the fresher reading of the CLI login", () => {
    assert.equal(claudeUsageFor("default", [own], fresh, "default"), fresh);
    assert.equal(claudeUsageFor("default", [own], usage({ windows: [], fetched_at: "2026-07-20T12:00:00Z" }), "default"), own);
    assert.equal(claudeUsageFor("default", [], fresh, "default"), fresh);
  });

  it("does not give one login another's limits", () => {
    assert.equal(claudeUsageFor("default", [own], fresh, "work"), own);
    assert.equal(claudeUsageFor("default", [], fresh, "work"), null);
    assert.equal(claudeUsageFor("work", [own], fresh, "work"), null);
  });
});

describe("providerOverview", () => {
  it("puts a saved key ahead of the CLI", () => {
    const plan = usage();
    const minimax = providerOverview({ ...base, provider: "minimax", cli, key: saved, usage: plan });
    assert.deepEqual(minimax.accounts.map((row) => [row.id, row.active, row.usage]), [["key", true, plan], ["cli", false, null]]);
    const grok = providerOverview({ ...base, provider: "xai", cli, key: saved, usage: plan });
    assert.deepEqual(grok.accounts.map((row) => [row.id, row.active, row.usage]), [["key", true, null], ["cli", false, plan]]);
  });

  it("gives each Claude login its own limits", () => {
    const own = usage({ account_id: "default" });
    const work = usage({ account_id: "work" });
    const claude = { active: "work", saved_key: false, accounts: [{ id: "work", label: "Work", tail: "abcd", kind: "oauth", active: true }] };
    const out = providerOverview({ ...base, provider: "anthropic", cli, key: none, claude, claudeUsage: [own, work] });
    assert.equal(out.state, "connected");
    assert.deepEqual(out.accounts.map((row) => [row.id, row.active, row.usage]), [["default", false, own], ["work", true, work]]);
  });

  it("tells checking from offline", () => {
    const signedOut = { ...cli, logged_in: false };
    assert.equal(providerOverview({ ...base, provider: "xai", cli: null, key: none }).state, "checking");
    assert.equal(providerOverview({ ...base, provider: "xai", cli: signedOut, key: none }).state, "offline");
    const named = [{ id: "a", label: "Side", tail: "1234", kind: "api_key" }];
    const out = providerOverview({ provider: "deepseek", hasCli: false, envName: "KEY", cli: null, key: none, named });
    assert.equal(out.state, "offline");
    assert.match(offlineHint("deepseek", "DeepSeek", null, "", 1), /default API key/);
    assert.match(offlineHint("xai", "Grok", signedOut, "grok login", 0), /grok login/);
  });

  it("counts a Claude Code subscription as connected", () => {
    const plan = { ...cli, login: "subscription" as const };
    const limits = usage();
    const out = providerOverview({ ...base, provider: "anthropic", cli: plan, key: none, usage: limits });
    assert.equal(out.state, "connected");
    assert.deepEqual(out.accounts.map((row) => [row.id, row.active, row.usage]), [["default", true, limits]]);
    assert.equal(out.accounts[0].detail, "Claude Code login");
    const signedOut = { ...cli, logged_in: false, login: "none" as const };
    assert.match(offlineHint("anthropic", "Claude", signedOut, "claude auth login", 0), /claude auth login/);
    assert.match(offlineHint("anthropic", "Claude", signedOut, "", 1), /Choose an account/);
    assert.match(offlineHint("anthropic", "Claude", { ...signedOut, installed: false }, "claude auth login", 0), /Claude Code/);

    const keyed = providerOverview({ ...base, provider: "anthropic", cli: plan, key: saved, usage: limits });
    assert.equal(keyed.state, "connected");
    assert.deepEqual(keyed.accounts.map((row) => [row.id, row.active, row.usage]), [["key", true, null], ["default", false, limits]]);
  });

  it("counts a Claude Console login, even without the Claude CLI", () => {
    const console = { ...cli, login: "console" as const };
    const out = providerOverview({ ...base, provider: "anthropic", cli: console, key: none });
    assert.equal(out.state, "connected");
    assert.equal(out.accounts[0].detail, "Console login");
    assert.equal(cliSignedIn({ ...console, installed: false }), true);
    assert.equal(cliSignedIn({ ...cli, installed: false }), false);
    assert.equal(cliSignedIn(null), false);
  });

  it("offers only a newer CLI", () => {
    assert.equal(cliUpdate({ ...cli, update: "1.1" }), "1.1");
    assert.equal(cliUpdate({ ...cli, update: "1.0" }), "");
    assert.equal(cliUpdate(null), "");
  });
});
