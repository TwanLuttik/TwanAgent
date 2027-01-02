import type { DemoSettings } from "../demo/settings";
import type { DemoUsage } from "../demo/usage";
import type { ConfigStart, DocStart, Route, UsageParams } from "../lib/stack";
import * as norm from "../protocol/normalize";

/** Demo screens that need the backend to behave differently. */
export function demoUsage(screen: string): DemoUsage {
  return screen === "usageempty" ? "empty" : screen === "usageoffline" ? "offline" : screen === "usageold" ? "old" : screen === "usageloading" ? "loading" : "normal";
}

const SETTINGS_MODES: Record<string, DemoSettings> = { configold: "old", createold: "old", configloading: "loading", listempty: "empty", createempty: "noprojects", configoffline: "offline", configfailing: "failing" };
export const demoSettings = (screen: string): DemoSettings => SETTINGS_MODES[screen] ?? "normal";

/** twanagent://demo/<screen> (twanagent-dev:// in the dev app), only in demo builds. */
export function demoRoute(screen: string): Route {
  const at = (id: string, hostId = "desk", more: Partial<Extract<Route, { k: "captain" }>> = {}): Route => ({ k: "captain", target: { hostId, captain: norm.captain({ id }) }, ...more });
  const usage = (start: UsageParams = {}): Route => ({ k: "usage", start });
  const doc = (id: string, path: string, more: Partial<DocStart> = {}) => at("mira", "desk", { doc: { doc: { id, name: path.split("/").pop()!, path }, ...more } });
  const config = (c: ConfigStart = {}, id = "juno", hostId = "desk") => at(id, hostId, { config: c });
  switch (screen) {
    case "settings": return { k: "settings" };
    case "settingsmore": return { k: "settings", start: { end: true } };
    case "alerts": return { k: "settings", start: { at: "alerts", alerts: "on" } };
    case "alertsask": return { k: "settings", start: { at: "alerts", alerts: "ask" } };
    case "alertsdenied": return { k: "settings", start: { at: "alerts", alerts: "denied" } };
    case "notify": case "live": case "livesolo": case "liveask": case "livedone": return { k: "settings", start: { at: "alerts", alerts: "on", stage: screen } };
    case "create": case "createold": case "createempty": return { k: "create", start: { template: "brief" } };
    case "createproject": return { k: "create", start: { template: "brief", picking: "project" } };
    case "createmodel": return { k: "create", start: { template: "brief", picking: "model" } };
    case "created": return at("lyra", "desk", { warning: "The captain was created, but its routine wasn't saved." });
    case "config": case "configold": case "configloading": case "configoffline": return config();
    case "profile": case "configfailing": return config({ page: "profile" });
    case "profilemodel": return config({ page: "profile", show: "model" });
    case "behavior": return config({ page: "behavior" });
    case "locked": return config({ page: "behavior" }, "orion", "srv");
    case "roles": return config({ page: "team", show: "reviewer" });
    case "tools": return config({ page: "tools" });
    case "approvals": return config({ page: "approvals" });
    case "commands": return config({ page: "approvals", show: "end" });
    case "routines": return config({ page: "routines" });
    case "routine": return config({ page: "routines", routine: "new", show: "once" });
    case "routinetime": return config({ page: "routines", routine: "r1", show: "time" });
    case "routinezone": return config({ page: "routines", routine: "r4" });
    case "macros": return config({ page: "macros", show: "open" });
    case "memory": return config({ page: "memory" });
    case "docchat": case "doccards": return at("mira");
    case "docmember": return at("mira", "desk", { member: "scout" });
    case "doc": return doc("d1", "docs/sync/design.md");
    case "docmore": return doc("d1", "docs/sync/design.md", { anchor: "how-it-works" });
    case "docsource": return doc("d1", "docs/sync/design.md", { source: true });
    case "doclong": return doc("d5", "CHANGELOG.md");
    case "docempty": return doc("d7", "docs/sync/faq.md");
    case "docerror": return doc("d8", "docs/sync/old-plan.md");
    case "docloading": return doc("dslow", "docs/sync/design.md");
    case "usage": case "usageempty": case "usageold": case "usageloading": return usage();
    case "limits": case "usageoffline": return usage({ tab: "limits" });
    case "credits": return usage({ tab: "limits", end: true });
    case "usageday": return usage({ range: "24h", metric: "tokens", scrub: true });
    case "usageweek": return usage({ range: "7d" });
    case "usagemodels": return usage({ end: true });
    case "usageprojects": return usage({ by: "projects", end: true });
    case "chat": return at("juno");
    case "model": return at("juno", "desk", { picking: true });
    case "image": return at("lyra", "desk", { image: true });
    case "team": return at("juno", "desk", { tab: "team" });
    case "member": return at("juno", "desk", { tab: "team", member: "trim" });
    case "child": return at("kid");
    case "choice": return at("orion", "srv");
    case "cards": return at("vega", "srv");
    case "replies": return at("lyra");
    case "dictate": return at("lyra", "desk", { dictate: "talk" });
    case "dictateidle": return at("lyra", "desk", { dictate: "idle" });
    case "dictatedone": return at("lyra", "desk", { dictate: "finishing" });
    case "languages": return at("lyra", "desk", { dictate: "languages" });
    case "dictatedenied": return at("lyra", "desk", { dictate: "denied" });
    case "plain": return at("sol");
    case "connection": return { k: "settings", start: { at: "connection", host: "desk" } };
    default: return { k: "list" };
  }
}
