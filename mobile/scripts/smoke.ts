// Smoke test against a real gateway: npm run smoke -- '<pairing link>'
// Or by address: npm run smoke -- 127.0.0.1:8742. Prints the code and confirms it;
// approve on the desktop only if the codes match.
// Pairs, lists hosts and captains, opens the first captain, then leaves.
import { randomBytes } from "node:crypto";
import * as p from "../src/client/index.ts";

const random = (n: number) => new Uint8Array(randomBytes(n));
const arg = process.argv[2] ?? "";
const who = { random, name: "Smoke test", platform: "node" };
function byAddress() {
  const j = p.pairByAddress(arg, {
    ...who,
    onCode: (a) => {
      console.log(`code ${p.spacedCode(a.code)} for ${a.hostName}. Approve it on the desktop if it matches.`);
      setTimeout(() => j.confirm());
    },
  });
  return j.done;
}
const { creds, session } = await (arg && !p.isPairingLink(arg) ? byAddress() : p.pair(p.parsePairingLink(arg), who));
console.log(`paired with ${session.host.name} (${session.features.join(", ")})`);
console.log("ping", await session.call("ping", {}));
session.close();

const store: p.CredentialStore = { load: async () => creds, save: async () => {}, clear: async () => {} };
const m = new p.Manager({ creds, store, random });
const wait = async (what: string, ok: () => boolean) => {
  for (let i = 0; i < 200; i++) {
    if (ok()) return;
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error(`timed out: ${what} ${JSON.stringify(m.getState().hosts)}`);
};
m.start();
await wait("captains", () => m.getState().loaded);
for (const h of m.getState().hosts) console.log(`host ${h.host.name}: ${h.phase}${h.route ? ` over ${h.route.network} (${h.route.address})` : ""}`);
for (const { captain: c } of m.getState().captains) console.log(`captain ${c.name} [${c.status}] ${c.color}`);
const first = m.getState().captains[0];
if (first) {
  m.open(first.hostId, first.captain.id);
  await wait("open", () => m.getState().chat?.phase === "live" || m.getState().chat?.phase === "error");
  const v = m.getState().chat!;
  if (!v.chat) throw new Error(v.error);
  console.log(`opened: ${v.chat.messages.length} messages, ${v.chat.members.length} members, more=${v.chat.hasMore}`);
  if (v.chat.hasMore) await m.loadOlder();
  m.resume();
  await new Promise((r) => setTimeout(r, 500));
  await wait("resync", () => m.getState().chat?.phase === "live");
  const member = v.chat.members[0];
  if (member) {
    m.openMember(member.id);
    await wait("member", () => !!(m.getState().member?.detail || m.getState().member?.error));
    console.log(`member ${member.name}: ${m.getState().member?.error || "ok"}`);
  }
}
console.log("left:", await m.leave());
process.exit(0);
