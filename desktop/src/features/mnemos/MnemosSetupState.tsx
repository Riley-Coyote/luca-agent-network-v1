import * as React from "react";
import { Check, Copy } from "lucide-react";

import { writeTextToClipboard } from "@/shared/lib/clipboard";
import { Button } from "@/shared/ui/button";

/** Verified install command from Mnemos's README and pyproject.toml. */
export const MNEMOS_INSTALL_COMMAND =
  'pip install "mnemos-continuity[mcp,embeddings]"';

/** Optional follow-up that downloads the local embedding model once. */
export const MNEMOS_EMBEDDINGS_COMMAND = "mnemos embeddings download";

/** Command that lists installed tools and prints or writes their setup. */
export const MNEMOS_CONNECT_COMMAND = "mnemos connect";

export const MNEMOS_SETUP_COPY = {
  missing: {
    title: "Mnemos isn’t on this Mac.",
    summary:
      "Mnemos gives each agent persistent continuity, a journal in its own words, and optional quiet hours — kept locally in one file on this Mac across engines.",
    instruction:
      "Install it in Terminal (requires Python 3.10 or newer), then check again.",
    copyLabel: "Copy",
    copiedLabel: "Copied",
    copyFailed: "Couldn’t copy — select the command above to copy it.",
    checkLabel: "Check again",
    checkingLabel: "Checking…",
  },
  noMinds: {
    title: "Mnemos is installed, but it doesn’t keep a memory on this Mac yet.",
    checkLabel: "Check again",
    checkingLabel: "Checking…",
  },
} as const;

export type CopyStatus = "idle" | "copied" | "failed";

/** How long the inline "Copied" state stays visible before resetting. */
export const COPY_FEEDBACK_MS = 2000;

/** Attempt to copy `command` via `write`, returning the resulting inline state. */
export async function copyCommand(
  command: string,
  write: (text: string) => Promise<void> = writeTextToClipboard,
): Promise<Exclude<CopyStatus, "idle">> {
  try {
    await write(command);
    return "copied";
  } catch {
    return "failed";
  }
}

/**
 * Calm guided setup shown when Mnemos isn't installed on this Mac yet,
 * replacing the dead-end single line with a copyable install command and
 * an in-place re-check.
 */
export function MnemosMissingState({
  onCheckAgain,
  writeClipboard = writeTextToClipboard,
}: {
  onCheckAgain: () => Promise<void>;
  writeClipboard?: (text: string) => Promise<void>;
}) {
  const [copyStatus, setCopyStatus] = React.useState<CopyStatus>("idle");
  const [checking, setChecking] = React.useState(false);
  const resetTimer = React.useRef<number | null>(null);
  const mounted = React.useRef(true);

  React.useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      if (resetTimer.current !== null) {
        window.clearTimeout(resetTimer.current);
      }
    };
  }, []);

  const handleCopy = async () => {
    if (resetTimer.current !== null) {
      window.clearTimeout(resetTimer.current);
      resetTimer.current = null;
    }
    const next = await copyCommand(MNEMOS_INSTALL_COMMAND, writeClipboard);
    if (!mounted.current) return;
    setCopyStatus(next);
    if (next === "copied") {
      resetTimer.current = window.setTimeout(() => {
        if (mounted.current) setCopyStatus("idle");
        resetTimer.current = null;
      }, COPY_FEEDBACK_MS);
    }
  };

  const handleCheck = async () => {
    if (checking) return;
    setChecking(true);
    try {
      await onCheckAgain();
    } finally {
      if (mounted.current) setChecking(false);
    }
  };

  const copy = MNEMOS_SETUP_COPY.missing;
  const copied = copyStatus === "copied";

  return (
    <section
      aria-label="Set up Mnemos"
      className="luca-mnemos-plate luca-mnemos-setup"
      data-testid="mnemos-state-missing"
    >
      <div className="luca-mnemos-setup-head">
        <p className="luca-mnemos-setup-title text-sm">{copy.title}</p>
        <p className="luca-mnemos-setup-body text-sm">{copy.summary}</p>
      </div>
      <div className="luca-mnemos-setup-step">
        <p className="luca-mnemos-setup-note text-xs">{copy.instruction}</p>
        <div className="luca-mnemos-setup-command">
          <code
            className="luca-mnemos-setup-code font-mono text-xs"
            data-testid="mnemos-install-command"
          >
            {MNEMOS_INSTALL_COMMAND}
          </code>
          <Button
            aria-label={
              copied ? "Install command copied" : "Copy install command"
            }
            data-copied={copied ? "true" : undefined}
            data-testid="mnemos-install-copy"
            onClick={() => void handleCopy()}
            size="quiet-row"
            type="button"
            variant="quiet"
          >
            {copied ? <Check aria-hidden /> : <Copy aria-hidden />}
            {copied ? copy.copiedLabel : copy.copyLabel}
          </Button>
        </div>
        <p className="luca-mnemos-setup-note text-2xs">
          For local meaning search, run{" "}
          <code className="font-mono">{MNEMOS_EMBEDDINGS_COMMAND}</code> once
          after installing.
        </p>
      </div>
      <div className="luca-mnemos-setup-foot">
        <Button
          aria-busy={checking || undefined}
          data-testid="mnemos-check-again"
          disabled={checking}
          onClick={() => void handleCheck()}
          size="quiet"
          type="button"
          variant="quiet"
        >
          {checking ? copy.checkingLabel : copy.checkLabel}
        </Button>
        <span
          aria-live="polite"
          className={
            copyStatus === "failed"
              ? "luca-mnemos-setup-status text-xs"
              : "sr-only"
          }
        >
          {copyStatus === "copied"
            ? "Install command copied."
            : copyStatus === "failed"
              ? copy.copyFailed
              : ""}
        </span>
      </div>
    </section>
  );
}

/**
 * Calm empty state when Mnemos is installed on this Mac, before any mind has
 * stored a memory yet.
 */
export function MnemosNoMindsState({
  onCheckAgain,
}: {
  onCheckAgain: () => Promise<void>;
}) {
  const [checking, setChecking] = React.useState(false);
  const mounted = React.useRef(true);

  React.useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  const handleCheck = async () => {
    if (checking) return;
    setChecking(true);
    try {
      await onCheckAgain();
    } finally {
      if (mounted.current) setChecking(false);
    }
  };

  const copy = MNEMOS_SETUP_COPY.noMinds;

  return (
    <div
      className="luca-mnemos-setup-empty"
      data-testid="mnemos-state-no-minds"
    >
      <p className="luca-mnemos-setup-body text-sm">{copy.title}</p>
      <p className="luca-mnemos-setup-note text-xs">
        A memory starts once you connect a tool with{" "}
        <code className="font-mono">{MNEMOS_CONNECT_COMMAND}</code> and keep
        something in a session, or when you link one from an agent’s Mnemos
        page.
      </p>
      <div className="luca-mnemos-setup-foot">
        <Button
          aria-busy={checking || undefined}
          data-testid="mnemos-check-again"
          disabled={checking}
          onClick={() => void handleCheck()}
          size="quiet"
          type="button"
          variant="quiet"
        >
          {checking ? copy.checkingLabel : copy.checkLabel}
        </Button>
      </div>
    </div>
  );
}
