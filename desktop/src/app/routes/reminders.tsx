import { createFileRoute } from "@tanstack/react-router";
import { Clock } from "lucide-react";

import { PlacePage } from "@/app/shell/placeRails/PlacePage";
import { PlacePageHead } from "@/app/shell/placeRails/PlacePageHead";
import { RemindersPanel } from "@/features/reminders/ui/RemindersPanel";
import { useIdentityQuery } from "@/shared/api/hooks";

/**
 * Standalone Reminders view so reminders created from messages are always
 * reachable even when the legacy Inbox surface is disabled.
 */
export const Route = createFileRoute("/reminders")({
  component: RemindersRouteComponent,
});

function RemindersRouteComponent() {
  const pubkey = useIdentityQuery().data?.pubkey ?? "";
  return (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
      <PlacePage testId="reminders-page">
        <PlacePageHead eyebrow="Chats" face={<Clock />} title="Reminders" />
        <div className="min-h-0 flex-1 overflow-y-auto">
          <RemindersPanel includeDone pubkey={pubkey} />
        </div>
      </PlacePage>
    </div>
  );
}
