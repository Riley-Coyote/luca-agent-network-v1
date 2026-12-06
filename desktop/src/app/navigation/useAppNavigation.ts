import * as React from "react";

import {
  mindPageWord,
  type MindPage,
} from "@/features/agents/space/mindSection";
import {
  useCanGoBack,
  useLocation,
  useNavigate,
  useRouter,
} from "@tanstack/react-router";

import { cacheSearchHitEvent } from "@/app/navigation/searchHitEventCache";
import { resolveSearchHitDestination } from "@/app/navigation/resolveSearchHitDestination";
import type { SearchHit } from "@/shared/api/types";

import { rememberLastConversation } from "./lastConversation";

type NavigationBehavior = {
  replace?: boolean;
  resetScroll?: boolean;
};

export function useAppNavigation() {
  const router = useRouter();
  const navigate = useNavigate();
  const location = useLocation();
  const canGoBack = useCanGoBack();

  const commitNavigation = React.useCallback(
    async (
      next: {
        to: string;
        params?: Record<string, string>;
        search?: Record<string, string | undefined>;
      },
      behavior: NavigationBehavior = {},
    ) => {
      const nextLocation = router.buildLocation(next as never);

      if (location.href === nextLocation.href) {
        return false;
      }

      let navigationPromise: ReturnType<typeof navigate> | undefined;
      React.startTransition(() => {
        navigationPromise = navigate({
          ...next,
          replace: behavior.replace,
          resetScroll: behavior.resetScroll,
        } as never);
      });
      await navigationPromise;
      return true;
    },
    [location.href, navigate, router],
  );

  const goHome = React.useCallback(
    (behavior?: NavigationBehavior) =>
      commitNavigation(
        {
          to: "/",
        },
        behavior,
      ),
    [commitNavigation],
  );

  /** The cross-harness Home, separate from the last-conversation landing. */
  const goDashboard = React.useCallback(
    (behavior?: NavigationBehavior) =>
      commitNavigation({ to: "/dashboard" }, behavior),
    [commitNavigation],
  );

  const goAgents = React.useCallback(
    (behavior?: NavigationBehavior & { reviewNative?: boolean }) =>
      commitNavigation(
        {
          to: "/agents",
          search: behavior?.reviewNative ? { review: "native" } : undefined,
        },
        behavior,
      ),
    [commitNavigation],
  );

  /** Mnemos, the notebook of a mind, its own place under the shell (WP-45). */
  const goMnemos = React.useCallback(
    (behavior?: NavigationBehavior) =>
      commitNavigation({ to: "/mnemos" }, behavior),
    [commitNavigation],
  );

  /** What minds can read (account-wide Brain sources and read log), under
   *  Settings → Agent system; `view` opens either Sources or Read log. */
  const goBrain = React.useCallback(
    (behavior?: NavigationBehavior & { view?: "connections" | "activity" }) =>
      commitNavigation(
        {
          to: "/settings",
          search: {
            section: "brain",
            ...(behavior?.view ? { view: behavior.view } : {}),
          },
        },
        behavior,
      ),
    [commitNavigation],
  );

  const goArtifacts = React.useCallback(
    (behavior?: NavigationBehavior) =>
      commitNavigation(
        {
          to: "/artifacts",
        },
        behavior,
      ),
    [commitNavigation],
  );

  /** What needs you, in the Chats card (WP-34, Decided 2). */
  const goNeedsYou = React.useCallback(
    (behavior?: NavigationBehavior) =>
      commitNavigation({ to: "/needs-you" }, behavior),
    [commitNavigation],
  );

  /** A connected app's page, in the Chats card (WP-34, Decided 9). */
  const goApp = React.useCallback(
    (family: string, behavior?: NavigationBehavior) =>
      commitNavigation(
        { to: "/apps/$appId", params: { appId: family } },
        behavior,
      ),
    [commitNavigation],
  );

  /** One of a connected app's tasks, as the work (WP-35). */
  const goAppTask = React.useCallback(
    (family: string, taskId: string, behavior?: NavigationBehavior) =>
      commitNavigation(
        {
          to: "/apps/$appId/tasks/$taskId",
          params: { appId: family, taskId },
        },
        behavior,
      ),
    [commitNavigation],
  );

  /** Open the canonical pair as the main conversation. A seed only loads
   * history; an explicit task selects a task reply instead of a new message. */
  const goCorrespondence = React.useCallback(
    (
      correspondenceId: string,
      target: {
        seed?: string;
        task?: string;
        recipient?: string;
        reply?: string;
      },
      behavior?: NavigationBehavior,
    ) =>
      commitNavigation(
        {
          to: "/correspondence/$correspondenceId",
          params: { correspondenceId },
          search: target,
        },
        behavior,
      ),
    [commitNavigation],
  );

  const goInbox = React.useCallback(
    (behavior?: NavigationBehavior) =>
      commitNavigation(
        {
          to: "/inbox",
        },
        behavior,
      ),
    [commitNavigation],
  );

  const goAgent = React.useCallback(
    (
      pubkey: string,
      options?: NavigationBehavior & {
        /** The classic page's section: `place` is the default; `overview`
         *  remains the legacy documents alias. */
        section?: "place" | "documents" | "overview" | "notebook" | "settings";
        /** Under the shell, the page itself (WP-43): their page when it
         *  names none. Takes the place of `section`. */
        page?: MindPage;
      },
    ) =>
      commitNavigation(
        {
          to: "/agents",
          search: {
            profile: pubkey,
            ...(options?.page
              ? { page: mindPageWord(options.page) ?? undefined }
              : options?.section && options.section !== "place"
                ? {
                    section:
                      options.section === "overview"
                        ? "documents"
                        : options.section,
                  }
                : {}),
          },
        },
        options,
      ),
    [commitNavigation],
  );

  const goPulse = React.useCallback(
    (behavior?: NavigationBehavior) =>
      commitNavigation(
        {
          to: "/pulse",
        },
        behavior,
      ),
    [commitNavigation],
  );

  const goProjects = React.useCallback(
    (behavior?: NavigationBehavior) =>
      commitNavigation(
        {
          to: "/projects",
        },
        behavior,
      ),
    [commitNavigation],
  );

  const goProject = React.useCallback(
    (
      projectId: string,
      behavior?: NavigationBehavior & {
        commitHash?: string;
        pullRequestId?: string;
        issueId?: string;
      },
    ) =>
      commitNavigation(
        {
          to: "/projects/$projectId",
          params: {
            projectId,
          },
          search: {
            ...(behavior?.commitHash
              ? { commitHash: behavior.commitHash }
              : {}),
            ...(behavior?.pullRequestId
              ? { pullRequestId: behavior.pullRequestId }
              : {}),
            ...(behavior?.issueId ? { issueId: behavior.issueId } : {}),
          },
        },
        behavior,
      ),
    [commitNavigation],
  );

  const goWorkflows = React.useCallback(
    (behavior?: NavigationBehavior) =>
      commitNavigation(
        {
          to: "/workflows",
        },
        behavior,
      ),
    [commitNavigation],
  );

  const goWorkflow = React.useCallback(
    (workflowId: string, behavior?: NavigationBehavior) =>
      commitNavigation(
        {
          to: "/workflows/$workflowId",
          params: {
            workflowId,
          },
        },
        behavior,
      ),
    [commitNavigation],
  );

  const goChannel = React.useCallback(
    (
      channelId: string,
      options?: {
        /** Open the agent activity pane for this agent pubkey on arrival. */
        agentSession?: string;
        /**
         * When set, the main composer auto-submits the draft with this key
         * once on mount. Clears itself (via `?autoSend` search param) after
         * firing. Used by the Drafts panel "Send message" confirm flow.
         */
        autoSend?: string;
        messageId?: string;
        replace?: boolean;
        threadRootId?: string | null;
      },
    ) => {
      rememberLastConversation(channelId);
      return commitNavigation(
        {
          to: "/channels/$channelId",
          params: {
            channelId,
          },
          search: {
            ...(options?.messageId
              ? {
                  messageId: options.messageId,
                  threadRootId: options.threadRootId ?? undefined,
                }
              : {}),
            ...(options?.agentSession
              ? { agentSession: options.agentSession }
              : {}),
            ...(options?.autoSend ? { autoSend: options.autoSend } : {}),
          },
        },
        {
          replace: options?.replace,
          resetScroll: options?.messageId ? true : undefined,
        },
      );
    },
    [commitNavigation],
  );

  const goNewMessage = React.useCallback(
    (
      behavior?: NavigationBehavior & {
        runtime?: string;
        skillId?: string;
      },
    ) =>
      commitNavigation(
        {
          to: "/messages/new",
          search:
            behavior?.skillId || behavior?.runtime
              ? {
                  runtime: behavior.runtime,
                  skillId: behavior.skillId,
                }
              : undefined,
        },
        behavior,
      ),
    [commitNavigation],
  );

  const goForumPost = React.useCallback(
    (
      channelId: string,
      postId: string,
      options?: {
        replace?: boolean;
        replyId?: string;
      },
    ) =>
      commitNavigation(
        {
          to: "/channels/$channelId/posts/$postId",
          params: {
            channelId,
            postId,
          },
          search: options?.replyId ? { replyId: options.replyId } : {},
        },
        {
          replace: options?.replace,
          resetScroll: false,
        },
      ),
    [commitNavigation],
  );

  const goSettings = React.useCallback(
    (
      section?: string,
      behavior?: NavigationBehavior & {
        settingsAgent?: string;
        settingsAgentTab?: "general" | "runtime" | "capabilities" | "advanced";
      },
    ) =>
      commitNavigation(
        {
          to: "/settings",
          search: {
            ...(section ? { section } : {}),
            ...(behavior?.settingsAgent
              ? { settingsAgent: behavior.settingsAgent }
              : {}),
            ...(behavior?.settingsAgentTab &&
            behavior.settingsAgentTab !== "general"
              ? { settingsAgentTab: behavior.settingsAgentTab }
              : {}),
          },
        },
        behavior,
      ),
    [commitNavigation],
  );

  const closeSettings = React.useCallback(() => {
    if (canGoBack) {
      router.history.back();
      return;
    }

    void goHome({ replace: true });
  }, [canGoBack, goHome, router.history]);

  const closeWorkflowDetail = React.useCallback(() => {
    if (canGoBack) {
      router.history.back();
      return;
    }

    void goWorkflows({ replace: true });
  }, [canGoBack, goWorkflows, router.history]);

  const closeForumPost = React.useCallback(
    (channelId: string) => {
      if (canGoBack) {
        router.history.back();
        return;
      }

      void goChannel(channelId, { replace: true });
    },
    [canGoBack, goChannel, router.history],
  );

  const openSearchHit = React.useCallback(
    async (hit: SearchHit) => {
      cacheSearchHitEvent(hit);

      const destination = await resolveSearchHitDestination(hit);
      if (!destination) {
        return false;
      }

      if (destination.kind === "agent-task") {
        return goCorrespondence(destination.correspondenceId, {
          task: destination.exchangeId,
          recipient: destination.recipientPubkey,
        });
      }

      if (destination.kind === "forum-post") {
        return goForumPost(destination.channelId, destination.postId, {
          replyId: destination.replyId,
        });
      }

      return goChannel(destination.channelId, {
        messageId: destination.messageId,
        threadRootId: destination.threadRootId,
      });
    },
    [goChannel, goCorrespondence, goForumPost],
  );

  return {
    closeForumPost,
    closeSettings,
    closeWorkflowDetail,
    goAgent,
    goAgents,
    goApp,
    goAppTask,
    goArtifacts,
    goBrain,
    goChannel,
    goCorrespondence,
    goForumPost,
    goHome,
    goDashboard,
    goInbox,
    goMnemos,
    goNeedsYou,
    goNewMessage,
    goProject,
    goProjects,
    goPulse,
    goSettings,
    goWorkflow,
    goWorkflows,
    openSearchHit,
  };
}
