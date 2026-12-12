import * as React from "react";

import { useLiveHomeFeedActions } from "@/app/useLiveHomeFeedActions";
import {
  useHomeFeedNotifications,
  useHomeFeedNotificationState,
} from "@/features/notifications/hooks";

type FeedStateArgs = Parameters<typeof useHomeFeedNotificationState>;

/** The home feed's two badge counts, as the shell shows them. */
export type HomeFeedCounts = {
  homeBadgeCount: number;
  homeBadgeCountExcludingHighPriority: number;
};

/** What the shell already knows that the feed's counts depend on. */
export type HomeFeedWatchProps = {
  pubkey: string | undefined;
  settings: FeedStateArgs[2];
  setDesktopEnabled: FeedStateArgs[3];
  isHomeActive: boolean;
  getChannelReadAt: FeedStateArgs[5];
  readStateVersion: number;
  highPriorityChannelIds: FeedStateArgs[7];
  mutedChannelIds: FeedStateArgs[9];
  localUnreadFeedIds: FeedStateArgs[10];
  extraInboxItems: FeedStateArgs[11];
  getThreadReadAt: FeedStateArgs[12];
  getMessageReadAt: FeedStateArgs[13];
  channels: FeedStateArgs[14];
  onCounts: (counts: HomeFeedCounts) => void;
};

/**
 * Reads the home feed, keeps it fresh from the relay's live signal, raises
 * its desktop notices and works out its badge counts, and renders nothing.
 * The shell learns the counts only when they change, so a feed read that
 * changes no count redraws nothing (WP-88).
 */
export function HomeFeedWatch({
  pubkey,
  settings,
  setDesktopEnabled,
  isHomeActive,
  getChannelReadAt,
  readStateVersion,
  highPriorityChannelIds,
  mutedChannelIds,
  localUnreadFeedIds,
  extraInboxItems,
  getThreadReadAt,
  getMessageReadAt,
  channels,
  onCounts,
}: HomeFeedWatchProps): null {
  const { feedProfilesQuery, homeFeedQuery } = useHomeFeedNotifications();
  const refetchFromLiveSignal = React.useEffectEvent(() => {
    void homeFeedQuery.refetch();
  });
  useLiveHomeFeedActions(pubkey, refetchFromLiveSignal);

  const { homeBadgeCount, homeBadgeCountExcludingHighPriority } =
    useHomeFeedNotificationState(
      homeFeedQuery.data,
      pubkey,
      settings,
      setDesktopEnabled,
      isHomeActive,
      getChannelReadAt,
      readStateVersion,
      highPriorityChannelIds,
      feedProfilesQuery.data?.profiles,
      mutedChannelIds,
      localUnreadFeedIds,
      extraInboxItems,
      getThreadReadAt,
      getMessageReadAt,
      channels,
    );

  React.useEffect(() => {
    onCounts({ homeBadgeCount, homeBadgeCountExcludingHighPriority });
  }, [homeBadgeCount, homeBadgeCountExcludingHighPriority, onCounts]);

  return null;
}
