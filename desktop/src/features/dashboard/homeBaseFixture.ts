import type { HomeBaseMark } from "./homeBaseModel";

/**
 * The home-base study's content (WP-64): two fixtures, the full day and the
 * calm one. Nothing here is read from the app; every word is the brief's.
 * Accessible names are the only words added, so each control says what it
 * acts on. Since WP-66 the real page is Home's; these samples are drawn only
 * in the test build, for stills. Since WP-67 Now is the person's own, kept on
 * this Mac, on the samples as on the real page.
 */

/** A control's visible word and the name a screen reader says for it. */
export type HomeBaseAction = { word: string; name: string };

export type HomeBaseAsk = {
  id: string;
  mark: HomeBaseMark;
  who: string;
  ask: string;
  actions: readonly HomeBaseAction[];
};

export type HomeBaseLeftOff = {
  id: string;
  mark: HomeBaseMark;
  /** Who it was with, for the row's name only: the mark says it on screen. */
  who: string;
  thing: string;
  what?: string;
  when: string;
};

/** A sentence that begins with who did it: it wears no mark. */
export type HomeBaseAway = {
  id: string;
  who: string;
  /** The rest of the sentence, after `who`. */
  rest: string;
  action?: HomeBaseAction;
};

export type HomeBaseMotion = {
  id: string;
  mark: HomeBaseMark;
  who: string;
  what: string;
  elapsed: string;
  stop: HomeBaseAction;
};

/** A page from a real sketchbook, as a test build is handed it at run time:
 *  never part of the app, and never kept in this repository. */
export type HomeBaseDrawing = {
  /** Where the test serves the picture from. */
  src: string;
  /** Who drew it, by name. */
  by: string;
  /** The day it was drawn, `YYYY-MM-DD`. */
  when: string;
  /** Its size in pixels, so its place is held before it loads. */
  width: number;
  height: number;
};

export type HomeBaseFixture = {
  state: "full" | "calm";
  /** The day line's two parts, drawn either side of a dot. */
  date: string;
  weather: string;
  greeting: string;
  /** The sentence the standfirst runs on from the greeting. */
  read: string;
  waiting: readonly HomeBaseAsk[];
  leftOff: readonly HomeBaseLeftOff[];
  away: { since: string; items: readonly HomeBaseAway[] } | null;
  motion: readonly HomeBaseMotion[];
  parked: readonly { id: string; thought: string }[];
  onThisMac: string;
  /** The calm day's drawing, when the test build was handed one. */
  drawing?: HomeBaseDrawing;
};

const CLAUDE_CODE: HomeBaseMark = { kind: "app", runtimeId: "claude_code" };
const CODEX: HomeBaseMark = { kind: "app", runtimeId: "codex" };
const LUCA: HomeBaseMark = { kind: "luca" };
/** Vektor is a sample agent with no key in the app: it carries a fixed sample
 *  key, and wears the mark the app draws for it. */
const VEKTOR: HomeBaseMark = {
  kind: "agent",
  key: "1e2bb3b8dfdd6801df5387d8cd476c940f75d45f8b3e365e94222e75d800e7d3",
};

const LEFT_OFF: readonly HomeBaseLeftOff[] = [
  {
    id: "memory-link",
    mark: CLAUDE_CODE,
    who: "Claude Code",
    thing: "luca-agent-network-v1",
    what: "The memory link fix",
    when: "40 min ago",
  },
  {
    id: "engine-page",
    mark: CODEX,
    who: "Codex",
    thing: "mnemos-engine-page",
    what: "The engine page",
    when: "Yesterday",
  },
  {
    id: "ghost-app",
    mark: LUCA,
    who: "Luca",
    thing: "Ghost app",
    what: "Set up, ready when you are",
    when: "Nov 21",
  },
];

const DATE = "Saturday, November 28";
const WEATHER = "41° and clear";
const GREETING = "Good evening, Riley.";
const ON_THIS_MAC = "On this Mac: Claude Code, Codex";

/** A day with something waiting, work done while away, and work running. */
export const HOME_BASE_FULL: HomeBaseFixture = {
  state: "full",
  date: DATE,
  weather: WEATHER,
  greeting: GREETING,
  read: "Two things are waiting on you. Your agents finished three while you were out.",
  waiting: [
    {
      id: "connect-repository",
      mark: LUCA,
      who: "Luca",
      ask: "May I connect the mnemos-engine-page repository?",
      actions: [
        {
          word: "Allow",
          name: "Allow Luca to connect the mnemos-engine-page repository",
        },
        {
          word: "Not now",
          name: "Not now: Luca asked to connect the mnemos-engine-page repository",
        },
      ],
    },
    {
      id: "headlines",
      mark: VEKTOR,
      who: "Vektor",
      ask: "Which of the two headlines for the landing page?",
      actions: [
        {
          word: "Answer",
          name: "Answer Vektor: which of the two headlines for the landing page",
        },
      ],
    },
  ],
  leftOff: LEFT_OFF,
  away: {
    since: "since 2:10 pm",
    items: [
      {
        id: "journal",
        who: "Anima",
        rest: "wrote two journal pages.",
        action: { word: "Read", name: "Read Anima’s two journal pages" },
      },
      {
        id: "pricing",
        who: "Vektor",
        rest: "finished “Compare the three pricing pages” and left a summary.",
        action: {
          word: "Open",
          name: "Open Vektor’s summary of “Compare the three pricing pages”",
        },
      },
      {
        id: "fixes",
        who: "Luca",
        rest: "kept up with Claude Code in luca-agent-network-v1: nine fixes landed.",
      },
    ],
  },
  motion: [
    {
      id: "mapping",
      mark: CLAUDE_CODE,
      who: "Claude Code",
      what: "Mapping the app",
      elapsed: "12 min",
      stop: { word: "Stop", name: "Stop Mapping the app in Claude Code" },
    },
  ],
  parked: [
    { id: "weather", thought: "Weather on Home?" },
    { id: "domain", thought: "Check the domain renewal" },
  ],
  onThisMac: ON_THIS_MAC,
};

/** Nothing waiting and nothing moved: only what is true is drawn. */
export const HOME_BASE_CALM: HomeBaseFixture = {
  state: "calm",
  date: DATE,
  weather: WEATHER,
  greeting: GREETING,
  read: "Nothing is waiting, and nothing moved while you were out.",
  waiting: [],
  leftOff: LEFT_OFF,
  away: null,
  motion: [],
  parked: [],
  onThisMac: ON_THIS_MAC,
};

declare global {
  interface Window {
    /** Opt-in E2E choice of a sample to draw, never set by the app. */
    __BUZZ_E2E_HOME_BASE_STATE__?: "full" | "calm";
    /** Opt-in E2E drawing for the calm sample, never set by the app. */
    __BUZZ_E2E_HOME_BASE_DRAWING__?: HomeBaseDrawing;
  }
}

/** The sample a test build was asked to draw, for stills; null in every
 *  other build, which draws the real page. The calm sample shows a drawing
 *  only when the test hands it one; with none, it is as it was. `?.`: node's
 *  unit tests load modules without Vite's env. */
export function homeBaseSample(): HomeBaseFixture | null {
  if (import.meta.env?.MODE !== "e2e" || typeof window === "undefined")
    return null;
  const state = window.__BUZZ_E2E_HOME_BASE_STATE__;
  if (state === "full") return HOME_BASE_FULL;
  if (state !== "calm") return null;
  const drawing = window.__BUZZ_E2E_HOME_BASE_DRAWING__;
  return drawing ? { ...HOME_BASE_CALM, drawing } : HOME_BASE_CALM;
}
