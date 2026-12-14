//! Where a runtime CLI actually lives, and whether it is new enough to use.
//!
//! Background (WP-SETUP1, 2026-09-12): on a clean Mac the app found
//! `/opt/homebrew/bin/codex` — a symlink to `@openai/codex` **0.1.2504161551**
//! installed 2025-04-16 — declared Codex "installed", and then asked the owner
//! to sign in to something they were already signed in to. The real Codex
//! (`/Applications/ChatGPT.app/Contents/Resources/codex`, `codex-cli
//! 0.154.0-alpha.6.2`, already `Logged in using ChatGPT`) was never looked at,
//! because it is not on any shell PATH.
//!
//! This module fixes both halves:
//!
//! * **Look where runtimes actually live.** A fixed, logged search order that
//!   starts with an explicit user override and known application-bundle
//!   locations, then the well-known bin directories, then the login-shell
//!   PATH, then the app's own managed tooling.
//! * **Refuse a fossil.** Every candidate is probed for `--version` and gated
//!   against a minimum sourced from the adapter's own dependency pin. A
//!   candidate below the minimum is *not a find*: it is recorded, with the
//!   reason, and skipped. When several candidates pass, the newest wins.

use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::OnceLock;
use std::time::{Duration, Instant};

use super::KnownAcpRuntime;
use crate::managed_agents::{buzz_managed_node_bin_dir, buzz_managed_npm_bin_dir};

/// A place the search looks, in order, for a runtime CLI.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum SearchLocation {
    /// `$<VAR>` — an explicit path set by the owner. Always wins.
    Override { env_var: String },
    /// A CLI that ships inside an application bundle (ChatGPT.app, …).
    Bundle { path: PathBuf },
    /// A well-known bin directory, searched whether or not it is on PATH.
    Directory { path: PathBuf },
    /// `zsh -l -c 'command -v <cli>'` — right for setups we cannot enumerate.
    LoginShell,
    /// The app's own managed node-tools prefix.
    Managed { path: PathBuf },
}

impl SearchLocation {
    pub(crate) fn describe(&self) -> String {
        match self {
            SearchLocation::Override { env_var } => format!("override ${env_var}"),
            SearchLocation::Bundle { path } => format!("bundle {}", path.display()),
            SearchLocation::Directory { path } => format!("dir {}", path.display()),
            SearchLocation::LoginShell => "login-shell PATH".to_string(),
            SearchLocation::Managed { path } => format!("managed {}", path.display()),
        }
    }
}

/// Why a candidate that exists on disk was not accepted.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct RejectedCandidate {
    pub path: PathBuf,
    pub version: Option<String>,
    pub reason: String,
}

/// The outcome of looking for one runtime's CLI.
#[derive(Debug, Clone, Default)]
pub(crate) struct RuntimeCliResolution {
    /// The newest candidate that met the minimum, if any.
    pub path: Option<PathBuf>,
    /// Its reported version string, verbatim.
    pub version: Option<String>,
    /// Candidates found but refused, each with the reason.
    pub rejected: Vec<RejectedCandidate>,
    /// Every location consulted, in order, as human-readable strings.
    pub searched: Vec<String>,
}

/// Expand a leading `~/` against the current home directory.
fn expand_home(raw: &str) -> Option<PathBuf> {
    if let Some(rest) = raw.strip_prefix("~/") {
        return dirs::home_dir().map(|home| home.join(rest));
    }
    Some(PathBuf::from(raw))
}

/// The well-known bin directories, in the order Decision 1 fixes them.
///
/// These are searched *whether or not* they are on any shell PATH — the whole
/// point of the clean-Mac failure is that the interesting directory was not.
fn well_known_dirs() -> Vec<PathBuf> {
    let mut dirs_out: Vec<PathBuf> = Vec::new();
    if let Some(home) = dirs::home_dir() {
        dirs_out.push(home.join(".local/bin"));
    }
    dirs_out.push(PathBuf::from("/opt/homebrew/bin"));
    dirs_out.push(PathBuf::from("/usr/local/bin"));
    if let Some(home) = dirs::home_dir() {
        dirs_out.push(home.join(".bun/bin"));
        dirs_out.push(home.join(".npm-global/bin"));
    }
    dirs_out.push(PathBuf::from("/usr/bin"));
    dirs_out.push(PathBuf::from("/home/linuxbrew/.linuxbrew/bin"));
    dirs_out
}

/// The full, ordered search plan for one runtime's CLI.
///
/// Pure — builds no processes and touches no disk beyond `dirs::home_dir()`.
/// Exposed so the startup log and the tests can both read the same list.
pub(crate) fn cli_search_order(runtime: &KnownAcpRuntime) -> Vec<SearchLocation> {
    let mut order = Vec::new();
    if let Some(env_var) = runtime.cli_override_env {
        order.push(SearchLocation::Override {
            env_var: env_var.to_string(),
        });
    }
    for raw in runtime.bundle_cli_paths {
        if let Some(path) = expand_home(raw) {
            order.push(SearchLocation::Bundle { path });
        }
    }
    for path in well_known_dirs() {
        order.push(SearchLocation::Directory { path });
    }
    order.push(SearchLocation::LoginShell);
    for managed in [buzz_managed_npm_bin_dir(), buzz_managed_node_bin_dir()]
        .into_iter()
        .flatten()
    {
        order.push(SearchLocation::Managed { path: managed });
    }
    order
}

/// Pull the first dotted numeric token out of a `--version` line.
///
/// Handles both shapes seen in the wild:
/// `codex-cli 0.154.0-alpha.6.2` → `(0, 154, 0)`, and the bare
/// `0.1.2504161551` the April-2025 relic prints → `(0, 1, 2504161551)`.
/// Pre-release and build suffixes are dropped before comparison, so an alpha
/// of a new-enough line still counts as new enough.
pub(crate) fn parse_cli_version(output: &str) -> Option<(u64, u64, u64)> {
    for token in output.split_whitespace() {
        let core = token
            .trim_start_matches('v')
            .split(['-', '+'])
            .next()
            .unwrap_or("");
        let mut parts = core.split('.');
        let (Some(major), Some(minor)) = (parts.next(), parts.next()) else {
            continue;
        };
        let patch = parts.next().unwrap_or("0");
        if let (Ok(major), Ok(minor), Ok(patch)) = (
            major.parse::<u64>(),
            minor.parse::<u64>(),
            patch.parse::<u64>(),
        ) {
            return Some((major, minor, patch));
        }
    }
    None
}

/// Run `<path> <args…>` with a hard deadline and return trimmed stdout+stderr.
///
/// Bounded at 5 seconds. A CLI that cannot start at all (the relic's
/// `#!/usr/bin/env node` shebang with no `node` on PATH) fails here, which is
/// exactly the right answer: a binary that cannot run is not a find.
fn run_version_probe(path: &Path, args: &[&str], probe_path: Option<String>) -> Option<String> {
    use std::io::{Read as _, Seek as _, SeekFrom};
    const TIMEOUT: Duration = Duration::from_secs(5);

    let mut tmp = tempfile::tempfile().ok()?;
    let mut command = Command::new(path);
    command.args(args);
    if let Some(augmented) = probe_path {
        command.env("PATH", augmented);
    }
    let mut child = command
        .stdin(std::process::Stdio::null())
        .stdout(tmp.try_clone().ok()?)
        .stderr(std::process::Stdio::null())
        .spawn()
        .ok()?;

    let deadline = Instant::now() + TIMEOUT;
    let status = loop {
        match child.try_wait() {
            Ok(Some(status)) => break status,
            Ok(None) => {
                if Instant::now() >= deadline {
                    let _ = child.kill();
                    let _ = child.wait();
                    return None;
                }
                std::thread::sleep(Duration::from_millis(50));
            }
            Err(_) => {
                let _ = child.kill();
                let _ = child.wait();
                return None;
            }
        }
    };
    if !status.success() {
        return None;
    }
    tmp.seek(SeekFrom::Start(0)).ok()?;
    let mut buf = Vec::with_capacity(128);
    let _ = (&mut tmp as &mut dyn std::io::Read)
        .take(4096)
        .read_to_end(&mut buf);
    let text = String::from_utf8_lossy(&buf).trim().to_string();
    (!text.is_empty()).then_some(text)
}

fn is_executable_file(path: &Path) -> bool {
    super::is_executable_file(path)
}

fn format_version(v: (u64, u64, u64)) -> String {
    format!("{}.{}.{}", v.0, v.1, v.2)
}

/// Find the newest usable CLI for `runtime`, refusing anything below its
/// minimum and recording why.
///
/// Every candidate is probed, not just the first hit, so a fossil early on a
/// PATH cannot shadow a current binary found later.
pub(crate) fn resolve_runtime_cli(runtime: &KnownAcpRuntime) -> RuntimeCliResolution {
    resolve_runtime_cli_in(
        runtime,
        cli_search_order(runtime),
        crate::managed_agents::readiness::cli_probe::augmented_path,
    )
}

/// [`resolve_runtime_cli`] over a given search order, with the PATH each
/// `--version` probe runs under supplied by `probe_path`.
///
/// The one resolver: `resolve_runtime_cli` passes the real order and PATH;
/// tests pass temp directories so they never search the person's machine.
pub(crate) fn resolve_runtime_cli_in(
    runtime: &KnownAcpRuntime,
    order: Vec<SearchLocation>,
    probe_path: impl Fn() -> Option<String>,
) -> RuntimeCliResolution {
    let Some(cli) = runtime.underlying_cli else {
        return RuntimeCliResolution::default();
    };
    let mut result = RuntimeCliResolution::default();
    let mut best: Option<((u64, u64, u64), PathBuf, String)> = None;
    let mut unversioned: Option<PathBuf> = None;
    let mut seen: Vec<PathBuf> = Vec::new();

    let version_args: Vec<&str> = if runtime.cli_version_args.is_empty() {
        vec!["--version"]
    } else {
        runtime.cli_version_args.to_vec()
    };

    for location in order {
        result.searched.push(location.describe());
        let candidate = match &location {
            SearchLocation::Override { env_var } => std::env::var_os(env_var)
                .map(PathBuf::from)
                .filter(|p| is_executable_file(p)),
            SearchLocation::Bundle { path } => is_executable_file(path).then(|| path.clone()),
            SearchLocation::Directory { path } | SearchLocation::Managed { path } => {
                let joined = path.join(cli);
                is_executable_file(&joined).then_some(joined)
            }
            SearchLocation::LoginShell => super::find_via_login_shell(cli),
        };
        let Some(candidate) = candidate else { continue };
        let canonical = std::fs::canonicalize(&candidate).unwrap_or_else(|_| candidate.clone());
        if seen.contains(&canonical) {
            continue;
        }
        seen.push(canonical);

        // An override is the owner's explicit instruction. Honour it even when
        // it will not answer `--version`; refusing it would leave no way out.
        let is_override = matches!(location, SearchLocation::Override { .. });

        let raw = run_version_probe(&candidate, &version_args, probe_path());
        let Some(raw) = raw else {
            if is_override {
                result.path = Some(candidate.clone());
                result.version = None;
                return result;
            }
            result.rejected.push(RejectedCandidate {
                path: candidate,
                version: None,
                reason: "does not answer --version (cannot start, or too old to have the flag)"
                    .to_string(),
            });
            continue;
        };
        let parsed = parse_cli_version(&raw);
        let Some(parsed) = parsed else {
            if unversioned.is_none() {
                unversioned = Some(candidate.clone());
            }
            result.rejected.push(RejectedCandidate {
                path: candidate,
                version: Some(raw),
                reason: "version output could not be parsed".to_string(),
            });
            continue;
        };
        if let Some(minimum) = runtime.min_cli_version {
            if parsed < minimum {
                result.rejected.push(RejectedCandidate {
                    path: candidate,
                    version: Some(raw),
                    reason: format!(
                        "below the minimum {} required by {}",
                        format_version(minimum),
                        runtime.min_cli_version_source.unwrap_or("the ACP adapter"),
                    ),
                });
                continue;
            }
        }
        if best.as_ref().is_none_or(|(seen, _, _)| parsed > *seen) {
            best = Some((parsed, candidate, raw));
        }
        if is_override {
            break;
        }
    }

    if let Some((_, path, raw)) = best {
        result.path = Some(path);
        result.version = Some(raw);
    } else if runtime.min_cli_version.is_none() {
        // No minimum to enforce and nothing answered a parseable version:
        // fall back to the first thing that at least exists and runs.
        result.path = unversioned;
    }
    result
}

/// Pin an ACP adapter to the same native CLI selected by runtime discovery.
/// Codex's adapter otherwise starts its own bundled dependency, ignoring PATH.
/// A missing native CLI is an error, never permission to substitute that copy.
pub(crate) fn adapter_runtime_cli_environment(
    runtime: Option<&KnownAcpRuntime>,
) -> Result<Option<(&'static str, PathBuf)>, String> {
    let Some(runtime) = runtime else {
        return Ok(None);
    };
    if !matches!(runtime.id, "codex" | "claude") {
        return Ok(None);
    }
    let resolution = resolve_runtime_cli(runtime);
    let path = resolution
        .path
        .and_then(|path| std::fs::canonicalize(path).ok());
    adapter_cli_binding(runtime, path)
}

/// The program one start of a runtime will run, found once for that start.
///
/// Readiness's sign-in check and the adapter pin both read this one answer,
/// so the check asks the program that will run by the same value. Never
/// cached across starts: a "none" must not outlive the person installing the
/// program outside the app.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct StartCli {
    /// The catalog id of the runtime this answer was found for.
    pub runtime_id: &'static str,
    /// The copy `resolve_runtime_cli` chose, or `None` when no copy meets the
    /// minimum.
    pub path: Option<PathBuf>,
}

impl StartCli {
    /// This answer, if it was found for `runtime`; another runtime's answer is
    /// never lent out.
    pub(crate) fn for_runtime(&self, runtime: &KnownAcpRuntime) -> Option<&Self> {
        (self.runtime_id == runtime.id).then_some(self)
    }
}

/// Each runtime's program, found at most once for one readiness pass over
/// many agents (a settings save, an after-install scan, a re-check's old and
/// new). Lives for that pass only, so the next pass sees a program installed
/// in between.
#[derive(Debug, Default)]
pub(crate) struct PassCli {
    found: Vec<(&'static str, Option<StartCli>)>,
}

impl PassCli {
    /// `runtime`'s program for this pass, searched for on first use only.
    pub(crate) fn for_runtime(&mut self, runtime: Option<&KnownAcpRuntime>) -> Option<StartCli> {
        self.for_runtime_with(runtime, |runtime| resolve_start_cli(Some(runtime)))
    }

    /// [`Self::for_runtime`] with the search supplied, so tests can count it.
    pub(crate) fn for_runtime_with(
        &mut self,
        runtime: Option<&KnownAcpRuntime>,
        find: impl FnOnce(&KnownAcpRuntime) -> Option<StartCli>,
    ) -> Option<StartCli> {
        let runtime = runtime?;
        if let Some((_, answer)) = self.found.iter().find(|(id, _)| *id == runtime.id) {
            return answer.clone();
        }
        let answer = find(runtime);
        self.found.push((runtime.id, answer.clone()));
        answer
    }
}

/// Runtimes whose adapter is pinned to the native CLI discovery chose.
fn pins_native_cli(runtime: &KnownAcpRuntime) -> bool {
    matches!(runtime.id, "codex" | "claude")
}

/// Find, once, the program a start of `runtime` will run. `None` for runtimes
/// the adapter pin does not bind, so their starts search nothing new.
pub(crate) fn resolve_start_cli(runtime: Option<&KnownAcpRuntime>) -> Option<StartCli> {
    let runtime = runtime.filter(|runtime| pins_native_cli(runtime))?;
    Some(StartCli {
        runtime_id: runtime.id,
        path: resolve_runtime_cli(runtime).path,
    })
}

/// The adapter pin for one start, from that start's answer.
///
/// A start in setup mode is not pinned: the setup listener never runs the
/// program, so a missing one reaches the person as the setup card rather than
/// as a failed start. Otherwise a missing program is the same error
/// [`adapter_runtime_cli_environment`] gives.
pub(crate) fn start_cli_binding(
    runtime: Option<&KnownAcpRuntime>,
    start_cli: Option<&StartCli>,
    setup_mode: bool,
) -> Result<Option<(&'static str, PathBuf)>, String> {
    let Some(runtime) = runtime else {
        return Ok(None);
    };
    if setup_mode || !pins_native_cli(runtime) {
        return Ok(None);
    }
    let path = match start_cli.and_then(|answer| answer.for_runtime(runtime)) {
        Some(answer) => answer.path.clone(),
        None => resolve_runtime_cli(runtime).path,
    };
    adapter_cli_binding(
        runtime,
        path.and_then(|path| std::fs::canonicalize(path).ok()),
    )
}

fn adapter_cli_binding(
    runtime: &KnownAcpRuntime,
    path: Option<PathBuf>,
) -> Result<Option<(&'static str, PathBuf)>, String> {
    let key = match runtime.id {
        "codex" => "CODEX_PATH",
        "claude" => "CLAUDE_CODE_EXECUTABLE",
        _ => return Ok(None),
    };
    let path = path.filter(|path| path.is_absolute()).ok_or_else(|| {
        format!(
            "{}'s selected native CLI is unavailable. Refresh runtime setup before continuing; no bundled substitute was started.",
            runtime.label
        )
    })?;
    Ok(Some((key, path)))
}

/// The app-owned directory holding one symlink per chosen runtime CLI.
///
/// Prepended to every child process's PATH. Without it, a runtime that lives
/// inside an application bundle stays invisible to the ACP adapter we spawn,
/// and a fossil earlier on the shell PATH answers in its place — which is
/// exactly the clean-Mac failure, one layer down.
pub(crate) fn runtime_shim_dir() -> Option<PathBuf> {
    dirs::data_dir().map(|dir| dir.join("Buzz").join("runtime-bin"))
}

/// Point `<runtime-bin>/<cli>` at the CLI this app decided to use.
///
/// Idempotent: an existing link to the same target is left alone, and a link
/// to a stale target is replaced. Best-effort — a failure here degrades to the
/// previous behaviour rather than blocking discovery.
pub(crate) fn link_runtime_cli(cli: &str, target: &Path) {
    let Some(dir) = runtime_shim_dir() else {
        return;
    };
    if std::fs::create_dir_all(&dir).is_err() {
        return;
    }
    let link = dir.join(cli);
    if let Ok(existing) = std::fs::read_link(&link) {
        if existing == target {
            return;
        }
    }
    let _ = std::fs::remove_file(&link);
    #[cfg(unix)]
    let outcome = std::os::unix::fs::symlink(target, &link);
    #[cfg(windows)]
    let outcome = std::fs::copy(target, &link).map(|_| ());
    if outcome.is_ok() {
        luca_log!(
            info,
            "[runtime-discovery] linked {} -> {}",
            link.display(),
            target.display()
        );
    }
}

/// How an already-signed-in runtime was recognised.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct ExistingAuth {
    pub runtime_id: &'static str,
    /// e.g. `~/.codex/auth.json (auth_mode: chatgpt)`
    pub how: String,
    /// e.g. `ChatGPT`, when the auth file names the mode.
    pub mode: Option<String>,
}

/// Read a runtime's own auth file and say whether it shows a live session.
///
/// Cheap and offline — one small JSON read, no process spawn. Runs *before*
/// the CLI auth probe so a signed-in owner is never shown a sign-in step while
/// a subprocess is still starting up.
pub(crate) fn existing_auth_from_file(runtime: &KnownAcpRuntime) -> Option<ExistingAuth> {
    for raw in runtime.auth_files {
        let Some(path) = expand_home(raw) else {
            continue;
        };
        let Ok(text) = std::fs::read_to_string(&path) else {
            continue;
        };
        let Ok(json) = serde_json::from_str::<serde_json::Value>(&text) else {
            continue;
        };
        if let Some((detail, mode)) = read_credentials(&json) {
            return Some(ExistingAuth {
                runtime_id: runtime.id,
                how: format!("{raw} ({detail})"),
                mode,
            });
        }
    }
    None
}

/// Recognise a live credential document, whatever shape the runtime uses.
///
/// Three real shapes, each read off a real machine rather than guessed:
///
/// * Codex — `~/.codex/auth.json`: `{"auth_mode": "chatgpt", "tokens": {…}}`.
/// * Kimi Code — `~/.kimi-code/credentials/kimi-code.json`:
///   `{"access_token": "…", "expires_at": 1755…}`. The expiry is honoured: an
///   expired token is not a sign-in.
/// * Grok — `~/.grok/auth.json`: one entry per issuer,
///   `{"https://auth.x.ai::<id>": {…}}`.
///
/// Returns `(how, mode)` — a phrase for the log and, when the file says it,
/// the name of the account kind to show the owner.
fn read_credentials(json: &serde_json::Value) -> Option<(String, Option<String>)> {
    let now = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs() as i64)
        .unwrap_or(0);

    // Shape 1: an explicit auth mode.
    if let Some(mode) = json.get("auth_mode").and_then(|v| v.as_str()) {
        let label = match mode {
            "chatgpt" => "ChatGPT".to_string(),
            other => other.to_string(),
        };
        return Some((format!("auth_mode: {mode}"), Some(label)));
    }

    // Shape 2: an OAuth token, possibly with an expiry.
    let has_access_token = json
        .get("access_token")
        .and_then(|v| v.as_str())
        .is_some_and(|token| !token.is_empty());
    if has_access_token {
        if let Some(expires_at) = json.get("expires_at").and_then(|v| v.as_i64()) {
            // Seconds or milliseconds — both appear in the wild.
            let seconds = if expires_at > 100_000_000_000 {
                expires_at / 1000
            } else {
                expires_at
            };
            if seconds <= now {
                return None;
            }
        }
        return Some(("access token present".to_string(), None));
    }

    // Shape 3: tokens under a named key, or one entry per issuer.
    if json.get("tokens").is_some_and(|v| !v.is_null()) {
        return Some(("credentials present".to_string(), None));
    }
    if let Some(map) = json.as_object() {
        for (key, value) in map {
            let issuer_shaped = key.contains("://");
            let non_empty_object = value.as_object().is_some_and(|inner| !inner.is_empty());
            if issuer_shaped && non_empty_object {
                let issuer = key.split("::").next().unwrap_or(key);
                return Some((format!("credentials for {issuer}"), None));
            }
        }
    }
    if json
        .get("OPENAI_API_KEY")
        .and_then(|v| v.as_str())
        .is_some_and(|key| !key.is_empty())
        || json
            .get("apiKey")
            .and_then(|v| v.as_str())
            .is_some_and(|key| !key.is_empty())
    {
        return Some(("API key present".to_string(), None));
    }
    None
}

/// Can Luca check this runtime's sign-in at all?
///
/// False when the runtime offers neither a login-status command nor a readable
/// credential file — Goose keeps its keys in the system keychain, so there is
/// nothing honest to read. The step says so rather than implying the sign-in
/// was verified.
pub(crate) fn auth_is_checkable(runtime: &KnownAcpRuntime) -> bool {
    runtime.auth_probe_args.is_some() || !runtime.auth_files.is_empty()
}

/// Write the whole search plan to the app log once per process.
///
/// Decision 1 asks for every location searched to be reported "once, at
/// startup". This is that line: one block, first call wins, so a Doctor re-run
/// does not spam the log.
pub(crate) fn log_search_order_once(runtimes: &[KnownAcpRuntime]) {
    static LOGGED: OnceLock<()> = OnceLock::new();
    if LOGGED.set(()).is_err() {
        return;
    }
    for runtime in runtimes {
        let Some(cli) = runtime.underlying_cli else {
            continue;
        };
        let order: Vec<String> = cli_search_order(runtime)
            .iter()
            .map(SearchLocation::describe)
            .collect();
        luca_log!(
            info,
            "[runtime-discovery] {}: searching for `{}` (minimum {}, source: {}) in order: {}",
            runtime.id,
            cli,
            runtime
                .min_cli_version
                .map(format_version)
                .unwrap_or_else(|| "none".to_string()),
            runtime.min_cli_version_source.unwrap_or("n/a"),
            order.join(" -> "),
        );
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::managed_agents::discovery::known_acp_runtime_exact;

    fn codex() -> &'static KnownAcpRuntime {
        known_acp_runtime_exact("codex").expect("codex runtime is in the catalog")
    }

    #[test]
    fn adapter_pins_the_selected_native_cli_using_the_provider_owned_override() {
        let path = std::env::current_dir().unwrap().join("native-selected");
        assert_eq!(
            adapter_cli_binding(codex(), Some(path.clone())).unwrap(),
            Some(("CODEX_PATH", path.clone()))
        );
        assert_eq!(
            adapter_cli_binding(
                known_acp_runtime_exact("claude").unwrap(),
                Some(path.clone())
            )
            .unwrap(),
            Some(("CLAUDE_CODE_EXECUTABLE", path))
        );
    }

    #[test]
    fn adapter_never_silently_falls_back_when_native_discovery_has_no_absolute_path() {
        for runtime in [codex(), known_acp_runtime_exact("claude").unwrap()] {
            assert!(adapter_cli_binding(runtime, None).is_err());
            assert!(adapter_cli_binding(runtime, Some(PathBuf::from("relative"))).is_err());
        }
        assert!(adapter_runtime_cli_environment(None).unwrap().is_none());
        assert!(
            adapter_cli_binding(known_acp_runtime_exact("goose").unwrap(), None)
                .unwrap()
                .is_none()
        );
    }

    #[test]
    fn a_pass_finds_each_runtimes_program_once() {
        let claude = known_acp_runtime_exact("claude").unwrap();
        let mut pass = PassCli::default();
        let mut searched: Vec<&str> = Vec::new();
        // A settings save over six agents of two runtimes, each read for its
        // old and new readiness from one answer.
        for runtime in [claude, claude, codex(), claude, codex(), claude] {
            let answer = pass.for_runtime_with(Some(runtime), |runtime| {
                searched.push(runtime.id);
                Some(StartCli {
                    runtime_id: runtime.id,
                    path: Some(PathBuf::from(format!("/found/{}", runtime.id))),
                })
            });
            let answer = answer.expect("a pinned runtime has an answer");
            assert_eq!(answer.runtime_id, runtime.id);
            assert_eq!(
                answer.path,
                Some(PathBuf::from(format!("/found/{}", runtime.id)))
            );
        }
        assert_eq!(
            searched,
            ["claude", "codex"],
            "one search per runtime per pass"
        );
        assert_eq!(
            pass.for_runtime_with(None, |_| panic!("no runtime, no search")),
            None
        );
    }

    #[test]
    fn parses_the_chatgpt_app_binary_version() {
        assert_eq!(
            parse_cli_version("codex-cli 0.154.0-alpha.6.2"),
            Some((0, 154, 0))
        );
    }

    #[test]
    fn parses_the_april_2025_relic_version() {
        assert_eq!(
            parse_cli_version("0.1.2504161551"),
            Some((0, 1, 2504161551))
        );
    }

    #[test]
    fn the_april_2025_relic_is_below_the_adapter_minimum() {
        let minimum = codex().min_cli_version.expect("codex has a minimum");
        let relic = parse_cli_version("0.1.2504161551").unwrap();
        let chatgpt_app = parse_cli_version("codex-cli 0.154.0-alpha.6.2").unwrap();
        assert!(relic < minimum, "the relic must be refused");
        assert!(chatgpt_app >= minimum, "the ChatGPT.app binary must pass");
    }

    #[test]
    fn the_search_order_puts_the_bundle_before_any_path_directory() {
        let order = cli_search_order(codex());
        let bundle = order
            .iter()
            .position(|l| matches!(l, SearchLocation::Bundle { .. }))
            .expect("codex declares a bundle location");
        let homebrew = order
            .iter()
            .position(|l| matches!(l, SearchLocation::Directory { path } if path.ends_with("homebrew/bin")))
            .expect("homebrew is searched");
        let login = order
            .iter()
            .position(|l| matches!(l, SearchLocation::LoginShell))
            .expect("the login shell is still searched");
        assert!(
            bundle < homebrew,
            "the app bundle outranks /opt/homebrew/bin"
        );
        assert!(
            homebrew < login,
            "known dirs are searched before the login shell"
        );
    }

    #[test]
    fn the_search_order_starts_with_the_owner_override() {
        let order = cli_search_order(codex());
        assert!(matches!(
            order.first(),
            Some(SearchLocation::Override { .. })
        ));
    }

    #[test]
    fn the_chatgpt_app_bundle_path_is_in_the_order() {
        let described: Vec<String> = cli_search_order(codex())
            .iter()
            .map(SearchLocation::describe)
            .collect();
        assert!(described
            .iter()
            .any(|d| d.contains("/Applications/ChatGPT.app/Contents/Resources/codex")));
    }

    /// Not a unit test — a diagnostic you run on a real machine to see what
    /// the search actually finds there. `cargo test -- --ignored --nocapture
    /// resolves_codex_on_this_machine`. Ignored by default because the answer
    /// depends on what is installed.
    #[test]
    #[ignore]
    fn resolves_codex_on_this_machine() {
        let resolution = resolve_runtime_cli(codex());
        println!("searched: {:#?}", resolution.searched);
        println!("rejected: {:#?}", resolution.rejected);
        println!(
            "chosen: {:?} version {:?}",
            resolution.path, resolution.version
        );
        println!("existing auth: {:?}", existing_auth_from_file(codex()));
    }

    /// The same diagnostic across every runtime in the catalog, plus what the
    /// owner would actually be offered. Run it on a real machine:
    /// `cargo test --lib -- --ignored --nocapture every_runtime_on_this_machine`.
    #[test]
    #[ignore]
    fn every_runtime_on_this_machine() {
        for entry in crate::managed_agents::discover_acp_runtimes() {
            println!(
                "{:<12} availability={:<16} cli={:<62} adapter={:<52} auth={:?} signed_in_as={:?} checkable={}",
                entry.id,
                format!("{:?}", entry.availability),
                entry.underlying_cli_path.as_deref().unwrap_or("-"),
                entry.binary_path.as_deref().unwrap_or("-"),
                entry.auth_status,
                entry.signed_in_as,
                entry.auth_checkable,
            );
        }
    }

    #[test]
    fn reads_the_three_credential_shapes_seen_on_real_machines() {
        // Codex: ~/.codex/auth.json
        let codex_file = serde_json::json!({"auth_mode":"chatgpt","tokens":{"id_token":"x"}});
        assert_eq!(
            read_credentials(&codex_file),
            Some((
                "auth_mode: chatgpt".to_string(),
                Some("ChatGPT".to_string())
            ))
        );
        // Grok: ~/.grok/auth.json, one entry per issuer.
        let grok_file = serde_json::json!({
            "https://auth.x.ai::b1a00492-073a-47ea-816f-4c329264a828": {"access_token":"x"}
        });
        assert_eq!(
            read_credentials(&grok_file),
            Some(("credentials for https://auth.x.ai".to_string(), None))
        );
        // Kimi Code: an OAuth doc with an expiry that is honoured.
        let far_future = serde_json::json!({"access_token":"x","expires_at": 4_102_444_800i64});
        assert_eq!(
            read_credentials(&far_future),
            Some(("access token present".to_string(), None))
        );
        let expired = serde_json::json!({"access_token":"x","expires_at": 1_786_784_748i64});
        assert_eq!(
            read_credentials(&expired),
            None,
            "an expired token is not a sign-in",
        );
    }

    #[test]
    fn goose_is_honest_that_it_cannot_check_a_sign_in() {
        let goose = known_acp_runtime_exact("goose").expect("goose is in the catalog");
        assert!(
            !auth_is_checkable(goose),
            "goose keeps its keys in the keychain: say so, do not imply a check",
        );
        let antigravity =
            known_acp_runtime_exact("antigravity").expect("antigravity is in the catalog");
        assert!(
            !auth_is_checkable(antigravity),
            "antigravity keeps its credentials in the system keyring: say so, do not imply a check",
        );
        assert_eq!(
            cli_search_order(antigravity).first(),
            Some(&SearchLocation::Override {
                env_var: "BUZZ_ANTIGRAVITY_PATH".to_string(),
            })
        );
        for id in ["codex", "claude", "kimi", "grok"] {
            let runtime = known_acp_runtime_exact(id).expect("runtime is in the catalog");
            assert!(
                auth_is_checkable(runtime),
                "{id} has either a login-status command or a credential file",
            );
        }
    }

    #[test]
    fn auth_files_are_declared_for_the_runtimes_that_have_one() {
        assert!(
            codex()
                .auth_files
                .iter()
                .any(|f| f.contains(".codex/auth.json")),
            "codex sign-in is detectable without asking the user",
        );
    }
}
