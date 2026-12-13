//! Made-up pid records and session files only; never the person's.

use super::*;
use std::io::Write as _;

const SESSION: &str = "4b8d7a52-1f6e-4c1a-9d43-0c2f5e7a9b11";
#[cfg(unix)]
const OTHER: &str = "9a1e2c3d-4b5f-4a6b-8c7d-1e2f3a4b5c6d";
const SENT: &str = "2026-12-04T10:00:00Z";
const MESSAGE: &str = "Please run the made-up check again.";

fn sent_ms() -> i64 {
    timestamp_ms(Some(SENT)).unwrap()
}

fn expected() -> String {
    message_sha256(MESSAGE)
}

fn session() -> Uuid {
    Uuid::parse_str(SESSION).unwrap()
}

// --- decision 1: the records and the same-process check (unix) -------------

#[cfg(unix)]
mod records_tests {
    use super::*;
    use std::{cell::RefCell, collections::HashSet};

    const START: &str = "Wed Dec  4 10:23:45 2026";

    fn pid_json(
        pid: u32,
        status: &str,
        waiting_for: Option<&str>,
        proc_start: Option<&str>,
    ) -> String {
        let mut value = serde_json::json!({
            "pid": pid, "sessionId": SESSION, "kind": "interactive", "status": status,
            "statusUpdatedAt": 1_764_842_000_000_i64, "name": "made-up title",
            "cwd": "/private/tmp", "entrypoint": "cli",
        });
        if let Some(waiting) = waiting_for {
            value["waitingFor"] = waiting.into();
        }
        if let Some(start) = proc_start {
            value["procStart"] = start.into();
        }
        value.to_string()
    }

    fn record(pid: u32, status: &str, waiting_for: Option<&str>) -> ClaudePidFileV1 {
        parse_pid_file(
            pid,
            pid_json(pid, status, waiting_for, Some(START)).as_bytes(),
        )
        .unwrap()
    }

    /// Answers from a script; remembers every `ps` question.
    struct FakeProbe {
        running: HashSet<u32>,
        /// Pids that exist but are not ours to signal.
        not_ours: HashSet<u32>,
        answers: Option<HashMap<u32, String>>,
        asked: RefCell<Vec<Vec<u32>>>,
    }

    impl FakeProbe {
        fn new(running: &[u32], answers: Option<&[(u32, &str)]>) -> Self {
            Self {
                running: running.iter().copied().collect(),
                not_ours: HashSet::new(),
                answers: answers.map(|answers| {
                    answers
                        .iter()
                        .map(|(pid, start)| (*pid, (*start).to_owned()))
                        .collect()
                }),
                asked: RefCell::new(Vec::new()),
            }
        }
    }

    impl ProcessProbe for FakeProbe {
        fn liveness(&self, pid: u32) -> LivenessV1 {
            if self.running.contains(&pid) {
                LivenessV1::Running
            } else if self.not_ours.contains(&pid) {
                LivenessV1::NotOurs
            } else {
                LivenessV1::Gone
            }
        }

        fn start_tokens(&self, pids: &[u32]) -> Option<HashMap<u32, String>> {
            self.asked.borrow_mut().push(pids.to_vec());
            self.answers.clone()
        }
    }

    const NO_LINES: &[(u32, &str)] = &[];

    fn pids_of(verified: &VerifiedV1) -> Vec<u32> {
        let mut pids = verified
            .files
            .iter()
            .map(|file| file.pid)
            .collect::<Vec<_>>();
        pids.sort_unstable();
        pids
    }

    const THIRD: &str = "5c9e8b63-2a7f-4d2b-8e54-1d3a6f8b0c22";
    const FOURTH: &str = "6daf9c74-3b80-4e3c-9f65-2e4b7a9c1d33";
    const FIFTH: &str = "7eb0ad85-4c91-4f4d-8a76-3f5c8bad2e44";
    const SIXTH: &str = "8fc1be96-5da2-405e-9b87-406d9cbe3f55";
    const SEVENTH: &str = "90d2cfa7-6eb3-416f-8c98-517eadcf4066";

    fn record_of(pid: u32, session: &str, extra: serde_json::Value) -> String {
        let mut value = serde_json::json!({
            "pid": pid, "sessionId": session, "kind": "interactive", "status": "idle",
            "statusUpdatedAt": 1_764_842_000_000_i64, "name": "made-up title",
            "cwd": "/private/tmp", "procStart": START,
        });
        if let (Some(value), Some(extra)) = (value.as_object_mut(), extra.as_object()) {
            for (key, field) in extra {
                value.insert(key.clone(), field.clone());
            }
        }
        value.to_string()
    }

    #[test]
    fn an_odd_record_is_unproven_and_an_untied_file_makes_the_reading_incomplete() {
        let directory = tempfile::tempdir().unwrap();
        let write =
            |name: &str, body: &str| std::fs::write(directory.path().join(name), body).unwrap();
        write("101.json", &pid_json(101, "busy", None, Some(START)));
        write("108.json", &pid_json(108, "idle", None, None));
        // Claude Code keeps a `.key` beside each record: not a record.
        write("101.key", "made-up");
        write("notes.txt", "ignored");
        let clean = read_pid_files(directory.path()).unwrap();
        let mut pids = clean.files.iter().map(|file| file.pid).collect::<Vec<_>>();
        pids.sort_unstable();
        assert_eq!(pids, vec![101, 108]);
        assert_eq!(
            clean.faults,
            PidFaultsV1::default(),
            "every record read whole"
        );
        // Records that name their session but are odd: that session is unproven.
        write("103.json", &record_of(999, OTHER, serde_json::json!({})));
        write(
            "105.json",
            &record_of(105, THIRD, serde_json::json!({"kind": "robot"})),
        );
        write(
            "106.json",
            &record_of(106, FOURTH, serde_json::json!({"status": 7})),
        );
        // The kinds Claude Code writes, as `claude agents --json` treats them:
        // `bg` is listed (as `background`) and read; `daemon` and a parked
        // record are left out of that listing, so they are odd and unlisted.
        write(
            "110.json",
            &record_of(110, FIFTH, serde_json::json!({"kind": "bg"})),
        );
        write(
            "111.json",
            &record_of(111, SIXTH, serde_json::json!({"kind": "daemon"})),
        );
        write(
            "112.json",
            &record_of(112, SEVENTH, serde_json::json!({"parkedJobId": "made-up"})),
        );
        let odd = read_pid_files(directory.path()).unwrap();
        assert_eq!(odd.files.len(), 3);
        let ids = |list: &[&str]| {
            list.iter()
                .map(|id| Uuid::parse_str(id).unwrap())
                .collect::<HashSet<_>>()
        };
        let background = odd
            .files
            .iter()
            .find(|file| file.pid == 110)
            .expect("a bg record is read");
        assert!(!background.interactive);
        assert_eq!(odd.faults.odd, ids(&[OTHER, THIRD, FOURTH, SIXTH, SEVENTH]));
        assert_eq!(
            odd.faults.odd_listed,
            ids(&[OTHER, FOURTH]),
            "only an odd record the send's listing would still show"
        );
        assert!(!odd.faults.incomplete);
        // Files that cannot be tied to a session: the reading is incomplete.
        for (name, body) in [
            ("102.json", "{not json".to_owned()),
            (
                "104.json",
                r#"{"pid":104,"sessionId":"not-a-uuid","kind":"interactive"}"#.to_owned(),
            ),
            ("abc.json", pid_json(107, "idle", None, Some(START))),
        ] {
            let alone = tempfile::tempdir().unwrap();
            std::fs::write(alone.path().join(name), body).unwrap();
            let read = read_pid_files(alone.path()).unwrap();
            assert!(read.files.is_empty());
            assert!(read.faults.incomplete, "{name}");
        }
        let big = tempfile::tempdir().unwrap();
        std::fs::write(big.path().join("109.json"), vec![b' '; 65 * 1024]).unwrap();
        assert!(read_pid_files(big.path()).unwrap().faults.incomplete);
        assert!(read_pid_files(&directory.path().join("missing")).is_none());
    }

    #[test]
    fn an_odd_record_of_a_live_session_is_never_finished_and_never_saved() {
        let directory = tempfile::tempdir().unwrap();
        std::fs::write(
            directory.path().join("11.json"),
            record_of(11, SESSION, serde_json::json!({"cwd": 7})),
        )
        .unwrap();
        let read = read_pid_files(directory.path()).unwrap();
        let probe = FakeProbe::new(&[11], Some(&[(11, START)]));
        let view = claude_view(
            PidCheck::default().verify(read.files, &probe, Instant::now()),
            read.faults,
        );
        assert_eq!(view.open_state(session()), ClaudeOpenV1::Unknown);
        assert!(view.open_interactive().contains(&session()), "the person's");
        let finished_looking = claude_track(&[
            peer_user("2026-12-04T10:00:03Z", MESSAGE),
            assistant("2026-12-04T10:00:09Z", "end_turn"),
        ]);
        assert_eq!(
            claude_step(&finished_looking, view.open_state(session()), 1)
                .unwrap()
                .step,
            NativeProgressStepV1::PickedUp
        );
    }

    #[test]
    fn an_incomplete_reading_keeps_proven_sessions_and_knows_no_others() {
        let probe = FakeProbe::new(&[11], Some(&[(11, START)]));
        let view = claude_view(
            PidCheck::default().verify(vec![record(11, "idle", None)], &probe, Instant::now()),
            PidFaultsV1 {
                incomplete: true,
                ..PidFaultsV1::default()
            },
        );
        assert!(matches!(view.open_state(session()), ClaudeOpenV1::Open(_)));
        assert_eq!(
            view.open_state(Uuid::parse_str(OTHER).unwrap()),
            ClaudeOpenV1::Unknown,
            "never \"not open\" when something was not read"
        );
    }

    #[test]
    fn a_title_is_judged_by_the_sends_rules_and_never_kept() {
        let probe = FakeProbe::new(
            &[11, 12, 13],
            Some(&[(11, START), (12, START), (13, START)]),
        );
        let view_of = |files: Vec<ClaudePidFileV1>| {
            claude_view(
                PidCheck::default().verify(files, &probe, Instant::now()),
                PidFaultsV1::default(),
            )
        };
        let titled = |pid: u32, session: &str, name: Option<&str>| {
            let mut file = record(pid, "idle", None);
            file.session_id = Uuid::parse_str(session).unwrap();
            file.title = name.map(ClaudeTitleV1::of);
            file
        };
        let one = view_of(vec![titled(11, SESSION, Some("made-up title"))]);
        assert!(one.entries[&session()].sendable);
        for name in [None, Some(""), Some("has [brackets]"), Some("bell\u{7}")] {
            let view = view_of(vec![titled(11, SESSION, name)]);
            assert!(!view.entries[&session()].sendable, "{name:?}");
        }
        let shared = view_of(vec![
            titled(11, SESSION, Some("same")),
            titled(12, OTHER, Some("same")),
        ]);
        assert!(shared.entries.values().all(|entry| !entry.sendable));
        let two_records = view_of(vec![
            titled(11, SESSION, Some("first")),
            titled(13, SESSION, Some("second")),
        ]);
        assert!(!two_records.entries[&session()].sendable);
        // The title and its hash never show in what is printed.
        let file = titled(11, SESSION, Some("made-up title"));
        let printed = format!("{file:?}");
        assert!(!printed.contains("made-up title"));
        assert!(!printed.contains(&message_sha256("made-up title")));
        // A title that is not text makes the record odd.
        assert!(parse_pid_file(
            11,
            record_of(11, SESSION, serde_json::json!({"name": 5})).as_bytes()
        )
        .is_err());
    }

    #[test]
    fn the_same_start_text_keeps_a_record_and_a_different_one_drops_it() {
        let mut check = PidCheck::default();
        let mut other = record(12, "idle", None);
        other.session_id = Uuid::parse_str(OTHER).unwrap();
        let probe = FakeProbe::new(
            &[11, 12],
            Some(&[(11, START), (12, "Thu Dec  5 09:00:00 2026")]),
        );
        let verified = check.verify(
            vec![record(11, "busy", None), other],
            &probe,
            Instant::now(),
        );
        assert_eq!(pids_of(&verified), vec![11]);
        // Proven different is not open and not "unproven" either.
        assert!(verified.unproven.is_empty());
        assert_eq!(
            *probe.asked.borrow(),
            vec![vec![11, 12]],
            "one call for both pids"
        );
    }

    #[test]
    fn a_quiet_tick_starts_no_program_and_settled_pairs_stay_settled() {
        let mut check = PidCheck::default();
        let probe = FakeProbe::new(&[11], Some(&[(11, START)]));
        let files = vec![record(11, "busy", None)];
        for _ in 0..6 {
            assert_eq!(
                pids_of(&check.verify(files.clone(), &probe, Instant::now())),
                vec![11]
            );
        }
        assert_eq!(probe.asked.borrow().len(), 1);
    }

    #[test]
    fn a_record_whose_process_is_gone_is_dropped_and_a_reused_pid_is_asked_again() {
        let mut check = PidCheck::default();
        let alive = FakeProbe::new(&[11], Some(&[(11, START)]));
        assert_eq!(
            pids_of(&check.verify(vec![record(11, "busy", None)], &alive, Instant::now())),
            vec![11]
        );
        let gone = FakeProbe::new(&[], Some(&[(11, START)]));
        let verified = check.verify(vec![record(11, "busy", None)], &gone, Instant::now());
        assert!(verified.files.is_empty());
        assert!(verified.unproven.is_empty(), "a gone process is not open");
        assert!(gone.asked.borrow().is_empty());
        let reused = FakeProbe::new(&[11], Some(&[(11, "Fri Dec  6 08:00:00 2026")]));
        assert!(check
            .verify(vec![record(11, "busy", None)], &reused, Instant::now())
            .files
            .is_empty());
        assert_eq!(reused.asked.borrow().len(), 1);
    }

    #[test]
    fn a_process_we_may_not_signal_exists_so_it_is_unproven_never_gone() {
        let mut check = PidCheck::default();
        let alive = FakeProbe::new(&[11], Some(&[(11, START)]));
        assert_eq!(
            pids_of(&check.verify(vec![record(11, "busy", None)], &alive, Instant::now())),
            vec![11]
        );
        let mut not_ours = FakeProbe::new(&[], Some(&[(11, START)]));
        not_ours.not_ours.insert(11);
        let verified = check.verify(vec![record(11, "idle", None)], &not_ours, Instant::now());
        assert!(verified.files.is_empty());
        assert_eq!(verified.unproven, HashSet::from([session()]));
        assert_eq!(verified.unproven_files.len(), 1);
        let view = complete(verified);
        assert_eq!(view.open_state(session()), ClaudeOpenV1::Unknown);
        assert_eq!(view.progress_state(session()), ClaudeOpenV1::Unknown);
        assert!(view.open_interactive().contains(&session()));
    }

    /// The real signal-0 reading, once each way, on this machine: our own
    /// process, the system's first process (not ours to signal unless the
    /// tests run as root), and a child that has exited.
    #[test]
    fn the_real_signal_check_tells_gone_from_not_ours() {
        assert_eq!(
            SystemProbe.liveness(std::process::id()),
            LivenessV1::Running
        );
        let as_root = std::process::Command::new("/usr/bin/id")
            .arg("-u")
            .output()
            .is_ok_and(|output| output.stdout.starts_with(b"0"));
        if !as_root {
            assert_eq!(SystemProbe.liveness(1), LivenessV1::NotOurs);
        }
        let mut child = std::process::Command::new("/usr/bin/true").spawn().unwrap();
        let pid = child.id();
        child.wait().unwrap();
        assert_eq!(SystemProbe.liveness(pid), LivenessV1::Gone);
    }

    #[test]
    fn no_start_text_a_missing_line_or_a_timeout_is_unproven_never_closed() {
        let mut check = PidCheck::default();
        let no_start = parse_pid_file(11, pid_json(11, "busy", None, None).as_bytes()).unwrap();
        let probe = FakeProbe::new(&[11], Some(NO_LINES));
        let verified = check.verify(vec![no_start], &probe, Instant::now());
        assert!(verified.files.is_empty());
        assert_eq!(verified.unproven, HashSet::from([session()]));
        assert!(
            probe.asked.borrow().is_empty(),
            "never open on signal 0 alone"
        );

        let now = Instant::now();
        let missing_line = FakeProbe::new(&[11], Some(NO_LINES));
        let first = check.verify(vec![record(11, "busy", None)], &missing_line, now);
        assert_eq!(first.unproven, HashSet::from([session()]));
        // Not asked again on the next tick, but still unproven, not closed.
        let second = check.verify(vec![record(11, "busy", None)], &missing_line, now);
        assert_eq!(second.unproven, HashSet::from([session()]));
        assert_eq!(missing_line.asked.borrow().len(), 1);
        let later = now + PS_RETRY + Duration::from_secs(1);
        let answered = FakeProbe::new(&[11], Some(&[(11, START)]));
        let third = check.verify(vec![record(11, "busy", None)], &answered, later);
        assert_eq!(pids_of(&third), vec![11]);
        assert!(third.unproven.is_empty());

        let mut check = PidCheck::default();
        let timeout = FakeProbe::new(&[11], None);
        let verified = check.verify(vec![record(11, "busy", None)], &timeout, Instant::now());
        assert_eq!(verified.unproven, HashSet::from([session()]));
        assert_eq!(timeout.asked.borrow().len(), 1);
    }

    fn complete(verified: VerifiedV1) -> ClaudeViewV1 {
        claude_view(verified, PidFaultsV1::default())
    }

    #[test]
    fn an_unproven_record_is_unknown_and_no_record_is_not_open() {
        let unproven = complete(VerifiedV1 {
            unproven: HashSet::from([session()]),
            ..VerifiedV1::default()
        });
        assert_eq!(unproven.open_state(session()), ClaudeOpenV1::Unknown);
        assert_eq!(
            unproven.open_state(Uuid::parse_str(OTHER).unwrap()),
            ClaudeOpenV1::NotOpen
        );
        assert_eq!(
            ClaudeViewV1::default().open_state(session()),
            ClaudeOpenV1::Unknown,
            "folder not read"
        );
        let open = complete(VerifiedV1 {
            files: vec![record(11, "idle", None)],
            ..VerifiedV1::default()
        });
        assert!(matches!(open.open_state(session()), ClaudeOpenV1::Open(_)));
        assert_eq!(
            open.entries[&session()].cwd,
            Path::new("/private/tmp").canonicalize().ok()
        );
    }

    #[test]
    fn ps_lines_are_read_by_pid_and_bad_lines_are_ignored() {
        let parsed = parse_ps_output(&format!("  11 {START}\nnot a pid\n12\n   13   {START}  \n"));
        assert_eq!(parsed.len(), 2);
        assert_eq!(parsed[&11], START);
        assert_eq!(parsed[&13], START);
    }

    /// The plumbing, once, against this test's own process: one `/bin/ps`
    /// call gives the text Claude Code writes with `ps -o lstart= -p <pid>`.
    #[test]
    fn the_real_ps_answers_with_claude_codes_own_text_for_this_process() {
        let pid = std::process::id();
        let answers = run_ps(Path::new("/bin/ps"), &[pid], Duration::from_secs(2)).unwrap();
        let single = std::process::Command::new("/bin/ps")
            .args(["-o", "lstart=", "-p", &pid.to_string()])
            .env("LC_ALL", "C")
            .env("TZ", "UTC")
            .output()
            .unwrap();
        let single = String::from_utf8(single.stdout).unwrap();
        assert_eq!(answers[&pid].trim(), single.trim());
        assert!(run_ps(Path::new("/bin/ps"), &[], Duration::from_secs(2))
            .unwrap()
            .is_empty());
        assert!(run_ps(Path::new("/nonexistent/ps"), &[pid], Duration::from_secs(2)).is_none());
    }

    // --- decision 2 --------------------------------------------------------

    #[test]
    fn every_status_row_says_no_more_than_the_evidence() {
        use delegation::{
            CLAUDE_SOMETHING_OPEN as OPEN, CLAUDE_WAITING as ANSWER, CLAUDE_WAITING_FOR_OK as OK,
        };
        use NeedsYouKindV1::*;
        use SessionActivityStateV1::*;
        // (status, waitingFor, activity, kind, a status a send knows, refused with)
        type Row<'a> = (
            &'a str,
            Option<&'a str>,
            Option<SessionActivityStateV1>,
            Option<NeedsYouKindV1>,
            bool,
            Option<&'static str>,
        );
        let rows: [Row<'_>; 12] = [
            ("busy", None, Some(Working), None, true, None),
            // Claude Code's own screens show `shell` as working; a send's
            // check does not accept it.
            ("shell", None, Some(Working), None, false, None),
            // A status nobody wrote down: not known, never "working".
            ("something new", None, None, None, false, None),
            ("idle", None, Some(Idle), None, true, None),
            (
                "waiting",
                Some("permission prompt"),
                Some(NeedsYou),
                Some(Permission),
                true,
                Some(OK),
            ),
            (
                "waiting",
                Some("sandbox request"),
                Some(NeedsYou),
                Some(Permission),
                true,
                Some(OK),
            ),
            (
                "waiting",
                Some("worker request"),
                Some(NeedsYou),
                Some(Permission),
                true,
                Some(OK),
            ),
            (
                "waiting",
                Some("goal proposal"),
                Some(NeedsYou),
                Some(Permission),
                true,
                Some(OK),
            ),
            (
                "waiting",
                Some("input needed"),
                Some(NeedsYou),
                Some(Question),
                true,
                Some(ANSWER),
            ),
            (
                "waiting",
                Some("a reason nobody knows"),
                Some(NeedsYou),
                Some(Other),
                true,
                Some(OPEN),
            ),
            (
                "waiting",
                Some("dialog open"),
                Some(NeedsYou),
                Some(Other),
                true,
                Some(OPEN),
            ),
            (
                "waiting",
                None,
                Some(NeedsYou),
                Some(Other),
                true,
                Some(OPEN),
            ),
        ];
        for (status, waiting_for, activity, kind, known, refuses) in rows {
            let file = record(11, status, waiting_for);
            let seen = claude_activity(&file);
            assert_eq!(
                seen.map(|seen| (seen.activity, seen.needs_you_kind)),
                activity.map(|activity| (activity, kind)),
                "{status} {waiting_for:?}"
            );
            assert!(seen.is_none() || seen.and_then(|seen| seen.at_ms) == Some(1_764_842_000_000));
            let mapped = claude_status(Some(status), waiting_for);
            assert_eq!(
                (
                    mapped.activity,
                    mapped.needs_you_kind,
                    mapped.known,
                    mapped.refuses
                ),
                (activity, kind, known, refuses),
                "{status}"
            );
            // The board's words and its refusal come from the same mapping.
            let view = complete(VerifiedV1 {
                files: vec![file],
                ..VerifiedV1::default()
            });
            let entry = &view.entries[&session()];
            assert_eq!(entry.activity, seen);
            assert_eq!(entry.refuses, refuses);
            assert_eq!(entry.sendable, known);
            // Open, but a status that says nothing is not known.
            match activity {
                None => assert_eq!(view.open_state(session()), ClaudeOpenV1::Unknown),
                Some(_) => assert!(matches!(view.open_state(session()), ClaudeOpenV1::Open(_))),
            }
        }
        // No status at all says nothing either.
        assert_eq!(claude_status(None, None).activity, None);
        assert!(!claude_status(None, None).known);
    }

    #[test]
    fn a_session_with_another_record_never_finishes_on_one_records_idle() {
        let track = claude_track(&[
            peer_user("2026-12-04T10:00:03Z", MESSAGE),
            assistant("2026-12-04T10:00:09Z", "end_turn"),
        ]);
        let finished = |view: &ClaudeViewV1| {
            claude_step(&track, view.progress_state(session()), 1)
                .is_some_and(|step| step.step == NativeProgressStepV1::Finished)
        };
        let alone = complete(VerifiedV1 {
            files: vec![record(12, "idle", None)],
            ..VerifiedV1::default()
        });
        assert!(finished(&alone), "one record, idle: finished");
        let second_proven = complete(VerifiedV1 {
            files: vec![record(12, "idle", None), record(13, "busy", None)],
            ..VerifiedV1::default()
        });
        let second_unproven = complete(VerifiedV1 {
            files: vec![record(12, "idle", None)],
            unproven_files: vec![record(13, "busy", None)],
            ..VerifiedV1::default()
        });
        let odd = claude_view(
            VerifiedV1 {
                files: vec![record(12, "idle", None)],
                ..VerifiedV1::default()
            },
            PidFaultsV1 {
                odd: HashSet::from([session()]),
                ..PidFaultsV1::default()
            },
        );
        for (name, view) in [
            ("a second proven record", &second_proven),
            ("an unproven record", &second_unproven),
            ("an odd record", &odd),
        ] {
            assert_eq!(
                view.progress_state(session()),
                ClaudeOpenV1::Unknown,
                "{name}"
            );
            assert!(!finished(view), "{name}");
            // Lists stay as they are.
            assert!(
                matches!(view.open_state(session()), ClaudeOpenV1::Open(_)),
                "{name}"
            );
        }
    }

    #[test]
    fn one_entry_per_session_and_an_interactive_record_wins_over_a_newer_one() {
        let mut background = record(11, "busy", None);
        background.interactive = false;
        background.status_updated_at = Some(9_999_999_999_999);
        let interactive = record(12, "idle", None);
        let mut other = record(13, "busy", None);
        other.session_id = Uuid::parse_str(OTHER).unwrap();
        let view = complete(VerifiedV1 {
            files: vec![background, interactive, other],
            ..VerifiedV1::default()
        });
        assert_eq!(view.entries.len(), 2);
        let chosen = &view.entries[&session()];
        assert!(chosen.interactive);
        assert_eq!(
            chosen.activity.map(|seen| seen.activity),
            Some(SessionActivityStateV1::Idle)
        );
    }
}

// --- decision 3: a sent message moves on, Claude Code ---------------------

fn claude_line(value: serde_json::Value) -> Vec<u8> {
    value.to_string().into_bytes()
}

fn peer_user(at: &str, body: &str) -> Vec<u8> {
    claude_line(serde_json::json!({
        "type":"user","timestamp":at,"turnOrigin":"peer","promptSource":"sdk",
        "origin":{"kind":"peer","body":body,"from":"made-up","fromMode":"bypass","hostInjected":true,"name":"made-up"},
        "message":{"role":"user","content":"<made-up envelope>"},
    }))
}

fn assistant(at: &str, stop: &str) -> Vec<u8> {
    claude_line(serde_json::json!({"type":"assistant","timestamp":at,
        "message":{"role":"assistant","stop_reason":stop,"content":[{"type":"text","text":"made-up"}]}}))
}

fn tool_result(at: &str) -> Vec<u8> {
    claude_line(serde_json::json!({"type":"user","timestamp":at,
        "message":{"role":"user","content":[{"type":"tool_result","tool_use_id":"t1","content":"made-up"}]}}))
}

fn interrupt(at: &str) -> Vec<u8> {
    claude_line(serde_json::json!({"type":"user","timestamp":at,
        "message":{"role":"user","content":[{"type":"text","text":"[Request interrupted by user]"}]}}))
}

fn api_error(at: &str) -> Vec<u8> {
    claude_line(serde_json::json!({"type":"system","subtype":"api_error","timestamp":at}))
}

/// Claude Code's own error reply, as its binary builds it.
fn error_reply(at: &str, flagged: bool) -> Vec<u8> {
    claude_line(serde_json::json!({"type":"assistant","timestamp":at,
        "isApiErrorMessage":flagged,
        "message":{"role":"assistant","model":"<synthetic>","stop_reason":"stop_sequence",
            "content":[{"type":"text","text":"made-up"}]}}))
}

fn queue(at: &str, operation: &str, reason: Option<&str>, content: &str) -> Vec<u8> {
    let mut value = serde_json::json!({"type":"queue-operation","operation":operation,"timestamp":at,"content":content});
    if let Some(reason) = reason {
        value["reason"] = reason.into();
    }
    claude_line(value)
}

fn bookkeeping() -> Vec<u8> {
    claude_line(serde_json::json!({"type":"ai-title","aiTitle":"made-up"}))
}

fn stop_hook(at: &str) -> Vec<u8> {
    claude_line(
        serde_json::json!({"type":"system","subtype":"stop_hook_summary","timestamp":at,"preventedContinuation":false}),
    )
}

fn claude_track(lines: &[Vec<u8>]) -> ClaudeTrack {
    let mut track = ClaudeTrack::default();
    for line in lines {
        track.observe(line, sent_ms(), &expected());
    }
    track
}

fn open(activity: SessionActivityStateV1, kind: Option<NeedsYouKindV1>) -> ClaudeOpenV1 {
    ClaudeOpenV1::Open(SessionActivityV1 {
        activity,
        needs_you_kind: kind,
        at_ms: Some(7),
    })
}

fn all_states() -> [ClaudeOpenV1; 4] {
    [
        open(SessionActivityStateV1::Working, None),
        open(SessionActivityStateV1::Idle, None),
        ClaudeOpenV1::NotOpen,
        ClaudeOpenV1::Unknown,
    ]
}

#[test]
fn a_message_never_picked_up_stays_as_it_is() {
    let before_send = claude_track(&[peer_user("2026-12-04T09:00:00Z", MESSAGE)]);
    let other_text = claude_track(&[peer_user("2026-12-04T10:00:05Z", "A different message.")]);
    let typed = claude_track(&[claude_line(serde_json::json!({
        "type":"user","timestamp":"2026-12-04T10:00:05Z","turnOrigin":"human",
        "origin":{"kind":"human","body":MESSAGE}}))]);
    let no_time = claude_track(&[claude_line(serde_json::json!({
        "type":"user","turnOrigin":"peer","origin":{"kind":"peer","body":MESSAGE}}))]);
    for track in [
        before_send,
        other_text,
        typed,
        no_time,
        ClaudeTrack::default(),
    ] {
        for state in all_states() {
            assert_eq!(claude_step(&track, state, 1), None);
        }
    }
}

#[test]
fn queue_lines_never_claim_a_step() {
    // No queue line near a courier landing held the message, so none counts,
    // whatever its operation or reason.
    for (operation, reason) in [
        ("remove", Some("absorbed_mid_turn")),
        ("remove", Some("delivered_to_agent")),
        ("remove", Some("cleared_on_cancel")),
        ("remove", None),
        ("enqueue", None),
        ("dequeue", None),
    ] {
        let track = claude_track(&[queue("2026-12-04T10:00:02Z", operation, reason, MESSAGE)]);
        for state in all_states() {
            assert_eq!(
                claude_step(&track, state, 1),
                None,
                "{operation} {reason:?}"
            );
        }
    }
}

#[test]
fn picked_up_then_working_then_needs_you_then_finished() {
    let picked = claude_track(&[
        peer_user("2026-12-04T10:00:03Z", MESSAGE),
        tool_result("2026-12-04T10:00:04Z"),
    ]);
    let step = |track: &ClaudeTrack, state| claude_step(track, state, 99).unwrap();
    let picked_at = timestamp_ms(Some("2026-12-04T10:00:03Z")).unwrap();
    assert_eq!(
        step(&picked, open(SessionActivityStateV1::Idle, None)),
        NativeProgressV1 {
            step: NativeProgressStepV1::PickedUp,
            needs_you_kind: None,
            at: picked_at
        }
    );
    assert_eq!(
        step(&picked, ClaudeOpenV1::Unknown).step,
        NativeProgressStepV1::PickedUp
    );
    let working = step(&picked, open(SessionActivityStateV1::Working, None));
    assert_eq!(
        (working.step, working.at),
        (NativeProgressStepV1::Working, 7)
    );
    let waiting = step(
        &picked,
        open(
            SessionActivityStateV1::NeedsYou,
            Some(NeedsYouKindV1::Question),
        ),
    );
    assert_eq!(
        (waiting.step, waiting.needs_you_kind),
        (
            NativeProgressStepV1::NeedsYou,
            Some(NeedsYouKindV1::Question)
        )
    );
    let finished = claude_track(&[
        peer_user("2026-12-04T10:00:03Z", MESSAGE),
        assistant("2026-12-04T10:00:05Z", "tool_use"),
        tool_result("2026-12-04T10:00:06Z"),
        assistant("2026-12-04T10:00:09Z", "end_turn"),
        stop_hook("2026-12-04T10:00:09Z"),
        bookkeeping(),
    ]);
    let done = step(&finished, open(SessionActivityStateV1::Idle, None));
    assert_eq!(done.step, NativeProgressStepV1::Finished);
    assert_eq!(done.at, timestamp_ms(Some("2026-12-04T10:00:09Z")).unwrap());
    assert_eq!(
        step(&finished, ClaudeOpenV1::NotOpen).step,
        NativeProgressStepV1::Finished
    );
}

#[test]
fn busy_or_unproven_over_a_finished_looking_file_is_not_finished() {
    let finished_looking = claude_track(&[
        peer_user("2026-12-04T10:00:03Z", MESSAGE),
        assistant("2026-12-04T10:00:09Z", "end_turn"),
        stop_hook("2026-12-04T10:00:09Z"),
    ]);
    assert_eq!(
        claude_step(
            &finished_looking,
            open(SessionActivityStateV1::Working, None),
            1
        )
        .unwrap()
        .step,
        NativeProgressStepV1::Working
    );
    assert_eq!(
        claude_step(&finished_looking, ClaudeOpenV1::Unknown, 1)
            .unwrap()
            .step,
        NativeProgressStepV1::PickedUp
    );
    let running = claude_track(&[
        peer_user("2026-12-04T10:00:03Z", MESSAGE),
        assistant("2026-12-04T10:00:05Z", "tool_use"),
    ]);
    assert_eq!(
        claude_step(&running, ClaudeOpenV1::NotOpen, 1)
            .unwrap()
            .step,
        NativeProgressStepV1::PickedUp
    );
}

#[test]
fn a_stopped_or_failed_turn_has_its_own_seen_shape() {
    // Seen: a turn whose last line is Claude Code's interrupt line (4 times).
    let stopped = claude_track(&[
        peer_user("2026-12-04T10:00:03Z", MESSAGE),
        assistant("2026-12-04T10:00:05Z", "tool_use"),
        tool_result("2026-12-04T10:00:06Z"),
        interrupt("2026-12-04T10:00:07Z"),
    ]);
    assert_eq!(
        claude_step(&stopped, open(SessionActivityStateV1::Idle, None), 1)
            .unwrap()
            .step,
        NativeProgressStepV1::Interrupted
    );
    assert_eq!(
        claude_step(&stopped, open(SessionActivityStateV1::Working, None), 1)
            .unwrap()
            .step,
        NativeProgressStepV1::Working
    );
    assert_eq!(
        claude_step(&stopped, ClaudeOpenV1::Unknown, 1)
            .unwrap()
            .step,
        NativeProgressStepV1::PickedUp
    );
    // Seen: API errors, then Claude Code's own reply marked
    // `isApiErrorMessage: true` (6 of 6).
    let failed = claude_track(&[
        peer_user("2026-12-04T10:00:03Z", MESSAGE),
        api_error("2026-12-04T10:00:04Z"),
        api_error("2026-12-04T10:00:05Z"),
        error_reply("2026-12-04T10:00:06Z", true),
    ]);
    let step = claude_step(&failed, ClaudeOpenV1::NotOpen, 1).unwrap();
    assert_eq!(step.step, NativeProgressStepV1::Failed);
    assert_eq!(step.at, timestamp_ms(Some("2026-12-04T10:00:06Z")).unwrap());
    // The same synthetic shape without the flag (seen twice) is not a failure,
    // and neither is a plain `stop_sequence` after an API error.
    for unflagged in [
        error_reply("2026-12-04T10:00:06Z", false),
        assistant("2026-12-04T10:00:06Z", "stop_sequence"),
    ] {
        let track = claude_track(&[
            peer_user("2026-12-04T10:00:03Z", MESSAGE),
            api_error("2026-12-04T10:00:04Z"),
            unflagged,
        ]);
        assert_eq!(
            claude_step(&track, ClaudeOpenV1::NotOpen, 1).unwrap().step,
            NativeProgressStepV1::PickedUp
        );
    }
    // A turn that goes on after the error reply and ends is finished.
    let recovered = claude_track(&[
        peer_user("2026-12-04T10:00:03Z", MESSAGE),
        error_reply("2026-12-04T10:00:04Z", true),
        tool_result("2026-12-04T10:00:05Z"),
        assistant("2026-12-04T10:00:06Z", "end_turn"),
    ]);
    assert_eq!(
        claude_step(&recovered, ClaudeOpenV1::NotOpen, 1)
            .unwrap()
            .step,
        NativeProgressStepV1::Finished
    );
}

// --- our span: a later turn's ending is never ours --------------------------

/// A person's new prompt, as Claude Code marks it (seen 170 times).
fn person(at: &str) -> Vec<u8> {
    claude_line(
        serde_json::json!({"type":"user","timestamp":at,"turnOrigin":"human",
        "origin":{"kind":"human"},"promptId":"made-up",
        "message":{"role":"user","content":"made-up"}}),
    )
}

/// The session waking itself with a task notification (seen 485 times).
fn task_notification(at: &str) -> Vec<u8> {
    claude_line(serde_json::json!({"type":"user","timestamp":at,
        "turnOrigin":"task_notification","origin":{"kind":"task-notification"},
        "message":{"role":"user","content":"<task-notification>made-up</task-notification>"}}))
}

/// A line nobody can place: a meta line with no origin.
fn meta_line(at: &str) -> Vec<u8> {
    claude_line(
        serde_json::json!({"type":"user","timestamp":at,"isMeta":true,
        "message":{"role":"user","content":"made-up"}}),
    )
}

#[test]
fn a_person_prompt_after_our_end_fixes_finished_whatever_comes_next() {
    let track = claude_track(&[
        peer_user("2026-12-04T10:00:03Z", MESSAGE),
        assistant("2026-12-04T10:00:09Z", "end_turn"),
        person("2026-12-04T10:00:10Z"),
        api_error("2026-12-04T10:00:11Z"),
        error_reply("2026-12-04T10:00:12Z", true),
    ]);
    for state in all_states() {
        let step = claude_step(&track, state, 1).unwrap();
        assert_eq!(step.step, NativeProgressStepV1::Finished, "{state:?}");
        assert_eq!(step.at, timestamp_ms(Some("2026-12-04T10:00:09Z")).unwrap());
    }
    // Another peer's message after our end is a new prompt too.
    let peer_after = claude_track(&[
        peer_user("2026-12-04T10:00:03Z", MESSAGE),
        assistant("2026-12-04T10:00:09Z", "end_turn"),
        peer_user("2026-12-04T10:00:10Z", "A different message."),
        interrupt("2026-12-04T10:00:11Z"),
    ]);
    assert_eq!(
        claude_step(&peer_after, ClaudeOpenV1::NotOpen, 1)
            .unwrap()
            .step,
        NativeProgressStepV1::Finished
    );
}

#[test]
fn a_continuation_keeps_our_span_open() {
    let track = claude_track(&[
        peer_user("2026-12-04T10:00:03Z", MESSAGE),
        assistant("2026-12-04T10:00:09Z", "end_turn"),
        task_notification("2026-12-04T10:00:20Z"),
        error_reply("2026-12-04T10:00:21Z", true),
    ]);
    assert_eq!(
        claude_step(&track, open(SessionActivityStateV1::Idle, None), 1)
            .unwrap()
            .step,
        NativeProgressStepV1::Failed
    );
    assert_eq!(
        claude_step(&track, ClaudeOpenV1::NotOpen, 1).unwrap().step,
        NativeProgressStepV1::Failed
    );
}

#[test]
fn after_a_line_nobody_can_place_only_finished_is_left() {
    let track = claude_track(&[
        peer_user("2026-12-04T10:00:03Z", MESSAGE),
        assistant("2026-12-04T10:00:09Z", "end_turn"),
        meta_line("2026-12-04T10:00:10Z"),
        error_reply("2026-12-04T10:00:11Z", true),
    ]);
    let step = claude_step(&track, open(SessionActivityStateV1::Idle, None), 1).unwrap();
    assert_eq!(step.step, NativeProgressStepV1::Finished);
    assert_eq!(step.at, timestamp_ms(Some("2026-12-04T10:00:09Z")).unwrap());
    // Not settled yet: nothing is claimed, not even "working".
    assert_eq!(
        claude_step(&track, open(SessionActivityStateV1::Working, None), 1),
        None
    );
    assert_eq!(claude_step(&track, ClaudeOpenV1::Unknown, 1), None);
    // An interrupt before such a line is ours and stands.
    let stopped = claude_track(&[
        peer_user("2026-12-04T10:00:03Z", MESSAGE),
        interrupt("2026-12-04T10:00:07Z"),
        meta_line("2026-12-04T10:00:10Z"),
        assistant("2026-12-04T10:00:12Z", "end_turn"),
    ]);
    assert_eq!(
        claude_step(&stopped, ClaudeOpenV1::Unknown, 1)
            .unwrap()
            .step,
        NativeProgressStepV1::Interrupted
    );
}

#[test]
fn once_only_finished_is_left_its_time_is_our_own_ending() {
    let ours = timestamp_ms(Some("2026-12-04T10:00:09Z")).unwrap();
    let track = claude_track(&[
        peer_user("2026-12-04T10:00:03Z", MESSAGE),
        assistant("2026-12-04T10:00:09Z", "end_turn"),
        meta_line("2026-12-04T10:00:10Z"),
        assistant("2026-12-04T10:00:20Z", "end_turn"),
        assistant("2026-12-04T10:00:30Z", "end_turn"),
    ]);
    let step = claude_step(&track, open(SessionActivityStateV1::Idle, None), 1).unwrap();
    assert_eq!(step.step, NativeProgressStepV1::Finished);
    assert_eq!(step.at, ours, "a later turn's ending never lends its time");
    let closed = claude_step(&track, ClaudeOpenV1::NotOpen, 1).unwrap();
    assert_eq!(closed.at, ours);
    // Fixed by a new prompt later: still our own time.
    let mut frozen = track;
    frozen.observe(&person("2026-12-04T10:00:40Z"), sent_ms(), &expected());
    let step = claude_step(&frozen, ClaudeOpenV1::Unknown, 1).unwrap();
    assert_eq!((step.step, step.at), (NativeProgressStepV1::Finished, ours));
}

#[test]
fn a_line_that_is_both_an_interrupt_and_a_tool_answer_is_the_interrupt() {
    let both = claude_line(
        serde_json::json!({"type":"user","timestamp":"2026-12-04T10:00:07Z",
        "message":{"role":"user","content":[
            {"type":"tool_result","tool_use_id":"t1","content":"made-up"},
            {"type":"text","text":"[Request interrupted by user]"}]}}),
    );
    let track = claude_track(&[peer_user("2026-12-04T10:00:03Z", MESSAGE), both]);
    assert_eq!(
        claude_step(&track, ClaudeOpenV1::NotOpen, 1).unwrap().step,
        NativeProgressStepV1::Interrupted
    );
}

#[test]
fn an_interrupt_then_a_person_prompt_is_interrupted_for_good() {
    let track = claude_track(&[
        peer_user("2026-12-04T10:00:03Z", MESSAGE),
        interrupt("2026-12-04T10:00:07Z"),
        person("2026-12-04T10:00:08Z"),
        assistant("2026-12-04T10:00:20Z", "end_turn"),
    ]);
    for state in all_states() {
        assert_eq!(
            claude_step(&track, state, 1).unwrap().step,
            NativeProgressStepV1::Interrupted,
            "{state:?}"
        );
    }
    // A person's prompt into our running turn shares it: the span stays open.
    let shared = claude_track(&[
        peer_user("2026-12-04T10:00:03Z", MESSAGE),
        assistant("2026-12-04T10:00:05Z", "tool_use"),
        person("2026-12-04T10:00:06Z"),
        error_reply("2026-12-04T10:00:08Z", true),
    ]);
    assert_eq!(
        claude_step(&shared, ClaudeOpenV1::NotOpen, 1).unwrap().step,
        NativeProgressStepV1::Failed
    );
}

// --- reading forward from the length recorded at dispatch ------------------

fn append(path: &Path, bytes: &[u8]) {
    let mut file = std::fs::OpenOptions::new()
        .append(true)
        .create(true)
        .open(path)
        .unwrap();
    file.write_all(bytes).unwrap();
}

#[test]
fn the_file_is_read_forward_from_the_send_and_partial_lines_wait() {
    let directory = tempfile::tempdir().unwrap();
    let path = directory.path().join(format!("{SESSION}.jsonl"));
    // Before the send: an old copy of the same text must not count.
    append(&path, &peer_user("2026-12-04T10:00:30Z", MESSAGE));
    append(&path, b"\n");
    let at_send = std::fs::metadata(&path).unwrap().len();
    let mut cursor = FileCursor::starting_at(at_send);
    let mut track = ClaudeTrack::default();
    let feed = |cursor: &mut FileCursor, track: &mut ClaudeTrack| {
        for line in cursor.read_new(&path).unwrap() {
            track.observe(&line, sent_ms(), &expected());
        }
    };
    feed(&mut cursor, &mut track);
    assert_eq!(claude_step(&track, ClaudeOpenV1::NotOpen, 1), None);
    let user = peer_user("2026-12-04T10:00:40Z", MESSAGE);
    append(&path, &user[..10]);
    feed(&mut cursor, &mut track);
    assert_eq!(claude_step(&track, ClaudeOpenV1::NotOpen, 1), None);
    append(&path, &user[10..]);
    append(&path, b"\n");
    feed(&mut cursor, &mut track);
    let picked = claude_step(&track, ClaudeOpenV1::NotOpen, 1).unwrap();
    assert_eq!(
        picked.at,
        timestamp_ms(Some("2026-12-04T10:00:40Z")).unwrap()
    );
    append(&path, &assistant("2026-12-04T10:00:49Z", "end_turn"));
    append(&path, b"\n");
    feed(&mut cursor, &mut track);
    assert_eq!(
        claude_step(&track, ClaudeOpenV1::NotOpen, 1).unwrap().step,
        NativeProgressStepV1::Finished
    );
}

#[test]
fn a_shorter_or_replaced_file_is_no_longer_the_one_followed() {
    let directory = tempfile::tempdir().unwrap();
    let path = directory.path().join("rotated.jsonl");
    append(&path, &bookkeeping());
    append(&path, b"\n");
    // Shorter than where the cursor stands: lost, and it reads nothing more,
    // even once the file has grown past that point again.
    let mut cursor = FileCursor::starting_at(10_000);
    assert!(cursor.read_new(&path).unwrap().is_empty());
    assert!(cursor.lost());
    append(&path, &vec![b'x'; 12_000]);
    append(&path, b"\n");
    assert!(cursor.read_new(&path).unwrap().is_empty());
    // Another file at the same path, longer than the cursor: lost too.
    let other = directory.path().join("other.jsonl");
    std::fs::write(&other, b"").unwrap();
    let mut cursor = FileCursor::starting_at(0);
    append(&other, &bookkeeping());
    append(&other, b"\n");
    assert_eq!(cursor.read_new(&other).unwrap(), vec![bookkeeping()]);
    let replacement = directory.path().join("replacement.jsonl");
    std::fs::write(
        &replacement,
        [bookkeeping(), b"\n".to_vec()].concat().repeat(3),
    )
    .unwrap();
    std::fs::rename(&replacement, &other).unwrap();
    assert!(cursor.read_new(&other).unwrap().is_empty());
    assert!(cursor.lost());
}

#[test]
fn a_line_longer_than_one_read_is_skipped_and_the_next_one_is_read() {
    let directory = tempfile::tempdir().unwrap();
    let path = directory.path().join("long.jsonl");
    let long = vec![b'x'; usize::try_from(MAX_READ_PER_TICK).unwrap() + 10];
    append(&path, &long);
    append(&path, b"\n");
    append(&path, &bookkeeping());
    append(&path, b"\n");
    let mut cursor = FileCursor::starting_at(0);
    assert!(
        cursor.read_new(&path).unwrap().is_empty(),
        "first read is inside the long line"
    );
    assert_eq!(cursor.read_new(&path).unwrap(), vec![bookkeeping()]);
    assert!(cursor
        .read_new(&std::path::PathBuf::from("/nonexistent/file.jsonl"))
        .is_none());
}

#[test]
fn only_a_regular_file_inside_the_current_profile_is_read() {
    let profile = tempfile::tempdir().unwrap();
    let root = profile.path().canonicalize().unwrap();
    let inside = root.join(format!("{SESSION}.jsonl"));
    std::fs::write(&inside, b"").unwrap();
    let recorded = inside.to_string_lossy().into_owned();
    assert_eq!(
        checked_session_file_in(&root, &recorded),
        Some(inside.clone())
    );
    let elsewhere = tempfile::tempdir().unwrap();
    let outside = elsewhere.path().canonicalize().unwrap().join("x.jsonl");
    std::fs::write(&outside, b"").unwrap();
    assert_eq!(
        checked_session_file_in(&root, &outside.to_string_lossy()),
        None
    );
    assert_eq!(
        checked_session_file_in(&root, &root.join("missing.jsonl").to_string_lossy()),
        None
    );
    assert_eq!(
        checked_session_file_in(&root, &root.to_string_lossy()),
        None,
        "a folder is not a file"
    );
    let dotted = format!(
        "{}/../{}/{SESSION}.jsonl",
        root.display(),
        root.file_name().unwrap().to_string_lossy()
    );
    assert_eq!(
        checked_session_file_in(&root, &dotted),
        None,
        "only the exact canonical path"
    );
    #[cfg(unix)]
    {
        let link = root.join("link.jsonl");
        std::os::unix::fs::symlink(&outside, &link).unwrap();
        assert_eq!(
            checked_session_file_in(&root, &link.to_string_lossy()),
            None
        );
    }
}

// --- decision 3: Codex -----------------------------------------------------

fn codex_event(at: &str, payload: serde_json::Value) -> Vec<u8> {
    serde_json::json!({"timestamp":at,"type":"event_msg","payload":payload})
        .to_string()
        .into_bytes()
}

fn codex_track_after(dispatch: CodexDispatchV1, lines: &[Vec<u8>]) -> CodexTrack {
    let mut track = CodexTrack::after_dispatch(dispatch);
    for line in lines {
        track.observe(line, sent_ms(), &expected());
    }
    track
}

/// A track whose dispatch point was proven clear.
fn codex_track(lines: &[Vec<u8>]) -> CodexTrack {
    codex_track_after(CodexDispatchV1::Clear, lines)
}

fn started(at: &str, turn: Option<&str>) -> Vec<u8> {
    codex_event(
        at,
        serde_json::json!({"type":"task_started","turn_id":turn}),
    )
}

fn user_message(at: &str, text: &str) -> Vec<u8> {
    codex_event(
        at,
        serde_json::json!({"type":"user_message","message":text}),
    )
}

fn ended(at: &str, kind: &str, turn: Option<&str>) -> Vec<u8> {
    codex_event(at, serde_json::json!({"type":kind,"turn_id":turn}))
}

#[test]
fn codex_needs_a_user_message_and_a_turn_start() {
    let message_only = codex_track(&[user_message("2026-12-04T10:00:02Z", MESSAGE)]);
    assert_eq!(codex_step(&message_only, true, 1), None);
    let earlier = codex_track(&[
        started("2026-12-04T09:00:00Z", Some("t0")),
        ended("2026-12-04T09:01:00Z", "task_complete", Some("t0")),
    ]);
    assert_eq!(codex_step(&earlier, true, 1), None);
    // A message outside a turn has not been seen (122 of 122 came inside
    // one): the next turn is not taken as ours.
    let queued_then_started = codex_track(&[
        user_message("2026-12-04T10:00:02Z", MESSAGE),
        started("2026-12-04T10:00:03Z", Some("t1")),
    ]);
    assert_eq!(codex_step(&queued_then_started, true, 1), None);
    let inside = codex_track(&[
        started("2026-12-04T10:00:02Z", Some("t1")),
        user_message("2026-12-04T10:00:02Z", MESSAGE),
    ]);
    assert_eq!(
        codex_step(&inside, true, 1).unwrap().step,
        NativeProgressStepV1::Working
    );
    assert_eq!(
        codex_step(&inside, false, 1).unwrap().step,
        NativeProgressStepV1::PickedUp
    );
}

#[test]
fn codex_claims_nothing_unless_no_turn_was_open_at_dispatch() {
    let lines = [
        started("2026-12-04T10:00:02Z", Some("t1")),
        user_message("2026-12-04T10:00:02Z", MESSAGE),
        ended("2026-12-04T10:00:30Z", "task_complete", Some("t1")),
    ];
    assert_eq!(
        codex_step(&codex_track(&lines), true, 1).unwrap().step,
        NativeProgressStepV1::Finished
    );
    for dispatch in [CodexDispatchV1::NotClear, CodexDispatchV1::Unread] {
        assert_eq!(
            codex_step(&codex_track_after(dispatch, &lines), true, 1),
            None,
            "{dispatch:?}"
        );
    }
}

#[test]
fn the_look_back_finds_whether_a_turn_was_open_at_dispatch() {
    let directory = tempfile::tempdir().unwrap();
    let path = directory.path().join("rollout.jsonl");
    let write = |lines: &[Vec<u8>]| {
        let mut body = Vec::new();
        for line in lines {
            body.extend_from_slice(line);
            body.push(b'\n');
        }
        std::fs::write(&path, &body).unwrap();
        body.len() as u64
    };
    let open = write(&[started("2026-12-04T09:59:00Z", Some("t0"))]);
    assert_eq!(codex_turn_open_before(&path, open), Some(true));
    let closed = write(&[
        started("2026-12-04T09:59:00Z", Some("t0")),
        ended("2026-12-04T09:59:30Z", "task_complete", Some("t0")),
    ]);
    assert_eq!(codex_turn_open_before(&path, closed), Some(false));
    let quiet = write(&[bookkeeping()]);
    assert_eq!(
        codex_turn_open_before(&path, quiet),
        Some(false),
        "the whole file held no turn"
    );
    assert_eq!(codex_turn_open_before(&path, 0), Some(false));
    // Further back than the look back reaches, with no turn line inside it:
    // it cannot be ruled out.
    let padding = vec![b'x'; usize::try_from(CODEX_LOOK_BACK).unwrap() + 10];
    let far = write(&[
        started("2026-12-04T09:00:00Z", Some("t0")),
        padding,
        bookkeeping(),
    ]);
    assert_eq!(codex_turn_open_before(&path, far), None);
    // A file shorter than the recorded length: not ruled out either.
    assert_eq!(codex_turn_open_before(&path, far + 100), None);
    let mut track = CodexTrack::default();
    assert!(track.dispatch_unread());
    track.set_dispatch(None);
    assert!(!track.dispatch_unread());
}

#[test]
fn codex_final_steps_need_our_own_turns_id() {
    let base = || {
        vec![
            started("2026-12-04T10:00:02Z", Some("t1")),
            user_message("2026-12-04T10:00:02Z", MESSAGE),
        ]
    };
    let with = |end: Vec<Vec<u8>>| {
        let mut lines = base();
        lines.extend(end);
        codex_step(&codex_track(&lines), true, 1).unwrap()
    };
    let finished = with(vec![ended(
        "2026-12-04T10:00:30Z",
        "task_complete",
        Some("t1"),
    )]);
    assert_eq!(finished.step, NativeProgressStepV1::Finished);
    assert_eq!(
        finished.at,
        timestamp_ms(Some("2026-12-04T10:00:30Z")).unwrap()
    );
    // No stopped or failed shape has been seen in Codex, so lines that might
    // mean one claim nothing.
    for unseen in [
        ended("2026-12-04T10:00:20Z", "turn_aborted", Some("t1")),
        codex_event("2026-12-04T10:00:20Z", serde_json::json!({"type":"error"})),
    ] {
        assert_eq!(with(vec![unseen]).step, NativeProgressStepV1::Working);
    }
    // An end line without a turn id is never ours.
    assert!(
        !with(vec![ended("2026-12-04T10:00:21Z", "task_complete", None)])
            .step
            .is_final()
    );
    assert_eq!(
        with(vec![ended(
            "2026-12-04T10:00:21Z",
            "task_complete",
            Some("t9")
        )])
        .step,
        NativeProgressStepV1::Working
    );
    // A turn start without an id can be picked up, but never finished.
    let no_id = codex_track(&[
        started("2026-12-04T10:00:02Z", None),
        user_message("2026-12-04T10:00:02Z", MESSAGE),
        ended("2026-12-04T10:00:30Z", "task_complete", None),
    ]);
    assert_eq!(
        codex_step(&no_id, true, 1).unwrap().step,
        NativeProgressStepV1::PickedUp
    );
}

#[test]
fn codex_activity_time_changes_only_when_the_activity_does() {
    let running = codex_track(&[started("2026-12-04T10:00:02Z", Some("t1"))]);
    let first = codex_activity(&running, true, None, 50);
    assert_eq!(first.activity, SessionActivityStateV1::Working);
    assert_eq!(first.at_ms, timestamp_ms(Some("2026-12-04T10:00:02Z")));
    // Still working on the next tick: the time stays, so nothing is emitted.
    assert_eq!(codex_activity(&running, true, Some(&first), 99), first);
    // Quiet for two minutes: idle, changed by time.
    assert_eq!(
        codex_activity(&running, false, Some(&first), 120).at_ms,
        Some(120)
    );
    let done = codex_track(&[
        started("2026-12-04T10:00:02Z", Some("t1")),
        ended("2026-12-04T10:00:40Z", "task_complete", Some("t1")),
    ]);
    let idle = codex_activity(&done, true, Some(&first), 130);
    assert_eq!(
        (idle.activity, idle.at_ms),
        (
            SessionActivityStateV1::Idle,
            timestamp_ms(Some("2026-12-04T10:00:40Z"))
        )
    );
}

// --- the board, the event's scope, and "nothing changed emits nothing" ----

fn readable_view() -> ClaudeViewV1 {
    ClaudeViewV1 {
        readable: true,
        complete: true,
        ..ClaudeViewV1::default()
    }
}

#[test]
fn a_reading_that_changed_nothing_emits_nothing() {
    let mut board = Board::default();
    let mut view = readable_view();
    let now = Instant::now();
    assert!(publish_claude(&mut board, Some(view.clone()), now));
    assert!(!publish_claude(&mut board, Some(view.clone()), now));
    view.unproven.insert(session());
    assert!(publish_claude(&mut board, Some(view.clone()), now));
    let codex = HashMap::from([(
        session(),
        SessionActivityV1 {
            activity: SessionActivityStateV1::Idle,
            needs_you_kind: None,
            at_ms: Some(1),
        },
    )]);
    assert!(publish_codex(&mut board, codex.clone()));
    assert!(!publish_codex(&mut board, codex));
    // A failed reading is published as "not known", never kept as fresh.
    assert!(publish_claude(&mut board, None, now));
    assert_eq!(board.claude_read_at, None);
}

#[test]
fn a_list_never_gets_a_reading_older_than_three_seconds() {
    let board = Mutex::new(Board::default());
    let start = Instant::now();
    let mut old = readable_view();
    old.unproven.insert(session());
    if let Ok(mut board) = board.lock() {
        publish_claude(&mut board, Some(old.clone()), start);
    }
    // Fresh: served from the board, nothing read.
    let served = fresh_claude_view(&board, start + Duration::from_secs(2), || {
        panic!("a fresh board is not read again")
    });
    assert_eq!(served, Some(old.clone()));
    // Stale: read now, and the stale view is not served.
    let reads = std::cell::Cell::new(0);
    let new = readable_view();
    let served = fresh_claude_view(&board, start + Duration::from_secs(4), || {
        reads.set(reads.get() + 1);
        Some(new.clone())
    });
    assert_eq!(served, Some(new.clone()));
    assert_eq!(reads.get(), 1);
    // A reader that stopped publishing does not freeze the list: every
    // list call reads for itself.
    for later in [60, 600, 6_000] {
        let served = fresh_claude_view(&board, start + Duration::from_secs(later), || {
            reads.set(reads.get() + 1);
            Some(new.clone())
        });
        assert_eq!(served, Some(new.clone()));
    }
    assert_eq!(reads.get(), 4);
    // The reading itself failed: nothing, so the list asks Claude Code once.
    assert_eq!(
        fresh_claude_view(&board, start + Duration::from_secs(9), || None),
        None
    );
    // A board that never read: read now.
    let empty = Mutex::new(Board::default());
    assert_eq!(
        fresh_claude_view(&empty, start, || Some(new.clone())),
        Some(new)
    );
}

#[test]
fn events_go_only_to_the_owner_and_relay_that_listed() {
    let relay = luca_protocol::Sha256Ref::parse(format!("sha256:{}", "33".repeat(32))).unwrap();
    let other = luca_protocol::Sha256Ref::parse(format!("sha256:{}", "44".repeat(32))).unwrap();
    let owner = "11".repeat(32);
    let listed = (owner.clone(), relay.clone());
    assert!(scope_matches(Some(&listed), Some(&owner), Some(&relay)));
    assert!(!scope_matches(
        Some(&listed),
        Some(&"22".repeat(32)),
        Some(&relay)
    ));
    assert!(!scope_matches(Some(&listed), Some(&owner), Some(&other)));
    assert!(
        !scope_matches(None, Some(&owner), Some(&relay)),
        "no page listed"
    );
    assert!(!scope_matches(Some(&listed), None, Some(&relay)));
    assert!(!scope_matches(Some(&listed), Some(&owner), None));
}

// --- the 24-hour stop, decision 4, and what the reader may write -----------

fn sent_task(
    state: &str,
    started_at: &str,
    progress: Option<serde_json::Value>,
) -> RuntimeTaskProjectionV1 {
    let mut value = serde_json::json!({
        "taskId":"made-up-task","ownerPubkey":"11".repeat(32),"conversationId":"made-up",
        "residentPubkey":"22".repeat(32),"runtimeFamily":"claude_code","summary":"Made up",
        "workingFolder":"/private/tmp/made-up","permissionMode":"normal","operation":"send_message",
        "controlOwner":"native_app","state":state,"providerSessionId":SESSION,"completedSteps":0,
        "startedAt":started_at,"updatedAt":started_at,
        "nativeWatch":{"messageSha256":expected(),"sessionFile":"/private/tmp/made-up.jsonl","sessionFileLength":42},
    });
    if let Some(progress) = progress {
        value["nativeProgress"] = progress;
    }
    serde_json::from_value(value).unwrap()
}

fn at(time: &str) -> DateTime<Utc> {
    DateTime::parse_from_rfc3339(time)
        .unwrap()
        .with_timezone(&Utc)
}

#[test]
fn looking_stops_after_24_hours_or_at_a_final_step() {
    let now = at("2026-12-05T09:59:00Z");
    assert!(watched(&sent_task("awaiting_native", SENT, None), now));
    assert!(watched(&sent_task("interrupted", SENT, None), now));
    let later = at("2026-12-05T10:00:01Z");
    assert!(!watched(&sent_task("awaiting_native", SENT, None), later));
    assert!(watch_is_over(
        &sent_task("awaiting_native", SENT, None),
        later
    ));
    for step in ["finished", "failed", "interrupted", "not_delivered"] {
        let task = sent_task(
            "awaiting_native",
            SENT,
            Some(serde_json::json!({"step":step,"at":1})),
        );
        assert!(!watched(&task, now), "{step}");
        assert!(watch_is_over(&task, now), "{step}");
    }
    for step in ["picked_up", "working", "needs_you"] {
        let task = sent_task(
            "awaiting_native",
            SENT,
            Some(serde_json::json!({"step":step,"at":1})),
        );
        assert!(watched(&task, now), "{step}");
        assert!(!watch_is_over(&task, now), "{step}");
    }
    let mut older = sent_task("awaiting_native", SENT, None);
    older.native_watch = None;
    assert!(
        !watched(&older, now),
        "an older record without the hash never moves"
    );
    assert!(!watch_is_over(&older, now));
    assert!(!watched(&sent_task("succeeded", SENT, None), now));
}

#[test]
fn an_interrupted_send_stops_blocking_on_progress_or_after_ten_minutes() {
    let interrupted = sent_task("interrupted", SENT, None);
    assert!(blocks_new_send(&interrupted, at("2026-12-04T10:09:59Z")));
    assert!(!blocks_new_send(&interrupted, at("2026-12-04T10:10:00Z")));
    let progressed = sent_task(
        "interrupted",
        SENT,
        Some(serde_json::json!({"step":"picked_up","at":1})),
    );
    assert!(!blocks_new_send(&progressed, at("2026-12-04T10:00:01Z")));
    for state in ["queued", "active", "stopping"] {
        assert!(blocks_new_send(
            &sent_task(state, SENT, None),
            at("2026-12-05T10:00:00Z")
        ));
    }
    for state in ["awaiting_native", "succeeded", "failed", "stopped"] {
        assert!(!blocks_new_send(
            &sent_task(state, SENT, None),
            at("2026-12-04T10:00:01Z")
        ));
    }
    let mut not_a_send = sent_task("interrupted", SENT, None);
    not_a_send.operation = RuntimeTaskOperationV1::ContinueSession;
    assert!(blocks_new_send(&not_a_send, at("2026-12-05T10:00:00Z")));
    let mut unreadable = sent_task("interrupted", SENT, None);
    unreadable.started_at = "not a time".into();
    assert!(blocks_new_send(&unreadable, at("2026-12-05T10:00:00Z")));
}

fn memory_with(tasks: &[RuntimeTaskProjectionV1]) -> super::super::RuntimeTaskMemory {
    let mut state = super::super::RuntimeTaskMemory::default();
    for task in tasks {
        state.projections.insert(task.task_id.clone(), task.clone());
    }
    state
}

/// One reader update without a kept reply place.
fn update(
    progress: Option<NativeProgressV1>,
    end_watch: bool,
    reason: Option<NativeFollowEndV1>,
) -> NativeUpdateV1 {
    NativeUpdateV1 {
        progress,
        end_watch,
        reason,
        ..NativeUpdateV1::default()
    }
}

fn progress(step: NativeProgressStepV1) -> NativeProgressV1 {
    NativeProgressV1 {
        step,
        needs_you_kind: None,
        at: 5,
    }
}

#[test]
fn the_reader_changes_only_progress_and_never_the_state() {
    for state in ["awaiting_native", "interrupted"] {
        let task = sent_task(state, SENT, None);
        let mut memory = memory_with(std::slice::from_ref(&task));
        let mut saved = Vec::new();
        let emitted = super::super::apply_native_update(
            &mut memory,
            &task.task_id,
            update(Some(progress(NativeProgressStepV1::Working)), false, None),
            |next| {
                saved.push(next.clone());
                Ok(())
            },
        )
        .unwrap()
        .unwrap();
        assert_eq!(saved.len(), 1);
        assert_eq!(emitted.state, task.state, "{state}");
        assert_eq!(emitted.error, task.error);
        assert_eq!(
            emitted.native_progress,
            Some(progress(NativeProgressStepV1::Working))
        );
        assert_eq!(emitted.native_watch, task.native_watch);
        assert_eq!(memory.projections[&task.task_id].state, task.state);
        // The same step again changes nothing and saves nothing.
        let again = super::super::apply_native_update(
            &mut memory,
            &task.task_id,
            update(Some(progress(NativeProgressStepV1::Working)), false, None),
            |_| panic!("nothing to save"),
        )
        .unwrap();
        assert!(again.is_none());
    }
}

#[test]
fn a_final_step_ends_the_watch_and_other_tasks_are_left_alone() {
    let task = sent_task("awaiting_native", SENT, None);
    let mut memory = memory_with(std::slice::from_ref(&task));
    let done = super::super::apply_native_update(
        &mut memory,
        &task.task_id,
        update(Some(progress(NativeProgressStepV1::Finished)), true, None),
        |_| Ok(()),
    )
    .unwrap()
    .unwrap();
    assert!(
        done.native_watch.is_none(),
        "the hash and the file path leave the record"
    );
    assert_eq!(
        done.state,
        RuntimeTaskStateV1::AwaitingNative,
        "never succeeded"
    );
    // A 24-hour end: the watch goes, the progress stays.
    let old = sent_task(
        "awaiting_native",
        SENT,
        Some(serde_json::json!({"step":"picked_up","at":1})),
    );
    let mut memory = memory_with(std::slice::from_ref(&old));
    let ended = super::super::apply_native_update(
        &mut memory,
        &old.task_id,
        update(None, true, None),
        |_| Ok(()),
    )
    .unwrap()
    .unwrap();
    assert!(ended.native_watch.is_none());
    assert_eq!(ended.native_progress, old.native_progress);
    // Not a native send, or in another state: untouched.
    let mut continued = sent_task("awaiting_native", SENT, None);
    continued.operation = RuntimeTaskOperationV1::ContinueSession;
    let mut polyphonic = sent_task("awaiting_native", SENT, None);
    polyphonic.control_owner = RuntimeTaskControlOwnerV1::Polyphonic;
    for other in [
        continued,
        polyphonic,
        sent_task("succeeded", SENT, None),
        sent_task("active", SENT, None),
    ] {
        let mut memory = memory_with(std::slice::from_ref(&other));
        let result = super::super::apply_native_update(
            &mut memory,
            &other.task_id,
            update(Some(progress(NativeProgressStepV1::Working)), false, None),
            |_| panic!("never saved"),
        )
        .unwrap();
        assert!(result.is_none());
        assert!(memory.projections[&other.task_id].native_progress.is_none());
    }
    let mut memory = memory_with(&[]);
    assert!(super::super::apply_native_update(
        &mut memory,
        "missing",
        update(Some(progress(NativeProgressStepV1::Working)), false, None),
        |_| panic!("never saved")
    )
    .unwrap()
    .is_none());
}

#[test]
fn a_step_never_goes_back_and_nothing_follows_an_ending() {
    use NativeProgressStepV1::*;
    let at = |step| Some(progress(step));
    assert!(progress_may_replace(None, progress(PickedUp)));
    assert!(progress_may_replace(at(PickedUp), progress(Working)));
    assert!(progress_may_replace(at(Working), progress(NeedsYou)));
    assert!(progress_may_replace(at(NeedsYou), progress(Working)));
    assert!(progress_may_replace(at(Working), progress(Finished)));
    assert!(!progress_may_replace(at(Working), progress(PickedUp)));
    assert!(!progress_may_replace(at(NeedsYou), progress(PickedUp)));
    assert!(!progress_may_replace(at(Working), progress(Working)));
    for ending in [Finished, Failed, Interrupted, NotDelivered] {
        for next in [PickedUp, Working, NeedsYou, Finished, Failed, Interrupted] {
            assert!(!progress_may_replace(at(ending), progress(next)));
        }
    }
    // A different waiting kind at the same height is a change.
    let permission = NativeProgressV1 {
        needs_you_kind: Some(NeedsYouKindV1::Permission),
        ..progress(NeedsYou)
    };
    assert!(progress_may_replace(at(NeedsYou), permission));
    // The one write path holds to the same order: a lower step saves nothing.
    let task = sent_task(
        "awaiting_native",
        SENT,
        Some(serde_json::json!({"step":"working","at":1})),
    );
    let mut memory = memory_with(std::slice::from_ref(&task));
    let lowered = super::super::apply_native_update(
        &mut memory,
        &task.task_id,
        update(Some(progress(PickedUp)), false, None),
        |_| panic!("a lower step is never saved"),
    )
    .unwrap();
    assert!(lowered.is_none());
    assert_eq!(
        memory.projections[&task.task_id].native_progress,
        task.native_progress
    );
}

#[test]
fn a_failed_save_leaves_the_task_exactly_as_it_was() {
    let task = sent_task("awaiting_native", SENT, None);
    let mut memory = memory_with(std::slice::from_ref(&task));
    let result = super::super::apply_native_update(
        &mut memory,
        &task.task_id,
        update(Some(progress(NativeProgressStepV1::Working)), false, None),
        |_| Err("disk full".to_owned()),
    );
    assert!(result.is_err());
    let kept = &memory.projections[&task.task_id];
    assert_eq!(kept.state, RuntimeTaskStateV1::AwaitingNative);
    assert!(kept.native_progress.is_none());
    assert!(kept.error.is_none());
    assert_eq!(kept.updated_at, task.updated_at);
    assert_eq!(kept.native_watch, task.native_watch);
    // Still watched, so the next tick tries again; and still not unblocked.
    assert!(watched(kept, at("2026-12-04T10:01:00Z")));
}

// --- one tick, through a made-up host ----------------------------------------

/// A host with scripted answers; remembers every write and event.
struct FakeHost {
    claude: Option<ClaudeViewV1>,
    load: Result<(), String>,
    loads: usize,
    tasks: Vec<RuntimeTaskProjectionV1>,
    over: Vec<(String, Option<NativeFollowEndV1>)>,
    steps: std::collections::VecDeque<Option<NativeProgressV1>>,
    /// Make every Codex look find a turn open at dispatch.
    turn_open_at_dispatch: bool,
    write: Result<bool, String>,
    records: Vec<RecordedV1>,
    /// The reply place each write carried.
    replies: Vec<(String, Option<NativeReplySpanV1>)>,
    /// Tasks whose reply place is over, and the ones forgotten.
    replies_over: Vec<String>,
    forgotten: Vec<String>,
    /// A Claude look marks this (start, end) as the finished turn's place.
    span_on_look: Option<(u64, u64)>,
    /// Whether each write said another prompt joined the turn.
    joined: Vec<(String, bool)>,
    /// A look finds another prompt joined the turn.
    join_on_look: bool,
    /// A look finds the file shrank or was replaced.
    lose_on_look: bool,
    emitted: Vec<&'static str>,
}

/// One write the fake host was asked for: task, step, ends the watch, why.
type RecordedV1 = (
    String,
    Option<NativeProgressV1>,
    bool,
    Option<NativeFollowEndV1>,
);

impl FakeHost {
    fn new(tasks: Vec<RuntimeTaskProjectionV1>) -> Self {
        Self {
            claude: Some(readable_view()),
            load: Ok(()),
            loads: 0,
            tasks,
            over: Vec::new(),
            steps: std::collections::VecDeque::new(),
            turn_open_at_dispatch: false,
            write: Ok(true),
            records: Vec::new(),
            replies: Vec::new(),
            replies_over: Vec::new(),
            forgotten: Vec::new(),
            span_on_look: None,
            joined: Vec::new(),
            join_on_look: false,
            lose_on_look: false,
            emitted: Vec::new(),
        }
    }
}

impl TickHost for FakeHost {
    fn read_claude(&mut self) -> Option<ClaudeViewV1> {
        self.claude.clone()
    }

    fn load_receipts(&mut self) -> Result<(), String> {
        self.loads += 1;
        self.load.clone()
    }

    fn tasks(&mut self, _now: DateTime<Utc>) -> Option<WatchListV1> {
        // Like the app: a task whose watch has ended is no longer watched.
        let watched = self
            .tasks
            .iter()
            .filter(|task| task.native_watch.is_some())
            .cloned()
            .collect();
        Some((watched, std::mem::take(&mut self.over)))
    }

    fn record(&mut self, task_id: &str, update: NativeUpdateV1) -> Result<bool, String> {
        let NativeUpdateV1 {
            progress,
            end_watch,
            reason,
            reply,
            joined,
        } = update;
        self.joined.push((task_id.to_owned(), joined));
        self.records
            .push((task_id.to_owned(), progress, end_watch, reason));
        self.replies.push((task_id.to_owned(), reply));
        if self.write == Ok(true) {
            for task in self.tasks.iter_mut().filter(|task| task.task_id == task_id) {
                if progress.is_some() {
                    task.native_progress = progress;
                }
                if end_watch {
                    task.native_watch = None;
                }
            }
        }
        self.write.clone()
    }

    fn replies_over(&mut self, _now: DateTime<Utc>) -> Vec<String> {
        std::mem::take(&mut self.replies_over)
    }

    fn forget_reply(&mut self, task_id: &str, _now: DateTime<Utc>) -> Result<bool, String> {
        self.forgotten.push(task_id.to_owned());
        Ok(true)
    }

    fn look(
        &mut self,
        _input: LookV1<'_>,
        track: &mut Track,
        _codex_now: &mut HashMap<Uuid, SessionActivityV1>,
    ) -> Option<NativeProgressV1> {
        if let (Track::Claude(_, claude), Some((start, end))) = (&mut *track, self.span_on_look) {
            claude.picked_end = Some(start);
            claude.first_end = Some(FirstEndingV1 {
                finished: true,
                line_end: Some(end),
                at: None,
            });
        }
        if let Track::Claude(cursor, claude) = &mut *track {
            claude.joined |= self.join_on_look;
            cursor.lost |= self.lose_on_look;
        }
        if let Track::Codex(_, codex) = track {
            if codex.dispatch_unread() {
                codex.set_dispatch(Some(self.turn_open_at_dispatch));
            }
        }
        self.steps.pop_front().flatten()
    }

    fn emit(
        &mut self,
        families: &[&'static str],
        _scope: Option<&(String, luca_protocol::Sha256Ref)>,
    ) {
        self.emitted.extend_from_slice(families);
    }
}

#[test]
fn while_tasks_cannot_be_read_no_list_shows_old_codex_activity() {
    let working = SessionActivityV1 {
        activity: SessionActivityStateV1::Working,
        needs_you_kind: None,
        at_ms: Some(1),
    };
    let mut board = Board::default();
    publish_codex(&mut board, HashMap::from([(session(), working)]));
    let board = Mutex::new(board);
    let mut reader = ReaderState::default();
    reader.codex_seen.insert(session(), working);
    let mut host = FakeHost::new(Vec::new());
    host.load = Err("made-up".into());
    let start = Instant::now();
    tick_with(&mut host, &mut reader, &board, at(SENT), start);
    assert!(board.lock().unwrap().codex.is_empty());
    assert!(host.emitted.contains(&"codex"));
    // The reader keeps what it saw for when looking resumes.
    assert_eq!(reader.codex_seen.get(&session()), Some(&working));
}

#[test]
fn a_tick_publishes_claude_first_and_a_failing_load_cannot_freeze_it() {
    let board = Mutex::new(Board::default());
    let mut reader = ReaderState::default();
    let mut host = FakeHost::new(Vec::new());
    host.load = Err("made-up".into());
    let start = Instant::now();
    let now = at(SENT);
    assert!(!tick_with(&mut host, &mut reader, &board, now, start));
    assert_eq!(host.emitted, vec!["claude_code"]);
    let fresh = fresh_claude_view(&board, start, || panic!("published by the tick"));
    assert_eq!(fresh, Some(readable_view()));
    // The view keeps moving while loading keeps failing.
    let mut changed = readable_view();
    changed.unproven.insert(session());
    host.claude = Some(changed.clone());
    tick_with(&mut host, &mut reader, &board, now, start + FAST_TICK);
    assert_eq!(
        fresh_claude_view(&board, start + FAST_TICK, || None),
        Some(changed)
    );
    // Loading was tried once; the next try waits a minute.
    assert_eq!(host.loads, 1);
    tick_with(&mut host, &mut reader, &board, now, start + LOAD_RETRY);
    assert_eq!(host.loads, 2);
    // A healthy load is never delayed.
    host.load = Ok(());
    let later = start + LOAD_RETRY * 2;
    for n in 0..3 {
        tick_with(&mut host, &mut reader, &board, now, later + FAST_TICK * n);
    }
    assert_eq!(host.loads, 5);
    // Nothing changed: nothing more emitted.
    assert_eq!(host.emitted, vec!["claude_code", "claude_code"]);
}

#[test]
fn a_tick_writes_only_forward_and_counts_only_real_writes() {
    let board = Mutex::new(Board::default());
    let mut reader = ReaderState::default();
    let task = sent_task("awaiting_native", SENT, None);
    let mut host = FakeHost::new(vec![task.clone()]);
    let start = Instant::now();
    let now = at("2026-12-04T10:01:00Z");
    host.steps = [
        Some(progress(NativeProgressStepV1::Working)),
        Some(progress(NativeProgressStepV1::PickedUp)),
        Some(progress(NativeProgressStepV1::Finished)),
    ]
    .into();
    tick_with(&mut host, &mut reader, &board, now, start);
    tick_with(&mut host, &mut reader, &board, now, start + FAST_TICK);
    tick_with(&mut host, &mut reader, &board, now, start + FAST_TICK * 2);
    let written = host
        .records
        .iter()
        .map(|(_, progress, end, reason)| {
            assert_eq!(*reason, None, "an ending never gets a reason");
            (progress.map(|progress| progress.step), *end)
        })
        .collect::<Vec<_>>();
    assert_eq!(
        written,
        vec![
            (Some(NativeProgressStepV1::Working), false),
            (Some(NativeProgressStepV1::Finished), true),
        ],
        "the lower step is never written; the ending ends the watch"
    );
    // A watch that is over is ended without a step, with the reason given.
    host.over = vec![(
        task.task_id.clone(),
        Some(NativeFollowEndV1::StoppedAfterADay),
    )];
    host.records.clear();
    tick_with(&mut host, &mut reader, &board, now, start + FAST_TICK * 3);
    assert_eq!(
        host.records,
        vec![(
            task.task_id.clone(),
            None,
            true,
            Some(NativeFollowEndV1::StoppedAfterADay)
        )]
    );

    // `Ok(false)` is not a write: a quiet message does not keep the fast pace.
    let mut quiet = FakeHost::new(vec![task.clone()]);
    quiet.write = Ok(false);
    let mut reader = ReaderState::default();
    let late = start + RECENT_CHANGE + Duration::from_secs(1);
    quiet.steps = [None, Some(progress(NativeProgressStepV1::Working))].into();
    tick_with(&mut quiet, &mut reader, &board, now, start);
    assert!(!tick_with(&mut quiet, &mut reader, &board, now, late));
    let mut wrote = FakeHost::new(vec![task]);
    let mut reader = ReaderState::default();
    wrote.steps = [None, Some(progress(NativeProgressStepV1::Working))].into();
    tick_with(&mut wrote, &mut reader, &board, now, start);
    assert!(tick_with(&mut wrote, &mut reader, &board, now, late));
}

#[test]
fn a_codex_message_that_can_never_be_followed_ends_its_watch_at_once() {
    let board = Mutex::new(Board::default());
    let mut reader = ReaderState::default();
    let mut task = sent_task("awaiting_native", SENT, None);
    task.runtime_family = "codex".into();
    let mut host = FakeHost::new(vec![task.clone()]);
    host.turn_open_at_dispatch = true;
    host.steps = [Some(progress(NativeProgressStepV1::Working))].into();
    let start = Instant::now();
    let now = at("2026-12-04T10:01:00Z");
    tick_with(&mut host, &mut reader, &board, now, start);
    assert_eq!(
        host.records,
        vec![(
            task.task_id.clone(),
            None,
            true,
            Some(NativeFollowEndV1::CouldNeverBeFollowed)
        )],
        "no step is claimed; the watch ends once, saying why"
    );
    for n in 1..4 {
        tick_with(&mut host, &mut reader, &board, now, start + FAST_TICK * n);
    }
    assert_eq!(host.records.len(), 1, "nothing is written after the end");
    // A clear dispatch point is followed as usual.
    let mut clear = FakeHost::new(vec![task]);
    clear.steps = [Some(progress(NativeProgressStepV1::Working))].into();
    tick_with(&mut clear, &mut ReaderState::default(), &board, now, start);
    assert_eq!(clear.records[0].3, None);
    assert!(clear.records[0].1.is_some());
}

#[test]
fn a_watch_that_ends_without_an_ending_says_why_once() {
    // When the reason applies.
    let over_a_day = at("2026-12-05T10:00:01Z");
    assert_eq!(
        watch_end_reason(&sent_task("awaiting_native", SENT, None), over_a_day),
        Some(NativeFollowEndV1::StoppedAfterADay)
    );
    let working = sent_task(
        "awaiting_native",
        SENT,
        Some(serde_json::json!({"step":"working","at":1})),
    );
    assert_eq!(
        watch_end_reason(&working, over_a_day),
        Some(NativeFollowEndV1::StoppedAfterADay),
        "the step stays what was last proven; the reason sits beside it"
    );
    let finished = sent_task(
        "awaiting_native",
        SENT,
        Some(serde_json::json!({"step":"finished","at":1})),
    );
    assert_eq!(watch_end_reason(&finished, over_a_day), None);
    let mut unreadable = sent_task("awaiting_native", SENT, None);
    unreadable.started_at = "not a time".into();
    assert_eq!(
        watch_end_reason(&unreadable, over_a_day),
        Some(NativeFollowEndV1::CouldNeverBeFollowed)
    );

    // The write: set once, the step and the state untouched, nothing after.
    let mut memory = memory_with(std::slice::from_ref(&working));
    let ended = super::super::apply_native_update(
        &mut memory,
        &working.task_id,
        update(None, true, Some(NativeFollowEndV1::StoppedAfterADay)),
        |_| Ok(()),
    )
    .unwrap()
    .unwrap();
    assert_eq!(
        ended.native_follow_ended,
        Some(NativeFollowEndV1::StoppedAfterADay)
    );
    assert_eq!(ended.native_progress, working.native_progress);
    assert_eq!(ended.state, working.state);
    assert_eq!(
        ended.updated_at, working.updated_at,
        "letting a message go is not news: it does not move up the list"
    );
    assert!(ended.native_watch.is_none());
    let page = serde_json::to_value(&ended).unwrap();
    assert_eq!(page["nativeFollowEnded"], "stopped_after_a_day");
    for (step, reason) in [
        (Some(progress(NativeProgressStepV1::Finished)), None),
        (None, Some(NativeFollowEndV1::CouldNeverBeFollowed)),
    ] {
        let after = super::super::apply_native_update(
            &mut memory,
            &working.task_id,
            update(step, true, reason),
            |_| panic!("nothing is written after the end"),
        )
        .unwrap();
        assert!(after.is_none());
    }
    assert_eq!(
        memory.projections[&working.task_id].native_follow_ended,
        Some(NativeFollowEndV1::StoppedAfterADay)
    );

    // An ending that arrives first never gets a reason.
    let task = sent_task("awaiting_native", SENT, None);
    let mut memory = memory_with(std::slice::from_ref(&task));
    let done = super::super::apply_native_update(
        &mut memory,
        &task.task_id,
        update(
            Some(progress(NativeProgressStepV1::Finished)),
            true,
            Some(NativeFollowEndV1::StoppedAfterADay),
        ),
        |_| Ok(()),
    )
    .unwrap()
    .unwrap();
    assert_eq!(done.native_follow_ended, None);
    assert_ne!(done.updated_at, task.updated_at, "a new step is news");
    assert!(serde_json::to_value(&done)
        .unwrap()
        .get("nativeFollowEnded")
        .is_none());
}

// --- what is saved, and what is never sent ----------------------------------

#[test]
fn the_hash_is_saved_in_the_receipt_and_never_sent_to_the_page() {
    let task = sent_task(
        "awaiting_native",
        SENT,
        Some(serde_json::json!({"step":"needs_you","needsYouKind":"permission","at":5})),
    );
    let page = serde_json::to_value(&task).unwrap();
    assert!(page.get("nativeWatch").is_none());
    assert!(!page.to_string().contains(&expected()));
    assert!(!page.to_string().contains("made-up.jsonl"));
    assert_eq!(
        page["nativeProgress"],
        serde_json::json!({"step":"needs_you","needsYouKind":"permission","at":5})
    );
    let saved: serde_json::Value =
        serde_json::from_slice(&super::super::receipt_bytes(&task).unwrap()).unwrap();
    assert_eq!(saved["nativeWatch"]["messageSha256"], expected());
    assert_eq!(saved["nativeWatch"]["sessionFileLength"], 42);
    let restored: RuntimeTaskProjectionV1 = serde_json::from_value(saved).unwrap();
    assert_eq!(restored.native_watch, task.native_watch);
    assert_eq!(restored.native_progress, task.native_progress);
    // The hash is the courier's form: lowercase hex SHA-256 of the exact bytes.
    assert_eq!(
        message_sha256("abc"),
        "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
    );
}

// --- the one structure-only read of the person's real files ------------------

/// Counts and timings only: never a title, an id or a message.
/// Run with `--ignored --nocapture`.
#[cfg(unix)]
#[test]
#[ignore = "reads this Mac's real Claude Code session records; prints counts only"]
fn real_session_records_by_structure_only() {
    let Some(numbers) = real_claude_numbers(&SystemProbe) else {
        println!("WP79_REAL no Claude Code profile");
        return;
    };
    println!(
        "WP79_REAL records={} without_proc_start={} odd_records={} incomplete={} open_sessions={} sendable_sessions={} unproven_sessions={} states={:?} tick_ms={}",
        numbers.records,
        numbers.without_proc_start,
        numbers.odd_records,
        numbers.incomplete,
        numbers.open_sessions,
        numbers.sendable_sessions,
        numbers.unproven_sessions,
        numbers.states,
        numbers.tick_ms
    );
}

// --- WP-81: where a finished reply sits, and reading it --------------------

fn assistant_with(at: &str, stop: Option<&str>, content: serde_json::Value) -> Vec<u8> {
    claude_line(serde_json::json!({"type":"assistant","timestamp":at,
        "message":{"role":"assistant","stop_reason":stop,"content":content}}))
}

fn tool_result_with(at: &str, text: &str) -> Vec<u8> {
    claude_line(serde_json::json!({"type":"user","timestamp":at,
        "message":{"role":"user","content":[{"type":"tool_result","tool_use_id":"t1","content":text}]}}))
}

/// A made-up profile folder (canonical, so the inside-the-profile check holds)
/// and a session file in it.
fn profile_file(name: &str) -> (tempfile::TempDir, PathBuf, PathBuf) {
    let profile = tempfile::tempdir().unwrap();
    let root = profile.path().canonicalize().unwrap();
    let path = root.join(name);
    std::fs::write(&path, b"").unwrap();
    (profile, root, path)
}

fn append_line(path: &Path, line: &[u8]) {
    append(path, line);
    append(path, b"\n");
}

/// Read the file forward from `from` the way the reader does.
fn follow_claude(path: &Path, from: u64) -> Track {
    let mut cursor = FileCursor::starting_at(from);
    let mut track = ClaudeTrack::default();
    for (end, line) in cursor.read_new_ending(path).unwrap() {
        track.observe_ending(end, &line, sent_ms(), &expected());
    }
    Track::Claude(cursor, track)
}

fn follow_codex(path: &Path, from: u64) -> Track {
    let mut cursor = FileCursor::starting_at(from);
    let mut track = CodexTrack::after_dispatch(CodexDispatchV1::Clear);
    for (end, line) in cursor.read_new_ending(path).unwrap() {
        track.observe_ending(end, &line, sent_ms(), &expected());
    }
    Track::Codex(cursor, track)
}

const ENDED: &str = "2026-12-04T10:00:30Z";

/// A Claude Code session: a turn before ours, ours (thinking, a tool call
/// and its result, early text, then the reply), and a later turn.
fn claude_session(path: &Path, reply: &str) -> u64 {
    append_line(path, &person("2026-12-04T09:00:00Z"));
    append_line(
        path,
        &assistant_with(
            "2026-12-04T09:00:05Z",
            Some("end_turn"),
            serde_json::json!([{"type":"text","text":"DECOY-BEFORE"}]),
        ),
    );
    let at_send = std::fs::metadata(path).unwrap().len();
    append_line(path, &peer_user("2026-12-04T10:00:05Z", MESSAGE));
    append_line(
        path,
        &assistant_with(
            "2026-12-04T10:00:06Z",
            None,
            serde_json::json!([
            {"type":"thinking","thinking":"DECOY-THINKING","signature":"made-up"},
            {"type":"text","text":"DECOY-EARLY-TEXT"},
            {"type":"tool_use","id":"t1","name":"Bash","input":{"command":"DECOY-TOOL-CALL"}}]),
        ),
    );
    append_line(
        path,
        &tool_result_with("2026-12-04T10:00:10Z", "DECOY-TOOL-RESULT"),
    );
    append_line(
        path,
        &assistant_with(
            "2026-12-04T10:00:20Z",
            None,
            serde_json::json!([
            {"type":"thinking","thinking":"DECOY-THINKING-LATE","signature":"made-up"}]),
        ),
    );
    append_line(
        path,
        &assistant_with(
            ENDED,
            Some("end_turn"),
            serde_json::json!([{"type":"text","text":reply}]),
        ),
    );
    // A later turn: the person's next prompt, and its own answer.
    append_line(path, &person("2026-12-04T10:01:00Z"));
    append_line(
        path,
        &assistant_with(
            "2026-12-04T10:01:30Z",
            Some("end_turn"),
            serde_json::json!([{"type":"text","text":"DECOY-LATER"}]),
        ),
    );
    at_send
}

fn codex_session(path: &Path, reply: &str) -> u64 {
    let response = |at: &str, payload: serde_json::Value| {
        serde_json::json!({"timestamp":at,"type":"response_item","payload":payload})
            .to_string()
            .into_bytes()
    };
    let complete = |at: &str, turn: &str, text: &str| {
        codex_event(
            at,
            serde_json::json!({"type":"task_complete","turn_id":turn,"last_agent_message":text}),
        )
    };
    append_line(path, &started("2026-12-04T09:00:00Z", Some("t0")));
    append_line(
        path,
        &user_message("2026-12-04T09:00:00Z", "An earlier made-up ask."),
    );
    append_line(
        path,
        &complete("2026-12-04T09:00:09Z", "t0", "DECOY-BEFORE"),
    );
    let at_send = std::fs::metadata(path).unwrap().len();
    append_line(path, &started("2026-12-04T10:00:02Z", Some("t1")));
    append_line(path, &user_message("2026-12-04T10:00:02Z", MESSAGE));
    append_line(
        path,
        &codex_event(
            "2026-12-04T10:00:03Z",
            serde_json::json!({"type":"agent_reasoning","text":"DECOY-THINKING"}),
        ),
    );
    append_line(
        path,
        &response(
            "2026-12-04T10:00:04Z",
            serde_json::json!({"type":"function_call_output","call_id":"c1","output":"DECOY-TOOL-RESULT"}),
        ),
    );
    append_line(
        path,
        &codex_event(
            "2026-12-04T10:00:05Z",
            serde_json::json!({"type":"agent_message","message":"DECOY-EARLY-TEXT"}),
        ),
    );
    append_line(path, &complete(ENDED, "t1", reply));
    append_line(path, &started("2026-12-04T10:01:00Z", Some("t2")));
    append_line(
        path,
        &user_message("2026-12-04T10:01:00Z", "A later made-up ask."),
    );
    append_line(path, &complete("2026-12-04T10:01:30Z", "t2", "DECOY-LATER"));
    at_send
}

fn ended_ms() -> i64 {
    timestamp_ms(Some(ENDED)).unwrap()
}

#[test]
fn a_finished_claude_turn_keeps_its_place_and_gives_only_its_last_text() {
    let (_profile, root, path) = profile_file(&format!("{SESSION}.jsonl"));
    let at_send = claude_session(&path, "The made-up check passed.");
    let track = follow_claude(&path, at_send);
    let Track::Claude(_, claude) = &track else {
        unreachable!()
    };
    let step = claude_step(claude, ClaudeOpenV1::NotOpen, 1).unwrap();
    assert_eq!(step.step, NativeProgressStepV1::Finished);
    assert_eq!(step.at, ended_ms());
    let span = track.reply_span(path.to_str().unwrap()).unwrap();
    assert!(span.start > at_send && span.end < std::fs::metadata(&path).unwrap().len());
    let reply = read_reply(&root, &span, "claude_code", step.at).unwrap();
    assert_eq!(reply.text, "The made-up check passed.");
    assert!(!reply.truncated);
    assert_eq!(reply.size_bytes, reply.text.len());
    // The place carries its own ending's time; another time, or a different
    // app's shape: nothing.
    assert_eq!(span.ended_at, Some(step.at));
    let mut moved = span.clone();
    moved.ended_at = Some(step.at + 1);
    assert_eq!(read_reply(&root, &moved, "claude_code", step.at), None);
    assert_eq!(read_reply(&root, &span, "codex", step.at), None);
}

#[test]
fn a_finished_codex_turn_gives_only_its_own_last_agent_message() {
    let (_profile, root, path) = profile_file("rollout-made-up.jsonl");
    let at_send = codex_session(&path, "Made-up Codex reply.");
    let track = follow_codex(&path, at_send);
    let Track::Codex(_, codex) = &track else {
        unreachable!()
    };
    let step = codex_step(codex, false, 1).unwrap();
    assert_eq!(step.step, NativeProgressStepV1::Finished);
    assert_eq!(step.at, ended_ms());
    let span = track.reply_span(path.to_str().unwrap()).unwrap();
    let reply = read_reply(&root, &span, "codex", step.at).unwrap();
    assert_eq!(reply.text, "Made-up Codex reply.");
    assert_eq!(read_reply(&root, &span, "claude_code", step.at), None);
}

#[test]
fn no_decoy_ever_reaches_a_reply() {
    for (runtime, name) in [("claude_code", "claude.jsonl"), ("codex", "codex.jsonl")] {
        let (_profile, root, path) = profile_file(name);
        let (at_send, track) = if runtime == "codex" {
            let at_send = codex_session(&path, "REPLY");
            (at_send, follow_codex(&path, at_send))
        } else {
            let at_send = claude_session(&path, "REPLY");
            (at_send, follow_claude(&path, at_send))
        };
        assert!(at_send > 0);
        let span = track.reply_span(path.to_str().unwrap()).unwrap();
        let reply = read_reply(&root, &span, runtime, ended_ms()).unwrap();
        assert_eq!(reply.text, "REPLY", "{runtime}");
        assert!(!reply.text.contains("DECOY"), "{runtime}");
    }
}

#[test]
fn a_long_reply_is_cut_at_8_kib_on_a_character_boundary() {
    // One byte, then two-byte characters: byte 8192 falls inside one.
    let long = format!("a{}", "é".repeat(5_000));
    assert!(!long.is_char_boundary(MAX_REPLY_BYTES));
    for (runtime, name) in [("claude_code", "claude.jsonl"), ("codex", "codex.jsonl")] {
        let (_profile, root, path) = profile_file(name);
        let track = if runtime == "codex" {
            let at_send = codex_session(&path, &long);
            follow_codex(&path, at_send)
        } else {
            let at_send = claude_session(&path, &long);
            follow_claude(&path, at_send)
        };
        let span = track.reply_span(path.to_str().unwrap()).unwrap();
        let reply = read_reply(&root, &span, runtime, ended_ms()).unwrap();
        assert!(reply.truncated, "{runtime}");
        assert_eq!(reply.size_bytes, long.len(), "{runtime}");
        assert_eq!(reply.text.len(), MAX_REPLY_BYTES - 1, "{runtime}");
        assert!(long.starts_with(&reply.text), "{runtime}");
    }
}

#[test]
fn a_reply_is_read_only_where_the_file_still_shows_that_ending() {
    let (_profile, root, path) = profile_file(&format!("{SESSION}.jsonl"));
    let at_send = claude_session(&path, "REPLY");
    let track = follow_claude(&path, at_send);
    let span = track.reply_span(path.to_str().unwrap()).unwrap();
    assert!(read_reply(&root, &span, "claude_code", ended_ms()).is_some());
    // The span's end is not an ending line.
    let mut moved = span.clone();
    moved.end = span.start + 1;
    assert_eq!(read_reply(&root, &moved, "claude_code", ended_ms()), None);
    // Outside the current profile.
    let elsewhere = tempfile::tempdir().unwrap();
    assert_eq!(
        read_reply(
            &elsewhere.path().canonicalize().unwrap(),
            &span,
            "claude_code",
            ended_ms()
        ),
        None
    );
    // A file now shorter than the span.
    let bytes = std::fs::read(&path).unwrap();
    std::fs::write(&path, &bytes[..usize::try_from(span.end).unwrap() - 1]).unwrap();
    assert_eq!(read_reply(&root, &span, "claude_code", ended_ms()), None);
}

#[test]
fn a_turn_without_its_pick_up_or_ending_line_keeps_no_place() {
    let (_profile, _root, path) = profile_file(&format!("{SESSION}.jsonl"));
    let at_send = claude_session(&path, "REPLY");
    // Folded in without line ends (as tests and old tracks do): no place.
    let mut cursor = FileCursor::starting_at(at_send);
    let mut track = ClaudeTrack::default();
    for line in cursor.read_new(&path).unwrap() {
        track.observe(&line, sent_ms(), &expected());
    }
    assert_eq!(Track::Claude(cursor, track).reply_span("x"), None);
    // Still running: no ending, no place.
    let (_p, _r, running) = profile_file("running.jsonl");
    append_line(&running, &peer_user("2026-12-04T10:00:05Z", MESSAGE));
    append_line(
        &running,
        &tool_result_with("2026-12-04T10:00:10Z", "made-up"),
    );
    assert_eq!(follow_claude(&running, 0).reply_span("x"), None);
}

fn reply_span() -> NativeReplySpanV1 {
    NativeReplySpanV1 {
        session_file: "/private/tmp/made-up.jsonl".into(),
        start: 10,
        end: 99,
        ended_at: None,
    }
}

#[test]
fn only_a_finished_ending_keeps_the_place_of_its_reply() {
    for (step, kept) in [
        (NativeProgressStepV1::Finished, true),
        (NativeProgressStepV1::Failed, false),
        (NativeProgressStepV1::Interrupted, false),
    ] {
        let task = sent_task("awaiting_native", SENT, None);
        let mut memory = memory_with(std::slice::from_ref(&task));
        let saved = super::super::apply_native_update(
            &mut memory,
            &task.task_id,
            NativeUpdateV1 {
                progress: Some(progress(step)),
                end_watch: true,
                reason: None,
                reply: Some(reply_span()),
                joined: false,
            },
            |_| Ok(()),
        )
        .unwrap()
        .unwrap();
        assert!(saved.native_watch.is_none(), "the hash always leaves");
        assert_eq!(saved.native_reply.is_some(), kept, "{step:?}");
    }
    // Not with a step that is not an ending, nor once the watch is over.
    let task = sent_task("awaiting_native", SENT, None);
    let mut memory = memory_with(std::slice::from_ref(&task));
    let working = super::super::apply_native_update(
        &mut memory,
        &task.task_id,
        NativeUpdateV1 {
            progress: Some(progress(NativeProgressStepV1::Working)),
            end_watch: false,
            reason: None,
            reply: Some(reply_span()),
            joined: false,
        },
        |_| Ok(()),
    )
    .unwrap()
    .unwrap();
    assert_eq!(working.native_reply, None);
    let mut ended = sent_task("awaiting_native", SENT, None);
    ended.native_watch = None;
    let mut memory = memory_with(&[ended.clone()]);
    assert!(super::super::apply_native_update(
        &mut memory,
        &ended.task_id,
        NativeUpdateV1 {
            progress: Some(progress(NativeProgressStepV1::Finished)),
            end_watch: true,
            reason: None,
            reply: Some(reply_span()),
            joined: false,
        },
        |_| panic!("nothing is written after the watch"),
    )
    .unwrap()
    .is_none());
}

fn finished_with_reply(ended_at: &str) -> RuntimeTaskProjectionV1 {
    let mut task = sent_task(
        "awaiting_native",
        SENT,
        Some(serde_json::json!({"step":"finished","at":timestamp_ms(Some(ended_at)).unwrap()})),
    );
    task.native_watch = None;
    task.native_reply = Some(reply_span());
    task
}

#[test]
fn a_replys_place_is_dropped_a_day_after_the_ending() {
    let task = finished_with_reply(ENDED);
    assert_eq!(
        kept_reply(&task, at("2026-12-05T10:00:29Z")),
        Some(&reply_span())
    );
    assert!(!reply_is_over(&task, at("2026-12-05T10:00:29Z")));
    assert_eq!(kept_reply(&task, at("2026-12-05T10:00:30Z")), None);
    assert!(reply_is_over(&task, at("2026-12-05T10:00:30Z")));
    // Forgetting saves first, changes nothing else, and happens once.
    let mut memory = memory_with(std::slice::from_ref(&task));
    let mut saved = Vec::new();
    let late = at("2026-12-05T11:00:00Z");
    assert!(
        super::super::apply_forget_reply(&mut memory, &task.task_id, late, |next| {
            saved.push(next.clone());
            Ok(())
        })
        .unwrap()
    );
    let after = &memory.projections[&task.task_id];
    assert_eq!(after.native_reply, None);
    assert_eq!(after.native_progress, task.native_progress);
    assert_eq!(after.updated_at, task.updated_at);
    assert_eq!(saved.len(), 1);
    assert!(
        !super::super::apply_forget_reply(&mut memory, &task.task_id, late, |_| {
            panic!("nothing left to forget")
        })
        .unwrap()
    );
    // Too early: kept. A failed save: kept.
    let mut memory = memory_with(std::slice::from_ref(&task));
    assert!(
        !super::super::apply_forget_reply(&mut memory, &task.task_id, at(ENDED), |_| {
            panic!("not yet")
        })
        .unwrap()
    );
    assert!(
        super::super::apply_forget_reply(&mut memory, &task.task_id, late, |_| {
            Err("disk full".into())
        })
        .is_err()
    );
    assert!(memory.projections[&task.task_id].native_reply.is_some());
}

#[test]
fn a_replys_place_is_saved_in_the_receipt_and_never_sent() {
    let task = finished_with_reply(ENDED);
    let page = serde_json::to_value(&task).unwrap();
    assert!(page.get("nativeReply").is_none());
    assert!(!page.to_string().contains("made-up.jsonl"));
    let saved: serde_json::Value =
        serde_json::from_slice(&super::super::receipt_bytes(&task).unwrap()).unwrap();
    assert_eq!(
        saved["nativeReply"]["sessionFile"],
        "/private/tmp/made-up.jsonl"
    );
    assert_eq!(saved["nativeReply"]["end"], 99);
    let restored: RuntimeTaskProjectionV1 = serde_json::from_value(saved).unwrap();
    assert_eq!(restored.native_reply, task.native_reply);
}

#[test]
fn a_tick_keeps_the_place_with_the_ending_and_drops_an_old_one() {
    let board = Mutex::new(Board::default());
    let mut reader = ReaderState::default();
    let task = sent_task("awaiting_native", SENT, None);
    let mut host = FakeHost::new(vec![task.clone()]);
    host.steps = [Some(progress(NativeProgressStepV1::Finished))].into();
    host.span_on_look = Some((10, 99));
    host.replies_over = vec!["an-older-task".into()];
    let now = at("2026-12-04T10:05:00Z");
    tick_with(&mut host, &mut reader, &board, now, Instant::now());
    assert_eq!(
        host.replies,
        vec![(
            task.task_id.clone(),
            Some(NativeReplySpanV1 {
                session_file: "/private/tmp/made-up.jsonl".into(),
                start: 10,
                end: 99,
                ended_at: None,
            })
        )]
    );
    assert_eq!(host.forgotten, vec!["an-older-task".to_owned()]);
    // Any other step carries no place.
    let mut host = FakeHost::new(vec![task.clone()]);
    let mut reader = ReaderState::default();
    host.steps = [Some(progress(NativeProgressStepV1::Working))].into();
    host.span_on_look = Some((10, 99));
    tick_with(&mut host, &mut reader, &board, now, Instant::now());
    assert_eq!(host.replies, vec![(task.task_id.clone(), None)]);
}

#[test]
fn a_span_longer_than_one_read_is_read_from_its_end() {
    let (_profile, root, path) = profile_file(&format!("{SESSION}.jsonl"));
    append_line(&path, &peer_user("2026-12-04T10:00:05Z", MESSAGE));
    let start = std::fs::metadata(&path).unwrap().len();
    append_line(
        &path,
        &assistant_with(
            "2026-12-04T10:00:06Z",
            None,
            serde_json::json!([{"type":"text","text":"DECOY-EARLY-TEXT"}]),
        ),
    );
    // A tool's answer bigger than one read: the window starts inside it.
    let big = "x".repeat(usize::try_from(MAX_READ_PER_TICK).unwrap() + 512 * 1024);
    append_line(&path, &tool_result_with("2026-12-04T10:00:10Z", &big));
    append_line(
        &path,
        &assistant_with(
            ENDED,
            Some("end_turn"),
            serde_json::json!([{"type":"text","text":"REPLY"}]),
        ),
    );
    let end = std::fs::metadata(&path).unwrap().len();
    assert!(end - start > MAX_READ_PER_TICK);
    let span = NativeReplySpanV1 {
        session_file: path.to_str().unwrap().to_owned(),
        start,
        end,
        ended_at: None,
    };
    let reply = read_reply(&root, &span, "claude_code", ended_ms()).unwrap();
    assert_eq!(reply.text, "REPLY");
    // A span that is empty or backwards reads nothing.
    for (start, end) in [(end, end), (end, start)] {
        let span = NativeReplySpanV1 {
            session_file: path.to_str().unwrap().to_owned(),
            start,
            end,
            ended_at: None,
        };
        assert_eq!(read_reply(&root, &span, "claude_code", ended_ms()), None);
    }
}

#[test]
fn a_proven_ending_without_text_is_an_empty_reply_and_helper_lines_are_not_the_reply() {
    // Claude Code: the ending holds only thinking; a helper agent's text in
    // between is never the session's reply.
    let (_profile, root, path) = profile_file(&format!("{SESSION}.jsonl"));
    append_line(&path, &peer_user("2026-12-04T10:00:05Z", MESSAGE));
    let start = std::fs::metadata(&path).unwrap().len();
    append_line(
        &path,
        &claude_line(
            serde_json::json!({"type":"assistant","timestamp":"2026-12-04T10:00:07Z",
            "isSidechain":true,"message":{"role":"assistant","stop_reason":"end_turn",
            "content":[{"type":"text","text":"DECOY-HELPER"}]}}),
        ),
    );
    append_line(
        &path,
        &assistant_with(
            ENDED,
            Some("end_turn"),
            serde_json::json!([{"type":"thinking","thinking":"DECOY-THINKING","signature":"made-up"}]),
        ),
    );
    let span = NativeReplySpanV1 {
        session_file: path.to_str().unwrap().to_owned(),
        start,
        end: std::fs::metadata(&path).unwrap().len(),
        ended_at: None,
    };
    let reply = read_reply(&root, &span, "claude_code", ended_ms()).unwrap();
    assert_eq!(reply.text, "");
    assert_eq!(reply.size_bytes, 0);
    // Codex: `null` is no text; a missing field claims nothing.
    for (field, expected) in [
        (Some(serde_json::Value::Null), Some(String::new())),
        (None, None),
        (Some(serde_json::json!(7)), None),
    ] {
        let (_profile, root, path) = profile_file("codex.jsonl");
        append_line(&path, &user_message("2026-12-04T10:00:02Z", MESSAGE));
        let start = std::fs::metadata(&path).unwrap().len();
        let mut payload = serde_json::json!({"type":"task_complete","turn_id":"t1"});
        if let Some(field) = field {
            payload["last_agent_message"] = field;
        }
        append_line(&path, &codex_event(ENDED, payload));
        let span = NativeReplySpanV1 {
            session_file: path.to_str().unwrap().to_owned(),
            start,
            end: std::fs::metadata(&path).unwrap().len(),
            ended_at: None,
        };
        assert_eq!(
            read_reply(&root, &span, "codex", ended_ms()).map(|reply| reply.text),
            expected
        );
    }
}

// --- WP-81 R1: a turn another prompt joined has no one reply ----------------

/// Our message, one line inside its turn, then the turn's ending.
fn claude_turn_with(inside: &[u8]) -> (tempfile::TempDir, PathBuf, Track) {
    let (profile, _root, path) = profile_file(&format!("{SESSION}.jsonl"));
    append_line(&path, &peer_user("2026-12-04T10:00:05Z", MESSAGE));
    append_line(&path, inside);
    append_line(
        &path,
        &assistant_with(
            ENDED,
            Some("end_turn"),
            serde_json::json!([{"type":"text","text":"REPLY"}]),
        ),
    );
    let track = follow_claude(&path, 0);
    (profile, path, track)
}

fn claude_finished(track: &Track) -> NativeProgressV1 {
    let Track::Claude(_, claude) = track else {
        unreachable!()
    };
    claude_step(claude, ClaudeOpenV1::NotOpen, 1).unwrap()
}

#[test]
fn a_prompt_that_joined_our_turn_leaves_the_step_and_keeps_no_reply() {
    let unmarked = claude_line(serde_json::json!({"type":"user",
        "timestamp":"2026-12-04T10:00:08Z","message":{"role":"user","content":"made-up"}}));
    for (what, inside) in [
        ("a person's prompt", person("2026-12-04T10:00:08Z")),
        (
            "another peer's send",
            peer_user("2026-12-04T10:00:08Z", "Another made-up message."),
        ),
        ("a user line with no marks", unmarked),
    ] {
        let (_profile, path, track) = claude_turn_with(&inside);
        let step = claude_finished(&track);
        assert_eq!(step.step, NativeProgressStepV1::Finished, "{what}");
        assert_eq!(step.at, ended_ms(), "{what}");
        assert!(track.joined(), "{what}");
        assert_eq!(track.reply_span(path.to_str().unwrap()), None, "{what}");
    }
    // A tool's answer, a task notification, a meta line and a helper's line
    // are not prompts: the reply stays ours.
    let helper = claude_line(serde_json::json!({"type":"user",
        "timestamp":"2026-12-04T10:00:08Z","isSidechain":true,
        "message":{"role":"user","content":"made-up"}}));
    for (what, inside) in [
        (
            "a tool's answer",
            tool_result_with("2026-12-04T10:00:08Z", "made-up"),
        ),
        (
            "a task notification",
            task_notification("2026-12-04T10:00:08Z"),
        ),
        ("a meta line", meta_line("2026-12-04T10:00:08Z")),
        ("a helper's line", helper),
    ] {
        let (_profile, path, track) = claude_turn_with(&inside);
        assert_eq!(claude_finished(&track).step, NativeProgressStepV1::Finished);
        assert!(!track.joined(), "{what}");
        assert!(track.reply_span(path.to_str().unwrap()).is_some(), "{what}");
    }
    // A person's prompt after our ending is the next turn: ours stands.
    let (_profile, _root, path) = profile_file("after.jsonl");
    let at_send = claude_session(&path, "REPLY");
    let track = follow_claude(&path, at_send);
    assert!(!track.joined());
    assert!(track.reply_span(path.to_str().unwrap()).is_some());
}

#[test]
fn a_codex_user_message_inside_our_turn_keeps_no_reply() {
    let (_profile, _root, path) = profile_file("rollout-made-up.jsonl");
    append_line(&path, &started("2026-12-04T10:00:02Z", Some("t1")));
    append_line(&path, &user_message("2026-12-04T10:00:02Z", MESSAGE));
    append_line(
        &path,
        &user_message("2026-12-04T10:00:04Z", "Another made-up ask."),
    );
    append_line(
        &path,
        &codex_event(
            ENDED,
            serde_json::json!({"type":"task_complete","turn_id":"t1","last_agent_message":"REPLY"}),
        ),
    );
    let track = follow_codex(&path, 0);
    let Track::Codex(_, codex) = &track else {
        unreachable!()
    };
    let step = codex_step(codex, false, 1).unwrap();
    assert_eq!(step.step, NativeProgressStepV1::Finished);
    assert!(track.joined());
    assert_eq!(track.reply_span(path.to_str().unwrap()), None);
}

#[test]
fn a_joined_ending_is_saved_without_a_place_and_said_in_the_receipt() {
    let task = sent_task("awaiting_native", SENT, None);
    let mut memory = memory_with(std::slice::from_ref(&task));
    let saved = super::super::apply_native_update(
        &mut memory,
        &task.task_id,
        NativeUpdateV1 {
            progress: Some(progress(NativeProgressStepV1::Finished)),
            end_watch: true,
            reason: None,
            reply: Some(reply_span()),
            joined: true,
        },
        |_| Ok(()),
    )
    .unwrap()
    .unwrap();
    assert_eq!(
        saved.native_progress.map(|progress| progress.step),
        Some(NativeProgressStepV1::Finished)
    );
    assert_eq!(saved.native_reply, None);
    assert!(saved.native_reply_joined);
    let page = serde_json::to_value(&saved).unwrap();
    assert!(page.get("nativeReplyJoined").is_none());
    let receipt: serde_json::Value =
        serde_json::from_slice(&super::super::receipt_bytes(&saved).unwrap()).unwrap();
    assert_eq!(receipt["nativeReplyJoined"], true);
    assert!(receipt.get("nativeReply").is_none());
    let restored: RuntimeTaskProjectionV1 = serde_json::from_value(receipt).unwrap();
    assert!(restored.native_reply_joined);
}

#[test]
fn a_tick_passes_a_joined_turn_on_with_no_place() {
    let board = Mutex::new(Board::default());
    let task = sent_task("awaiting_native", SENT, None);
    let mut host = FakeHost::new(vec![task.clone()]);
    host.steps = [Some(progress(NativeProgressStepV1::Finished))].into();
    host.span_on_look = Some((10, 99));
    host.join_on_look = true;
    let now = at("2026-12-04T10:05:00Z");
    tick_with(
        &mut host,
        &mut ReaderState::default(),
        &board,
        now,
        Instant::now(),
    );
    assert_eq!(host.joined, vec![(task.task_id.clone(), true)]);
    assert_eq!(host.replies, vec![(task.task_id.clone(), None)]);
}

// --- WP-81 R2: a file that shrank or was replaced is not ours any more ------

/// Read on with the same cursor and track, as the next tick would.
fn follow_on(track: &mut Track, path: &Path) {
    let Track::Claude(cursor, claude) = track else {
        unreachable!()
    };
    for (end, line) in cursor.read_new_ending(path).unwrap() {
        claude.observe_ending(end, &line, sent_ms(), &expected());
    }
}

#[test]
fn a_rewritten_file_ends_the_follow_and_an_older_ending_is_never_ours() {
    let older_turn = [
        person("2026-12-04T10:00:06Z"),
        b"\n".to_vec(),
        assistant("2026-12-04T10:00:07Z", "end_turn"),
        b"\n".to_vec(),
    ]
    .concat();
    // Cut shorter in place, holding an older turn's ending.
    let (_profile, _root, path) = profile_file(&format!("{SESSION}.jsonl"));
    append_line(&path, &peer_user("2026-12-04T10:00:05Z", MESSAGE));
    append_line(
        &path,
        &assistant_with(
            "2026-12-04T10:00:06Z",
            None,
            serde_json::json!([{"type":"text","text":"made-up"}]),
        ),
    );
    append_line(&path, &vec![b' '; 4_096]);
    let mut track = follow_claude(&path, 0);
    let before = claude_finished(&track);
    assert_ne!(before.step, NativeProgressStepV1::Finished);
    std::fs::write(&path, &older_turn).unwrap();
    follow_on(&mut track, &path);
    assert!(track.lost_track());
    assert_eq!(
        claude_finished(&track),
        before,
        "the last proven step stays"
    );
    assert_eq!(track.reply_span(path.to_str().unwrap()), None);
    // Replaced by a longer file that even holds our message and an ending.
    let (_profile, _root, path) = profile_file("replaced.jsonl");
    append_line(&path, &peer_user("2026-12-04T10:00:05Z", MESSAGE));
    let mut track = follow_claude(&path, 0);
    let before = claude_finished(&track);
    let replacement = path.with_extension("new");
    let mut longer = [peer_user("2026-12-04T10:00:05Z", MESSAGE), b"\n".to_vec()].concat();
    longer.extend_from_slice(&older_turn);
    std::fs::write(&replacement, &longer).unwrap();
    std::fs::rename(&replacement, &path).unwrap();
    follow_on(&mut track, &path);
    assert!(track.lost_track());
    assert_eq!(claude_finished(&track), before);
    assert_eq!(track.reply_span(path.to_str().unwrap()), None);
}

#[test]
fn a_tick_that_lost_the_file_ends_the_follow_and_keeps_the_step() {
    let board = Mutex::new(Board::default());
    let task = sent_task(
        "awaiting_native",
        SENT,
        Some(serde_json::json!({"step":"working","at":sent_ms() + 1})),
    );
    let mut host = FakeHost::new(vec![task.clone()]);
    host.steps = [Some(progress(NativeProgressStepV1::Finished))].into();
    host.span_on_look = Some((10, 99));
    host.lose_on_look = true;
    let start = Instant::now();
    let now = at("2026-12-04T10:05:00Z");
    tick_with(&mut host, &mut ReaderState::default(), &board, now, start);
    assert_eq!(
        host.records,
        vec![(
            task.task_id.clone(),
            None,
            true,
            Some(NativeFollowEndV1::LostTrack)
        )],
        "no step is claimed and the last one stays; the watch ends saying why"
    );
    assert_eq!(host.replies, vec![(task.task_id.clone(), None)]);
    assert_eq!(
        serde_json::to_value(NativeFollowEndV1::LostTrack).unwrap(),
        "lost_track"
    );
}

#[test]
fn a_lost_codex_file_publishes_no_activity() {
    let (_profile, _root, path) = profile_file("rollout-made-up.jsonl");
    let mut task = sent_task("awaiting_native", SENT, None);
    task.runtime_family = "codex".into();
    // An earlier turn, ended before the send: the dispatch point is clear.
    append_line(&path, &started("2026-12-04T09:00:00Z", Some("t0")));
    append_line(
        &path,
        &codex_event(
            "2026-12-04T09:00:09Z",
            serde_json::json!({"type":"task_complete","turn_id":"t0","last_agent_message":null}),
        ),
    );
    let mut watch = task.native_watch.clone().unwrap();
    watch.session_file_length = std::fs::metadata(&path).unwrap().len();
    let view = readable_view();
    let input = LookV1 {
        task: &task,
        watch: &watch,
        session: session(),
        claude: &view,
        codex_previous: None,
        now_ms: sent_ms() + 5_000,
    };
    append_line(&path, &started("2026-12-04T10:00:02Z", Some("t1")));
    append_line(&path, &user_message("2026-12-04T10:00:02Z", MESSAGE));
    let mut track = Track::Codex(
        FileCursor::starting_at(watch.session_file_length),
        CodexTrack::default(),
    );
    let mut codex_now = HashMap::new();
    assert!(look_at(&path, &input, &mut track, &mut codex_now).is_some());
    assert!(
        codex_now.contains_key(&session()),
        "a followed file is published"
    );
    // Replaced: the stale track says nothing, not even "working".
    let replacement = path.with_extension("new");
    std::fs::write(&replacement, std::fs::read(&path).unwrap().repeat(2)).unwrap();
    std::fs::rename(&replacement, &path).unwrap();
    let mut codex_now = HashMap::new();
    assert_eq!(look_at(&path, &input, &mut track, &mut codex_now), None);
    assert!(track.lost_track());
    assert!(codex_now.is_empty());
}

// --- WP-81 round 3: whose ending, and whose turn ---------------------------

fn absorbed(at: &str) -> Vec<u8> {
    queue(at, "remove", Some("absorbed_mid_turn"), "made-up")
}

#[test]
fn a_queued_prompt_absorbed_into_our_turn_joins_it() {
    let (_profile, path, track) = claude_turn_with(&absorbed("2026-12-04T10:00:08Z"));
    assert_eq!(claude_finished(&track).step, NativeProgressStepV1::Finished);
    assert!(track.joined());
    assert_eq!(track.reply_span(path.to_str().unwrap()), None);
    // Other queue lines inside the turn, and one after our ending, do not.
    for inside in [
        queue("2026-12-04T10:00:08Z", "enqueue", None, "made-up"),
        queue(
            "2026-12-04T10:00:08Z",
            "remove",
            Some("delivered_to_agent"),
            "made-up",
        ),
    ] {
        let (_profile, _path, track) = claude_turn_with(&inside);
        assert!(!track.joined());
    }
    let after = claude_track(&[
        peer_user("2026-12-04T10:00:05Z", MESSAGE),
        assistant(ENDED, "end_turn"),
        absorbed("2026-12-04T10:00:40Z"),
    ]);
    assert!(!after.joined);
}

#[test]
fn our_message_taken_into_a_running_turn_is_joined_from_the_start() {
    let pick_up = || peer_user("2026-12-04T10:00:05Z", MESSAGE);
    let meta = meta_line("2026-12-04T10:00:03Z");
    let helper = claude_line(serde_json::json!({"type":"assistant",
        "timestamp":"2026-12-04T10:00:03Z","isSidechain":true,
        "message":{"role":"assistant","content":[{"type":"text","text":"made-up"}]}}));
    let tool_use = claude_line(serde_json::json!({"type":"assistant",
        "timestamp":"2026-12-04T10:00:03Z","message":{"role":"assistant",
        "stop_reason":"tool_use","content":[{"type":"tool_use","id":"t1","name":"Bash","input":{}}]}}));
    for (what, before, joined) in [
        (
            "a tool's answer",
            vec![tool_result("2026-12-04T10:00:03Z")],
            true,
        ),
        ("a tool call", vec![tool_use.clone()], true),
        (
            "a person's prompt",
            vec![person("2026-12-04T10:00:03Z")],
            true,
        ),
        (
            "an absorbed queue line",
            vec![absorbed("2026-12-04T10:00:03Z")],
            true,
        ),
        (
            "a task notification",
            vec![task_notification("2026-12-04T10:00:03Z")],
            true,
        ),
        (
            "an ending",
            vec![
                tool_use.clone(),
                assistant("2026-12-04T10:00:04Z", "end_turn"),
            ],
            false,
        ),
        (
            "an interrupt",
            vec![tool_use.clone(), interrupt("2026-12-04T10:00:04Z")],
            false,
        ),
        (
            "an error reply",
            vec![tool_use.clone(), error_reply("2026-12-04T10:00:04Z", true)],
            false,
        ),
        ("nothing", vec![], false),
        ("a meta line", vec![meta.clone()], false),
        ("a helper's line", vec![helper.clone()], false),
        (
            "meta and helper lines after a tool call",
            vec![tool_use.clone(), meta.clone(), helper.clone()],
            true,
        ),
        (
            "meta and helper lines after an ending",
            vec![
                assistant("2026-12-04T10:00:02Z", "end_turn"),
                meta.clone(),
                helper.clone(),
            ],
            false,
        ),
    ] {
        let mut lines = before;
        lines.push(pick_up());
        lines.push(assistant(ENDED, "end_turn"));
        let track = claude_track(&lines);
        assert_eq!(track.joined, joined, "{what}");
        // The step follows either way.
        assert_eq!(
            claude_step(&track, ClaudeOpenV1::NotOpen, 1).map(|step| step.step),
            Some(NativeProgressStepV1::Finished),
            "{what}"
        );
    }
}

#[test]
fn the_file_sent_into_is_the_only_one_followed() {
    let directory = tempfile::tempdir().unwrap();
    let path = directory.path().join("session.jsonl");
    std::fs::write(&path, b"").unwrap();
    append_line(&path, &bookkeeping());
    let watch = |identity| NativeWatchV1 {
        message_sha256: expected(),
        session_file: path.to_string_lossy().into_owned(),
        session_file_length: 0,
        session_file_identity: identity,
    };
    // The file recorded at the send is read.
    let sent_into = NativeFileIdentityV1::of(&path).unwrap();
    let mut cursor = FileCursor::following(&watch(Some(sent_into)));
    assert_eq!(cursor.read_new(&path).unwrap(), vec![bookkeeping()]);
    // Another file at that path before the first read (or while the app
    // was closed) is never read.
    let other = directory.path().join("other.jsonl");
    std::fs::write(&other, b"").unwrap();
    let other_identity = NativeFileIdentityV1::of(&other).unwrap();
    assert_ne!(other_identity, sent_into);
    let mut cursor = FileCursor::following(&watch(Some(other_identity)));
    assert!(cursor.read_new(&path).unwrap().is_empty());
    assert!(cursor.lost());
    // A receipt from before has no identity: it loads and is read as before.
    let old: NativeWatchV1 = serde_json::from_value(serde_json::json!({
        "messageSha256": expected(),
        "sessionFile": path.to_string_lossy(),
        "sessionFileLength": 0,
    }))
    .unwrap();
    assert_eq!(old.session_file_identity, None);
    assert!(serde_json::to_value(&old)
        .unwrap()
        .get("sessionFileIdentity")
        .is_none());
    let mut cursor = FileCursor::following(&old);
    assert_eq!(cursor.read_new(&path).unwrap(), vec![bookkeeping()]);
    assert!(!cursor.lost());
    // The identity is saved with the watch, in the receipt only.
    let saved = serde_json::to_value(watch(Some(sent_into))).unwrap();
    assert_eq!(saved["sessionFileIdentity"]["ino"], sent_into.ino);
}

const LATER_END: &str = "2026-12-04T10:00:50Z";

fn ending_with(at: &str, text: &str) -> Vec<u8> {
    assistant_with(
        at,
        Some("end_turn"),
        serde_json::json!([{"type":"text","text":text}]),
    )
}

/// Our turn ends at `ENDED` with "REPLY"; then `after`, in one batch or two.
fn first_ending_then(after: &[Vec<u8>], batches: usize) -> (tempfile::TempDir, PathBuf, Track) {
    let (profile, _root, path) = profile_file(&format!("{SESSION}.jsonl"));
    append_line(&path, &peer_user("2026-12-04T10:00:05Z", MESSAGE));
    append_line(&path, &ending_with(ENDED, "REPLY"));
    if batches == 1 {
        for line in after {
            append_line(&path, line);
        }
    }
    let mut track = follow_claude(&path, 0);
    if batches == 2 {
        for line in after {
            append_line(&path, line);
        }
        follow_on(&mut track, &path);
    }
    (profile, path, track)
}

#[test]
fn the_reply_is_our_first_endings_text_whatever_the_step_does_after() {
    // On the track the step is the same in one batch or two; in the app the
    // first tick that sees our ending writes Finished and ends the watch, so
    // a later ending is only ever seen when both come in one read. That is
    // the base's own behaviour and is left as it is.
    let later = [
        task_notification("2026-12-04T10:00:40Z"),
        ending_with(LATER_END, "DECOY-LATER"),
    ];
    let joined_later = [
        task_notification("2026-12-04T10:00:40Z"),
        person("2026-12-04T10:00:45Z"),
        ending_with(LATER_END, "DECOY-LATER"),
    ];
    for after in [&later[..], &joined_later[..]] {
        let mut spans = Vec::new();
        for batches in [1, 2] {
            let (profile, path, track) = first_ending_then(after, batches);
            let root = profile.path().canonicalize().unwrap();
            let step = claude_finished(&track);
            assert_eq!(step.step, NativeProgressStepV1::Finished);
            assert_eq!(step.at, timestamp_ms(Some(LATER_END)).unwrap());
            assert!(!track.joined(), "a prompt after our ending never joins");
            let span = track.reply_span(path.to_str().unwrap()).unwrap();
            assert_eq!(span.ended_at, Some(ended_ms()));
            let reply = read_reply(&root, &span, "claude_code", step.at).unwrap();
            assert_eq!(reply.text, "REPLY", "{batches}");
            spans.push((span.start, span.end, span.ended_at));
        }
        assert_eq!(spans[0], spans[1]);
    }
    // A later error still carries the step to Failed, as on the base; only
    // a Finished step keeps a place (`only_a_finished_ending_keeps_…`).
    let (_profile, _path, track) = first_ending_then(
        &[
            task_notification("2026-12-04T10:00:40Z"),
            error_reply("2026-12-04T10:00:41Z", true),
        ],
        1,
    );
    assert_eq!(claude_finished(&track).step, NativeProgressStepV1::Failed);
    // An interrupt as our first ending: no place, whatever ends later.
    let (_profile, _root, path) = profile_file("interrupted.jsonl");
    append_line(&path, &peer_user("2026-12-04T10:00:05Z", MESSAGE));
    append_line(&path, &interrupt("2026-12-04T10:00:20Z"));
    append_line(&path, &task_notification("2026-12-04T10:00:40Z"));
    append_line(&path, &ending_with(LATER_END, "DECOY-LATER"));
    assert_eq!(follow_claude(&path, 0).reply_span("x"), None);
}

#[test]
fn a_kept_place_is_checked_against_its_own_ending_or_the_steps_time() {
    let (profile, path, track) = first_ending_then(
        &[
            task_notification("2026-12-04T10:00:40Z"),
            ending_with(LATER_END, "DECOY-LATER"),
        ],
        1,
    );
    let root = profile.path().canonicalize().unwrap();
    let span = track.reply_span(path.to_str().unwrap()).unwrap();
    let later_ms = timestamp_ms(Some(LATER_END)).unwrap();
    assert!(read_reply(&root, &span, "claude_code", later_ms).is_some());
    // A place kept before its own time was recorded: the step's time, as then.
    let mut old = span.clone();
    old.ended_at = None;
    assert!(read_reply(&root, &old, "claude_code", ended_ms()).is_some());
    assert_eq!(read_reply(&root, &old, "claude_code", later_ms), None);
    // Its own time must still be the ending line's.
    let mut wrong = span;
    wrong.ended_at = Some(later_ms);
    assert_eq!(read_reply(&root, &wrong, "claude_code", later_ms), None);
    // An old receipt's place loads, and saves without the new field.
    let loaded: NativeReplySpanV1 = serde_json::from_value(serde_json::json!({
        "sessionFile": path.to_string_lossy(), "start": old.start, "end": old.end,
    }))
    .unwrap();
    assert_eq!(loaded, old);
    assert!(serde_json::to_value(&loaded)
        .unwrap()
        .get("endedAt")
        .is_none());
    let mut task = finished_with_reply(ENDED);
    task.native_reply = Some(old);
    let receipt: serde_json::Value =
        serde_json::from_slice(&super::super::receipt_bytes(&task).unwrap()).unwrap();
    let restored: RuntimeTaskProjectionV1 = serde_json::from_value(receipt).unwrap();
    assert_eq!(restored.native_reply, task.native_reply);
}

/// A Codex rollout: `before`, then our message, then our turn's end.
fn codex_with(before: &[Vec<u8>]) -> Track {
    let (_profile, _root, path) = profile_file("rollout-made-up.jsonl");
    for line in before {
        append_line(&path, line);
    }
    append_line(&path, &user_message("2026-12-04T10:00:05Z", MESSAGE));
    append_line(
        &path,
        &codex_event(
            ENDED,
            serde_json::json!({"type":"task_complete","turn_id":"t1","last_agent_message":"REPLY"}),
        ),
    );
    follow_codex(&path, 0)
}

#[test]
fn our_codex_message_landing_in_a_turn_already_at_work_is_joined() {
    let open = || started("2026-12-04T10:00:02Z", Some("t1"));
    let complete_t0 = codex_event(
        "2026-12-04T10:00:01Z",
        serde_json::json!({"type":"task_complete","turn_id":"t0","last_agent_message":null}),
    );
    let echo = serde_json::json!({"timestamp":"2026-12-04T10:00:05Z","type":"response_item",
        "payload":{"type":"message","role":"user","content":[{"type":"input_text","text":MESSAGE}]}})
    .to_string()
    .into_bytes();
    let tokens = codex_event(
        "2026-12-04T10:00:03Z",
        serde_json::json!({"type":"token_count","info":null}),
    );
    let agent = codex_event(
        "2026-12-04T10:00:03Z",
        serde_json::json!({"type":"agent_message","message":"made-up"}),
    );
    let unknown = serde_json::json!({"timestamp":"2026-12-04T10:00:03Z","type":"made_up_kind"})
        .to_string()
        .into_bytes();
    for (what, before, joined) in [
        (
            "another prompt opened it",
            vec![
                open(),
                user_message("2026-12-04T10:00:03Z", "Another made-up ask."),
            ],
            true,
        ),
        ("it was already answering", vec![open(), agent], true),
        ("a line of a shape never seen", vec![open(), unknown], true),
        (
            "the previous turn ended before our line",
            vec![
                started("2026-12-04T10:00:00Z", Some("t0")),
                user_message("2026-12-04T10:00:00Z", "An earlier made-up ask."),
                complete_t0,
                open(),
            ],
            false,
        ),
        ("only its own start", vec![open()], false),
        (
            "bookkeeping and our own echo",
            vec![open(), tokens, echo],
            false,
        ),
    ] {
        let track = codex_with(&before);
        let Track::Codex(_, codex) = &track else {
            unreachable!()
        };
        assert_eq!(track.joined(), joined, "{what}");
        assert_eq!(
            codex_step(codex, false, 1).map(|step| step.step),
            Some(NativeProgressStepV1::Finished),
            "{what}: the step still follows"
        );
        assert_eq!(
            track.reply_span("x").is_none(),
            joined,
            "{what}: no place when joined"
        );
    }
}

// --- WP-81 (d): a turn already running when the message was sent ----------

fn tool_use_line(at: &str) -> Vec<u8> {
    claude_line(serde_json::json!({"type":"assistant","timestamp":at,
        "message":{"role":"assistant","stop_reason":"tool_use",
        "content":[{"type":"tool_use","id":"t1","name":"Bash","input":{}}]}}))
}

/// `before` is in the file at the send; `after` comes once it was sent. The
/// track is built and looked at the way the reader does.
fn claude_look(before: &[Vec<u8>], after: &[Vec<u8>]) -> Track {
    let (_profile, _root, path) = profile_file(&format!("{SESSION}.jsonl"));
    for line in before {
        append_line(&path, line);
    }
    let task = sent_task("awaiting_native", SENT, None);
    let mut watch = task.native_watch.clone().unwrap();
    watch.session_file_length = std::fs::metadata(&path).unwrap().len();
    for line in after {
        append_line(&path, line);
    }
    let view = readable_view();
    let input = LookV1 {
        task: &task,
        watch: &watch,
        session: session(),
        claude: &view,
        codex_previous: None,
        now_ms: sent_ms() + 60_000,
    };
    let mut track = Track::Claude(FileCursor::following(&watch), ClaudeTrack::default());
    look_at(&path, &input, &mut track, &mut HashMap::new());
    track
}

#[test]
fn a_turn_running_when_the_message_was_sent_is_seen_by_looking_back() {
    let ours = || {
        vec![
            peer_user("2026-12-04T10:00:05Z", MESSAGE),
            tool_result("2026-12-04T10:00:06Z"),
            assistant(ENDED, "end_turn"),
        ]
    };
    let ours_only = || {
        vec![
            peer_user("2026-12-04T10:00:05Z", MESSAGE),
            assistant(ENDED, "end_turn"),
        ]
    };
    let earlier = "2026-12-04T09:59:00Z";
    for (what, before, after, joined) in [
        ("a tool call", vec![tool_use_line(earlier)], ours(), true),
        (
            "a tool's answer",
            vec![tool_use_line(earlier), tool_result(earlier)],
            ours_only(),
            true,
        ),
        (
            "an ending",
            vec![
                tool_use_line(earlier),
                tool_result(earlier),
                assistant(earlier, "end_turn"),
            ],
            ours_only(),
            false,
        ),
        (
            "an error reply",
            vec![tool_use_line(earlier), error_reply(earlier, true)],
            ours_only(),
            false,
        ),
        (
            "an ending, then only helper and meta lines",
            vec![
                assistant(earlier, "end_turn"),
                meta_line(earlier),
                stop_hook(earlier),
            ],
            ours_only(),
            false,
        ),
        ("an empty file", vec![], ours_only(), false),
    ] {
        let track = claude_look(&before, &after);
        assert_eq!(track.joined(), joined, "{what}");
        let Track::Claude(_, claude) = &track else {
            unreachable!()
        };
        assert_eq!(
            claude_step(claude, ClaudeOpenV1::NotOpen, 1).map(|step| step.step),
            Some(NativeProgressStepV1::Finished),
            "{what}: the step still follows"
        );
    }
}

#[test]
fn looking_back_says_running_whenever_it_cannot_tell() {
    let (_profile, _root, path) = profile_file("look-back.jsonl");
    // An ending, then more than the look-back of lines that say nothing.
    append_line(&path, &assistant("2026-12-04T09:00:00Z", "end_turn"));
    let quiet = stop_hook("2026-12-04T09:00:01Z");
    while std::fs::metadata(&path).unwrap().len() < CLAUDE_LOOK_BACK + 64 * 1024 {
        append_line(&path, &quiet);
    }
    let len = std::fs::metadata(&path).unwrap().len();
    assert!(claude_running_at(&path, len, &expected()), "ran out");
    // The same ending within reach says not running.
    let (_p, _r, short) = profile_file("short.jsonl");
    append_line(&short, &assistant("2026-12-04T09:00:00Z", "end_turn"));
    append_line(&short, &quiet);
    let short_len = std::fs::metadata(&short).unwrap().len();
    assert!(!claude_running_at(&short, short_len, &expected()));
    // Mid-line, or past the end of the file: running.
    assert!(claude_running_at(&short, short_len - 3, &expected()));
    assert!(claude_running_at(&short, short_len + 10, &expected()));
    // One line longer than the look-back: running.
    let (_p2, _r2, long) = profile_file("long.jsonl");
    append_line(&long, &assistant("2026-12-04T09:00:00Z", "end_turn"));
    append_line(
        &long,
        &claude_line(serde_json::json!({"type":"system","pad":"x".repeat(1_200_000)})),
    );
    let long_len = std::fs::metadata(&long).unwrap().len();
    assert!(claude_running_at(&long, long_len, &expected()));
    // The start of the file with nothing that says: not running.
    let (_p3, _r3, quiet_file) = profile_file("quiet.jsonl");
    append_line(&quiet_file, &quiet);
    let quiet_len = std::fs::metadata(&quiet_file).unwrap().len();
    assert!(!claude_running_at(&quiet_file, quiet_len, &expected()));
}

/// WP-84: a sent message's ending note reads the check with the check's own
/// reader, so its request carries the tool's answer byte for byte (same
/// fixture, same state), the send's summary, the notice and the ending time,
/// and nothing of a conversation, memory or persona.
#[test]
fn an_ending_note_carries_exactly_what_the_check_answers() {
    let marker = "PRIVATE-REPLY-MARKER: the made-up check passed. **Bold** and λ.";
    let (_profile, root, path) = profile_file(&format!("{SESSION}.jsonl"));
    let at_send = claude_session(&path, marker);
    let track = follow_claude(&path, at_send);
    let Track::Claude(_, claude) = &track else {
        unreachable!()
    };
    let step = claude_step(claude, ClaudeOpenV1::NotOpen, 1).unwrap();
    let mut task = sent_task("awaiting_native", SENT, None);
    task.native_progress = Some(step);
    task.native_watch = None;
    task.native_reply = track.reply_span(path.to_str().unwrap());
    task.origin_relay_ref =
        Some(luca_protocol::Sha256Ref::parse(format!("sha256:{}", "33".repeat(32))).unwrap());
    task.target_label = Some("Made-up session".into());
    let now = at("2026-12-04T10:05:00Z");
    let tool: serde_json::Value = serde_json::from_str(
        &serde_json::to_string(&super::super::session_check::answer_with(
            &task,
            now,
            || Some(root.clone()),
        ))
        .unwrap(),
    )
    .unwrap();
    assert_eq!(tool["state"], "finished");
    assert_eq!(tool["reply_untrusted"]["text"], marker);
    let ending = super::super::ending::ending_from_answer(
        &super::super::session_check::answer_with(&task, now, || Some(root.clone())),
    )
    .unwrap();
    let claim = crate::luca::runtime_task_delivery::RuntimeTaskSynthesisClaimV1 {
        delivery_id: luca_protocol::OpaqueId::parse(format!("task-result:{}", "ab".repeat(32)))
            .unwrap(),
        task_id: luca_protocol::OpaqueId::parse("made-up-task").unwrap(),
        owner_pubkey: luca_protocol::Hex64::parse("11".repeat(32)).unwrap(),
        resident_pubkey: luca_protocol::Hex64::parse("22".repeat(32)).unwrap(),
        conversation_id: luca_protocol::OpaqueId::parse("made-up").unwrap(),
        origin_relay_ref: luca_protocol::Sha256Ref::parse(format!("sha256:{}", "33".repeat(32)))
            .unwrap(),
        origin_community_id: luca_protocol::OpaqueId::parse(format!(
            "community:{}",
            "33".repeat(32)
        ))
        .unwrap(),
        input_sha256: luca_protocol::Sha256Ref::parse(format!("sha256:{}", "44".repeat(32)))
            .unwrap(),
        result_sha256: luca_protocol::Sha256Ref::parse(format!("sha256:{}", "55".repeat(32)))
            .unwrap(),
        binding_ref: luca_protocol::Sha256Ref::parse(format!("sha256:{}", "66".repeat(32)))
            .unwrap(),
        session_epoch: 7,
        synthesis_attempt: 1,
        lease_deadline_unix_ms: 9_000,
    };
    let request =
        super::super::ending::request_for(&claim, &task, ending, 4_000_000_000_000).unwrap();
    let carried = request.sent_message_ending.as_ref().unwrap();
    let reply = carried.reply_untrusted.as_ref().unwrap();
    assert_eq!(
        reply.text.as_bytes(),
        tool["reply_untrusted"]["text"].as_str().unwrap().as_bytes()
    );
    assert_eq!(
        serde_json::json!(reply.truncated),
        tool["reply_untrusted"]["truncated"]
    );
    assert_eq!(
        serde_json::json!(reply.size_bytes),
        tool["reply_untrusted"]["size_bytes"]
    );
    assert_eq!(serde_json::json!(carried.state), tool["state"]);
    assert_eq!(
        serde_json::json!(carried.session_label),
        tool["session_label"]
    );
    assert_eq!(serde_json::json!(carried.ended_at_unix_ms), tool["at"]);
    assert_eq!(serde_json::json!(carried.notice), tool["notice"]);
    assert_eq!(request.summary, task.summary);
    assert!(request.result_excerpt.is_empty());
    // The whole request: the lane's own fields and the check's answer, no more.
    let wire = serde_json::to_value(&request).unwrap();
    let mut keys = wire
        .as_object()
        .unwrap()
        .keys()
        .cloned()
        .collect::<Vec<_>>();
    keys.sort();
    assert_eq!(
        keys,
        [
            "binding_ref",
            "conversation_id",
            "deadline_unix_ms",
            "delivery_id",
            "max_draft_bytes",
            "owner_pubkey",
            "protocol",
            "resident_pubkey",
            "result_excerpt",
            "result_is_excerpt",
            "result_sha256",
            "result_total_bytes",
            "runtime_family",
            "sent_message_ending",
            "summary",
            "task_id",
        ]
    );
    let mut ending_keys = wire["sent_message_ending"]
        .as_object()
        .unwrap()
        .keys()
        .cloned()
        .collect::<Vec<_>>();
    ending_keys.sort();
    assert_eq!(
        ending_keys,
        [
            "ended_at_unix_ms",
            "notice",
            "reply_untrusted",
            "session_label",
            "state"
        ]
    );
    // A short complete reply is quoted, title as plain text.
    assert_eq!(
        request.fixed_draft(step.at as u64 + 60_000).unwrap(),
        Some(format!(
            "**Claude Code finished in \u{201c}Made\u{2060}\\-\u{2060}up session\u{201d}:**\n\n{marker}"
        ))
    );
}
