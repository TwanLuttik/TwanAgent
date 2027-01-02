import type { Route } from "../lib/stack";
import * as norm from "../protocol/normalize";

/** twanagent://demo/<screen> (twanagent-dev:// in the dev app), only in demo builds. */
export function demoRoute(screen: string): Route {
  const at = (id: string, hostId = "desk", more: Partial<Extract<Route, { k: "captain" }>> = {}): Route => ({ k: "captain", target: { hostId, captain: norm.captain({ id }) }, ...more });
  switch (screen) {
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
