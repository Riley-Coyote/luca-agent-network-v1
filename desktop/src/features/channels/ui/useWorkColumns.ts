import * as React from "react";

/** The columns every work row in the stack shares, by the part that fills
 *  each (workColumns.css): elapsed time, the tag, the buttons. */
const COLUMNS = [
  ["--work-elapsed", ".luca-activity-item__elapsed"],
  ["--work-tag", ".luca-handoff-item__word"],
  ["--work-actions", ".luca-handoff-item__actions"],
] as const;

const ROWS = ".luca-handoff-item";

/**
 * The stack's work rows as one grid (WP-80): Luca's own task and each
 * hand-off sit in different parts of the panel, so no CSS grid holds them
 * all. Each shared column is as wide as its widest part in any row, read
 * with the columns let go so a narrower set can shrink them again, then
 * written on the stack's body for every row to use. Every tag then starts on
 * one left edge and every row's buttons end on one right edge.
 */
export function useWorkColumns(
  bodyRef: React.RefObject<HTMLElement | null>,
  enabled: boolean,
) {
  React.useLayoutEffect(() => {
    const body = bodyRef.current;
    if (!enabled || !body) return;
    const measure = () => {
      for (const [name] of COLUMNS) body.style.removeProperty(name);
      // Folded, nothing is laid out to read: the columns wait for it.
      if (body.hidden || body.getClientRects().length === 0) return;
      const rows = [...body.querySelectorAll<HTMLElement>(ROWS)];
      const widths = COLUMNS.map(([, part]) =>
        rows.reduce((widest, row) => {
          const each = row.querySelector<HTMLElement>(part);
          return each
            ? Math.max(widest, Math.ceil(each.getBoundingClientRect().width))
            : widest;
        }, 0),
      );
      for (const [index, [name]] of COLUMNS.entries())
        body.style.setProperty(name, `${widths[index]}px`);
    };
    measure();
    const changed = new MutationObserver(measure);
    changed.observe(body, {
      attributeFilter: ["hidden"],
      characterData: true,
      childList: true,
      subtree: true,
    });
    let live = true;
    void document.fonts?.ready.then(() => {
      if (live) measure();
    });
    return () => {
      live = false;
      changed.disconnect();
      for (const [name] of COLUMNS) body.style.removeProperty(name);
    };
  }, [bodyRef, enabled]);
}
