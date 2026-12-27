import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  captainSettingsTarget,
  captainDeleteTarget,
  createCaptainOpen,
  setCaptainDeleteTarget,
  setCaptainSettingsOpen,
  setCreateCaptainOpen,
} from "../create-captain.ts";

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
});
