import * as React from "react";

import { useCommunities } from "@/features/communities/useCommunities";
import { homeAwayStory, startHomeAway, subscribeHomeAway } from "./homeAway";

/**
 * Hears whether he is here, for Home's "While you were away" (WP-69), in
 * one window, for the community open in it. Mounted only while Home's
 * switch is on, so with it off nothing of this runs: no listener, nothing
 * written. It draws nothing and holds no state, so his input never renders
 * anything. `main`: the window that keeps the story (the app's own); a
 * pop-out only says he is here.
 */
export const HomeAwayWatch = React.memo(function HomeAwayWatch({
  main,
}: {
  main: boolean;
}) {
  const community = useCommunities().activeCommunity?.id;
  React.useEffect(() => {
    if (!community) return;
    return startHomeAway(community, { main });
  }, [community, main]);
  return null;
});

/** The story Home tells, as it changes: null while none is kept. */
export function useHomeAwayStory() {
  return React.useSyncExternalStore(
    subscribeHomeAway,
    homeAwayStory,
    () => null,
  );
}
