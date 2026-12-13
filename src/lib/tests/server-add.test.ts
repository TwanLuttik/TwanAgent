import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { selectedAfterReload, serverForAdd } from "../server-add.ts";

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
