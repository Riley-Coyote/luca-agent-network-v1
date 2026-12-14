use std::path::{Path, PathBuf};
use std::time::Duration;

use crate::managed_agents::{
    discovery::{
        classify_runtime, codex_adapter_availability, find_command, resolve_command,
        resolve_runtime_cli, KnownAcpRuntime, StartCli,
    },
    AcpAvailabilityStatus,
};

use super::{cli_probe, Requirement};

/// Requirements for CLI-login runtimes (claude, codex).
///
/// `start_cli` is the program this start found for its runtime; when it was
/// found for this runtime the check asks that one, otherwise it finds its own.
pub(super) fn requirements(
    probe_args: &[&str],
    setup_copy: &str,
    runtime: &KnownAcpRuntime,
    start_cli: Option<&StartCli>,
) -> Vec<Requirement> {
    requirements_with(
        probe_args,
        setup_copy,
        runtime,
        || {
            chosen_cli(runtime, start_cli, |runtime| {
                resolve_runtime_cli(runtime).path
            })
        },
        cli_probe::augmented_path,
        cli_probe::LOGIN_PROBE_TIMEOUT,
    )
}

/// The program `resolve_runtime_cli` chose for `runtime`: this start's answer
/// when it was found for this runtime, else `resolve`'s. Never another
/// runtime's answer.
fn chosen_cli(
    runtime: &KnownAcpRuntime,
    start_cli: Option<&StartCli>,
    resolve: impl FnOnce(&KnownAcpRuntime) -> Option<PathBuf>,
) -> Option<PathBuf> {
    match start_cli.and_then(|answer| answer.for_runtime(runtime)) {
        Some(answer) => answer.path.clone(),
        None => resolve(runtime),
    }
}

/// [`requirements`] with the runtime's CLI choice, the probe's PATH and its
/// time bound supplied, so tests can hand it temp directories and a short
/// bound instead of the machine's.
///
/// `chosen_cli` is the copy `resolve_runtime_cli` picked: the one discovery's
/// sign-in check asks and the adapter is pinned to.
fn requirements_with(
    probe_args: &[&str],
    setup_copy: &str,
    runtime: &KnownAcpRuntime,
    chosen_cli: impl FnOnce() -> Option<PathBuf>,
    probe_path: impl FnOnce() -> Option<String>,
    probe_timeout: Duration,
) -> Vec<Requirement> {
    let adapter_result = runtime
        .commands
        .iter()
        .find_map(|cmd| find_command(cmd).map(|path| (*cmd, path)));
    let underlying_cli_found = runtime
        .underlying_cli
        .map(|cli| find_command(cli).is_some())
        .unwrap_or(false);

    let (availability, _cmd, adapter_path) =
        classify_runtime(adapter_result, runtime.underlying_cli, underlying_cli_found);
    let availability = if runtime.id == "codex" && availability == AcpAvailabilityStatus::Available
    {
        adapter_path
            .as_deref()
            .map(|path| codex_adapter_availability(Path::new(path)))
            .unwrap_or(availability)
    } else {
        availability
    };

    match availability {
        AcpAvailabilityStatus::Available => {
            let binary_path = match probe_binary(runtime, probe_args[0], chosen_cli) {
                Ok(path) => path,
                Err(availability) => {
                    return vec![missing_requirement(probe_args, setup_copy, availability)];
                }
            };
            let augmented_path = probe_path();
            match cli_probe::login_probe(
                &binary_path,
                probe_args,
                augmented_path.as_deref(),
                probe_timeout,
            ) {
                Some(cli_probe::ProbeOutcome::LoggedIn) => vec![],
                Some(cli_probe::ProbeOutcome::LoggedOut) => vec![missing_requirement(
                    probe_args,
                    setup_copy,
                    AcpAvailabilityStatus::Available,
                )],
                Some(cli_probe::ProbeOutcome::ConfigInvalid { stderr_excerpt }) => {
                    vec![Requirement::CliConfigInvalid {
                        probe_args: probe_args.iter().map(|value| value.to_string()).collect(),
                        setup_copy: setup_copy.to_string(),
                        diagnostic: stderr_excerpt,
                    }]
                }
                None => {
                    // Couldn't tell: start normally rather than send the person
                    // to a sign-in they may not need.
                    luca_log!(info, "[readiness] {}: sign-in check: timed out", runtime.id);
                    vec![]
                }
            }
        }
        other => vec![missing_requirement(probe_args, setup_copy, other)],
    }
}

/// The binary the sign-in check asks: the one the resident will run.
///
/// A runtime with an underlying CLI asks the copy `resolve_runtime_cli` chose,
/// so an older copy earlier on PATH never answers for it. When no copy meets
/// the minimum, the CLI is unusable (`CliMissing`), never "sign in". Only a
/// runtime that declares no underlying CLI keeps the plain PATH lookup.
fn probe_binary(
    runtime: &KnownAcpRuntime,
    probe_command: &str,
    chosen_cli: impl FnOnce() -> Option<PathBuf>,
) -> Result<PathBuf, AcpAvailabilityStatus> {
    let Some(cli) = runtime.underlying_cli else {
        return resolve_command(probe_command).ok_or(AcpAvailabilityStatus::Available);
    };
    debug_assert!(
        Path::new(probe_command).file_name() == Path::new(cli).file_name(),
        "the sign-in check must ask {}'s own program `{cli}`, not `{probe_command}`",
        runtime.id
    );
    chosen_cli().ok_or(AcpAvailabilityStatus::CliMissing)
}

/// An app-scoped, verified API key replaces CLI login, not the adapter/CLI
/// installation requirement. No secret is inserted into readiness payloads.
pub(super) fn api_key_requirements(
    runtime: &KnownAcpRuntime,
    start_cli: Option<&StartCli>,
) -> Vec<Requirement> {
    api_key_requirements_with(runtime, || {
        chosen_cli(runtime, start_cli, |runtime| {
            resolve_runtime_cli(runtime).path
        })
    })
}

/// [`api_key_requirements`] with the runtime's CLI choice supplied. With no
/// copy meeting the minimum the program is unusable (`CliMissing`), as on the
/// sign-in path; the classification is otherwise the same.
fn api_key_requirements_with(
    runtime: &KnownAcpRuntime,
    chosen_cli: impl FnOnce() -> Option<PathBuf>,
) -> Vec<Requirement> {
    let adapter = runtime
        .commands
        .iter()
        .find_map(|cmd| find_command(cmd).map(|p| (*cmd, p)));
    let cli = runtime
        .underlying_cli
        .is_some_and(|cmd| find_command(cmd).is_some());
    let (availability, _, _) = classify_runtime(adapter, runtime.underlying_cli, cli);
    let availability = if availability == AcpAvailabilityStatus::Available
        && runtime.underlying_cli.is_some()
        && chosen_cli().is_none()
    {
        AcpAvailabilityStatus::CliMissing
    } else {
        availability
    };
    if availability == AcpAvailabilityStatus::Available {
        vec![]
    } else {
        vec![missing_requirement(
            &["claude", "auth", "status"],
            "install the Claude Code connection",
            availability,
        )]
    }
}

fn missing_requirement(
    probe_args: &[&str],
    setup_copy: &str,
    availability: AcpAvailabilityStatus,
) -> Requirement {
    Requirement::CliLogin {
        probe_args: probe_args.iter().map(|value| value.to_string()).collect(),
        setup_copy: setup_copy.to_string(),
        availability,
    }
}

#[cfg(all(test, unix))]
mod tests {
    use std::fs;
    use std::os::unix::fs::PermissionsExt;
    use std::path::{Path, PathBuf};
    use std::time::{Duration, Instant};

    use super::{
        api_key_requirements_with, chosen_cli, cli_probe::LOGIN_PROBE_TIMEOUT, requirements_with,
        Requirement,
    };
    use crate::managed_agents::discovery::{
        known_acp_runtime_exact, resolve_runtime_cli_in, start_cli_binding, KnownAcpRuntime,
        SearchLocation, StartCli,
    };
    use crate::managed_agents::AcpAvailabilityStatus;

    const CLAUDE_PROBE: &[&str] = &["claude", "auth", "status"];
    const CLAUDE_COPY: &str = "complete Claude Code authentication by running the Claude CLI";
    const CODEX_PROBE: &[&str] = &["codex", "login", "status"];
    const CODEX_COPY: &str = "run `codex login`";

    /// How a fake CLI answers its sign-in check.
    enum Auth {
        SignedIn,
        SignedOut,
        /// An old copy with no such command: it errors.
        NoSuchCommand,
        /// A copy that never answers.
        Hangs,
    }

    /// Write `<dir>/<name>`: a tiny CLI that appends its arguments to
    /// `<dir>/<name>.ran`, answers `--version` with `version`, and answers
    /// anything else as `auth` says.
    fn fake_cli(dir: &Path, name: &str, version: &str, auth: Auth) -> PathBuf {
        fs::create_dir_all(dir).expect("fake dir");
        let path = dir.join(name);
        let marker = dir.join(format!("{name}.ran"));
        let answer = match auth {
            Auth::SignedIn => "echo 'Logged in'; exit 0",
            Auth::SignedOut => "echo 'Not logged in' >&2; exit 1",
            Auth::NoSuchCommand => "echo \"error: unknown command '$1'\" >&2; exit 1",
            Auth::Hangs => "exec sleep 30",
        };
        let body = format!(
            "#!/bin/sh\nprintf '%s\\n' \"$*\" >> '{}'\nif [ \"$1\" = --version ]; then echo '{version}'; exit 0; fi\n{answer}\n",
            marker.display()
        );
        fs::write(&path, body).expect("write fake cli");
        fs::set_permissions(&path, fs::Permissions::from_mode(0o755)).expect("chmod fake cli");
        path
    }

    /// Every argument line a fake CLI was run with.
    fn ran(cli: &Path) -> Vec<String> {
        let marker = cli.with_file_name(format!(
            "{}.ran",
            cli.file_name().and_then(|n| n.to_str()).unwrap_or_default()
        ));
        fs::read_to_string(marker)
            .unwrap_or_default()
            .lines()
            .map(str::to_string)
            .collect()
    }

    fn leak(path: &Path) -> &'static str {
        Box::leak(path.display().to_string().into_boxed_str())
    }

    /// The catalog runtime as readiness classifies it on a machine where the
    /// adapter is installed and `find_command` lands on `path_first` (the copy
    /// a PATH-first lookup sees). Every path is absolute, so nothing searches
    /// the real PATH or login shell.
    fn installed_as(
        catalog: &KnownAcpRuntime,
        adapter: &Path,
        path_first: &Path,
    ) -> KnownAcpRuntime {
        KnownAcpRuntime {
            // Not "codex": that id also version-checks the adapter, which is
            // not what these tests are about and would read the login shell.
            id: "test-cli-runtime",
            commands: Box::leak(vec![leak(adapter)].into_boxed_slice()),
            underlying_cli: Some(leak(path_first)),
            ..*catalog
        }
    }

    /// The runtime's real resolver over temp directories only.
    fn chosen_in(catalog: &'static KnownAcpRuntime, dirs: &[&Path]) -> Option<PathBuf> {
        let order = dirs
            .iter()
            .map(|dir| SearchLocation::Directory {
                path: dir.to_path_buf(),
            })
            .collect();
        resolve_runtime_cli_in(catalog, order, || None).path
    }

    fn check(
        catalog: &'static KnownAcpRuntime,
        probe_args: &[&str],
        copy: &str,
        adapter: &Path,
        path_first: &Path,
        dirs: &[&Path],
    ) -> Vec<Requirement> {
        let runtime = installed_as(catalog, adapter, path_first);
        requirements_with(
            probe_args,
            copy,
            &runtime,
            || chosen_in(catalog, dirs),
            || None,
            LOGIN_PROBE_TIMEOUT,
        )
    }

    fn claude() -> &'static KnownAcpRuntime {
        known_acp_runtime_exact("claude").expect("claude is in the catalog")
    }

    fn codex() -> &'static KnownAcpRuntime {
        known_acp_runtime_exact("codex").expect("codex is in the catalog")
    }

    #[test]
    fn a_fossil_first_on_path_does_not_answer_for_the_claude_code_we_run() {
        let temp = tempfile::tempdir().expect("temp dir");
        let adapter = fake_cli(
            &temp.path().join("adapter"),
            "claude-agent-acp",
            "1.0.0",
            Auth::SignedIn,
        );
        let nvm = temp.path().join("nvm-bin");
        let local = temp.path().join("local-bin");
        let fossil = fake_cli(&nvm, "claude", "1.0.108 (Claude Code)", Auth::NoSuchCommand);
        let good = fake_cli(&local, "claude", "2.1.323 (Claude Code)", Auth::SignedIn);

        let started = Instant::now();
        let reqs = check(
            claude(),
            CLAUDE_PROBE,
            CLAUDE_COPY,
            &adapter,
            &fossil,
            &[&nvm, &local],
        );
        let elapsed = started.elapsed();
        eprintln!(
            "[wp91] one readiness call (fossil + good copy): {} ms",
            elapsed.as_millis()
        );

        assert!(
            reqs.is_empty(),
            "the copy we run is signed in, so Ready; got {reqs:?}"
        );
        assert_eq!(
            ran(&good),
            ["--version", "auth status"],
            "the good copy is the one asked"
        );
        assert_eq!(
            ran(&fossil),
            ["--version"],
            "the fossil is only asked its version"
        );
    }

    #[test]
    fn only_a_fossil_reads_as_unusable_never_as_sign_in() {
        let temp = tempfile::tempdir().expect("temp dir");
        let adapter = fake_cli(
            &temp.path().join("adapter"),
            "claude-agent-acp",
            "1.0.0",
            Auth::SignedIn,
        );
        let nvm = temp.path().join("nvm-bin");
        let fossil = fake_cli(&nvm, "claude", "1.0.108 (Claude Code)", Auth::NoSuchCommand);

        let reqs = check(
            claude(),
            CLAUDE_PROBE,
            CLAUDE_COPY,
            &adapter,
            &fossil,
            &[&nvm],
        );

        assert_eq!(
            reqs,
            vec![Requirement::CliLogin {
                probe_args: CLAUDE_PROBE.iter().map(|a| a.to_string()).collect(),
                setup_copy: CLAUDE_COPY.to_string(),
                availability: AcpAvailabilityStatus::CliMissing,
            }],
            "no copy meets the minimum: the CLI is unusable, not signed out"
        );
        assert_eq!(
            ran(&fossil),
            ["--version"],
            "the fossil is never asked to sign in"
        );
    }

    #[test]
    fn a_good_copy_that_is_signed_out_still_asks_for_sign_in() {
        let temp = tempfile::tempdir().expect("temp dir");
        let adapter = fake_cli(
            &temp.path().join("adapter"),
            "claude-agent-acp",
            "1.0.0",
            Auth::SignedIn,
        );
        let local = temp.path().join("local-bin");
        let good = fake_cli(&local, "claude", "2.1.323 (Claude Code)", Auth::SignedOut);

        let reqs = check(
            claude(),
            CLAUDE_PROBE,
            CLAUDE_COPY,
            &adapter,
            &good,
            &[&local],
        );

        assert_eq!(
            reqs,
            vec![Requirement::CliLogin {
                probe_args: CLAUDE_PROBE.iter().map(|a| a.to_string()).collect(),
                setup_copy: CLAUDE_COPY.to_string(),
                availability: AcpAvailabilityStatus::Available,
            }],
            "signed out on the copy we run: today's sign-in step, copy unchanged"
        );
        assert_eq!(ran(&good), ["--version", "auth status"]);
    }

    #[test]
    fn a_fossil_first_on_path_does_not_answer_for_the_codex_we_run() {
        let temp = tempfile::tempdir().expect("temp dir");
        let adapter = fake_cli(
            &temp.path().join("adapter"),
            "codex-acp",
            "1.11.0",
            Auth::SignedIn,
        );
        let nvm = temp.path().join("nvm-bin");
        let app = temp.path().join("chatgpt-app");
        let fossil = fake_cli(&nvm, "codex", "codex-cli 0.29.0", Auth::NoSuchCommand);
        let good = fake_cli(&app, "codex", "codex-cli 0.177.3", Auth::SignedIn);

        let reqs = check(
            codex(),
            CODEX_PROBE,
            CODEX_COPY,
            &adapter,
            &fossil,
            &[&nvm, &app],
        );

        assert!(
            reqs.is_empty(),
            "the codex we run is signed in, so Ready; got {reqs:?}"
        );
        assert_eq!(
            ran(&good),
            ["--version", "login status"],
            "the good copy is the one asked"
        );
        assert_eq!(
            ran(&fossil),
            ["--version"],
            "the fossil is only asked its version"
        );

        let only_fossil = check(codex(), CODEX_PROBE, CODEX_COPY, &adapter, &fossil, &[&nvm]);
        assert!(
            matches!(
                only_fossil.as_slice(),
                [Requirement::CliLogin {
                    availability: AcpAvailabilityStatus::CliMissing,
                    ..
                }]
            ),
            "only a fossil codex is unusable, never sign-in; got {only_fossil:?}"
        );
    }

    #[test]
    fn a_runtime_with_no_underlying_cli_keeps_the_plain_lookup() {
        let temp = tempfile::tempdir().expect("temp dir");
        let adapter = fake_cli(
            &temp.path().join("adapter"),
            "some-acp",
            "1.0.0",
            Auth::SignedIn,
        );
        let tool = fake_cli(
            &temp.path().join("bin"),
            "some-tool",
            "0.0.1",
            Auth::SignedIn,
        );
        let tool_str = leak(&tool);
        let runtime = KnownAcpRuntime {
            id: "test-cli-runtime",
            commands: Box::leak(vec![leak(&adapter)].into_boxed_slice()),
            underlying_cli: None,
            min_cli_version: None,
            ..*claude()
        };
        let mut resolver_asked = false;

        let reqs = requirements_with(
            &[tool_str, "auth", "status"],
            "sign in",
            &runtime,
            || {
                resolver_asked = true;
                None
            },
            || None,
            LOGIN_PROBE_TIMEOUT,
        );

        assert!(
            reqs.is_empty(),
            "found on lookup and signed in; got {reqs:?}"
        );
        assert!(
            !resolver_asked,
            "no underlying CLI: the runtime resolver is not consulted"
        );
        assert_eq!(
            ran(&tool),
            ["auth status"],
            "probed where the plain lookup found it"
        );

        let missing = temp.path().join("bin").join("not-there");
        let reqs = requirements_with(
            &[leak(&missing), "auth", "status"],
            "sign in",
            &runtime,
            || None,
            || None,
            LOGIN_PROBE_TIMEOUT,
        );
        assert!(
            matches!(
                reqs.as_slice(),
                [Requirement::CliLogin {
                    availability: AcpAvailabilityStatus::Available,
                    ..
                }]
            ),
            "a lookup miss reads as it does today; got {reqs:?}"
        );
    }

    // ── Round 2 ──────────────────────────────────────────────────────────

    #[test]
    fn one_start_shares_one_answer_between_the_check_and_the_pin() {
        let temp = tempfile::tempdir().expect("temp dir");
        let adapter = fake_cli(
            &temp.path().join("adapter"),
            "claude-agent-acp",
            "1.0.0",
            Auth::SignedIn,
        );
        let local = temp.path().join("local-bin");
        let good = fake_cli(&local, "claude", "2.1.323 (Claude Code)", Auth::SignedIn);
        let answer = StartCli {
            runtime_id: "claude",
            path: chosen_in(claude(), &[&local]),
        };

        // The check reads the start's answer and searches nothing itself.
        let mut searches = 0;
        let asked = chosen_cli(claude(), Some(&answer), |_| {
            searches += 1;
            None
        });
        assert_eq!(
            searches, 0,
            "the start already searched: the check must not search again"
        );
        assert_eq!(asked.as_deref(), Some(good.as_path()));

        // The pin reads the same answer.
        let pinned = start_cli_binding(Some(claude()), Some(&answer), false)
            .expect("a usable program pins")
            .expect("claude is pinned");
        assert_eq!(pinned.0, "CLAUDE_CODE_EXECUTABLE");
        assert_eq!(
            pinned.1,
            fs::canonicalize(&good).expect("canonical good copy")
        );

        // End to end: the check probes that answer, and it is signed in.
        let runtime = installed_as(claude(), &adapter, &good);
        let reqs = requirements_with(
            CLAUDE_PROBE,
            CLAUDE_COPY,
            &runtime,
            || chosen_cli(claude(), Some(&answer), |_| panic!("no second search")),
            || None,
            LOGIN_PROBE_TIMEOUT,
        );
        assert!(reqs.is_empty(), "got {reqs:?}");
        assert_eq!(
            ran(&good),
            ["--version", "auth status"],
            "one --version: one search"
        );
    }

    #[test]
    fn another_runtimes_answer_is_never_borrowed() {
        let codex_answer = StartCli {
            runtime_id: "codex",
            path: Some(PathBuf::from("/nowhere/codex")),
        };
        let mut searches = 0;
        let asked = chosen_cli(claude(), Some(&codex_answer), |_| {
            searches += 1;
            None
        });
        assert_eq!(searches, 1, "claude finds its own program");
        assert_eq!(asked, None);
    }

    #[test]
    fn no_usable_program_reaches_the_person_as_setup_not_a_failed_start() {
        let temp = tempfile::tempdir().expect("temp dir");
        let adapter = fake_cli(
            &temp.path().join("adapter"),
            "claude-agent-acp",
            "1.0.0",
            Auth::SignedIn,
        );
        let nvm = temp.path().join("nvm-bin");
        let fossil = fake_cli(&nvm, "claude", "1.0.108 (Claude Code)", Auth::NoSuchCommand);
        let answer = StartCli {
            runtime_id: "claude",
            path: chosen_in(claude(), &[&nvm]),
        };
        assert_eq!(answer.path, None, "only a fossil: no usable program");

        let runtime = installed_as(claude(), &adapter, &fossil);
        let reqs = requirements_with(
            CLAUDE_PROBE,
            CLAUDE_COPY,
            &runtime,
            || chosen_cli(claude(), Some(&answer), |_| panic!("no second search")),
            || None,
            LOGIN_PROBE_TIMEOUT,
        );
        let setup_mode = !reqs.is_empty();
        assert!(
            matches!(
                reqs.as_slice(),
                [Requirement::CliLogin {
                    availability: AcpAvailabilityStatus::CliMissing,
                    ..
                }]
            ),
            "setup mode with CliMissing; got {reqs:?}"
        );

        assert_eq!(
            start_cli_binding(Some(claude()), Some(&answer), setup_mode),
            Ok(None),
            "a setup-mode start is not pinned, so it does not fail"
        );
        assert!(
            start_cli_binding(Some(claude()), Some(&answer), false).is_err(),
            "a normal start with no program still refuses, as before"
        );
    }

    #[test]
    fn api_key_mode_with_only_a_fossil_reads_as_unusable() {
        let temp = tempfile::tempdir().expect("temp dir");
        let adapter = fake_cli(
            &temp.path().join("adapter"),
            "claude-agent-acp",
            "1.0.0",
            Auth::SignedIn,
        );
        let nvm = temp.path().join("nvm-bin");
        let local = temp.path().join("local-bin");
        let fossil = fake_cli(&nvm, "claude", "1.0.108 (Claude Code)", Auth::NoSuchCommand);
        let good = fake_cli(&local, "claude", "2.1.323 (Claude Code)", Auth::SignedOut);

        let runtime = installed_as(claude(), &adapter, &fossil);
        let only_fossil = api_key_requirements_with(&runtime, || chosen_in(claude(), &[&nvm]));
        assert_eq!(
            only_fossil,
            vec![Requirement::CliLogin {
                probe_args: CLAUDE_PROBE.iter().map(|a| a.to_string()).collect(),
                setup_copy: "install the Claude Code connection".to_string(),
                availability: AcpAvailabilityStatus::CliMissing,
            }]
        );

        let with_good =
            api_key_requirements_with(&runtime, || chosen_in(claude(), &[&nvm, &local]));
        assert!(
            with_good.is_empty(),
            "a usable program in API-key mode: unchanged; got {with_good:?}"
        );
        assert_eq!(
            ran(&good),
            ["--version"],
            "API-key mode never runs a sign-in check"
        );
    }

    #[test]
    fn a_check_that_never_answers_starts_the_resident_normally() {
        let temp = tempfile::tempdir().expect("temp dir");
        let adapter = fake_cli(
            &temp.path().join("adapter"),
            "claude-agent-acp",
            "1.0.0",
            Auth::SignedIn,
        );
        let local = temp.path().join("local-bin");
        let stuck = fake_cli(&local, "claude", "2.1.323 (Claude Code)", Auth::Hangs);
        let runtime = installed_as(claude(), &adapter, &stuck);

        let started = Instant::now();
        let reqs = requirements_with(
            CLAUDE_PROBE,
            CLAUDE_COPY,
            &runtime,
            || chosen_in(claude(), &[&local]),
            || None,
            Duration::from_millis(300),
        );
        let elapsed = started.elapsed();

        assert!(
            reqs.is_empty(),
            "couldn't tell: no requirement; got {reqs:?}"
        );
        assert!(
            elapsed < Duration::from_secs(5),
            "the bound stopped the check; took {} ms",
            elapsed.as_millis()
        );
        assert_eq!(ran(&stuck), ["--version", "auth status"]);
    }
}
