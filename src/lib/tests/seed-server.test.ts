import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { seedOnSend, showRunServerChoice } from "../seed-server.ts";

describe("running a new chat on a server", () => {
  it("shows the server control only on an empty chat in a local project", () => {
    assert.equal(showRunServerChoice({ emptyChat: true, localProject: true }), true);
    assert.equal(showRunServerChoice({ emptyChat: false, localProject: true }), false);
    assert.equal(showRunServerChoice({ emptyChat: true, localProject: false }), false);
  });

  it("copies the project only when that empty local chat is sent to a server", () => {
    assert.equal(
      seedOnSend({ serverId: "box", emptyChat: true, localProject: true, forcedText: false }),
      true,
    );
    assert.equal(
      seedOnSend({ serverId: "", emptyChat: true, localProject: true, forcedText: false }),
      false,
    );
    assert.equal(
      seedOnSend({ serverId: "box", emptyChat: false, localProject: true, forcedText: false }),
      false,
    );
    assert.equal(
      seedOnSend({ serverId: "box", emptyChat: true, localProject: false, forcedText: false }),
      false,
    );
    assert.equal(
      seedOnSend({ serverId: "box", emptyChat: true, localProject: true, forcedText: true }),
      false,
    );
  });
});
