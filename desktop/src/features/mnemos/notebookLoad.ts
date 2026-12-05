/**
 * Reading a newer Mnemos's notebook (`docs/host-interface.md` in the engine):
 * `life` whole, `memories` in pages of 500 following `next` (starting over
 * when `version` changes under it), and `summary`, whose `change_token` is
 * the only reason to read the parts again. Pure: each takes the session's
 * own `ask`, so the unit tests drive them with a made-up engine.
 */
import type { ViewCounts, ViewItem } from "@/shared/api/mnemosView";
import { type Ask, type Book, bookOf } from "./adapt";
import type { BookLife, BookMemory, BookSummary } from "./book";
import { lifeOf, memoryPageOf, summaryOf } from "./notebookShapes";
import type { Reader } from "./useReader";

/** A page of memories, as the notebook's own page asks for them. */
export const NOTEBOOK_PAGE = 500;
/** How often the summary is asked while the window is on screen. */
export const SUMMARY_EVERY_MS = 5_000;
/** Times the memories are read again from the start when they change while
 *  being read, before the place says it couldn't. */
const RESTARTS = 3;

/** Every memory it can reach, and the version they all belong to. */
export type NotebookMemories = {
  version: string;
  memories: BookMemory[];
  /** Ids recalled lately (the first page's). */
  recalled: string[];
  /** The first page's `recalled`, whole and untouched, for The mind's
   *  recall track: each time a memory came back, and when. */
  recalledLog: unknown[];
};

/** What the place holds of a mind's notebook, while it is on screen. */
export type Loaded = {
  token: string | null;
  summary: BookSummary | null;
  life: BookLife | null;
  memories: NotebookMemories | null;
};

export const NOTHING_LOADED: Loaded = {
  token: null,
  summary: null,
  life: null,
  memories: null,
};

function notebookReply(
  reply: Awaited<ReturnType<Ask>>,
  part: "life" | "memories",
) {
  if (reply.kind !== "notebook" || reply.part !== part)
    throw new Error("invalid_reply");
  return reply;
}

export async function loadSummary(ask: Ask): Promise<BookSummary> {
  const reply = await ask({ command: "summary" });
  if (reply.kind !== "summary") throw new Error("invalid_reply");
  return summaryOf(reply.summary);
}

export async function loadLife(ask: Ask): Promise<BookLife> {
  const reply = notebookReply(
    await ask({ command: "notebook", part: "life" }),
    "life",
  );
  return lifeOf(reply.document);
}

/** Why a reading stopped: what it was read for was let go while it was out
 *  (WP-85). */
export const LET_GO = "let_go";

/** The one rule at every wait of a reading: it goes on only while what it
 *  is read for is still held (`alive`); else it stops there, asks nothing
 *  more, and gives nothing back. */
function goOn(alive: () => boolean) {
  if (!alive()) throw new Error(LET_GO);
}

/** Every memory, a page at a time, following `next`. A page of another
 *  version means they changed while being read: start over. */
export async function loadMemories(
  ask: Ask,
  size = NOTEBOOK_PAGE,
  alive: () => boolean = () => true,
): Promise<NotebookMemories> {
  for (let attempt = 0; attempt < RESTARTS; attempt++) {
    let offset: number | null = 0;
    let version: string | null = null;
    let recalled: string[] = [];
    let recalledLog: unknown[] = [];
    const memories: BookMemory[] = [];
    let moved = false;
    while (offset !== null) {
      const reply = notebookReply(
        await ask({
          command: "notebook",
          part: "memories",
          limit: size,
          offset,
        }),
        "memories",
      );
      goOn(alive);
      const page = memoryPageOf(reply.document, reply.page);
      if (version === null) {
        version = page.version;
        recalled = page.recalled;
        recalledLog = page.recalledLog;
      } else if (page.version !== version) {
        moved = true;
        break;
      }
      memories.push(...page.memories);
      // Onward only: a `next` that doesn't move on ends the reading.
      offset = page.next !== null && page.next > offset ? page.next : null;
    }
    if (!moved)
      return { version: version ?? "", memories, recalled, recalledLog };
  }
  throw new Error("notebook_changing");
}

/** At most one reading again a minute for a change that moves no count
 *  (a recall elsewhere, a small edit), while the place is on screen. */
export const READ_AGAIN_EVERY_MS = 60_000;

/** Whether a summary says nothing changed since what is held: the same
 *  token over a whole reading. */
export function unchanged(summary: BookSummary, held: Loaded): boolean {
  return Boolean(
    held.life && held.memories && summary.changeToken === held.token,
  );
}

/** Whether a summary's counts differ from the held one's: something new,
 *  or something gone (the token aside). */
export function countsMoved(
  summary: BookSummary,
  held: BookSummary | null,
): boolean {
  if (!held) return true;
  if (
    summary.missing !== held.missing ||
    summary.unread !== held.unread ||
    summary.waiting !== held.waiting
  )
    return true;
  const differ = (
    a: Record<string, number | undefined>,
    b: Record<string, number | undefined>,
  ) => {
    const keys = new Set([...Object.keys(a), ...Object.keys(b)]);
    for (const key of keys) if (a[key] !== b[key]) return true;
    return false;
  };
  return (
    differ(summary.counts, held.counts) ||
    differ(summary.states ?? {}, held.states ?? {})
  );
}

/** Why a moved token is read now or later (WP-85, Decided 3). */
export type ReadMoment = {
  /** Nothing whole is held yet. */
  empty: boolean;
  /** The person wrote to the mind from here since the last reading. */
  wrote: boolean;
  /** The window was just shown again, or the mind just opened. */
  arriving: boolean;
  /** The summary's counts moved. */
  countsMoved: boolean;
  /** When the last whole reading landed (ms), or null. */
  lastRead: number | null;
  now: number;
};

/** Read a moved token now, or leave it for later: only a change that moves
 *  no count, met within a minute of the last reading, waits. */
export function readNow(moment: ReadMoment): boolean {
  if (moment.empty || moment.wrote || moment.arriving || moment.countsMoved)
    return true;
  return (
    moment.lastRead === null ||
    moment.now - moment.lastRead >= READ_AGAIN_EVERY_MS
  );
}

/** Two memories the same in everything they say (their ties included). */
function sameMemory(a: BookMemory, b: BookMemory): boolean {
  if (a === b) return true;
  const ka = Object.keys(a) as (keyof BookMemory)[];
  if (ka.length !== Object.keys(b).length) return false;
  for (const key of ka) {
    if (key === "ties") continue;
    if (a[key] !== b[key]) return false;
  }
  const ta = a.ties ?? [];
  const tb = b.ties ?? [];
  if (ta.length !== tb.length) return false;
  for (let i = 0; i < ta.length; i++) {
    const x = ta[i];
    const y = tb[i];
    if (!x || !y || x.length !== y.length) return false;
    for (let k = 0; k < x.length; k++) if (x[k] !== y[k]) return false;
  }
  return "ties" in a === "ties" in b;
}

/**
 * The memories as read again, where an unchanged memory keeps the object
 * it was (so nothing that holds it sees it change), and a reading where
 * none changed keeps its list.
 */
export function keepSame(
  before: NotebookMemories | null,
  after: NotebookMemories,
): NotebookMemories {
  if (!before) return after;
  const was = new Map(before.memories.map((m) => [m.id, m]));
  let all = before.memories.length === after.memories.length;
  const memories = after.memories.map((m, i) => {
    const old = was.get(m.id);
    if (old && sameMemory(old, m)) {
      if (before.memories[i] !== old) all = false;
      return old;
    }
    all = false;
    return m;
  });
  return { ...after, memories: all ? before.memories : memories };
}

/** The parts read again after a summary whose token moved: `life`, and the
 *  memories only when `life` says their version moved. What is held is
 *  asked for (`held`) only between the waits, never kept across one: a
 *  reading let go while this one is out is gone at once, and this one stops
 *  at its next wait (`alive`, `goOn`). */
export async function readAgain(
  ask: Ask,
  held: () => Loaded,
  summary: BookSummary,
  alive: () => boolean = () => true,
): Promise<{ next: Loaded; fetched: ("life" | "memories")[] }> {
  const life = await loadLife(ask);
  // Let go while `life` was out: nothing held is no first reading, so no
  // memory is asked for.
  goOn(alive);
  const fetched: ("life" | "memories")[] = ["life"];
  let memories = held().memories;
  if (!memories || (life.memory.version ?? "") !== memories.version) {
    memories = null;
    const read = await loadMemories(ask, NOTEBOOK_PAGE, alive);
    memories = keepSame(held().memories, read);
    fetched.push("memories");
  }
  return {
    next: { token: summary.changeToken, summary, life, memories },
    fetched,
  };
}

/**
 * One turn of the token loop: the summary, and only when its token changed
 * (or nothing is held yet), `life` again; the memories only when `life`
 * says their version moved. The same token gives back what was held, the
 * very object. `fetched` names what was read, in order.
 */
export async function refresh(
  ask: Ask,
  before: Loaded,
): Promise<{ next: Loaded; fetched: ("summary" | "life" | "memories")[] }> {
  const summary = await loadSummary(ask);
  if (unchanged(summary, before)) return { next: before, fetched: ["summary"] };
  const { next, fetched } = await readAgain(ask, () => before, summary);
  return { next, fetched: ["summary", ...fetched] };
}

const time = (iso: string | null | undefined) => {
  const t = iso ? Date.parse(iso) : Number.NaN;
  return Number.isNaN(t) ? 0 : t;
};

/**
 * The rooms' own reading (`Book`), served from the notebook as last read:
 * the same shapes the older interface's answers become, so every room reads
 * one way. A search still asks the engine (the notebook has none).
 */
export function bookOfNotebook(
  life: BookLife,
  all: NotebookMemories,
  ask: Ask,
): Book {
  const searching = bookOf(ask);
  const facts = () => ({
    ...life.memory,
    states: life.memory.states,
  });
  return {
    async facts() {
      return facts();
    },
    async memories(page) {
      // Oldest first, as the engine lists them.
      const held = all.memories.filter((m) =>
        page.state ? m.state === page.state : m.state !== "archived",
      );
      return {
        memories: held.slice(page.offset, page.offset + page.limit),
        facts: facts(),
      };
    },
    search: searching.search,
    async journal(last) {
      return [...life.journal]
        .sort((a, b) => time(b.at) - time(a.at))
        .slice(0, last);
    },
    async notes() {
      return [...life.notes].sort((a, b) => time(b.at) - time(a.at));
    },
  };
}

/** The old reader's three sections, from the notebook instead: on a newer
 *  Mnemos the old reader is never used. */
export function readerOfNotebook(
  life: BookLife,
  all: NotebookMemories,
): Reader {
  const sections: Record<string, ViewItem[]> = {
    standing: all.memories
      .filter((m) => m.standing && m.state !== "archived")
      .map((m) => ({
        text: m.content,
        clipped: false,
        at: m.born ?? undefined,
      })),
    beliefs: life.beliefs.map((b) => ({
      text: b.text,
      clipped: false,
      at: b.born ?? undefined,
      confidence: b.confidence,
    })),
    handoffs: life.handoffs.map((h) => ({
      text: h.text,
      clipped: false,
      at: h.at ?? undefined,
    })),
  };
  const counts: ViewCounts = {
    memories: life.memory.states,
    notes: {
      all: life.notes.length,
      unread: life.notes.filter((n) => n.author === "agent" && !n.read).length,
    },
    standing: sections.standing?.length ?? 0,
    journal: life.journal.length,
    handoffs: life.handoffs.length,
    beliefs: life.beliefs.length,
  };
  return {
    kind: "ready",
    read: async (section) => sections[section] ?? [],
    counts: async () => counts,
  };
}
