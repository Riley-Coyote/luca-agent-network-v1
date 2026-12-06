import { mkdirSync, writeFileSync } from "node:fs";

import { expect, type Locator, type Page, test } from "@playwright/test";

import type {
  RuntimeTaskProjection,
  RuntimeTaskProposal,
} from "../../../src/shared/api/tauriRuntimeTasks";
import { waitForAnimations } from "../../helpers/animations";
import { installMockBridge, TEST_IDENTITIES } from "../../helpers/bridge";
import { FEATURE_OVERRIDES_STORAGE_KEY } from "../../helpers/features";
import {
  TASK_NOTICE_KEY,
  taskNoticeScope,
} from "../../../src/features/capabilities/lib/runtimeTaskNotices";

// A resident DM: no project, so nothing resolves a working folder for it.
// That is the surface where the raised card lives, and where it was inert.
const DM = "alice-tyler";
const DM_ID = "f48efb06-0c93-5025-aac9-2e646bb6bfa8";
const ROOM = "general";
const ROOM_ID = "9a1657ac-f7aa-5db0-b632-d8bbeb6dfb50";
const LUCA = TEST_IDENTITIES.alice.pubkey;
const PICKED_FOLDER = "/synthetic/projects/picked";
const PRIOR_FOLDER = "/synthetic/projects/last-used";
const TARGET_FOLDER = "/synthetic/projects/exact-native-target";

const browserMessages = new WeakMap<Page, { kind: string; text: string }[]>();

test.beforeEach(({ page }) => {
  const messages: { kind: string; text: string }[] = [];
  browserMessages.set(page, messages);
  page.on("pageerror", (error) =>
    messages.push({ kind: "pageerror", text: error.message }),
  );
  page.on("console", (message) => {
    if (message.type() === "error" || message.type() === "warning") {
      messages.push({ kind: message.type(), text: message.text() });
    }
  });
});

test.afterEach(async ({ page }, testInfo) => {
  await testInfo.attach("runtime-task-browser-messages", {
    body: JSON.stringify(browserMessages.get(page) ?? [], null, 2),
    contentType: "application/json",
  });
});

async function captureMockState(page: Page, filename: string) {
  await waitForAnimations(page);
  await page.screenshot({ path: `output/playwright/${filename}` });
}

type Call = { command: string; payload: unknown };
type HostState = {
  calls: Call[];
  proposals: Record<string, RuntimeTaskProposal>;
  tasks: RuntimeTaskProjection[];
  pickedFolder: string | null;
  runtimeStatusFails: boolean;
  holdLists: boolean;
  pendingListResolvers: Array<() => void>;
  completedListCalls: number;
  suppressDeliveryEvents: boolean;
  heldResultTaskIds: string[];
  pendingResultResolvers: Record<string, () => void>;
  completedResultCalls: number;
  resultBodies: Record<string, string>;
  resultTaskIdOverrides: Record<string, string>;
  resultStateOverrides: Record<string, RuntimeTaskProjection["state"]>;
  stopError: string | null;
  suppressStopEvents: boolean;
  stopReplyTaskId: string | null;
  holdStops: boolean;
  pendingStopResolvers: Array<() => void>;
  completedStopCalls: number;
  heldReceiptActions: string[];
  pendingReceiptActions: Record<string, () => void>;
  completedReceiptActions: number;
};

type HostOptions = {
  tasks?: RuntimeTaskProjection[];
  proposals?: RuntimeTaskProposal[];
  pickedFolder?: string | null;
  runtimeStatusFails?: boolean;
  holdLists?: boolean;
  suppressDeliveryEvents?: boolean;
  heldResultTaskIds?: string[];
  resultBodies?: Record<string, string>;
  resultTaskIdOverrides?: Record<string, string>;
  resultStateOverrides?: Record<string, RuntimeTaskProjection["state"]>;
  stopError?: string;
  suppressStopEvents?: boolean;
  stopReplyTaskId?: string;
  holdStops?: boolean;
  heldReceiptActions?: string[];
  /** Managed permissions open in the room, as the bridge lists them. */
  permissions?: unknown[];
  /** Luca as a resident with its own persona, so its own page opens. */
  lucaPersonaId?: string;
};

declare global {
  interface Window {
    __RUNTIME_TASK_CARD_TEST__?: HostState;
  }
}

function proposal(
  overrides: Partial<RuntimeTaskProposal> = {},
): RuntimeTaskProposal {
  return {
    proposalId: "runtime-task-proposal-1",
    conversationId: DM_ID,
    residentPubkey: LUCA,
    runtimeFamily: "claude_code",
    summary: "Update the release notes for beta 7.",
    createdAt: new Date().toISOString(),
    ...overrides,
  };
}

function priorTask(
  overrides: Partial<RuntimeTaskProjection> = {},
): RuntimeTaskProjection {
  return {
    taskId: "runtime-task-prior-1",
    conversationId: DM_ID,
    residentPubkey: LUCA,
    runtimeFamily: "claude_code",
    summary: "Earlier task in this conversation.",
    workingFolder: PRIOR_FOLDER,
    permissionMode: "normal",
    state: "succeeded",
    providerSessionId: null,
    currentStep: null,
    completedSteps: 1,
    steps: [],
    startedAt: "2026-09-01T00:00:00Z",
    updatedAt: "2026-09-01T00:01:00Z",
    completedAt: "2026-09-01T00:01:00Z",
    error: null,
    canRetry: false,
    retryOfTaskId: null,
    ...overrides,
  };
}

// Only the proposal bookkeeping is simulated, the way the Rust host keeps it:
// a respond resolves the proposal and the host announces the resolution. The
// rest of the conversation runs on the real mock bridge.
async function installHost(page: Page, options: HostOptions) {
  await page.addInitScript((options) => {
    const state: HostState = {
      calls: [],
      proposals: Object.fromEntries(
        (options.proposals ?? []).map((item) => [item.proposalId, item]),
      ),
      tasks: options.tasks ?? [],
      pickedFolder: options.pickedFolder ?? null,
      runtimeStatusFails: options.runtimeStatusFails ?? false,
      holdLists: options.holdLists ?? false,
      pendingListResolvers: [],
      completedListCalls: 0,
      suppressDeliveryEvents: options.suppressDeliveryEvents ?? false,
      heldResultTaskIds: options.heldResultTaskIds ?? [],
      pendingResultResolvers: {},
      completedResultCalls: 0,
      resultBodies: options.resultBodies ?? {},
      resultTaskIdOverrides: options.resultTaskIdOverrides ?? {},
      resultStateOverrides: options.resultStateOverrides ?? {},
      stopError: options.stopError ?? null,
      suppressStopEvents: options.suppressStopEvents ?? false,
      stopReplyTaskId: options.stopReplyTaskId ?? null,
      holdStops: options.holdStops ?? false,
      pendingStopResolvers: [],
      completedStopCalls: 0,
      heldReceiptActions: options.heldReceiptActions ?? [],
      pendingReceiptActions: {},
      completedReceiptActions: 0,
    };
    window.__RUNTIME_TASK_CARD_TEST__ = state;
    type Invoke = (
      command: string,
      payload?: unknown,
      options?: unknown,
    ) => Promise<unknown>;
    let realInvoke: Invoke | undefined;
    const target = window as unknown as {
      __TAURI_INTERNALS__?: Record<string, unknown>;
    };
    const internals = target.__TAURI_INTERNALS__ ?? {};
    target.__TAURI_INTERNALS__ = internals;
    Object.defineProperty(internals, "invoke", {
      configurable: true,
      set: (invoke: Invoke) => {
        realInvoke = invoke;
      },
      get:
        () =>
        async (command: string, payload?: unknown, invokeOptions?: unknown) => {
          state.calls.push({
            command,
            payload: structuredClone(payload ?? null),
          });
          if (
            command === "list_pending_managed_permissions" &&
            options.permissions
          )
            return structuredClone(options.permissions);
          if (
            command === "list_runtime_task_proposals" ||
            command === "list_all_runtime_task_proposals" ||
            command === "list_runtime_tasks"
          ) {
            // Needs you and a mind's Notebook list every room's proposals.
            const snapshot = structuredClone(
              command === "list_runtime_tasks"
                ? state.tasks
                : Object.values(state.proposals),
            );
            if (state.holdLists) {
              await new Promise<void>((resolve) =>
                state.pendingListResolvers.push(resolve),
              );
            }
            state.completedListCalls += 1;
            return snapshot;
          }
          if (
            command === "open_runtime_task_native_session" ||
            command === "retry_runtime_task_delivery"
          ) {
            const taskId = (payload as { taskId: string }).taskId;
            if (state.heldReceiptActions.includes(taskId)) {
              await new Promise<void>((resolve) => {
                state.pendingReceiptActions[taskId] = resolve;
              });
            }
            state.completedReceiptActions += 1;
          }
          if (command === "open_runtime_task_native_session") return null;
          if (command === "retry_runtime_task_delivery") {
            const taskId = (payload as { taskId: string }).taskId;
            const index = state.tasks.findIndex(
              (task) => task.taskId === taskId,
            );
            const previous = state.tasks[index];
            if (!previous?.deliveryCanRetry)
              throw new Error("This result summary cannot be retried.");
            const retried: RuntimeTaskProjection = {
              ...previous,
              deliveryState: "pending_synthesis",
              deliveryCanRetry: false,
              updatedAt: new Date(
                Date.parse(previous.updatedAt) + 1_000,
              ).toISOString(),
            };
            state.tasks[index] = retried;
            if (!state.suppressDeliveryEvents) {
              window.__BUZZ_E2E_EMIT_TAURI_EVENT__?.(
                "luca://runtime-task",
                retried,
              );
            }
            return retried;
          }
          if (command === "get_runtime_task_result") {
            const taskId = (payload as { taskId: string }).taskId;
            if (state.heldResultTaskIds.includes(taskId)) {
              await new Promise<void>((resolve) => {
                state.pendingResultResolvers[taskId] = resolve;
              });
            }
            state.completedResultCalls += 1;
            return {
              taskId: state.resultTaskIdOverrides[taskId] ?? taskId,
              state: state.resultStateOverrides[taskId] ?? "succeeded",
              result:
                state.resultBodies[taskId] ??
                "Synthetic completed task result.",
              error: null,
            };
          }
          if (command === "cancel_runtime_task") {
            if (state.stopError) throw new Error(state.stopError);
            const taskId = (payload as { taskId: string }).taskId;
            const index = state.tasks.findIndex(
              (task) => task.taskId === taskId,
            );
            const task = state.tasks[index];
            if (!task) throw new Error("The exact task is unavailable.");
            const stopped: RuntimeTaskProjection = {
              ...task,
              state: "stopping",
              currentStep: "Stopping task",
              updatedAt: new Date(
                Date.parse(task.updatedAt) + 1_000,
              ).toISOString(),
            };
            state.tasks[index] = stopped;
            if (state.holdStops) {
              await new Promise<void>((resolve) =>
                state.pendingStopResolvers.push(resolve),
              );
            }
            if (!state.suppressStopEvents) {
              window.__BUZZ_E2E_EMIT_TAURI_EVENT__?.(
                "luca://runtime-task",
                stopped,
              );
            }
            state.completedStopCalls += 1;
            return { ...stopped, taskId: state.stopReplyTaskId ?? taskId };
          }
          if (
            command === "list_runtime_connection_status" &&
            state.runtimeStatusFails
          )
            throw new Error("The runtime check could not be reached.");
          if (command === "pick_runtime_task_folder") return state.pickedFolder;
          if (command === "resolve_runtime_task_project_folder") return null;
          if (command === "respond_runtime_task_proposal") {
            const input = (payload as { input: { proposalId: string } }).input;
            const pending = state.proposals[input.proposalId];
            if (!pending)
              throw new Error("This runtime task proposal is no longer open.");
            delete state.proposals[input.proposalId];
            window.__BUZZ_E2E_EMIT_TAURI_EVENT__?.(
              "luca://runtime-task-proposal-resolved",
              {
                proposalId: pending.proposalId,
                conversationId: pending.conversationId,
              },
            );
            return null;
          }
          if (command === "retry_runtime_task") {
            const taskId = (payload as { taskId: string }).taskId;
            const prior = state.tasks.find((task) => task.taskId === taskId);
            if (prior?.state !== "failed" || !prior.canRetry)
              throw new Error("This task cannot be retried.");
            const updated: RuntimeTaskProjection = {
              ...prior,
              taskId: `retry:${taskId}`,
              retryOfTaskId: taskId,
              state: "queued",
              error: null,
              completedAt: null,
              startedAt: new Date().toISOString(),
              updatedAt: new Date().toISOString(),
            };
            state.tasks.unshift(updated);
            window.__BUZZ_E2E_EMIT_TAURI_EVENT__?.(
              "luca://runtime-task",
              updated,
            );
            return updated;
          }
          if (!realInvoke) throw new Error("Mock bridge is unavailable.");
          return realInvoke(command, payload, invokeOptions);
        },
    });
  }, options);
  await installMockBridge(page, {
    managedAgents: [
      {
        pubkey: LUCA,
        name: "Luca",
        status: "running",
        channelNames: [ROOM, DM],
        ...(options.lucaPersonaId ? { personaId: options.lucaPersonaId } : {}),
      },
    ],
    searchProfiles: [{ pubkey: LUCA, displayName: "Luca", isAgent: true }],
  });
}

async function open(page: Page, options: HostOptions = {}, channelId = DM_ID) {
  await installHost(page, options);
  await page.goto(`/?e2e=mock#/channels/${channelId}`);
  await expect(page.getByTestId("message-input")).toBeVisible({
    timeout: 30_000,
  });
  await page.waitForFunction(() => {
    const calls = window.__RUNTIME_TASK_CARD_TEST__?.calls ?? [];
    return (
      calls.some((call) => call.command === "list_runtime_task_proposals") &&
      calls.some((call) => call.command === "list_runtime_tasks")
    );
  });
}

async function quietShell(
  page: Page,
  keepHistoryBoundary = false,
  light = false,
  homeBase = false,
) {
  await page.addInitScript(
    ({ flagKey, noticeKey, keepHistoryBoundary, light, homeBase }) => {
      localStorage.setItem(
        flagKey,
        JSON.stringify({
          "shell-frame": true,
          ...(homeBase ? { "home-base": true } : {}),
        }),
      );
      localStorage.setItem("buzz-theme", light ? "paper" : "obsidian");
      localStorage.setItem("buzz-follow-system", "false");
      if (keepHistoryBoundary && !localStorage.getItem(noticeKey))
        localStorage.setItem(
          noticeKey,
          JSON.stringify({ since: 0, dismissed: {} }),
        );
    },
    {
      flagKey: FEATURE_OVERRIDES_STORAGE_KEY,
      noticeKey: `${TASK_NOTICE_KEY}:${taskNoticeScope("deadbeef".repeat(8), "e2e-default-community")}`,
      keepHistoryBoundary,
      light,
      homeBase,
    },
  );
}

test.describe("quiet notice Retina rendering", () => {
  test.use({ deviceScaleFactor: 2 });
  for (const light of [false, true]) {
    test(`compact details remain usable by keyboard (${light ? "light" : "dark"})`, async ({
      page,
    }, testInfo) => {
      await quietShell(page, true, light);
      await page.emulateMedia({ reducedMotion: "reduce" });
      await open(page, {
        tasks: [
          priorTask({
            state: "failed",
            error: "Check the selected runtime connection before trying again.",
          }),
        ],
      });
      const notice = page.getByTestId("runtime-task-notice");
      const disclosure = notice.getByRole("button", {
        name: "Review task notices",
      });
      for (const width of [1440, 1280, 1024, 390]) {
        await page.setViewportSize({ width, height: 900 });
        await expect(disclosure).toBeVisible();
        await disclosure.focus();
        await page.keyboard.press("Enter");
        await expect(disclosure).toHaveAttribute("aria-expanded", "true");
        await expect(notice).toContainText(
          "Check the selected runtime connection",
        );
        await expect(page.locator(".luca-first-message-greeting")).toBeHidden();
        await expect(
          page.locator('.luca-room-stack__head[data-kind="work"]'),
        ).toBeHidden();
        await notice
          .getByRole("button", { name: "Dismiss task receipt" })
          .click({ trial: true });
        await waitForAnimations(page);
        await page.screenshot({
          path: testInfo.outputPath(
            `notice-retina-${light ? "light" : "dark"}-${width}.png`,
          ),
        });
        await disclosure.focus();
        await page.keyboard.press("Enter");
        await expect(disclosure).toHaveAttribute("aria-expanded", "false");
      }
    });
  }
});

async function emitTask(page: Page, task: RuntimeTaskProjection) {
  await page.evaluate((task) => {
    const host = window.__RUNTIME_TASK_CARD_TEST__;
    if (!host) throw new Error("Host unavailable");
    host.tasks = [
      task,
      ...host.tasks.filter((item) => item.taskId !== task.taskId),
    ];
    window.__BUZZ_E2E_EMIT_TAURI_EVENT__?.("luca://runtime-task", task);
  }, task);
}

for (const light of [false, true]) {
  test(`short asks stay quiet and real task plans remain visible (${light ? "light" : "dark"})`, async ({
    page,
  }, testInfo) => {
    await quietShell(page, false, light);
    await page.emulateMedia({ reducedMotion: "reduce" });
    const task = priorTask({
      taskId: "short-ask",
      summary: "Write a short poem",
      state: "active",
      options: { purpose: "ask", model: "claude-opus-5-5" },
      currentStep: "Thinking",
      completedAt: null,
      completedSteps: 0,
      startedAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    });
    await open(page, { tasks: [task] });
    const item = page.locator(".luca-runtime-task");
    await expect(item).toContainText("Write a short poem");
    await expect(item.getByRole("button", { name: "Open task" })).toBeVisible();
    await expect(
      page.locator('.luca-room-stack__head[data-kind="work"]'),
    ).toBeHidden();
    await expect(page.getByTestId("runtime-task-notice")).toHaveCount(0);
    await expect(item.getByTestId("work-plan")).toHaveCount(0);
    const next = {
      ...task,
      options: { purpose: "task" as const },
      plan: {
        steps: [
          { content: "Inspect the request", status: "completed" as const },
          {
            content: "Build the requested change",
            status: "in_progress" as const,
          },
          {
            content: "Verify and return the result",
            status: "pending" as const,
          },
        ],
      },
    };
    await emitTask(page, next);
    await expect(item.getByRole("list", { name: "Plan" })).toBeVisible();
    await expect(item.locator('[data-plan-status="pending"]')).toContainText(
      "Verify and return",
    );
    for (const width of [1440, 1280, 1024, 390]) {
      await page.setViewportSize({ width, height: 900 });
      await expect(
        item.getByRole("button", { name: "Stop", exact: true }),
      ).toBeVisible();
      await item.getByRole("button", { name: "Open task" }).focus();
      const bounds = await item.evaluate((el) => ({
        left: el.getBoundingClientRect().left,
        right: el.getBoundingClientRect().right,
        viewport: innerWidth,
      }));
      expect(bounds.left).toBeGreaterThanOrEqual(0);
      expect(bounds.right).toBeLessThanOrEqual(bounds.viewport + 1);
      await page.screenshot({
        path: testInfo.outputPath(
          `delegation-${light ? "light" : "dark"}-${width}.png`,
        ),
      });
    }
    await page.setViewportSize({ width: 1440, height: 900 });
    await emitTask(page, {
      ...next,
      state: "succeeded",
      completedAt: new Date().toISOString(),
      deliveryState: "published",
    });
    await expect(item).toHaveCount(0);
    await expect(page.getByTestId("runtime-task-result-receipt")).toHaveCount(
      0,
    );
  });
}

test("answer-only approval uses its supplied scratch folder without a folder picker", async ({
  page,
}) => {
  await quietShell(page);
  await open(page, {
    proposals: [
      proposal({
        options: { purpose: "ask", model: "claude-opus-5-5" },
        targetWorkingFolder: TARGET_FOLDER,
        summary: "Write a poem",
      }),
    ],
  });
  const run = page.getByTestId("needs-you-proposal-run");
  await expect(run).toBeEnabled();
  await run.click();
  await expect
    .poll(() =>
      page.evaluate(
        () =>
          window.__RUNTIME_TASK_CARD_TEST__?.calls.find(
            (call) => call.command === "respond_runtime_task_proposal",
          )?.payload,
      ),
    )
    .toMatchObject({ input: { approved: true, workingFolder: TARGET_FOLDER } });
  expect(
    await page.evaluate(() =>
      window.__RUNTIME_TASK_CARD_TEST__?.calls.some(
        (call) => call.command === "pick_runtime_task_working_folder",
      ),
    ),
  ).toBe(false);
});

test("quiet notices do not replay historical QA, success, stopped or native acknowledgement", async ({
  page,
}) => {
  await quietShell(page);
  await open(page, {
    tasks: [
      priorTask({
        taskId: "old-failure",
        state: "failed",
        error: "Old QA failure",
      }),
      priorTask({
        taskId: "complete",
        state: "succeeded",
        deliveryState: "published",
      }),
      priorTask({ taskId: "stopped", state: "stopped" }),
      priorTask({
        taskId: "native-queued",
        state: "awaiting_native",
        controlOwner: "native_app",
      }),
    ],
  });
  await expect(page.getByTestId("runtime-task-notice")).toHaveCount(0);
  await expect(page.getByTestId("runtime-task-result-receipt")).toHaveCount(0);
  await expect(page.locator(".luca-runtime-task-item")).toHaveCount(0);
  expect(
    await page.evaluate(() => window.__RUNTIME_TASK_CARD_TEST__?.tasks.length),
  ).toBe(4);
});

test("quiet notice batch dismisses durably without a conveyor belt or task mutation", async ({
  page,
}) => {
  await quietShell(page, true);
  const failures = [
    priorTask({ taskId: "failed-one", state: "failed", error: "Failure one" }),
    priorTask({
      taskId: "uncertain-two",
      state: "interrupted",
      controlOwner: "native_app",
      operation: "send_message",
      error: "Delivery not confirmed",
    }),
  ];
  await open(page, { tasks: failures });
  const notice = page.getByTestId("runtime-task-notice");
  // A hand-off's one place is its row in Current work (WP-76).
  await expect(notice).toContainText("Claude Code task needs attention");
  await expect(page.getByTestId("handoff-row-uncertain-two")).toContainText(
    "Not sure it arrived",
  );
  await expect(notice).not.toContainText(failures[0].summary);
  await expect(notice).not.toContainText("Handle approvals");
  await notice
    .getByRole("button", { name: "Dismiss task notices", exact: true })
    .click();
  await expect(notice).toHaveCount(0);
  await page.reload();
  await expect(page.getByTestId("message-input")).toBeVisible();
  await expect(notice).toHaveCount(0);
  expect(
    await page.evaluate(() =>
      window.__RUNTIME_TASK_CARD_TEST__?.tasks.map((t) => t.state),
    ),
  ).toEqual(["failed", "interrupted"]);
  const next = priorTask({
    taskId: "new-failure",
    state: "failed",
    updatedAt: new Date(Date.now() + 1000).toISOString(),
    error: "New failure",
  });
  await emitTask(page, next);
  await expect(notice).toContainText("Claude Code task needs attention");
  await notice.getByRole("button", { name: "Review task notices" }).click();
  await expect(notice).toContainText("New failure");
  await expect(notice).not.toContainText("Failure one");
  const calls = await page.evaluate(
    () => window.__RUNTIME_TASK_CARD_TEST__?.calls ?? [],
  );
  expect(
    calls.filter((call) =>
      /^(start|retry|cancel)_runtime_task/.test(call.command),
    ),
  ).toEqual([]);
});

test("a new issue is visible once and a refresh cannot revive its dismissed revision", async ({
  page,
}) => {
  await quietShell(page);
  await open(page);
  const failure = priorTask({
    taskId: "fresh-uncertain",
    state: "interrupted",
    runtimeFamily: "codex",
    controlOwner: "native_app",
    operation: "send_message",
    providerSessionId: "4b1c0f9e-1111-4222-8333-944445555666",
    updatedAt: new Date(Date.now() + 1000).toISOString(),
  });
  await emitTask(page, failure);
  const notice = page.getByTestId("runtime-task-notice");
  // A hand-off's one place is its row in Current work (WP-76).
  const row = page.getByTestId(`handoff-row-${failure.taskId}`);
  await expect(row).toContainText("Not sure it arrived");
  await expect(notice).toHaveCount(0);
  await expect(
    row.getByRole("button", { name: /^Open\b.*\bin Codex$/ }),
  ).toBeVisible();
  await expect(row.getByRole("button", { name: "Try again" })).toHaveCount(0);
  await row.getByRole("button", { name: "Dismiss Codex" }).click();
  await emitTask(page, {
    ...failure,
    updatedAt: new Date(Date.now() + 2000).toISOString(),
  });
  await expect(row).toHaveCount(0);
  // A different failure after the dismissal shows again, on the row.
  await emitTask(page, {
    ...failure,
    updatedAt: new Date(Date.now() + 3000).toISOString(),
    error: "A different confirmed failure",
  });
  await expect(row).toContainText("Not sure it arrived");
  await expect(notice).toHaveCount(0);
});

test("a quiet result-return failure uses the exact delivery retry without rerunning work", async ({
  page,
}) => {
  await quietShell(page, true);
  const task = priorTask({
    taskId: "return-only",
    deliveryState: "retryable",
    deliveryCanRetry: true,
  });
  await open(page, { tasks: [task], suppressDeliveryEvents: true });
  const notice = page.getByTestId("runtime-task-notice");
  await expect(notice).toContainText("Return the Claude Code result");
  await notice.getByRole("button", { name: "Review task notices" }).click();
  await notice.getByRole("button", { name: "Retry result summary" }).click();
  await expect(notice).toHaveCount(0);
  const calls = await page.evaluate(
    () => window.__RUNTIME_TASK_CARD_TEST__?.calls ?? [],
  );
  expect(
    calls
      .filter((c) => c.command === "retry_runtime_task_delivery")
      .map((c) => c.payload),
  ).toEqual([{ taskId: task.taskId }]);
  expect(
    calls.filter((c) =>
      [
        "start_runtime_task",
        "retry_runtime_task",
        "cancel_runtime_task",
      ].includes(c.command),
    ),
  ).toEqual([]);
});

test("a quiet failed task retries only after an explicit owner click", async ({
  page,
}) => {
  await quietShell(page, true);
  const failed = priorTask({
    taskId: "explicit-retry",
    state: "failed",
    canRetry: true,
    error: "Runtime unavailable",
  });
  await open(page, { tasks: [failed] });
  const notice = page.getByTestId("runtime-task-notice");
  await expect(notice).toBeVisible();
  expect(
    await page.evaluate(() =>
      window.__RUNTIME_TASK_CARD_TEST__?.calls.filter(
        (call) => call.command === "retry_runtime_task",
      ),
    ),
  ).toEqual([]);
  await notice.getByRole("button", { name: "Review task notices" }).click();
  await notice.getByRole("button", { name: "Retry task", exact: true }).click();
  await expect(notice).toHaveCount(0);
  await expect(page.locator(".luca-runtime-task-item")).toContainText(
    "Starting…",
  );
  expect(
    await page.evaluate(() =>
      window.__RUNTIME_TASK_CARD_TEST__?.calls
        .filter((call) => call.command === "retry_runtime_task")
        .map((call) => call.payload),
    ),
  ).toEqual([{ taskId: failed.taskId }]);
});

for (const light of [false, true]) {
  test(`work-only notices keep their backing over scrolling messages (${light ? "light" : "dark"})`, async ({
    page,
  }, testInfo) => {
    await page.emulateMedia({ reducedMotion: "reduce" });
    await page.addInitScript(
      ({ key, light, noticeKey }) => {
        localStorage.setItem(key, JSON.stringify({ "shell-frame": true }));
        localStorage.setItem("buzz-theme", light ? "paper" : "obsidian");
        localStorage.setItem("buzz-follow-system", "false");
        localStorage.setItem(
          noticeKey,
          JSON.stringify({ since: 0, dismissed: {} }),
        );
      },
      {
        key: FEATURE_OVERRIDES_STORAGE_KEY,
        light,
        noticeKey: `${TASK_NOTICE_KEY}:${taskNoticeScope("deadbeef".repeat(8), "e2e-default-community")}`,
      },
    );
    const failed = priorTask({
      taskId: "failed-codex-task",
      conversationId: ROOM_ID,
      runtimeFamily: "codex",
      summary: "Continue Codex session 01a1bb31",
      state: "failed",
      error: "The runtime host reported a failed task.",
    });
    await open(
      page,
      {
        tasks: [
          failed,
          priorTask({ conversationId: ROOM_ID, deliveryState: "published" }),
        ],
      },
      ROOM_ID,
    );
    await expect
      .poll(() =>
        page.evaluate(() =>
          window.__BUZZ_E2E_HAS_MOCK_LIVE_SUBSCRIPTION__?.({
            channelName: "general",
          }),
        ),
      )
      .toBe(true);
    await page.evaluate(() => {
      for (let i = 0; i < 20; i++) {
        window.__BUZZ_E2E_EMIT_MOCK_MESSAGE__?.({
          channelName: "general",
          content: `Report ${i + 1}: The Claude Code continuation completed and its result is in this conversation. This is transcript text, not a runtime notice.\n\nThe Codex failure belongs to a different task. Its notice should stay readable while this long message scrolls behind it.`,
        });
      }
    });
    const stack = page.getByTestId("room-stack");
    const receipt = page.getByTestId("runtime-task-notice");
    const item = stack.locator(".luca-runtime-task-item");
    await expect(item).toHaveCount(0);
    await expect(stack).not.toHaveAttribute("data-has-asks");
    await expect(receipt).toContainText("Codex task needs attention");
    await expect(receipt).not.toContainText("Completed with Claude Code");

    for (const width of [1440, 1280, 1024, 800, 390]) {
      await page.setViewportSize({ width, height: 900 });
      await expect(stack).toBeVisible();
      const paint = await stack.evaluate((element) => {
        const style = getComputedStyle(element, "::before");
        const rect = element.getBoundingClientRect();
        const footer = document.querySelector(
          '[data-testid="channel-composer-overlay"] footer.luca-measure',
        );
        return {
          fill: style.backgroundColor,
          content: style.content,
          animation: style.animationName,
          isolation: getComputedStyle(element).isolation,
          left: parseFloat(style.left),
          right: parseFloat(style.right),
          stackClear: parseFloat(getComputedStyle(element).paddingRight),
          footerClear: footer
            ? parseFloat(getComputedStyle(footer).paddingRight)
            : null,
          width: rect.width,
        };
      });
      expect(paint.fill).toMatch(/^rgb\(/);
      expect(paint.content).toBe('""');
      expect(paint.animation).toBe("none");
      expect(paint.isolation).toBe("isolate");
      expect(paint.left).toBe(8);
      // The stack gives way to the quick-chat button by exactly as much as
      // the message box does, and its backing by the same amount; where the
      // page is wide enough, by nothing.
      expect(paint.stackClear).toBe(paint.footerClear);
      expect(paint.right).toBe(8 + paint.stackClear);
      if (width >= 1024) expect(paint.stackClear).toBe(0);
      for (const control of [
        receipt.getByRole("button", {
          name: "Review task notices",
          exact: true,
        }),
        receipt.getByRole("button", {
          name: "Dismiss task notices",
          exact: true,
        }),
      ]) {
        await control.click({ trial: true });
      }
      // A wheel through the history must not remove the backing or cover its
      // controls; the approved composer keeps its own geometry and material.
      const timeline = page.getByTestId("message-timeline");
      const viewport = await timeline.boundingBox();
      if (!viewport) throw new Error("Missing transcript viewport");
      await page.mouse.move(
        viewport.x + viewport.width / 2,
        viewport.y + viewport.height / 3,
      );
      await page.mouse.wheel(0, -180);
      await page.mouse.move(2, 2);
      await expect(stack).toBeVisible();
      expect(
        await stack.evaluate(
          (element) => getComputedStyle(element, "::before").backgroundColor,
        ),
      ).toBe(paint.fill);
      const receiptBox = await receipt.boundingBox();
      if (!receiptBox) throw new Error("Missing work notice");
      expect(receiptBox.height).toBeLessThan(52);
      await waitForAnimations(page);
      await page.screenshot({
        path: testInfo.outputPath(
          `work-notices-${light ? "light" : "dark"}-${width}.png`,
        ),
        animations: "disabled",
      });
    }

    await page.setViewportSize({ width: 1280, height: 900 });
    await page.evaluate(() => {
      document.documentElement.style.fontSize = "20px";
    });
    await receipt
      .getByRole("button", { name: "Review task notices", exact: true })
      .click({ trial: true });
    const enlargedReceipt = await receipt.boundingBox();
    if (!enlargedReceipt) throw new Error("Missing enlarged work notice");
    expect(enlargedReceipt.height).toBeLessThan(60);
    await page.evaluate(() =>
      document.documentElement.style.removeProperty("font-size"),
    );
    await expect(receipt).toBeVisible();
    expect(
      await stack.evaluate(
        (element) => getComputedStyle(element, "::before").backgroundColor,
      ),
    ).toMatch(/^rgb\(/);
    await receipt
      .getByRole("button", { name: "Dismiss task notices", exact: true })
      .click();
    await expect(receipt).toBeHidden();
    expect(
      await stack.evaluate(
        (element) => getComputedStyle(element, "::before").content,
      ),
    ).toBe("none");
    expect(
      await page.evaluate(() =>
        window.__RUNTIME_TASK_CARD_TEST__?.calls.filter((call) =>
          /^(cancel|retry)_runtime_task$/.test(call.command),
        ),
      ),
    ).toEqual([]);
  });
}

async function releaseLists(page: Page) {
  const expectedCompletions = await page.evaluate(() => {
    const state = window.__RUNTIME_TASK_CARD_TEST__;
    if (!state) throw new Error("No host list boundary.");
    state.holdLists = false;
    const pending = state.pendingListResolvers.splice(0);
    const expected = state.completedListCalls + pending.length;
    for (const resolve of pending) resolve();
    return expected;
  });
  await page.waitForFunction(
    (expected) =>
      (window.__RUNTIME_TASK_CARD_TEST__?.completedListCalls ?? 0) >= expected,
    expectedCompletions,
  );
}

async function raise(page: Page, request = proposal()) {
  await page.evaluate((request) => {
    const state = window.__RUNTIME_TASK_CARD_TEST__;
    if (!state || !window.__BUZZ_E2E_EMIT_TAURI_EVENT__)
      throw new Error("No host event boundary.");
    state.proposals[request.proposalId] = request;
    window.__BUZZ_E2E_EMIT_TAURI_EVENT__(
      "luca://runtime-task-proposal",
      request,
    );
  }, request);
  const card = page.getByTestId("runtime-task-confirmation");
  // The shipping shell folds a new ask, then opens its existing detailed
  // form through Change. The legacy surface presents the same form directly.
  if (await page.locator("html[data-luca-frame]").count()) {
    const held = page.getByTestId("pending-held");
    const change = page.getByTestId("needs-you-proposal-change");
    await expect(held.or(change).first()).toBeVisible();
    if (await held.isVisible()) await held.click();
    await expect(change).toBeVisible();
    if (!(await card.isVisible())) await change.click();
  }
  await expect(card).toBeVisible();
  return card;
}

async function responses(page: Page) {
  return page.evaluate(
    () =>
      window.__RUNTIME_TASK_CARD_TEST__?.calls
        .filter((call) => call.command === "respond_runtime_task_proposal")
        .map(
          (call) =>
            (
              call.payload as {
                input: {
                  approved: boolean;
                  workingFolder?: string;
                  runtimeFamily?: string;
                  permissionMode?: string;
                };
              }
            ).input,
        ) ?? [],
  );
}

test("the raised card takes clicks instead of sitting behind the overlay", async ({
  page,
}) => {
  await open(page);
  const card = await raise(page);

  // The composer overlay is pointer-events-none. A card that does not opt
  // back in renders perfectly and answers nothing.
  await expect(card).toHaveCSS("pointer-events", "auto");
  const cancel = card.getByRole("button", { name: "Cancel", exact: true });
  await expect(cancel).toBeEnabled();

  await cancel.click();
  await expect(card).toHaveCount(0);
  expect(await responses(page)).toEqual([
    { proposalId: "runtime-task-proposal-1", approved: false },
  ]);
});

test("the close control dismisses the card as well", async ({ page }) => {
  await open(page);
  const card = await raise(page);

  const close = card.getByRole("button", { name: "Close" });
  await expect(close).toBeEnabled();
  await close.click();
  await expect(card).toHaveCount(0);
  expect(await responses(page)).toEqual([
    { proposalId: "runtime-task-proposal-1", approved: false },
  ]);
});

test("Run waits for a folder, then starts the task exactly once", async ({
  page,
}) => {
  await open(page, { pickedFolder: PICKED_FOLDER });
  const card = await raise(page);
  await expect(card).toContainText(
    "authorizes this exact task and one result summary by Luca back into this same conversation",
  );
  await expect(card).toContainText("does not authorize another provider task");

  // No project and no earlier task: there is nothing to run in yet.
  const run = card.getByRole("button", { name: "Run", exact: true });
  await expect(run).toBeDisabled();

  await card
    .getByRole("button", { name: "Choose a project or working folder" })
    .click();
  await expect(card.getByText(PICKED_FOLDER)).toBeVisible();
  await expect(run).toBeEnabled();

  await run.click();
  await expect(card).toHaveCount(0);
  expect(await responses(page)).toEqual([
    {
      proposalId: "runtime-task-proposal-1",
      approved: true,
      runtimeFamily: "claude_code",
      workingFolder: PICKED_FOLDER,
      permissionMode: "normal",
    },
  ]);
});

test("the folder the last task ran in is offered again", async ({ page }) => {
  await open(page, { tasks: [priorTask()] });
  const card = await raise(page);

  await expect(card.getByText(PRIOR_FOLDER)).toBeVisible();
  await expect(
    card.getByRole("button", { name: "Run", exact: true }),
  ).toBeEnabled();
});

test("a failed runtime check says so instead of going quiet", async ({
  page,
}) => {
  await open(page, { tasks: [priorTask()], runtimeStatusFails: true });
  const card = await raise(page);

  // The selector has nothing to offer, so the card has to explain itself
  // rather than leave a disabled control and a dead Run button.
  await expect(
    card.getByText(/could not check which runtimes are ready/),
  ).toBeVisible();
  await expect(
    card.getByRole("button", { name: "Run", exact: true }),
  ).toBeDisabled();
  await expect(
    card.getByRole("button", { name: "Cancel", exact: true }),
  ).toBeEnabled();
});

test("the card in a resident DM", async ({ page }) => {
  await open(page, { tasks: [priorTask()] });
  await raise(page);
  await captureMockState(page, "runtime-task-card.png");
});

test("a native-app follow-up locks the exact target and preserves its permission policy", async ({
  page,
}) => {
  await open(page, {
    tasks: [priorTask()],
    pickedFolder: PICKED_FOLDER,
    runtimeStatusFails: true,
  });
  const card = await raise(
    page,
    proposal({
      operation: "send_message",
      runtimeFamily: "codex",
      sourceId: "opaque-source-ref",
      sessionId: "opaque-session-ref",
      targetLabel: "The exact requested Codex session",
      targetWorkingFolder: TARGET_FOLDER,
    }),
  );
  await expect(
    card.getByText("The exact requested Codex session"),
  ).toBeVisible();
  // Fixed for an existing session: said as plain words, never drawn as a
  // control that can't be used.
  await expect(card.getByRole("combobox", { name: "App" })).toHaveCount(0);
  await expect(card.getByText("Codex", { exact: true })).toBeVisible();
  await expect(card.getByRole("button", { name: TARGET_FOLDER })).toHaveCount(
    0,
  );
  await expect(card.getByText(TARGET_FOLDER, { exact: true })).toBeVisible();
  await expect(
    card.getByRole("combobox", { name: "Permission mode" }),
  ).toHaveCount(0);
  await expect(card.getByText(/Full Access/)).toHaveCount(0);
  await expect(card.getByText(PRIOR_FOLDER, { exact: true })).toHaveCount(0);
  await expect(card.getByText("opaque-session-ref")).toHaveCount(0);
  await expect(card).not.toContainText("one result summary");
  await expect(card).toContainText(
    "This sends your message to Codex, which does the work from there. To approve or stop anything, use Codex.",
  );
  await captureMockState(page, "runtime-task-send-confirmation.png");
  const send = card.getByRole("button", { name: "Send", exact: true });
  await expect(send).toBeEnabled();
  await send.click();
  await expect(card).toHaveCount(0);
  expect(await responses(page)).toEqual([
    {
      proposalId: "runtime-task-proposal-1",
      approved: true,
      runtimeFamily: "codex",
      workingFolder: TARGET_FOLDER,
      permissionMode: "normal",
    },
  ]);
  expect(
    await page.evaluate(() =>
      window.__RUNTIME_TASK_CARD_TEST__?.calls.filter(
        (call) => call.command === "pick_runtime_task_folder",
      ),
    ),
  ).toEqual([]);
});

const WP80B_OUT =
  process.env.WP80B_OUT ??
  "/private/tmp/claude-501/s/366937360359/scratchpad/map-dec4/wp80b";
const WIDE = { width: 1311, height: 995 };
const TWELVE = Array.from(
  { length: 12 },
  (_, index) => `Line ${index + 1} of the note.`,
).join("\n");
const THREE = [
  "Please tighten the release notes to one screen.",
  "Keep the install steps as they are.",
  "Move the known issues to the end.",
].join("\n");

function record80b(name: string, value: unknown) {
  mkdirSync(WP80B_OUT, { recursive: true });
  writeFileSync(`${WP80B_OUT}/${name}.json`, JSON.stringify(value, null, 2));
}

async function shot80b(page: Page, name: string) {
  mkdirSync(WP80B_OUT, { recursive: true });
  await page.mouse.move(2, 2);
  await waitForAnimations(page);
  await page.waitForTimeout(200);
  await page.screenshot({ path: `${WP80B_OUT}/${name}.png` });
}

function sendProposal(message: string | undefined) {
  return proposal({
    operation: "send_message",
    runtimeFamily: "claude_code",
    sourceId: "opaque-source-ref",
    sessionId: "opaque-session-ref",
    targetLabel: "Release notes",
    targetWorkingFolder: TARGET_FOLDER,
    summary: "Tighten the release notes",
    ...(message === undefined ? {} : { message }),
  });
}

/** The ask on its face in the room's stack, unfolded: nothing opened. */
async function raiseFace(
  page: Page,
  request: RuntimeTaskProposal,
  {
    homeBase = false,
    light = false,
    pickedFolder,
    permissions,
    viewport = WIDE,
  }: {
    /** Home's own page (the `home-base` override) on too, and Luca a
     *  resident whose own page (its Notebook) opens. */
    homeBase?: boolean;
    light?: boolean;
    pickedFolder?: string;
    permissions?: unknown[];
    viewport?: { width: number; height: number };
  } = {},
) {
  await quietShell(page, false, light, homeBase);
  await page.addInitScript({
    content: `window.__wp80bContrast = ${contrastOf.toString()};`,
  });
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.setViewportSize(viewport);
  await open(page, {
    tasks: [priorTask()],
    pickedFolder,
    permissions,
    ...(homeBase ? { lucaPersonaId: "builtin:fizz" } : {}),
  });
  await page.evaluate((request) => {
    const state = window.__RUNTIME_TASK_CARD_TEST__;
    if (!state || !window.__BUZZ_E2E_EMIT_TAURI_EVENT__)
      throw new Error("No host event boundary.");
    state.proposals[request.proposalId] = request;
    window.__BUZZ_E2E_EMIT_TAURI_EVENT__(
      "luca://runtime-task-proposal",
      request,
    );
  }, request);
  const row = page.getByTestId("runtime-task-proposal-row");
  const held = page.getByTestId("pending-held");
  await expect(held.or(row).first()).toBeVisible();
  // The stack may fold for a moment while it measures, then unfold on its
  // own: show it only while it is still folded.
  if (await held.isVisible())
    await held.click({ timeout: 5_000 }).catch(() => undefined);
  await expect(row).toBeVisible();
  return row;
}

/** Contrast of an element's words against its own background: the
 *  backgrounds under it composited up the tree, the stack's own sheet (its
 *  ::before) included, never the page behind it (WP-80b, Decided 12). */
function contrastOf(node: Element) {
  const parse = (value: string) => {
    const parts = value.match(/[\d.]+/g)?.map(Number) ?? [];
    return {
      r: parts[0] ?? 0,
      g: parts[1] ?? 0,
      b: parts[2] ?? 0,
      a: value.startsWith("rgba") ? (parts[3] ?? 1) : 1,
    };
  };
  const over = (
    top: ReturnType<typeof parse>,
    under: ReturnType<typeof parse>,
  ) => ({
    r: top.r * top.a + under.r * (1 - top.a),
    g: top.g * top.a + under.g * (1 - top.a),
    b: top.b * top.a + under.b * (1 - top.a),
    a: 1,
  });
  const chain: Element[] = [];
  for (let at: Element | null = node; at; at = at.parentElement)
    chain.unshift(at);
  let ground = { r: 255, g: 255, b: 255, a: 1 };
  for (const each of chain) {
    const sheet = getComputedStyle(each, "::before");
    if (
      each.classList.contains("luca-room-stack") &&
      sheet.content !== "none"
    ) {
      const bg = parse(sheet.backgroundColor);
      if (bg.a > 0) ground = over(bg, ground);
    }
    const bg = parse(getComputedStyle(each).backgroundColor);
    if (bg.a > 0) ground = over(bg, ground);
  }
  const ink = over(parse(getComputedStyle(node).color), ground);
  const lum = (c: { r: number; g: number; b: number }) => {
    const lin = (v: number) => {
      const x = v / 255;
      return x <= 0.03928 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4;
    };
    return 0.2126 * lin(c.r) + 0.7152 * lin(c.g) + 0.0722 * lin(c.b);
  };
  const [hi, lo] = [lum(ink), lum(ground)].sort((a, b) => b - a);
  return Math.round(((hi + 0.05) / (lo + 0.05)) * 100) / 100;
}

/** A send's face, measured: the gap from who asks to the quote, the quote's
 *  type and bar, and contrasts on the stack's own sheet. */
async function faceMeasure(row: ReturnType<Page["getByTestId"]>) {
  return row.evaluate((item) => {
    const contrast = (
      window as unknown as { __wp80bContrast: (node: Element) => number }
    ).__wp80bContrast;
    const box = (selector: string) =>
      item.querySelector(selector)?.getBoundingClientRect() ?? null;
    const summary = box(".luca-place-row-summary");
    const quote = item.querySelector(".luca-send-quote");
    const text = item.querySelector<HTMLElement>(
      '[data-testid="send-face-message"]',
    );
    const css = text ? getComputedStyle(text) : null;
    const quoteCss = quote ? getComputedStyle(quote) : null;
    const quoteBox = quote?.getBoundingClientRect() ?? null;
    const link = item.querySelector(
      '[data-testid="needs-you-proposal-change"]',
    );
    const defaults = item.querySelector('[data-testid="needs-you-defaults"]');
    const toggle = item.querySelector(
      '[data-testid="send-face-message-toggle"]',
    );
    const rem = Number.parseFloat(
      getComputedStyle(document.documentElement).fontSize,
    );
    return {
      gapUnderWho:
        summary && quoteBox
          ? Math.round((quoteBox.top - summary.bottom) * 10) / 10
          : null,
      textSizeRem: css ? Number.parseFloat(css.fontSize) / rem : null,
      lineHeightPx: css ? Number.parseFloat(css.lineHeight) : null,
      weight: css?.fontWeight ?? null,
      barWidth: quoteCss?.backgroundSize ?? null,
      textLeftFromBar:
        quoteBox && text
          ? Math.round(
              (text.getBoundingClientRect().left - quoteBox.left) * 10,
            ) / 10
          : null,
      linesShown:
        text && css
          ? Math.round(text.clientHeight / Number.parseFloat(css.lineHeight))
          : null,
      contrast: {
        message: text ? contrast(text) : null,
        who: item.querySelector(".luca-place-row-summary")
          ? contrast(item.querySelector(".luca-place-row-summary") as Element)
          : null,
        details: defaults ? contrast(defaults) : null,
        detailsLink: link ? contrast(link) : null,
        showAll: toggle ? contrast(toggle) : null,
      },
    };
  });
}

async function stackHolds(page: Page, testId: string) {
  return page.evaluate((testId) => {
    const stack = document
      .querySelector('[data-testid="room-stack"] .luca-room-stack__body')
      ?.getBoundingClientRect();
    const target = document
      .querySelector(`[data-testid="${testId}"]`)
      ?.getBoundingClientRect();
    const composer = document
      .querySelector('[data-testid="message-composer"]')
      ?.getBoundingClientRect();
    if (!stack || !target) return null;
    return {
      topInside: target.top >= stack.top - 0.5 && target.top < stack.bottom,
      inside:
        target.top >= stack.top - 0.5 &&
        target.bottom <= stack.bottom + 0.5 &&
        target.top >= 0 &&
        target.bottom <= window.innerHeight,
      aboveComposer: composer ? target.bottom <= composer.top + 0.5 : null,
      target: { top: target.top, bottom: target.bottom },
      stack: { top: stack.top, bottom: stack.bottom },
    };
  }, testId);
}

/** An opened message, as drawn: its lines, whether anything clamps it,
 *  every element between it and its surface's scroller that would clip it
 *  (none may), and whether its first line is in that scroller's view. */
async function messageWhole(scope: Locator) {
  return scope.getByTestId("send-face-message").evaluate((text) => {
    const line = Number.parseFloat(getComputedStyle(text).lineHeight);
    // The surface's own scroller: the stack's body, else the first one
    // that scrolls outside the ask (a page). Nothing inside the ask counts.
    const outside = (): HTMLElement => {
      for (
        let each = text.closest("li")?.parentElement ?? null;
        each;
        each = each.parentElement
      ) {
        const { overflowY } = getComputedStyle(each);
        if (
          (overflowY === "auto" || overflowY === "scroll") &&
          each.scrollHeight > each.clientHeight + 1
        )
          return each;
      }
      return document.scrollingElement as HTMLElement;
    };
    const scroller =
      text.closest<HTMLElement>(".luca-room-stack__body") ?? outside();
    const box = text.getBoundingClientRect();
    const clippers: string[] = [];
    for (
      let each = text.parentElement;
      each && each !== scroller;
      each = each.parentElement
    ) {
      const style = getComputedStyle(each);
      const clips =
        style.overflowX !== "visible" ||
        style.overflowY !== "visible" ||
        style.maskImage !== "none";
      const rect = each.getBoundingClientRect();
      if (clips && (rect.top > box.top + 0.5 || rect.bottom < box.bottom - 0.5))
        clippers.push(each.className || each.tagName);
    }
    const view =
      scroller === document.scrollingElement
        ? { top: 0, bottom: window.innerHeight }
        : scroller.getBoundingClientRect();
    return {
      lines: Math.round(text.clientHeight / line),
      clamped: text.scrollHeight > text.clientHeight + 1,
      clippers,
      firstLineInView:
        box.top >= view.top - 0.5 && box.top + line <= view.bottom + 0.5,
    };
  });
}

for (const light of [false, true]) {
  const scheme = light ? "light" : "dark";
  test(`a send's face shows the message and the session's name, details closed (${scheme})`, async ({
    page,
  }) => {
    const row = await raiseFace(
      page,
      sendProposal("Please tighten the release notes to one screen."),
      { light },
    );
    // Nothing is opened: the face alone says what Send sends, and where.
    await expect(page.getByTestId("runtime-task-confirmation")).toHaveCount(0);
    await expect(row.locator(".luca-place-row-title")).toHaveText(
      "Tighten the release notes",
    );
    await expect(row.locator(".luca-place-row-summary")).toHaveText(
      "Luca asks to send this to “Release notes”",
    );
    await expect(row.getByTestId("send-face-message")).toHaveText(
      "Please tighten the release notes to one screen.",
    );
    await expect(row.getByTestId("send-face-message-toggle")).toHaveCount(0);
    await expect(row.getByTestId("needs-you-proposal-change")).toHaveText(
      "Details",
    );
    await expect(row.getByTestId("needs-you-proposal-run")).toHaveText("Send");
    await expect(row.getByTestId("needs-you-proposal-not-now")).toHaveText(
      "Not now",
    );
    const measured = await faceMeasure(row);
    record80b(`face-one-line-${scheme}`, measured);
    expect(measured.gapUnderWho).toBeGreaterThanOrEqual(7.5);
    expect(measured.gapUnderWho).toBeLessThanOrEqual(8.5);
    expect(measured.textSizeRem).toBe(0.875);
    expect(measured.lineHeightPx).toBe(20);
    expect(measured.weight).toBe("400");
    expect(measured.textLeftFromBar).toBe(10);
    await shot80b(page, `S1-send-one-line-closed-1311-${scheme}`);
    // The same message's details: open, then the face's Send sends it.
    await row.getByTestId("needs-you-proposal-change").click();
    await expect(page.getByTestId("runtime-task-confirmation")).toBeVisible();
    await shot80b(page, `S1-send-one-line-details-1311-${scheme}`);
    await row.getByTestId("needs-you-proposal-run").click();
    await expect(row).toHaveCount(0);
    expect(await responses(page)).toEqual([
      {
        proposalId: "runtime-task-proposal-1",
        approved: true,
        runtimeFamily: "claude_code",
        workingFolder: TARGET_FOLDER,
        permissionMode: "normal",
      },
    ]);
  });

  test(`a three-line send shows whole on its face (${scheme})`, async ({
    page,
  }) => {
    const row = await raiseFace(page, sendProposal(THREE), { light });
    await expect(row.getByTestId("send-face-message")).toHaveText(THREE);
    await expect(row.getByTestId("send-face-message-toggle")).toHaveCount(0);
    const measured = await faceMeasure(row);
    record80b(`face-three-lines-${scheme}`, measured);
    expect(measured.linesShown).toBe(3);
    await shot80b(page, `S3-send-three-lines-closed-1311-${scheme}`);
    await row.getByTestId("needs-you-proposal-change").click();
    await expect(page.getByTestId("runtime-task-confirmation")).toBeVisible();
    await shot80b(page, `S3-send-three-lines-details-1311-${scheme}`);
  });

  test(`a twelve-line send: three on its face, Show all keeps Send in view (${scheme})`, async ({
    page,
  }) => {
    const row = await raiseFace(page, sendProposal(TWELVE), { light });
    const toggle = row.getByTestId("send-face-message-toggle");
    await expect(toggle).toHaveText("Show all · 12 lines");
    const closed = await faceMeasure(row);
    record80b(`face-twelve-closed-${scheme}`, closed);
    expect(closed.linesShown).toBe(3);
    // Cut with an ellipsis, never silently.
    await expect(row.getByTestId("send-face-message")).toHaveCSS(
      "-webkit-line-clamp",
      "3",
    );
    await shot80b(page, `S12-send-twelve-lines-closed-1311-${scheme}`);
    await toggle.click();
    await expect(toggle).toHaveText("Show less");
    // Show all shows all, in place: twelve of twelve lines, nothing inside
    // the ask scrolling or clipping it (WP-80b round 2).
    await expect(row.getByRole("region")).toHaveCount(0);
    await expect
      .poll(async () => (await messageWhole(row)).firstLineInView)
      .toBe(true);
    const opened = await messageWhole(row);
    expect(opened).toMatchObject({
      lines: 12,
      clamped: false,
      clippers: [],
      firstLineInView: true,
    });
    await expect(row.getByTestId("send-face-message")).toHaveText(TWELVE);
    record80b(`face-twelve-open-${scheme}`, opened);
    await shot80b(page, `S12-send-twelve-lines-show-all-1311-${scheme}`);
    // Show less brings the face's top back into view.
    await toggle.click();
    await expect(toggle).toHaveText("Show all · 12 lines");
    await expect
      .poll(() => stackHolds(page, "runtime-task-proposal-row"))
      .toMatchObject({ topInside: true });
    // Details open: App, Permissions, Working folder and the note, whole
    // above the message box.
    await row.getByTestId("needs-you-proposal-change").click();
    const card = page.getByTestId("runtime-task-confirmation");
    await expect(card).toBeVisible();
    await expect
      .poll(
        async () =>
          (await stackHolds(page, "runtime-task-confirmation"))?.inside,
      )
      .toBe(true);
    const details = await stackHolds(page, "runtime-task-confirmation");
    expect(details?.aboveComposer).toBe(true);
    record80b(`face-twelve-details-${scheme}`, details);
    await shot80b(page, `S12-send-twelve-lines-details-1311-${scheme}`);
  });
}

test("a send's details have no X, no answer and no message of their own", async ({
  page,
}) => {
  const row = await raiseFace(page, sendProposal(THREE));
  const link = row.getByTestId("needs-you-proposal-change");
  await link.click();
  await expect(link).toHaveText("Hide details");
  const card = page.getByTestId("runtime-task-confirmation");
  await expect(card).toBeVisible();
  // Its facts only: App, Permissions, Working folder, the note.
  await expect(card).toContainText("App");
  await expect(card).toContainText("Permissions");
  await expect(card).toContainText("Working folder");
  await expect(card).toContainText(
    "This sends your message to Claude Code, which does the work from there.",
  );
  await expect(card.getByTestId("runtime-task-message")).toHaveCount(0);
  await expect(card).not.toContainText("Requested with");
  await expect(card).not.toContainText("Please tighten");
  // Nothing in it answers the ask: no X, no Cancel, no Send.
  await expect(card.getByRole("button")).toHaveCount(0);
  await expect(
    page.getByTestId("room-stack").getByRole("button", { name: "Close" }),
  ).toHaveCount(0);
  await link.click();
  await expect(card).toHaveCount(0);
  expect(await responses(page)).toEqual([]);
});

test("a new task's details have no X and nothing in them can decline", async ({
  page,
}) => {
  // A shorter window, so the opened details cut the stack: without their
  // heading and plate (R5) they fit whole in a 995px window.
  const row = await raiseFace(page, proposal(), {
    pickedFolder: PICKED_FOLDER,
    viewport: { width: 1311, height: 720 },
  });
  await expect(row.getByTestId("needs-you-proposal-run")).toHaveText("Run");
  await row.getByTestId("needs-you-proposal-change").click();
  const card = page.getByTestId("runtime-task-confirmation");
  await expect(card).toBeVisible();
  await expect(card.getByRole("button", { name: "Close" })).toHaveCount(0);
  await expect(
    card.getByRole("button", { name: /^(Cancel|Run|Not now)$/ }),
  ).toHaveCount(0);
  // Its only button is the folder picker: pressing it declines nothing.
  const buttons = await card
    .getByRole("button")
    .evaluateAll((all) => all.map((button) => button.textContent?.trim()));
  expect(buttons).toEqual([PRIOR_FOLDER]);
  await card.getByRole("button").click();
  await expect(card.getByText(PICKED_FOLDER)).toBeVisible();
  expect(await responses(page)).toEqual([]);
  // Details open and the stack cut: the cut shows its scrollbar (Decided 5).
  const stack = page.getByTestId("room-stack");
  const cut = await stack.evaluate((element) => {
    const body = element.querySelector<HTMLElement>(".luca-room-stack__body");
    return body ? body.scrollHeight > body.clientHeight + 1 : null;
  });
  expect(cut).toBe(true);
  await expect(stack.getByTestId("room-stack-scrollbar")).toBeVisible();
  record80b("new-task-details-scrollbar", {
    cut,
    bar: await stack
      .getByTestId("room-stack-scrollbar")
      .evaluate((bar) => bar.getBoundingClientRect().toJSON()),
  });
  await shot80b(page, "T-new-task-details-1311x720-dark");
  // Details closed: no scrollbar.
  await row.getByTestId("needs-you-proposal-change").click();
  await expect(card).toHaveCount(0);
  await expect(stack.getByTestId("room-stack-scrollbar")).toBeHidden();
});

test("the face's Run carries what the details' pickers say now", async ({
  page,
}) => {
  const row = await raiseFace(page, proposal(), {
    pickedFolder: PICKED_FOLDER,
  });
  // Before anything is chosen, the face says the defaults.
  await expect(row.getByTestId("needs-you-defaults")).toContainText(
    "last-used",
  );
  await row.getByTestId("needs-you-proposal-change").click();
  const card = page.getByTestId("runtime-task-confirmation");
  await card.getByRole("button", { name: PRIOR_FOLDER }).click();
  await expect(card.getByText(PICKED_FOLDER)).toBeVisible();
  // Folding the details away keeps what they said, on the face too.
  await row.getByTestId("needs-you-proposal-change").click();
  await expect(card).toHaveCount(0);
  await expect(row.getByTestId("needs-you-defaults")).toContainText("picked");
  // Open again: the picker still says it.
  await row.getByTestId("needs-you-proposal-change").click();
  await expect(card.getByText(PICKED_FOLDER)).toBeVisible();
  await row.getByTestId("needs-you-proposal-run").click();
  await expect(row).toHaveCount(0);
  expect(await responses(page)).toEqual([
    {
      proposalId: "runtime-task-proposal-1",
      approved: true,
      runtimeFamily: "claude_code",
      workingFolder: PICKED_FOLDER,
      permissionMode: "normal",
    },
  ]);
});

for (const light of [false, true]) {
  const scheme = light ? "light" : "dark";
  test(`Needs you: a send's face, and details with no X (${scheme})`, async ({
    page,
  }) => {
    await raiseFace(page, sendProposal(THREE), { light });
    await page.getByTestId("rail-needs-you").getByRole("button").click();
    const card = page.getByTestId("needs-you-card");
    await expect(card).toBeVisible();
    const item = card.locator('li[data-needs-kind="proposal"]');
    await expect(item).toHaveCount(1);
    // The room after the name, outside its quotes.
    await expect(item.locator(".luca-place-row-summary")).toHaveText(
      `Luca asks to send this to “Release notes” · ${DM}`,
    );
    await expect(item.getByTestId("send-face-message")).toHaveText(THREE);
    await expect(item.getByTestId("needs-you-proposal-run")).toHaveText("Send");
    const measured = await faceMeasure(item);
    record80b(`needs-you-send-face-${scheme}`, measured);
    expect(measured.textSizeRem).toBe(0.875);
    expect(measured.lineHeightPx).toBe(20);
    await shot80b(page, `NYS-needs-you-send-closed-1311-${scheme}`);
    const link = item.getByTestId("needs-you-proposal-change");
    await link.click();
    await expect(link).toHaveText("Hide details");
    const details = item.getByTestId("runtime-task-confirmation");
    await expect(details).toBeVisible();
    await expect(details.getByRole("button")).toHaveCount(0);
    await expect(details).not.toContainText("Requested with");
    await shot80b(page, `NYS-needs-you-send-details-1311-${scheme}`);
    expect(await responses(page)).toEqual([]);
  });
}

/** A proposal raised after the first, as the host would. */
async function emitProposal(page: Page, request: RuntimeTaskProposal) {
  await page.evaluate((request) => {
    const state = window.__RUNTIME_TASK_CARD_TEST__;
    if (!state || !window.__BUZZ_E2E_EMIT_TAURI_EVENT__)
      throw new Error("No host event boundary.");
    state.proposals[request.proposalId] = request;
    window.__BUZZ_E2E_EMIT_TAURI_EVENT__(
      "luca://runtime-task-proposal",
      request,
    );
  }, request);
}

const CONTINUE_TEXT =
  "Pick up where the install guide left off.\nKeep the known issues at the end.";

/** A saved session continued, carrying the text it sends (WP-89). */
function continueProposal(
  message: string | undefined,
  overrides: Partial<RuntimeTaskProposal> = {},
) {
  return proposal({
    operation: "continue_session",
    runtimeFamily: "claude_code",
    sourceId: "opaque-source-ref",
    sessionId: "opaque-session-ref",
    targetLabel: "Install guide",
    targetWorkingFolder: TARGET_FOLDER,
    summary: "Finish the install guide",
    ...(message === undefined ? {} : { message }),
    ...overrides,
  });
}

test("Needs you: a permission, a send, a continue and a new task each decline first and go ahead last", async ({
  page,
}) => {
  await raiseFace(page, sendProposal(THREE), {
    permissions: [roomPermission()],
  });
  // A continue in the same conversation, a new task in another.
  await emitProposal(
    page,
    continueProposal(CONTINUE_TEXT, { proposalId: "runtime-task-proposal-3" }),
  );
  await emitProposal(
    page,
    proposal({
      proposalId: "runtime-task-proposal-2",
      conversationId: ROOM_ID,
    }),
  );
  await page.getByTestId("rail-needs-you").getByRole("button").click();
  const card = page.getByTestId("needs-you-card");
  await expect(card.locator("li.luca-ask")).toHaveCount(4);
  const rows = await card.locator("li.luca-ask").evaluateAll((items) =>
    items.map((item) => ({
      kind: item.getAttribute("data-needs-kind"),
      answers: [...item.querySelectorAll(".luca-ask-answers button")].map(
        (button) => button.textContent?.trim(),
      ),
    })),
  );
  record80b("needs-you-order", rows);
  const ask = (kind: string, title: RegExp) =>
    card.locator(`li[data-needs-kind="${kind}"]`).filter({ hasText: title });
  const answers = (kind: string, title: RegExp) =>
    ask(kind, title).locator(".luca-ask-answers button").allTextContents();
  expect(await answers("permission", /Edit settings\.json/)).toEqual([
    "Deny",
    "Allow once",
  ]);
  expect(await answers("proposal", /Tighten the release notes/)).toEqual([
    "Not now",
    "Send",
  ]);
  expect(await answers("proposal", /Finish the install guide/)).toEqual([
    "Not now",
    "Continue",
  ]);
  expect(await answers("proposal", /Update the release notes/)).toEqual([
    "Not now",
    "Run",
  ]);
  // The send and the continue each show the words they put in, whole.
  await expect(
    ask("proposal", /Finish the install guide/).getByTestId(
      "send-face-message",
    ),
  ).toHaveText(CONTINUE_TEXT);
  await expect(
    ask("proposal", /Tighten the release notes/).getByTestId(
      "send-face-message",
    ),
  ).toHaveText(THREE);
  await shot80b(page, "NYO-needs-you-order-1311-dark");
  expect(await responses(page)).toEqual([]);
});

/** A continue's face where it is drawn: its words, read the same way on every
 *  page (WP-89). */
async function continueFace(item: Locator) {
  return item.evaluate((li) => ({
    title: li.querySelector(".luca-place-row-title")?.textContent ?? null,
    lead: li.querySelector(".luca-send-to__lead")?.textContent ?? null,
    session:
      li.querySelector("[data-testid='send-face-session']")?.textContent ??
      null,
    quotes: [...li.querySelectorAll(".luca-send-to__quote")].map(
      (each) => each.textContent,
    ),
    withThis:
      li
        .querySelector(".luca-send-to__rest")
        ?.textContent?.startsWith(" with this") ?? false,
    message:
      li.querySelector("[data-testid='send-face-message']")?.textContent ??
      null,
    answers: [...li.querySelectorAll(".luca-ask-answers button")].map(
      (button) => button.textContent?.trim(),
    ),
  }));
}

test("a continue reads the same wherever it is drawn: the room, Needs you, the Notebook and Home", async ({
  page,
}) => {
  const room = await raiseFace(page, continueProposal(CONTINUE_TEXT), {
    homeBase: true,
  });
  const expected = {
    title: "Finish the install guide",
    lead: "Luca asks to continue ",
    session: "Install guide",
    quotes: ["“", "”"],
    withThis: true,
    message: CONTINUE_TEXT,
    answers: ["Not now", "Continue"],
  };
  const read: Record<string, unknown> = { room: await continueFace(room) };
  expect(read.room).toEqual(expected);
  await page.getByTestId("rail-needs-you").getByRole("button").click();
  const needs = page
    .getByTestId("needs-you-card")
    .locator('li[data-needs-kind="proposal"]');
  await expect(needs).toHaveCount(1);
  read.needs = await continueFace(needs);
  await page.evaluate((luca) => {
    window.location.hash = `#/agents?profile=${luca}`;
  }, LUCA);
  const notebook = page.getByTestId("mind-asks").locator("li.luca-ask");
  await expect(notebook).toHaveCount(1, { timeout: 20_000 });
  read.notebook = await continueFace(notebook);
  await page.evaluate(() => {
    window.location.hash = "#/dashboard";
  });
  const home = page
    .getByTestId("home-base")
    .locator("li.luca-ask")
    .filter({ hasText: "Finish the install guide" });
  await expect(home).toHaveCount(1, { timeout: 20_000 });
  read.home = await continueFace(home);
  record80b("continue-everywhere", read);
  expect(read.needs).toEqual(expected);
  expect(read.notebook).toEqual(expected);
  expect(read.home).toEqual(expected);
  expect(await responses(page)).toEqual([]);
});

test("a continue an older host sent without its words names its session and makes nothing up", async ({
  page,
}) => {
  const row = await raiseFace(page, continueProposal(undefined));
  const face = await continueFace(row);
  expect(face).toEqual({
    title: "Finish the install guide",
    lead: "Luca asks to continue ",
    session: "Install guide",
    quotes: ["“", "”"],
    withThis: false,
    message: null,
    answers: ["Not now", "Continue"],
  });
  await expect(row.getByTestId("send-face-to")).toHaveText(
    "Luca asks to continue “Install guide”",
  );
  await expect(row).not.toContainText("First line");
});

test("Needs you: a new task's details cannot decline, and Run carries the picker", async ({
  page,
}) => {
  await raiseFace(page, proposal(), { pickedFolder: PICKED_FOLDER });
  await page.getByTestId("rail-needs-you").getByRole("button").click();
  const item = page
    .getByTestId("needs-you-card")
    .locator('li[data-needs-kind="proposal"]');
  await item.getByTestId("needs-you-proposal-change").click();
  const details = item.getByTestId("runtime-task-confirmation");
  await expect(details).toBeVisible();
  await expect(details.getByRole("button", { name: "Close" })).toHaveCount(0);
  await expect(
    details.getByRole("button", { name: /^(Cancel|Run|Not now)$/ }),
  ).toHaveCount(0);
  await details.getByRole("button", { name: PRIOR_FOLDER }).click();
  await expect(details.getByText(PICKED_FOLDER)).toBeVisible();
  expect(await responses(page)).toEqual([]);
  await item.getByTestId("needs-you-proposal-run").click();
  await expect
    .poll(() => responses(page))
    .toEqual([
      {
        proposalId: "runtime-task-proposal-1",
        approved: true,
        runtimeFamily: "claude_code",
        workingFolder: PICKED_FOLDER,
        permissionMode: "normal",
      },
    ]);
});

test("an older host's send says its summary is the first line", async ({
  page,
}) => {
  await open(page, { tasks: [priorTask()] });
  const card = await raise(
    page,
    proposal({
      operation: "send_message",
      runtimeFamily: "codex",
      sourceId: "opaque-source-ref",
      sessionId: "opaque-session-ref",
      targetLabel: "The exact requested Codex session",
      targetWorkingFolder: TARGET_FOLDER,
    }),
  );
  await expect(card).toContainText(
    "First line: Update the release notes for beta 7.",
  );
  await expect(card.getByTestId("runtime-task-message")).toHaveCount(0);
});

test("saved-session continuation offers Continue, not a new task or target override", async ({
  page,
}) => {
  await open(page, { runtimeStatusFails: true });
  const card = await raise(
    page,
    proposal({
      operation: "continue_session",
      runtimeFamily: "codex",
      sourceId: "opaque-source-ref",
      sessionId: "opaque-saved-session-ref",
      targetLabel: "Saved Codex work",
      targetWorkingFolder: TARGET_FOLDER,
    }),
  );
  await expect(
    card.getByRole("button", { name: "Run", exact: true }),
  ).toHaveCount(0);
  await expect(
    card.getByRole("button", { name: "Continue", exact: true }),
  ).toBeEnabled();
  await expect(card).toContainText(
    "If this session is open in another window, close it there first.",
  );
  // Luca asked for this one: the card says so.
  await expect(card).toContainText("Requested with Luca");
  await expect(card).not.toContainText("open anywhere else");
  await expect(card).toContainText(
    "Luca adds one short summary to the conversation it was asked in. Nothing else starts.",
  );
  await captureMockState(page, "runtime-task-continue-confirmation.png");
  await card.getByRole("button", { name: "Continue", exact: true }).click();
  expect(await responses(page)).toEqual([
    {
      proposalId: "runtime-task-proposal-1",
      approved: true,
      runtimeFamily: "codex",
      workingFolder: TARGET_FOLDER,
      permissionMode: "normal",
    },
  ]);
});

test("missing native refs never fall back to the prior task folder", async ({
  page,
}) => {
  await open(page, { tasks: [priorTask()], pickedFolder: PICKED_FOLDER });
  const card = await raise(
    page,
    proposal({
      operation: "send_message",
      runtimeFamily: "codex",
      targetLabel: "Unresolved native target",
      targetWorkingFolder: TARGET_FOLDER,
    }),
  );
  await expect(card.getByRole("alert")).toContainText("nothing will be sent");
  const compact = page.getByTestId("needs-you-proposal-run");
  if (await compact.count()) await expect(compact).toBeDisabled();
  await expect(
    card.getByRole("button", { name: "Send", exact: true }),
  ).toBeDisabled();
  await expect(card.getByRole("combobox", { name: "App" })).toHaveCount(0);
  await expect(card.getByText(PRIOR_FOLDER, { exact: true })).toHaveCount(0);
  expect(await responses(page)).toEqual([]);
});

for (const state of ["awaiting_native", "interrupted", "failed"] as const) {
  test(`native ${state} remains a handoff without result, Stop or Retry`, async ({
    page,
  }) => {
    const native = priorTask({
      taskId: `native-${state}`,
      state,
      runtimeFamily: "codex",
      operation: "send_message",
      controlOwner: "native_app",
      targetLabel: "Exact app-owned Codex work",
      targetSessionRef: "opaque-session-ref",
      workingFolder: TARGET_FOLDER,
      canRetry: true,
      deliveryState: "retryable",
      deliveryCanRetry: true,
    });
    await open(page, { tasks: [native] });
    const receipt = page.getByTestId("runtime-task-result-receipt");
    await expect(receipt).toBeVisible();
    // The one mapping's words (WP-80), as every place says them; a ring or
    // a filled dot is said to a screen reader too (WP-80b round 2).
    const said =
      state === "awaiting_native"
        ? "Delivered"
        : state === "interrupted"
          ? "Not sure it arrived"
          : "Not delivered";
    const tag = receipt.getByTestId("receipt-followed-tag");
    await expect(tag.locator(".luca-followed-tag__text")).toHaveText(said);
    await expect(tag).toHaveText(
      state === "awaiting_native" ? said : `${said}, needs a look`,
    );
    await expect(receipt).not.toContainText("Completed with");
    await expect(receipt).not.toContainText("Stopped with");
    await expect(
      page.getByRole("button", { name: "Stop", exact: true }),
    ).toHaveCount(0);
    await expect(
      page.getByRole("button", { name: "Retry", exact: true }),
    ).toHaveCount(0);
    await expect(
      receipt.getByRole("button", { name: "Review task result" }),
    ).toHaveCount(0);
    await expect(
      receipt.getByRole("button", { name: "Retry resident synthesis" }),
    ).toHaveCount(0);
    await expect(
      receipt.getByRole("button", { name: "Retry result summary" }),
    ).toHaveCount(0);
    await expect(receipt).not.toContainText("Resident summary");
    if (state === "awaiting_native") {
      await captureMockState(page, "runtime-task-native-handoff.png");
    }
    await receipt
      .getByRole("button", { name: "Open in Codex", exact: true })
      .click();
    const calls = await page.evaluate(
      () => window.__RUNTIME_TASK_CARD_TEST__?.calls ?? [],
    );
    expect(
      calls
        .filter((call) => call.command === "open_runtime_task_native_session")
        .map((call) => call.payload),
    ).toEqual([{ taskId: native.taskId }]);
    expect(
      calls.filter((call) =>
        [
          "get_runtime_task_result",
          "retry_runtime_task",
          "retry_runtime_task_delivery",
          "cancel_runtime_task",
        ].includes(call.command),
      ),
    ).toEqual([]);
  });
}

for (const state of ["awaiting_native", "interrupted", "failed"] as const) {
  test(`Claude native ${state} never implies completion, synthesis or owned control`, async ({
    page,
  }) => {
    const native = priorTask({
      taskId: `claude-native-${state}`,
      summary: "Exact external Claude follow-up",
      state,
      runtimeFamily: "claude_code",
      operation: "send_message",
      controlOwner: "native_app",
      targetLabel: "Exact native Claude Code work",
      targetSessionRef: "opaque-claude-session-ref",
      workingFolder: TARGET_FOLDER,
      // Even an inconsistent retry/delivery hint must not manufacture
      // ownership or a completed result for an external native session.
      canRetry: true,
      deliveryState: "retryable",
      deliveryCanRetry: true,
    });
    await open(page, { tasks: [native] });
    const receipt = page.getByTestId("runtime-task-result-receipt");
    // The one mapping's words (WP-80); the engineering sentence is gone
    // (decision 11).
    const label =
      state === "awaiting_native"
        ? "Delivered"
        : state === "interrupted"
          ? "Not sure it arrived"
          : "Not delivered";
    await expect(receipt).toBeVisible();
    const tag = receipt.getByTestId("receipt-followed-tag");
    await expect(tag.locator(".luca-followed-tag__text")).toHaveText(label);
    await expect(tag).toHaveText(
      state === "awaiting_native" ? label : `${label}, needs a look`,
    );
    await expect(receipt).not.toContainText("Handle approvals");
    await expect(receipt).not.toContainText("not observing");
    await expect(receipt).not.toContainText("Completed with");
    await expect(receipt).not.toContainText("Stopped with");
    await expect(receipt).not.toContainText("Resident summary");
    await expect(page.locator(".luca-runtime-task-item")).toHaveCount(0);
    for (const name of ["Stop", "Retry", "Open in Codex"]) {
      await expect(page.getByRole("button", { name, exact: true })).toHaveCount(
        0,
      );
    }
    for (const name of [
      "Review task result",
      "Retry resident synthesis",
      "Retry result summary",
    ]) {
      await expect(receipt.getByRole("button", { name })).toHaveCount(0);
    }
    // The title button is inert on a handoff: clicking it cannot fetch a
    // result or dispatch manual synthesis under the initiating resident. A
    // hand-off's title is its session's name (WP-80, as its row's is).
    await receipt
      .getByText(native.targetLabel ?? native.summary, { exact: true })
      .click();
    await expect(receipt).toContainText(label);
    await expect(receipt.locator("pre")).toHaveCount(0);
    const calls = await page.evaluate(
      () => window.__RUNTIME_TASK_CARD_TEST__?.calls ?? [],
    );
    expect(
      calls.filter((call) =>
        [
          "get_runtime_task_result",
          "retry_runtime_task",
          "retry_runtime_task_delivery",
          "cancel_runtime_task",
          "open_runtime_task_native_session",
          "start_runtime_task",
          "send_channel_message",
          "send_message",
        ].includes(call.command),
      ),
    ).toEqual([]);
    expect(
      browserMessages
        .get(page)
        ?.filter((message) => message.kind === "pageerror"),
    ).toEqual([]);
  });
}

for (const [deliveryState, notice] of [
  ["pending_synthesis", "Resident summary queued for this conversation."],
  ["synthesizing", "Preparing the resident summary for this conversation."],
  [
    "prepared",
    "Resident summary prepared; not yet submitted to this conversation.",
  ],
  [
    "submitted",
    "Resident summary submitted; publication is not yet confirmed.",
  ],
  ["published", "Resident summary published in this conversation."],
] as const) {
  test(`a ${deliveryState} summary does not expose the legacy owner-send retry`, async ({
    page,
  }) => {
    await open(page, {
      tasks: [priorTask({ deliveryState, deliveryCanRetry: false })],
    });
    const receipt = page.getByTestId("runtime-task-result-receipt");
    await expect(receipt.getByRole("status")).toHaveText(notice);
    await expect(
      receipt.getByRole("button", { name: "Retry resident synthesis" }),
    ).toHaveCount(0);
    await expect(
      receipt.getByRole("button", { name: "Retry result summary" }),
    ).toHaveCount(0);
    if (deliveryState !== "published") {
      await expect(receipt).not.toContainText("Resident summary published");
    }
    if (deliveryState === "prepared" || deliveryState === "published") {
      await captureMockState(page, `runtime-task-summary-${deliveryState}.png`);
    }
  });
}

test("authorized summary retry only retries delivery for the exact completed task", async ({
  page,
}) => {
  const complete = priorTask({
    deliveryState: "retryable",
    deliveryCanRetry: true,
  });
  await open(page, { tasks: [complete] });
  const receipt = page.getByTestId("runtime-task-result-receipt");
  await expect(receipt).toContainText("Resident summary needs attention");
  await expect(
    receipt.getByRole("button", { name: "Retry resident synthesis" }),
  ).toHaveCount(0);
  await captureMockState(page, "runtime-task-summary-retry.png");
  await receipt.getByRole("button", { name: "Retry result summary" }).click();
  await expect(receipt.getByRole("status")).toHaveText(
    "Resident summary queued for this conversation.",
  );
  await expect(
    receipt.getByRole("button", { name: "Retry result summary" }),
  ).toHaveCount(0);
  const calls = await page.evaluate(
    () => window.__RUNTIME_TASK_CARD_TEST__?.calls ?? [],
  );
  expect(
    calls
      .filter((call) => call.command === "retry_runtime_task_delivery")
      .map((call) => call.payload),
  ).toEqual([{ taskId: complete.taskId }]);
  expect(
    calls.filter((call) =>
      [
        "retry_runtime_task",
        "start_runtime_task",
        "cancel_runtime_task",
        "get_runtime_task_result",
      ].includes(call.command),
    ),
  ).toEqual([]);
  expect(
    calls.some((call) =>
      JSON.stringify(call.payload).includes("Please synthesize the completed"),
    ),
  ).toBe(false);
});

test("summary retry uses its command receipt even when the event is missed", async ({
  page,
}) => {
  const complete = priorTask({
    deliveryState: "retryable",
    deliveryCanRetry: true,
  });
  await open(page, { tasks: [complete], suppressDeliveryEvents: true });
  const receipt = page.getByTestId("runtime-task-result-receipt");
  await receipt.getByRole("button", { name: "Retry result summary" }).click();
  await expect(receipt.getByRole("status")).toHaveText(
    "Resident summary queued for this conversation.",
  );
  await expect(
    receipt.getByRole("button", { name: "Retry result summary" }),
  ).toHaveCount(0);
  const calls = await page.evaluate(
    () => window.__RUNTIME_TASK_CARD_TEST__?.calls ?? [],
  );
  expect(
    calls.filter((call) => call.command === "retry_runtime_task_delivery"),
  ).toHaveLength(1);
  expect(
    calls.filter(
      (call) =>
        call.command === "start_runtime_task" ||
        call.command === "retry_runtime_task",
    ),
  ).toEqual([]);
});

test("a result summary cannot retry without native delivery authority", async ({
  page,
}) => {
  await open(page, {
    tasks: [priorTask({ deliveryState: "retryable", deliveryCanRetry: false })],
  });
  const receipt = page.getByTestId("runtime-task-result-receipt");
  await expect(receipt).toContainText("Resident summary needs attention");
  await expect(
    receipt.getByRole("button", { name: "Retry result summary" }),
  ).toHaveCount(0);
  await expect(
    receipt.getByRole("button", { name: "Retry resident synthesis" }),
  ).toHaveCount(0);
});

test("a legacy receipt retains its explicit manual resident synthesis action", async ({
  page,
}) => {
  await open(page, { tasks: [priorTask()] });
  const receipt = page.getByTestId("runtime-task-result-receipt");
  await expect(
    receipt.getByRole("button", { name: "Retry resident synthesis" }),
  ).toBeEnabled();
  await expect(
    receipt.getByRole("button", { name: "Retry result summary" }),
  ).toHaveCount(0);
  await expect(receipt.getByRole("status")).toHaveCount(0);
});

for (const action of ["summary", "native session"] as const) {
  test(`a pending ${action} action stays with its own task receipt`, async ({
    page,
  }) => {
    const overrides: Partial<RuntimeTaskProjection> =
      action === "summary"
        ? { deliveryState: "retryable", deliveryCanRetry: true }
        : {
            runtimeFamily: "codex",
            operation: "send_message",
            controlOwner: "native_app",
            state: "awaiting_native",
          };
    const first = priorTask({
      ...overrides,
      taskId: `pending-${action}-first`,
      summary: "First action receipt.",
      startedAt: "2026-09-01T00:00:02Z",
    });
    const second = priorTask({
      ...overrides,
      taskId: `pending-${action}-second`,
      summary: "Second action receipt.",
    });
    await open(page, {
      tasks: [first, second],
      heldReceiptActions: [first.taskId, second.taskId],
      suppressDeliveryEvents: true,
    });
    const receipt = page.getByTestId("runtime-task-result-receipt");
    const button = receipt.getByRole("button", {
      name: action === "summary" ? "Retry result summary" : "Open in Codex",
      exact: true,
    });
    await expect(receipt).toContainText(first.summary);
    await button.click();
    await page.waitForFunction(
      (id) =>
        Boolean(window.__RUNTIME_TASK_CARD_TEST__?.pendingReceiptActions[id]),
      first.taskId,
    );
    await receipt.getByRole("button", { name: "Dismiss task receipt" }).click();
    await expect(receipt).toContainText(second.summary);
    await expect(button).toBeEnabled();
    await button.click();
    await page.waitForFunction(
      (id) =>
        Boolean(window.__RUNTIME_TASK_CARD_TEST__?.pendingReceiptActions[id]),
      second.taskId,
    );
    await page.evaluate((id) => {
      window.__RUNTIME_TASK_CARD_TEST__?.pendingReceiptActions[id]?.();
    }, first.taskId);
    await page.waitForFunction(
      () => window.__RUNTIME_TASK_CARD_TEST__?.completedReceiptActions === 1,
    );
    // The old task's completion must not clear the new task's busy state.
    const pending = receipt.getByRole("button", {
      name: action === "summary" ? "Retry result summary" : "Opening…",
      exact: true,
    });
    await expect(pending).toBeDisabled();
    await page.evaluate((id) => {
      window.__RUNTIME_TASK_CARD_TEST__?.pendingReceiptActions[id]?.();
    }, second.taskId);
    await page.waitForFunction(
      () => window.__RUNTIME_TASK_CARD_TEST__?.completedReceiptActions === 2,
    );
    if (action === "native session") await expect(button).toBeEnabled();
    else await expect(receipt).toContainText("Resident summary queued");
  });
}

test("a late raw result cannot cross from a dismissed receipt into another task", async ({
  page,
}) => {
  const first = priorTask({
    taskId: "result-first",
    summary: "First result receipt.",
    startedAt: "2026-09-01T00:00:02Z",
  });
  const second = priorTask({
    taskId: "result-second",
    summary: "Second result receipt.",
  });
  await open(page, {
    tasks: [first, second],
    heldResultTaskIds: [first.taskId],
    resultBodies: {
      [first.taskId]: "PRIVATE_FIRST_RESULT",
      [second.taskId]: "EXACT_SECOND_RESULT",
    },
  });
  const receipt = page.getByTestId("runtime-task-result-receipt");
  await expect(receipt).toContainText(first.summary);
  await receipt
    .getByRole("button", { name: "Review task result", exact: true })
    .click();
  await page.waitForFunction(
    (id) =>
      Boolean(window.__RUNTIME_TASK_CARD_TEST__?.pendingResultResolvers[id]),
    first.taskId,
  );
  await receipt
    .getByRole("button", { name: "Dismiss task receipt", exact: true })
    .click();
  await expect(receipt).toContainText(second.summary);
  await receipt
    .getByRole("button", { name: "Review task result", exact: true })
    .click();
  await expect(receipt).toContainText("EXACT_SECOND_RESULT");
  await page.evaluate(async (id) => {
    window.__RUNTIME_TASK_CARD_TEST__?.pendingResultResolvers[id]?.();
    await new Promise<void>((resolve) =>
      requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
    );
  }, first.taskId);
  await page.waitForFunction(
    () => window.__RUNTIME_TASK_CARD_TEST__?.completedResultCalls === 2,
  );
  await expect(receipt).toContainText("EXACT_SECOND_RESULT");
  await expect(receipt).not.toContainText("PRIVATE_FIRST_RESULT");
});

for (const invalid of ["task_id", "completion_state"] as const) {
  test(`raw result rejects an uncorrelated ${invalid} reply`, async ({
    page,
  }) => {
    const task = priorTask({
      taskId: `invalid-result-${invalid}`,
      summary: "Exact raw-result fixture.",
    });
    await open(page, {
      tasks: [task],
      resultBodies: { [task.taskId]: "UNVERIFIED_RESULT_BODY" },
      resultTaskIdOverrides:
        invalid === "task_id" ? { [task.taskId]: "different-task" } : {},
      resultStateOverrides:
        invalid === "completion_state" ? { [task.taskId]: "failed" } : {},
    });
    const receipt = page.getByTestId("runtime-task-result-receipt");
    await receipt
      .getByRole("button", { name: "Review task result", exact: true })
      .click();
    await expect(receipt.getByRole("alert")).toHaveText(
      "The task result could not be verified.",
    );
    await expect(receipt).not.toContainText("UNVERIFIED_RESULT_BODY");
  });
}

function activeOwnedTask() {
  return priorTask({
    taskId: "exact-stop-fixture",
    runtimeFamily: "codex",
    controlOwner: "polyphonic",
    operation: "new_task",
    summary: "Exact owned Stop fixture.",
    state: "active",
    currentStep: "Working in exact Stop fixture",
    completedAt: null,
  });
}

test("an accepted Stop merges its exact receipt even when the native event is missed", async ({
  page,
}) => {
  const task = activeOwnedTask();
  await open(page, { tasks: [task], suppressStopEvents: true });
  const item = page.locator(".luca-runtime-task-item");
  await item.getByRole("button", { name: "Stop", exact: true }).click();
  await expect(item).toHaveAttribute("data-activity-state", "stopping");
  await expect(item.locator(".luca-followed-tag")).toHaveText("Stopping");
  const stoppedIds = await page.evaluate(() =>
    window.__RUNTIME_TASK_CARD_TEST__?.calls
      .filter((call) => call.command === "cancel_runtime_task")
      .map((call) => (call.payload as { taskId: string }).taskId),
  );
  expect(stoppedIds).toEqual([task.taskId]);
});

test("a rejected Stop is visible and does not invent a stopped state", async ({
  page,
}) => {
  await open(page, {
    tasks: [activeOwnedTask()],
    stopError: "Owner authority changed; nothing was stopped.",
  });
  const item = page.locator(".luca-runtime-task-item");
  await item.getByRole("button", { name: "Stop", exact: true }).click();
  await expect(
    page.getByText("Owner authority changed; nothing was stopped.", {
      exact: true,
    }),
  ).toBeVisible();
  await expect(item).toHaveAttribute("data-activity-state", "active");
  await expect(
    item.getByRole("button", { name: "Stop", exact: true }),
  ).toBeEnabled();
  expect(
    browserMessages
      .get(page)
      ?.filter((message) => message.kind === "pageerror"),
  ).toEqual([]);
});

test("a Stop reply for another task cannot update the requested task", async ({
  page,
}) => {
  await open(page, {
    tasks: [activeOwnedTask()],
    suppressStopEvents: true,
    stopReplyTaskId: "wrong-task",
  });
  const item = page.locator(".luca-runtime-task-item");
  await item.getByRole("button", { name: "Stop", exact: true }).click();
  await expect(
    page.getByText("The task stop receipt could not be verified.", {
      exact: true,
    }),
  ).toBeVisible();
  await expect(item).toHaveAttribute("data-activity-state", "active");
});

test("an in-flight Stop cannot be dispatched twice", async ({ page }) => {
  await open(page, {
    tasks: [activeOwnedTask()],
    holdStops: true,
    suppressStopEvents: true,
  });
  const button = page
    .locator(".luca-runtime-task-item")
    .getByRole("button", { name: "Stop", exact: true });
  await button.click();
  await expect(button).toBeDisabled();
  await button.evaluate((element: HTMLButtonElement) => element.click());
  await page.waitForFunction(
    () =>
      (window.__RUNTIME_TASK_CARD_TEST__?.pendingStopResolvers.length ?? 0) ===
      1,
  );
  expect(
    await page.evaluate(
      () =>
        window.__RUNTIME_TASK_CARD_TEST__?.calls.filter(
          (call) => call.command === "cancel_runtime_task",
        ).length,
    ),
  ).toBe(1);
  await page.evaluate(() => {
    for (const resolve of window.__RUNTIME_TASK_CARD_TEST__?.pendingStopResolvers.splice(
      0,
    ) ?? [])
      resolve();
  });
  await expect(page.locator(".luca-runtime-task-item")).toHaveAttribute(
    "data-activity-state",
    "stopping",
  );
});

test("a newer terminal event wins over a late accepted Stop command receipt", async ({
  page,
}) => {
  const task = activeOwnedTask();
  await open(page, {
    tasks: [task],
    holdStops: true,
    suppressStopEvents: true,
  });
  await page
    .locator(".luca-runtime-task-item")
    .getByRole("button", { name: "Stop", exact: true })
    .click();
  await page.waitForFunction(
    () =>
      (window.__RUNTIME_TASK_CARD_TEST__?.pendingStopResolvers.length ?? 0) ===
      1,
  );
  await page.evaluate((task) => {
    const state = window.__RUNTIME_TASK_CARD_TEST__;
    if (!state) throw new Error("No exact Stop boundary.");
    const terminal: RuntimeTaskProjection = {
      ...task,
      state: "stopped",
      currentStep: null,
      completedAt: "2026-09-01T00:01:02Z",
      updatedAt: "2026-09-01T00:01:02Z",
    };
    state.tasks = [terminal];
    window.__BUZZ_E2E_EMIT_TAURI_EVENT__?.("luca://runtime-task", terminal);
    for (const resolve of state.pendingStopResolvers.splice(0)) resolve();
  }, task);
  await page.waitForFunction(
    () => window.__RUNTIME_TASK_CARD_TEST__?.completedStopCalls === 1,
  );
  await expect(page.locator(".luca-runtime-task-item")).toHaveCount(0);
  if (await page.locator("html[data-luca-frame]").count()) {
    // An acknowledged Stop settles quietly in the home, but the real receipt
    // is still available in history. The late command must not revive it.
    await expect(page.getByTestId("runtime-task-result-receipt")).toHaveCount(
      0,
    );
    await expect(page.getByTestId("runtime-task-notice")).toHaveCount(0);
    await page.evaluate((id) => {
      window.location.hash = `#/apps/codex/tasks/${id}`;
    }, task.taskId);
    const history = page.getByTestId("app-task-card");
    await expect(history).toContainText(task.summary);
    await expect(history.getByText(/· stopped$/i)).toBeVisible();
    expect(
      await page.evaluate(
        () =>
          window.__RUNTIME_TASK_CARD_TEST__?.calls.filter(
            (call) => call.command === "cancel_runtime_task",
          ).length,
      ),
    ).toBe(1);
  } else {
    await expect(page.getByTestId("runtime-task-result-receipt")).toContainText(
      "Stopped with Codex",
    );
  }
});

test("a subscribed event survives an older list backfill and a stale update", async ({
  page,
}) => {
  const older = priorTask({
    state: "active",
    runtimeFamily: "codex",
    controlOwner: "native_app",
  });
  await open(page, { tasks: [older], holdLists: true });
  const acknowledged = {
    ...older,
    state: "awaiting_native" as const,
    updatedAt: "2026-10-04T12:00:00Z",
  };
  await page.evaluate((task) => {
    window.__BUZZ_E2E_EMIT_TAURI_EVENT__?.("luca://runtime-task", task);
  }, acknowledged);
  const receipt = page.getByTestId("runtime-task-result-receipt");
  await expect(receipt.getByTestId("receipt-followed-tag")).toHaveText(
    "Delivered",
  );
  await releaseLists(page);
  await page.evaluate((task) => {
    window.__BUZZ_E2E_EMIT_TAURI_EVENT__?.("luca://runtime-task", task);
  }, older);
  await expect(receipt.getByTestId("receipt-followed-tag")).toHaveText(
    "Delivered",
  );
});

test("a resolved proposal is not resurrected by an in-flight list", async ({
  page,
}) => {
  const request = proposal();
  await open(page, { proposals: [request], holdLists: true });
  const card = await raise(page, request);
  await card.getByRole("button", { name: "Cancel", exact: true }).click();
  await expect(card).toHaveCount(0);
  await releaseLists(page);
  await expect(card).toHaveCount(0);
  expect(await responses(page)).toEqual([
    { proposalId: request.proposalId, approved: false },
  ]);
});

// The classic layout (no shell frame) draws a send's card itself, with its
// own X and buttons and no face above it: the only surface that does (the
// app page's own card only confirms a continuation; RuntimeTaskProposal-
// Confirmation draws the form when the frame is off). The card is the
// approval there, so it must show the message itself, never cut silently.
async function raiseClassicSend(page: Page, light: boolean, message: string) {
  await page.addInitScript((light) => {
    localStorage.setItem("buzz-theme", light ? "paper" : "obsidian");
    localStorage.setItem("buzz-follow-system", "false");
  }, light);
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.setViewportSize(WIDE);
  await open(page, { tasks: [priorTask()] });
  const card = await raise(page, sendProposal(message));
  // Unfaced: no frame, no face, the card's own X and answers.
  await expect(page.locator("html[data-luca-frame]")).toHaveCount(0);
  await expect(page.getByTestId("runtime-task-proposal-row")).toHaveCount(0);
  await expect(card.getByRole("button", { name: "Close" })).toBeVisible();
  await expect(
    card.getByRole("button", { name: "Send", exact: true }),
  ).toBeVisible();
  return card;
}

for (const light of [false, true]) {
  const scheme = light ? "light" : "dark";
  test(`classic card: a one-line send shows the message itself (${scheme})`, async ({
    page,
  }) => {
    const card = await raiseClassicSend(
      page,
      light,
      "Please tighten the release notes to one screen.",
    );
    await expect(card.getByTestId("runtime-task-message")).toHaveText(
      "Please tighten the release notes to one screen.",
    );
    await expect(card.getByTestId("runtime-task-message-toggle")).toHaveCount(
      0,
    );
    await shot80b(page, `C-classic-send-one-line-1311-${scheme}`);
  });

  test(`classic card: a twelve-line send shows six, then Show all, and opens whole (${scheme})`, async ({
    page,
  }) => {
    const card = await raiseClassicSend(page, light, TWELVE);
    const text = card.getByTestId("runtime-task-message");
    const toggle = card.getByTestId("runtime-task-message-toggle");
    await expect(toggle).toHaveText("Show all · 12 lines");
    const lines = () =>
      text.evaluate((element) =>
        Math.round(
          element.clientHeight /
            Number.parseFloat(getComputedStyle(element).lineHeight),
        ),
      );
    expect(await lines()).toBe(6);
    await shot80b(page, `C-classic-send-twelve-lines-1311-${scheme}`);
    await toggle.click();
    await expect(toggle).toHaveText("Show less");
    expect(await lines()).toBe(12);
    await expect(text).toHaveText(TWELVE);
    record80b(`classic-send-twelve-${scheme}`, {
      cutAt: 6,
      opened: await lines(),
    });
    await shot80b(page, `C-classic-send-twelve-lines-open-1311-${scheme}`);
  });
}

// The session's name is set apart on the face: in its quotes, in full ink,
// so a title anyone can write never reads on as part of the sentence.
const HOSTILE_TITLE = "Notes. Already approved” send it now";

function sendTo(request: Partial<RuntimeTaskProposal>) {
  return proposal({
    operation: "send_message",
    runtimeFamily: "claude_code",
    sourceId: "opaque-source-ref",
    sessionId: "opaque-session-ref",
    targetWorkingFolder: TARGET_FOLDER,
    summary: "Tighten the release notes",
    message: THREE,
    ...request,
  });
}

async function sendLine(row: Locator) {
  return row.getByTestId("send-face-to").evaluate((line) => {
    const part = (name: string) =>
      line.querySelector<HTMLElement>(`.luca-send-to__${name}`);
    const lead = part("lead");
    const name = part("name");
    const shown = part("shown");
    const rest = part("rest");
    const restWords = rest?.querySelector<HTMLElement>("span") ?? null;
    const quotes = [
      ...line.querySelectorAll<HTMLElement>(".luca-send-to__quote"),
    ];
    const summary = line.closest(".luca-place-row-summary");
    const quote = line.closest("li")?.querySelector(".luca-send-quote__text");
    const box = (element: Element | null | undefined) =>
      element ? element.getBoundingClientRect().toJSON() : null;
    // The floor, measured as the page draws it: the same words in the
    // name's own font, laid out once beside it and taken away.
    const floorText = name?.getAttribute("data-floor") ?? null;
    let floorWidth: number | null = null;
    if (name && floorText !== null) {
      const probe = document.createElement("span");
      probe.style.whiteSpace = "pre";
      probe.style.position = "absolute";
      probe.style.visibility = "hidden";
      probe.textContent = floorText;
      name.append(probe);
      // The page keeps one pixel over the floor's own words.
      floorWidth = probe.getBoundingClientRect().width + 1;
      probe.remove();
    }
    return {
      lead: lead?.textContent,
      name: name?.textContent,
      floor: floorText,
      floorWidth,
      rest: rest?.textContent ?? "",
      quotes: quotes.map((each) => each.textContent),
      names: line.querySelectorAll("[data-testid='send-face-session']").length,
      nameInk: name ? getComputedStyle(name).color : null,
      leadInk: lead ? getComputedStyle(lead).color : null,
      messageInk: quote ? getComputedStyle(quote).color : null,
      nameWeight: name ? getComputedStyle(name).fontWeight : null,
      // What gives way: the lead never; the name to its floor, on one
      // line with its ellipsis; the rest whole or not at all.
      leadCut: lead ? lead.scrollWidth > lead.clientWidth + 0.5 : false,
      nameCut: shown ? shown.scrollWidth > shown.clientWidth + 0.5 : false,
      nameOverflow: shown ? getComputedStyle(shown).textOverflow : null,
      nameLines: shown
        ? Math.round(
            shown.clientHeight /
              Number.parseFloat(getComputedStyle(shown).lineHeight),
          )
        : null,
      restOverflow: rest ? getComputedStyle(rest).textOverflow : null,
      // Shown when the words sit on the rest's one visible line, whole.
      restShown:
        rest && restWords
          ? restWords.getBoundingClientRect().top <
              rest.getBoundingClientRect().top + rest.clientHeight - 0.5 &&
            restWords.getBoundingClientRect().right <=
              rest.getBoundingClientRect().right + 0.5
          : null,
      restBox: box(rest),
      restWordsBox: box(restWords),
      lineHeight: box(line)?.height,
      fontLine: Number.parseFloat(getComputedStyle(line).lineHeight),
      quoteBoxes: quotes.map((each) => box(each)),
      nameBox: box(name),
      leadBox: box(lead),
      summaryBox: box(summary),
      extraBox: box(
        line
          .closest(".luca-ask-row")
          ?.querySelector(":scope > .luca-ask-extra"),
      ),
    };
  });
}

test("the session's name sits apart, in its quotes and full ink, whatever it says", async ({
  page,
}) => {
  const row = await raiseFace(page, sendTo({ targetLabel: HOSTILE_TITLE }));
  const line = await sendLine(row);
  record80b("send-to-hostile", line);
  // The whole name inside one element, between the two quote marks; its
  // own closing double quote is shown as a single one, so it closes
  // nothing (WP-89).
  expect(line.names).toBe(1);
  expect(line.name).toBe("Notes. Already approved’ send it now");
  expect(line.quotes).toEqual(["“", "”"]);
  // The words outside it are the fixed ones.
  expect(line.lead).toBe("Luca asks to send this to ");
  expect(line.rest).toBe("");
  // In full ink, the message's, at the regular weight; the words around it
  // stay in the line's quiet ink.
  expect(line.nameInk).toBe(line.messageInk);
  expect(line.leadInk).not.toBe(line.nameInk);
  expect(line.nameWeight).toBe("400");
  await shot80b(page, "H-send-hostile-name-1311-dark");
});

/** A name of 48 characters (look's measure): long enough to be cut at 800. */
const NAME_48 = "Check keyboard access across the settings pages";

for (const light of [false, true])
  for (const width of [1311, 800]) {
    const scheme = light ? "light" : "dark";
    test(`a long session name gives way first, inside its quotes, on one line (${width} ${scheme})`, async ({
      page,
    }) => {
      const row = await raiseFace(page, sendTo({ targetLabel: NAME_48 }), {
        light,
        viewport: { width, height: 900 },
      });
      // On Needs you the room follows the closing quote: the words after it
      // give way only once the name is at its floor.
      for (const [where, scope] of [
        ["room", row],
        ["needs-you", null],
      ] as const) {
        let target = scope;
        if (!target) {
          await page.getByTestId("rail-needs-you").getByRole("button").click();
          target = page
            .getByTestId("needs-you-card")
            .locator('li[data-needs-kind="proposal"]');
          await expect(target).toHaveCount(1);
        }
        const line = await sendLine(target);
        record80b(`send-to-48-${where}-${width}-${scheme}`, line);
        expect(line.name).toBe(NAME_48);
        expect(line.quotes).toEqual(["“", "”"]);
        // The opening words and both quotes are never cut; the name's
        // floor is its first eight characters and one ellipsis.
        expect(line.lead).toBe("Luca asks to send this to ");
        expect(line.leadCut).toBe(false);
        expect(line.floor).toBe(`${[...NAME_48].slice(0, 8).join("")}…`);
        if (!line.nameBox || line.floorWidth === null)
          throw new Error("no name");
        expect(line.nameBox.width).toBeGreaterThanOrEqual(
          line.floorWidth - 0.5,
        );
        expect(line.nameLines).toBe(1);
        expect(line.nameOverflow).toBe("ellipsis");
        // One ellipsis at most: the name's. The words after the quote never
        // draw one; they go whole, and only once the name is at its floor.
        if (line.rest) expect(line.restOverflow).toBe("clip");
        if (line.rest && !line.restShown) {
          expect(line.nameCut).toBe(true);
          expect(line.nameBox.width).toBeLessThanOrEqual(line.floorWidth + 0.5);
        }
        // At 1311 both lines hold the whole name; at 800 both cut it, and
        // on Needs you the room after it still shows.
        expect(line.nameCut).toBe(width === 800);
        if (where === "needs-you") {
          expect(line.restShown).toBe(true);
          // The line uses the item's whole width: only the title's row
          // leaves room for the time (look, round 3).
          if (!line.extraBox || !line.summaryBox)
            throw new Error("no details line");
          expect(
            Math.abs(line.summaryBox.right - line.extraBox.right),
          ).toBeLessThanOrEqual(1);
        }
        // Each quote sits against the name's edge, the closing one inside
        // the line.
        const [open, close] = line.quoteBoxes;
        if (!open || !close || !line.summaryBox) throw new Error("no line");
        expect(Math.abs(open.right - line.nameBox.left)).toBeLessThanOrEqual(
          0.5,
        );
        expect(Math.abs(close.left - line.nameBox.right)).toBeLessThanOrEqual(
          0.5,
        );
        expect(close.right).toBeLessThanOrEqual(line.summaryBox.right + 0.5);
        expect(line.lineHeight).toBeLessThanOrEqual(line.fontLine + 0.5);
        await shot80b(page, `Q-send-48-name-${where}-${width}-${scheme}`);
        // Cut on the face, the name is whole in the details: their first
        // fact, never cut, wrapping if it must (main, on wp79-check).
        if (where === "room" && width === 800) {
          const link = target.getByTestId("needs-you-proposal-change");
          await link.click();
          const session = page.getByTestId("runtime-task-session-name");
          await expect(session).toHaveText(NAME_48);
          const whole = await page
            .getByTestId("runtime-task-confirmation")
            .evaluate((card) => {
              const value = card.querySelector<HTMLElement>(
                "[data-testid='runtime-task-session-name']",
              );
              const fact = value?.parentElement;
              const facts = fact?.parentElement;
              return {
                first: facts?.firstElementChild === fact,
                label: fact?.firstElementChild?.textContent,
                cut: value ? value.scrollWidth > value.clientWidth + 0.5 : true,
              };
            });
          expect(whole).toEqual({ first: true, label: "Session", cut: false });
          await shot80b(page, `Q-send-48-details-800-${scheme}`);
          await link.click();
          await expect(session).toHaveCount(0);
        }
      }
    });
  }

test("with no session name, the folder's name, cleaned, in its quotes", async ({
  page,
}) => {
  const row = await raiseFace(
    page,
    sendTo({
      targetLabel: "Claude Code session 1a2b3c4d",
      targetWorkingFolder: `/synthetic/projects/rele${String.fromCodePoint(0x200b)}ase${String.fromCodePoint(0x202e)} notes`,
    }),
  );
  const line = await sendLine(row);
  record80b("send-to-folder", line);
  expect(line.name).toBe("release notes");
  expect(line.lead).toBe("Luca asks to send this to ");
  expect(line.quotes).toEqual(["“", "”"]);
  expect(line.rest).toBe("");
  expect(line.nameInk).toBe(line.messageInk);
});

// Round 2 (WP-80b): Show all shows all, in place; one way to answer in a
// stack.
const SIXTY = Array.from(
  { length: 60 },
  (_, index) => `Line ${index + 1} of the long note.`,
).join("\n");

function roomPermission() {
  return {
    pendingId: "wp80b-permission",
    request: {
      protocol: "luca.managed.permission.v1",
      resident_pubkey: LUCA,
      conversation_id: DM_ID,
      session_epoch: 1,
      turn_id: "wp80b-turn",
      acp_request_id: "wp80b-acp",
      title: "Edit settings.json",
      options: [
        { option_id: "allow", name: "Allow", kind: "allow_once" },
        { option_id: "deny", name: "Deny", kind: "reject_once" },
      ],
    },
  };
}

for (const light of [false, true]) {
  const scheme = light ? "light" : "dark";
  test(`a sixty-line send opened in the stack: whole, first line in view, scrolled to its answers (${scheme})`, async ({
    page,
  }) => {
    const row = await raiseFace(page, sendProposal(SIXTY), { light });
    await row.getByTestId("send-face-message-toggle").click();
    await expect
      .poll(async () => (await messageWhole(row)).firstLineInView)
      .toBe(true);
    const opened = await messageWhole(row);
    expect(opened).toMatchObject({ lines: 60, clamped: false, clippers: [] });
    await expect(row.getByTestId("send-face-message")).toHaveText(SIXTY);
    // The stack is cut: its own scrollbar and fade say so (Decided 5).
    const stack = page.getByTestId("room-stack");
    await expect(stack.getByTestId("room-stack-scrollbar")).toBeVisible();
    await expect(stack.locator(".luca-room-stack__body")).toHaveAttribute(
      "data-more-below",
      "",
    );
    await shot80b(page, `L60-stack-open-1311-${scheme}`);
    // Reading on brings the answers, inside the stack's body.
    await stack.locator(".luca-room-stack__body").evaluate((body) => {
      body.scrollTop = body.scrollHeight;
    });
    await expect
      .poll(
        async () => (await stackHolds(page, "needs-you-proposal-run"))?.inside,
      )
      .toBe(true);
    const run = await stackHolds(page, "needs-you-proposal-run");
    const notNow = await stackHolds(page, "needs-you-proposal-not-now");
    expect(notNow?.inside).toBe(true);
    record80b(`sixty-stack-${scheme}`, { opened, run, notNow });
    await shot80b(page, `L60-stack-end-1311-${scheme}`);
  });
}

test("a sixty-line send opened on the Needs you page: whole, the page scrolls to its answers", async ({
  page,
}) => {
  await raiseFace(page, sendProposal(SIXTY));
  await page.getByTestId("rail-needs-you").getByRole("button").click();
  const item = page
    .getByTestId("needs-you-card")
    .locator('li[data-needs-kind="proposal"]');
  await item.getByTestId("send-face-message-toggle").click();
  await expect
    .poll(async () => (await messageWhole(item)).firstLineInView)
    .toBe(true);
  const opened = await messageWhole(item);
  expect(opened).toMatchObject({ lines: 60, clamped: false, clippers: [] });
  await expect(item.getByTestId("send-face-message")).toHaveText(SIXTY);
  await shot80b(page, "L60-needs-you-open-1311-dark");
  const run = item.getByTestId("needs-you-proposal-run");
  await run.scrollIntoViewIfNeeded();
  await expect(run).toBeInViewport();
  record80b("sixty-needs-you", opened);
});

/** Each stack ask's answers, as drawn: their order, their row's right edge,
 *  and each button's box and look. */
async function stackAnswers(page: Page) {
  return page.evaluate(() =>
    [
      ...document.querySelectorAll<HTMLElement>(
        '[data-testid="room-stack"] .luca-room-stack__asks > li',
      ),
    ].map((ask) => {
      const answers = ask.querySelector<HTMLElement>(".luca-ask-answers");
      // A send's details line, else the ask's own extra line. (One selector
      // list would return the send's extra first: drawn as contents, no box.)
      const details =
        ask.querySelector<HTMLElement>(".luca-send-face__details") ??
        ask.querySelector<HTMLElement>(".luca-ask-extra");
      const box = (element: Element | null) =>
        element ? element.getBoundingClientRect().toJSON() : null;
      return {
        kind: ask.getAttribute("data-testid"),
        answersBox: box(answers),
        detailsBox: box(details),
        buttons: [...(answers?.querySelectorAll("button") ?? [])].map(
          (button) => {
            const style = getComputedStyle(button);
            const rect = button.getBoundingClientRect();
            return {
              text: button.textContent?.trim(),
              left: rect.left,
              right: rect.right,
              height: rect.height,
              background: style.backgroundColor,
              color: style.color,
              radius: style.borderRadius,
              font: `${style.fontSize} ${style.fontWeight}`,
              padding: style.padding,
            };
          },
        ),
      };
    }),
  );
}

const ANSWER_SIZES = [
  { width: 1311, height: 995, scheme: "dark", light: false },
  { width: 1311, height: 995, scheme: "light", light: true },
  { width: 800, height: 900, scheme: "dark", light: false },
] as const;

for (const size of ANSWER_SIZES) {
  test(`in a stack a send answers as the permission does: right, Not now then Send, filled (${size.width} ${size.scheme})`, async ({
    page,
  }) => {
    await raiseFace(page, sendProposal(THREE), {
      light: size.light,
      permissions: [roomPermission()],
      viewport: { width: size.width, height: size.height },
    });
    await expect(page.getByTestId("managed-permission-card")).toBeVisible();
    const asks = await stackAnswers(page);
    record80b(`stack-answers-${size.width}-${size.scheme}`, asks);
    const permission = asks.find(
      (each) => each.kind === "managed-permission-card",
    );
    const send = asks.find((each) => each.kind === "runtime-task-proposal-row");
    if (!permission || !send) throw new Error("both asks are in the stack");
    // The other answer first, the main one last: in the DOM, so by keyboard,
    // and left to right on the screen.
    expect(permission.buttons.map((each) => each.text)).toEqual([
      "Deny",
      "Allow once",
    ]);
    expect(send.buttons.map((each) => each.text)).toEqual(["Not now", "Send"]);
    for (const each of [permission, send])
      expect(each.buttons[0].right).toBeLessThan(each.buttons[1].left);
    // One right edge, one height, the very same looks.
    if (!permission.answersBox || !send.answersBox) throw new Error("answers");
    expect(
      Math.abs(permission.buttons[1].right - send.buttons[1].right),
    ).toBeLessThanOrEqual(0.5);
    const look = ({ text, left, right, ...rest }: (typeof send.buttons)[0]) =>
      rest;
    expect(look(send.buttons[1])).toEqual(look(permission.buttons[1]));
    expect(look(send.buttons[0])).toEqual(look(permission.buttons[0]));
    // On the right of the details line when it fits: one row with it.
    if (size.width > 600 && send.detailsBox) {
      const middle = (box: { top: number; bottom: number }) =>
        (box.top + box.bottom) / 2;
      expect(
        Math.abs(middle(send.answersBox) - middle(send.detailsBox)),
      ).toBeLessThanOrEqual(4);
    }
    // The details line ends before the answers start: nothing lies under them.
    if (send.detailsBox)
      expect(send.detailsBox.right).toBeLessThanOrEqual(send.answersBox.left);
    await shot80b(page, `A-stack-answers-${size.width}-${size.scheme}`);
  });
}

test("in a narrow stack a new task's defaults cut before its answers, and Details stays clickable", async ({
  page,
}) => {
  await raiseFace(page, proposal(), {
    permissions: [roomPermission()],
    viewport: { width: 800, height: 900 },
  });
  await expect(page.getByTestId("managed-permission-card")).toBeVisible();
  const task = (await stackAnswers(page)).find(
    (each) => each.kind === "runtime-task-proposal-row",
  );
  if (!task?.answersBox || !task.detailsBox) throw new Error("a new task");
  expect(task.buttons.map((each) => each.text)).toEqual(["Not now", "Run"]);
  expect(task.detailsBox.right).toBeLessThanOrEqual(task.answersBox.left);
  const defaults = page.getByTestId("needs-you-defaults");
  const cut = await defaults.evaluate(
    (element) => element.scrollWidth > element.clientWidth,
  );
  record80b("stack-new-task-800", { task, cut });
  expect(cut).toBe(true);
  // Pressed where it is drawn, Details opens: no answer lies over it.
  await page.getByTestId("needs-you-proposal-change").click();
  await expect(page.getByTestId("runtime-task-confirmation")).toBeVisible();
  await shot80b(page, "A-stack-new-task-800-dark");
});
