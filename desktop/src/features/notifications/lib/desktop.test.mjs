import assert from "node:assert/strict";
import test from "node:test";

import { sendDesktopNotification } from "./desktop.ts";

// A browser window whose notifications are allowed, recording each one shown.
async function withNotifications(run) {
  const previousWindow = globalThis.window;
  const shown = [];
  class RecordingNotification {
    static permission = "granted";
    constructor(title) {
      shown.push(title);
    }
    close() {}
  }
  globalThis.window = { Notification: RecordingNotification };
  try {
    await run(shown);
  } finally {
    globalThis.window = previousWindow;
  }
}

// WP-82: a waiting card's notification is asked once more just before it is
// shown, after the permission check. Answered meanwhile, it shows nothing.
test("a card no longer wanted shows no notification", async () => {
  await withNotifications(async (shown) => {
    let asked = 0;
    const sent = await sendDesktopNotification({
      title: "Waiting for your answer",
      stillWanted: () => {
        asked += 1;
        return false;
      },
    });
    assert.equal(sent, false);
    assert.equal(asked, 1);
    assert.deepEqual(shown, []);
  });
});

test("a card still wanted shows its notification", async () => {
  await withNotifications(async (shown) => {
    const sent = await sendDesktopNotification({
      title: "Waiting for your answer",
      stillWanted: () => true,
    });
    assert.equal(sent, true);
    assert.deepEqual(shown, ["Waiting for your answer"]);
  });
});
