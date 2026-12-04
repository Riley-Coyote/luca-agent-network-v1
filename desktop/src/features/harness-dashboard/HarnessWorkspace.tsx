import * as React from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Plus } from "lucide-react";

import { PlacePageHead } from "@/app/shell/placeRails/PlacePageHead";
import { HarnessFace } from "@/app/shell/placeRails/placeFaces";
import { useAppNavigation } from "@/app/navigation/useAppNavigation";
import { useManagedPermissions } from "@/features/agents/useManagedPermissions";
import {
  ALL_RUNTIME_TASKS_KEY,
  useAllRuntimeTasks,
} from "@/features/capabilities/useAllRuntimeTasks";
import { mergeRuntimeTasks } from "@/features/capabilities/lib/runtimeTaskPresentation";
import type { HarnessRuntimeFamily } from "@/shared/api/tauriHarnessDashboard";
import type { RuntimeConnectionStatusV1 } from "@/shared/api/tauriMcp";
import {
  cancelRuntimeTask,
  listAllRuntimeTasks,
  pickRuntimeTaskFolder,
  startRuntimeTask,
  type RuntimeTaskProjection,
  type StartRuntimeTaskInput,
} from "@/shared/api/tauriRuntimeTasks";
import { HarnessConnection, HarnessUsage } from "./HarnessInformation";
import { HarnessSessions } from "./HarnessSessions";
import {
  HarnessSessionDetail,
  type HarnessOwnSend,
} from "./HarnessSessionDetail";
import {
  forgetHarnessOpen,
  readHarnessOpen,
  rememberHarnessOpen,
} from "./lastOpen";
import { useHarnessTranscript, useHarnessWorkspaceData } from "./hooks";
import {
  findInitialHarnessRow,
  canStopHarnessTask,
  harnessConnectionKnown,
  harnessConnectionView,
  projectHarnessRows,
  reconcileHarnessSelection,
  sameHarnessWords,
  type HarnessPlace,
  type HarnessRow,
} from "./model";
import {
  captureHarnessDispatch,
  isHarnessSelectionCurrent,
} from "./requestGuard";
import "./harnessWorkspace.css";

export type HarnessWorkspaceContext = {
  title: string;
  runtimeFamily: HarnessRuntimeFamily;
  sessionId?: string;
  taskId?: string;
};

/** What is open, as the page's address carries it: a task, else a session. */
export type HarnessWorkspaceSelection = { task?: string; session?: string };

export type HarnessWorkspaceProps = {
  runtimeFamily: HarnessRuntimeFamily;
  conversationId: string | null;
  residentPubkey: string | null;
  ownerScope?: string;
  initialTaskId?: string;
  initialSessionId?: string;
  onAskLuca?: (context: HarnessWorkspaceContext) => void;
  /**
   * Told what is open, so the page's address can carry it: leaving the page
   * and coming back (back and forward) opens the same record.
   */
  onSelectionChange?: (selection: HarnessWorkspaceSelection) => void;
};

/** The approved harness workspace, backed only by native sessions and real tasks. */
export function HarnessWorkspace(props: HarnessWorkspaceProps) {
  // A runtime or home-context switch has its own UI state, never a reused send target.
  return (
    <HarnessWorkspaceScope
      key={JSON.stringify([
        props.ownerScope,
        props.runtimeFamily,
        props.conversationId,
        props.residentPubkey,
      ])}
      {...props}
    />
  );
}

function HarnessWorkspaceScope({
  runtimeFamily,
  conversationId,
  residentPubkey,
  ownerScope = "",
  initialTaskId,
  initialSessionId,
  onAskLuca,
  onSelectionChange,
}: HarnessWorkspaceProps) {
  const name = runtimeFamily === "codex" ? "Codex" : "Claude Code";
  const queryClient = useQueryClient();
  const navigation = useAppNavigation();
  const tasks = useAllRuntimeTasks();
  const taskSnapshot = useQuery({
    queryKey: ALL_RUNTIME_TASKS_KEY,
    queryFn: listAllRuntimeTasks,
    enabled: false,
  });
  const allPending = useManagedPermissions();
  const data = useHarnessWorkspaceData({
    runtimeFamily,
    conversationId,
    residentPubkey,
    ownerScope,
  });
  const [view, setView] = React.useState<"Sessions" | "Usage" | "Connection">(
    "Sessions",
  );
  const [selectedId, setSelectedId] = React.useState<string | null>(null);
  const [newTask, setNewTask] = React.useState(false);
  const [folder, setFolder] = React.useState("");
  const [pickingFolder, setPickingFolder] = React.useState(false);
  const [mobileDetail, setMobileDetail] = React.useState(
    Boolean(initialTaskId || initialSessionId),
  );
  const [notice, setNotice] = React.useState("");
  const [ownSends, setOwnSends] = React.useState<readonly HarnessOwnSend[]>([]);
  const ownSendCount = React.useRef(0);
  const [sendingKeys, setSendingKeys] = React.useState<ReadonlySet<string>>(
    () => new Set(),
  );
  const sendingRef = React.useRef(new Set<string>());
  const mounted = React.useRef(true);
  const selectionRef = React.useRef("none");
  const previousSelection = React.useRef<HarnessRow | null>(null);
  const lastKnownConnections = React.useRef<
    readonly RuntimeConnectionStatusV1[] | null
  >(null);
  const lastCheckFailed = React.useRef(false);
  const deepLink = JSON.stringify([initialTaskId, initialSessionId]);
  const appliedDeepLink = React.useRef<string | null>(null);
  // An address that names nothing reopens what was last open on this page.
  const restoring = React.useRef(
    initialTaskId || initialSessionId ? null : readHarnessOpen(runtimeFamily),
  );
  // A request names its conversation, not its task: a running task in a
  // conversation with an open approval is waiting on the person.
  const waitingConversations = React.useMemo(
    () =>
      new Set(
        allPending.map(
          (item) =>
            `${item.request.conversationId}|${item.request.residentPubkey.toLowerCase()}`,
        ),
      ),
    [allPending],
  );
  const waitingOnYou = React.useCallback(
    (task: RuntimeTaskProjection) =>
      waitingConversations.has(
        `${task.conversationId}|${task.residentPubkey.toLowerCase()}`,
      ),
    [waitingConversations],
  );
  const rows = React.useMemo(
    () =>
      projectHarnessRows(
        runtimeFamily,
        data.catalogue.value,
        tasks,
        waitingOnYou,
      ),
    [runtimeFamily, data.catalogue.value, tasks, waitingOnYou],
  );
  const current = reconcileHarnessSelection(
    rows,
    selectedId,
    previousSelection.current,
  );
  if (current && !newTask && current.id === selectedId)
    previousSelection.current = current;
  const currentSelection = newTask
    ? "new"
    : (current?.id ?? selectedId ?? "none");
  selectionRef.current = currentSelection;
  // What was open and has left the list keeps its place, and says so.
  const goneRow =
    !newTask &&
    !current &&
    selectedId &&
    previousSelection.current?.id === selectedId
      ? previousSelection.current
      : null;
  // One piece of work keeps one view: a session row and the task Polyphonic
  // runs in it are the same. A message handed to the other app is not a new
  // piece of work, so the session's view stays put when one is sent.
  const detailKey = newTask
    ? "new"
    : current?.task && current.task.controlOwner !== "native_app"
      ? `task:${current.task.taskId}`
      : (current?.id ?? selectedId ?? "none");
  // A failure said above the box belongs to the view it happened in.
  React.useEffect(() => {
    void detailKey;
    setNotice("");
  }, [detailKey]);
  const runtimeTasks = React.useMemo(
    () => tasks.filter((task) => task.runtimeFamily === runtimeFamily),
    [runtimeFamily, tasks],
  );
  // A failed or empty check never erases this page's last real answer.
  if (harnessConnectionKnown(runtimeFamily, data.connections.value))
    lastKnownConnections.current = data.connections.value;
  // A check that finished without an answer, while the last good one shows.
  // It stays through a retry and goes when a check answers.
  if (!data.connections.loading)
    lastCheckFailed.current =
      Boolean(data.connections.error) ||
      !harnessConnectionKnown(runtimeFamily, data.connections.value);
  const showingLastAnswer =
    lastCheckFailed.current && lastKnownConnections.current !== null;
  const connections = harnessConnectionKnown(
    runtimeFamily,
    data.connections.value,
  )
    ? (data.connections.value ?? [])
    : (lastKnownConnections.current ?? data.connections.value ?? []);
  const connection = harnessConnectionView(
    runtimeFamily,
    connections,
    data.connections.loading,
  );
  const ready = connection.state === "ready";
  const homeReady = Boolean(conversationId && residentPubkey);
  const canStart = ready && homeReady;
  const catalogueUnread = Boolean(
    homeReady &&
      !data.catalogue.loading &&
      (data.catalogue.error || !data.catalogue.value),
  );
  // A failed read stays failed through its retry, so the box doesn't flicker.
  const listFailed =
    catalogueUnread || Boolean(homeReady && data.catalogue.error);
  const targetFresh =
    homeReady && !data.catalogue.error && !data.catalogue.loading;
  const transcript = useHarnessTranscript({
    runtimeFamily,
    conversationId,
    residentPubkey,
    sourceId: data.catalogue.value?.sourceId ?? null,
    session: !newTask ? (current?.session ?? null) : null,
    visible: data.visible && view === "Sessions",
    revision: data.revision,
    ownerScope,
  });

  React.useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  React.useEffect(() => {
    if (
      appliedDeepLink.current === deepLink ||
      (!initialTaskId && !initialSessionId)
    )
      return;
    const selected = findInitialHarnessRow(
      rows,
      initialTaskId,
      initialSessionId,
    );
    if (!selected) return;
    appliedDeepLink.current = deepLink;
    selectionRef.current = selected.id;
    previousSelection.current = selected;
    setSelectedId(selected.id);
    setNewTask(false);
    setMobileDetail(true);
    setView("Sessions");
  }, [deepLink, initialTaskId, initialSessionId, rows]);
  React.useEffect(() => {
    if (!newTask && current && current.id !== selectedId)
      setSelectedId(current.id);
  }, [current, newTask, selectedId]);
  // The address carries what is open; a task outlives its session row.
  const openTask = newTask ? undefined : current?.task?.taskId;
  const openSession =
    newTask || openTask ? undefined : current?.session?.selectionKey;
  React.useEffect(() => {
    if (!onSelectionChange || (!openTask && !openSession)) return;
    const link = JSON.stringify([openTask, openSession]);
    if (link === deepLink || link === appliedDeepLink.current) return;
    appliedDeepLink.current = link;
    onSelectionChange(openTask ? { task: openTask } : { session: openSession });
  }, [deepLink, onSelectionChange, openSession, openTask]);
  React.useEffect(() => {
    if (openTask || openSession)
      rememberHarnessOpen(
        runtimeFamily,
        openTask ? { task: openTask } : { session: openSession },
      );
  }, [openSession, openTask, runtimeFamily]);
  const listSettled =
    homeReady &&
    !data.catalogue.loading &&
    Boolean(data.catalogue.value || data.catalogue.error) &&
    !taskSnapshot.isPending;
  React.useEffect(() => {
    const wanted = restoring.current;
    if (!wanted) return;
    const found = findInitialHarnessRow(rows, wanted.task, wanted.session);
    if (found) {
      restoring.current = null;
      selectionRef.current = found.id;
      previousSelection.current = found;
      setSelectedId(found.id);
      setNewTask(false);
      setMobileDetail(true);
      return;
    }
    // Gone: open on the welcome text and forget it, never "no longer listed".
    if (listSettled) {
      restoring.current = null;
      forgetHarnessOpen(runtimeFamily);
    }
  }, [listSettled, rows, runtimeFamily]);

  const selectSession = (id: string) => {
    restoring.current = null;
    selectionRef.current = id;
    previousSelection.current = rows.find((row) => row.id === id) ?? null;
    setSelectedId(id);
    setNewTask(false);
    setMobileDetail(true);
  };
  const startNew = () => {
    restoring.current = null;
    selectionRef.current = "new";
    setView("Sessions");
    setNewTask(true);
    setMobileDetail(true);
  };
  const cacheTask = React.useCallback(
    (task: RuntimeTaskProjection) => {
      queryClient.setQueryData<RuntimeTaskProjection[]>(
        ALL_RUNTIME_TASKS_KEY,
        (currentTasks = []) => mergeRuntimeTasks(currentTasks, [task]),
      );
    },
    [queryClient],
  );
  const addOwnSend = React.useCallback(
    (send: Omit<HarnessOwnSend, "id" | "status">) => {
      ownSendCount.current += 1;
      const id = `own-${ownSendCount.current}`;
      setOwnSends((sends) => [...sends, { ...send, id, status: "sending" }]);
      return id;
    },
    [],
  );
  const settleOwnSend = React.useCallback(
    (id: string, status: HarnessOwnSend["status"]) =>
      setOwnSends((sends) =>
        sends.map((send) => (send.id === id ? { ...send, status } : send)),
      ),
    [],
  );
  const dropOwnSend = React.useCallback(
    (id: string) =>
      setOwnSends((sends) => sends.filter((send) => send.id !== id)),
    [],
  );
  // One copy arriving retires one bubble, the oldest: a later bubble with the
  // same words now waits for one more copy than it did.
  const retireOwnSend = React.useCallback(
    (id: string) =>
      setOwnSends((sends) => {
        const gone = sends.find((send) => send.id === id);
        if (!gone) return sends;
        const at = sends.indexOf(gone);
        return sends.flatMap((send, index) =>
          send.id === id
            ? []
            : index > at &&
                send.target === gone.target &&
                send.seen <= gone.seen &&
                sameHarnessWords(send.text, gone.text)
              ? [{ ...send, seen: send.seen + 1 }]
              : [send],
        );
      }),
    [],
  );
  // Each session's place in its messages, kept while this page is open.
  const places = React.useRef(new Map<string, HarnessPlace>());
  const ownTarget = newTask ? "new" : (current?.session?.selectionKey ?? null);
  const viewSends = React.useMemo(
    () => ownSends.filter((send) => send.target === ownTarget),
    [ownSends, ownTarget],
  );
  const dispatch = async (
    input: StartRuntimeTaskInput,
  ): Promise<RuntimeTaskProjection> => {
    const expected = currentSelection;
    if (
      !isHarnessSelectionCurrent(
        expected,
        selectionRef.current,
        mounted.current,
      )
    )
      throw new Error(
        "The selection changed before sending. Return to the original draft; nothing was sent.",
      );
    if (
      input.conversationId !== conversationId ||
      input.residentPubkey !== residentPubkey ||
      input.runtimeFamily !== runtimeFamily
    )
      throw new Error("Luca’s conversation changed. Nothing was sent.");
    if (sendingRef.current.has(expected))
      throw new Error("This selection is already sending.");
    sendingRef.current.add(expected);
    setSendingKeys(new Set(sendingRef.current));
    try {
      // Every field belongs to this captured target. No await can retarget it.
      const task = await startRuntimeTask(captureHarnessDispatch(input));
      if (mounted.current) cacheTask(task);
      if (
        isHarnessSelectionCurrent(
          expected,
          selectionRef.current,
          mounted.current,
        )
      ) {
        if (input.operation === "new_task") {
          const id = `task:${task.taskId}`;
          selectionRef.current = id;
          setSelectedId(id);
          previousSelection.current =
            projectHarnessRows(runtimeFamily, null, [task], waitingOnYou)[0] ??
            null;
          setNewTask(false);
        }
        data.refresh();
      }
      return task;
    } finally {
      sendingRef.current.delete(expected);
      if (mounted.current) setSendingKeys(new Set(sendingRef.current));
    }
  };
  const chooseFolder = async () => {
    const expected = currentSelection;
    if (
      !isHarnessSelectionCurrent(
        expected,
        selectionRef.current,
        mounted.current,
      )
    )
      return;
    setPickingFolder(true);
    try {
      const chosen = await pickRuntimeTaskFolder();
      if (
        chosen &&
        isHarnessSelectionCurrent(
          expected,
          selectionRef.current,
          mounted.current,
        )
      )
        setFolder(chosen);
    } catch (error) {
      if (mounted.current)
        setNotice(
          error instanceof Error
            ? error.message
            : "The folder picker could not open.",
        );
    } finally {
      if (mounted.current) setPickingFolder(false);
    }
  };
  const stopSelected = async () => {
    const task = current?.task;
    const expected = currentSelection;
    if (
      !task ||
      !canStopHarnessTask(task) ||
      sendingRef.current.has(expected) ||
      !isHarnessSelectionCurrent(
        expected,
        selectionRef.current,
        mounted.current,
      )
    )
      return;
    sendingRef.current.add(expected);
    setSendingKeys(new Set(sendingRef.current));
    try {
      const stopped = await cancelRuntimeTask(task.taskId);
      if (mounted.current) cacheTask(stopped);
    } catch (error) {
      if (mounted.current)
        setNotice(
          error instanceof Error
            ? error.message
            : "This task could not be stopped.",
        );
    } finally {
      sendingRef.current.delete(expected);
      if (mounted.current) setSendingKeys(new Set(sendingRef.current));
    }
  };
  // The line under the name is drawn only when something is wrong, or while
  // nothing is known yet. A check in flight never replaces a known answer.
  const connectionState =
    connection.state === "checking" ? (
      "Checking…"
    ) : connection.state === "unchecked" ? (
      <>
        Couldn’t check the connection
        <button
          className="hws-state-action"
          type="button"
          onClick={data.refresh}
          disabled={data.connections.loading}
        >
          Try again
        </button>
      </>
    ) : connection.state === "attention" ? (
      "Connection needs attention"
    ) : null;

  return (
    <section
      className="hws"
      data-detail={mobileDetail || newTask || undefined}
      aria-label={`${name} workspace`}
      data-testid="harness-workspace"
    >
      <div className="hws-heading">
        <PlacePageHead
          face={<HarnessFace runtimeId={runtimeFamily} />}
          title={name}
          state={connectionState}
          action={
            <button
              className="hws-primary"
              type="button"
              onClick={startNew}
              disabled={!canStart}
            >
              <Plus size={15} aria-hidden />
              New task
            </button>
          }
        />
      </div>
      <div className="hws-navigation">
        <nav aria-label="Harness sections">
          {(["Sessions", "Usage", "Connection"] as const).map((tab) => (
            <button
              key={tab}
              type="button"
              onClick={() => setView(tab)}
              aria-current={view === tab ? "page" : undefined}
            >
              {tab}
            </button>
          ))}
        </nav>
      </div>
      {!homeReady ? (
        <div className="hws-connection-warning" role="status">
          Luca’s conversation is loading. Existing tasks continue; new work is
          unavailable until its exact conversation is ready.
        </div>
      ) : null}
      {view === "Sessions" ? (
        <div className="hws-workspace">
          <HarnessSessions
            name={name}
            rows={rows}
            selectedId={newTask ? null : (current?.id ?? selectedId)}
            loading={data.catalogue.loading}
            error={data.catalogue.error}
            notice={
              data.catalogue.value && !data.catalogue.value.sourceId
                ? data.catalogue.value.notice
                : null
            }
            automatedCount={data.catalogue.value?.automatedCount ?? 0}
            unread={catalogueUnread}
            canStart={canStart}
            onSelect={selectSession}
            onStart={startNew}
            onRefresh={data.refresh}
          />
          <section
            className="hws-session-detail"
            aria-label={newTask ? "New task" : "Selected session"}
          >
            {/* The view is on the page with the click; the fade is CSS decoration. */}
            <div className="hws-detail-inner" key={detailKey}>
              <HarnessSessionDetail
                runtimeFamily={runtimeFamily}
                row={current}
                goneRow={goneRow}
                sourceId={data.catalogue.value?.sourceId ?? null}
                newTask={newTask}
                folder={folder}
                pickingFolder={pickingFolder}
                conversationId={conversationId}
                residentPubkey={residentPubkey}
                ownerScope={ownerScope}
                transcript={transcript}
                revision={data.revision}
                canStart={canStart}
                targetFresh={targetFresh}
                listFailed={listFailed}
                listReading={data.catalogue.loading}
                sending={sendingKeys.has(currentSelection)}
                pending={allPending}
                places={places.current}
                notice={notice}
                ownSends={viewSends}
                onPickFolder={() => void chooseFolder()}
                onBack={() => setMobileDetail(false)}
                onStart={startNew}
                onRefresh={data.refresh}
                onAskLuca={
                  onAskLuca && current
                    ? () =>
                        onAskLuca({
                          title: current.title,
                          runtimeFamily,
                          ...(current.session
                            ? { sessionId: current.session.sessionId }
                            : {}),
                          ...(current.task
                            ? { taskId: current.task.taskId }
                            : {}),
                        })
                    : undefined
                }
                onDispatch={dispatch}
                onStop={() => void stopSelected()}
                onNotice={setNotice}
                onOwnSend={addOwnSend}
                onOwnSendSettled={settleOwnSend}
                onOwnSendGone={dropOwnSend}
                onOwnSendArrived={retireOwnSend}
                onReadAgain={transcript.readAgain}
              />
            </div>
          </section>
        </div>
      ) : view === "Usage" ? (
        <HarnessUsage
          tasks={runtimeTasks}
          status={
            taskSnapshot.isError
              ? "error"
              : taskSnapshot.isPending
                ? "loading"
                : "ready"
          }
          selectedUsage={transcript.value?.usage ?? null}
        />
      ) : (
        <HarnessConnection
          runtimeFamily={runtimeFamily}
          connections={connections}
          showingLastAnswer={showingLastAnswer}
          loading={data.connections.loading}
          error={
            connection.state === "unchecked" ? data.connections.error : null
          }
          apiConnected={
            data.api.error ? null : (data.api.value?.connected ?? null)
          }
          onRefresh={data.refresh}
          onSettings={() => void navigation.goSettings("mcp")}
        />
      )}
    </section>
  );
}
