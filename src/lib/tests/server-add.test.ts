import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  afterInstall,
  fingerprintCommand,
  foundMachines,
  hasProgram,
  initialKeys,
  isWindowsHost,
  loginLabel,
  parseAddress,
  presenceView,
  previewView,
  reviewOf,
  selectedAfterReload,
  serverForAdd,
  suggestedName,
  validPort,
} from "../server-add.ts";
import type { AgentServer, ServerInspection } from "../tauri-api/machines.ts";

const home = { id: "home", host: "100.68.3.112", port: 22 };
const added = { id: "new", host: "100.127.137.60", port: 22 };

describe("adding a server", () => {
  it("does not open the server that was already selected", () => {
    assert.equal(serverForAdd([home], "100.127.137.60", 22), null);
    assert.deepEqual(serverForAdd([home, added], "100.127.137.60", 22), added);
  });

  it("keeps the server just added when the list reload is for the list step only", () => {
    assert.equal(selectedAfterReload("keys", added.id, [home]), added.id);
    assert.equal(selectedAfterReload("detail", added.id, [home]), added.id);
    assert.equal(selectedAfterReload("list", null, [home]), home.id);
    assert.equal(selectedAfterReload("list", home.id, [home, added]), home.id);
  });
});

const lab: AgentServer = { id: "lab", name: "Lab", user: "dev", host: "192.168.1.20", port: 22, installed_at: "", paired: true };
const box: AgentServer = { ...lab, id: "box", name: "Box", host: "192.168.1.30" };

function seen(over: Partial<ServerInspection> = {}): ServerInspection {
  return {
    status: { installed: true, version: "twanagent-server 1.2.0", path: "", online: true },
    presence: "running",
    os: "Linux",
    arch: "aarch64",
    hostname: "lab-mini",
    identity: "",
    fingerprint: "",
    elsewhere: "",
    projects: 0,
    providers: [],
    clients: 0,
    installable: "1.2.0",
    install_blocker: "",
    known: null,
    occupant: null,
    check: null,
    ...over,
  };
}

describe("server addresses", () => {
  it("splits a pasted address into user, host, and port", () => {
    assert.deepEqual(parseAddress(" 10.0.0.5 "), { host: "10.0.0.5" });
    assert.deepEqual(parseAddress("me@10.0.0.5:2222"), { host: "10.0.0.5", user: "me", port: 2222 });
    assert.deepEqual(parseAddress("ssh -p 2200 me@box.local"), { host: "box.local", user: "me", port: 2200 });
    assert.deepEqual(parseAddress("ssh://me@box"), { host: "box", user: "me" });
  });

  it("keeps an OrbStack machine and an IPv6 address whole", () => {
    assert.deepEqual(parseAddress("ubuntu@orb"), { host: "ubuntu@orb" });
    assert.deepEqual(parseAddress("fe80::1"), { host: "fe80::1" });
  });

  it("accepts only real ports", () => {
    assert.equal(validPort("22"), 22);
    for (const bad of ["", "0", "65536", "2x"]) assert.equal(validPort(bad), null);
    assert.equal(loginLabel({ user: "me", host: "box", port: 2200 }), "me@box:2200");
  });
});

describe("nearby machines", () => {
  const found = [
    { host: "192.168.1.20", port: 22, label: "192.168.1.20" },
    { host: "192.168.1.9", port: 22, label: "192.168.1.9" },
    { host: "192.168.1.44", port: 22, label: "192.168.1.44" },
    { host: "dev@orb", port: 22, label: "dev · OrbStack" },
  ];
  const recognized = [{ host: "192.168.1.44", port: 22, server_id: "box" }];

  it("puts a recognized server first and saved ones last", () => {
    const rows = foundMachines(found, [lab, box], recognized, null);
    assert.deepEqual(rows.map((row) => row.host), ["192.168.1.44", "dev@orb", "192.168.1.9", "192.168.1.20"]);
    assert.equal(rows[0].saved?.id, "box");
    assert.equal(rows[0].moved, true);
    assert.equal(rows[1].title, "dev");
    assert.equal(rows[3].moved, false);
  });

  it("filters by what was typed", () => {
    assert.deepEqual(foundMachines(found, [lab, box], recognized, box, "orb").map((row) => row.host), ["dev@orb"]);
  });
});

describe("checking before trusting", () => {
  const base = { status: seen().status, presence: "installed" as const, os: "Darwin", arch: "arm64", installable: "1.3.0", install_blocker: "" };

  it("shows the installed version and any update", () => {
    assert.deepEqual(previewView(base), { tone: "ok", title: "TwanAgent 1.2.0 is installed", text: "macOS · arm64" });
    const old = { ...base, status: { ...base.status, update: true, available: "1.3.0" } };
    assert.match(previewView(old).text, /1\.3\.0 is available/);
  });

  it("says what can be installed on an empty machine", () => {
    assert.match(previewView({ ...base, presence: "missing" }).text, /1\.3\.0 can be installed/);
    const linux = previewView({ ...base, presence: "missing", os: "Linux", arch: "x86_64" });
    assert.notEqual(linux.tone, "warn");
    assert.match(linux.text, /Linux · x86_64.*1\.3\.0 can be installed/);
    const blocked = previewView({ ...base, presence: "missing", installable: "", install_blocker: "not supported" });
    assert.deepEqual([blocked.tone, blocked.text], ["warn", "Not supported"]);
  });

  it("points at the right place to read a fingerprint", () => {
    assert.equal(fingerprintCommand("dev@orb", "ssh-ed25519")?.where, "here");
    assert.match(fingerprintCommand("10.0.0.5", "ecdsa-sha2-nistp256")?.command ?? "", /ssh_host_ecdsa_key/);
    assert.equal(fingerprintCommand("10.0.0.5", "other"), null);
  });
});

describe("reviewing a server", () => {
  const match = { server: lab, evidence: "identity" as const, same_address: false, saved_online: false };

  it("offers to move a saved server found at a new address", () => {
    assert.deepEqual(reviewOf(seen(), null), { kind: "new" });
    assert.deepEqual(reviewOf(seen({ known: match }), null), { kind: "moved", server: lab, savedOnline: false });
    assert.deepEqual(reviewOf(seen({ known: { ...match, same_address: true } }), null), { kind: "saved", server: lab });
    assert.deepEqual(reviewOf(seen({ known: match, occupant: box }), null), { kind: "taken", server: box });
  });

  it("asks before moving onto a machine that was not confirmed", () => {
    const check = { verdict: "same" as const, evidence: "pairing" as const, needs_confirmation: false, paired: true };
    assert.deepEqual(reviewOf(seen({ check }), lab), { kind: "move", server: lab, verdict: "same", confirm: false });
    assert.deepEqual(reviewOf(seen(), lab), { kind: "move", server: lab, verdict: "unknown", confirm: true });
    assert.deepEqual(reviewOf(seen({ check, occupant: box }), lab), { kind: "taken", server: box });
  });

  it("says what was found on the machine", () => {
    assert.equal(presenceView(seen()).title, "TwanAgent 1.2.0 is running");
    assert.equal(hasProgram(seen({ presence: "stopped" })), true);
    assert.equal(hasProgram(seen({ presence: "leftover" })), false);
    assert.match(presenceView(seen({ presence: "elsewhere", elsewhere: "/usr/bin/twanagent-server" })).text, /usr\/bin/);
  });

  it("suggests a name and leaves keys on the server alone", () => {
    assert.equal(suggestedName(seen(), "10.0.0.5"), "lab-mini");
    assert.equal(suggestedName(seen(), "dev@orb", "dev · OrbStack"), "dev");
    assert.equal(suggestedName({ hostname: "" }, "10.0.0.1", "Gateway"), "10.0.0.1");
    assert.deepEqual(initialKeys(["xai", "openai"], ["xai"]), ["openai"]);
  });

  it("takes the pairing a Windows install made", () => {
    assert.ok(isWindowsHost("Windows"));
    assert.ok(!isWindowsHost("Darwin"));
    assert.equal(afterInstall({ paired: false }, "Windows", { paired: true }).paired, true);
    const unix = { paired: true };
    assert.equal(afterInstall(unix, "Linux", { paired: false }), unix);
  });
});
