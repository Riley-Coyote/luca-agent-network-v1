import * as React from "react";
import { Folder, Hash, UserRound } from "lucide-react";

import { HarnessFace } from "@/app/shell/placeRails/placeFaces";
import { useCanonicalLucaPubkey } from "@/features/luca/canonicalLucaResident";
import { AgentDendrite } from "@/shared/ui/dendrite/AgentDendrite";
import type {
  HomeBaseAction,
  HomeBaseDrawing,
  HomeBaseFixture,
} from "./homeBaseFixture";
import { type HomeBaseMark, homeBaseDrewOn } from "./homeBaseModel";
import { HomeBaseTop } from "./HomeBaseTop";
import "./homeBase.css";

/** The words of the bar at the bottom while the study's sample is drawn. */
export const HOME_BASE_BAR_HINT = "Park a thought, or ask Luca…";

/**
 * A row's face, as the rail draws it: one 18 column, 10 to the words. An
 * agent wears its own dendrite: the rail's component at the rail's size, given
 * the agent's key as the rail gives it (Luca's is the app's own key for Luca;
 * with no Luca known yet, the face stays empty). In the rail's choir, so one
 * mark on screen regrows at a time. An app wears its maker's mark; a project
 * and a room the rail's line drawings; a person the app's own drawing of a
 * person (ProfileAvatar's, for one with no picture).
 */
export function Face({ mark }: { mark?: HomeBaseMark }) {
  const lucaKey = useCanonicalLucaPubkey();
  const key =
    mark?.kind === "luca" ? lucaKey : mark?.kind === "agent" ? mark.key : null;
  return (
    <span
      aria-hidden
      className="pf-home-base-face"
      data-agent-key={key ?? undefined}
      data-face={mark?.kind ?? "none"}
    >
      {key ? <AgentDendrite group="rail" residentKey={key} size={18} /> : null}
      {mark?.kind === "app" ? (
        <HarnessFace runtimeId={mark.runtimeId} size={16} />
      ) : null}
      {mark?.kind === "icon" ? (
        mark.icon === "project" ? (
          <Folder size={15} />
        ) : mark.icon === "person" ? (
          <UserRound size={15} />
        ) : (
          <Hash size={15} />
        )
      ) : null}
    </span>
  );
}

/** A quiet word that acts: the second ink, the label step. The study draws
 *  it; nothing happens yet. */
function Quiet({ action }: { action: HomeBaseAction }) {
  return (
    <button
      aria-label={action.name}
      className="pf-home-base-quiet"
      type="button"
    >
      {action.word}
    </button>
  );
}

/** A section: its label in the rail's style, its rows, then what follows
 *  them (Earlier, how many more, a line that could not be loaded). */
export function Section({
  aside,
  children,
  label,
  list,
  more,
  part,
}: {
  aside?: string;
  children: React.ReactNode;
  label: string;
  /** The list's own attributes, for a list that hands focus on. */
  list?: React.ComponentProps<"ul">;
  more?: React.ReactNode;
  /** Which part of Home this is, for focus to find it (HomeBaseLive.tsx). */
  part?: string;
}) {
  const id = React.useId();
  return (
    <section
      aria-labelledby={id}
      className="pf-home-base-section"
      data-part={part}
    >
      <h2 className="pf-home-base-label type-eyebrow" id={id}>
        {label}
        {aside ? (
          <>
            {" "}
            <span>{aside}</span>
          </>
        ) : null}
      </h2>
      {/* A section that only says something could not be loaded has no
          list to show. */}
      {React.Children.count(children) > 0 ? (
        <ul {...list}>{children}</ul>
      ) : null}
      {more}
    </section>
  );
}

/**
 * A calm day's drawing (WP-67): a sheet laid on the ground, and under it who
 * drew it and when, with a quiet Open where the times sit (it does nothing in
 * the study). Its place is held at its own proportions before it loads. With
 * no name or no real day, it is not shown.
 */
function Drawing({ drawing, now }: { drawing: HomeBaseDrawing; now: number }) {
  const line = homeBaseDrewOn(drawing.by, drawing.when, now);
  if (!line) return null;
  const by = drawing.by.trim();
  return (
    <figure
      className="pf-home-base-drawing"
      style={
        {
          "--home-base-sheet-ratio": drawing.width / drawing.height,
        } as React.CSSProperties
      }
    >
      <img
        alt={`A drawing by ${by}.`}
        height={drawing.height}
        src={drawing.src}
        width={drawing.width}
      />
      <figcaption>
        <span>{line}</span>
        <Quiet action={{ word: "Open", name: `Open ${by}’s drawing` }} />
      </figcaption>
    </figure>
  );
}

/**
 * Home as the home base (WP-64), the design study's sample: the person's
 * waking-up page, one column in a fixed order. What is waiting on you, where
 * you left off, what happened while you were gone; a section with nothing in
 * it is not drawn. Fixture content, but for Now, which is the person's own
 * (WP-67); it calls nothing. Drawn only in the test build, for stills (WP-66).
 */
export function HomeBaseStudy({
  fixture,
  now,
  nowKey,
}: {
  fixture: HomeBaseFixture;
  now: number;
  nowKey: string | null;
}) {
  return (
    <div
      className="pf-home-base"
      data-state={fixture.state}
      data-testid="home-base"
    >
      <HomeBaseTop
        day={
          <>
            {fixture.date} <span>·</span> {fixture.weather}
          </>
        }
        nowKey={nowKey}
        standfirst={
          <>
            {fixture.greeting}{" "}
            <span className="pf-home-base-sentence">{fixture.read}</span>
          </>
        }
      />
      {fixture.drawing ? <Drawing drawing={fixture.drawing} now={now} /> : null}
      {fixture.waiting.length > 0 ? (
        <Section label="Waiting on you">
          {fixture.waiting.map((item) => (
            <li
              className="pf-home-base-row"
              data-ask=""
              data-wrap=""
              key={item.id}
            >
              <button
                aria-label={`${item.who}: ${item.ask}`}
                className="pf-home-base-open"
                type="button"
              >
                <Face mark={item.mark} />
                <span className="pf-home-base-words">
                  <span className="pf-home-base-lead">{item.who}</span>
                  <span className="pf-home-base-rest">{item.ask}</span>
                </span>
              </button>
              <span className="pf-home-base-actions">
                {item.actions.map((action, index) => (
                  <button
                    aria-label={action.name}
                    className={
                      index === 0 ? "pf-home-action-button" : "pf-home-base-act"
                    }
                    key={action.word}
                    type="button"
                  >
                    {action.word}
                  </button>
                ))}
              </span>
            </li>
          ))}
        </Section>
      ) : null}
      {fixture.leftOff.length > 0 ? (
        <Section
          label="Where you left off"
          more={
            <button
              aria-label="Earlier places you left off"
              className="pf-home-base-quiet pf-home-base-more"
              type="button"
            >
              Earlier
            </button>
          }
        >
          {fixture.leftOff.map((item) => (
            <li className="pf-home-base-row" key={item.id}>
              <button
                aria-label={`Pick up ${item.thing}${item.what ? `, ${item.what}` : ""}, in ${item.who}, ${item.when}`}
                className="pf-home-base-open"
                type="button"
              >
                <Face mark={item.mark} />
                <span className="pf-home-base-words">
                  <span className="pf-home-base-lead">{item.thing}</span>
                  {item.what ? (
                    <span className="pf-home-base-rest">{item.what}</span>
                  ) : null}
                </span>
                <span className="pf-home-base-pickup">Pick up</span>
                <span className="pf-home-base-time">{item.when}</span>
              </button>
            </li>
          ))}
        </Section>
      ) : null}
      {fixture.away && fixture.away.items.length > 0 ? (
        <Section aside={fixture.away.since} label="While you were away">
          {fixture.away.items.map((item) => (
            <li
              className="pf-home-base-row"
              data-sentence=""
              data-wrap=""
              key={item.id}
            >
              <button className="pf-home-base-open" type="button">
                {/* A sentence that begins with its agent's name: no mark,
                    its words on the column's words edge, as Parked's. */}
                <Face />
                <span className="pf-home-base-words">
                  <span className="pf-home-base-lead">{item.who}</span>{" "}
                  <span className="pf-home-base-rest">{item.rest}</span>
                </span>
              </button>
              {item.action ? (
                <span className="pf-home-base-actions">
                  <Quiet action={item.action} />
                </span>
              ) : null}
            </li>
          ))}
        </Section>
      ) : null}
      {fixture.motion.length > 0 ? (
        <Section label="In motion">
          {fixture.motion.map((item) => (
            <li className="pf-home-base-row" key={item.id}>
              <button
                aria-label={`${item.what}, in ${item.who}, ${item.elapsed}`}
                className="pf-home-base-open"
                type="button"
              >
                <Face mark={item.mark} />
                <span className="pf-home-base-words">
                  <span className="pf-home-base-lead">{item.what}</span>
                </span>
                <span className="pf-home-base-time">{item.elapsed}</span>
              </button>
              <span className="pf-home-base-actions">
                <Quiet action={item.stop} />
              </span>
            </li>
          ))}
        </Section>
      ) : null}
      {fixture.parked.length > 0 ? (
        <Section label="Parked">
          {fixture.parked.map((item) => (
            <li className="pf-home-base-row" key={item.id}>
              <button className="pf-home-base-open" type="button">
                <Face />
                {/* A thought set down for later, in the second ink: it is
                    not waiting on anyone. */}
                <span className="pf-home-base-words">{item.thought}</span>
              </button>
            </li>
          ))}
        </Section>
      ) : null}
      <p className="pf-home-base-mac">{fixture.onThisMac}</p>
    </div>
  );
}
