import assert from "node:assert/strict";
import test from "node:test";

import {
  handoffFailureDetail,
  handoffJobLabel,
  linkedMnemosPresentation,
  savedHandoffPresentation,
} from "./continuityPresentation.ts";

test("capacity failures are distinct from invalid handoffs", () => {
  const data = inspector({
    job: { state: "failed", lastErrorCode: "continuity_capacity_exhausted" },
  });
  assert.equal(handoffJobLabel(data), "Storage limit reached");
  assert.match(handoffFailureDetail(data), /Saved memories are intact/);
  assert.doesNotMatch(handoffFailureDetail(data), /invalid|authenticated/);
});

function inspector(overrides = {}) {
  return {
    enabled: true,
    availability: "empty",
    handoff: null,
    job: null,
    ...overrides,
  };
}

test("a stored handoff is described as saved, not loaded", () => {
  const copy = savedHandoffPresentation(
    inspector({ availability: "ready", handoff: { summary: "Private" } }),
  );
  assert.equal(copy.label, "Saved");
  assert.match(copy.detail, /specific turn's context receipt/);
  assert.doesNotMatch(copy.detail, /was loaded|is current|runtime used/);
  assert.doesNotMatch(JSON.stringify(copy), /Private/);
});

test("off and unavailable handoffs remain separate from messaging", () => {
  for (const state of [
    inspector({ enabled: false }),
    inspector({ availability: "locked" }),
    inspector({ availability: "unavailable" }),
    inspector({ availability: "invalid" }),
    null,
  ]) {
    const copy = savedHandoffPresentation(state);
    assert.match(copy.detail, /Messaging still works/);
    assert.match(copy.empty, /Messaging still works/);
  }
  assert.match(
    savedHandoffPresentation(inspector({ enabled: false })).detail,
    /injection are off/,
  );
});

test("save-job labels report only the latest job state", () => {
  assert.equal(handoffJobLabel(null), "Job status unavailable");
  assert.equal(handoffJobLabel(inspector()), "No save job");
  for (const state of ["pending", "running"]) {
    assert.equal(
      handoffJobLabel(inspector({ job: { state } })),
      "Saving handoff",
    );
  }
  assert.equal(
    handoffJobLabel(inspector({ job: { state: "failed" } })),
    "Save failed",
  );
  assert.equal(
    handoffJobLabel(inspector({ job: { state: "completed" } })),
    "Latest save completed",
  );
});

test("linked Mnemos note distinguishes unlinked, reachable, and unreachable states", () => {
  for (const unlinked of [
    null,
    undefined,
    { linked: false, reachable: false, mnemosReady: true },
    { linked: false, reachable: true, mnemosReady: true },
  ]) {
    assert.deepEqual(linkedMnemosPresentation(unlinked), {
      state: "unlinked",
      note: null,
    });
  }

  const reachable = linkedMnemosPresentation({
    linked: true,
    reachable: true,
    mnemosReady: true,
  });
  assert.equal(reachable.state, "reachable");
  assert.match(reachable.note, /remembers with its Mnemos memory/);
  assert.match(reachable.note, /Unlink it in the Mnemos tab/);

  const missingFile = linkedMnemosPresentation({
    linked: true,
    reachable: false,
    mnemosReady: true,
  });
  assert.equal(missingFile.state, "unreachable");
  assert.doesNotMatch(missingFile.note, /remembers with its Mnemos memory/);
  assert.match(missingFile.note, /memory file can’t be reached right now/);
  assert.match(missingFile.note, /Check the file or relink it/);
  assert.match(missingFile.note, /Mnemos tab/);

  const missingCli = linkedMnemosPresentation({
    linked: true,
    reachable: false,
    mnemosReady: false,
  });
  assert.equal(missingCli.state, "unreachable");
  assert.doesNotMatch(missingCli.note, /remembers with its Mnemos memory/);
  assert.match(missingCli.note, /Mnemos isn’t on this Mac right now/);
  assert.match(missingCli.note, /Reinstall Mnemos/);
  assert.match(missingCli.note, /Mnemos tab/);
});
