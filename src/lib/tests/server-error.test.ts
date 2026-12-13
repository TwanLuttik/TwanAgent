import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { statusErrorOnDialog } from "../server-error.ts";

describe("server status errors", () => {
  it("does not put another server's failure on the add screen", () => {
    const home = "home-server";
    const adding = "100.127.137.60";
    assert.equal(statusErrorOnDialog("install", adding, home), false);
    assert.equal(statusErrorOnDialog("connect", adding, home), false);
    assert.equal(statusErrorOnDialog("keys", adding, home), false);
    assert.equal(statusErrorOnDialog("trust", adding, home), false);
  });

  it("shows a failure only for the server open on its detail page", () => {
    const home = "home-server";
    assert.equal(statusErrorOnDialog("detail", home, home), true);
    assert.equal(statusErrorOnDialog("detail", "other", home), false);
    assert.equal(statusErrorOnDialog("list", null, home), false);
  });
});
