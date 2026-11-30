import { resolveEnabled } from "./resolveEnabled";

/**
 * Home as the home base: Home's Overview drawn from what the app already
 * knows (WP-66); WP-64's sample day only in a test build. A preview feature,
 * off by default, listed in `preview-features.json` the way `shell-frame` is
 * (`./shellFrame.ts`).
 */
export const HOME_BASE_FEATURE_ID = "home-base";

/**
 * Test apps only (this branch is never merged): a page built with
 * `VITE_LUCA_HOME_BASE=1` draws the home base unless the override says no.
 * `?.`: node's unit tests run without Vite's env.
 */
const onInThisBuild = (): boolean =>
  import.meta.env?.VITE_LUCA_HOME_BASE === "1";

/** Pure resolution: the preview override decides; without one, the build. */
export function resolveHomeBaseEnabled(
  overrides: Record<string, boolean>,
): boolean {
  return resolveEnabled(HOME_BASE_FEATURE_ID, overrides, onInThisBuild());
}
