import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { accountFromUsage, forecastAccounts } from "../account-forecast.ts";
import {
  accountUsageIsFresh,
  accountUsageMeter,
  accountUsageMiniSummary,
  formatAccountBalance,
  formatAccountReset,
  formatAccountUsed,
  parseAccountUsage,
} from "../account-usage.ts";

describe("parseAccountUsage", () => {
  it("keeps connected Claude windows and drops a bad percent", () => {
    const parsed = parseAccountUsage({
      provider: "anthropic",
      connected: true,
      label: "ada@example.com",
      windows: [
        { id: "five_hour", label: "5h", used_percent: 42.5, resets_at: "2026-07-20T18:00:00Z" },
        { id: "seven_day", label: "7d", used_percent: -1 },
      ],
    });
    assert.equal(parsed?.connected, true);
    assert.equal(parsed?.label, "ada@example.com");
    assert.equal(parsed?.windows.length, 1);
    assert.equal(parsed?.windows[0].usedPercent, 42.5);
    assert.equal(parsed?.windows[0].resetsAt, "2026-07-20T18:00:00Z");
    assert.equal(parsed?.balanceCents, null);
  });

  it("keeps a prepaid balance and a credit status", () => {
    const parsed = parseAccountUsage({
      provider: "anthropic",
      connected: true,
      label: "ada@example.com",
      windows: [],
      balance_cents: 1250,
      balance_currency: "USD",
      credit_status: "available",
    });
    assert.equal(parsed?.balanceCents, 1250);
    assert.equal(parsed?.balanceCurrency, "USD");
    assert.equal(parsed?.creditStatus, "available");
    const apiOrg = parseAccountUsage({
      provider: "anthropic",
      connected: true,
      label: "ada@example.com",
      windows: [],
      credit_status: "api",
    });
    assert.equal(apiOrg?.creditStatus, "api");
    assert.deepEqual(accountUsageMeter(apiOrg, false), { used: null, label: "No cap" });
    assert.equal(accountUsageMiniSummary(apiOrg!, false), "No cap");
    assert.equal(
      formatAccountBalance(1250, "USD"),
      (12.5).toLocaleString(undefined, { style: "currency", currency: "USD" }),
    );
    assert.equal(formatAccountBalance(null), "");
  });

  it("keeps a MiniMax quota window and a pay-as-you-go balance", () => {
    const parsed = parseAccountUsage({
      provider: "minimax",
      connected: true,
      label: "MiniMax",
      windows: [{ id: "general:week", label: "Week", used_percent: 99, resets_at: "2026-07-26T00:00:00.000Z" }],
    });
    assert.equal(parsed?.provider, "minimax");
    assert.equal(parsed?.windows[0].label, "Week");
    assert.equal(parsed?.windows[0].usedPercent, 99);
    const balance = parseAccountUsage({
      provider: "minimax",
      connected: true,
      label: "MiniMax",
      windows: [],
      balance_cents: 1250,
      balance_currency: "USD",
    });
    assert.equal(balance?.windows.length, 0);
    assert.equal(balance?.balanceCents, 1250);
    assert.equal(
      formatAccountBalance(1250, "USD"),
      (12.5).toLocaleString(undefined, { style: "currency", currency: "USD" }),
    );
  });

  it("reports a disconnected account with no windows", () => {
    const parsed = parseAccountUsage({ provider: "anthropic", connected: false, label: "Claude", windows: [] });
    assert.equal(parsed?.connected, false);
    assert.deepEqual(parsed?.windows, []);
    assert.equal(parseAccountUsage(null), null);
  });

  it("keeps the fetch time and treats a missing one as fresh", () => {
    const now = Date.parse("2026-07-20T12:00:00Z");
    const parsed = parseAccountUsage({
      provider: "anthropic",
      connected: true,
      label: "Claude",
      windows: [],
      fetched_at: "2026-07-20T11:50:00Z",
    });
    assert.equal(parsed?.fetchedAt, "2026-07-20T11:50:00Z");
    assert.equal(accountUsageIsFresh(parsed!, now), true);
    assert.equal(accountUsageIsFresh({ ...parsed!, fetchedAt: "2026-07-20T11:00:00Z" }, now), false);
    assert.equal(accountUsageIsFresh({ ...parsed!, fetchedAt: null }, now), true);
  });
});

describe("accountUsageMeter", () => {
  it("uses the tightest window, or the last credit reading", () => {
    const plan = parseAccountUsage({
      provider: "anthropic",
      connected: true,
      label: "Claude",
      account_id: "default",
      windows: [
        { id: "five_hour", label: "5h", used_percent: 20, resets_at: null },
        { id: "seven_day", label: "7d", used_percent: 80, resets_at: null },
      ],
    });
    assert.deepEqual(accountUsageMeter(plan, false), { used: 80, label: "7d 80%" });
    const left = parseAccountUsage({
      provider: "minimax",
      connected: true,
      label: "MiniMax",
      windows: [{ id: "week", label: "Week", used_percent: 40, resets_at: null }],
    });
    assert.deepEqual(accountUsageMeter(left, true), { used: 60, label: "60%" });
    const credits = parseAccountUsage({
      provider: "openai",
      connected: true,
      label: "OpenAI",
      windows: [],
      balance_cents: 1250,
      balance_currency: "USD",
    });
    assert.equal(accountUsageMeter(credits, false)?.used, null);
    assert.match(accountUsageMeter(credits, false)?.label ?? "", /left/);
    assert.equal(accountUsageMeter(null, false), null);
    const apiOrg = parseAccountUsage({
      provider: "anthropic",
      connected: true,
      label: "ada@example.com",
      windows: [],
      credit_status: "api",
    });
    assert.equal(apiOrg?.creditStatus, "api");
    assert.deepEqual(accountUsageMeter(apiOrg, false), { used: null, label: "No cap" });
    assert.equal(accountUsageMiniSummary(apiOrg!, false), "No cap");
  });
});

describe("forecastAccounts", () => {
  it("keeps MiniMax 5-hour and weekly allowances as separate rows", () => {
    const now = Date.parse("2026-07-20T12:00:00Z");
    const account = accountFromUsage(
      "minimax",
      parseAccountUsage({
        provider: "minimax",
        connected: true,
        label: "MiniMax",
        windows: [
          { id: "general:current", label: "5h", used_percent: 62, resets_at: "2026-07-20T16:00:00Z" },
          { id: "general:week", label: "Week", used_percent: 41, resets_at: "2026-07-26T00:00:00Z" },
        ],
      }),
      now,
    );
    const rows = forecastAccounts(account, [], now);
    assert.deepEqual(
      rows.map((row) => row.account.name),
      ["MiniMax 5h", "MiniMax Week"],
    );
    assert.equal(rows[0]?.window?.label, "5h");
    assert.equal(rows[1]?.window?.label, "Week");
    assert.equal(rows[0]?.usedPercent, 38);
    assert.equal(rows[1]?.usedPercent, 59);
  });

  it("lists a saved Claude login beside the signed-in one", () => {
    const now = Date.parse("2026-07-20T12:00:00Z");
    const work = accountFromUsage(
      "anthropic",
      parseAccountUsage({
        provider: "anthropic",
        connected: false,
        label: "admin@coatcheck.app",
        account_id: "default",
        windows: [],
      }),
      now,
    );
    const personal = accountFromUsage(
      "anthropic",
      parseAccountUsage({
        provider: "anthropic",
        connected: true,
        label: "Personal",
        account_id: "personal",
        windows: [{ id: "five_hour", label: "5h", used_percent: 12, resets_at: "2026-07-20T16:00:00Z" }],
      }),
      now,
    );
    assert.equal(work.slot, "anthropic:default");
    assert.equal(work.reconnect, true);
    assert.equal(personal.slot, "anthropic:personal");
    assert.equal(personal.detail, "Personal");
    const rows = [...forecastAccounts(work, [], now), ...forecastAccounts(personal, [], now)];
    assert.equal(rows.length, 2);
    assert.equal(rows[1]?.usedPercent, 12);
  });

  it("keeps Grok on one weekly row", () => {
    const now = Date.parse("2026-07-20T12:00:00Z");
    const account = accountFromUsage(
      "xai",
      parseAccountUsage({
        provider: "xai",
        connected: true,
        label: "SuperGrok",
        windows: [{ id: "credits", label: "Week", used_percent: 42.5, resets_at: "2026-07-26T00:00:00Z" }],
        balance_cents: 1250,
        balance_currency: "USD",
      }),
      now,
    );
    assert.equal(account.name, "Grok");
    assert.equal(account.detail, "SuperGrok");
    const rows = forecastAccounts(account, [], now);
    assert.equal(rows.length, 1);
    assert.equal(rows[0]?.window?.label, "Week");
    assert.equal(rows[0]?.usedPercent, 42.5);
  });

  it("keeps Claude on one row", () => {
    const now = Date.parse("2026-07-20T12:00:00Z");
    const account = accountFromUsage(
      "anthropic",
      parseAccountUsage({
        provider: "anthropic",
        connected: true,
        label: "Claude",
        windows: [
          { id: "five_hour", label: "5h", used_percent: 20, resets_at: "2026-07-20T16:00:00Z" },
          { id: "seven_day", label: "Week", used_percent: 10, resets_at: "2026-07-26T00:00:00Z" },
        ],
      }),
      now,
    );
    const rows = forecastAccounts(account, [], now);
    assert.equal(rows.length, 1);
    assert.equal(rows[0]?.account.name, "Claude");
    assert.equal(rows[0]?.window?.label, "5h");
  });
});

describe("formatAccountUsed", () => {
  it("prints a whole percent and clamps the range", () => {
    assert.equal(formatAccountUsed(42.4), "42%");
    assert.equal(formatAccountUsed(4.25), "4.3%");
    assert.equal(formatAccountUsed(140), "100%");
  });
});

describe("accountUsageMiniSummary", () => {
  const now = Date.parse("2026-07-20T12:00:00Z");

  it("keeps the tightest remaining window on one line", () => {
    const usage = parseAccountUsage({
      provider: "minimax",
      connected: true,
      label: "MiniMax",
      windows: [
        { id: "five_hour", label: "5h", used_percent: 100, resets_at: "2026-07-20T17:00:00Z" },
        { id: "week", label: "Week", used_percent: 82, resets_at: "2026-07-21T01:00:00Z" },
      ],
    });
    assert.ok(usage);
    assert.equal(accountUsageMiniSummary(usage, true, now), "Week 82% left · 13h");
  });

  it("drops the window name when there is only one", () => {
    const usage = parseAccountUsage({
      provider: "anthropic",
      connected: true,
      label: "Claude",
      windows: [{ id: "five_hour", label: "5h", used_percent: 80, resets_at: "2026-07-20T14:00:00Z" }],
    });
    assert.ok(usage);
    assert.equal(accountUsageMiniSummary(usage, false, now), "80% · 2h");
  });

  it("falls back to the balance or a short credit status", () => {
    const balance = parseAccountUsage({
      provider: "xai",
      connected: true,
      label: "SuperGrok Heavy",
      windows: [],
      balance_cents: 0,
      balance_currency: "USD",
    });
    const credits = parseAccountUsage({
      provider: "xai",
      connected: true,
      label: "SuperGrok Heavy",
      windows: [],
      credit_status: "available",
    });
    assert.ok(balance);
    assert.ok(credits);
    assert.match(accountUsageMiniSummary(balance, false, now), /left$/);
    assert.equal(accountUsageMiniSummary(credits, false, now), "Credits");
  });
});

describe("formatAccountReset", () => {
  it("counts down to the reset and ignores a bad stamp", () => {
    const now = Date.parse("2026-07-20T12:00:00Z");
    assert.equal(formatAccountReset("2026-07-20T18:00:00Z", now), "6h");
    assert.equal(formatAccountReset("2026-07-20T12:20:00Z", now), "20m");
    assert.equal(formatAccountReset("2026-07-23T12:00:00Z", now), "3d");
    assert.equal(formatAccountReset("not-a-date", now), "");
    assert.equal(formatAccountReset(null, now), "");
    assert.equal(formatAccountReset(String(now + 3 * 3600_000), now), "3h");
  });
});
