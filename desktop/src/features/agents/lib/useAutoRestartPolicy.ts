import * as React from "react";
import { useQueryClient } from "@tanstack/react-query";

import {
  managedAgentsQueryKey,
  useManagedAgentsQuery,
} from "@/features/agents/hooks";
import {
  startManagedAgent,
  tryStopManagedAgentForAutoRestart,
} from "@/shared/api/tauriManagedAgents";
import { listManagedAgents } from "@/shared/api/tauri";
import type { ManagedAgent } from "@/shared/api/types";
import { hasLiveManagedPresentationForResident } from "@/features/messages/managedPresentationStore";
import {
  getAgentObserverSnapshot,
  subscribeAgentObserverStore,
} from "../observerRelayStore";
import {
  getAgentWorkingState,
  subscribeAgentWorkingSignal,
} from "../agentWorkingSignal";
import {
  decideAutoRestart,
  nextEdgeState,
  type AutoRestartEdgeState,
} from "./autoRestartPolicy";

/** How often the policy re-evaluates between summary refetches and store
 * changes. Keeps the continuity clock honest without waiting for the next 5s
 * poll. */
const POLICY_TICK_MS = 15_000;

/**
 * Chunk F policy loop: watches managed-agent summaries and auto-restarts
 * drifted, idle, connected, local agents (per-agent opt-out, default ON).
 *
 * All decision logic lives in `decideAutoRestart` (pure, exhaustively
 * tested). This hook only wires inputs, owns per-pubkey edge state, and
 * calls the existing stop/start commands — both idempotent and serialized
 * on the backend store lock, so a cross-window double-fire is benign (and
 * further shrunk by the pre-fire summary re-fetch).
 *
 * It renders nothing of its own and holds no state, so evaluating never
 * redraws anything (WP-88): it evaluates on an interval, whenever the
 * summaries change, and whenever the working signal or the observer store
 * changes, so a burst of work between ticks still resets the quiet clock.
 */
export function useAutoRestartPolicy() {
  const queryClient = useQueryClient();
  const agents: ManagedAgent[] | undefined = useManagedAgentsQuery().data;
  const edgesRef = React.useRef(new Map<string, AutoRestartEdgeState>());
  const inFlightRef = React.useRef(new Set<string>());

  const evaluate = React.useEffectEvent(() => {
    if (!agents) return;
    const now = Date.now();
    const edges = edgesRef.current;
    for (const agent of agents) {
      const isRunning = agent.status === "running";
      const edge = nextEdgeState(edges.get(agent.pubkey), {
        needsRestart: agent.needsRestart,
        isRunning,
      });

      const working = getAgentWorkingState(agent.pubkey);
      const observer = getAgentObserverSnapshot(agent.pubkey, true);

      const decision = decideAutoRestart({
        autoRestartEnabled: agent.autoRestartOnConfigChange,
        needsRestart: agent.needsRestart,
        working: working.working,
        workingSource: working.source,
        managedPresentationWorking: hasLiveManagedPresentationForResident(
          agent.pubkey,
        ),
        connected: observer.connectionState === "open",
        isLocalBackend: agent.backend.type === "local",
        isRunning,
        edgeConsumed: edge.consumed,
        quiescentForMs: edge.armedAt === null ? 0 : now - edge.armedAt,
      });

      if (decision === "hold") {
        edges.set(agent.pubkey, { ...edge, armedAt: null });
        continue;
      }
      if (decision === "arm") {
        edges.set(agent.pubkey, {
          ...edge,
          armedAt: edge.armedAt ?? now,
        });
        continue;
      }

      // decision === "fire"
      if (inFlightRef.current.has(agent.pubkey)) continue;
      inFlightRef.current.add(agent.pubkey);
      // Consume the edge BEFORE the attempt: a failed restart badges only
      // until needsRestart cycles (edge-triggered debounce, no retry loops).
      edges.set(agent.pubkey, { consumed: true, armedAt: null });

      void (async () => {
        try {
          // Pre-fire re-fetch: shrink the stale-decision window to ~0.
          const fresh = await listManagedAgents();
          const current = fresh.find((a) => a.pubkey === agent.pubkey);
          if (
            !current?.needsRestart ||
            !current.autoRestartOnConfigChange ||
            current.status !== "running" ||
            getAgentWorkingState(agent.pubkey).source !== "none" ||
            hasLiveManagedPresentationForResident(agent.pubkey)
          ) {
            return;
          }
          const stopped = await tryStopManagedAgentForAutoRestart(agent.pubkey);
          if (!stopped) {
            // Native dispatch authority still has pending/active work. Re-arm
            // from a fresh quiet window after that work reaches a terminal
            // state; never consume the config-drift edge for a safe deferral.
            edges.set(agent.pubkey, { consumed: false, armedAt: null });
            return;
          }
          await startManagedAgent(agent.pubkey);
        } catch {
          // Failed attempt: edge stays consumed — badge-only until the
          // needsRestart edge cycles. No retry loops by design.
        } finally {
          inFlightRef.current.delete(agent.pubkey);
          void queryClient.invalidateQueries({
            queryKey: managedAgentsQueryKey,
          });
        }
      })();
    }

    // Drop edge state for agents that no longer exist.
    const known = new Set(agents.map((a) => a.pubkey));
    for (const pubkey of edges.keys()) {
      if (!known.has(pubkey)) edges.delete(pubkey);
    }
  });

  // When the summaries change.
  React.useEffect(() => {
    if (agents) evaluate();
  }, [agents]);

  // On the interval, and when work or an observer connection moves.
  React.useEffect(() => {
    const timer = setInterval(() => evaluate(), POLICY_TICK_MS);
    const stopWorking = subscribeAgentWorkingSignal(() => evaluate());
    const stopObserver = subscribeAgentObserverStore(() => evaluate());
    return () => {
      clearInterval(timer);
      stopWorking();
      stopObserver();
    };
  }, []);
}

/** The policy loop, mounted where the shell wants it: renders nothing. */
export function AutoRestartPolicy(): null {
  useAutoRestartPolicy();
  return null;
}
