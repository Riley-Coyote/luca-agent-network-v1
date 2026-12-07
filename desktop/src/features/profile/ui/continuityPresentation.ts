import type { ViewStatus } from "@/shared/api/mnemosView";
import type { ResidentContinuityInspector } from "@/shared/api/tauriContinuity";

export type LinkedMnemosStatus = Pick<
  ViewStatus,
  "linked" | "mnemosReady" | "reachable"
>;

export type LinkedMnemosPresentation =
  | { state: "unlinked"; note: null }
  | { state: "reachable"; note: string }
  | { state: "unreachable"; note: string };

/**
 * Plain-language note for Polyphonic's own saved handoff while a resident is
 * linked to a Mnemos store. The backend keeps handoff off whenever `linked` is
 * true ("one memory"), even if the store or `mnemos` command can't be reached
 * right now, so copy must stay honest when `reachable` is false.
 */
export function linkedMnemosPresentation(
  status: LinkedMnemosStatus | null | undefined,
): LinkedMnemosPresentation {
  if (!status?.linked) {
    return { state: "unlinked", note: null };
  }
  if (status.reachable) {
    return {
      state: "reachable",
      note: "Off while this agent remembers with its Mnemos memory. Unlink it in the Mnemos tab to use these notes again.",
    };
  }
  if (!status.mnemosReady) {
    return {
      state: "unreachable",
      note: "Off while linked to Mnemos, but Mnemos isn’t on this Mac right now. Reinstall Mnemos, or unlink it in the Mnemos tab to use these notes again.",
    };
  }
  return {
    state: "unreachable",
    note: "Off while linked to Mnemos, but the linked memory file can’t be reached right now. Check the file or relink it in the Mnemos tab, or unlink it to use these notes again.",
  };
}

/** The inspector describes stored state, never what a runtime loaded for a turn. */
export function savedHandoffPresentation(
  data: ResidentContinuityInspector | null,
): {
  label: string;
  detail: string;
  empty: string;
} {
  if (!data) {
    return {
      label: "Status unavailable",
      detail: "Luca could not check this handoff. Messaging still works.",
      empty: "The saved handoff could not be checked. Messaging still works.",
    };
  }
  if (!data.enabled) {
    return {
      label: "Off",
      detail:
        "New handoffs and later handoff injection are off. Messaging still works.",
      empty: "Continuity is off for this resident. Messaging still works.",
    };
  }
  if (data.availability === "locked") {
    return {
      label: "Locked",
      detail:
        "Luca cannot read this encrypted handoff right now. Messaging still works.",
      empty: "The saved handoff is locked. Messaging still works.",
    };
  }
  if (data.availability === "unavailable") {
    return {
      label: "Unavailable",
      detail: "Luca cannot open this handoff right now. Messaging still works.",
      empty: "The saved handoff is unavailable. Messaging still works.",
    };
  }
  if (data.availability === "invalid") {
    return {
      label: "Needs attention",
      detail: "This handoff could not be authenticated. Messaging still works.",
      empty: "This handoff could not be authenticated. Messaging still works.",
    };
  }
  if (data.handoff) {
    return {
      label: "Saved",
      detail:
        "A handoff is stored. Check a specific turn's context receipt to see what Polyphonic delivered.",
      empty: "",
    };
  }
  return {
    label: "No saved handoff",
    detail: "No handoff is stored yet. Messaging still works.",
    empty:
      "No handoff yet. After a meaningful exchange, this resident may preserve a compact working-state summary.",
  };
}

export function handoffJobLabel(
  data: ResidentContinuityInspector | null,
): string {
  if (!data) return "Job status unavailable";
  const state = data?.job?.state;
  if (state === "pending" || state === "running") return "Saving handoff";
  if (state === "failed") {
    return data.job?.lastErrorCode === "continuity_capacity_exhausted"
      ? "Storage limit reached"
      : "Save failed";
  }
  if (state === "completed") return "Latest save completed";
  if (state === "cancelled") return "Save cancelled";
  return "No save job";
}

export function handoffFailureDetail(
  data: ResidentContinuityInspector | null,
): string {
  return data?.job?.lastErrorCode === "continuity_capacity_exhausted"
    ? "Continuity has reached its storage limit. Saved memories are intact, but this handoff could not be saved. Messaging still works."
    : "The latest handoff save failed. Messaging still works.";
}
