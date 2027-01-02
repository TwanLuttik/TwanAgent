import assert from "node:assert/strict";
import { test } from "node:test";
import type { Credentials } from "../src/client/types.ts";
import { credentialStore, migratingVault, movedKey, VaultLocked, type Keychain } from "../src/lib/vault.ts";

const KEY = "twanagent.credentials";
const creds = { identity: "id", seed: "seed", grant: { payload: "", sig: "" } } as Credentials;
const raw = JSON.stringify(creds);

function chain() {
  const items = new Map<string, string>();
  const fail = { get: false, set: false, remove: false, hide: false, garble: false };
  const k: Keychain = {
    get: async (key) => {
      if (fail.get) throw new Error("locked");
      return fail.hide ? null : (items.get(key) ?? null);
    },
    set: async (key, v) => {
      if (fail.set) throw new Error("full");
      items.set(key, fail.garble ? "x" : v);
    },
    remove: async (key) => {
      if (fail.remove) throw new Error("locked");
      items.delete(key);
    },
  };
  return { k, items, fail };
}

function rig() {
  const now = chain();
  const old = chain();
  const state = { unlocked: true };
  const vault = () => migratingVault(now.k, old.k, async () => state.unlocked);
  return { now, old, state, vault, store: () => credentialStore(vault()) };
}

test("an old pairing moves over once", async () => {
  const r = rig();
  r.old.items.set(KEY, raw);
  assert.deepEqual(await r.store().load(), creds);
  assert.equal(r.now.items.get(movedKey(KEY)), raw);
  assert.equal(r.old.items.size, 0);
  // Now readable while locked.
  r.old.fail.get = true;
  r.state.unlocked = false;
  assert.deepEqual(await r.store().load(), creds);
});

test("a failed move keeps the old pairing", async () => {
  for (const how of ["set", "garble"] as const) {
    const r = rig();
    r.old.items.set(KEY, raw);
    r.now.fail[how] = true;
    assert.deepEqual(await r.store().load(), creds);
    assert.equal(r.old.items.get(KEY), raw);
    assert.equal(r.now.items.size, 0);
    r.now.fail[how] = false;
    assert.deepEqual(await r.store().load(), creds);
    assert.equal(r.old.items.size, 0);
  }
});

test("an interrupted move finishes later", async () => {
  const r = rig();
  r.old.items.set(KEY, raw);
  r.old.fail.remove = true;
  const s = r.store();
  assert.deepEqual(await s.load(), creds);
  await s.save({ ...creds, identity: "new" });
  r.old.fail.remove = false;
  assert.equal((await r.store().load())?.identity, "new");
  assert.equal(r.old.items.size, 0);
});

test("an unreadable keychain is never taken for no pairing", async () => {
  const r = rig();
  assert.equal(await r.store().load(), null);
  r.now.fail.get = true;
  await assert.rejects(r.store().load());
  r.now.fail.get = false;
  r.old.fail.get = true;
  await assert.rejects(r.store().load());
  r.old.fail.get = false;
  r.old.fail.hide = true;
  r.state.unlocked = false;
  await assert.rejects(r.store().load(), VaultLocked);
  r.state.unlocked = true;
  assert.equal(await r.store().load(), null);
});

test("clearing can't bring an older pairing back", async () => {
  const r = rig();
  r.old.items.set(KEY, raw);
  r.now.items.set(movedKey(KEY), raw);
  r.old.fail.remove = true;
  await assert.rejects(r.store().clear());
  assert.ok(r.now.items.has(movedKey(KEY)));
  r.old.fail.remove = false;
  await r.store().clear();
  assert.equal(await r.store().load(), null);
});

test("operations run in order", async () => {
  const r = rig();
  r.old.items.set(KEY, raw);
  const v = r.vault();
  const [, , got] = await Promise.all([v.get(KEY), v.remove(KEY), v.get(KEY)]);
  assert.equal(got, null);
});
