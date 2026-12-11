import * as React from "react";

import {
  listPendingManagedPermissions,
  listenForManagedPermissionChanges,
} from "@/shared/api/managedPermissions";
import type { PendingManagedPermission } from "@/shared/api/types";
import type { ListStanding, StandingList } from "@/shared/lib/listStanding";

/** Told where the latest read left the list (WP-68). */
type Settle = (standing: Exclude<ListStanding, "unanswered">) => void;

export function createManagedPermissionRefresh(
  load: () => Promise<PendingManagedPermission[]>,
  commit: (pending: PendingManagedPermission[]) => void,
  settle?: Settle,
) {
  let active = true;
  let revision = 0;
  return {
    async refresh() {
      const requested = ++revision;
      try {
        const next = await load();
        if (active && requested === revision) {
          commit(next);
          settle?.("answered");
        }
      } catch {
        if (active && requested === revision) {
          commit([]);
          settle?.("failed");
        }
      }
    },
    dispose() {
      active = false;
      revision += 1;
    },
  };
}

/** Sent when every mounted reader of the permissions is to read them again:
 *  Home's Try again, and nothing else (WP-68 round 3). */
const READ_AGAIN = "luca:managed-permissions-read-again";

/**
 * The pending permissions, read and kept current once for the whole app
 * (WP-88): every reader shares one list, one pair of listeners and one read
 * per change. A read that finds the same permissions keeps the same list, so
 * nothing redraws for it. It starts with its first subscriber and stops,
 * forgetting everything, with its last, so a community switch (which
 * unmounts every reader) starts it afresh.
 */
const NONE: PendingManagedPermission[] = [];
let rows: PendingManagedPermission[] = NONE;
let standing: ListStanding = "unanswered";
const readers = new Set<() => void>();
let session = 0;
let listening = true;
let snapshot: ReturnType<typeof createManagedPermissionRefresh> | undefined;
let stopListening: (() => void) | undefined;

function tell() {
  for (const reader of readers) reader();
}

function settleRows(next: PendingManagedPermission[]) {
  const same =
    next.length === rows.length &&
    (next.length === 0 || JSON.stringify(next) === JSON.stringify(rows));
  if (same) return;
  rows = next;
  tell();
}

function settleStanding(next: Exclude<ListStanding, "unanswered">) {
  if (next === standing) return;
  standing = next;
  tell();
}

async function begin(mine: number) {
  try {
    const unlisten = await listenForManagedPermissionChanges(
      () => void snapshot?.refresh(),
    );
    if (mine !== session) {
      unlisten();
      return;
    }
    stopListening = unlisten;
    await snapshot?.refresh();
  } catch {
    if (mine !== session) return;
    listening = false;
    settleRows(NONE);
    settleStanding("failed");
  }
}

// Asked to read again: a reader that could not listen begins again.
function readAgain() {
  if (listening) void snapshot?.refresh();
  else {
    listening = true;
    void begin(session);
  }
}

function start() {
  const mine = ++session;
  listening = true;
  // Mount and pending/resolved events can overlap. An older empty list
  // must not hide a new approval (or resurrect one already answered).
  snapshot = createManagedPermissionRefresh(
    listPendingManagedPermissions,
    settleRows,
    settleStanding,
  );
  void begin(mine);
  window.addEventListener(READ_AGAIN, readAgain);
}

function stop() {
  session += 1;
  snapshot?.dispose();
  snapshot = undefined;
  stopListening?.();
  stopListening = undefined;
  window.removeEventListener(READ_AGAIN, readAgain);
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

/** Home's Try again: every mounted reader of the permissions reads them
 *  again, so the rail's number, Needs you and a chat's cards agree with
 *  Home (WP-68 round 3). */
function readPermissionsAgain(): void {
  window.dispatchEvent(new Event(READ_AGAIN));
}

export function useManagedPermissions(): PendingManagedPermission[] {
  return React.useSyncExternalStore(subscribe, () => rows);
}

/**
 * The pending permissions with where their list stands, and a way to read it
 * again, for every reader at once (WP-68). A failed read is still an empty
 * list here, as it is for every caller; only the standing says it failed.
 */
export function useManagedPermissionsStanding(): StandingList<PendingManagedPermission> {
  const current = useManagedPermissions();
  const where = React.useSyncExternalStore(subscribe, () => standing);
  return React.useMemo(
    () => ({ retry: readPermissionsAgain, rows: current, standing: where }),
    [current, where],
  );
}
