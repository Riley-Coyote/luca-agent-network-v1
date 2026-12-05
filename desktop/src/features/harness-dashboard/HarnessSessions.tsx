import * as React from "react";
import {
  ChevronDown,
  ChevronRight,
  Folder,
  Info,
  RefreshCw,
  Search,
} from "lucide-react";

import { FollowedTag } from "@/features/capabilities/ui/FollowedTag";
import { Popover, PopoverContent, PopoverTrigger } from "@/shared/ui/popover";
import { harnessTimeLabel, isHarnessRowOpen, type HarnessRow } from "./model";

const GROUPS = ["Open now", "Earlier", "Automated runs"] as const;
type HarnessGroup = (typeof GROUPS)[number];

function groupOf(row: HarnessRow): HarnessGroup {
  return row.automated
    ? "Automated runs"
    : isHarnessRowOpen(row)
      ? "Open now"
      : "Earlier";
}

function SessionRow({
  row,
  group,
  selected,
  onSelect,
}: {
  row: HarnessRow;
  group: HarnessGroup;
  selected: boolean;
  onSelect: (id: string) => void;
}) {
  // The heading already says it; a row's word says only what it adds.
  const word = row.word === group ? null : row.word;
  return (
    <button
      className="hws-session-row"
      type="button"
      onClick={() => onSelect(row.id)}
      aria-current={selected ? "true" : undefined}
    >
      <span className="hws-session-title">{row.title}</span>
      <span className="hws-session-meta">
        {row.titled ? (
          <span className="hws-session-project">{row.workspace}</span>
        ) : null}
        <span title={row.updatedAt ?? undefined}>
          {harnessTimeLabel(row.updatedAt)}
        </span>
        {word && row.words ? (
          // A session's state: the one tag every place draws (WP-80).
          <FollowedTag
            form="short"
            className="hws-session-word"
            testId="harness-session-word"
            words={row.words}
          />
        ) : word ? (
          <span className="hws-session-word" data-state={row.state}>
            {word}
          </span>
        ) : null}
      </span>
    </button>
  );
}

export function HarnessSessions({
  name,
  rows,
  selectedId,
  loading,
  error,
  notice,
  automatedCount,
  unread,
  canStart,
  onSelect,
  onStart,
  onRefresh,
}: {
  name: string;
  rows: readonly HarnessRow[];
  selectedId: string | null;
  loading: boolean;
  error: string | null;
  /** Why the list is empty, when it could not be read at all. */
  notice: string | null;
  /** Automated runs that exist beyond the ones listed. */
  automatedCount: number;
  /** The native list was not read (failed or never answered): say so. */
  unread: boolean;
  canStart: boolean;
  onSelect: (id: string) => void;
  onStart: () => void;
  onRefresh: () => void;
}) {
  const [query, setQuery] = React.useState("");
  const [filter, setFilter] = React.useState("All sessions");
  const [automatedOpen, setAutomatedOpen] = React.useState(false);
  const matches = rows.filter(
    (row) =>
      (filter === "All sessions" || isHarnessRowOpen(row)) &&
      `${row.title} ${row.workspace}`
        .toLocaleLowerCase()
        .includes(query.toLocaleLowerCase()),
  );
  return (
    <aside className="hws-catalogue" aria-label="Sessions" aria-busy={loading}>
      <div className="hws-search">
        <Search size={15} aria-hidden />
        <input
          aria-label="Find a session"
          placeholder="Find a session…"
          value={query}
          onChange={(event) => setQuery(event.target.value)}
        />
      </div>
      <div className="hws-list-head">
        <label className="hws-filter">
          <span className="sr-only">Filter sessions</span>
          <select
            value={filter}
            onChange={(event) => setFilter(event.target.value)}
          >
            <option>All sessions</option>
            <option>Open now</option>
          </select>
          <ChevronDown size={12} aria-hidden />
        </label>
        <button
          type="button"
          className="hws-refresh"
          onClick={onRefresh}
          disabled={loading}
          aria-label="Refresh sessions"
        >
          <RefreshCw size={13} aria-hidden />
        </button>
      </div>
      <div className="hws-session-groups">
        {error && !rows.length ? (
          <div className="hws-empty-list" role="alert">
            <h2>Couldn’t read {name}’s sessions</h2>
            <p>{error}</p>
            <button type="button" onClick={onRefresh}>
              Try again
            </button>
          </div>
        ) : loading && !rows.length ? (
          <div className="hws-empty-list" role="status">
            <p>Reading sessions…</p>
          </div>
        ) : !rows.length ? (
          <div className="hws-empty-list">
            <Folder size={20} aria-hidden />
            <h2>No sessions yet</h2>
            <p>Start a task in a project. Its conversation stays here.</p>
            <button type="button" onClick={onStart} disabled={!canStart}>
              Start your first task
            </button>
          </div>
        ) : !matches.length ? (
          <div className="hws-empty-list">
            <h2>No matching sessions</h2>
            <p>Try a project name or a few words from the task.</p>
            <button
              type="button"
              onClick={() => {
                setQuery("");
                setFilter("All sessions");
              }}
            >
              Clear search
            </button>
          </div>
        ) : (
          GROUPS.map((group) => {
            const groupRows = matches.filter((row) => groupOf(row) === group);
            const automated = group === "Automated runs";
            const count =
              groupRows.length +
              (automated && !query && filter === "All sessions"
                ? automatedCount
                : 0);
            if (!count) return null;
            // While a search is on, every group with a match is open.
            const searching = query.trim().length > 0;
            const rowsShown = !automated || automatedOpen || searching;
            return (
              <section key={group} aria-label={group}>
                <h2>
                  {automated ? (
                    <button
                      className="hws-group-toggle"
                      type="button"
                      aria-expanded={rowsShown}
                      onClick={() => setAutomatedOpen(!automatedOpen)}
                    >
                      {rowsShown ? (
                        <ChevronDown size={12} aria-hidden />
                      ) : (
                        <ChevronRight size={12} aria-hidden />
                      )}
                      {group}
                    </button>
                  ) : (
                    group
                  )}
                  <span>{count}</span>
                </h2>
                {rowsShown
                  ? groupRows.map((row) => (
                      <SessionRow
                        key={row.id}
                        row={row}
                        group={group}
                        selected={selectedId === row.id}
                        onSelect={onSelect}
                      />
                    ))
                  : null}
              </section>
            );
          })
        )}
      </div>
      <div className="hws-catalogue-foot">
        <div className="hws-foot-line">
          <span>On this Mac</span>
          <Popover>
            <PopoverTrigger asChild>
              <button
                className="hws-foot-info"
                type="button"
                aria-label="About this list"
              >
                <Info size={13} aria-hidden />
              </button>
            </PopoverTrigger>
            <PopoverContent
              align="start"
              side="top"
              className="hws-about-list w-64 p-3 text-xs leading-relaxed"
            >
              This list shows your latest 50 sessions on this Mac. Polyphonic
              reads their names and folders, not their conversations, until you
              open one. Sending a message or continuing a session always takes
              your own click.
            </PopoverContent>
          </Popover>
        </div>
        {error && rows.length ? (
          // The rows stay; the footer says why and offers the refresh again.
          // The error persists through a retry, so this is announced once.
          <div className="hws-foot-failure">
            <p role="alert">
              Couldn’t read {name}’s sessions.
              <span className="sr-only"> {error}</span>
            </p>
            <button type="button" onClick={onRefresh} disabled={loading}>
              Try again
            </button>
            <p className="hws-foot-reason" title={error} aria-hidden>
              {error}
            </p>
          </div>
        ) : unread ? (
          <p role="status">Couldn’t read {name}’s sessions.</p>
        ) : notice ? (
          <p>{notice}</p>
        ) : null}
      </div>
    </aside>
  );
}
