import { useQuery } from "@tanstack/react-query";
import { FolderOpen, ShieldCheck, X } from "lucide-react";
import * as React from "react";

import {
  pickRuntimeTaskFolder,
  type RuntimeTaskOperation,
  type RuntimeTaskOptions,
} from "@/shared/api/tauriRuntimeTasks";
import { listRuntimeConnectionStatus } from "@/shared/api/tauriMcp";
import { getResidentCapabilitySettings } from "@/shared/api/residentCapabilities";
import { PlaceQuietButton } from "@/app/shell/placeRails/PlaceAskRow";
import { useShellFrameEnabled } from "@/shared/features/useShellFrameEnabled";
import { Button } from "@/shared/ui/button";
import { sessionShownName } from "../lib/runtimeTaskHandoff";
import { SentMessagePreview } from "./SentMessagePreview";
import {
  hasExactRuntimeTaskTarget,
  isExistingRuntimeTask,
  putsWordsIntoSession,
  type RuntimeTaskTarget,
} from "@/features/capabilities/lib/runtimeTaskPresentation";

type RuntimeTarget = RuntimeTaskTarget;

function runtimeTargetLabel(target: RuntimeTarget) {
  return target === "codex" ? "Codex" : "Claude Code";
}

export type RuntimeTaskDraft = {
  /** Host-bound eligibility only; never inferred from the prompt. */
  canRememberPrivateAsk?: boolean;
  options?: RuntimeTaskOptions;
  conversationId: string;
  residentPubkey: string;
  residentName: string;
  runtimeFamily: RuntimeTarget;
  summary: string;
  prompt: string;
  /** For a send or a continue: the whole text as it will be sent, when the
   *  host gives it (`RuntimeTaskProposal.message`). */
  message?: string | null;
  workingFolder?: string | null;
  operation?: RuntimeTaskOperation;
  sourceId?: string | null;
  sessionId?: string | null;
  targetLabel?: string | null;
  targetWorkingFolder?: string | null;
};

export type RuntimeTaskConfirmationDetails = {
  useClaudeApi?: boolean;
  rememberAccess?: boolean;
  runtimeFamily: RuntimeTarget;
  workingFolder: string;
  permissionMode: "normal" | "full_access";
  operation?: RuntimeTaskOperation;
  sourceId?: string | null;
  sessionId?: string | null;
};

/** Explicit API access is narrow, and remembering never implies selecting it. */
export function privateAskAccessSelection(
  draft: RuntimeTaskDraft,
  useClaudeApi: boolean,
  rememberAccess: boolean,
): Partial<RuntimeTaskConfirmationDetails> {
  return draft.canRememberPrivateAsk === true && useClaudeApi
    ? {
        useClaudeApi: true,
        rememberAccess: rememberAccess === true,
        runtimeFamily: "claude_code",
        permissionMode: "normal",
        workingFolder: draft.targetWorkingFolder ?? "",
      }
    : {};
}

/** What the details under a face say now: the exact details a Run or Send
 *  on the face carries, and whether they can run. */
export type RuntimeTaskFacedChoice = {
  details: RuntimeTaskConfirmationDetails;
  ready: boolean;
};

export function RuntimeTaskConfirmationCard({
  askedByYou = false,
  draft,
  faced,
  onCancel,
  onConfirm,
  onConfirmed,
}: {
  /** Presentation only: the person made this draft on the page showing the
   *  card (an app page's Continue), so no resident is named as asking. It
   *  never reaches the draft or what is confirmed. */
  askedByYou?: boolean;
  draft: RuntimeTaskDraft;
  /** Opened as the details under an ask's face (WP-80b, Decided 3): no X and
   *  no answer of its own, since the face's buttons are the only answer. It
   *  reports what its pickers say now, and opens again on `initial`. */
  faced?: {
    initial?: RuntimeTaskConfirmationDetails | null;
    onChange: (choice: RuntimeTaskFacedChoice) => void;
  };
  onCancel: () => void;
  onConfirm: (details: RuntimeTaskConfirmationDetails) => Promise<unknown>;
  onConfirmed: () => void;
}) {
  // Under the frame its confirm is the ask's quiet answer: Talk stays the only
  // solid action on a screen (SHELL_BUILD.md WP-16, Decided 2).
  const shellFrame = useShellFrameEnabled();
  const apiDisclosureId = React.useId();
  const existingSession = isExistingRuntimeTask(draft.operation);
  // An untitled session reads as its folder, never the made-up label.
  const targetName = sessionShownName(
    draft.targetLabel,
    draft.targetWorkingFolder,
  );
  // Whoever asked for this card, by name; "them" when no name is in hand.
  const asker = draft.residentName.trim() || "them";
  const isSend = draft.operation === "send_message";
  // The words this ask puts into the session, drawn whole: always for a send
  // (its first line when an older host gave none), for a continue when the
  // host gave them (WP-89), never made up.
  const showsText =
    isSend || (putsWordsIntoSession(draft.operation) && draft.message != null);
  const operationLabel = isSend ? "Send" : "Continue";
  const runtimeQuery = useQuery({
    queryKey: ["runtime-task-targets"],
    queryFn: listRuntimeConnectionStatus,
    enabled: !existingSession,
    retry: false,
    staleTime: 10_000,
  });
  const capabilitySettingsQuery = useQuery({
    queryKey: ["resident-capability-settings"],
    queryFn: getResidentCapabilitySettings,
    enabled: !existingSession,
    retry: false,
    staleTime: 10_000,
  });
  const availableTargets = React.useMemo(
    () =>
      (runtimeQuery.data ?? []).filter(
        (runtime): runtime is typeof runtime & { runtimeId: RuntimeTarget } =>
          (runtime.runtimeId === "codex" ||
            runtime.runtimeId === "claude_code") &&
          runtime.readiness === "ready" &&
          runtime.authentication === "ready",
      ),
    [runtimeQuery.data],
  );
  // Opened again under a face, the pickers say what they said when closed.
  const initial = faced?.initial ?? null;
  const [selectedTarget, setTarget] = React.useState<RuntimeTarget>(
    initial?.runtimeFamily ?? draft.runtimeFamily,
  );
  const [selectedFolder, setWorkingFolder] = React.useState(
    initial?.workingFolder ?? draft.workingFolder ?? "",
  );
  const [useClaudeApi, setUseClaudeApi] = React.useState(
    initial?.useClaudeApi === true,
  );
  const [rememberAccess, setRememberAccess] = React.useState(
    initial?.rememberAccess === true,
  );
  const apiSelected = draft.canRememberPrivateAsk === true && useClaudeApi;
  const target = apiSelected
    ? "claude_code"
    : existingSession
      ? draft.runtimeFamily
      : selectedTarget;
  const workingFolder =
    apiSelected || existingSession
      ? (draft.targetWorkingFolder ?? "")
      : selectedFolder;
  const exactTargetReady = hasExactRuntimeTaskTarget(draft);
  const [permissionMode, setPermissionMode] = React.useState<
    "normal" | "full_access"
  >(initial?.permissionMode ?? "normal");
  const [isStarting, setIsStarting] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);
  const residentAccess = capabilitySettingsQuery.data
    ? (capabilitySettingsQuery.data.residentAccess[draft.residentPubkey] ??
      capabilitySettingsQuery.data.householdDefault)
    : null;
  const fullAccessEnabled = residentAccess === "full";

  React.useEffect(() => {
    if (!fullAccessEnabled && permissionMode === "full_access") {
      setPermissionMode("normal");
    }
  }, [fullAccessEnabled, permissionMode]);

  React.useEffect(() => {
    if (!existingSession && !selectedFolder && draft.workingFolder) {
      setWorkingFolder(draft.workingFolder);
    }
  }, [draft.workingFolder, existingSession, selectedFolder]);

  const targetReady = apiSelected
    ? Boolean(draft.targetWorkingFolder?.trim())
    : existingSession
      ? exactTargetReady
      : availableTargets.some((runtime) => runtime.runtimeId === target);

  const details: RuntimeTaskConfirmationDetails = {
    runtimeFamily: target,
    workingFolder,
    permissionMode: apiSelected || existingSession ? "normal" : permissionMode,
    ...(existingSession
      ? {
          operation: draft.operation,
          sourceId: draft.sourceId,
          sessionId: draft.sessionId,
        }
      : {}),
    ...privateAskAccessSelection(draft, apiSelected, rememberAccess),
  };
  const ready = targetReady && Boolean(workingFolder.trim());
  // Under a face, what the pickers say is the face's to send: told on every
  // change, as plain values so a re-render alone tells nothing new.
  const reportRef = React.useRef(faced?.onChange);
  reportRef.current = faced?.onChange;
  const chosenKey = JSON.stringify([details, ready]);
  React.useEffect(() => {
    const [chosen, canRun] = JSON.parse(chosenKey) as [
      RuntimeTaskConfirmationDetails,
      boolean,
    ];
    reportRef.current?.({ details: chosen, ready: canRun });
  }, [chosenKey]);

  const confirm = () => {
    if (isStarting || !ready) return;
    setIsStarting(true);
    setError(null);
    void onConfirm(details)
      .then(onConfirmed)
      .catch((cause: unknown) => {
        setError(
          cause instanceof Error
            ? cause.message
            : "The runtime task could not start.",
        );
      })
      .finally(() => setIsStarting(false));
  };
  const title = existingSession
    ? draft.operation === "send_message"
      ? "Send to this session"
      : "Continue this session"
    : draft.canRememberPrivateAsk
      ? "Ask Claude Code"
      : "Run task";
  const confirmLabel = isStarting
    ? existingSession
      ? "Sending…"
      : apiSelected
        ? "Asking…"
        : "Starting…"
    : existingSession
      ? operationLabel
      : apiSelected
        ? "Ask"
        : "Run";

  return (
    <section
      aria-label={title}
      className="pointer-events-auto mb-2 rounded-2xl border border-border/55 bg-plate/95 p-4 shadow-xl backdrop-blur-xl"
      data-testid="runtime-task-confirmation"
    >
      {/* Under a face the details are only its facts and the note: the face
          says what it is and answers it, so no heading, no "Nothing
          starts…" and no X here (WP-80b round 2). */}
      {faced ? null : (
        <div className="flex items-start justify-between gap-3">
          <div>
            <p className="text-sm font-semibold text-ink">{title}</p>
            {existingSession ? null : (
              <p className="mt-0.5 text-xs text-ink-muted">
                Nothing starts until you confirm these exact details.
              </p>
            )}
          </div>
          {faced ? null : (
            <Button
              aria-label="Close"
              className="size-7 rounded-full"
              onClick={onCancel}
              size="icon"
              type="button"
              variant="ghost"
            >
              <X aria-hidden className="size-3.5" />
            </Button>
          )}
        </div>
      )}

      {draft.canRememberPrivateAsk === true ? (
        <div
          className={
            faced
              ? "grid gap-3 text-xs text-ink-muted"
              : "mt-4 grid gap-3 text-xs text-ink-muted"
          }
        >
          <label className="flex items-start gap-2">
            <input
              aria-describedby={apiDisclosureId}
              checked={apiSelected}
              disabled={isStarting}
              onChange={(event) => {
                setUseClaudeApi(event.currentTarget.checked);
                setRememberAccess(false);
              }}
              type="checkbox"
            />
            <span>Use the connected Claude API account for this answer</span>
          </label>
          <p id={apiDisclosureId}>
            Only your current message goes to{" "}
            {draft.options?.model ?? "the selected Claude model"}. No project
            files or tools. Claude Code uses a $0.25 task budget. Final charges
            come from Anthropic.
          </p>
          {apiSelected ? (
            <label className="flex items-start gap-2">
              <input
                checked={rememberAccess}
                disabled={isStarting}
                onChange={(event) =>
                  setRememberAccess(event.currentTarget.checked)
                }
                type="checkbox"
              />
              <span>
                Remember for matching asks in this private chat
                <span className="mt-1 block">
                  Same model and account. No project access.
                </span>
              </span>
            </label>
          ) : null}
        </div>
      ) : null}

      {!apiSelected ? (
        <>
          <div
            className={
              faced && draft.canRememberPrivateAsk !== true
                ? "grid gap-3 sm:grid-cols-2"
                : "mt-4 grid gap-3 sm:grid-cols-2"
            }
          >
            {/* Under a face the line may cut the session's name to its
                floor; here, the first fact, it is whole, so two sessions
                that begin alike can be told apart (wp79-check). */}
            {existingSession && faced && targetName ? (
              <div className="grid min-w-0 gap-1 text-xs text-ink-muted sm:col-span-2">
                <span>Session</span>
                <span
                  className="break-words text-ink"
                  data-testid="runtime-task-session-name"
                >
                  {targetName}
                </span>
              </div>
            ) : null}
            {existingSession ? (
              // Fixed for a session that already exists: said, not offered.
              <div className="grid gap-1 text-xs text-ink-muted">
                <span>App</span>
                <span className="text-ink">{runtimeTargetLabel(target)}</span>
              </div>
            ) : (
              <label className="grid gap-1 text-xs text-ink-muted">
                Runtime
                <select
                  className="h-9 rounded-lg border border-border/55 bg-background px-2.5 text-sm text-ink outline-none focus-visible:border-ring"
                  disabled={
                    isStarting ||
                    runtimeQuery.isLoading ||
                    availableTargets.length === 0
                  }
                  onChange={(event) =>
                    setTarget(event.currentTarget.value as RuntimeTarget)
                  }
                  value={target}
                >
                  {!targetReady ? (
                    <option disabled value={target}>
                      {runtimeTargetLabel(target)} —{" "}
                      {runtimeQuery.isLoading
                        ? "checking"
                        : runtimeQuery.isError
                          ? "could not verify"
                          : "unavailable"}
                    </option>
                  ) : null}
                  {availableTargets.map((runtime) => (
                    <option key={runtime.runtimeId} value={runtime.runtimeId}>
                      {runtime.label}
                    </option>
                  ))}
                </select>
              </label>
            )}
            {existingSession ? (
              <div className="grid gap-1 text-xs text-ink-muted">
                <span>Permissions</span>
                <span className="text-ink">
                  The ones it had in {runtimeTargetLabel(target)}
                </span>
              </div>
            ) : (
              <label className="grid gap-1 text-xs text-ink-muted">
                Permission mode
                <select
                  className="h-9 rounded-lg border border-border/55 bg-background px-2.5 text-sm text-ink outline-none focus-visible:border-ring"
                  disabled={isStarting}
                  onChange={(event) =>
                    setPermissionMode(
                      event.currentTarget.value as "normal" | "full_access",
                    )
                  }
                  value={permissionMode}
                >
                  <option value="normal">Ask when needed</option>
                  <option disabled={!fullAccessEnabled} value="full_access">
                    {fullAccessEnabled
                      ? "Full Access"
                      : "Full Access — enable in Settings"}
                  </option>
                </select>
              </label>
            )}
          </div>

          {existingSession ? (
            <div className="mt-3 grid min-w-0 gap-1 text-xs text-ink-muted">
              <span>Working folder</span>
              <span
                className="truncate text-ink"
                title={workingFolder || undefined}
              >
                {workingFolder || "Folder not found"}
              </span>
            </div>
          ) : (
            <div className="mt-3 grid gap-1">
              <span className="text-xs text-ink-muted">Working folder</span>
              <button
                className="flex h-9 min-w-0 items-center gap-2 rounded-lg border border-border/55 bg-background px-2.5 text-left text-sm text-ink hover:bg-plate"
                disabled={isStarting}
                onClick={() => {
                  void pickRuntimeTaskFolder().then((folder) => {
                    if (folder) {
                      setWorkingFolder(folder);
                      setError(null);
                    }
                  });
                }}
                type="button"
              >
                <FolderOpen
                  aria-hidden
                  className="size-4 shrink-0 text-ink-muted"
                />
                <span className="truncate">
                  {workingFolder || "Choose a project or working folder"}
                </span>
              </button>
            </div>
          )}
        </>
      ) : null}

      {/* What is being asked, read-only: on the app page (asked by you) it is
          plain ink text; elsewhere it sits on its plate with who asked. Under
          a face the face already says it: its title, who asks, and for a
          send or a continue its words and session. */}
      {faced ? null : (
        <div
          className={
            askedByYou ? "mt-3" : "mt-3 rounded-xl bg-background/70 px-3 py-2.5"
          }
        >
          {existingSession && targetName ? (
            <p className="line-clamp-2 text-sm font-medium text-ink">
              {targetName}
            </p>
          ) : null}
          {showsText ? (
            <SentMessagePreview
              message={draft.message}
              summary={draft.summary}
            />
          ) : (
            <p className="line-clamp-2 text-sm font-medium text-ink">
              {draft.summary}
            </p>
          )}
          {askedByYou ? null : (
            <p className="mt-1 text-xs text-ink-muted">
              Requested with {draft.residentName}
            </p>
          )}
        </div>
      )}

      {existingSession ? (
        <p className="mt-3 text-xs text-ink-muted">
          {draft.operation === "send_message"
            ? `This sends your message to ${runtimeTargetLabel(target)}, which does the work from there. To approve or stop anything, use ${runtimeTargetLabel(target)}.`
            : "If this session is open in another window, close it there first."}
        </p>
      ) : null}
      {draft.operation !== "send_message" ? (
        <p className="mt-3 text-xs text-ink-muted">
          {apiSelected ? (
            rememberAccess ? (
              "Matching asks can run without another review. Answers come back here. You can forget this access in Settings."
            ) : (
              "This approves one answer in this private chat."
            )
          ) : existingSession || faced ? (
            // Under a face a new task's note says what an existing session's
            // does: the face's Run is its confirm (WP-80b round 3). The summary
            // goes to the conversation the ask was raised in, a room or a chat.
            draft.residentName.trim() ? (
              <>
                When it’s done, {asker} adds one short summary to the
                conversation it was asked in. Nothing else starts.
              </>
            ) : (
              "When it’s done, one short summary is added to the conversation it was asked in. Nothing else starts."
            )
          ) : (
            <>
              Confirming authorizes this exact task and one result summary by{" "}
              {draft.residentName} back into this same conversation. It does not
              authorize another provider task.
            </>
          )}
        </p>
      ) : null}
      {existingSession && !exactTargetReady ? (
        <p className="mt-3 text-xs text-destructive" role="alert">
          This session or its folder can’t be found. Ask {asker} to find it
          again; nothing will be sent.
        </p>
      ) : null}
      {apiSelected && !targetReady ? (
        <p className="mt-3 text-xs text-destructive" role="alert">
          The private answer workspace is unavailable. Ask again; no API request
          will be sent.
        </p>
      ) : null}
      {!apiSelected && !existingSession && permissionMode === "full_access" ? (
        <div className="mt-3 flex gap-2 rounded-xl bg-amber-500/10 px-3 py-2 text-xs text-amber-700 dark:text-amber-300">
          <ShieldCheck aria-hidden className="mt-0.5 size-3.5 shrink-0" />
          Full Access lets this runtime work without individual approval prompts
          for this task.
        </div>
      ) : null}
      {!apiSelected && !existingSession && capabilitySettingsQuery.isError ? (
        <p className="mt-3 text-xs text-ink-muted">
          Full Access could not be verified, so this task will ask when needed.
        </p>
      ) : null}
      {!apiSelected && !existingSession && runtimeQuery.isError ? (
        <p className="mt-3 text-xs text-destructive">
          Polyphonic could not check which runtimes are ready. Reconnect Codex
          or Claude Code, then try this task again.
        </p>
      ) : null}
      {!apiSelected &&
      !existingSession &&
      runtimeQuery.isSuccess &&
      availableTargets.length === 0 ? (
        <p className="mt-3 text-xs text-destructive">
          Connect and authenticate Codex or Claude Code before running a task.
        </p>
      ) : null}
      {!apiSelected &&
      !existingSession &&
      runtimeQuery.isSuccess &&
      availableTargets.length > 0 &&
      !targetReady ? (
        <p className="mt-3 text-xs text-destructive">
          {runtimeTargetLabel(target)} is not ready. Choose another verified
          runtime or reconnect it before running this task.
        </p>
      ) : null}
      {error ? (
        <p className="mt-3 text-xs text-destructive" role="alert">
          {error}
        </p>
      ) : null}

      {/* Centred on one line: the app page's Continue is taller than Cancel.
          Under a face, the face's buttons are the only answer. */}
      {faced ? null : (
        <div className="mt-4 flex items-center justify-end gap-2">
          {shellFrame ? (
            <PlaceQuietButton disabled={isStarting} onClick={onCancel}>
              Cancel
            </PlaceQuietButton>
          ) : (
            <Button
              disabled={isStarting}
              onClick={onCancel}
              type="button"
              variant="ghost"
            >
              Cancel
            </Button>
          )}
          {shellFrame ? (
            <PlaceQuietButton
              // The app page's one main action: its solid primary, as "+ New
              // task" (harnessWorkspace.css .hws-primary).
              className={
                askedByYou
                  ? "luca-quiet-button hws-primary"
                  : "luca-quiet-button"
              }
              data-testid="runtime-task-confirm"
              disabled={isStarting || !ready}
              onClick={confirm}
            >
              {confirmLabel}
            </PlaceQuietButton>
          ) : (
            <Button
              disabled={isStarting || !ready}
              onClick={confirm}
              type="button"
            >
              {confirmLabel}
            </Button>
          )}
        </div>
      )}
    </section>
  );
}
