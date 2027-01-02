import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { accessDetail, countdown, deviceDetail, endpointLabel, newlyPaired, pairingAddress, serverStatus, spacedCode, typedAddress, unreleasedWarning, type MobileDevice, type MobileReady, type MobileServer } from "../mobile-access.ts";
import { SETTINGS_TABS } from "../settings-nav.ts";

const server = (patch: Partial<MobileServer>): MobileServer => ({ id: "s", name: "Box", state: "owned", detail: "", owned: true, direct: true, pending: false, ...patch });
const device = (patch: Partial<MobileDevice>): MobileDevice => ({ id: "d", name: "Phone", platform: "ios", paired_at: 1, last_seen: 0, online: false, ...patch });
const ready: MobileReady = { ready: true, name: "Me", fingerprint: "ab", enabled: true, lan: false, endpoints: [], gateway_error: "", pairing: false, devices: [], servers: [] };

describe("mobile access", () => {
  it("has a settings section", () => {
    assert.equal(SETTINGS_TABS.find((t) => t.id === "mobile")?.group, "System");
  });

  it("counts down to expiry", () => {
    assert.equal(countdown(300_000, 0), "5:00");
    assert.equal(countdown(65_000, 0), "1:05");
    assert.equal(countdown(1000, 900), "0:01");
    assert.equal(countdown(1000, 5000), "0:00");
  });

  it("describes devices", () => {
    assert.equal(deviceDetail(device({ online: true })), "iOS · Connected");
    assert.equal(deviceDetail(device({ platform: "" })), "Never connected");
    assert.equal(deviceDetail(device({ platform: "android", last_seen: 1000 }), 301_000), "Android · Seen 5m ago");
    assert.equal(newlyPaired(["d"], [device({})]), undefined);
    assert.equal(newlyPaired(["d"], [device({}), device({ id: "e" })])?.id, "e");
  });

  it("describes access", () => {
    assert.equal(endpointLabel("ws://[fd7a::1]:8742/mobile/v1"), "[fd7a::1]:8742");
    assert.match(accessDetail(ready, "this Mac"), /Tailscale/);
    assert.match(accessDetail({ ...ready, enabled: false }, "this Mac"), /^Off/);
  });

  it("formats addresses and codes for pairing by address", () => {
    assert.equal(typedAddress("ws://100.100.1.2:8742/mobile/v1"), "100.100.1.2");
    assert.equal(typedAddress("ws://[fd7a:115c:a1e0::1]:8742/mobile/v1"), "fd7a:115c:a1e0::1");
    assert.equal(typedAddress("ws://100.100.1.2:9000/mobile/v1"), "100.100.1.2:9000");
    assert.equal(pairingAddress(ready), "");
    assert.equal(pairingAddress({ ...ready, endpoints: ["ws://100.100.1.2:8742/mobile/v1"] }), "100.100.1.2");
    assert.equal(spacedCode("012345"), "012 345");
  });

  it("describes servers", () => {
    const of = (patch: Partial<MobileServer>, on = true) => serverStatus(server(patch), on, "this Mac");
    assert.match(of({}).detail, /directly/);
    assert.match(of({ direct: false }).detail, /only through this Mac/);
    assert.match(of({}, false).detail, /off/);
    assert.match(of({ pending: true }).detail, /revocation/);
    assert.equal(of({ state: "needs_update" }).tag, "Needs update");
    assert.match(of({ state: "other", detail: "abcd" }).detail, /another identity \(abcd\)/);
    assert.equal(of({ state: "offline" }).tag, "Owned");
    assert.equal(of({ state: "offline", owned: false }).tag, "Offline");
    assert.deepEqual(of({ state: "unreachable", detail: "No answer." }), { tag: "Unreachable", tone: "err", detail: "No answer. Trying again automatically." });
    assert.match(of({ state: "unreachable", pending: true }, false).detail, /^This Mac can't reach.*once it's back/);
    assert.match(of({ state: "other" }).detail, /take it over/);
    assert.equal(of({ state: "unclaimed" }, false).tag, "Not claimed");
    assert.match(of({ state: "leaving", retrying: true }).detail, /Trying again/);
    assert.match(of({ state: "leaving" }).detail, /Add this server again/);
  });

  it("recognizes the warning before removing an unreleased server", () => {
    assert.equal(unreleasedWarning("Mobile access is still on for Box."), "Mobile access is still on for Box.");
    assert.equal(unreleasedWarning(new Error("server not found")), null);
  });
});
