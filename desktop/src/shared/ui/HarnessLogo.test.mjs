import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import {
  HARNESS_LABELS,
  HARNESS_LOGOS,
  harnessHasLogo,
  harnessIdForAgent,
  harnessIdFromRuntimeId,
} from "./HarnessLogo.tsx";

const logoSource = readFileSync(
  new URL("./HarnessLogo.tsx", import.meta.url),
  "utf8",
);
const doctorSource = readFileSync(
  new URL(
    "../../features/settings/ui/DoctorSettingsPanel.tsx",
    import.meta.url,
  ),
  "utf8",
);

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

test("brand logo polarity tracks app .dark root class rather than OS media query", () => {
  assert.doesNotMatch(
    logoSource,
    /\bdark:(invert|brightness-100|drop-shadow-none)\b/,
  );
  assert.match(logoSource, /\[\.dark_&\]:invert/);
  assert.match(logoSource, /\[\.dark_&\]:brightness-100/);
  assert.match(logoSource, /\[\.dark_&\]:drop-shadow-none/);
  assert.doesNotMatch(doctorSource, /\bdark:brightness-100\b/);
  assert.match(doctorSource, /\[\.dark_&\]:brightness-100/);
});
