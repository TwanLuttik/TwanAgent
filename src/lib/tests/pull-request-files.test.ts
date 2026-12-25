import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { pullRequestFiles } from "../pull-request-files.ts";

const DIFF = `diff --git a/apps/api/src/fast.server.ts b/apps/api/src/fast.server.ts
index 111..222 100644
--- a/apps/api/src/fast.server.ts
+++ b/apps/api/src/fast.server.ts
@@ -1,2 +1,3 @@
 keep
+added
 same
diff --git a/apps/api/src/gone.ts b/apps/api/src/gone.ts
--- a/apps/api/src/gone.ts
+++ /dev/null
@@ -1 +0,0 @@
-removed
`;

describe("pullRequestFiles", () => {
  it("folds each diff under its path and drops the git headers", () => {
    const files = pullRequestFiles(
      [
        { path: "apps/api/src/fast.server.ts", additions: 4, deletions: 0 },
        { path: "apps/api/src/client-ip.ts", additions: 8, deletions: 0 },
      ],
      DIFF,
    );
    assert.deepEqual(
      files.map((file) => file.path),
      ["apps/api/src/fast.server.ts", "apps/api/src/client-ip.ts", "apps/api/src/gone.ts"],
    );
    const server = files[0];
    assert.equal(server?.additions, 4);
    assert.equal(server?.lines.some((line) => line.kind === "meta"), false);
    assert.equal(server?.lines.some((line) => line.kind === "add" && line.text === "added"), true);
    assert.equal(files[1]?.lines.length, 0);
    assert.equal(files[2]?.deletions, 1);
  });
});
