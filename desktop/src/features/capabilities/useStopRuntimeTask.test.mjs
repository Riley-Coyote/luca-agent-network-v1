import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const read = (relative) =>
  readFileSync(new URL(relative, import.meta.url), "utf8");

test("the task card and Home stop a task by one definition, each naming its own list", () => {
  for (const [file, list] of [
    [
      "../channels/ui/ConversationAgentActivityStrip.tsx",
      /runtimeTasksKey\(task\.conversationId\)/,
    ],
    ["../dashboard/HomeBaseLive.tsx", /ALL_RUNTIME_TASKS_KEY/],
  ]) {
    const owner = read(file);
    assert.match(owner, /useStopRuntimeTask\(/, file);
    assert.doesNotMatch(owner, /cancelRuntimeTask\(/, file);
    assert.match(owner, list, file);
  }
});
