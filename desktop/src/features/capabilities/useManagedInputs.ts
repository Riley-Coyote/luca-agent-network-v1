import * as React from "react";
import {
  listPendingManagedInputs,
  listenForManagedInputChanges,
  type PendingManagedInput,
  MANAGED_INPUT_REFRESH_EVENT,
} from "@/shared/api/managedInputs";
import type { ListStanding, StandingList } from "@/shared/lib/listStanding";

/**
 * The pending questions, read and kept current once for the whole app
 * (WP-88): every reader shares one list, one set of listeners and one read
 * per change, focus or return to the window. A read that finds the same
 * questions keeps the same list, so nothing redraws for it. The reader starts
 * with its first subscriber and stops, forgetting everything, with its last,
 * so a community switch (which unmounts every reader) starts it afresh.
 */
const NONE: PendingManagedInput[] = [];
let rows: PendingManagedInput[] = NONE;
let standing: ListStanding = "unanswered";
const readers = new Set<() => void>();
let live = false;
let generation = 0;
let resolvedIds = new Set<string>();
let session = 0;
let stopListening: (() => void) | undefined;

function tell() {
  for (const reader of readers) reader();
}

function sameRows(a: PendingManagedInput[], b: PendingManagedInput[]) {
  return (
    a.length === b.length &&
    (a.length === 0 || JSON.stringify(a) === JSON.stringify(b))
  );
}

function settle(nextRows: PendingManagedInput[], nextStanding: ListStanding) {
  const keptRows = sameRows(nextRows, rows) ? rows : nextRows;
  if (keptRows === rows && nextStanding === standing) return;
  rows = keptRows;
  standing = nextStanding;
  tell();
}

async function refresh() {
  const own = ++generation;
  try {
    const next = await listPendingManagedInputs();
    if (live && own === generation)
      settle(
        next.filter((item) => !resolvedIds.has(item.pendingId)),
        "answered",
      );
  } catch {
    // A temporary IPC failure is not proof that a question was resolved.
    if (live && own === generation) settle(rows, "failed");
  }
}

function reconcile(resolvedId?: string) {
  if (!live) return;
  if (resolvedId) {
    resolvedIds.add(resolvedId);
    settle(
      rows.filter((item) => item.pendingId !== resolvedId),
      standing,
    );
  }
  void refresh();
}

const onFocus = () => reconcile();
const onDecision = (event: Event) => {
  const id = (event as CustomEvent<{ pendingId?: unknown }>).detail?.pendingId;
  reconcile(typeof id === "string" ? id : undefined);
};
const onVisible = () => {
  if (document.visibilityState === "visible") reconcile();
};

function start() {
  live = true;
  const mine = ++session;
  window.addEventListener("focus", onFocus);
  window.addEventListener(MANAGED_INPUT_REFRESH_EVENT, onDecision);
  document.addEventListener("visibilitychange", onVisible);
  // Listing must not depend on event registration succeeding. Reconcile
  // again after registration to close the subscribe/snapshot race.
  void refresh();
  void listenForManagedInputChanges(reconcile)
    .then((dispose) => {
      // Stopped (and perhaps started again) since: this one is spent.
      if (!live || mine !== session) {
        dispose();
        return;
      }
      stopListening = dispose;
      void refresh();
    })
    .catch(() => {
      if (live && mine === session) void refresh();
    });
}

function stop() {
  live = false;
  generation += 1;
  stopListening?.();
  stopListening = undefined;
  window.removeEventListener("focus", onFocus);
  window.removeEventListener(MANAGED_INPUT_REFRESH_EVENT, onDecision);
  document.removeEventListener("visibilitychange", onVisible);
  resolvedIds = new Set();
  rows = NONE;
  standing = "unanswered";
}

function subscribe(reader: () => void) {
  readers.add(reader);
  if (readers.size === 1) start();
  return () => {
    readers.delete(reader);
    if (readers.size === 0) stop();
  };
}

export function useManagedInputs(): PendingManagedInput[] {
  return React.useSyncExternalStore(subscribe, () => rows);
}

/** Home's Try again: every mounted reader of the questions reads them again,
 *  as after an answer, with none to drop, so the rail's number, Needs you
 *  and a chat's cards agree with Home (WP-68 round 3). */
function readInputsAgain(): void {
  window.dispatchEvent(new CustomEvent(MANAGED_INPUT_REFRESH_EVENT));
}

/**
 * The pending questions with where their list stands, and a way to read it
 * again, for every reader at once (WP-68). A failed read still keeps the
 * questions already known, as it does for every caller; only the standing
 * says it failed.
 */
export function useManagedInputsStanding(): StandingList<PendingManagedInput> {
  const current = useManagedInputs();
  const where = React.useSyncExternalStore(subscribe, () => standing);
  return React.useMemo(
    () => ({ retry: readInputsAgain, rows: current, standing: where }),
    [current, where],
  );
}
