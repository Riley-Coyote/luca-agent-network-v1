import * as React from "react";
import { toast } from "sonner";

import {
  PlaceAskLink,
  PlaceAskRow,
  PlaceQuietButton,
} from "@/app/shell/placeRails/PlaceAskRow";
import {
  canRememberCapabilityPermission,
  PERMISSION_TENSE_WIRE_VALUE,
  runtimePermissionOffer,
  visiblePermissionTenses,
  type VisiblePermissionTense,
} from "@/features/agents/managedPermissionPolicy";
import { AskedAtNote } from "@/features/capabilities/ui/WaitingWords";
import { resolveManagedPermission } from "@/shared/api/managedPermissions";
import type {
  ManagedPermissionTense,
  PendingManagedPermission,
} from "@/shared/api/types";

/**
 * The asks a mind puts to you, as one flat row each (PlaceAskRow): a
 * permission request here; a question (`QuestionAsk`, ManagedInputCard.tsx)
 * and a proposal (`ProposalAsk`, RuntimeTaskProposalConfirmation.tsx) beside
 * their long forms. One row everywhere an ask is put (SHELL_BUILD.md WP-09b,
 * Decided 1; WP-16, Decided 2): Activity's Needs you, a mind's Notebook and
 * the conversation's own pending stack, so an ask looks, reads and answers the
 * same in each. Needs you's paused exchanges stay in NeedsYouCard.
 */

export { QuestionAsk } from "@/features/capabilities/ui/ManagedInputCard";

/** What every ask row carries besides its ask: the attributes its list finds
 *  it by, and in a list its time and its open (none in the conversation the
 *  ask is in). */
export type AskCommon = {
  "data-testid": string;
  /** Who asks, on a page's plate (WP-33, Decided 6). */
  face?: React.ReactNode;
  note?: React.ReactNode;
  onOpen?: () => void;
  openTestId?: string;
} & { [attribute: `data-${string}`]: string };

/**
 * The words a permission ask says, on every framed page that draws one (a
 * room, Needs you, a Notebook, Home, the app page): one table (WP-82c, after
 * WP-16's rule that the same ask reads the same wherever it is drawn). The
 * companion-setup review keeps its own words.
 */
export const PERMISSION_ANSWER_WORDS: Record<VisiblePermissionTense, string> = {
  always: "Always here",
  deny: "Deny",
  once: "Allow once",
};

/** The one order those answers sit in: the one-time answer last, never a
 *  remembered grant as the closing choice. Keyboard order follows it. */
export const PERMISSION_ANSWER_ORDER: readonly VisiblePermissionTense[] = [
  "deny",
  "always",
  "once",
];

/** Sort a permission ask's answers into the one order. */
function inAnswerOrder<T extends { key: string }>(answers: T[]): T[] {
  const rank = (key: string) =>
    PERMISSION_ANSWER_ORDER.indexOf(key as VisiblePermissionTense);
  return [...answers].sort((a, b) => rank(a.key) - rank(b.key));
}

/** "Saving…" only where the answer is written down; everything else is sent. */
function busyLabel(key: string): string {
  return key === "always" ? "Saving…" : "Sending…";
}

/** Read a list the way a person would: "ls and echo", "ls, echo and cat". */
function readAsList(names: string[]): string {
  if (names.length <= 1) return names[0] ?? "";
  return `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}`;
}

/**
 * What "Always here" will write down. A compound command is remembered a segment
 * at a time, so the ask names every one rather than letting the owner
 * discover them in Settings afterwards.
 */
export function rememberHint(
  remembers: string[],
  projectLabel: string | null,
): string {
  const where = projectLabel ?? "this project";
  const tail = "Take it back any time in Settings › Agents › Capabilities.";
  return remembers.length > 0
    ? `Remembers ${readAsList(remembers)} for ${where}. ${tail}`
    : `Remembered for ${where}. ${tail}`;
}

export function failed(error: unknown, fallback: string) {
  toast.error(error instanceof Error ? error.message : fallback);
}

/** An item's controls, in order: its title (which opens it), then its
 *  answers. */
const FOCUSABLE =
  'button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

/** Only this host-owned combined review has a no-change Customize answer. */
export function isCompanionSetupReview(
  request: PendingManagedPermission["request"],
): boolean {
  return (
    request.protocol === "luca.managed.permission.v2" &&
    request.capability === "harness_manage" &&
    request.risk === "high_impact" &&
    request.resource.kind === "companion_setup_combined"
  );
}

/**
 * An answered ask leaves while it holds focus: focus moves on to the next
 * ask's first control, or after the last to `fallback`, so the next Tab
 * carries on from here rather than from the top of the page. Each ask is
 * found by `data-ask-key`; give the list `listRef` and `onFocus`.
 */
export function useAskFocusHandoff(
  keys: readonly string[],
  fallback?: React.RefObject<HTMLElement | null>,
) {
  const listRef = React.useRef<HTMLUListElement>(null);
  const focusedKey = React.useRef<string | null>(null);
  const shownKeys = React.useRef<readonly string[]>([]);
  React.useLayoutEffect(() => {
    const before = shownKeys.current;
    shownKeys.current = keys;
    const held = focusedKey.current;
    if (!held || keys.includes(held)) return;
    focusedKey.current = null;
    const active = document.activeElement;
    if (active && active !== document.body && active.isConnected) return;
    const next =
      keys[Math.min(Math.max(0, before.indexOf(held)), keys.length - 1)];
    if (!next) {
      fallback?.current?.focus();
      return;
    }
    listRef.current
      ?.querySelector(`[data-ask-key="${CSS.escape(next)}"]`)
      ?.querySelector<HTMLElement>(FOCUSABLE)
      ?.focus();
  }, [fallback, keys]);
  const onFocus = React.useCallback((event: React.FocusEvent) => {
    const item = (event.target as HTMLElement).closest<HTMLElement>(
      "[data-ask-key]",
    );
    focusedKey.current = item?.dataset.askKey ?? null;
  }, []);
  return { listRef, onFocus };
}

/** A permission: Deny · Always here (where the desktop offers it) · Allow
 *  once, the same words and order on every page; its summary says where it
 *  runs, and its action preview and what Always here remembers sit behind
 *  Details. */
export function PermissionAsk({
  common,
  pending,
  surface = false,
  summary,
}: {
  common: AskCommon;
  pending: PendingManagedPermission;
  /** A conversation's own stack: layout only. Words and order are the same
   *  everywhere; the authority and wire values stay shared. */
  surface?: boolean;
  summary: string;
}) {
  const [busy, setBusy] = React.useState<string | null>(null);
  const [details, setDetails] = React.useState(false);
  const request = pending.request;
  const structured = request.protocol === "luca.managed.permission.v2";
  const companionSetup = isCompanionSetupReview(request);
  const offer = runtimePermissionOffer(pending);
  const title = structured
    ? request.operation
    : request.title || "An agent is waiting for your decision.";
  const answer = async (
    key: string,
    optionId?: string,
    tense?: ManagedPermissionTense,
  ) => {
    setBusy(key);
    try {
      await resolveManagedPermission(pending.pendingId, optionId, tense);
    } catch (error) {
      failed(error, "This permission request is no longer active.");
      setBusy(null);
    }
  };
  const answers = structured
    ? companionSetup
      ? [
          { key: "deny", label: "Not now", run: () => answer("deny") },
          {
            key: "customize",
            label: "Customize",
            run: () => answer("customize", "customize"),
          },
          {
            key: "once",
            label: "Approve",
            run: () => answer("once", "allow_once"),
          },
        ]
      : [
          {
            key: "deny",
            label: PERMISSION_ANSWER_WORDS.deny,
            run: () => answer("deny"),
          },
          {
            key: "once",
            label: PERMISSION_ANSWER_WORDS.once,
            run: () => answer("once", "allow_once"),
          },
          ...(canRememberCapabilityPermission(request)
            ? [
                {
                  key: "always",
                  label: PERMISSION_ANSWER_WORDS.always,
                  run: () => answer("always", "always_allow"),
                },
              ]
            : []),
        ]
    : visiblePermissionTenses(offer).map((tense) => ({
        key: tense,
        label: PERMISSION_ANSWER_WORDS[tense],
        run: () => answer(tense, undefined, PERMISSION_TENSE_WIRE_VALUE[tense]),
      }));
  const remembered =
    !structured && offer.alwaysHere
      ? rememberHint(offer.remembers ?? [], offer.projectLabel)
      : null;
  const footnote = remembered ?? offer.note;
  const preview = structured
    ? request.resource.displayName
    : (request.actionPreview ?? request.toolCallId);
  const whereLine = structured
    ? null
    : offer.projectLabel
      ? `In ${offer.projectLabel}`
      : "Outside your projects";
  // The summary says where it runs, on every page, and the open control
  // speaks the same line the row shows.
  const summaryLine = whereLine ? `${summary} · ${whereLine}` : summary;
  // The setup review keeps its own words and order; every other ask sits in
  // the one order, wherever it is drawn.
  const presentedAnswers = companionSetup ? answers : inAnswerOrder(answers);
  return (
    <PlaceAskRow
      {...common}
      data-permission-surface={surface ? "" : undefined}
      data-companion-setup-review={companionSetup ? "" : undefined}
      answers={presentedAnswers.map((each) => (
        <PlaceQuietButton
          data-permission-choice={each.key}
          data-testid={`needs-you-permission-${each.key}`}
          disabled={busy !== null}
          key={each.key}
          onClick={() => void each.run()}
        >
          {busy === each.key && each.key !== "deny"
            ? busyLabel(each.key)
            : each.label}
        </PlaceQuietButton>
      ))}
      extra={
        preview || whereLine || footnote ? (
          <PlaceAskLink
            aria-expanded={details}
            onClick={() => setDetails((open) => !open)}
          >
            {details ? "Hide details" : "Details"}
          </PlaceAskLink>
        ) : null
      }
      openLabel={`${title}, ${summaryLine}. Open the conversation`}
      panel={
        details ? (
          <div className="luca-ask-details" data-testid="needs-you-details">
            {whereLine ? <p>{whereLine}</p> : null}
            {preview ? (
              <div className="luca-ask-preview">
                {!structured && request.actionPreview ? (
                  <p className="type-eyebrow text-ink-faint">Action preview</p>
                ) : null}
                <pre>{preview}</pre>
              </div>
            ) : null}
            {footnote ? <p>{footnote}</p> : null}
          </div>
        ) : null
      }
      summary={
        <>
          {summaryLine}
          {/* In its own conversation the card says when it was asked; in a
              list, the note says how long it has waited (WP-82). */}
          {common.onOpen ? null : <AskedAtNote askedAtMs={pending.askedAtMs} />}
        </>
      }
      title={title}
    />
  );
}
