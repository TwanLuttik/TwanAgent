import assert from "node:assert/strict";
import { test } from "node:test";
import type { CaptainClient, CaptainRef, ClientState } from "../src/client/types.ts";
import { opening, readable } from "../src/lib/plain-text.ts";
import { scopeClient } from "../src/lib/scoped-client.ts";
import { depthBack, entriesFor, follow, type Entry } from "../src/lib/stack.ts";

const ref = (id: string, hostId = "h") => ({ hostId, captain: { id } }) as CaptainRef;

function fake() {
  let s = { captains: [], chat: null, member: null } as unknown as ClientState;
  const acted: string[] = [];
  const put = (p: object) => (s = { ...s, ...p });
  const c = {
    getState: () => s,
    subscribe: () => () => {},
    put,
    acted,
    open: (hostId: string, captainId: string) => (s.chat?.captainId === captainId && s.chat.hostId === hostId ? undefined : put({ chat: { hostId, captainId }, member: null })),
    close: () => put({ chat: null, member: null }),
    openMember: (memberId: string) => put({ member: { memberId } }),
    closeMember: () => put({ member: null }),
    send: async (t: string) => void acted.push(`${s.chat?.captainId}:${t}`),
    approve: async () => void acted.push("approve"),
  };
  return { c, client: c as unknown as CaptainClient };
}

test("the open chat follows the top screen", () => {
  const { c, client } = fake();
  const stack = entriesFor({ k: "captain", target: ref("a"), member: "m" });
  assert.deepEqual(stack.map((e) => e.name), ["List", "Captain", "Member"]);
  follow(client, stack[2]);
  assert.equal(c.getState().chat?.captainId, "a");
  assert.equal(c.getState().member?.memberId, "m");
  follow(client, stack[1]);
  assert.equal(c.getState().member, null);
  c.put({ captains: [ref("a", "other")] });
  follow(client, stack[1]);
  assert.equal(c.getState().chat?.hostId, "other");
  follow(client, stack[0]);
  assert.equal(c.getState().chat, null);
});

test("a captain already in the stack is returned to", () => {
  const stack: Entry[] = [...entriesFor({ k: "captain", target: ref("a") }), { name: "Captain", params: { target: ref("b") } }];
  assert.equal(depthBack(stack, "a"), 1);
  assert.equal(depthBack(stack, "c"), 0);
});

test("a covered screen keeps its chat and can't act on another", async () => {
  const { c, client } = fake();
  client.open("h", "a");
  const scoped = scopeClient(client, "a");
  assert.equal(scoped.getState().chat?.captainId, "a");
  await scoped.send("one");
  client.open("h", "b");
  assert.equal(scoped.getState().chat?.captainId, "a");
  await scoped.send("two");
  await assert.rejects(scoped.approve("x", true));
  assert.deepEqual(c.acted, ["a:one"]);
});

test("copied text keeps its shape", () => {
  assert.equal(readable("# Hi\n\n**bold** [x](https://e.com)\n\n- one\n- two"), "Hi\n\nbold x (https://e.com)\n\n• one\n• two");
});

test("long messages fold outside code fences", () => {
  assert.equal(opening("short"), null);
  const head = opening(`${"word ".repeat(300)}\n\n\`\`\`\n${"line\n".repeat(800)}\`\`\``)!;
  assert.equal((head.match(/```/g)?.length ?? 0) % 2, 0);
});
