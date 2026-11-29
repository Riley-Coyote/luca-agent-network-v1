import * as React from "react";

import { HarnessFace } from "@/app/shell/placeRails/placeFaces";
import { useCanonicalLucaPubkey } from "@/features/luca/canonicalLucaResident";
import { AgentDendrite } from "@/shared/ui/dendrite/AgentDendrite";
import {
  homeBaseFixture,
  type HomeBaseAction,
  type HomeBaseMark,
} from "./homeBaseFixture";
import "./homeBase.css";

/** The words of the bar at the bottom while the study is drawn. */
export const HOME_BASE_BAR_HINT = "Park a thought, or ask Luca…";

/**
 * A row's face, as the rail draws it: one 18 column, 10 to the words. An
 * agent wears its own dendrite: the rail's component at the rail's size, given
 * the agent's key as the rail gives it (Luca's is the app's own key for Luca;
 * with no Luca known yet, the face stays empty). In the rail's choir, so one
 * mark on screen regrows at a time. An app wears its maker's mark.
 */
function Face({ mark }: { mark?: HomeBaseMark }) {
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

function Section({
  aside,
  children,
  label,
  more,
}: {
  aside?: string;
  children: React.ReactNode;
  label: string;
  more?: React.ReactNode;
}) {
  const id = React.useId();
  return (
    <section aria-labelledby={id} className="pf-home-base-section">
      <h2 className="pf-home-base-label type-eyebrow" id={id}>
        {label}
        {aside ? (
          <>
            {" "}
            <span>{aside}</span>
          </>
        ) : null}
      </h2>
      <ul>{children}</ul>
      {more}
    </section>
  );
}

/**
 * Home as the home base (WP-64), a design study shown only under the
 * `home-base` preview override: the person's waking-up page, one column in a
 * fixed order. What is waiting on you, where you left off, what happened
 * while you were gone; a section with nothing in it is not drawn. Fixture
 * content only: it reads nothing from the app and calls nothing.
 */
export function HomeBase() {
  const fixture = homeBaseFixture();
  const nowId = React.useId();
  return (
    <div
      className="pf-home-base"
      data-state={fixture.state}
      data-testid="home-base"
    >
      <header className="pf-home-base-head">
        {/* Home's own date line (dashboard.css), in the faint ink. */}
        <p className="pf-home-eyebrow pf-home-base-day">
          {fixture.date} <span>·</span> {fixture.weather}
        </p>
        <h1>{fixture.greeting}</h1>
        <p className="pf-home-base-read">{fixture.read}</p>
      </header>
      <section aria-labelledby={nowId} className="pf-home-base-now">
        <h2 className="type-eyebrow" id={nowId}>
          Now
        </h2>
        <p>{fixture.now}</p>
        <Quiet
          action={{ word: "Change", name: "Change what you’re doing now" }}
        />
      </section>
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
              className="pf-home-base-quiet pf-home-base-earlier"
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
