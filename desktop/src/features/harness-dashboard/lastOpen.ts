import type { HarnessRuntimeFamily } from "@/shared/api/tauriHarnessDashboard";

/** What is open on a runtime's page, as its address carries it. */
export type HarnessOpenSelection = { task?: string; session?: string };

/**
 * What this person last had open on each runtime's page, for this app session
 * only: in memory, never on disk. Coming back through the rail reopens it.
 * Community-scoped: `resetCommunityState()` clears it on a community switch.
 */
const lastOpen = new Map<HarnessRuntimeFamily, HarnessOpenSelection>();

export function rememberHarnessOpen(
  runtimeFamily: HarnessRuntimeFamily,
  selection: HarnessOpenSelection,
): void {
  lastOpen.set(runtimeFamily, { ...selection });
}

export function readHarnessOpen(
  runtimeFamily: HarnessRuntimeFamily,
): HarnessOpenSelection | null {
  const selection = lastOpen.get(runtimeFamily);
  return selection ? { ...selection } : null;
}

export function forgetHarnessOpen(runtimeFamily: HarnessRuntimeFamily): void {
  lastOpen.delete(runtimeFamily);
}

/** Clears every runtime's remembered selection (community switch). */
export function resetHarnessOpen(): void {
  lastOpen.clear();
}
