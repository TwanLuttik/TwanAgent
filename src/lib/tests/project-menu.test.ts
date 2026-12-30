import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { projectMenuSections } from "../all-projects.ts";

const row = (path: string, depth = 0) => ({ row: { path }, depth });

describe("projectMenuSections", () => {
  it("lifts favorites and keeps their members with them", () => {
    const rows = [row("/a"), row("/g"), row("/b", 1), row("/c")];
    const { pinned, rest } = projectMenuSections(rows, ["/g", "/c"]);
    assert.deepEqual(pinned, [rows[1], rows[2], rows[3]]);
    assert.deepEqual(rest, [rows[0]]);
  });

  it("leaves a favorite member inside its group", () => {
    const rows = [row("/g"), row("/b", 1)];
    assert.deepEqual(projectMenuSections(rows, ["/b"]), { pinned: [], rest: rows });
  });
});
