import { invoke } from "@tauri-apps/api/core";

/**
 * `unknown` means the desktop could not test honestly (a proxy, a runtime
 * whose model address it would have to guess); it never changes the screen.
 */
export type ModelReachabilityStatus = "reachable" | "unreachable" | "unknown";

export type ModelReachability = {
  status: ModelReachabilityStatus;
  /** The provider's plain name ("Claude") when the address is known. */
  provider: string | null;
};

/**
 * Can this Mac reach the resident's model? The native side resolves the
 * model's host and opens one TCP connection to its port, each step limited to
 * three seconds, and closes it. Nothing is sent and nothing is kept.
 */
export function probeModelReachability(
  residentPubkey: string,
): Promise<ModelReachability> {
  return invoke<ModelReachability>("probe_model_reachability", {
    residentPubkey,
  });
}
