import * as React from "react";
import {
  listPendingManagedInputs,
  listenForManagedInputChanges,
  type PendingManagedInput,
  MANAGED_INPUT_REFRESH_EVENT,
} from "@/shared/api/managedInputs";
import type { ListStanding, StandingList } from "@/shared/lib/listStanding";

/** Told where the latest read left the list (WP-68). */
type Settle = (standing: Exclude<ListStanding, "unanswered">) => void;

/** The pending questions, read and kept current. `settle`, when given, is
 *  told where each latest read left them. */
function usePendingInputs(settle?: Settle): PendingManagedInput[] {
  const [pending, setPending] = React.useState<PendingManagedInput[]>([]);
  React.useEffect(() => {
    let active = true;
    let generation = 0;
    let stop: (() => void) | undefined;
    const resolvedIds = new Set<string>();
    const refresh = async () => {
      const own = ++generation;
      try {
        const next = await listPendingManagedInputs();
        if (active && own === generation) {
          setPending(next.filter((item) => !resolvedIds.has(item.pendingId)));
          settle?.("answered");
        }
      } catch {
        // A temporary IPC failure is not proof that a question was resolved.
        if (active && own === generation) settle?.("failed");
      }
    };
    const reconcile = (resolvedId?: string) => {
      if (!active) return;
      if (resolvedId) {
        resolvedIds.add(resolvedId);
        setPending((current) =>
          current.filter((item) => item.pendingId !== resolvedId),
        );
      }
      void refresh();
    };
    const onFocus = () => reconcile();
    const onDecision = (event: Event) => {
      const id = (event as CustomEvent<{ pendingId?: unknown }>).detail
        ?.pendingId;
      reconcile(typeof id === "string" ? id : undefined);
    };
    const onVisible = () => {
      if (document.visibilityState === "visible") reconcile();
    };
    window.addEventListener("focus", onFocus);
    window.addEventListener(MANAGED_INPUT_REFRESH_EVENT, onDecision);
    document.addEventListener("visibilitychange", onVisible);
    // Listing must not depend on event registration succeeding. Reconcile
    // again after registration to close the subscribe/snapshot race.
    void refresh();
    void listenForManagedInputChanges(reconcile)
      .then((dispose) => {
        if (!active) {
          dispose();
          return;
        }
        stop = dispose;
        void refresh();
      })
      .catch(() => {
        if (active) void refresh();
      });
    return () => {
      active = false;
      generation += 1;
      stop?.();
      window.removeEventListener("focus", onFocus);
      window.removeEventListener(MANAGED_INPUT_REFRESH_EVENT, onDecision);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [settle]);
  return pending;
}

export function useManagedInputs(): PendingManagedInput[] {
  return usePendingInputs();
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
  const [standing, setStanding] = React.useState<ListStanding>("unanswered");
  const rows = usePendingInputs(setStanding);
  return React.useMemo(
    () => ({ retry: readInputsAgain, rows, standing }),
    [rows, standing],
  );
}
