import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  captainSettingsTarget,
  captainDeleteTarget,
  createCaptainOpen,
  createCaptainProject,
  defaultCaptainProject,
  isCaptainProject,
  setCaptainDeleteTarget,
  setCaptainSettingsOpen,
  setCreateCaptainOpen,
} from "../create-captain.ts";
import { GLOBAL_CAPTAIN_HOME } from "../captain-profile.ts";

const ada = {
  id: "a",
  name: "Ada",
  project: "",
  avatar: "wave" as const,
  color: "blue",
  seed: 2,
};

describe("captain settings open state", () => {
  it("opens one captain and a new captain clears that target", () => {
    setCreateCaptainOpen(false);
    setCaptainSettingsOpen(ada);
    assert.equal(createCaptainOpen(), true);
    assert.equal(captainSettingsTarget(), ada);
    setCreateCaptainOpen(true);
    assert.equal(createCaptainOpen(), true);
    assert.equal(captainSettingsTarget(), null);
    setCreateCaptainOpen(false);
    assert.equal(createCaptainOpen(), false);
  });

  it("asks to delete one captain without closing settings", () => {
    setCaptainSettingsOpen(ada);
    setCaptainDeleteTarget(ada);
    assert.equal(captainSettingsTarget(), ada);
    assert.equal(captainDeleteTarget(), ada);
    setCaptainDeleteTarget(null);
    assert.equal(captainDeleteTarget(), null);
    assert.equal(captainSettingsTarget(), ada);
    setCaptainSettingsOpen(null);
  });

  it("remembers the project that asked until the dialog closes", () => {
    setCreateCaptainOpen(true, " /work/a ");
    assert.equal(createCaptainProject(), "/work/a");
    setCreateCaptainOpen(true, "/work/b");
    assert.equal(createCaptainProject(), "/work/b");
    setCreateCaptainOpen(false);
    assert.equal(createCaptainProject(), "");
    setCreateCaptainOpen(true, "/work/a");
    setCaptainSettingsOpen(ada);
    assert.equal(createCaptainProject(), "");
    setCaptainSettingsOpen(null);
  });
});

describe("captain project", () => {
  const projects = [{ path: "/work/a" }, { path: "/work/b" }, { path: "/work/gone", missing: true }];

  it("needs a real project", () => {
    assert.equal(isCaptainProject("/work/a"), true);
    assert.equal(isCaptainProject(""), false);
    assert.equal(isCaptainProject("  "), false);
    assert.equal(isCaptainProject(GLOBAL_CAPTAIN_HOME), false);
  });

  it("prefers the menu's project over the current one", () => {
    assert.equal(defaultCaptainProject(projects, "/work/b/", "/work/a"), "/work/b");
    assert.equal(defaultCaptainProject(projects, "/trees/fix", "/work/a"), "/trees/fix");
  });

  it("falls back to the current project", () => {
    assert.equal(defaultCaptainProject(projects, "", "/work/a"), "/work/a");
    assert.equal(defaultCaptainProject(projects, "/work/gone", "/work/a"), "/work/a");
    const linked = [{ path: "/work/a", main: true }, { path: "/trees/fix" }];
    assert.equal(defaultCaptainProject(projects, "", "/trees/fix", linked), "/trees/fix");
  });

  it("leaves the choice open without a usable project", () => {
    assert.equal(defaultCaptainProject(projects, "", ""), "");
    assert.equal(defaultCaptainProject(projects, "", GLOBAL_CAPTAIN_HOME), "");
    assert.equal(defaultCaptainProject(projects, "", "/elsewhere"), "");
  });
});
