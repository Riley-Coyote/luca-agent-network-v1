import assert from "node:assert/strict";
import test from "node:test";

import {
  HARNESS_LABELS,
  HARNESS_LOGOS,
  harnessHasLogo,
  harnessIdForAgent,
  harnessIdFromRuntimeId,
} from "./HarnessLogo.tsx";

test("recognizes antigravity ids and agy executable paths without false positives", () => {
  assert.equal(harnessIdFromRuntimeId("antigravity"), "antigravity");
  assert.equal(harnessIdFromRuntimeId("Antigravity"), "antigravity");
  assert.equal(harnessIdFromRuntimeId("agy"), "antigravity");
  assert.equal(
    harnessIdFromRuntimeId("/Users/example/.local/bin/agy"),
    "antigravity",
  );
  assert.equal(harnessIdFromRuntimeId("C:\\Tools\\AGY.EXE"), "antigravity");
  assert.equal(harnessIdFromRuntimeId("pedagogy-agent"), "other");
  assert.equal(
    harnessIdForAgent({ agentCommand: "/Users/example/.local/bin/agy" }),
    "antigravity",
  );
});

test("antigravity exposes a local inline SVG mark and canonical label", () => {
  assert.equal(HARNESS_LABELS.antigravity, "Antigravity");
  assert.equal(harnessHasLogo("antigravity"), true);
  assert.match(HARNESS_LOGOS.antigravity ?? "", /^data:image\/svg\+xml,/);
});
