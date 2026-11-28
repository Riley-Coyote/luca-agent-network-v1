import { mkdirSync, writeFileSync } from "node:fs";

import { expect, type Page, test } from "@playwright/test";

import { waitForAnimations } from "../../helpers/animations";
import { installMockBridge } from "../../helpers/bridge";
import { FEATURE_OVERRIDES_STORAGE_KEY } from "../../helpers/features";
import { chooseRailAgents } from "../../helpers/railAgents";

/**
 * WP-60: a chat you have read stops saying "new".
 *
 * An agent's answer is published with exactly the tags
 * `desktop/src-tauri/src/luca/managed_message_event.rs` writes for a timeline
 * answer to the owner's top-level message: `h`, `e <owner msg> "" reply`,
 * `p <owner>`, `luca-managed-dispatch <owner msg>`, `broadcast 1`. Opening the
 * conversation must mark everything its main flow shows as read, so leaving
 * it leaves no dot on the agent's row, on Chats, or on the app badge. A reply
 * that lives only in a thread keeps upstream's rule: viewing the room does not
 * absorb it.
 */

const SHOTS = process.env.WP60_SHOTS ?? "test-results/read-dot";
const OWNER = "deadbeef".repeat(8);
const LUCA = "a".repeat(64);
const ATLAS = "b".repeat(64);
const BOB_DM = "7eb9f239-9393-50b0-bd76-d85eef0511c7";

test.use({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 2 });
test.describe.configure({ timeout: 120_000 });

const checks: Record<string, unknown> = {};

async function boot(page: Page) {
  page.on("pageerror", (error) => console.log("PAGE ERROR", error.message));
  page.on("console", (message) => {
    if (message.type() === "error")
      console.log("BROWSER ERROR", message.text());
  });
  await page.addInitScript((key) => {
    const raw = window.localStorage.getItem(key);
    const overrides = raw ? (JSON.parse(raw) as Record<string, boolean>) : {};
    overrides["shell-frame"] = true;
    window.localStorage.setItem(key, JSON.stringify(overrides));
  }, FEATURE_OVERRIDES_STORAGE_KEY);
  await installMockBridge(page, {
    managedAgents: [
      {
        name: "Luca",
        pubkey: LUCA,
        personaId: "builtin:fizz",
        status: "running",
      },
      { name: "Atlas", pubkey: ATLAS, status: "running" },
    ],
  });
  await chooseRailAgents(page);
  await expect(async () => {
    await page.goto(`/#/channels/${BOB_DM}`);
    await expect(page.getByTestId("app-sidebar")).toBeVisible({
      timeout: 20_000,
    });
  }).toPass({ timeout: 60_000 });
  // The stock fixture's rooms and DMs leave, so only this spec's
  // conversations can light Chats or the app badge.
  await page.evaluate(async (owner) => {
    const invoke = window.__BUZZ_E2E_INVOKE_MOCK_COMMAND__;
    if (!invoke) throw new Error("Expected the mock bridge.");
    const rows = (await invoke("get_channels")) as Array<{
      id: string;
      is_member: boolean;
    }>;
    for (const row of rows) {
      if (!row.is_member) continue;
      window.__BUZZ_E2E_MUTATE_CHANNEL__?.({
        channelId: row.id,
        removeMemberPubkey: owner,
      });
    }
    await window.__BUZZ_E2E_QUERY_CLIENT__?.invalidateQueries();
  }, OWNER);
  await goHome(page);
  await expect(
    page.getByTestId("shell-place-conversations-unread"),
  ).toHaveCount(0);
  // The mock's Home feed keeps its own count on the app badge; what a chat
  // adds is measured against this.
  return page.evaluate(
    () =>
      (window as Window & { __BUZZ_E2E_APP_BADGE_COUNT__?: number })
        .__BUZZ_E2E_APP_BADGE_COUNT__ ?? 0,
  );
}

function record(name: string, value: unknown) {
  checks[name] = value;
  mkdirSync(SHOTS, { recursive: true });
  writeFileSync(`${SHOTS}/${name}.json`, JSON.stringify(value, null, 2));
}

type AnswerShape = "broadcast" | "plain" | "thread";

/** The answer's tags, after the `h` tag the mock always writes first. */
function answerTags(shape: AnswerShape, ownerMessageId: string) {
  if (shape === "broadcast")
    return [
      ["e", ownerMessageId, "", "reply"],
      ["p", OWNER],
      ["luca-managed-dispatch", ownerMessageId],
      ["broadcast", "1"],
    ];
  if (shape === "thread")
    // A thread-surface answer: the same writer without the broadcast marker.
    return [
      ["e", ownerMessageId, "", "reply"],
      ["p", OWNER],
      ["luca-managed-dispatch", ownerMessageId],
    ];
  return [
    ["p", OWNER],
    ["luca-managed-dispatch", ownerMessageId],
  ];
}

/**
 * One conversation already holding the owner's message and the agent's
 * answer when the app first sees it: the DM is made and both events are
 * stored before the channel list refreshes, so the unread tracker meets them
 * through its catch-up read, not live.
 */
async function seedHistory(
  page: Page,
  shape: AnswerShape,
  kind: "dm" | "room" | "project" = "dm",
) {
  return page.evaluate(
    async ({ owner, luca, atlas, shape, kind, tagsFor }) => {
      const invoke = window.__BUZZ_E2E_INVOKE_MOCK_COMMAND__;
      const emit = window.__BUZZ_E2E_EMIT_MOCK_MESSAGE__;
      if (!invoke || !emit) throw new Error("Expected the mock bridge.");
      let channelId: string;
      if (kind === "dm") {
        channelId = (
          (await invoke("open_dm", { pubkeys: [luca] })) as {
            id: string;
          }
        ).id;
      } else {
        channelId = (
          (await invoke("create_channel", {
            channelType: "stream",
            description: "",
            name: "Launch notes",
            visibility: "private",
          })) as { id: string }
        ).id;
        await invoke("add_channel_members", {
          channelId,
          // Two agents: a room with one agent is that agent's session.
          pubkeys: [luca, atlas],
          role: "bot",
        });
      }
      const now = Math.floor(Date.now() / 1000);
      const ownerMessage = emit({
        channelId,
        content: "What changed overnight?",
        createdAt: now - 600,
        mentionPubkeys: [luca],
        pubkey: owner,
      });
      const tags = (tagsFor as Record<string, string[][]>)[shape].map((tag) =>
        tag.map((value) => (value === "$OWNER_MSG" ? ownerMessage.id : value)),
      );
      const answer = emit({
        channelId,
        content: "Two things came in overnight.",
        createdAt: now - 590,
        extraTags: tags,
        pubkey: luca,
      });
      if (kind === "project") {
        // The room joins a project, the way the rail's project menu stores it.
        const community = (
          JSON.parse(
            window.localStorage.getItem("buzz-communities") ?? "[]",
          ) as { pubkey: string; relayUrl: string }[]
        )[0];
        if (!community) throw new Error("Expected the seeded community.");
        const scope = (value: string) =>
          encodeURIComponent(value.trim().toLowerCase());
        window.localStorage.setItem(
          `luca-room-projects.v1:${scope(community.pubkey)}:${scope(community.relayUrl)}`,
          JSON.stringify({
            version: 1,
            projects: [{ id: "tidepool", label: "Tidepool" }],
            assignments: { [channelId]: "tidepool" },
          }),
        );
        window.dispatchEvent(new Event("luca:room-projects-changed"));
      }
      await window.__BUZZ_E2E_QUERY_CLIENT__?.invalidateQueries();
      return {
        channelId,
        ownerMessage: { id: ownerMessage.id, tags: ownerMessage.tags },
        answer: {
          id: answer.id,
          createdAt: answer.created_at,
          tags: answer.tags,
        },
      };
    },
    {
      owner: OWNER,
      luca: LUCA,
      atlas: ATLAS,
      shape,
      kind,
      tagsFor: {
        broadcast: answerTags("broadcast", "$OWNER_MSG"),
        plain: answerTags("plain", "$OWNER_MSG"),
        thread: answerTags("thread", "$OWNER_MSG"),
      },
    },
  );
}

/** What says "new": the row, Chats, the app badge, and the stored marker. */
async function observe(page: Page, channelId: string, rowTestId: string) {
  return page.evaluate(
    ({ channelId, rowTestId, owner }) => {
      const row = document.querySelector(`[data-testid="${rowTestId}"]`);
      const w = window as Window & {
        __BUZZ_E2E_APP_BADGE_STATE__?: string;
        __BUZZ_E2E_APP_BADGE_COUNT__?: number;
      };
      const stored = window.localStorage.getItem(
        `buzz.channel-read-state.v2:${owner}`,
      );
      let marker: string | null = null;
      try {
        marker = stored
          ? ((JSON.parse(stored) as Record<string, string>)[channelId] ?? null)
          : null;
      } catch {
        marker = null;
      }
      return {
        row_present: row !== null,
        row_dot: row?.querySelector(".luca-rail-dot") !== null && row !== null,
        chats_dot:
          document.querySelector(
            '[data-testid="shell-place-conversations-unread"]',
          ) !== null,
        chats_count:
          document.querySelector(
            '[data-testid="shell-place-conversations-count"]',
          )?.textContent ?? null,
        app_badge: w.__BUZZ_E2E_APP_BADGE_STATE__ ?? null,
        app_badge_count: w.__BUZZ_E2E_APP_BADGE_COUNT__ ?? null,
        read_marker: marker,
      };
    },
    { channelId, rowTestId, owner: OWNER },
  );
}

async function goHome(page: Page) {
  const homeTile = page.getByTestId("open-home-dashboard");
  if (await homeTile.isVisible()) await homeTile.click();
  else await page.getByTestId("open-agents-view").click();
  await expect(page).not.toHaveURL(/#\/channels\//);
  // Long enough for any passive read, live event, or memo to settle.
  await page.waitForTimeout(1_500);
}

async function openConversation(page: Page, channelId: string, text: string) {
  await page.evaluate((id) => {
    window.location.hash = `#/channels/${id}`;
  }, channelId);
  await expect(
    page.getByTestId("message-row").filter({ hasText: text }).first(),
  ).toBeVisible({ timeout: 20_000 });
  await page.waitForTimeout(1_000);
}

async function still(page: Page, name: string) {
  await page.mouse.move(1400, 880);
  await waitForAnimations(page);
  mkdirSync(SHOTS, { recursive: true });
  // The places column (Chats) and the top of the chats list, side by side.
  await page.screenshot({
    clip: { x: 0, y: 0, width: 460, height: 300 },
    path: `${SHOTS}/${name}.png`,
  });
}

test("1 live: an answer that arrives while the conversation is open", async ({
  page,
}) => {
  const baseBadge = await boot(page);
  const seeded = await seedHistory(page, "plain");
  await openConversation(page, seeded.channelId, "Two things came in");

  // The owner sends from the composer; the agent's answer arrives live.
  const ownerText = "And the release notes?";
  await page.getByTestId("message-input").fill(ownerText);
  await page.getByTestId("send-message").click();
  const ownerRow = page
    .getByTestId("message-row")
    .filter({ hasText: ownerText })
    .last();
  await expect(ownerRow).toBeVisible();
  const ownerId = await ownerRow.getAttribute("data-message-id");
  if (!ownerId) throw new Error("Expected the owner's event id.");
  const answer = await page.evaluate(
    ({ channelId, luca, tags }) =>
      window.__BUZZ_E2E_EMIT_MOCK_MESSAGE__?.({
        channelId,
        content: "Release notes are drafted.",
        createdAt: Math.floor(Date.now() / 1000) + 2,
        extraTags: tags,
        pubkey: luca,
      }),
    {
      channelId: seeded.channelId,
      luca: LUCA,
      tags: answerTags("broadcast", ownerId),
    },
  );
  await expect(
    page.getByTestId("message-row").filter({ hasText: "Release notes are" }),
  ).toHaveCount(1);
  await page.waitForTimeout(1_000);
  const inside = await observe(page, seeded.channelId, "rail-home-luca");
  await goHome(page);
  const left = await observe(page, seeded.channelId, "rail-home-luca");
  await still(page, "live-after-leaving");
  record("live", { baseBadge, answer_tags: answer?.tags, inside, left });
  expect(left.row_present).toBe(true);
  expect(left.row_dot).toBe(false);
  expect(left.chats_dot).toBe(false);
  expect(left.app_badge_count).toBe(baseBadge);
});

test("2 history: an answer already there when the app loads", async ({
  page,
}) => {
  const baseBadge = await boot(page);
  const seeded = await seedHistory(page, "broadcast");
  await expect(page.getByTestId("rail-home-luca")).toBeVisible();
  const before = await observe(page, seeded.channelId, "rail-home-luca");
  await openConversation(page, seeded.channelId, "Two things came in");
  await goHome(page);
  const left = await observe(page, seeded.channelId, "rail-home-luca");
  await still(page, "history-after-leaving");
  record("history", { baseBadge, seeded, before, left });
  // Unread before it was ever opened: the catch-up read saw it.
  expect(before.row_dot).toBe(true);
  expect(left.row_dot).toBe(false);
  expect(left.chats_dot).toBe(false);
  expect(left.app_badge_count).toBe(baseBadge);
});

test("3 control: a plain answer, live and from history", async ({ page }) => {
  const baseBadge = await boot(page);
  const seeded = await seedHistory(page, "plain");
  const before = await observe(page, seeded.channelId, "rail-home-luca");
  await openConversation(page, seeded.channelId, "Two things came in");
  const ownerText = "And the release notes?";
  await page.getByTestId("message-input").fill(ownerText);
  await page.getByTestId("send-message").click();
  const ownerRow = page
    .getByTestId("message-row")
    .filter({ hasText: ownerText })
    .last();
  await expect(ownerRow).toBeVisible();
  const ownerId = await ownerRow.getAttribute("data-message-id");
  if (!ownerId) throw new Error("Expected the owner's event id.");
  await page.evaluate(
    ({ channelId, luca, tags }) =>
      window.__BUZZ_E2E_EMIT_MOCK_MESSAGE__?.({
        channelId,
        content: "Release notes are drafted.",
        createdAt: Math.floor(Date.now() / 1000) + 2,
        extraTags: tags,
        pubkey: luca,
      }),
    {
      channelId: seeded.channelId,
      luca: LUCA,
      tags: answerTags("plain", ownerId),
    },
  );
  await expect(
    page.getByTestId("message-row").filter({ hasText: "Release notes are" }),
  ).toHaveCount(1);
  await page.waitForTimeout(1_000);
  await goHome(page);
  const left = await observe(page, seeded.channelId, "rail-home-luca");
  record("plain", { baseBadge, before, left });
  expect(before.row_dot).toBe(true);
  expect(left.row_dot).toBe(false);
  expect(left.chats_dot).toBe(false);
  expect(left.app_badge_count).toBe(baseBadge);
});

test("4 control: a reply that lives only in a thread is not absorbed by viewing the room", async ({
  page,
}) => {
  const baseBadge = await boot(page);
  const seeded = await seedHistory(page, "thread", "room");
  const rowId = `rail-home-room:${seeded.channelId}`;
  await expect(page.getByTestId(rowId)).toBeVisible({ timeout: 20_000 });
  const before = await observe(page, seeded.channelId, rowId);
  await openConversation(page, seeded.channelId, "What changed overnight?");
  await goHome(page);
  const left = await observe(page, seeded.channelId, rowId);
  record("thread", { baseBadge, seeded, before, left });
  expect(before.row_dot).toBe(true);
  // Upstream's rule: the thread reply still waits after viewing the room.
  expect(left.row_dot).toBe(true);
});

test("5a project room: an answer in a room of a project", async ({ page }) => {
  const baseBadge = await boot(page);
  const seeded = await seedHistory(page, "broadcast", "project");
  const row = `rail-session-${seeded.channelId}`;
  await expect(
    page.locator(`[data-channel-id="${seeded.channelId}"]`).first(),
  ).toBeAttached({ timeout: 20_000 });
  const before = await observe(page, seeded.channelId, row);
  await openConversation(page, seeded.channelId, "Two things came in");
  await goHome(page);
  const left = await observe(page, seeded.channelId, row);
  record("project_room", { baseBadge, before, left });
  expect(before.chats_dot).toBe(true);
  expect(left.chats_dot).toBe(false);
  expect(left.row_dot).toBe(false);
  expect(left.app_badge_count).toBe(baseBadge);
});

test("5b pop-out: the read it asks the main window for", async ({ page }) => {
  // The pop-out boots as its own page on the mock's alice DM (alice is an
  // agent in the stock fixture), the way popout-shell.spec.ts does. Its
  // reads are delegated to the main window through one event; this records
  // the readAt it asks for.
  const DM = "f48efb06-0c93-5025-aac9-2e646bb6bfa8";
  const ALICE =
    "953d3363262e86b770419834c53d2446409db6d918a57f8f339d495d54ab001f";
  await page.addInitScript(() => {
    (window as typeof window & { isTauri?: boolean }).isTauri = true;
  });
  await installMockBridge(page);
  await page.goto(`/?e2e=mock&window=popout&channel=${DM}#/channels/${DM}`);
  await expect(page.getByTestId("popout-shell")).toBeVisible({
    timeout: 20_000,
  });
  await page.evaluate(() => {
    const internals = (
      window as unknown as {
        __TAURI_INTERNALS__: {
          invoke: (c: string, p: unknown, o?: unknown) => Promise<unknown>;
        };
      }
    ).__TAURI_INTERNALS__;
    const reads: unknown[] = [];
    (window as unknown as { __WP60_READS__: unknown[] }).__WP60_READS__ = reads;
    const real = internals.invoke.bind(internals);
    internals.invoke = (command, payload, options) => {
      const p = payload as { event?: string; payload?: unknown } | undefined;
      if (command === "plugin:event|emit" && /read/i.test(p?.event ?? ""))
        reads.push({ event: p?.event, payload: p?.payload });
      return real(command, payload, options);
    };
  });
  const seeded = await page.evaluate(
    ({ dm, alice }) => {
      const emit = window.__BUZZ_E2E_EMIT_MOCK_MESSAGE__;
      if (!emit) throw new Error("Expected the mock bridge.");
      const now = Math.floor(Date.now() / 1000);
      const owner = emit({
        channelId: dm,
        content: "What changed overnight?",
        createdAt: now + 1,
        mentionPubkeys: [alice],
      });
      const answer = emit({
        channelId: dm,
        content: "Two things came in overnight.",
        createdAt: now + 3,
        extraTags: [
          ["e", owner.id, "", "reply"],
          ["p", owner.pubkey],
          ["luca-managed-dispatch", owner.id],
          ["broadcast", "1"],
        ],
        pubkey: alice,
      });
      return {
        owner_at: new Date(owner.created_at * 1000).toISOString(),
        answer_at: new Date(answer.created_at * 1000).toISOString(),
      };
    },
    { dm: DM, alice: ALICE },
  );
  await expect(
    page.getByTestId("message-row").filter({ hasText: "Two things came in" }),
  ).toBeVisible({ timeout: 20_000 });
  await page.waitForTimeout(1_500);
  const reads = (await page.evaluate(
    () => (window as unknown as { __WP60_READS__: unknown[] }).__WP60_READS__,
  )) as Array<{ payload: { channelId: string; readAt: string | null } }>;
  const lastForDm = reads.filter((r) => r.payload?.channelId === DM).at(-1);
  record("popout", { seeded, reads, last_read_at: lastForDm?.payload.readAt });
  expect(lastForDm?.payload.readAt).toBe(seeded.answer_at);
});

test("5c mini chat: an answer read there and nowhere else", async ({
  page,
}) => {
  const baseBadge = await boot(page);
  await page.getByTestId("quickchat-launcher").click();
  await expect(page.getByTestId("quickchat-panel")).toContainText("Luca");
  await page.getByTestId("quickchat-input").fill("A quick side question");
  await page.getByTestId("quickchat-send").click();
  await expect(page.getByTestId("quickchat-panel")).toContainText(
    "A quick side question",
  );
  const sent = await page.evaluate((luca) => {
    const stored = Object.entries(localStorage).find(([k]) =>
      k.startsWith("luca:quickchat:v1:"),
    )?.[1];
    // Luca's mini chat is the companion's room; other agents' are `rooms`.
    const state = JSON.parse(stored ?? "{}");
    const channelId = (state.companionRooms?.[luca]?.channelId ??
      state.rooms?.[luca]?.channelId) as string | undefined;
    const owner = (
      (
        window as unknown as {
          __BUZZ_E2E_SIGNED_EVENTS__?: Array<{
            id: string;
            pubkey: string;
            kind: number;
            tags: string[][];
          }>;
        }
      ).__BUZZ_E2E_SIGNED_EVENTS__ ?? []
    )
      .filter(
        (e) =>
          e.kind === 9 && e.tags.some(([n, v]) => n === "h" && v === channelId),
      )
      .at(-1);
    return { channelId, ownerId: owner?.id, ownerPubkey: owner?.pubkey };
  }, LUCA);
  if (!sent.ownerId) {
    // The mini chat signs through its own send path; its row carries the id.
    sent.ownerId =
      (await page
        .getByTestId("quickchat-panel")
        .locator("[data-message-id]")
        .filter({ hasText: "A quick side question" })
        .last()
        .getAttribute("data-message-id")) ?? undefined;
    sent.ownerPubkey = OWNER;
  }
  if (!sent.channelId || !sent.ownerId) {
    const storage = await page.evaluate(() =>
      Object.entries(localStorage)
        .filter(([k]) => /quick/i.test(k))
        .map(([k, v]) => [k, v.slice(0, 400)]),
    );
    throw new Error(
      `Expected the mini chat's room: ${JSON.stringify({ sent, storage })}`,
    );
  }
  await page.evaluate(
    ({ channelId, ownerId, ownerPubkey, luca }) =>
      window.__BUZZ_E2E_EMIT_MOCK_MESSAGE__?.({
        channelId,
        content: "Here is the quick answer.",
        createdAt: Math.floor(Date.now() / 1000) + 2,
        extraTags: [
          ["e", ownerId, "", "reply"],
          ["p", ownerPubkey ?? ""],
          ["luca-managed-dispatch", ownerId],
          ["broadcast", "1"],
        ],
        pubkey: luca,
      }),
    { ...sent, luca: LUCA },
  );
  await expect(page.getByTestId("quickchat-panel")).toContainText(
    "Here is the quick answer.",
  );
  await page.waitForTimeout(1_500);
  const reading = await observe(page, sent.channelId, `rail-home-luca`);
  await page.getByTestId("quickchat-minimize").click();
  await page.waitForTimeout(1_000);
  const closed = await observe(page, sent.channelId, `rail-home-luca`);
  const sessionRow = await page
    .locator(`[data-channel-id="${sent.channelId}"]`)
    .count();
  record("mini_chat", { baseBadge, sent, reading, closed, sessionRow });
});

test("6 hidden: the history case with the window hidden and unfocused", async ({
  page,
}) => {
  const baseBadge = await boot(page);
  const seeded = await seedHistory(page, "broadcast");
  await expect(page.getByTestId("rail-home-luca")).toBeVisible();
  // From here the window is hidden and unfocused, as an app behind others.
  await page.evaluate(() => {
    Object.defineProperty(document, "visibilityState", {
      configurable: true,
      get: () => "hidden",
    });
    Object.defineProperty(document, "hidden", {
      configurable: true,
      get: () => true,
    });
    document.hasFocus = () => false;
    document.dispatchEvent(new Event("visibilitychange"));
    window.dispatchEvent(new Event("blur"));
  });
  const before = await observe(page, seeded.channelId, "rail-home-luca");
  await openConversation(page, seeded.channelId, "Two things came in");
  await goHome(page);
  const left = await observe(page, seeded.channelId, "rail-home-luca");
  const hidden = await page.evaluate(() => [
    document.visibilityState,
    document.hasFocus(),
  ]);
  record("hidden", { baseBadge, hidden, before, left });
  expect(before.row_dot).toBe(true);
  expect(left.row_dot).toBe(false);
  expect(left.chats_dot).toBe(false);
  expect(left.app_badge_count).toBe(baseBadge);
});
