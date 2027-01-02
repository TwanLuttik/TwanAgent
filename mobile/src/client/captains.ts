import type { Captain, Host } from "../protocol/types.ts";
import type { CaptainRef, HostPhase } from "./types.ts";

export type HostCaptains = { host: Host; phase: HostPhase; captains: Captain[] };

const reach = (p: HostPhase) => (p === "online" ? 2 : p === "relayed" ? 1 : 0);

/** One entry per captain id. A reachable host wins, then the server that owns it, then the newest. */
export function dedupeCaptains(sources: HostCaptains[]): CaptainRef[] {
  const best = new Map<string, { src: HostCaptains; captain: Captain }>();
  for (const src of sources) {
    for (const captain of src.captains) {
      const held = best.get(captain.id);
      if (held) {
        const diff = reach(src.phase) - reach(held.src.phase) || (src.host.kind === "server" ? 1 : 0) - (held.src.host.kind === "server" ? 1 : 0) || captain.updated_at - held.captain.updated_at;
        if (diff <= 0) continue;
      }
      best.set(captain.id, { src, captain });
    }
  }
  return [...best.values()].map(({ src, captain }) => ({ hostId: src.host.id, captain }));
}

export type Family = { ref: CaptainRef; children: Family[]; urgent: boolean };
export type Group = { key: string; title: string; families: Family[] };

export const needsYou = (c: Captain) => c.status === "needs_you" || c.approvals > 0;
const rank = (c: Captain) => (needsYou(c) ? 0 : c.status === "working" || c.members_active > 0 ? 1 : c.status === "error" ? 2 : 3);
const order = (a: Family, b: Family) => Number(b.urgent) - Number(a.urgent) || rank(a.ref.captain) - rank(b.ref.captain) || b.ref.captain.updated_at - a.ref.captain.updated_at;

/** Families that need you first, then the rest by project. Children nest under their parent. */
export function groupCaptains(refs: CaptainRef[]): Group[] {
  const nodes = new Map<string, Family>();
  for (const ref of refs) if (ref.captain.child_phase !== "closed") nodes.set(ref.captain.id, { ref, children: [], urgent: needsYou(ref.captain) });
  const roots: Family[] = [];
  for (const node of nodes.values()) {
    const parent = node.ref.captain.parent_id ? nodes.get(node.ref.captain.parent_id) : undefined;
    // Guard against cycles.
    let up = parent;
    let loop = false;
    for (let i = 0; up && i < 32; i++) {
      if (up === node) loop = true;
      up = up.ref.captain.parent_id ? nodes.get(up.ref.captain.parent_id) : undefined;
    }
    if (parent && !loop) parent.children.push(node);
    else roots.push(node);
  }
  const settle = (f: Family): boolean => {
    for (const c of f.children) if (settle(c)) f.urgent = true;
    f.children.sort(order);
    return f.urgent;
  };
  roots.forEach(settle);
  roots.sort(order);
  const groups: Group[] = [];
  const urgent = roots.filter((f) => f.urgent);
  if (urgent.length) groups.push({ key: "!urgent", title: "Needs you", families: urgent });
  const byProject = new Map<string, Group>();
  for (const f of roots) {
    if (f.urgent) continue;
    const title = f.ref.captain.project || "Other";
    let g = byProject.get(title);
    if (!g) byProject.set(title, (g = { key: `p:${title}`, title, families: [] }));
    g.families.push(f);
  }
  return groups.concat([...byProject.values()]);
}
