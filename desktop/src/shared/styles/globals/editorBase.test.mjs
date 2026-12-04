import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { describe, it } from "node:test";

// WP-78: the app keeps the editor library's base sheet itself, word for word,
// so it cannot disappear when the library takes its own copy away. This holds
// the copy to the installed package: an upgrade that changes the sheet fails
// here until the app's copy is updated.

const UPDATE =
  "update the app's copy (src/shared/styles/globals/editor-base.css)";
const packageDir = new URL(
  "../../../../node_modules/@tiptap/core/",
  import.meta.url,
);

function installedSheet() {
  const built = new URL("dist/index.js", packageDir);
  assert.ok(
    existsSync(built),
    `@tiptap/core's built editor was not found at ${built.pathname}: ${UPDATE}`,
  );
  const source = readFileSync(built, "utf8");
  const start = source.indexOf("var style = `");
  assert.notEqual(
    start,
    -1,
    `@tiptap/core no longer defines its base sheet where it did: ${UPDATE}`,
  );
  const from = start + "var style = `".length;
  const end = source.indexOf("`", from);
  assert.notEqual(end, -1, `@tiptap/core's base sheet has no end: ${UPDATE}`);
  return source.slice(from, end);
}

function appCopy() {
  const css = readFileSync(
    new URL("./editor-base.css", import.meta.url),
    "utf8",
  );
  const begin = "/* @tiptap/core base sheet: begin */\n";
  const end = "\n/* @tiptap/core base sheet: end */";
  const from = css.indexOf(begin);
  const to = css.indexOf(end);
  assert.ok(from !== -1 && to > from, "the app's copy lost its markers");
  return { css, sheet: css.slice(from + begin.length, to) };
}

describe("the editor's own rules (WP-78)", () => {
  it("are the installed library's base sheet, word for word", () => {
    const installed = installedSheet();
    assert.ok(
      installed.includes("white-space: break-spaces"),
      `@tiptap/core's base sheet looks empty or changed: ${UPDATE}`,
    );
    assert.equal(
      appCopy().sheet,
      installed,
      `@tiptap/core's base sheet changed: ${UPDATE}`,
    );
  });

  it("name the package and version they were copied from", () => {
    const { version } = JSON.parse(
      readFileSync(new URL("package.json", packageDir), "utf8"),
    );
    assert.match(
      appCopy().css,
      new RegExp(`@tiptap/core ${version.replaceAll(".", "\\.")} `),
      `the copy names another version than the installed ${version}: ${UPDATE}`,
    );
  });

  it("load with the app's global styles, before anything that refines the editor", () => {
    const globals = readFileSync(
      new URL("../globals.css", import.meta.url),
      "utf8",
    );
    const own = globals.indexOf('@import "./globals/editor-base.css";');
    assert.notEqual(own, -1, "globals.css no longer loads the editor's rules");
    assert.ok(own < globals.indexOf('@import "./globals/composer.css";'));
  });
});
