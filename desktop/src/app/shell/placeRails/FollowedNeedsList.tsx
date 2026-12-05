import { useNavigate } from "@tanstack/react-router";
import * as React from "react";

import { PlaceAskRow } from "@/app/shell/placeRails/PlaceAskRow";
import {
  followedMessageWords,
  type FollowedWords,
} from "@/features/capabilities/lib/followedWords";
import { handoffShownName } from "@/features/capabilities/lib/runtimeTaskHandoff";
import { FollowedTag } from "@/features/capabilities/ui/FollowedTag";
import { WaitingNote } from "@/features/capabilities/ui/WaitingWords";
import { useAllRuntimeTasks } from "@/features/capabilities/useAllRuntimeTasks";
import type { FollowedNeed } from "@/features/notifications/lib/followedNotifications";
import type { RuntimeTaskProjection } from "@/shared/api/tauriRuntimeTasks";
import { normalizePubkey } from "@/shared/lib/pubkey";
import { HarnessLogo } from "@/shared/ui/HarnessLogo";

/** A followed session that waits on you, with its words from the mapping. */
export type FollowedNeedItem = {
  task: RuntimeTaskProjection;
  words: FollowedWords;
};

/** The followed sessions that wait on you, in the set's order. */
export function useFollowedNeedItems(
  needs: readonly FollowedNeed[],
): FollowedNeedItem[] {
  const tasks = useAllRuntimeTasks();
  return React.useMemo(
    () =>
      needs.flatMap((need): FollowedNeedItem[] => {
        const task = tasks.find((each) => each.taskId === need.taskId);
        const words = task ? followedMessageWords(task) : null;
        return task && words ? [{ task, words }] : [];
      }),
    [needs, tasks],
  );
}

/** The last part of a folder's path: the project it is. */
function folderName(path: string | null | undefined): string | null {
  const parts = (path ?? "").split(/[\\/]/).filter(Boolean);
  return parts.at(-1) ?? null;
}

/**
 * A followed session that waits on you, drawn as one of Needs you's own
 * items (WP-80): the app's mark, the session's name and how long it has
 * waited; under it the project and who follows it; then the ask itself, in
 * the mapping's words, where an own ask has its answers. It has none: the
 * session is answered in its own app. Its name opens the session's page.
 */
export function FollowedNeedRow({
  item,
  nameOf,
}: {
  item: FollowedNeedItem;
  nameOf: (pubkey: string) => string;
}) {
  const navigate = useNavigate();
  const { task, words } = item;
  const app = task.runtimeFamily === "codex" ? "codex" : "claude";
  const name = handoffShownName(task);
  const folder = folderName(task.workingFolder);
  const follower = nameOf(normalizePubkey(task.residentPubkey));
  const following = `${follower} is following it`;
  const ask = words.where ? words.tag.slice(0, -words.where.length) : words.tag;
  return (
    <PlaceAskRow
      // Said already by the name's label: shown, not read twice.
      answers={
        <span aria-hidden>
          <FollowedTag form="tag" words={words} />
        </span>
      }
      data-needs-key={`followed:${task.taskId}`}
      data-needs-kind="followed"
      data-testid={`needs-you-followed-${task.taskId}`}
      face={<HarnessLogo appearance="brand" decorative harness={app} />}
      note={<WaitingNote askedAtMs={task.nativeProgress?.at} />}
      onOpen={() =>
        void navigate({
          to: "/apps/$appId",
          params: { appId: app },
          search: { task: task.taskId },
        })
      }
      // Name, then what it needs, then where.
      openLabel={`${name}, ${ask}${words.where}. Open its page`}
      openTestId={`needs-you-followed-open-${task.taskId}`}
      summary={folder ? `${folder} · ${following}` : following}
      title={name}
    />
  );
}
