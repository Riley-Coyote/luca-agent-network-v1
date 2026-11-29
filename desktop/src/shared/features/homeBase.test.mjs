import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { resolveHomeBaseEnabled } from "./homeBase.ts";

describe("resolveHomeBaseEnabled", () => {
  it("is off by default", () => {
    assert.equal(resolveHomeBaseEnabled({}), false);
    assert.equal(resolveHomeBaseEnabled({ "shell-frame": true }), false);
  });

  it("follows the preview override", () => {
    assert.equal(resolveHomeBaseEnabled({ "home-base": true }), true);
    assert.equal(resolveHomeBaseEnabled({ "home-base": false }), false);
  });
});
