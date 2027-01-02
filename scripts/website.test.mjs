// Checks for the static site in website/. Run: node --test scripts/website.test.mjs
import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";
import { compareVersions, loadDownloads, pickDownloads, versionLine } from "../website/downloads.js";

const base = "https://github.com/TwanLuttik/TwanAgent/releases/download";
const asset = (v, name, extra = {}) => ({ name, state: "uploaded", size: 1000, browser_download_url: `${base}/v${v}/${name}`, ...extra });
const mac = (v, extra) => asset(v, `TwanAgent_${v}_universal.app.tar.gz`, extra);
const win = (v, extra) => asset(v, `TwanAgent_${v}_x64-setup.exe`, extra);
const server = (v) => asset(v, "twanagent-server-1.0.0-x86_64-pc-windows-msvc.exe");
const release = (v, assets, extra = {}) => ({ tag_name: `v${v}`, draft: false, prerelease: false, assets, ...extra });
const memory = () => { const m = new Map(); return { getItem: (k) => m.get(k) ?? null, setItem: (k, v) => m.set(k, v) }; };
const reply = (body, ok = true) => async () => ({ ok, json: async () => body });

test("versions sort by semver", () => {
  assert.ok(compareVersions("v1.0.0-beta.10", "v1.0.0-beta.9") > 0);
  assert.ok(compareVersions("1.0.0", "1.0.0-rc.1") > 0);
  assert.ok(compareVersions("1.2.0", "1.10.0") < 0);
  assert.equal(compareVersions("v1.0.0+abc", "1.0.0"), 0);
});

test("picks the newest release, prereleases included", () => {
  const found = pickDownloads([
    release("1.0.0-beta.9", [mac("1.0.0-beta.9"), win("1.0.0-beta.9")]),
    release("1.0.0-beta.10", [server("1.0.0-beta.10"), mac("1.0.0-beta.10"), win("1.0.0-beta.10")], { prerelease: true }),
  ]);
  assert.equal(found.macos.url, `${base}/v1.0.0-beta.10/TwanAgent_1.0.0-beta.10_universal.app.tar.gz`);
  assert.equal(found.windows.name, "TwanAgent_1.0.0-beta.10_x64-setup.exe");
  assert.equal(versionLine(found), "Version 1.0.0-beta.10.");
});

test("falls back per platform when a fresh release is incomplete", () => {
  const found = pickDownloads([
    release("1.1.0", [mac("1.1.0"), server("1.1.0"), win("1.1.0", { state: "starter" })]),
    release("1.0.0", [mac("1.0.0"), win("1.0.0")]),
  ]);
  assert.equal(found.macos.version, "1.1.0");
  assert.equal(found.windows.version, "1.0.0");
  assert.equal(versionLine(found), "macOS 1.1.0, Windows 1.0.0.");
});

test("ignores drafts, signatures, foreign links, and junk", () => {
  const found = pickDownloads([
    release("3.0.0", [mac("3.0.0")], { draft: true }),
    release("2.0.0", [mac("2.0.0", { browser_download_url: "https://example.com/x" }), asset("2.0.0", "TwanAgent_2.0.0_x64-setup.exe.sig"), null]),
    release("nightly", [mac("nightly")]),
    null,
  ]);
  assert.deepEqual(found, {});
  assert.deepEqual(pickDownloads({ message: "rate limited" }), {});
  assert.equal(versionLine({}), "");
});

test("caches a good answer and survives failures", async () => {
  const storage = memory();
  const body = [release("1.0.0", [mac("1.0.0")])];
  const fail = async () => { throw new Error("offline"); };
  assert.equal((await loadDownloads({ fetcher: reply(body), storage, now: 0 })).macos.version, "1.0.0");
  assert.equal((await loadDownloads({ fetcher: fail, storage, now: 1000 })).macos.version, "1.0.0");
  assert.deepEqual(await loadDownloads({ fetcher: fail, storage, now: 3_600_000 }), {});
  assert.deepEqual(await loadDownloads({ fetcher: reply({}, false) }), {});
  const hang = (_, { signal }) => new Promise((_, no) => signal.addEventListener("abort", () => no(new Error("timeout"))));
  assert.deepEqual(await loadDownloads({ fetcher: hang, timeout: 10 }), {});
});

test("every local reference in the page exists and works under a subpath", () => {
  const site = new URL("../website/", import.meta.url);
  const html = fs.readFileSync(new URL("index.html", site), "utf8");
  const refs = [...html.matchAll(/(?:src|href)="([^"]+)"/g)].map((m) => m[1]);
  for (const m of html.matchAll(/srcset="([^"]+)"/g)) refs.push(...m[1].split(",").map((s) => s.trim().split(" ")[0]));
  for (const m of html.matchAll(/content="https:\/\/twanluttik\.github\.io\/TwanAgent\/([^"]+)"/g)) refs.push(m[1]);
  for (const ref of refs) {
    if (ref.startsWith("https://")) continue;
    if (ref.startsWith("#")) { assert.ok(html.includes(`id="${ref.slice(1)}"`), ref); continue; }
    assert.ok(!ref.startsWith("/"), `${ref} must be relative`);
    assert.ok(fs.existsSync(new URL(ref, site)), `${ref} is missing`);
  }
  for (const [img] of html.matchAll(/<img\b[^>]*>/g)) assert.match(img, /\balt="/, img);
});
