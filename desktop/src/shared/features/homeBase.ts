import { resolveEnabled } from "./resolveEnabled";

/**
 * Home as the home base (WP-64): a design study of Home's Overview, drawn
 * with fixture content only. A preview feature, off by default, listed in
 * `preview-features.json` the way `shell-frame` is (`./shellFrame.ts`).
 */
export const HOME_BASE_FEATURE_ID = "home-base";

/** Pure resolution: the preview override decides, off when there is none. */
export function resolveHomeBaseEnabled(
  overrides: Record<string, boolean>,
): boolean {
  return resolveEnabled(HOME_BASE_FEATURE_ID, overrides, false);
}
