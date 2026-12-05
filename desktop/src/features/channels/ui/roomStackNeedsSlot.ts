import * as React from "react";

/**
 * Where a room's stack holds the followed sessions that need the person:
 * its "Needs you" section, after the room's own asks (WP-80b, Decided 6).
 * The activity strip draws those rows (they share its dismissals and its
 * names) and places them here, so the section holds exactly the set the
 * folded line counts. Null outside a stack: the strip keeps them itself.
 */
export const RoomStackNeedsSlot = React.createContext<HTMLElement | null>(null);
