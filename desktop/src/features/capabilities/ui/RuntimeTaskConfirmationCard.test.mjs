import assert from "node:assert/strict";
import test from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  RuntimeTaskConfirmationCard,
  privateAskAccessSelection,
} from "./RuntimeTaskConfirmationCard.tsx";
import {
  RuntimeTaskProposalConfirmation,
  runtimeTaskProposalDefaultResponse,
  runtimeTaskProposalDefaultsLine,
} from "./RuntimeTaskProposalConfirmation.tsx";
import { InRoomStack } from "../../channels/ui/roomStackNeedsSlot.ts";
import { SHELL_FRAME_FEATURE_ID } from "../../../shared/features/shellFrame.ts";
import { ShellFrameDrawn } from "../../../shared/features/shellFrameDrawn.ts";
import { OVERRIDES_KEY } from "../../../shared/features/store.ts";
import { emitChange } from "../../../shared/features/useFeatureEnabled.ts";

const draft = {
  conversationId: "private-chat",
  residentPubkey: "resident",
  residentName: "Luca",
  runtimeFamily: "claude_code",
  summary: "Write a poem",
  prompt: "Write a poem",
  options: { purpose: "ask", model: "claude-bound-model" },
  targetWorkingFolder: "/private/owner-only-scratch",
  workingFolder: "/private/owner-only-scratch",
};

function render(fields = {}) {
  const client = new QueryClient();
  return renderToStaticMarkup(
    createElement(
      QueryClientProvider,
      { client },
      createElement(RuntimeTaskConfirmationCard, {
        draft: { ...draft, ...fields },
        onCancel() {},
        onConfirm: async () => {},
        onConfirmed() {},
      }),
    ),
  );
}

test("API access needs host eligibility plus explicit selection; remember alone never switches accounts", () => {
  for (const canRememberPrivateAsk of [undefined, false]) {
    assert.deepEqual(
      privateAskAccessSelection(
        { ...draft, canRememberPrivateAsk },
        true,
        true,
      ),
      {},
    );
  }
  const eligible = { ...draft, canRememberPrivateAsk: true };
  assert.deepEqual(privateAskAccessSelection(eligible, false, true), {});
  assert.deepEqual(privateAskAccessSelection(eligible, true, false), {
    useClaudeApi: true,
    rememberAccess: false,
    runtimeFamily: "claude_code",
    permissionMode: "normal",
    workingFolder: draft.targetWorkingFolder,
  });
  assert.equal(
    privateAskAccessSelection(eligible, true, true).rememberAccess,
    true,
  );
});

test("API selection cannot carry an alternate runtime, full access, or a selected project folder", () => {
  const selection = privateAskAccessSelection(
    {
      ...draft,
      canRememberPrivateAsk: true,
      runtimeFamily: "codex",
      workingFolder: "/project/secret",
    },
    true,
    true,
  );
  assert.equal(selection.runtimeFamily, "claude_code");
  assert.equal(selection.permissionMode, "normal");
  assert.equal(selection.workingFolder, draft.targetWorkingFolder);
});

test("new review starts unchecked and discloses billing, budget and no project tools", () => {
  for (const summary of ["Write a poem", "Write another poem"]) {
    const html = render({ canRememberPrivateAsk: true, summary });
    assert.match(html, /Use the connected Claude API account for this answer/);
    assert.match(html, /\$0\.25 task budget/);
    assert.match(html, /Final charges come from Anthropic/);
    assert.match(html, /No project files or tools/);
    assert.match(html, /Only your current message goes to/);
    assert.match(html, /claude-bound-model/);
    assert.doesNotMatch(html, /Synthetic writing only/);
    assert.doesNotMatch(html, /checked=""/);
    assert.doesNotMatch(html, /Remember for matching asks/);
    assert.match(html, /type="checkbox"/);
    assert.match(html, /aria-describedby=/);
  }
});

test("shared Needs-you and Activity Run never selects API or remembers access implicitly", () => {
  const proposal = {
    ...draft,
    proposalId: "proposal",
    canRememberPrivateAsk: true,
  };
  assert.deepEqual(
    runtimeTaskProposalDefaultResponse(proposal, "/scratch", true),
    {
      approved: true,
      permissionMode: "normal",
      proposalId: "proposal",
      runtimeFamily: "claude_code",
      workingFolder: "/scratch",
    },
  );
  assert.deepEqual(
    runtimeTaskProposalDefaultResponse(proposal, "/scratch", false),
    {
      approved: false,
      proposalId: "proposal",
    },
  );
  for (const folder of [null, "   "]) {
    assert.throws(
      () => runtimeTaskProposalDefaultResponse(proposal, folder, true),
      /Nothing was started/,
    );
  }
});

test("ineligible proposals keep the existing native review without API controls", () => {
  const html = render();
  assert.doesNotMatch(html, /connected Claude API account/);
  assert.match(html, /Working folder/);
  assert.match(html, /Permission mode/);
});

test("the compact review cannot send to a folder or label instead of the exact native session", () => {
  const proposal = {
    ...draft,
    proposalId: "native",
    operation: "send_message",
    sourceId: "source",
    sessionId: "session",
    targetWorkingFolder: "/exact",
  };
  for (const changed of [
    { sourceId: "" },
    { sessionId: " " },
    { targetWorkingFolder: null },
  ]) {
    assert.throws(
      () =>
        runtimeTaskProposalDefaultResponse(
          { ...proposal, ...changed },
          "/exact",
          true,
        ),
      /Nothing was sent/,
    );
  }
  assert.throws(
    () => runtimeTaskProposalDefaultResponse(proposal, "/previous", true),
    /Nothing was sent/,
  );
  assert.equal(
    runtimeTaskProposalDefaultResponse(proposal, "/exact", true).approved,
    true,
  );
  assert.equal(
    runtimeTaskProposalDefaultResponse(
      { ...proposal, sourceId: null },
      null,
      false,
    ).approved,
    false,
  );
});

test("the face's Run carries what the details' pickers say now (WP-80b, Decided 3)", () => {
  const proposal = { ...draft, proposalId: "chosen", options: undefined };
  const chosen = {
    runtimeFamily: "codex",
    workingFolder: "/picked",
    permissionMode: "full_access",
  };
  assert.deepEqual(
    runtimeTaskProposalDefaultResponse(proposal, "/default", true, chosen),
    {
      approved: true,
      permissionMode: "full_access",
      proposalId: "chosen",
      runtimeFamily: "codex",
      workingFolder: "/picked",
    },
  );
  // API access chosen in the details travels as chosen, never implied.
  assert.deepEqual(
    runtimeTaskProposalDefaultResponse(
      { ...proposal, canRememberPrivateAsk: true },
      "/default",
      true,
      {
        runtimeFamily: "claude_code",
        workingFolder: "/scratch",
        permissionMode: "normal",
        useClaudeApi: true,
        rememberAccess: false,
      },
    ),
    {
      approved: true,
      permissionMode: "normal",
      proposalId: "chosen",
      runtimeFamily: "claude_code",
      workingFolder: "/scratch",
      useClaudeApi: true,
      rememberAccess: false,
    },
  );
  // Not now ignores any choice; an empty chosen folder starts nothing.
  assert.deepEqual(
    runtimeTaskProposalDefaultResponse(proposal, "/default", false, chosen),
    { approved: false, proposalId: "chosen" },
  );
  assert.throws(
    () =>
      runtimeTaskProposalDefaultResponse(proposal, "/default", true, {
        ...chosen,
        workingFolder: " ",
      }),
    /Nothing was started/,
  );
  // An existing session's target is fixed: a choice cannot move it.
  const native = {
    ...proposal,
    operation: "send_message",
    sourceId: "source",
    sessionId: "session",
    targetWorkingFolder: "/exact",
  };
  assert.equal(
    runtimeTaskProposalDefaultResponse(native, "/exact", true, chosen)
      .workingFolder,
    "/exact",
  );
});

function renderFaced(fields = {}) {
  const client = new QueryClient();
  return renderToStaticMarkup(
    createElement(
      QueryClientProvider,
      { client },
      createElement(RuntimeTaskConfirmationCard, {
        draft: { ...draft, options: undefined, ...fields },
        faced: { onChange() {} },
        onCancel() {},
        onConfirm: async () => {},
        onConfirmed() {},
      }),
    ),
  );
}

test("under a face the details have no X and no answer of their own (WP-80b, Decided 3)", () => {
  for (const fields of [
    {},
    {
      operation: "send_message",
      sourceId: "source",
      sessionId: "session",
      targetLabel: "Release notes",
      targetWorkingFolder: "/exact",
      message: "Please tighten the release notes.",
    },
  ]) {
    const html = renderFaced(fields);
    assert.doesNotMatch(html, /aria-label="Close"/);
    assert.doesNotMatch(html, />Cancel</);
    assert.doesNotMatch(html, />(Run|Send|Continue|Ask)</);
    assert.doesNotMatch(html, /<button[^>]*runtime-task-confirm/);
  }
  // The classic card keeps its own X and buttons.
  const classic = render({ options: undefined });
  assert.match(classic, /aria-label="Close"/);
  assert.match(classic, />Cancel</);
});

test("a send's details are App, Permissions, Working folder and the note (WP-80b, Decided 4)", () => {
  const html = renderFaced({
    operation: "send_message",
    sourceId: "source",
    sessionId: "session",
    targetLabel: "Release notes",
    targetWorkingFolder: "/exact",
    message: "Please tighten the release notes.",
  });
  assert.match(html, />App</);
  assert.match(html, />Permissions</);
  assert.match(html, />Working folder</);
  assert.match(html, /This sends your message to Claude Code/);
  assert.doesNotMatch(html, /Please tighten the release notes/);
  assert.doesNotMatch(html, /Requested with/);
  assert.doesNotMatch(html, /runtime-task-message/);
});

test("with no face above it, a send's card shows the message itself", () => {
  const html = render({
    operation: "send_message",
    sourceId: "source",
    sessionId: "session",
    targetLabel: "Release notes",
    targetWorkingFolder: "/exact",
    message: "Please tighten the release notes.",
  });
  assert.match(html, /data-testid="runtime-task-message"/);
  assert.match(html, /Please tighten the release notes\./);
  assert.match(html, /aria-label="Close"/);
});

test("the faint line says a lasting grant whenever Run sends one", () => {
  const proposal = {
    ...draft,
    proposalId: "remembered",
    options: undefined,
    canRememberPrivateAsk: true,
  };
  const api = (rememberAccess) => ({
    runtimeFamily: "claude_code",
    workingFolder: "/synthetic/picked",
    permissionMode: "normal",
    useClaudeApi: true,
    rememberAccess,
  });
  for (const rememberAccess of [true, false]) {
    const chosen = api(rememberAccess);
    const sent = runtimeTaskProposalDefaultResponse(
      proposal,
      "/default",
      true,
      chosen,
    );
    const line = runtimeTaskProposalDefaultsLine(proposal, "/default", chosen);
    assert.equal(sent.rememberAccess, rememberAccess);
    assert.equal(line.includes("Claude API, remembered"), rememberAccess);
    assert.equal(line.startsWith("Claude API"), true);
    assert.equal(line.endsWith("picked"), true);
  }
});

test("a new task's details under a face say nothing the face says: pickers and the note", () => {
  const html = renderFaced({});
  assert.doesNotMatch(html, />Run task</);
  assert.doesNotMatch(html, /Nothing starts until you confirm/);
  assert.doesNotMatch(html, /Requested with/);
  assert.doesNotMatch(html, new RegExp(`>${draft.summary}<`));
  assert.match(html, />Working folder</);
  assert.match(html, /Nothing else starts\./);
  // The unfaced card keeps all of it.
  const classic = render({ options: undefined });
  assert.match(classic, />Run task</);
  assert.match(classic, /Nothing starts until you confirm/);
  assert.match(classic, /Requested with/);
});

test("a continue's words are drawn wherever a send's are, and only when the host gave them (WP-89)", () => {
  const continued = {
    operation: "continue_session",
    sourceId: "source",
    sessionId: "session",
    targetLabel: "Release notes",
    targetWorkingFolder: "/exact",
    message: "Pick up where the install guide left off.",
  };
  // The classic card shows them whole, as a send's.
  const classic = render(continued);
  assert.match(classic, /data-testid="runtime-task-message"/);
  assert.match(classic, /Pick up where the install guide left off\./);
  // Under a face the face shows them; the details do not repeat them.
  const faced = renderFaced(continued);
  assert.doesNotMatch(faced, /Pick up where the install guide left off/);
  assert.doesNotMatch(faced, /runtime-task-message/);
  // An older host gave none: nothing is made up in their place.
  const old = render({ ...continued, message: undefined });
  assert.doesNotMatch(old, /runtime-task-message/);
  assert.doesNotMatch(old, /First line:/);
  assert.match(old, new RegExp(`>${draft.summary}<`));
});

test("under a face the details name the session whole, as their first fact", () => {
  const name = "Check keyboard access across the settings pages";
  for (const operation of ["send_message", "continue_session"]) {
    const faced = renderFaced({
      operation,
      sourceId: "source",
      sessionId: "session",
      targetLabel: `${name.slice(0, 20)}\u201d${name.slice(20)}`,
      targetWorkingFolder: "/exact",
      message: "Pick up where the install guide left off.",
    });
    const shown = `${name.slice(0, 20)}\u2019${name.slice(20)}`;
    assert.match(
      faced,
      new RegExp(
        `^[^]*?<span>Session</span><span class="break-words text-ink" data-testid="runtime-task-session-name">${shown}</span>`,
      ),
    );
    // It comes before every other fact.
    assert.ok(faced.indexOf("Session</span>") < faced.indexOf("App</span>"));
  }
  // A new task has no session to name.
  assert.doesNotMatch(renderFaced({}), /runtime-task-session-name/);
});

test("under a face a new task's note says what happens, as an existing session's does", () => {
  assert.match(
    renderFaced({}),
    /When it’s done, Luca adds one short summary to the conversation it was asked in\. Nothing else starts\./,
  );
  assert.doesNotMatch(renderFaced({}), /Confirming authorizes/);
  // The classic card keeps its sentence.
  assert.match(
    render({ options: undefined }),
    /Confirming authorizes this exact task/,
  );
});

const stackedProposals = [
  {
    proposalId: "proposal-1",
    conversationId: "room-1",
    residentPubkey: "resident-luca",
    runtimeFamily: "claude_code",
    summary: "Audit the migration script",
    createdAt: "2026-12-06T10:00:00Z",
  },
  {
    proposalId: "proposal-2",
    conversationId: "room-1",
    residentPubkey: "resident-atlas",
    runtimeFamily: "codex",
    operation: "send_message",
    sourceId: "source-1",
    sessionId: "session-1",
    targetLabel: "Release notes",
    targetWorkingFolder: "/repo/app",
    summary: "Tighten the release notes",
    message: "Please keep the changelog to one screen.",
    createdAt: "2026-12-06T10:01:00Z",
  },
  {
    proposalId: "proposal-3",
    conversationId: "room-1",
    residentPubkey: "resident-unknown",
    runtimeFamily: "claude_code",
    operation: "continue_session",
    sourceId: "source-2",
    sessionId: "session-2",
    targetLabel: "Install guide",
    targetWorkingFolder: "/repo/docs",
    summary: "Finish the install guide",
    message: "Pick up where macOS setup left off.",
    createdAt: "2026-12-06T10:02:00Z",
  },
];

const stackedResidentNames = new Map([
  ["resident-luca", "Luca"],
  ["resident-atlas", "Atlas"],
]);

function renderProposals(
  proposals,
  {
    framed = false,
    inStack = framed,
    residentNames = stackedResidentNames,
  } = {},
) {
  const prevWindow = globalThis.window;
  const prevConsoleError = console.error;
  const consoleErrors = [];
  const store = new Map(
    framed
      ? [[OVERRIDES_KEY, JSON.stringify({ [SHELL_FRAME_FEATURE_ID]: true })]]
      : [],
  );
  globalThis.window = {
    localStorage: {
      getItem: (key) => store.get(key) ?? null,
      setItem: (key, value) => store.set(key, value),
      removeItem: (key) => store.delete(key),
    },
  };
  console.error = (...args) => {
    consoleErrors.push(args.map(String).join(" "));
  };
  emitChange();
  try {
    const client = new QueryClient();
    const content = createElement(RuntimeTaskProposalConfirmation, {
      proposals,
      projectSourceIds: [],
      residentNames,
    });
    const tree = framed
      ? createElement(
          ShellFrameDrawn.Provider,
          { value: true },
          createElement(InRoomStack.Provider, { value: inStack }, content),
        )
      : content;
    const html = renderToStaticMarkup(
      createElement(QueryClientProvider, { client }, tree),
    );
    assert.deepEqual(
      consoleErrors,
      [],
      `unexpected React errors: ${consoleErrors.join("; ")}`,
    );
    return html;
  } finally {
    console.error = prevConsoleError;
    if (prevWindow === undefined) delete globalThis.window;
    else globalThis.window = prevWindow;
    emitChange();
  }
}

test("empty proposal lists render nothing in both framed and classic modes", () => {
  assert.equal(renderProposals([], { framed: true }), "");
  assert.equal(renderProposals([], { framed: false }), "");
});

test("under the shell frame every pending proposal renders in order as its own ask li with WP-80b answer order", () => {
  const html = renderProposals(stackedProposals, { framed: true });
  // Direct <li> siblings only so every proposal sits cleanly in the room's <ul>.
  assert.equal(html.startsWith("<li "), true);
  assert.equal(html.endsWith("</li>"), true);

  const items = [...html.matchAll(/<li\b[^>]*>[\s\S]*?<\/li>/g)].map(
    (match) => match[0],
  );
  assert.equal(items.length, 3);
  assert.deepEqual(
    items.map((item) => item.match(/data-proposal-id="([^"]+)"/)?.[1]),
    ["proposal-1", "proposal-2", "proposal-3"],
  );
  for (const item of items) {
    assert.match(item, /data-testid="runtime-task-proposal-row"/);
    assert.match(item, /data-answers-right=""/);
  }

  assert.match(items[0], /Audit the migration script/);
  assert.match(items[0], /Luca asks/);
  assert.match(items[1], /Tighten the release notes/);
  assert.match(items[1], /Atlas asks to send this to /);
  assert.match(items[1], /Please keep the changelog to one screen\./);
  assert.match(items[2], /Finish the install guide/);
  assert.match(items[2], /Your resident asks to continue /);
  assert.match(items[2], /Pick up where macOS setup left off\./);

  const buttonOrder = (item) =>
    [
      ...item.matchAll(
        /data-testid="needs-you-proposal-(?:not-now|run)"[^>]*>([^<]+)</g,
      ),
    ].map((match) => match[1]);
  assert.deepEqual(buttonOrder(items[0]), ["Not now", "Run"]);
  assert.deepEqual(buttonOrder(items[1]), ["Not now", "Send"]);
  assert.deepEqual(buttonOrder(items[2]), ["Not now", "Continue"]);
  for (const item of items) {
    assert.match(
      item,
      /data-ask-main=""[^>]*data-testid="needs-you-proposal-run"/,
    );
  }
});

test("without the shell frame every pending proposal renders in order as its own confirmation card", () => {
  const html = renderProposals(stackedProposals, { framed: false });
  const cards = [...html.matchAll(/<section\b[^>]*>[\s\S]*?<\/section>/g)].map(
    (match) => match[0],
  );
  assert.equal(cards.length, 3);
  for (const card of cards) {
    assert.match(card, /data-testid="runtime-task-confirmation"/);
    assert.match(card, /\bmb-2\b/);
  }
  assert.match(cards[0], /Audit the migration script/);
  assert.match(cards[0], /Requested with Luca/);
  assert.match(cards[1], /Release notes/);
  assert.match(cards[1], /Please keep the changelog to one screen\./);
  assert.match(cards[1], /Requested with Atlas/);
  assert.match(cards[2], /Install guide/);
  assert.match(cards[2], /Pick up where macOS setup left off\./);
  assert.match(cards[2], /Requested with Your resident/);
});
