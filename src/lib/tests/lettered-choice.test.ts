import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { letteredChoice } from "../lettered-choice.ts";

const QUESTION = `The QMS will send a finished sticker image.

Where does that program run?

A. One PC in the lab, the one with the Brother printer. Any browser that opens a label sends the job to that PC.

B. Several PCs can each run it, each with its own Brother printer. The job goes to one of them — you tell me which.

C. Something else. Tell me how the stations are set up.
`;

describe("letteredChoice", () => {
  it("takes a trailing A B C list off the question", () => {
    const choice = letteredChoice(QUESTION);
    assert.ok(choice);
    assert.equal(choice.lead, "The QMS will send a finished sticker image.\n\nWhere does that program run?");
    assert.deepEqual(
      choice.options.map((option) => option.letter),
      ["A", "B", "C"],
    );
    assert.equal(
      choice.options[0]?.text,
      "One PC in the lab, the one with the Brother printer. Any browser that opens a label sends the job to that PC.",
    );
    assert.equal(
      choice.options[2]?.text,
      "Something else. Tell me how the stations are set up.",
    );
  });

  it("returns null when the reply has no lettered list", () => {
    assert.equal(letteredChoice("Just do the obvious thing."), null);
  });

  it("returns null for a single option", () => {
    assert.equal(letteredChoice("Pick one.\n\nA. Only this."), null);
  });

  it("returns null when prose follows the list", () => {
    assert.equal(letteredChoice("A. One\n\nB. Two\n\nTell me more."), null);
  });

  it("accepts parentheses, bold labels, and list markers", () => {
    const choice = letteredChoice(["Which?", "", "- **A.** First path", "", "B) Second path"].join("\n"));
    assert.ok(choice);
    assert.deepEqual(
      choice.options.map((option) => [option.letter, option.text]),
      [
        ["A", "First path"],
        ["B", "Second path"],
      ],
    );
  });

  it("keeps an indented continuation on its option", () => {
    const choice = letteredChoice(
      ["Where?", "", "A. One PC.", "   Any browser sends the job.", "", "B. Several PCs."].join("\n"),
    );
    assert.ok(choice);
    assert.equal(choice.options[0]?.text, "One PC. Any browser sends the job.");
    assert.equal(choice.options[1]?.text, "Several PCs.");
  });

  it("ignores a list that is still inside a code fence", () => {
    const text = ["```", "A. One", "B. Two", "```"].join("\n");
    assert.equal(letteredChoice(text), null);
  });

  it("returns null unless the letters start at A and stay consecutive", () => {
    assert.equal(letteredChoice("B. Two\n\nC. Three"), null);
    assert.equal(letteredChoice("A. One\n\nB. Two\n\nD. Four"), null);
  });

  it("normalizes lowercase letters", () => {
    const choice = letteredChoice("a. First\n\nb. Second");
    assert.deepEqual(
      choice?.options.map((option) => option.letter),
      ["A", "B"],
    );
  });
});
