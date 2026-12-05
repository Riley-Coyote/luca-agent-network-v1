import {
  followedAppName,
  followedMessageWords,
  type NeedsYouKind,
} from "@/features/capabilities/lib/followedWords";
import { sessionShownName } from "@/features/capabilities/lib/runtimeTaskHandoff";
import { runtimeTaskNativeHandoff } from "@/features/capabilities/lib/runtimeTaskPresentation";
import type { RuntimeTaskProjection } from "@/shared/api/tauriRuntimeTasks";

/**
 * One desktop notification when a followed message's session starts needing
 * the person (WP-80, Decided 3): once per occurrence, with the waiting
 * cards' discipline. Pure, so it is unit-tested under node; the hook in
 * `useFollowedNeedsYouNotifications` feeds it the live tasks.
 */

/** One time a session started needing the person. */
export type FollowedNeed = {
  /** The task and when the need was proven: a new need is a new key. */
  key: string;
  taskId: string;
  conversationId: string;
  kind: NeedsYouKind;
  /** The session's name, else the app's. */
  name: string;
  app: string;
};

/** Every followed message whose session needs the person right now. */
export function followedNeeds(
  tasks: readonly RuntimeTaskProjection[],
): FollowedNeed[] {
  return tasks.flatMap((task) => {
    if (!runtimeTaskNativeHandoff(task)) return [];
    const words = followedMessageWords(task);
    if (words?.tone !== "asks" || !words.needsYouKind) return [];
    const app = followedAppName(task.runtimeFamily);
    return [
      {
        key: JSON.stringify([task.taskId, task.nativeProgress?.at ?? 0]),
        taskId: task.taskId,
        conversationId: task.conversationId,
        kind: words.needsYouKind,
        name: sessionShownName(task.targetLabel, task.workingFolder) ?? app,
        app,
      },
    ];
  });
}

/**
 * The words: the session's name and what it waits on; where it is, and that
 * Luca follows it. Nothing from the session's content, ever.
 */
export function followedNotification(need: FollowedNeed): {
  title: string;
  body: string;
} {
  const ask =
    need.kind === "permission"
      ? "needs your OK"
      : need.kind === "question"
        ? "has a question"
        : "needs you";
  return {
    title: `${need.name} ${ask}`,
    body: `In ${need.app}. Luca is following it.`,
  };
}

/**
 * The needs that are new since last asked, each marked considered so it is
 * never handed out twice. The first call only marks what already needs the
 * person: those were there before this window looked.
 */
export function takeNewNeeds(
  memory: { considered: Set<string>; seeded: boolean },
  needs: readonly FollowedNeed[],
): FollowedNeed[] {
  if (!memory.seeded) {
    memory.seeded = true;
    for (const need of needs) memory.considered.add(need.key);
    return [];
  }
  const fresh = needs.filter((need) => !memory.considered.has(need.key));
  for (const need of fresh) memory.considered.add(need.key);
  return fresh;
}
