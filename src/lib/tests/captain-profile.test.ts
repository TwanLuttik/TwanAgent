import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { captainIcons, captainHome, loadCaptainProfiles, removeCaptainProfile, saveCaptainProfile } from "../captain-profile.ts";

function mockStorage() {
  const store = new Map<string, string>();
  Object.defineProperty(globalThis, "localStorage", {
    value: {
      getItem: (key: string) => store.get(key) ?? null,
      setItem: (key: string, value: string) => {
        store.set(key, value);
      },
      removeItem: (key: string) => {
        store.delete(key);
      },
    },
    configurable: true,
  });
}

describe("captain profiles", () => {
  it("keeps a named captain and treats an empty project as global", () => {
    mockStorage();
    saveCaptainProfile({ id: "a", name: "Ada", project: "", avatar: "rings", color: "dusk", seed: 3 });
    saveCaptainProfile({ id: "b", name: "Bea", project: "/repo", avatar: "spark", color: "blue", seed: 1 });
    const rows = loadCaptainProfiles();
    assert.equal(loadCaptainProfiles(), rows);
    assert.equal(rows[0]?.name, "Bea");
    assert.equal(rows[1]?.color, "dusk");
    assert.equal(captainHome(""), captainHome(rows[0] && rows[1] ? rows[1].project : "missing"));
    assert.notEqual(captainHome(rows[0]?.project ?? ""), captainHome(""));
  });

  it("draws icons from profiles first, then captains that have no profile", () => {
    const icons = captainIcons(
      [
        { id: "old", title: "Lead", path: "/repo" },
        { id: "a", title: "Ignored", path: "/elsewhere" },
      ],
      [{ id: "a", name: "Ada", project: "", avatar: "crest", color: "flare", seed: 2 }],
    );
    assert.deepEqual(
      icons.map((row) => row.name),
      ["Ada", "Lead"],
    );
    assert.equal(icons[0]?.avatar, "crest");
    assert.equal(icons[0]?.color, "flare");
    assert.equal(icons[1]?.avatar, "wave");
    assert.equal(icons[1]?.color, "blue");
  });

  it("removes one saved captain and leaves the others", () => {
    mockStorage();
    saveCaptainProfile({ id: "a", name: "Ada", project: "", avatar: "rings", color: "dusk", seed: 3 });
    saveCaptainProfile({ id: "b", name: "Bea", project: "/repo", avatar: "spark", color: "blue", seed: 1 });
    const left = removeCaptainProfile("a");
    assert.deepEqual(left.map((row) => row.id), ["b"]);
    assert.deepEqual(loadCaptainProfiles().map((row) => row.id), ["b"]);
    assert.equal(removeCaptainProfile("missing"), loadCaptainProfiles());
  });
});
