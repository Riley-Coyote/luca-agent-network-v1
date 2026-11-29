import * as React from "react";

import { needsYouCount } from "@/app/shell/placeRails/needsYou";
import {
  useManagedPermissions,
  useManagedPermissionsStanding,
} from "@/features/agents/useManagedPermissions";
import {
  useAllRuntimeTaskProposals,
  useAllRuntimeTaskProposalsStanding,
} from "@/features/capabilities/useAllRuntimeTasks";
import {
  useManagedInputs,
  useManagedInputsStanding,
} from "@/features/capabilities/useManagedInputs";
import {
  useAllProjectProposals,
  useAllProjectProposalsStanding,
} from "@/features/projects/useProjectProposals";
import {
  type ExchangeEntry,
  useAllExchanges,
} from "@/features/exchange/exchangeStore";
import {
  retryExchangeCatchUp,
  useExchangeCatchUp,
} from "@/features/exchange/useExchangeSync";
import type { PendingManagedInput } from "@/shared/api/managedInputs";
import type { ProjectProposalV1 } from "@/shared/api/tauriProjectProposals";
import type { RuntimeTaskProposal } from "@/shared/api/tauriRuntimeTasks";
import type { PendingManagedPermission } from "@/shared/api/types";
import type { ListStanding } from "@/shared/lib/listStanding";

/**
 * What is waiting on you, from the lists that hold it (WP-14,
 * Decided 3): permission requests and questions, app-wide; every
 * conversation's open runtime-task proposals and project asks (WP-44); every
 * exchange paused for your word. `count` is what the Activity icon and the rail's row say.
 */
export type NeedsYou = {
  permissions: PendingManagedPermission[];
  questions: PendingManagedInput[];
  proposals: RuntimeTaskProposal[];
  projects: ProjectProposalV1[];
  paused: ExchangeEntry[];
  count: number;
};

/** The five lists Needs you gathers. */
export type NeedsYouList =
  | "permissions"
  | "questions"
  | "proposals"
  | "projects"
  | "paused";

/** What is waiting on you, with where each of its five lists stands and a
 *  way to read each again (WP-68): what lets a reader tell "nothing is
 *  waiting" from "could not find out". */
export type NeedsYouStanding = NeedsYou & {
  standing: Readonly<Record<NeedsYouList, ListStanding>>;
  retry: Readonly<Record<NeedsYouList, () => void>>;
};

/** The five lists, gathered into one. */
function useGathered(
  permissions: PendingManagedPermission[],
  questions: PendingManagedInput[],
  proposals: RuntimeTaskProposal[],
  projects: ProjectProposalV1[],
  exchanges: readonly ExchangeEntry[],
): NeedsYou {
  const paused = React.useMemo(
    () => exchanges.filter((entry) => entry.phase === "paused"),
    [exchanges],
  );
  return React.useMemo(
    () => ({
      count: needsYouCount({
        pausedExchanges: paused.length,
        permissions: permissions.length,
        projects: projects.length,
        proposals: proposals.length,
        questions: questions.length,
      }),
      paused,
      permissions,
      projects,
      proposals,
      questions,
    }),
    [paused, permissions, projects, proposals, questions],
  );
}

export function useNeedsYou(): NeedsYou {
  return useGathered(
    useManagedPermissions(),
    useManagedInputs(),
    useAllRuntimeTaskProposals(),
    useAllProjectProposals(),
    useAllExchanges(),
  );
}

/** `useNeedsYou`, with where each list stands (WP-68). Home reads it; every
 *  other reader keeps `useNeedsYou`. */
export function useNeedsYouStanding(): NeedsYouStanding {
  const permissions = useManagedPermissionsStanding();
  const questions = useManagedInputsStanding();
  const proposals = useAllRuntimeTaskProposalsStanding();
  const projects = useAllProjectProposalsStanding();
  const needs = useGathered(
    permissions.rows,
    questions.rows,
    proposals.rows,
    projects.rows,
    useAllExchanges(),
  );
  // Paused exchanges come from the relay catch-up, which can say it failed
  // or that it has caught up, and nothing more.
  const catchUp = useExchangeCatchUp();
  const paused: ListStanding = catchUp.errored
    ? "failed"
    : catchUp.caughtUp
      ? "answered"
      : "unanswered";
  return React.useMemo(
    () => ({
      ...needs,
      retry: {
        paused: retryExchangeCatchUp,
        permissions: permissions.retry,
        projects: projects.retry,
        proposals: proposals.retry,
        questions: questions.retry,
      },
      standing: {
        paused,
        permissions: permissions.standing,
        projects: projects.standing,
        proposals: proposals.standing,
        questions: questions.standing,
      },
    }),
    [
      needs,
      paused,
      permissions.retry,
      permissions.standing,
      projects.retry,
      projects.standing,
      proposals.retry,
      proposals.standing,
      questions.retry,
      questions.standing,
    ],
  );
}
