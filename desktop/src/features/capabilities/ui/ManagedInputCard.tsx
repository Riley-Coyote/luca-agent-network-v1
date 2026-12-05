import * as React from "react";
import { MessageCircle } from "lucide-react";
import { toast } from "sonner";
import {
  PlaceAskRow,
  PlaceQuietButton,
} from "@/app/shell/placeRails/PlaceAskRow";
import { AskedAtNote } from "@/features/capabilities/ui/WaitingWords";
import { useShellFrameEnabled } from "@/shared/features/useShellFrameEnabled";
import { cn } from "@/shared/lib/cn";
import { Button } from "@/shared/ui/button";
import {
  resolveManagedInput,
  type ManagedInputValue,
  type PendingManagedInput,
} from "@/shared/api/managedInputs";

/** Native questions reuse the existing approval surface without granting
 *  access. Under the frame, the one drawing every ask has (SHELL_BUILD.md
 *  WP-16, Decided 2): Needs you's row, its form opened under it on request,
 *  as one item (`li`) of the room's one list of asks (WP-23,
 *  ChannelPane.tsx). */
export function ManagedInputCard({
  pending,
  compact = false,
  summary,
}: {
  pending: PendingManagedInput;
  compact?: boolean;
  /** Who asks, in the ask's words ("Luca asks"); drawn under the frame. */
  summary?: string;
}) {
  const shellFrame = useShellFrameEnabled();
  if (shellFrame)
    return (
      <QuestionAsk
        common={{
          "data-pending-id": pending.pendingId,
          "data-testid": "managed-input-card",
        }}
        pending={pending}
        summary={summary ?? "Asks you"}
      />
    );
  return (
    <ManagedInputForm
      key={pending.pendingId}
      pending={pending}
      compact={compact}
      framed={false}
    />
  );
}

/** What a question's row carries besides its ask (ManagedAsks.tsx,
 *  `AskCommon`): the attributes its list finds it by, and in a list its time
 *  and its open. */
type QuestionCommon = {
  "data-testid": string;
  /** Who asks, on a page\'s plate (WP-33, Decided 6). */
  face?: React.ReactNode;
  note?: React.ReactNode;
  onOpen?: () => void;
  openTestId?: string;
} & { [attribute: `data-${string}`]: string };

/** A question, as one ask row (PlaceAskRow): with one choice field, its
 *  choices then Send and Skip; otherwise Answer, which opens the form under
 *  the row. The same in Needs you, a mind's Notebook and the conversation. */
export function QuestionAsk({
  common,
  pending,
  summary,
}: {
  common: QuestionCommon;
  pending: PendingManagedInput;
  summary: string;
}) {
  const [busy, setBusy] = React.useState(false);
  const [open, setOpen] = React.useState(false);
  const [choice, setChoice] = React.useState<string | null>(null);
  const fields = pending.request.fields;
  const only =
    fields.length === 1 && fields[0].kind === "single" ? fields[0] : null;
  const send = async (action: "answered" | "declined") => {
    setBusy(true);
    try {
      await resolveManagedInput(
        pending.pendingId,
        action,
        action === "answered" && only && choice ? { [only.key]: choice } : {},
      );
    } catch (error) {
      toast.error(
        error instanceof Error
          ? error.message
          : "This question is no longer waiting.",
      );
      setBusy(false);
    }
  };
  return (
    <PlaceAskRow
      {...common}
      answers={
        only ? (
          <>
            <fieldset aria-label={only.label} className="luca-ask-choices">
              {only.options.map((option) => (
                <PlaceQuietButton
                  disabled={busy}
                  key={option.value}
                  onClick={() => setChoice(option.value)}
                  pressed={choice === option.value}
                  title={option.description ?? undefined}
                >
                  {option.label}
                </PlaceQuietButton>
              ))}
            </fieldset>
            <PlaceQuietButton
              data-testid="needs-you-question-send"
              disabled={busy || !choice}
              onClick={() => void send("answered")}
            >
              Send
            </PlaceQuietButton>
            <PlaceQuietButton
              data-testid="needs-you-question-skip"
              disabled={busy}
              onClick={() => void send("declined")}
            >
              Skip
            </PlaceQuietButton>
          </>
        ) : (
          <PlaceQuietButton
            aria-expanded={open}
            data-testid="needs-you-question-answer"
            onClick={() => setOpen((value) => !value)}
          >
            {open ? "Close" : "Answer"}
          </PlaceQuietButton>
        )
      }
      openLabel={`${pending.request.message}, ${summary}. Open the conversation`}
      panel={
        !only && open ? (
          <ManagedInputForm
            compact
            framed
            key={pending.pendingId}
            pending={pending}
          />
        ) : null
      }
      summary={
        <>
          {summary}
          {/* In its own conversation the card says when it was asked; in a
              list, the note says how long it has waited (WP-82). */}
          {common.onOpen ? null : <AskedAtNote askedAtMs={pending.askedAtMs} />}
        </>
      }
      title={pending.request.message}
    />
  );
}

function ManagedInputForm({
  pending,
  compact,
  framed,
}: {
  pending: PendingManagedInput;
  compact: boolean;
  /** Opened under its ask's row: the row says the question, the form lies on
   *  a tint, and its answers are the ask's quiet ones. */
  framed: boolean;
}) {
  const [answers, setAnswers] = React.useState<
    Record<string, ManagedInputValue>
  >({});
  const [busy, setBusy] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);
  const inFlight = React.useRef(false);
  const submit = async (action: "answered" | "declined" | "cancelled") => {
    if (inFlight.current) return;
    if (action === "answered") {
      const missing = pending.request.fields.find((field) => {
        const value = answers[field.key];
        return (
          field.required &&
          (Array.isArray(value)
            ? value.length === 0
            : typeof value !== "string" || value.trim().length === 0)
        );
      });
      if (missing) {
        setError(`Answer “${missing.label}” before sending.`);
        return;
      }
      const tooLong = pending.request.fields.some((field) => {
        const value = answers[field.key];
        return (
          field.kind === "text" &&
          typeof value === "string" &&
          new TextEncoder().encode(value).length > 4096
        );
      });
      if (tooLong) {
        setError("A text answer is too long. Shorten it before sending.");
        return;
      }
    }
    inFlight.current = true;
    setBusy(true);
    setError(null);
    try {
      await resolveManagedInput(
        pending.pendingId,
        action,
        action === "answered" ? answers : {},
      );
      setAnswers({});
      toast(
        action === "answered"
          ? "Response sent to the agent"
          : "Question skipped",
      );
    } catch (cause) {
      inFlight.current = false;
      setError(
        cause instanceof Error
          ? cause.message
          : typeof cause === "string"
            ? cause
            : "This question is no longer waiting.",
      );
      setBusy(false);
    }
  };
  return (
    <section
      aria-label="Agent question required"
      className={
        framed
          ? "luca-ask-form text-card-foreground"
          : "min-w-0 max-w-full border border-border bg-card text-card-foreground shadow-sm"
      }
      data-testid={framed ? "managed-input-form" : "managed-input-card"}
      aria-busy={busy}
    >
      <form
        className={compact ? "p-3" : "p-4"}
        onSubmit={(event) => {
          event.preventDefault();
          void submit("answered");
        }}
      >
        {framed ? null : (
          <div className="flex items-start gap-3">
            <MessageCircle
              aria-hidden
              className="mt-0.5 size-4 shrink-0 text-muted-foreground"
            />
            <div className="min-w-0 flex-1">
              <p className="text-sm font-medium">The agent has a question</p>
              <p className="mt-1 whitespace-pre-wrap wrap-anywhere text-sm leading-5 text-muted-foreground">
                {pending.request.message}
              </p>
            </div>
          </div>
        )}
        <div className={cn("grid gap-3", !framed && "mt-3")}>
          {pending.request.fields.map((field) => (
            <fieldset className="min-w-0" disabled={busy} key={field.key}>
              <legend className="max-w-full wrap-anywhere text-sm font-medium">
                {field.label}
                {field.required ? " *" : ""}
              </legend>
              {field.description ? (
                <p className="mt-1 whitespace-pre-wrap wrap-anywhere text-xs text-muted-foreground">
                  {field.description}
                </p>
              ) : null}
              {field.kind === "text" ? (
                <input
                  aria-label={field.label}
                  className="mt-2 w-full min-w-0 rounded-md border border-input bg-transparent px-3 py-2 text-sm"
                  maxLength={4096}
                  required={field.required}
                  type="text"
                  value={
                    typeof answers[field.key] === "string"
                      ? (answers[field.key] as string)
                      : ""
                  }
                  onChange={(event) =>
                    setAnswers((current) => ({
                      ...current,
                      [field.key]: event.target.value,
                    }))
                  }
                />
              ) : (
                <div className="mt-2 grid gap-2">
                  {field.options.map((option) => {
                    const value = answers[field.key];
                    const selected =
                      field.kind === "single"
                        ? value === option.value
                        : Array.isArray(value) && value.includes(option.value);
                    return (
                      <label
                        className="flex min-w-0 cursor-pointer items-start gap-2 text-sm"
                        key={option.value}
                      >
                        <input
                          className="mt-0.5 shrink-0"
                          checked={selected}
                          name={`${pending.pendingId}-${field.key}`}
                          type={field.kind === "single" ? "radio" : "checkbox"}
                          required={field.required && field.kind === "single"}
                          onChange={() =>
                            setAnswers((current) => {
                              if (field.kind === "single")
                                return {
                                  ...current,
                                  [field.key]: option.value,
                                };
                              const values = Array.isArray(current[field.key])
                                ? (current[field.key] as string[])
                                : [];
                              return {
                                ...current,
                                [field.key]: selected
                                  ? values.filter((v) => v !== option.value)
                                  : [...values, option.value],
                              };
                            })
                          }
                        />
                        <span className="min-w-0 wrap-anywhere">
                          {option.label}
                          {option.description ? (
                            <span className="mt-0.5 block text-xs text-muted-foreground">
                              {option.description}
                            </span>
                          ) : null}
                        </span>
                      </label>
                    );
                  })}
                </div>
              )}
            </fieldset>
          ))}
        </div>
        <p className="mt-3 text-xs text-muted-foreground">
          This sends an answer only. It does not approve tools or change access.
        </p>
        {error ? (
          <p
            className="mt-2 wrap-anywhere text-sm text-destructive"
            role="alert"
          >
            {error}
          </p>
        ) : null}
        {framed ? (
          <div className="mt-3 flex flex-wrap items-center gap-1.5">
            <PlaceQuietButton disabled={busy} type="submit">
              {busy ? "Sending…" : "Send"}
            </PlaceQuietButton>
            <PlaceQuietButton
              disabled={busy}
              onClick={() => void submit("declined")}
            >
              Skip
            </PlaceQuietButton>
          </div>
        ) : (
          <div className="mt-3 flex flex-wrap items-center justify-end gap-2">
            <Button
              disabled={busy}
              onClick={() => void submit("declined")}
              size="sm"
              type="button"
              variant="ghost"
            >
              Skip
            </Button>
            <Button disabled={busy} size="sm" type="submit">
              {busy ? "Sending…" : "Send answer"}
            </Button>
          </div>
        )}
      </form>
    </section>
  );
}
