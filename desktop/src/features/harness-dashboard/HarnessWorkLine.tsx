import { ArrowUpRight, Square } from "lucide-react";

import {
  followedMessageWords,
  runtimeTaskWords,
  taskNeedsYou,
} from "@/features/capabilities/lib/followedWords";
import { FollowedTag } from "@/features/capabilities/ui/FollowedTag";
import { useOpenCards } from "@/features/capabilities/waitingOnYouStore";
import type { RuntimeTaskProjection } from "@/shared/api/tauriRuntimeTasks";
import { canStopHarnessTask, harnessTaskLine } from "./model";

/**
 * The app page's foot line: what is true now, in the one mapping's words
 * (WP-80). A task Polyphonic runs says how it stands (Working, Needs your
 * OK, Finished · 2:14 pm), with Stop while it can stop; a message handed to
 * the other app says only a step its session proved, with Open where the app
 * can open that chat (Open alone while only Delivered is proven). Nothing at
 * all otherwise.
 */
export function HarnessWorkLine({
  canOpen,
  nativeShown,
  okHere,
  onOpen,
  onStop,
  sending,
  task,
}: {
  canOpen: boolean;
  /** A step of a handed message is proven and the session was read. */
  nativeShown: boolean;
  /** An OK for this task is drawn on the page above. */
  okHere: boolean;
  onOpen: () => void;
  onStop: () => void;
  sending: boolean;
  task: RuntimeTaskProjection | null;
}) {
  const cards = useOpenCards();
  if (!task) return null;
  const needsYou = okHere ? "permission" : taskNeedsYou(task, cards);
  const native = !harnessTaskLine(task, new Date(), needsYou);
  const words = !native
    ? runtimeTaskWords(task, { needsYou })
    : nativeShown
      ? followedMessageWords(task)
      : null;
  // Where the other app can open that chat, Open stays offered while the
  // message is with it, though nothing more than Delivered is proven.
  const openOnly =
    !words && native && canOpen && task.state === "awaiting_native";
  if (!words && !openOnly) return null;
  return (
    <div
      className="hws-work-line"
      data-testid="harness-work-line"
      role="status"
    >
      {/* A session in its own app says where answering it means going
       * ("Needs your OK in Claude Code"); work Polyphonic runs has its card
       * right here. */}
      {words ? (
        <FollowedTag form={native ? "tag" : "shortTag"} words={words} />
      ) : null}
      {!native && canStopHarnessTask(task) ? (
        <button type="button" onClick={onStop} disabled={sending}>
          <Square size={10} aria-hidden />
          Stop
        </button>
      ) : native && canOpen ? (
        <button type="button" onClick={onOpen}>
          Open
          <ArrowUpRight size={12} aria-hidden />
        </button>
      ) : null}
    </div>
  );
}
