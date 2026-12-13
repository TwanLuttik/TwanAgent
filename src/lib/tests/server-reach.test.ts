import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { pruneServerReach, rememberServerReach, rememberServerStatus, serverReachSnapshot, serverReachView, withReach } from "../server-reach.ts";
import type { ServerInstallStatus } from "../tauri.ts";

function status(online: boolean): ServerInstallStatus {
  return { installed: true, version: "1.0.0-beta.11", path: "~/.twanagent/bin/twanagent-server", online };
}

describe("server reach", () => {
  it("keeps the last install read when only the port check changes", () => {
    const next = withReach({ online: true, status: status(true) }, false);
    assert.equal(next.online, false);
    assert.equal(next.status?.online, false);
    assert.equal(next.status?.version, "1.0.0-beta.11");
    assert.equal(next.status?.installed, true);
  });

  it("remembers a port check before any install read", () => {
    rememberServerReach("a", true);
    assert.deepEqual(serverReachSnapshot().a, { online: true, status: null });
    rememberServerStatus("a", status(true));
    assert.equal(serverReachSnapshot().a?.status?.installed, true);
    rememberServerReach("a", false);
    assert.equal(serverReachSnapshot().a?.online, false);
    assert.equal(serverReachSnapshot().a?.status?.installed, true);
  });

  it("lets the port check decide up or down before SSH finishes", () => {
    assert.deepEqual(serverReachView({ online: false }, true), { label: "Up", online: true });
    assert.deepEqual(serverReachView({ online: true }, false), { label: "Down", online: false });
    assert.deepEqual(serverReachView("checking", null), { label: "Checking", online: null });
    assert.deepEqual(serverReachView(undefined, null), { label: "Checking", online: null });
  });

  it("drops a server that is no longer saved", () => {
    rememberServerReach("gone", true);
    rememberServerReach("kept", false);
    pruneServerReach(["kept"]);
    assert.equal(serverReachSnapshot().gone, undefined);
    assert.equal(serverReachSnapshot().kept?.online, false);
  });
});
