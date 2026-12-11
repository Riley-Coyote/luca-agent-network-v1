import * as React from "react";

import "./mnemos-mind.css";
import { mnemosPlace } from "../api";
import type { BookMemory } from "../book";
import { longDay, NeedsNewer, Words } from "../MnemosParts";
import { signedBy, stateWords } from "../notebook";
import { type NotebookView, type RoomProps, useAddressItem } from "../roomKit";
import type { NotebookMemories } from "../notebookLoad";
import { type FeedHoldings, nothingToDraw, sameReading } from "./mindFeed";
import { firstLine } from "./drawingShape";
import {
  coloursOf,
  isDay,
  lightFor,
  MindFrame,
  type MindInsets,
  type MindState,
  type PlaceColours,
} from "./mindFrame";
import { MemoryDrawing } from "./MemoryDrawing";
import { MindInkWell } from "./MindInkWell";
import { type MindInk, readInk, writeInk } from "./mindInk";
import { FOLLOW_TAU, followStep } from "./mindWheel";
import type { MindLine } from "./mindLine";

/** The line when the mind can't be drawn here (Decided 6). */
export const CANNOT_DRAW = "This Mac can’t draw the mind just now.";

/** The line while its first picture is being made. */
export const DRAWING = "Drawing the mind…";

export type MindRoomProps = RoomProps & {
  /** Whether The mind is the section shown (by default it is). The room can
   *  stay mounted while another section is: not shown, its picture pauses
   *  (`MindFrame.setShown`), and it goes only when the room unmounts. */
  shown?: boolean;
  /** Told the head's line whenever it changes; null when there is none. */
  onLine?: (line: MindLine | null) => void;
};

/**
 * The mind (WP-50): Mnemos's own picture of a mind, every memory a cell and
 * every link a fibre, drawn by its own engine in a frame of the app's own
 * files and fed only from what the place has read. A memory pressed opens
 * beside it, quietly, and the address keeps it.
 */
export function MindRoom({ shown = true, onLine, ...props }: MindRoomProps) {
  if (!props.notebook) return shown ? <NeedsNewer what="The mind" /> : null;
  const empty = nothingToDraw(props.notebook);
  if (empty)
    return shown ? <NothingToDraw line={empty(props.mind.name)} /> : null;
  return (
    <Mind {...props} notebook={props.notebook} onLine={onLine} shown={shown} />
  );
}

/** An empty mind: nothing to draw, said where the picture would be, in
 *  the picture's own quiet line (not the line for a Mac that can't). */
function NothingToDraw({ line }: { line: string }) {
  return (
    <section
      aria-label="The mind"
      className="luca-mnemos-mind"
      data-state="empty"
      data-testid="mnemos-mind"
    >
      <p className="luca-mnemos-mind-line text-xs" />
      <div className="luca-mnemos-mind-stage">
        <p
          className="luca-mnemos-mind-note text-sm"
          data-testid="mnemos-mind-empty"
        >
          {line}
        </p>
      </div>
    </section>
  );
}

/** What the mind's frame asks of the session: what came to it since a
 *  moment, at the page's own pace. */
function usePulse(mind: string, notebook: NotebookView) {
  const gives = notebook.hello.parts.includes("pulse");
  return React.useCallback(
    async (since: string | null) => {
      if (!gives) return { now: new Date().toISOString(), events: [] };
      try {
        const reply = await mnemosPlace.read(mind, {
          command: "notebook",
          part: "pulse",
          ...(since ? { since } : {}),
        });
        return reply.kind === "notebook" && reply.part === "pulse"
          ? reply.document
          : null;
      } catch {
        return null;
      }
    },
    [gives, mind],
  );
}

/** What the mind's page reads once, as it starts: the app's dark and
 *  light, and whether motion is to be reduced (the engine's own still way,
 *  `mind.js` `reduce`). A key that changes when any of them does, so a
 *  room kept mounted makes its frame again rather than keep a picture
 *  that moves when it shouldn't. */
const STARTS_WITH = [
  "(prefers-color-scheme: dark)",
  "(prefers-reduced-motion: reduce)",
];

function useLookKey() {
  return React.useSyncExternalStore(
    (listener) => {
      const observer = new MutationObserver(listener);
      observer.observe(document.documentElement, {
        attributes: true,
        attributeFilter: ["class", "data-theme", "data-buzz-theme", "style"],
      });
      const media = STARTS_WITH.map((query) => matchMedia(query));
      for (const each of media) each.addEventListener("change", listener);
      return () => {
        observer.disconnect();
        for (const each of media) each.removeEventListener("change", listener);
      };
    },
    () =>
      [
        document.documentElement.className,
        document.documentElement.dataset.buzzTheme ?? "",
        ...STARTS_WITH.map((query) => matchMedia(query).matches),
      ].join("|"),
    () => "",
  );
}

/**
 * Where the app's own things sit over the picture, in the frame's pixels:
 * the reading axis's edges (its right one already clear of the Quick Chat
 * button, the place's own rule) and the head's box. Boxes only.
 */
function insetsOf(host: HTMLElement): MindInsets | null {
  const pane = host.closest(".luca-place-page");
  const axis = pane?.querySelector<HTMLElement>(".luca-place-page-axis");
  const head = pane?.querySelector<HTMLElement>(".luca-place-page-head");
  if (!axis || !head) return null;
  const f = host.getBoundingClientRect();
  const a = axis.getBoundingClientRect();
  const style = getComputedStyle(axis);
  const left = a.left + Number.parseFloat(style.paddingLeft) - f.left;
  // With a memory open the picture ends before the axis does: the strip
  // keeps the same margin at its right as at its left.
  const right = Math.max(
    left,
    f.right - (a.right - Number.parseFloat(style.paddingRight)),
  );
  const h = head.getBoundingClientRect();
  return {
    left,
    right,
    head: {
      left: h.left - f.left,
      top: h.top - f.top,
      width: h.width,
      height: h.height,
    },
  };
}

/** The section's own measures, as CSS: 12 under the head's line, the
 *  pane's right padding, and the reading axis's edges, from the section's
 *  sides. A memory picked floats there, over the picture (WP-87a,
 *  Decided 6, as ruled). Answers whether the recall strip yields. */
function measureSection(section: HTMLElement) {
  const pane = section.closest(".luca-place-page");
  const axis = pane?.querySelector<HTMLElement>(".luca-place-page-axis");
  const head = pane?.querySelector<HTMLElement>(".luca-place-page-head");
  if (!axis || !head) return false;
  const s = section.getBoundingClientRect();
  const a = axis.getBoundingClientRect();
  const style = getComputedStyle(axis);
  const line =
    head.querySelector(".luca-place-page-state") ?? head.lastElementChild;
  const h = (line ?? head).getBoundingClientRect();
  const px = (n: number) => `${Math.max(0, Math.round(n))}px`;
  if (pane)
    section.style.setProperty(
      "--mind-pad-right",
      px(Number.parseFloat(getComputedStyle(pane).paddingRight)),
    );
  section.style.setProperty(
    "--mind-left",
    px(a.left + Number.parseFloat(style.paddingLeft) - s.left),
  );
  section.style.setProperty(
    "--mind-right",
    px(s.right - (a.right - Number.parseFloat(style.paddingRight))),
  );
  section.style.setProperty("--mind-top", px(h.bottom + 12 - s.top));
  const name = head.querySelector(".luca-place-page-name") ?? head;
  const n = name.getBoundingClientRect();
  section.style.setProperty(
    "--mind-name-mid",
    px(n.top + n.height / 2 - s.top),
  );
  const stage = section.querySelector(".luca-mnemos-mind-host");
  if (stage) {
    const st = stage.getBoundingClientRect();
    section.style.setProperty(
      "--mind-under",
      px(st.top + st.height / 2 + UNDER_MEMORY - s.top),
    );
  }
  return arrange(section);
}

/** At 860 and narrower the page centres a memory it frames at mid-height,
 *  so the panel along the foot starts under it: its top no higher than the
 *  middle and the memory's own disc (48), at most two fifths of the pane,
 *  never under 96, the mark at its left and the rest beside it (WP-87a, as
 *  ruled). */
const UNDER_MEMORY = 48;
const NARROW = 860;
/** The panel's foot over the strip, and over the pane's foot without it. */
const OVER_STRIP = 12;
const OVER_FOOT = 20;

/**
 * Where the narrow panel goes, in order, each step only if the one before
 * is not enough: (a) above the strip; (b) the strip yields while the memory
 * is picked and the panel takes its room; (c) the mark drops too; past
 * that it scrolls inside. Decided only from the pane's size and the
 * content's own height laid out with its mark (`naturalHeight`), never from
 * a size the decision changes, so it cannot flip back and forth. Answers
 * whether the strip yields.
 */
function arrange(section: HTMLElement) {
  const s = section.getBoundingClientRect();
  const natural = s.width <= NARROW ? naturalHeight(section) : null;
  if (natural === null) {
    delete section.dataset.panel;
    return false;
  }
  const read = (name: string) =>
    Number.parseFloat(section.style.getPropertyValue(name)) || 0;
  const under = read("--mind-under");
  const most = s.height * 0.4;
  const aboveStrip = Math.min(most, s.height - under - read("--mind-bottom"));
  const inStrip = Math.min(most, s.height - under - OVER_FOOT);
  const panel =
    natural <= aboveStrip + 0.5 ? "a" : natural <= inStrip + 0.5 ? "b" : "c";
  section.dataset.panel = panel;
  return panel !== "a";
}

/** The picked memory's own height laid out with its mark at the panel's
 *  width: an unseen copy, measured and taken away at once. */
function naturalHeight(section: HTMLElement) {
  const panel = section.querySelector<HTMLElement>(
    ".luca-mnemos-mind-picked:not(.luca-mnemos-mind-sizer)",
  );
  const ground = panel?.parentElement;
  if (!panel || !ground?.parentElement) return null;
  const copy = panel.cloneNode(true) as HTMLElement;
  copy.classList.add("luca-mnemos-mind-sizer");
  for (const el of [copy, ...copy.querySelectorAll("[data-testid],[id]")]) {
    el.removeAttribute("data-testid");
    el.removeAttribute("id");
  }
  copy.removeAttribute("tabindex");
  copy.setAttribute("aria-hidden", "true");
  copy.inert = true;
  copy.style.width = `${ground.getBoundingClientRect().width}px`;
  ground.parentElement.append(copy);
  const height = copy.getBoundingClientRect().height;
  copy.remove();
  return height;
}

function Mind({
  goTo,
  item,
  mind,
  notebook,
  onLine,
  openItem,
  shown,
}: RoomProps & {
  notebook: NotebookView;
  onLine?: MindRoomProps["onLine"];
  shown: boolean;
}) {
  const section = React.useRef<HTMLElement>(null);
  const host = React.useRef<HTMLDivElement>(null);
  const panel = React.useRef<HTMLElement>(null);
  const frame = React.useRef<MindFrame | null>(null);
  const [state, setState] = React.useState<MindState>({ kind: "drawing" });
  const [hovered, setHovered] = React.useState<string | null>(null);
  const memories = notebook.memories.memories;
  const byId = React.useMemo(
    () => new Map(memories.map((m) => [m.id, m])),
    [memories],
  );
  // Not shown, the address is another section's: the mind neither reads
  // nor lets go of its item.
  const picked = useAddressItem(
    mind.id,
    shown ? item : null,
    (id) => byId.has(id),
    shown,
    openItem,
  );
  const pulse = usePulse(mind.id, notebook);
  // The memories the frame is given: every reading that changed anything,
  // and none that changed nothing (WP-85, Decided 4), so its own look asks
  // for them only when there is something new.
  const fed = React.useRef<NotebookMemories | null>(null);
  if (!fed.current || !sameReading(fed.current, notebook.memories))
    fed.current = notebook.memories;
  // Read afresh at every request: the frame sees the place's reading as it
  // is now (and, once it has gone, nothing: `MindFrame.destroy`).
  const holdings = React.useRef<FeedHoldings | null>(null);
  holdings.current = {
    life: notebook.life,
    memories: fed.current,
    pulse,
  };
  const ids = React.useRef<readonly string[]>([]);
  ids.current = React.useMemo(() => memories.map((m) => m.id), [memories]);
  const pickedBy = React.useRef<"press" | null>(null);
  const handlers = React.useRef({ openItem });
  handlers.current = { openItem };
  const shownNow = React.useRef(shown);
  shownNow.current = shown;
  // The mind's colour (WP-87b): the choice kept on this device, and the
  // colour the picture is printed in now, following the knob through OKLab
  // (decision 7) and handed to the living frame, never a new one (decision
  // 10 as ruled).
  const [ink, setInk] = React.useState<MindInk | null>(readInk);
  // The theme read at mount, so the well's first paint by day is the day's.
  const [day, setDay] = React.useState(() => isDay(coloursOf(document.body)));
  const inkTarget = React.useRef<MindInk | null>(ink);
  const inkShown = React.useRef<MindInk | null>(ink);
  const dayNow = React.useRef(day);
  // The place's colours for the frame now: read once when it is made, so a
  // step of the follow recomputes only the light (`lightFor`, pure).
  const colours = React.useRef<PlaceColours | null>(null);
  const following = React.useRef(0);
  const followedAt = React.useRef(0);
  const follow = React.useRef<(now: number) => void>(() => {});
  follow.current = (now) => {
    following.current = 0;
    const still = matchMedia("(prefers-reduced-motion: reduce)").matches;
    const dt = Math.min(0.1, (now - followedAt.current) / 1000);
    followedAt.current = now;
    const step = followStep(
      inkShown.current,
      inkTarget.current,
      dayNow.current,
      dt,
      still ? 0 : FOLLOW_TAU,
    );
    inkShown.current = step.ink;
    if (colours.current)
      frame.current?.setLight(lightFor(colours.current, step.ink));
    if (!step.settled)
      following.current = requestAnimationFrame((t) => follow.current(t));
  };
  const steer = React.useCallback((next: MindInk | null) => {
    inkTarget.current = next;
    if (following.current) return;
    followedAt.current = performance.now();
    following.current = requestAnimationFrame((t) => follow.current(t));
  }, []);
  const choose = React.useCallback(
    (next: MindInk | null) => {
      steer(next);
      setInk(next);
      writeInk(next);
    },
    [steer],
  );
  React.useEffect(
    () => () => {
      cancelAnimationFrame(following.current);
      following.current = 0;
    },
    [],
  );
  // The app's look, as the picture was last shown in it: a change while
  // it isn't shown waits until it is.
  const look = useLookKey();
  const [lookShown, setLookShown] = React.useState(look);
  React.useEffect(() => {
    if (shown) setLookShown(look);
  }, [look, shown]);

  // One frame for as long as the room is mounted, made again when the
  // app's look or its reduced motion changes (both are read as it starts).
  // biome-ignore lint/correctness/useExhaustiveDependencies: a new look asks for a new frame; the rest is read through refs.
  React.useEffect(() => {
    const el = host.current;
    if (!el) return;
    setState({ kind: "drawing" });
    setHovered(null);
    colours.current = coloursOf(el);
    const light = lightFor(colours.current, inkShown.current);
    dayNow.current = light.invert;
    setDay(light.invert);
    const made = new MindFrame(el, {
      holdings: () => holdings.current,
      light,
      ids: () => ids.current,
      onState: setState,
      onPick: (id) => {
        pickedBy.current = "press";
        handlers.current.openItem(id);
      },
      onLetGo: () => handlers.current.openItem(null),
      onHover: setHovered,
      onFoot: (fromBottom) => {
        const el = section.current;
        if (!el) return;
        el.style.setProperty(
          "--mind-bottom",
          `${Math.round(fromBottom === null ? OVER_FOOT : fromBottom + OVER_STRIP)}px`,
        );
        frame.current?.quiet(arrange(el));
      },
      shown: shownNow.current,
    });
    const insets = insetsOf(el);
    if (insets) made.place(insets);
    frame.current = made;
    return () => {
      made.destroy();
      if (frame.current === made) frame.current = null;
    };
  }, [mind.id, lookShown]);

  React.useEffect(() => {
    frame.current?.setShown(shown);
    if (!shown) setHovered(null);
  }, [shown]);

  React.useEffect(() => {
    if (state.kind === "cannot") frame.current?.destroy();
  }, [state.kind]);

  React.useEffect(() => {
    if (!shown) return;
    frame.current?.show(picked);
    if (picked && pickedBy.current === "press") panel.current?.focus();
    pickedBy.current = null;
  }, [picked, shown]);
  React.useEffect(() => {
    if (shown && state.kind === "drawn") frame.current?.show(picked);
  }, [state.kind, picked, shown]);

  const memory = picked ? (byId.get(picked) ?? null) : null;
  const named = hovered ? byId.get(hovered) : undefined;
  const namedLine = named ? firstLine(named.content) : null;
  const counts = state.kind === "drawn" ? state.counts : null;
  // The head's one line (Decided 3): said up to the place while shown,
  // and taken back when not.
  React.useEffect(() => {
    if (!onLine) return;
    onLine(shown ? { counts, named: namedLine } : null);
  }, [counts, namedLine, onLine, shown]);
  React.useEffect(() => () => onLine?.(null), [onLine]);

  // Where the head and the reading axis sit, measured whenever the pane,
  // the head or the picture changes size: the section places a memory
  // picked from it, and the frame keeps its strip and names clear of them.
  const open = Boolean(memory) && state.kind !== "cannot";
  // biome-ignore lint/correctness/useExhaustiveDependencies: a memory opened, another picked or a new frame changes what is measured.
  React.useLayoutEffect(() => {
    const el = section.current;
    const stage = host.current;
    if (!el || !stage || !shown) return;
    const pane = el.closest(".luca-place-page");
    const head = pane?.querySelector(".luca-place-page-head");
    let pending = 0;
    const measure = () => {
      pending = 0;
      const quiet = measureSection(el);
      frame.current?.quiet(quiet);
      const insets = insetsOf(stage);
      if (insets) frame.current?.place(insets);
    };
    measure();
    const later = () => {
      if (!pending) pending = requestAnimationFrame(measure);
    };
    const watch = new ResizeObserver(later);
    for (const each of [pane, head, stage])
      if (each instanceof Element) watch.observe(each);
    return () => {
      watch.disconnect();
      cancelAnimationFrame(pending);
    };
  }, [shown, open, lookShown, memory?.id]);
  return (
    <section
      aria-hidden={shown ? undefined : true}
      aria-label="The mind"
      className="luca-mnemos-mind"
      data-open={open ? "" : undefined}
      data-shown={String(shown)}
      data-state={state.kind}
      data-testid="mnemos-mind"
      inert={!shown}
      ref={section}
    >
      <div className="luca-mnemos-mind-body">
        {shown && state.kind !== "cannot" ? (
          <div className="luca-mnemos-ink-place">
            <MindInkWell
              day={day}
              ink={ink}
              onChoose={choose}
              onSteer={steer}
            />
          </div>
        ) : null}
        <div className="luca-mnemos-mind-stage">
          <div className="luca-mnemos-mind-host" ref={host} />
          {state.kind === "drawing" ? (
            <p
              className="luca-mnemos-mind-note text-sm"
              data-testid="mnemos-mind-drawing"
              role="status"
            >
              {DRAWING}
            </p>
          ) : null}
          {state.kind === "cannot" ? (
            <p
              className="luca-mnemos-mind-note text-sm"
              data-testid="mnemos-mind-cannot"
            >
              {CANNOT_DRAW} Everything in it is in the{" "}
              <button
                className="luca-mnemos-link"
                data-testid="mnemos-mind-to-log"
                onClick={() => goTo("log")}
                type="button"
              >
                Log
              </button>
              .
            </p>
          ) : null}
        </div>
        {memory && state.kind !== "cannot" ? (
          <PickedMemory
            memory={memory}
            mindName={mind.name}
            onOpen={() => goTo("memories", memory.id)}
            onLetGo={() => {
              // Escape in the panel: the memory goes, and the keyboard goes
              // back to the picture it came from.
              const picture = host.current?.querySelector("iframe");
              openItem(null);
              picture?.focus();
            }}
            onWhole={() => openItem(null)}
            ref={panel}
          />
        ) : null}
      </div>
    </section>
  );
}

/** The memory picked in the mind (Decided 4): its drawing, its words, its
 *  quiet line, and the place's two quiet ways on, on the place's plate. */
const PickedMemory = React.forwardRef<
  HTMLElement,
  {
    memory: BookMemory;
    mindName: string;
    onLetGo: () => void;
    onOpen: () => void;
    onWhole: () => void;
  }
>(function PickedMemory({ memory, mindName, onLetGo, onOpen, onWhole }, ref) {
  const own = React.useRef<HTMLElement>(null);
  React.useImperativeHandle(ref, () => own.current as HTMLElement);
  // A scrolled edge fades (WP-87a, as ruled): whichever edge has more
  // beyond it, top and bottom each on its own; none with nothing beyond.
  // biome-ignore lint/correctness/useExhaustiveDependencies: another memory is other content to watch.
  React.useLayoutEffect(() => {
    const el = own.current;
    if (!el) return;
    const edges = () => {
      const beyond = el.scrollHeight - el.clientHeight - el.scrollTop;
      el.toggleAttribute("data-fade-top", el.scrollTop > 0.5);
      el.toggleAttribute("data-fade-bottom", beyond > 0.5);
    };
    edges();
    const watch = new ResizeObserver(edges);
    watch.observe(el);
    for (const child of el.children) watch.observe(child);
    el.addEventListener("scroll", edges, { passive: true });
    return () => {
      watch.disconnect();
      el.removeEventListener("scroll", edges);
    };
  }, [memory.id]);
  return (
    <div className="luca-mnemos-mind-ground">
      <aside
        aria-label="The memory picked in the mind"
        className="luca-mnemos-plate luca-mnemos-mind-picked"
        data-testid="mnemos-mind-picked"
        onKeyDown={(e) => {
          // Anything of its own with a claim to Escape has it first.
          if (e.key !== "Escape" || e.defaultPrevented) return;
          e.preventDefault();
          onLetGo();
        }}
        ref={own}
        tabIndex={-1}
      >
        <div className="luca-mnemos-mind-drawing">
          <MemoryDrawing memory={memory} />
        </div>
        <Words
          className="luca-mnemos-mind-words text-sm"
          text={memory.content}
        />
        <PartsLine
          parts={[
            `Kept ${longDay(memory.born)}`,
            stateWords(memory.state),
            signedBy(memory, { name: mindName }),
          ]}
          testId="mnemos-mind-picked-line"
        />
        <p className="luca-mnemos-mind-ways text-sm">
          <button
            className="luca-mnemos-link"
            data-testid="mnemos-mind-open-it"
            onClick={onOpen}
            type="button"
          >
            Open it
          </button>
          <button
            className="luca-mnemos-link"
            data-testid="mnemos-mind-whole"
            onClick={onWhole}
            type="button"
          >
            The whole mind
          </button>
        </p>
      </aside>
    </div>
  );
});

/**
 * The place's quiet line, breaking only between its parts (WP-87a, as
 * ruled): each part stays whole (it breaks inside only when it alone is
 * wider than the row), the dot is set inside the part before it so no row
 * starts on one, and a dot left at a row's end is not drawn: hidden, not
 * taken away, so the rows cannot flip back and forth. Balanced rows.
 */
function PartsLine({
  parts,
  testId,
}: {
  parts: (string | null | undefined | false)[];
  testId?: string;
}) {
  const line = React.useRef<HTMLParagraphElement>(null);
  const said = parts.filter((p): p is string => Boolean(p));
  const words = said.join("\u0000");
  // biome-ignore lint/correctness/useExhaustiveDependencies: other parts are another line to watch.
  React.useLayoutEffect(() => {
    const el = line.current;
    if (!el) return;
    const check = () => {
      for (const dot of el.querySelectorAll<HTMLElement>(
        ".luca-mnemos-mind-dot",
      )) {
        const next = dot.parentElement?.nextElementSibling?.getClientRects()[0];
        const at = dot.getBoundingClientRect();
        dot.style.visibility = next && next.top > at.bottom - 2 ? "hidden" : "";
      }
    };
    check();
    const watch = new ResizeObserver(check);
    watch.observe(el);
    return () => watch.disconnect();
  }, [words]);
  if (!said.length) return null;
  return (
    <p
      className="luca-mnemos-quietline luca-mnemos-mind-parts text-xs"
      data-testid={testId}
      ref={line}
    >
      {said.map((part, i) =>
        i < said.length - 1 ? (
          <React.Fragment key={part}>
            <span className="luca-mnemos-mind-part">
              {part}
              {"\u00a0"}
              <span className="luca-mnemos-mind-dot">·</span>
            </span>{" "}
          </React.Fragment>
        ) : (
          <span className="luca-mnemos-mind-part" key={part}>
            {part}
          </span>
        ),
      )}
    </p>
  );
}
