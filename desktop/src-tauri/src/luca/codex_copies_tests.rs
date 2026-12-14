//! Synthetic Codex profiles in temp folders only; never a real `~/.codex`.
use std::{
    collections::HashSet,
    fs,
    path::{Path, PathBuf},
    time::{Duration, Instant},
};

use tempfile::{tempdir, TempDir};

use super::*;

/// What a test does to the record in the middle of a read.
type ReadHook = Box<dyn FnMut(&Path)>;

thread_local! {
    /// The Codex home this test's reads treat as the one hand-offs read.
    static CODEX_HOME_FOR_THIS_TEST: std::cell::RefCell<Option<PathBuf>> =
        const { std::cell::RefCell::new(None) };
    /// A test's chance to change the record while it is being read.
    static WHILE_READING: std::cell::RefCell<Option<ReadHook>> =
        std::cell::RefCell::new(None);
}

thread_local! {
    /// The app data folder awareness reads Polyphonic's ledger from, in tests
    /// (there is no app to ask).
    static APP_DATA_FOR_THIS_TEST: std::cell::RefCell<Option<PathBuf>> =
        const { std::cell::RefCell::new(None) };
}

/// Called by awareness, in tests only: the app data folder this test named.
pub(crate) fn app_data_for_this_test() -> Option<PathBuf> {
    APP_DATA_FOR_THIS_TEST.with(|folder| folder.borrow().clone())
}

/// Run `body` with `folder` as the app's data folder, on this thread only.
pub(crate) fn with_app_data<T>(folder: &Path, body: impl FnOnce() -> T) -> T {
    APP_DATA_FOR_THIS_TEST.with(|cell| *cell.borrow_mut() = Some(folder.to_path_buf()));
    let result = body();
    APP_DATA_FOR_THIS_TEST.with(|cell| *cell.borrow_mut() = None);
    result
}

/// Called by the reader, in tests only: the home this test named, if any.
pub(super) fn codex_home_for_this_test() -> Option<PathBuf> {
    CODEX_HOME_FOR_THIS_TEST.with(|home| home.borrow().clone())
}

/// Called by the reader, in tests only, after the bytes are read.
pub(super) fn while_reading(path: &Path) {
    WHILE_READING.with(|hook| {
        if let Some(hook) = hook.borrow_mut().as_mut() {
            hook(path);
        }
    });
}

/// Run `body` with `home` as the Codex home hand-offs read, on this thread only.
pub(crate) fn with_codex_home<T>(home: &Path, body: impl FnOnce() -> T) -> T {
    CODEX_HOME_FOR_THIS_TEST.with(|cell| *cell.borrow_mut() = Some(home.to_path_buf()));
    let result = body();
    CODEX_HOME_FOR_THIS_TEST.with(|cell| *cell.borrow_mut() = None);
    result
}

/// A copy's id, as Codex writes it.
pub(crate) const COPY_ID: &str = "11111111-2222-4333-8444-555555555555";
/// A chat made in Codex itself.
pub(crate) const REAL_ID: &str = "66666666-7777-4888-8999-aaaaaaaaaaaa";

/// A throwaway Codex profile: a Codex home holding Codex's record, and the
/// canonical folder its chats are really in.
pub(crate) struct SyntheticCodexProfile {
    _folders: Vec<TempDir>,
    /// The Codex home, where Codex writes its record.
    pub(crate) home: PathBuf,
    /// The canonical folder the chats are in: `<home>/sessions`, or where a
    /// linked `sessions` points.
    pub(crate) sessions: PathBuf,
}

impl SyntheticCodexProfile {
    /// `<home>/sessions` as a real folder.
    pub(crate) fn new() -> Self {
        let folder = tempdir().unwrap();
        let home = folder.path().canonicalize().unwrap();
        let sessions = home.join("sessions");
        fs::create_dir_all(&sessions).unwrap();
        Self {
            _folders: vec![folder],
            home,
            sessions,
        }
    }

    /// `<home>/sessions` as a link to a folder elsewhere named `target_name`.
    #[cfg(unix)]
    pub(crate) fn linked(target_name: &str) -> Self {
        let home_folder = tempdir().unwrap();
        let elsewhere = tempdir().unwrap();
        let home = home_folder.path().canonicalize().unwrap();
        let target = elsewhere.path().canonicalize().unwrap().join(target_name);
        fs::create_dir_all(&target).unwrap();
        std::os::unix::fs::symlink(&target, home.join("sessions")).unwrap();
        Self {
            _folders: vec![home_folder, elsewhere],
            home,
            sessions: target.canonicalize().unwrap(),
        }
    }

    /// Every layout a Codex home may have: a real `sessions` folder, a link to
    /// a folder with another name, and a link to a `sessions` folder elsewhere.
    pub(crate) fn every_layout() -> Vec<(&'static str, Self)> {
        let mut layouts = vec![("real sessions folder", Self::new())];
        #[cfg(unix)]
        layouts.extend([
            ("linked to another name", Self::linked("rollouts")),
            ("linked to sessions elsewhere", Self::linked("sessions")),
        ]);
        layouts
    }

    /// Run `body` with this profile's home as the Codex home hand-offs read.
    pub(crate) fn as_codex_home<T>(&self, body: impl FnOnce() -> T) -> T {
        with_codex_home(&self.home, body)
    }

    pub(crate) fn record_path(&self) -> PathBuf {
        self.home.join(RECORD_FILE_NAME)
    }

    /// Write Codex's import record, shaped as Codex writes it, listing `ids`.
    pub(crate) fn record_copies(&self, ids: &[&str]) {
        fs::write(self.record_path(), record_json(ids)).unwrap();
    }

    /// A large record with only the field Polyphonic reads, for limit tests.
    pub(crate) fn record_many(&self, ids: &[String]) {
        let records = ids
            .iter()
            .map(|id| serde_json::json!({ "imported_thread_id": id }))
            .collect::<Vec<_>>();
        fs::write(
            self.record_path(),
            serde_json::json!({ "records": records }).to_string(),
        )
        .unwrap();
    }

    pub(crate) fn write_record_bytes(&self, bytes: &[u8]) {
        fs::write(self.record_path(), bytes).unwrap();
    }

    /// A chat made by the Codex app, with one visible message from the person.
    /// Returns its locator, relative to `sessions`.
    pub(crate) fn write_chat(&self, id: &str, text: &str) -> String {
        write_chat_in(&self.sessions, &self.home, id, text)
    }
}

fn write_chat_in(sessions: &Path, cwd: &Path, id: &str, text: &str) -> String {
    let locator = format!("2026/12/13/rollout-2026-12-13T20-00-00-{id}.jsonl");
    let path = sessions.join(&locator);
    fs::create_dir_all(path.parent().unwrap()).unwrap();
    let rows = [
        serde_json::json!({"type": "session_meta", "payload": {
            "id": id, "cwd": cwd, "source": "vscode", "originator": "Codex Desktop"}}),
        serde_json::json!({"type": "event_msg", "payload": {
            "type": "user_message", "message": text}}),
    ];
    let body = rows
        .iter()
        .map(|row| format!("{row}\n"))
        .collect::<String>();
    fs::write(path, body).unwrap();
    locator
}

/// `count` distinct synthetic copy ids, none equal to `COPY_ID` or `REAL_ID`.
pub(crate) fn many_ids(count: usize) -> Vec<String> {
    (0..count as u128)
        .map(|index| Uuid::from_u128(0x2000_0000_0000_4000_8000_0000_0000_0000 + index).to_string())
        .collect()
}

/// Codex's import record, with every field Codex writes and an unknown one.
pub(crate) fn record_json(ids: &[&str]) -> String {
    let records = ids
        .iter()
        .enumerate()
        .map(|(index, id)| {
            serde_json::json!({
                "source_path": format!("/synthetic/.claude/projects/p/{index}.jsonl"),
                "content_sha256": "0".repeat(64),
                "imported_thread_id": id,
                "imported_at": 1_765_000_000_000_u64 + index as u64,
                "source_modified_at": 1_765_000_000_000_u64,
                "connector_names": [],
                "title": format!("Synthetic copy {index}"),
                "a_field_codex_adds_later": true,
            })
        })
        .collect::<Vec<_>>();
    serde_json::json!({"records": records, "detected_connector_records": []}).to_string()
}

fn soon() -> Instant {
    Instant::now() + Duration::from_secs(2)
}

fn ids(values: &[&str]) -> HashSet<String> {
    values.iter().map(|value| (*value).to_owned()).collect()
}

#[test]
fn no_record_means_no_copies() {
    let profile = SyntheticCodexProfile::new();
    assert!(copy_ids(&profile.sessions, soon()).unwrap().is_empty());
    let mut excluded = ids(&[REAL_ID]);
    join_copies(&mut excluded, "codex", &profile.sessions, soon()).unwrap();
    assert_eq!(excluded, ids(&[REAL_ID]));
}

#[test]
fn reads_copy_ids_in_the_exclusion_form() {
    let profile = SyntheticCodexProfile::new();
    let upper = COPY_ID.to_ascii_uppercase();
    let simple = REAL_ID.replace('-', "");
    profile.record_copies(&[&upper, &simple]);
    assert_eq!(
        *copy_ids(&profile.sessions, soon()).unwrap(),
        ids(&[COPY_ID, REAL_ID])
    );
}

#[test]
fn only_codex_joins_and_only_beside_a_sessions_folder() {
    let profile = SyntheticCodexProfile::new();
    profile.record_copies(&[COPY_ID]);
    let mut claude = HashSet::new();
    join_copies(&mut claude, "claude_code", &profile.sessions, soon()).unwrap();
    assert!(claude.is_empty());
    let mut best_effort = HashSet::new();
    join_copies_best_effort(
        &mut best_effort,
        ConnectedBrainSourceKindV1::ClaudeHistory,
        &profile.sessions,
    );
    assert!(best_effort.is_empty());
    join_copies_best_effort(
        &mut best_effort,
        ConnectedBrainSourceKindV1::CodexHistory,
        &profile.sessions,
    );
    assert_eq!(best_effort, ids(&[COPY_ID]));
    // The record sits beside `sessions`; another folder there has none.
    let other = profile.sessions.parent().unwrap().join("archived_sessions");
    fs::create_dir_all(&other).unwrap();
    assert!(copy_ids(&other, soon()).unwrap().is_empty());
}

#[test]
fn a_record_that_cannot_be_read_safely_is_refused() {
    let profile = SyntheticCodexProfile::new();
    let entry = |id: serde_json::Value| {
        serde_json::json!({"records": [{"imported_thread_id": id, "title": "t"}]}).to_string()
    };
    let cases: Vec<(&str, Vec<u8>)> = vec![
        ("not JSON", b"{\"records\": [".to_vec()),
        (
            "no records",
            br#"{"detected_connector_records": []}"#.to_vec(),
        ),
        ("records not an array", br#"{"records": {}}"#.to_vec()),
        ("records null", br#"{"records": null}"#.to_vec()),
        ("not an object", br#"[]"#.to_vec()),
        ("number id", entry(serde_json::json!(7)).into_bytes()),
        (
            "not a UUID",
            entry(serde_json::json!("not-a-uuid")).into_bytes(),
        ),
        ("one bad among good", {
            let mut good =
                serde_json::from_str::<serde_json::Value>(&record_json(&[COPY_ID])).unwrap();
            good["records"]
                .as_array_mut()
                .unwrap()
                .push(serde_json::json!({"imported_thread_id": "copy-of-nothing"}));
            good.to_string().into_bytes()
        }),
    ];
    for (name, bytes) in cases {
        profile.write_record_bytes(&bytes);
        assert_eq!(
            copy_ids(&profile.sessions, soon()).err(),
            Some(CopyRecordUnreadable),
            "{name}"
        );
        let mut excluded = ids(&[REAL_ID]);
        assert!(join_copies(&mut excluded, "codex", &profile.sessions, soon()).is_err());
        assert_eq!(
            excluded,
            ids(&[REAL_ID]),
            "{name}: a failed join adds nothing"
        );
        let mut best_effort = ids(&[REAL_ID]);
        join_copies_best_effort(
            &mut best_effort,
            ConnectedBrainSourceKindV1::CodexHistory,
            &profile.sessions,
        );
        assert_eq!(best_effort, ids(&[REAL_ID]), "{name}: best effort as today");
    }
    // Past the read's deadline.
    profile.record_copies(&[COPY_ID]);
    assert!(copy_ids(&profile.sessions, Instant::now()).is_err());
}

#[test]
fn a_record_that_is_not_a_regular_file_or_too_large_is_refused() {
    let profile = SyntheticCodexProfile::new();
    // A folder.
    fs::create_dir_all(profile.record_path()).unwrap();
    assert!(copy_ids(&profile.sessions, soon()).is_err());
    fs::remove_dir(profile.record_path()).unwrap();
    // A link to a readable record elsewhere.
    #[cfg(unix)]
    {
        let elsewhere = profile.sessions.parent().unwrap().join("elsewhere.json");
        fs::write(&elsewhere, record_json(&[COPY_ID])).unwrap();
        std::os::unix::fs::symlink(&elsewhere, profile.record_path()).unwrap();
        assert!(copy_ids(&profile.sessions, soon()).is_err());
        fs::remove_file(profile.record_path()).unwrap();
    }
    // Over 64 MiB (a sparse file; nothing is read).
    let file = fs::File::create(profile.record_path()).unwrap();
    file.set_len(MAX_RECORD_BYTES + 1).unwrap();
    assert!(copy_ids(&profile.sessions, soon()).is_err());
}

#[test]
fn reading_leaves_the_record_untouched() {
    let profile = SyntheticCodexProfile::new();
    profile.record_copies(&[COPY_ID, REAL_ID]);
    let before_bytes = fs::read(profile.record_path()).unwrap();
    let before = fs::metadata(profile.record_path()).unwrap();
    for _ in 0..3 {
        copy_ids(&profile.sessions, soon()).unwrap();
        let mut excluded = HashSet::new();
        join_copies(&mut excluded, "codex", &profile.sessions, soon()).unwrap();
        join_copies_best_effort(
            &mut excluded,
            ConnectedBrainSourceKindV1::CodexHistory,
            &profile.sessions,
        );
    }
    let after = fs::metadata(profile.record_path()).unwrap();
    assert_eq!(fs::read(profile.record_path()).unwrap(), before_bytes);
    assert_eq!(after.modified().unwrap(), before.modified().unwrap());
    assert_eq!(after.len(), before.len());
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        assert_eq!(after.ino(), before.ino());
        assert_eq!(after.mode(), before.mode());
    }
    // Nothing else appeared beside it.
    let names = fs::read_dir(profile.sessions.parent().unwrap())
        .unwrap()
        .map(|entry| entry.unwrap().file_name())
        .collect::<HashSet<_>>();
    assert_eq!(
        names,
        HashSet::from(["sessions".into(), RECORD_FILE_NAME.into()])
    );
}

#[test]
fn a_changed_record_is_read_again() {
    let profile = SyntheticCodexProfile::new();
    profile.record_copies(&[COPY_ID]);
    assert_eq!(
        *copy_ids(&profile.sessions, soon()).unwrap(),
        ids(&[COPY_ID])
    );
    profile.record_copies(&[COPY_ID, REAL_ID]);
    assert_eq!(
        *copy_ids(&profile.sessions, soon()).unwrap(),
        ids(&[COPY_ID, REAL_ID])
    );
    fs::remove_file(profile.record_path()).unwrap();
    assert!(copy_ids(&profile.sessions, soon()).unwrap().is_empty());
}

#[test]
fn a_picked_chat_finds_its_sessions_folder() {
    let root = Path::new("/synthetic/.codex/sessions");
    let day = root.join("2026/12/13");
    assert_eq!(sessions_root_above(&day), Some(root));
    assert_eq!(sessions_root_above(root), Some(root));
    assert_eq!(sessions_root_above(Path::new("/synthetic/Downloads")), None);
    assert_eq!(
        sessions_root_above(&root.join("2026/12/13/deeper/still")),
        None
    );
}

/// Proof (h): the time to read a 2,000-record record, cold. Printed for the report.
#[test]
fn reads_a_two_thousand_record_record_quickly() {
    let profile = SyntheticCodexProfile::new();
    let generated = (0..2000)
        .map(|index| Uuid::from_u128(0x1000_0000_0000_4000_8000_0000_0000_0000 + index).to_string())
        .collect::<Vec<_>>();
    let refs = generated.iter().map(String::as_str).collect::<Vec<_>>();
    profile.record_copies(&refs);
    let bytes = fs::metadata(profile.record_path()).unwrap().len();
    let started = Instant::now();
    let read = copy_ids(&profile.sessions, Instant::now() + Duration::from_secs(5)).unwrap();
    let elapsed = started.elapsed();
    assert_eq!(read.len(), 2000);
    println!(
        "WP90_READ_MS_2000 records=2000 bytes={bytes} cold_ms={:.3}",
        elapsed.as_secs_f64() * 1000.0
    );
    let started = Instant::now();
    copy_ids(&profile.sessions, Instant::now() + Duration::from_secs(5)).unwrap();
    println!(
        "WP90_READ_MS_2000 warm_ms={:.3}",
        started.elapsed().as_secs_f64() * 1000.0
    );
}

/// WP-90 ruling: the record may list at most `MAX_COPY_IDS` copies.
#[test]
fn a_record_past_the_copy_limit_is_refused() {
    let profile = SyntheticCodexProfile::new();
    let ids = many_ids(MAX_COPY_IDS + 1);
    profile.record_many(&ids[..MAX_COPY_IDS]);
    let budget = || Instant::now() + Duration::from_secs(10);
    assert_eq!(
        copy_ids(&profile.sessions, budget()).unwrap().len(),
        MAX_COPY_IDS
    );
    profile.record_many(&ids);
    assert_eq!(
        copy_ids(&profile.sessions, budget()).err(),
        Some(CopyRecordUnreadable)
    );
    let mut excluded = HashSet::new();
    assert!(join_copies(&mut excluded, "codex", &profile.sessions, budget()).is_err());
    assert!(excluded.is_empty());
}

/// WP-90 ruling 4: a row that names no thread is skipped, not unreadable.
#[test]
fn rows_that_name_no_thread_are_skipped() {
    let profile = SyntheticCodexProfile::new();
    let record = serde_json::json!({"records": [
        {"imported_thread_id": COPY_ID},
        {"title": "no id at all"},
        {"imported_thread_id": null},
        {"imported_thread_id": ""},
        {"imported_thread_id": "00000000-0000-0000-0000-000000000000"},
    ]});
    profile.write_record_bytes(record.to_string().as_bytes());
    assert_eq!(
        *copy_ids(&profile.sessions, soon()).unwrap(),
        ids(&[COPY_ID])
    );
    // A non-empty id that isn't a UUID still makes the record unreadable.
    let bad = serde_json::json!({"records": [{"imported_thread_id": COPY_ID},
        {"imported_thread_id": "copy-of-nothing"}]});
    profile.write_record_bytes(bad.to_string().as_bytes());
    assert!(copy_ids(&profile.sessions, soon()).is_err());
}

/// WP-90 ruling 5: a record that changes once mid-read is read again; one
/// that keeps changing is unreadable.
#[test]
fn a_record_changed_mid_read_is_read_once_more() {
    let profile = SyntheticCodexProfile::new();
    // Every rewrite has more rows than the last, so no two are the same file.
    let written = std::rc::Rc::new(std::cell::Cell::new(1_usize));
    let rewrites = std::rc::Rc::new(std::cell::Cell::new(0_usize));
    let set_hook = |limit: usize| {
        let written = std::rc::Rc::clone(&written);
        let rewrites = std::rc::Rc::clone(&rewrites);
        rewrites.set(0);
        WHILE_READING.with(|hook| {
            *hook.borrow_mut() = Some(Box::new(move |path: &Path| {
                if rewrites.get() < limit {
                    rewrites.set(rewrites.get() + 1);
                    written.set(written.get() + 1);
                    let next = many_ids(written.get());
                    let next = next.iter().map(String::as_str).collect::<Vec<_>>();
                    fs::write(path, record_json(&next)).unwrap();
                }
            }));
        });
    };
    profile.record_copies(&[COPY_ID]);
    // Changed once: the second read sees the new record.
    set_hook(1);
    let expected = many_ids(2).into_iter().collect::<HashSet<_>>();
    assert_eq!(*copy_ids(&profile.sessions, soon()).unwrap(), expected);
    assert_eq!(rewrites.get(), 1);
    // Changed during both reads: unreadable.
    profile.record_copies(&[REAL_ID]);
    set_hook(2);
    assert_eq!(
        copy_ids(&profile.sessions, soon()).err(),
        Some(CopyRecordUnreadable)
    );
    assert_eq!(rewrites.get(), 2);
    WHILE_READING.with(|hook| *hook.borrow_mut() = None);
}

/// WP-90 ruling 3: the record is read in the Codex home hand-offs read, even
/// when its `sessions` is a link to a folder with another name, or to a
/// `sessions` folder that lives elsewhere.
#[test]
fn the_record_is_found_in_the_codex_home_whatever_sessions_links_to() {
    for (layout, profile) in SyntheticCodexProfile::every_layout() {
        profile.record_copies(&[COPY_ID]);
        let home_sessions = canonical_sessions_of(&profile.home);
        assert_eq!(home_sessions.as_deref(), Some(profile.sessions.as_path()));
        assert_eq!(
            *copy_ids_in(&profile.sessions, Some(&profile.home), soon()).unwrap(),
            ids(&[COPY_ID]),
            "{layout}"
        );
        let day = profile.sessions.join("2026/12/13");
        assert_eq!(
            sessions_root_above_in(&day, home_sessions.as_deref()),
            Some(profile.sessions.as_path()),
            "{layout}"
        );
        profile.as_codex_home(|| {
            assert_eq!(
                *copy_ids(&profile.sessions, soon()).unwrap(),
                ids(&[COPY_ID])
            );
            assert_eq!(sessions_root_above(&day), Some(profile.sessions.as_path()));
        });
        if layout != "real sessions folder" {
            // Without the home, a linked folder has no record beside it.
            assert!(
                copy_ids_in(&profile.sessions, None, soon())
                    .unwrap()
                    .is_empty(),
                "{layout}"
            );
        }
    }
}
