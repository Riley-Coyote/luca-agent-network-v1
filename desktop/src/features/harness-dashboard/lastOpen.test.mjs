import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  forgetHarnessOpen,
  readHarnessOpen,
  rememberHarnessOpen,
  resetHarnessOpen,
} from "./lastOpen.ts";

describe("what was last open on a runtime's page (WP-72)", () => {
  it("remembers per runtime, forgets one, and clears all on a community reset", () => {
    resetHarnessOpen();
    assert.equal(readHarnessOpen("claude_code"), null);
    rememberHarnessOpen("claude_code", { task: "task-a" });
    rememberHarnessOpen("codex", { session: "stable-b" });
    assert.deepEqual(readHarnessOpen("claude_code"), { task: "task-a" });
    assert.deepEqual(readHarnessOpen("codex"), { session: "stable-b" });
    forgetHarnessOpen("claude_code");
    assert.equal(readHarnessOpen("claude_code"), null);
    assert.deepEqual(readHarnessOpen("codex"), { session: "stable-b" });
    resetHarnessOpen();
    assert.equal(readHarnessOpen("codex"), null);
  });
});
