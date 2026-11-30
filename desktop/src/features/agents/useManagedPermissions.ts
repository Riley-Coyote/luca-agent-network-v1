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

/** The pending permissions, read and kept current. `settle`, when given, is
 *  told where each latest read left them. */
function usePendingPermissions(settle?: Settle): PendingManagedPermission[] {
  const [pending, setPending] = React.useState<PendingManagedPermission[]>([]);

  React.useEffect(() => {
    let active = true;
    let stop: (() => void) | undefined;
    let listening = true;
    // Mount and pending/resolved events can overlap. An older empty list
    // must not hide a new approval (or resurrect one already answered).
    const snapshot = createManagedPermissionRefresh(
      listPendingManagedPermissions,
      setPending,
      settle,
    );

    const begin = async () => {
      try {
        const unlisten = await listenForManagedPermissionChanges(
          () => void snapshot.refresh(),
        );
        if (!active) {
          unlisten();
          return;
        }
        stop = unlisten;
        await snapshot.refresh();
      } catch {
        listening = false;
        if (active) {
          setPending([]);
          settle?.("failed");
        }
      }
    };
    void begin();
    // Asked to read again: a reader that could not listen begins again.
    const readAgain = () => {
      if (listening) void snapshot.refresh();
      else {
        listening = true;
        void begin();
      }
    };
    window.addEventListener(READ_AGAIN, readAgain);

    return () => {
      active = false;
      snapshot.dispose();
      stop?.();
      window.removeEventListener(READ_AGAIN, readAgain);
    };
  }, [settle]);

  return pending;
}

/** Home's Try again: every mounted reader of the permissions reads them
 *  again, so the rail's number, Needs you and a chat's cards agree with
 *  Home (WP-68 round 3). */
function readPermissionsAgain(): void {
  window.dispatchEvent(new Event(READ_AGAIN));
}

export function useManagedPermissions(): PendingManagedPermission[] {
  return usePendingPermissions();
}

/**
 * The pending permissions with where their list stands, and a way to read it
 * again, for every reader at once (WP-68). A failed read is still an empty
 * list here, as it is for every caller; only the standing says it failed.
 */
export function useManagedPermissionsStanding(): StandingList<PendingManagedPermission> {
  const [standing, setStanding] = React.useState<ListStanding>("unanswered");
  const rows = usePendingPermissions(setStanding);
  return React.useMemo(
    () => ({ retry: readPermissionsAgain, rows, standing }),
    [rows, standing],
  );
}
