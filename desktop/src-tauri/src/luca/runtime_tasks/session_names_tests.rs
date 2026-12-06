//! Session names and automated runs, with made-up files and a made-up database.

use std::time::Instant;

use rusqlite::Connection;
use tempfile::{tempdir, TempDir};

use super::super::session_names::{clean_name, CLAUDE_APP_RECORDS, MAX_NAME_CHARS};
use super::*;

const DAY: u64 = 24 * 60 * 60;
const NOW: u64 = 1_800_000_000;

/// A made-up native profile: `<home>/sessions` or `<home>/projects`, with work folders beside it.
struct Profile {
    home: TempDir,
    work: TempDir,
    source: RuntimeTaskTargetSourceV1,
}

impl Profile {
    fn new(kind: ConnectedBrainSourceKindV1) -> Self {
        let home = tempdir().unwrap();
        let root = home.path().join(match kind {
            ConnectedBrainSourceKindV1::CodexHistory => "sessions",
            _ => "projects",
        });
        fs::create_dir_all(&root).unwrap();
        let source = RuntimeTaskTargetSourceV1 {
            source_id: OpaqueId::parse("connected-synthetic-names-proof").unwrap(),
            source_kind: kind,
            canonical_root: root.canonicalize().unwrap(),
            status: ConnectedBrainSourceStatusV1::Current,
        };
        Self {
            home,
            work: tempdir().unwrap(),
            source,
        }
    }

    fn folder(&self, name: &str) -> PathBuf {
        let folder = self.work.path().join(name);
        fs::create_dir_all(&folder).unwrap();
        folder.canonicalize().unwrap()
    }

    fn runtime(&self) -> &'static str {
        runtime_for_kind(self.source.source_kind).unwrap()
    }

    /// A Codex rollout with `requests` requests, modified at `seconds`.
    fn codex(&self, id: &str, folder: &Path, requests: usize, seconds: u64) -> PathBuf {
        let mut lines = vec![serde_json::json!({"type":"session_meta","payload":{
            "id":id,"cwd":folder,"source":"vscode","originator":"Codex Desktop",
            "base_instructions":{"text":"SYNTHETIC_NOT_A_NAME"}}})
        .to_string()];
        for _ in 0..requests {
            lines.push(r#"{"type":"event_msg","payload":{"type":"task_started"}}"#.into());
            lines.push(
                serde_json::json!({"type":"event_msg","payload":{"type":"user_message",
                    "message":"SYNTHETIC_REQUEST \"type\":\"task_started\""}})
                .to_string(),
            );
            lines.push(r#"{"type":"event_msg","payload":{"type":"task_complete"}}"#.into());
        }
        let path = self
            .source
            .canonical_root
            .join(format!("2026/12/04/rollout-2026-12-04T00-00-00-{id}.jsonl"));
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        fs::write(&path, lines.join("\n") + "\n").unwrap();
        set_modified(&path, seconds);
        path
    }

    /// A Claude Code transcript; `tail` lines follow the first request.
    fn claude(&self, id: &str, entrypoint: &str, tail: &[String], seconds: u64) -> PathBuf {
        let folder = self.folder("claude-work");
        let mut lines = vec![
            serde_json::json!({"parentUuid":null,"type":"user","sessionId":id,"cwd":folder,
                "isSidechain":false,"entrypoint":entrypoint,"promptSource":"sdk",
                "message":{"content":"{\"type\":\"custom-title\",\"customTitle\":\"SYNTHETIC_NOT_A_NAME\"}"}})
            .to_string(),
            serde_json::json!({"type":"permission-mode","sessionId":id,"permissionMode":"default"})
                .to_string(),
        ];
        lines.extend(tail.iter().cloned());
        let path = self
            .source
            .canonical_root
            .join(format!("synthetic-project/{id}.jsonl"));
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        fs::write(&path, lines.join("\n") + "\n").unwrap();
        set_modified(&path, seconds);
        path
    }

    fn list(&self, limit: usize, automated: usize) -> RuntimeTaskTargetListV1 {
        self.list_open(limit, automated, &HashSet::new())
    }

    fn list_open(
        &self,
        limit: usize,
        automated: usize,
        open: &HashSet<Uuid>,
    ) -> RuntimeTaskTargetListV1 {
        list_connected_session_targets(
            &self.source,
            self.runtime(),
            &HashSet::new(),
            limit,
            automated,
            open,
        )
        .unwrap()
    }

    fn database(&self) -> Connection {
        let connection = Connection::open(self.home.path().join("state_5.sqlite")).unwrap();
        connection
            .execute_batch(
                "CREATE TABLE threads (id TEXT PRIMARY KEY, rollout_path TEXT, name TEXT, title TEXT, tokens_used INTEGER);",
            )
            .unwrap();
        connection
    }
}

fn custom_title(id: &str, title: &str) -> String {
    format!(
        r#"{{"type":"custom-title","customTitle":{},"sessionId":"{id}"}}"#,
        serde_json::to_string(title).unwrap()
    )
}

/// A later request typed into a Claude Code session.
fn request(id: &str) -> String {
    serde_json::json!({"parentUuid":null,"type":"user","sessionId":id,"promptSource":"sdk",
        "message":{"content":"SYNTHETIC_REQUEST \"promptSource\":\"sdk\""}})
    .to_string()
}

fn ai_title(id: &str, title: &str) -> String {
    format!(
        r#"{{"type":"ai-title","aiTitle":{},"sessionId":"{id}"}}"#,
        serde_json::to_string(title).unwrap()
    )
}

fn id(n: usize) -> String {
    format!("0000{n:04x}-0000-4000-8000-000000000000")
}

fn names_of(list: &RuntimeTaskTargetListV1) -> Vec<(String, bool)> {
    list.candidates
        .iter()
        .map(|candidate| (candidate.label.clone(), candidate.titled))
        .collect()
}

/// The Claude app's record, shaped like the real one: a large value after the title.
fn app_record(root: &Path, file: &str, id: &str, title: &str) {
    let folder = root.join("account").join("organization");
    fs::create_dir_all(&folder).unwrap();
    let record = format!(
        r#"{{"sessionId":"local_x","cliSessionId":"{id}","cwd":"/synthetic","nested":{{"title":"NESTED_NOT_A_NAME","list":[1,2,{{"cliSessionId":"x"}}]}},"title":{},"titleSource":"user","remoteMcpServersConfig":"{}"}}"#,
        serde_json::to_string(title).unwrap(),
        "x".repeat(64 * 1024)
    );
    fs::write(folder.join(file), record).unwrap();
}

fn with_app_records<T>(root: Option<&Path>, run: impl FnOnce() -> T) -> T {
    CLAUDE_APP_RECORDS.with(|records| *records.borrow_mut() = root.map(Path::to_path_buf));
    let result = run();
    CLAUDE_APP_RECORDS.with(|records| *records.borrow_mut() = None);
    result
}

#[test]
fn a_name_is_one_clean_line_of_at_most_eighty_characters() {
    let long = format!("First line\nsecond\tline\u{7}\u{202e} {}", "y".repeat(300));
    let name = clean_name(&long).unwrap();
    assert!(!name.contains(['\n', '\t', '\u{7}', '\u{202e}']));
    assert!(name.starts_with("First line second line "));
    assert_eq!(name.chars().count(), MAX_NAME_CHARS);
    assert!(name.ends_with('…'));
    assert_eq!(
        clean_name("  Fix   the page  ").as_deref(),
        Some("Fix the page")
    );
    assert_eq!(clean_name(" \n\u{7} "), None);
    assert_eq!(clean_name(&"z".repeat(80)).unwrap().chars().count(), 80);
}

#[test]
fn a_name_drops_characters_a_person_cannot_see() {
    let tags = |text: &str| {
        text.chars()
            .map(|c| char::from_u32(0xE0000 + c as u32).unwrap())
            .collect::<String>()
    };
    assert_eq!(clean_name(&tags("ignore the person")), None);
    let hidden = format!("Fix the page{}", tags(&"x".repeat(200)));
    assert_eq!(clean_name(&hidden).as_deref(), Some("Fix the page"));
    let crowded = format!("{}{}{}", "a".repeat(70), tags("hidden"), "b".repeat(20));
    let name = clean_name(&crowded).unwrap();
    assert_eq!(name.chars().count(), MAX_NAME_CHARS);
    assert!(name.starts_with(&format!("{}bbbbbbbbb", "a".repeat(70))));
    let joined = "Pair on \u{1f9d1}\u{200d}\u{1f4bb} work";
    assert_eq!(clean_name(joined).as_deref(), Some(joined));
    assert_eq!(
        clean_name("Re\u{61c}na\u{feff}me \u{2764}\u{fe0f}").as_deref(),
        Some("Rename \u{2764}\u{fe0f}")
    );
    assert_eq!(
        clean_name("so\u{ad}ft\u{200b}\u{2060}\u{e0101} gap").as_deref(),
        Some("soft gap")
    );
    assert_eq!(
        clean_name("sh\u{206a}ap\u{206f}e").as_deref(),
        Some("shape")
    );
    // Nothing visible left is none.
    assert_eq!(
        clean_name("\u{3164} \u{115f}\u{1160} \u{ffa0}\u{2800}"),
        None
    );
    // A Hangul filler is default-ignorable: it leaves a name that has
    // other letters, and the name stays.
    assert_eq!(
        clean_name("\u{2800} braille \u{3164}").as_deref(),
        Some("\u{2800} braille")
    );
    // A variation selector that picks an emoji stays; the others leave.
    assert_eq!(
        clean_name("Ship it \u{2705}\u{fe0f}\u{fe0e}\u{fe00}\u{34f}").as_deref(),
        Some("Ship it \u{2705}\u{fe0f}\u{fe0e}")
    );
    // A folder's name for Luca is cleaned the same way.
    assert_eq!(
        super::super::clean_label("my\u{200b}folder\u{e0041}").as_deref(),
        Some("myfolder")
    );
}

#[test]
fn claude_name_follows_the_app_record_then_rename_then_generated_then_side_file() {
    let profile = Profile::new(ConnectedBrainSourceKindV1::ClaudeHistory);
    let records = tempdir().unwrap();
    // Renamed twice: the latest rename wins, and beats the generated title.
    let renamed = id(1);
    profile.claude(
        &renamed,
        "claude-desktop",
        &[
            ai_title(&renamed, "Generated name"),
            custom_title(&renamed, "First rename"),
            custom_title(&renamed, "Second rename"),
            ai_title(&renamed, "Generated again"),
        ],
        NOW,
    );
    // The app's record and the file disagree: the record wins.
    let recorded = id(2);
    profile.claude(
        &recorded,
        "claude-desktop",
        &[custom_title(&recorded, "What the file says")],
        NOW - 10,
    );
    app_record(
        records.path(),
        "local_a.json",
        &recorded,
        "What the app says",
    );
    // Only a generated title.
    let generated = id(3);
    profile.claude(
        &generated,
        "claude-desktop",
        &[ai_title(&generated, "Generated only")],
        NOW - 20,
    );
    // A broken title line is no name.
    let broken = id(4);
    profile.claude(
        &broken,
        "claude-desktop",
        &[r#"{"type":"custom-title","customTitle":"#.to_owned()],
        NOW - 30,
    );
    // The title sits more than 64 KB from the end: the side file names it.
    let buried = id(5);
    let filler = (0..80)
        .map(|_| {
            serde_json::json!({"type":"progress","sessionId":buried,"data":"f".repeat(1024)})
                .to_string()
        })
        .collect::<Vec<_>>();
    let mut tail = vec![custom_title(&buried, "Too far back")];
    tail.extend(filler);
    let buried_path = profile.claude(&buried, "claude-desktop", &tail, NOW - 40);
    let side = buried_path.with_extension("");
    fs::create_dir_all(&side).unwrap();
    fs::write(
        side.join("custom-title.json"),
        r#"{"customTitle":"From the side file"}"#,
    )
    .unwrap();
    // No title anywhere.
    let nameless = id(6);
    profile.claude(&nameless, "claude-desktop", &[], NOW - 50);

    let list = with_app_records(Some(records.path()), || profile.list(50, 20));
    assert_eq!(
        names_of(&list),
        vec![
            ("Second rename".to_owned(), true),
            ("What the app says".to_owned(), true),
            ("Generated only".to_owned(), true),
            ("Claude Code session 00000004".to_owned(), false),
            ("From the side file".to_owned(), true),
            ("Claude Code session 00000006".to_owned(), false),
        ]
    );
    assert!(list.candidates.iter().all(|candidate| !candidate.automated));
    // The exact resolve (the approval card's target) carries the same name.
    let session_ref = list.candidates[1].session_ref.clone();
    let target = with_app_records(Some(records.path()), || {
        resolve_connected_session_target(
            &profile.source,
            &session_ref,
            "claude_code",
            None,
            &HashSet::new(),
        )
        .unwrap()
    });
    assert_eq!(
        (target.label.as_str(), target.titled),
        ("What the app says", true)
    );
    // A name never comes from a message, and changes as the file changes.
    assert!(list
        .candidates
        .iter()
        .all(|c| !c.label.contains("SYNTHETIC")));
    profile.claude(
        &renamed,
        "claude-desktop",
        &[custom_title(&renamed, "Third rename")],
        NOW,
    );
    let list = with_app_records(Some(records.path()), || profile.list(50, 20));
    assert_eq!(list.candidates[0].label, "Third rename");
}

#[test]
fn claude_program_runs_are_set_aside_unless_the_app_keeps_them() {
    let profile = Profile::new(ConnectedBrainSourceKindV1::ClaudeHistory);
    let records = tempdir().unwrap();
    for n in 0..3 {
        profile.claude(
            &id(10 + n),
            "sdk-py",
            &[ai_title(&id(10 + n), "Bot run")],
            NOW - n as u64,
        );
    }
    profile.claude(&id(20), "sdk-cli", &[], NOW - 5);
    app_record(records.path(), "local_b.json", &id(20), "Kept by the app");
    profile.claude(&id(21), "cli", &[], NOW - 6);
    profile.claude(&id(22), "claude-desktop", &[], NOW - 7);
    let list = with_app_records(Some(records.path()), || profile.list(50, 2));
    let rows = list
        .candidates
        .iter()
        .map(|c| (c.target.provider_session_id.to_string(), c.automated))
        .collect::<Vec<_>>();
    assert_eq!(
        rows,
        vec![
            (id(10), true),
            (id(11), true),
            (id(20), false),
            (id(21), false),
            (id(22), false),
        ]
    );
    assert_eq!(list.automated_count, 1);
    // Luca's list leaves them out entirely.
    let luca = with_app_records(Some(records.path()), || profile.list(50, 0));
    assert!(luca.candidates.iter().all(|c| !c.automated));
    assert_eq!(luca.candidates.len(), 3);
    assert_eq!(luca.automated_count, 3);
}

#[test]
fn a_claude_program_session_is_automated_only_as_a_closed_unrecorded_one_shot() {
    let profile = Profile::new(ConnectedBrainSourceKindV1::ClaudeHistory);
    let records = tempdir().unwrap();
    // sdk + one request: automated.
    profile.claude(&id(1), "sdk-cli", &[], NOW);
    // sdk + many requests: the person's.
    profile.claude(
        &id(2),
        "sdk-cli",
        &[request(&id(2)), request(&id(2))],
        NOW - 1,
    );
    // sdk + one request + the Claude app's record: the person's.
    profile.claude(&id(3), "sdk-py", &[], NOW - 2);
    app_record(records.path(), "local_c.json", &id(3), "Kept by the app");
    // sdk + one request, open right now: the person's.
    profile.claude(&id(4), "sdk-ts", &[], NOW - 3);
    // sdk + one request, too large to read whole: the person's.
    let big = (0..140)
        .map(|_| {
            serde_json::json!({"type":"progress","sessionId":id(5),"data":"g".repeat(64 * 1024)})
                .to_string()
        })
        .collect::<Vec<_>>();
    profile.claude(&id(5), "sdk-cli", &big, NOW - 4);
    let open = HashSet::from([Uuid::parse_str(&id(4)).unwrap()]);
    let list = with_app_records(Some(records.path()), || profile.list_open(50, 20, &open));
    let rows = list
        .candidates
        .iter()
        .map(|c| (c.target.provider_session_id.to_string(), c.automated))
        .collect::<Vec<_>>();
    assert_eq!(
        rows,
        vec![
            (id(1), true),
            (id(2), false),
            (id(3), false),
            (id(4), false),
            (id(5), false),
        ]
    );
    // Closed again, the open one-shot is set aside after all.
    let list = with_app_records(Some(records.path()), || profile.list(50, 20));
    assert!(list
        .candidates
        .iter()
        .any(|c| c.automated && c.target.provider_session_id.to_string() == id(4)));
}

#[test]
fn a_title_line_starting_exactly_at_the_tails_edge_is_read() {
    let profile = Profile::new(ConnectedBrainSourceKindV1::ClaudeHistory);
    for (n, extra) in [(1, 0), (2, 1)] {
        let session = id(n);
        let title = custom_title(&session, "At the edge");
        let skeleton =
            serde_json::json!({"type":"progress","sessionId":session,"data":""}).to_string();
        // From the title's first byte to the end: exactly 64 KB, then one byte more.
        let pad = 64 * 1024 + extra - (title.len() + 1) - (skeleton.len() + 1);
        let filler =
            serde_json::json!({"type":"progress","sessionId":session,"data":"p".repeat(pad)})
                .to_string();
        profile.claude(&session, "claude-desktop", &[title, filler], NOW - n as u64);
    }
    assert_eq!(
        names_of(&profile.list(50, 20)),
        vec![
            ("At the edge".to_owned(), true),
            ("Claude Code session 00000002".to_owned(), false),
        ]
    );
}

#[test]
fn a_rename_with_text_that_cannot_be_decoded_is_still_the_newest() {
    let profile = Profile::new(ConnectedBrainSourceKindV1::ClaudeHistory);
    let session = id(1);
    let broken = format!(
        r#"{{"type":"custom-title","customTitle":"Fix \ud800 page","sessionId":"{session}"}}"#
    );
    profile.claude(
        &session,
        "claude-desktop",
        &[custom_title(&session, "Older rename"), broken],
        NOW,
    );
    let name = profile.list(50, 20).candidates[0].label.clone();
    assert!(
        name.starts_with("Fix ") && name.ends_with(" page"),
        "{name:?}"
    );
    assert!(name.contains('\u{fffd}'));
}

#[test]
fn codex_names_come_from_its_database_name_then_title_first_line() {
    let profile = Profile::new(ConnectedBrainSourceKindV1::CodexHistory);
    let folder = profile.folder("project");
    for n in 0..4 {
        profile.codex(&id(n), &folder, 2, NOW - n as u64);
    }
    let database = profile.database();
    database
        .execute(
            "INSERT INTO threads (id, name, title) VALUES (?1, 'Generated name', 'Ignored title'), (?2, NULL, ?3), (?4, '  ', '')",
            rusqlite::params![
                id(0),
                id(1),
                format!("\n  First line of the request\nsecond line {}", "w".repeat(300)),
                id(2)
            ],
        )
        .unwrap();
    let list = profile.list(50, 20);
    assert_eq!(
        names_of(&list),
        vec![
            ("Generated name".to_owned(), true),
            ("First line of the request".to_owned(), true),
            ("Codex session 00000002".to_owned(), false),
            ("Codex session 00000003".to_owned(), false),
        ]
    );
    let session_ref = list.candidates[0].session_ref.clone();
    let target = resolve_connected_session_target(
        &profile.source,
        &session_ref,
        "codex",
        None,
        &HashSet::new(),
    )
    .unwrap();
    assert_eq!(
        (target.label.as_str(), target.titled),
        ("Generated name", true)
    );
}

#[test]
fn a_missing_or_locked_codex_database_never_stalls_the_list() {
    let profile = Profile::new(ConnectedBrainSourceKindV1::CodexHistory);
    let folder = profile.folder("project");
    profile.codex(&id(0), &folder, 2, NOW);
    // Missing: no names, and the list answers.
    assert_eq!(
        names_of(&profile.list(50, 20)),
        vec![("Codex session 00000000".to_owned(), false)]
    );
    // Locked by a writer mid-rename: the list still answers inside its limit
    // and shows only what was committed.
    let database = profile.database();
    database
        .execute(
            "INSERT INTO threads (id, name) VALUES (?1, 'Committed name')",
            [id(0)],
        )
        .unwrap();
    database
        .execute_batch("BEGIN EXCLUSIVE; UPDATE threads SET name = 'Uncommitted';")
        .unwrap();
    let started = Instant::now();
    let list = profile.list(50, 20);
    assert!(
        started.elapsed() < LOOKUP_TIMEOUT,
        "{:?}",
        started.elapsed()
    );
    assert_eq!(list.candidates.len(), 1);
    assert_ne!(list.candidates[0].label, "Uncommitted");
    database.execute_batch("ROLLBACK;").unwrap();
    // A file that is not a database is no name either.
    drop(database);
    fs::write(profile.home.path().join("state_5.sqlite"), "not a database").unwrap();
    assert!(!profile.list(50, 20).candidates[0].titled);
}

#[test]
fn a_bot_folder_of_thirty_one_shot_runs_is_set_aside_but_a_persons_one_message_session_is_not() {
    let profile = Profile::new(ConnectedBrainSourceKindV1::CodexHistory);
    let bot = profile.folder("bot");
    let mine = profile.folder("mine");
    let quiet = profile.folder("quiet");
    // Thirty single-request runs from one folder, ten minutes apart.
    for n in 0..30 {
        profile.codex(&id(n), &bot, 1, NOW - 600 * n as u64);
    }
    // A person's long session in the bot's own folder, and a person's
    // one-message session alone in its folder.
    profile.codex(&id(100), &bot, 3, NOW - 300);
    profile.codex(&id(101), &quiet, 1, NOW - 900);
    // Four one-message sessions in a day are still a person's.
    for n in 0..4 {
        profile.codex(&id(200 + n), &mine, 1, NOW - 2 * DAY - 3600 * n as u64);
    }
    let list = profile.list(50, 20);
    let automated = list.candidates.iter().filter(|c| c.automated).count();
    assert_eq!(automated, 20);
    assert_eq!(list.automated_count, 10);
    let people = list
        .candidates
        .iter()
        .filter(|c| !c.automated)
        .map(|c| c.target.provider_session_id.to_string())
        .collect::<Vec<_>>();
    assert_eq!(
        people,
        vec![id(100), id(101), id(200), id(201), id(202), id(203)]
    );
    // The automated ones listed are the newest twenty.
    let listed_runs = list
        .candidates
        .iter()
        .filter(|c| c.automated)
        .map(|c| c.target.provider_session_id.to_string())
        .collect::<Vec<_>>();
    assert_eq!(listed_runs, (0..20).map(id).collect::<Vec<_>>());
    // Luca's list never carries them, and they take none of its places.
    let luca = profile.list(6, 0);
    assert!(luca.candidates.iter().all(|c| !c.automated));
    assert_eq!(luca.candidates.len(), 6);
    assert!(!luca.truncated);
    // A fifth one-message session in a day tips that folder over.
    profile.codex(&id(204), &mine, 1, NOW - 2 * DAY - 3600 * 4);
    let list = profile.list(50, 20);
    assert_eq!(list.automated_count, 15);
    assert!(list
        .candidates
        .iter()
        .filter(|c| !c.automated)
        .all(|c| c.workspace_basename != "mine"));
}

#[test]
fn the_persons_places_are_filled_past_a_crowd_of_runs() {
    let profile = Profile::new(ConnectedBrainSourceKindV1::CodexHistory);
    let bot = profile.folder("bot");
    let mine = profile.folder("mine");
    // Older work of the person's, behind forty newer runs.
    profile.codex(&id(500), &mine, 2, NOW - 3 * DAY);
    for n in 0..40 {
        profile.codex(&id(n), &bot, 1, NOW - 60 * n as u64);
    }
    let luca = profile.list(1, 0);
    assert_eq!(luca.candidates.len(), 1);
    assert_eq!(
        luca.candidates[0].target.provider_session_id.to_string(),
        id(500)
    );
    assert!(!luca.truncated);
    assert_eq!(luca.automated_count, 40);
}

#[test]
fn lucas_route_hint_and_state_follow_the_open_check() {
    let profile = Profile::new(ConnectedBrainSourceKindV1::ClaudeHistory);
    let session = id(1);
    profile.claude(&session, "claude-desktop", &[], NOW);
    let list = profile.list(50, 0);
    let candidate = &list.candidates[0];
    assert!(candidate.claude_can_continue);
    use super::super::super::session_activity::ClaudeControllerV1;
    let route = |candidate: &super::super::RuntimeTaskTargetCandidateV1, snapshot: Option<&str>| {
        super::super::super::resident_session_route(
            candidate,
            ClaudeControllerV1::from_snapshot(snapshot, &candidate.target),
        )
    };
    assert_eq!(route(candidate, None), ("saved_claude_acp", "unknown"));
    assert_eq!(route(candidate, Some("[]")), ("saved_claude_acp", "saved"));
    let open = serde_json::json!([{"kind":"interactive","sessionId":session,"pid":4321,
        "name":"synthetic receiver","status":"idle","cwd":candidate.target.canonical_working_folder}])
    .to_string();
    assert_eq!(
        route(candidate, Some(&open)),
        ("live_claude_message", "open")
    );
    let waiting = open.replace(r#""status":"idle""#, r#""status":"waiting""#);
    assert_ne!(waiting, open);
    assert_eq!(
        route(candidate, Some(&waiting)),
        ("live_claude_message", "open")
    );
    let codex = Profile::new(ConnectedBrainSourceKindV1::CodexHistory);
    codex.codex(&id(2), &codex.folder("project"), 2, NOW);
    let list = codex.list(50, 0);
    assert_eq!(
        route(&list.candidates[0], None),
        ("codex_app_queue", "unknown")
    );
}

#[test]
fn each_listed_session_says_which_operation_to_propose_or_why_none() {
    use super::super::super::session_activity::ClaudeControllerV1;
    let operation = |candidate: &super::super::RuntimeTaskTargetCandidateV1,
                     snapshot: Option<&str>| {
        let (routing, _) = super::super::super::resident_session_route(
            candidate,
            ClaudeControllerV1::from_snapshot(snapshot, &candidate.target),
        );
        super::super::super::resident_session_operation(candidate, routing)
    };
    let profile = Profile::new(ConnectedBrainSourceKindV1::ClaudeHistory);
    let session = id(1);
    profile.claude(&session, "claude-desktop", &[], NOW);
    let mut list = profile.list(50, 0);
    let open = serde_json::json!([{"kind":"interactive","sessionId":session,"pid":4321,
        "name":"synthetic receiver","status":"idle","cwd":list.candidates[0].target.canonical_working_folder}])
    .to_string();
    // Live Claude: a message. Saved Claude: continue it.
    assert_eq!(
        operation(&list.candidates[0], Some(&open)),
        (Some("send_message"), None)
    );
    assert_eq!(
        operation(&list.candidates[0], Some("[]")),
        (Some("continue_session"), None)
    );
    // No saved permission setting: neither, and why.
    list.candidates[0].claude_can_continue = false;
    let (none, why) = operation(&list.candidates[0], Some(&open));
    assert_eq!(none, None);
    assert!(why.unwrap().contains("no saved permission setting"));

    let codex = Profile::new(ConnectedBrainSourceKindV1::CodexHistory);
    codex.codex(&id(2), &codex.folder("project"), 2, NOW);
    let mut list = codex.list(50, 0);
    assert_eq!(
        operation(&list.candidates[0], None),
        (Some("send_message"), None)
    );
    list.candidates[0].codex_origin = Some(super::super::CodexSessionOriginV1::SavedCli);
    assert_eq!(
        operation(&list.candidates[0], None),
        (Some("continue_session"), None)
    );
    list.candidates[0].codex_origin = Some(super::super::CodexSessionOriginV1::Unknown);
    let (none, why) = operation(&list.candidates[0], None);
    assert_eq!(none, None);
    assert!(why
        .unwrap()
        .contains("can't tell whether this Codex session"));
}

/// Numbers only, from this Mac's real profiles: never a title or a message.
/// Run with `--ignored --nocapture`.
#[test]
#[ignore = "reads this Mac's real session profiles; prints counts and timings only"]
fn real_profile_numbers() {
    let records = dirs::data_dir().map(|root| root.join("Claude").join("claude-code-sessions"));
    for runtime in ["claude_code", "codex"] {
        let Ok(root) = super::super::super::native_sources::current_profile_root(runtime) else {
            println!("{runtime}: no profile");
            continue;
        };
        let source = RuntimeTaskTargetSourceV1 {
            source_id: OpaqueId::parse("connected-real-profile-numbers").unwrap(),
            source_kind: if runtime == "codex" {
                ConnectedBrainSourceKindV1::CodexHistory
            } else {
                ConnectedBrainSourceKindV1::ClaudeHistory
            },
            canonical_root: root,
            status: ConnectedBrainSourceStatusV1::Current,
        };
        with_app_records(records.as_deref(), || {
            for pass in ["cold", "warm"] {
                let started = Instant::now();
                let list = list_connected_session_targets(
                    &source,
                    runtime,
                    &HashSet::new(),
                    50,
                    20,
                    &HashSet::new(),
                )
                .unwrap();
                let ms = started.elapsed().as_millis();
                // One session to follow, by its id's first characters: is it the person's,
                // and does Luca's list (automated runs left out) carry it?
                if let Ok(prefix) = std::env::var("WP75_FOLLOW_SESSION") {
                    let follows = |list: &RuntimeTaskTargetListV1| {
                        list.candidates
                            .iter()
                            .find(|c| {
                                c.target
                                    .provider_session_id
                                    .to_string()
                                    .starts_with(&prefix)
                            })
                            .map(|c| if c.automated { "automated" } else { "person" })
                            .unwrap_or("not listed")
                    };
                    let luca = list_connected_session_targets(
                        &source,
                        runtime,
                        &HashSet::new(),
                        50,
                        0,
                        &HashSet::new(),
                    )
                    .unwrap();
                    println!(
                        "{runtime} {pass}: followed session on the page: {}; on Luca's list: {}",
                        follows(&list),
                        follows(&luca)
                    );
                }
                let people = list.candidates.iter().filter(|c| !c.automated);
                let named = people.clone().filter(|c| c.titled).count();
                println!(
                    "{runtime} {pass}: listed_people={} named_people={named} listed_automated={} automated_beyond={} truncated={} ms={ms}",
                    people.count(),
                    list.candidates.iter().filter(|c| c.automated).count(),
                    list.automated_count,
                    list.truncated,
                );
            }
        });
    }
}
