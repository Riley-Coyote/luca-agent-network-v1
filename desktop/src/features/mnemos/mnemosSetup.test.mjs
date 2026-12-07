import assert from "node:assert/strict";
import test from "node:test";
import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";

import {
  copyCommand,
  MNEMOS_CONNECT_COMMAND,
  MNEMOS_EMBEDDINGS_COMMAND,
  MNEMOS_INSTALL_COMMAND,
  MnemosMissingState,
  MnemosNoMindsState,
} from "./MnemosSetupState.tsx";

test("missing Mnemos state renders guided setup with verified install command and re-check", () => {
  const html = renderToStaticMarkup(
    React.createElement(MnemosMissingState, {
      onCheckAgain: async () => {},
    }),
  );
  assert.match(html, /data-testid="mnemos-state-missing"/);
  assert.match(html, /Mnemos isn’t on this Mac\./);
  assert.match(html, /persistent continuity/);
  assert.match(html, /journal/);
  assert.match(html, /quiet hours/);
  assert.match(html, /data-testid="mnemos-install-command"/);
  assert.equal(
    MNEMOS_INSTALL_COMMAND,
    'pip install "mnemos-continuity[mcp,embeddings]"',
  );
  assert.ok(html.includes("mnemos-continuity[mcp,embeddings]"));
  assert.ok(html.includes(MNEMOS_EMBEDDINGS_COMMAND));
  assert.match(html, /data-testid="mnemos-install-copy"/);
  assert.match(html, />Copy</);
  assert.match(html, /data-testid="mnemos-check-again"/);
  assert.match(html, />Check again</);
});

test("no-minds Mnemos state stays calm with guidance and Check again action", () => {
  const html = renderToStaticMarkup(
    React.createElement(MnemosNoMindsState, {
      onCheckAgain: async () => {},
    }),
  );
  assert.match(html, /data-testid="mnemos-state-no-minds"/);
  assert.match(
    html,
    /Mnemos is installed, but it doesn’t keep a memory on this Mac yet\./,
  );
  assert.ok(html.includes(MNEMOS_CONNECT_COMMAND));
  assert.match(html, /agent’s Mnemos page/);
  assert.match(html, /data-testid="mnemos-check-again"/);
  assert.match(html, />Check again</);
});

test("copyCommand returns copied on success and failed without throwing on error", async () => {
  let written = "";
  const ok = await copyCommand(MNEMOS_INSTALL_COMMAND, async (text) => {
    written = text;
  });
  assert.equal(ok, "copied");
  assert.equal(written, MNEMOS_INSTALL_COMMAND);

  const err = await copyCommand(MNEMOS_INSTALL_COMMAND, async () => {
    throw new Error("clipboard unavailable");
  });
  assert.equal(err, "failed");
});
