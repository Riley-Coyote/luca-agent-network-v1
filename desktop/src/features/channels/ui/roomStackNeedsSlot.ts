import * as React from "react";

/**
 * Where a room's stack holds the followed sessions that need the person:
 * its "Needs you" section, after the room's own asks (WP-80b, Decided 6).
 * The activity strip draws those rows (they share its dismissals and its
 * names) and places them here, so the section holds exactly the set the
 * folded line counts. Null outside a stack: the strip keeps them itself.
 */
export const RoomStackNeedsSlot = React.createContext<HTMLElement | null>(null);

/**
 * True inside a room's stack. Its asks are drawn there, so an own task's
 * work row under them never repeats an ask's mark (WP-80b round 2).
 */
export const InRoomStack = React.createContext(false);
