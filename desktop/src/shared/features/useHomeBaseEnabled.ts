import { resolveHomeBaseEnabled } from "./homeBase";
import { useFeatureSnapshot } from "./useFeatureEnabled";

/** Reactive: whether Home draws the home-base study (see `./homeBase.ts`). */
export function useHomeBaseEnabled(): boolean {
  return resolveHomeBaseEnabled(useFeatureSnapshot());
}
