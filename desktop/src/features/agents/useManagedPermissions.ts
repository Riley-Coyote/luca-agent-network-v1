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

/** The pending permissions, read and kept current. `settle`, when given, is
 *  told where each latest read left them; a new `attempt` reads them again
 *  from the start. */
function usePendingPermissions(
  settle?: Settle,
  attempt = 0,
): PendingManagedPermission[] {
  const [pending, setPending] = React.useState<PendingManagedPermission[]>([]);

  // biome-ignore lint/correctness/useExhaustiveDependencies: a new attempt is what reads the list again.
  React.useEffect(() => {
    let active = true;
    let stop: (() => void) | undefined;
    // Mount and pending/resolved events can overlap. An older empty list
    // must not hide a new approval (or resurrect one already answered).
    const snapshot = createManagedPermissionRefresh(
      listPendingManagedPermissions,
      setPending,
      settle,
    );

    void (async () => {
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
        if (active) {
          setPending([]);
          settle?.("failed");
        }
      }
    })();

    return () => {
      active = false;
      snapshot.dispose();
      stop?.();
    };
  }, [attempt, settle]);

  return pending;
}

export function useManagedPermissions(): PendingManagedPermission[] {
  return usePendingPermissions();
}

/**
 * The pending permissions with where their list stands, and a way to read it
 * again (WP-68). A failed read is still an empty list here, as it is for every
 * caller; only the standing says it failed.
 */
export function useManagedPermissionsStanding(): StandingList<PendingManagedPermission> {
  const [standing, setStanding] = React.useState<ListStanding>("unanswered");
  const [attempt, setAttempt] = React.useState(0);
  const rows = usePendingPermissions(setStanding, attempt);
  const retry = React.useCallback(() => setAttempt((count) => count + 1), []);
  return React.useMemo(
    () => ({ retry, rows, standing }),
    [retry, rows, standing],
  );
}
