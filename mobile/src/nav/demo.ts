import type { DemoUsage } from "../demo/usage";
import type { DocStart, Route, UsageParams } from "../lib/stack";
import * as norm from "../protocol/normalize";

/** Demo screens that need the backend to behave differently. */
export function demoUsage(screen: string): DemoUsage {
  return screen === "usageempty" ? "empty" : screen === "usageoffline" ? "offline" : screen === "usageold" ? "old" : screen === "usageloading" ? "loading" : "normal";
}

/** twanagent://demo/<screen> (twanagent-dev:// in the dev app), only in demo builds. */
export function demoRoute(screen: string): Route {
  const at = (id: string, hostId = "desk", more: Partial<Extract<Route, { k: "captain" }>> = {}): Route => ({ k: "captain", target: { hostId, captain: norm.captain({ id }) }, ...more });
  const usage = (start: UsageParams = {}): Route => ({ k: "usage", start });
  const doc = (id: string, path: string, more: Partial<DocStart> = {}) => at("mira", "desk", { doc: { doc: { id, name: path.split("/").pop()!, path }, ...more } });
  switch (screen) {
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
    case "connection": return { k: "list", sheet: true };
    default: return { k: "list" };
  }
}
