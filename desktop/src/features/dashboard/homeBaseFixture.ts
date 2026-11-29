/**
 * The home-base study's content (WP-64): two fixtures, the full day and the
 * calm one. Nothing here is read from the app; every word is the brief's.
 * Accessible names are the only words added, so each control says what it
 * acts on.
 */

/**
 * A row's face. Each agent wears its own mark, drawn from its key the way the
 * rail and the chat draw it: Luca from the app's own key for Luca, so it is
 * the rail's Luca; another agent from its key. An app wears its maker's mark.
 */
export type HomeBaseMark =
  | { kind: "luca" }
  | { kind: "agent"; key: string }
  | { kind: "app"; runtimeId: "claude_code" | "codex" };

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

export type HomeBaseAway = {
  id: string;
  mark: HomeBaseMark;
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

export type HomeBaseFixture = {
  state: "full" | "calm";
  /** The day line's two parts, drawn either side of a dot. */
  date: string;
  weather: string;
  greeting: string;
  read: string;
  now: string;
  waiting: readonly HomeBaseAsk[];
  leftOff: readonly HomeBaseLeftOff[];
  away: { since: string; items: readonly HomeBaseAway[] } | null;
  motion: readonly HomeBaseMotion[];
  parked: readonly { id: string; thought: string }[];
  onThisMac: string;
};

const CLAUDE_CODE: HomeBaseMark = { kind: "app", runtimeId: "claude_code" };
const CODEX: HomeBaseMark = { kind: "app", runtimeId: "codex" };
const LUCA: HomeBaseMark = { kind: "luca" };
/** Vektor and Anima are sample agents with no key in the app: each carries a
 *  fixed sample key, and wears the mark the app draws for it. */
const VEKTOR: HomeBaseMark = {
  kind: "agent",
  key: "1e2bb3b8dfdd6801df5387d8cd476c940f75d45f8b3e365e94222e75d800e7d3",
};
const ANIMA: HomeBaseMark = {
  kind: "agent",
  key: "5ab851e0d48d7ca87b25947e0100134f0cb7f022b524d25834c0e51d24b2b73d",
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
const NOW = "Getting the beta ready to ship";
const ON_THIS_MAC = "On this Mac: Claude Code, Codex";

/** A day with something waiting, work done while away, and work running. */
export const HOME_BASE_FULL: HomeBaseFixture = {
  state: "full",
  date: DATE,
  weather: WEATHER,
  greeting: GREETING,
  read: "Two things are waiting on you. Your agents finished three while you were out.",
  now: NOW,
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
        mark: ANIMA,
        who: "Anima",
        rest: "wrote two journal pages.",
        action: { word: "Read", name: "Read Anima’s two journal pages" },
      },
      {
        id: "pricing",
        mark: VEKTOR,
        who: "Vektor",
        rest: "finished “Compare the three pricing pages” and left a summary.",
        action: {
          word: "Open",
          name: "Open Vektor’s summary of “Compare the three pricing pages”",
        },
      },
      {
        id: "fixes",
        mark: LUCA,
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
  now: NOW,
  waiting: [],
  leftOff: LEFT_OFF,
  away: null,
  motion: [],
  parked: [],
  onThisMac: ON_THIS_MAC,
};

declare global {
  interface Window {
    /** Opt-in E2E choice of the study's fixture, never set by the app. */
    __BUZZ_E2E_HOME_BASE_STATE__?: "full" | "calm";
  }
}

/** The fixture to draw: the full day, unless a dev or E2E build asked for
 *  the calm one. `?.`: node's unit tests load modules without Vite's env. */
export function homeBaseFixture(): HomeBaseFixture {
  const testable =
    import.meta.env?.DEV === true || import.meta.env?.MODE === "e2e";
  return testable &&
    typeof window !== "undefined" &&
    window.__BUZZ_E2E_HOME_BASE_STATE__ === "calm"
    ? HOME_BASE_CALM
    : HOME_BASE_FULL;
}
