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

// The mini chat (stage 2). Luca's mini chat is Luca's own DM (the companion
// room, opened with `open_dm`); another agent's is a private room of its own.

/** The mini chat's room for an agent, as the mini chat stores it. */
async function miniChatRoom(page: Page, pubkey: string) {
  return page.evaluate((pk) => {
    const stored = Object.entries(localStorage).find(([k]) =>
      k.startsWith("luca:quickchat:v1:"),
    )?.[1];
    const state = JSON.parse(stored ?? "{}");
    return (state.companionRooms?.[pk]?.channelId ??
      state.rooms?.[pk]?.channelId ??
      null) as string | null;
  }, pubkey);
}

async function openMiniChat(page: Page) {
  await page.getByTestId("quickchat-launcher").click();
  await expect(page.getByTestId("quickchat-panel")).toBeVisible();
}

async function pickInMiniChat(page: Page, name: string) {
  await page.getByTestId("quickchat-agent-picker").click();
  await page
    .getByTestId("quickchat-panel")
    .getByRole("button", { name: new RegExp(`^${name}`) })
    .click();
}

/** The owner asks in the mini chat; returns the room and the owner's event. */
async function askInMiniChat(page: Page, pubkey: string, text: string) {
  await page.getByTestId("quickchat-input").fill(text);
  await page.getByTestId("quickchat-send").click();
  const row = page
    .getByTestId("quickchat-panel")
    .locator("[data-message-id]")
    .filter({ hasText: text })
    .last();
  await expect(row).toBeVisible();
  const ownerId = await row.getAttribute("data-message-id");
  const channelId = await miniChatRoom(page, pubkey);
  if (!ownerId || !channelId)
    throw new Error(`Expected the mini chat's room and message.`);
  return { channelId, ownerId };
}

async function answerIn(
  page: Page,
  channelId: string,
  ownerId: string,
  pubkey: string,
  content: string,
  shape: AnswerShape = "broadcast",
) {
  return page.evaluate(
    ({ channelId, content, pubkey, tags }) =>
      window.__BUZZ_E2E_EMIT_MOCK_MESSAGE__?.({
        channelId,
        content,
        createdAt: Math.floor(Date.now() / 1000) + 2,
        extraTags: tags,
        pubkey,
      }),
    { channelId, content, pubkey, tags: answerTags(shape, ownerId) },
  );
}

const closeMiniChat = (page: Page, how: "close" | "minimize" = "close") =>
  how === "minimize"
    ? page.getByTestId("quickchat-minimize").click()
    : page.getByRole("button", { name: "Close Quick Chat" }).click();

test("5c mini chat: an answer read there and nowhere else", async ({
  page,
}) => {
  const baseBadge = await boot(page);
  await openMiniChat(page);
  const sent = await askInMiniChat(page, LUCA, "A quick side question");
  // Luca's mini chat is the conversation behind Luca's row.
  const lucaDm = await page.evaluate(
    async (luca) =>
      (
        (await window.__BUZZ_E2E_INVOKE_MOCK_COMMAND__?.("open_dm", {
          pubkeys: [luca],
        })) as { id: string }
      ).id,
    LUCA,
  );
  await closeMiniChat(page);
  await answerIn(page, sent.channelId, sent.ownerId, LUCA, "Here it is.");
  await page.waitForTimeout(1_500);
  const waiting = await observe(page, sent.channelId, "rail-home-luca");
  // Read only in the mini chat: it opens on the answer, then closes.
  await openMiniChat(page);
  await expect(page.getByTestId("quickchat-panel")).toContainText(
    "Here it is.",
  );
  await page.waitForTimeout(1_500);
  await closeMiniChat(page);
  await page.waitForTimeout(1_000);
  const closed = await observe(page, sent.channelId, "rail-home-luca");
  await still(page, "mini-chat-after-reading");
  record("mini_chat", { baseBadge, sent, lucaDm, waiting, closed });
  expect(sent.channelId).toBe(lucaDm);
  expect(waiting.row_dot).toBe(true);
  expect(closed.row_dot).toBe(false);
  expect(closed.chats_dot).toBe(false);
  expect(closed.app_badge_count).toBe(baseBadge);
});

test("7a mini chat: an answer that arrives while it is on screen is read", async ({
  page,
}) => {
  const baseBadge = await boot(page);
  await openMiniChat(page);
  const sent = await askInMiniChat(page, LUCA, "Anything new?");
  await answerIn(page, sent.channelId, sent.ownerId, LUCA, "Nothing new.");
  await expect(page.getByTestId("quickchat-panel")).toContainText(
    "Nothing new.",
  );
  await page.waitForTimeout(1_500);
  const open = await observe(page, sent.channelId, "rail-home-luca");
  record("mini_chat_on_screen", { baseBadge, open });
  expect(open.row_dot).toBe(false);
  expect(open.chats_dot).toBe(false);
  expect(open.app_badge_count).toBe(baseBadge);
});

for (const how of ["close", "minimize"] as const) {
  test(`7${how === "close" ? "b" : "c"} mini chat: an answer that arrives while it is ${how}d stays new`, async ({
    page,
  }) => {
    const baseBadge = await boot(page);
    await openMiniChat(page);
    const sent = await askInMiniChat(page, LUCA, "Ping me later.");
    await closeMiniChat(page, how);
    await expect(page.getByTestId("quickchat-panel")).toHaveCount(0);
    await answerIn(page, sent.channelId, sent.ownerId, LUCA, "Later is now.");
    await page.waitForTimeout(1_500);
    const after = await observe(page, sent.channelId, "rail-home-luca");
    record(`mini_chat_${how}d`, { baseBadge, after });
    expect(after.row_dot).toBe(true);
    expect(after.chats_dot).toBe(true);
    expect(after.app_badge_count).toBe(baseBadge + 1);
  });
}

test("7d mini chat: switching agents reads the new one and leaves the other alone", async ({
  page,
}) => {
  const baseBadge = await boot(page);
  await openMiniChat(page);
  const luca = await askInMiniChat(page, LUCA, "Luca, one thing.");
  await pickInMiniChat(page, "Atlas");
  const atlas = await askInMiniChat(page, ATLAS, "Atlas, one thing.");
  await closeMiniChat(page);
  // Both answer while the mini chat is closed: two new answers.
  await answerIn(page, atlas.channelId, atlas.ownerId, ATLAS, "Atlas here.");
  await answerIn(page, luca.channelId, luca.ownerId, LUCA, "Luca here.");
  await page.waitForTimeout(1_500);
  const closed = await observe(page, luca.channelId, "rail-home-luca");
  const markers = () =>
    page.evaluate(
      ({ owner, ids }) => {
        const stored = JSON.parse(
          window.localStorage.getItem(`buzz.channel-read-state.v2:${owner}`) ??
            "{}",
        ) as Record<string, string>;
        return ids.map((id) => stored[id] ?? null);
      },
      { owner: OWNER, ids: [luca.channelId, atlas.channelId] },
    );
  // It opens where it was left: Atlas.
  await openMiniChat(page);
  await expect(page.getByTestId("quickchat-panel")).toContainText(
    "Atlas here.",
  );
  await page.waitForTimeout(1_500);
  const onAtlas = {
    ...(await observe(page, luca.channelId, "rail-home-luca")),
    markers: await markers(),
  };
  // Switch to Luca: Luca's is read now; Atlas's is left as it was.
  await pickInMiniChat(page, "Luca");
  await expect(page.getByTestId("quickchat-panel")).toContainText("Luca here.");
  await page.waitForTimeout(1_500);
  const onLuca = {
    ...(await observe(page, luca.channelId, "rail-home-luca")),
    markers: await markers(),
  };
  // A new answer in the one left behind is new.
  await answerIn(page, atlas.channelId, atlas.ownerId, ATLAS, "Atlas again.");
  await page.waitForTimeout(1_500);
  const afterLeft = {
    ...(await observe(page, luca.channelId, "rail-home-luca")),
    markers: await markers(),
  };
  record("mini_chat_switch", {
    baseBadge,
    luca,
    atlas,
    closed,
    onAtlas,
    onLuca,
    afterLeft,
  });
  expect(closed.app_badge_count).toBe(baseBadge + 2);
  expect(onAtlas.row_dot).toBe(true); // Luca's, not on screen
  expect(onAtlas.app_badge_count).toBe(baseBadge + 1);
  expect(onLuca.row_dot).toBe(false);
  expect(onLuca.app_badge_count).toBe(baseBadge);
  expect(onLuca.markers[1]).toBe(onAtlas.markers[1]);
  expect(afterLeft.app_badge_count).toBe(baseBadge + 1);
  expect(afterLeft.markers[1]).toBe(onAtlas.markers[1]);
});

test("7e mini chat: a reply that lives only in a thread keeps its dot", async ({
  page,
}) => {
  const baseBadge = await boot(page);
  await openMiniChat(page);
  const sent = await askInMiniChat(page, LUCA, "Start a thread?");
  await answerIn(
    page,
    sent.channelId,
    sent.ownerId,
    LUCA,
    "In the thread.",
    "thread",
  );
  await page.waitForTimeout(1_500);
  await closeMiniChat(page);
  await page.waitForTimeout(1_000);
  const after = await observe(page, sent.channelId, "rail-home-luca");
  record("mini_chat_thread", { baseBadge, after });
  expect(after.row_dot).toBe(true);
  expect(after.app_badge_count).toBe(baseBadge + 1);
});

// Home's Luca panel (stage 3): a second view of Luca's own DM.

/** Luca's DM, the one Home's panel and Luca's row both show. */
const lucaDmId = (page: Page) =>
  page.evaluate(
    async (luca) =>
      (
        (await window.__BUZZ_E2E_INVOKE_MOCK_COMMAND__?.("open_dm", {
          pubkeys: [luca],
        })) as { id: string }
      ).id,
    LUCA,
  );

/** The owner asks from Home's composer; returns the owner's event id. */
async function askOnHome(page: Page, channelId: string, text: string) {
  const home = page.getByTestId("message-composer");
  await home.locator('[contenteditable="true"]').first().fill(text);
  await home.getByTestId("send-message").click();
  await expect(
    page.locator(".pf-home-luca .pf-home-chat-turn").filter({ hasText: text }),
  ).toBeVisible();
  const ownerId = await page.evaluate(
    ({ channelId, text }) =>
      (
        (window.__BUZZ_E2E_QUERY_CLIENT__?.getQueryData([
          "channel-messages",
          channelId,
        ]) ?? []) as Array<{ id: string; content: string }>
      ).find((event) => event.content.startsWith(text))?.id ?? null,
    { channelId, text },
  );
  if (!ownerId) throw new Error("Expected the owner's event on Home.");
  return ownerId;
}

test("8a Home: an answer asked for and read in Luca's panel is read", async ({
  page,
}) => {
  const baseBadge = await boot(page);
  const dm = await lucaDmId(page);
  const ownerId = await askOnHome(page, dm, "What is on today?");
  await answerIn(page, dm, ownerId, LUCA, "Two reviews and a call.");
  await expect(page.locator(".pf-home-luca")).toContainText(
    "Two reviews and a call.",
  );
  await page.waitForTimeout(1_500);
  const open = await observe(page, dm, "rail-home-luca");
  await page.getByRole("button", { name: "Close Luca conversation" }).click();
  await page.waitForTimeout(1_000);
  const closed = await observe(page, dm, "rail-home-luca");
  await still(page, "home-panel-after-reading");
  record("home_panel", { baseBadge, dm, open, closed });
  expect(open.row_dot).toBe(false);
  expect(closed.row_dot).toBe(false);
  expect(closed.chats_dot).toBe(false);
  expect(closed.app_badge_count).toBe(baseBadge);
});

test("8b Home: an answer that arrives while the panel is the closed bar stays new", async ({
  page,
}) => {
  const baseBadge = await boot(page);
  const dm = await lucaDmId(page);
  const ownerId = await askOnHome(page, dm, "Tell me later.");
  await page.getByRole("button", { name: "Close Luca conversation" }).click();
  await expect(page.locator(".pf-home-luca")).toHaveCount(0);
  await answerIn(page, dm, ownerId, LUCA, "Here is later.");
  await page.waitForTimeout(1_500);
  const bar = await observe(page, dm, "rail-home-luca");
  record("home_bar", { baseBadge, bar });
  expect(bar.row_dot).toBe(true);
  expect(bar.chats_dot).toBe(true);
  expect(bar.app_badge_count).toBe(baseBadge + 1);
});

test("8c Home: an answer that arrives after leaving Home with the panel open stays new", async ({
  page,
}) => {
  const baseBadge = await boot(page);
  const dm = await lucaDmId(page);
  const ownerId = await askOnHome(page, dm, "Ping me when done.");
  await page.getByTestId("open-agents-view").click();
  await expect(page.locator(".pf-home-luca")).toHaveCount(0);
  await answerIn(page, dm, ownerId, LUCA, "Done.");
  await page.waitForTimeout(1_500);
  const away = await observe(page, dm, "rail-home-luca");
  record("home_left", { baseBadge, away });
  // Away from Chats the rail is another place's, so Chats and the badge say it.
  expect(away.chats_dot).toBe(true);
  expect(away.app_badge_count).toBe(baseBadge + 1);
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
