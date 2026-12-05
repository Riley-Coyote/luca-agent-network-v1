import * as React from "react";

import { useManagedPermissionsStanding } from "@/features/agents/useManagedPermissions";
import { useManagedInputsStanding } from "@/features/capabilities/useManagedInputs";
import {
  notificationIdFor,
  openCardsOf,
  publishOpenCards,
  takeNewCards,
} from "@/features/capabilities/waitingOnYouStore";
import { useSideConversations } from "@/features/exchange/useSideConversations";
import type { NotificationSettings } from "@/features/notifications/hooks";
import { useFollowedNeedsYouNotifications } from "@/features/notifications/useFollowedNeedsYouNotifications";
import { sendDesktopNotification } from "@/features/notifications/lib/desktop";
import {
  playNotificationSound,
  resolveSlotSound,
} from "@/features/notifications/lib/sound";
import {
  type OpenCard,
  shouldNotifyWaitingCard,
  waitingNotification,
} from "@/shared/lib/waitingOnYou";

/**
 * A question or approval waits for you, and tells you (WP-82): one desktop
 * notification when its card appears and you are not looking, by the same
 * path, permission and switches a direct message uses. Never the question's
 * words, the tool or the command. Clicking it brings the app forward on that
 * conversation with the card in view and focused (`focusWaitingCard`).
 * The notification carries a random click id, never the card's own id.
 * Whether the card is still open is asked again just before it shows.
 *
 * Every card is considered once, shown or not, and never again
 * (`takeNewCards`). Also publishes the open cards for every working line.
 * Both live in `waitingOnYouStore`, reset on a community switch.
 */

export function useWaitingCardNotifications({
  activeChannelId,
  mutedChannelIds,
  settings,
}: {
  activeChannelId: string | null;
  mutedChannelIds?: ReadonlySet<string>;
  settings: NotificationSettings;
}) {
  // A followed message's session needing you tells you the same way (WP-80).
  useFollowedNeedsYouNotifications({
    activeChannelId,
    mutedChannelIds,
    settings,
  });
  const permissions = useManagedPermissionsStanding();
  const questions = useManagedInputsStanding();
  const side = useSideConversations();
  const cards = React.useMemo(
    () => openCardsOf(permissions.rows, questions.rows),
    [permissions.rows, questions.rows],
  );
  const openIds = React.useRef<ReadonlySet<string>>(new Set());
  openIds.current = new Set(cards.map((card) => card.pendingId));

  React.useEffect(() => {
    publishOpenCards(cards);
  }, [cards]);

  const deliver = React.useEffectEvent((card: OpenCard) => {
    const notify = shouldNotifyWaitingCard({
      alreadyConsidered: false,
      appInFront: typeof document !== "undefined" && document.hasFocus(),
      conversationId: card.conversationId,
      conversationMuted: mutedChannelIds?.has(card.conversationId) ?? false,
      desktopEnabled: settings.desktopEnabled,
      directMessageAlertsEnabled: settings.slotAlertsEnabled.dm,
      stillOpen: openIds.current.has(card.pendingId),
      viewingConversationId: activeChannelId,
    });
    if (!notify) return;
    const conversation = side.roomOf(card.conversationId) || "a conversation";
    const { body, title } = waitingNotification(
      card.kind,
      side.nameOf(card.residentPubkey),
      conversation,
    );
    void sendDesktopNotification({
      body,
      stillWanted: () => openIds.current.has(card.pendingId),
      target: {
        channelId: card.conversationId,
        eventId: null,
        kind: null,
        waitingCardClickId: notificationIdFor(card.pendingId),
      },
      title,
    }).then((didSend) => {
      if (didSend) playNotificationSound(resolveSlotSound(settings, "dm"));
    });
  });

  const ready =
    permissions.standing !== "unanswered" &&
    questions.standing !== "unanswered";
  React.useEffect(() => {
    if (!ready) return;
    for (const card of takeNewCards(cards)) deliver(card);
  }, [cards, ready]);
}
