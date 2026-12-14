//! Hand-offs never offer or send to Codex's copies of other apps' chats.
//! Synthetic Codex profiles in temp folders only.
use super::*;
use crate::luca::codex_copies::{
    tests::{SyntheticCodexProfile, COPY_ID, REAL_ID},
    COPY_REFUSAL,
};

struct CopyFixture {
    profile: SyntheticCodexProfile,
    _work: TempDir,
    source: RuntimeTaskTargetSourceV1,
}

impl CopyFixture {
    /// A Codex profile holding one copy (older) and one real chat (newer),
    /// both made by the Codex app, in the same folder.
    fn new() -> Self {
        Self::in_profile(SyntheticCodexProfile::new())
    }

    fn in_profile(profile: SyntheticCodexProfile) -> Self {
        let work = tempdir().unwrap();
        let folder = work.path().canonicalize().unwrap();
        for (id, minute) in [(COPY_ID, "01"), (REAL_ID, "02")] {
            let path = profile.sessions.join(locator(id, minute));
            fs::create_dir_all(path.parent().unwrap()).unwrap();
            fs::write(
                &path,
                format!(
                    "{}\n",
                    serde_json::json!({"type": "session_meta", "payload": {
                        "id": id, "cwd": folder, "source": "vscode", "originator": "Codex Desktop"}})
                ),
            )
            .unwrap();
            let file = fs::File::options().write(true).open(&path).unwrap();
            let at = SystemTime::UNIX_EPOCH
                + Duration::from_secs(1_765_656_000 + if id == COPY_ID { 0 } else { 60 });
            file.set_modified(at).unwrap();
        }
        let source = RuntimeTaskTargetSourceV1 {
            source_id: OpaqueId::parse("connected-synthetic-copy-proof").unwrap(),
            source_kind: ConnectedBrainSourceKindV1::CodexHistory,
            canonical_root: profile.sessions.clone(),
            status: ConnectedBrainSourceStatusV1::Current,
        };
        Self {
            profile,
            _work: work,
            source,
        }
    }

    fn session_ref(&self, id: &str) -> OpaqueId {
        let minute = if id == COPY_ID { "01" } else { "02" };
        native_session_opaque_id(&self.source.source_id, &locator(id, minute)).unwrap()
    }

    fn list(&self, excluded: &HashSet<String>) -> Result<RuntimeTaskTargetListV1, String> {
        list_connected_session_targets(&self.source, "codex", excluded, 20, 0, &HashSet::new())
    }

    fn listed_ids(&self) -> Vec<String> {
        self.list(&HashSet::new())
            .unwrap()
            .candidates
            .iter()
            .map(|candidate| candidate.target.provider_session_id.to_string())
            .collect()
    }

    fn resolve(
        &self,
        id: &str,
        excluded: &HashSet<String>,
    ) -> Result<RuntimeTaskExistingTargetV1, String> {
        resolve_connected_session_target(
            &self.source,
            &self.session_ref(id),
            "codex",
            None,
            excluded,
        )
    }
}

fn locator(id: &str, minute: &str) -> String {
    format!("2026/12/13/rollout-2026-12-13T20-{minute}-00-{id}.jsonl")
}

/// Every field a person or Luca could see of a listed chat.
fn projection(list: &RuntimeTaskTargetListV1) -> Vec<String> {
    let mut rows = list
        .candidates
        .iter()
        .map(|candidate| {
            format!(
                "{}|{}|{}|{}|{}|{}|{:?}|{:?}|{}",
                candidate.target.provider_session_id,
                candidate.session_ref.as_str(),
                candidate.label,
                candidate.titled,
                candidate.automated,
                candidate.workspace_basename,
                candidate.updated_at,
                candidate.codex_origin,
                candidate.claude_can_continue,
            )
        })
        .collect::<Vec<_>>();
    rows.push(format!("{}|{}", list.truncated, list.automated_count));
    rows
}

/// Proof (a) and (d).
#[test]
fn copies_are_left_out_of_the_handoff_list_and_no_record_changes_nothing() {
    let fixture = CopyFixture::new();
    // (d) No record: both chats, newest first, exactly as before.
    let today = fixture.list(&HashSet::new()).unwrap();
    assert_eq!(fixture.listed_ids(), vec![REAL_ID, COPY_ID]);
    fixture.profile.record_copies(&[]);
    assert_eq!(
        projection(&fixture.list(&HashSet::new()).unwrap()),
        projection(&today)
    );
    fs::remove_file(fixture.profile.record_path()).unwrap();
    assert_eq!(
        projection(&fixture.list(&HashSet::new()).unwrap()),
        projection(&today)
    );
    // (a) The copy is left out, silently; the real chat in the same folder stays.
    fixture.profile.record_copies(&[COPY_ID]);
    let listed = fixture.list(&HashSet::new()).unwrap();
    assert_eq!(fixture.listed_ids(), vec![REAL_ID]);
    assert!(!listed.truncated);
    assert_eq!(listed.automated_count, 0);
    assert_eq!(projection(&listed)[0], projection(&today)[0]);
    // Polyphonic's own exclusions still apply beside the copies.
    let own = HashSet::from([REAL_ID.to_owned()]);
    assert!(fixture.list(&own).unwrap().candidates.is_empty());
}

/// WP-90 ruling 3: the record in the Codex home is found whatever its
/// `sessions` links to, so hand-offs still leave copies out and refuse them.
#[test]
fn handoffs_find_the_record_in_the_codex_home_whatever_sessions_links_to() {
    for (layout, profile) in SyntheticCodexProfile::every_layout() {
        let fixture = CopyFixture::in_profile(profile);
        let before_record = fixture.resolve(COPY_ID, &HashSet::new()).unwrap();
        fixture.profile.record_copies(&[COPY_ID]);
        fixture.profile.as_codex_home(|| {
            assert_eq!(fixture.listed_ids(), vec![REAL_ID], "{layout}");
            assert_eq!(
                fixture.resolve(COPY_ID, &HashSet::new()).err().as_deref(),
                Some(COPY_REFUSAL),
                "{layout}"
            );
            assert_eq!(
                revalidate_connected_session_target(
                    &fixture.source,
                    &before_record,
                    None,
                    &HashSet::new()
                )
                .err()
                .as_deref(),
                Some(COPY_REFUSAL),
                "{layout}"
            );
        });
    }
}

/// Proof (b): resolve and the recheck refuse a copy with decision 6's words.
#[test]
fn a_send_aimed_at_a_copy_is_refused_in_plain_words() {
    let fixture = CopyFixture::new();
    let before_record = fixture.resolve(COPY_ID, &HashSet::new()).unwrap();
    fixture.profile.record_copies(&[COPY_ID]);
    assert_eq!(
        fixture.resolve(COPY_ID, &HashSet::new()).err().as_deref(),
        Some(COPY_REFUSAL)
    );
    assert_eq!(
        revalidate_connected_session_target(&fixture.source, &before_record, None, &HashSet::new())
            .err()
            .as_deref(),
        Some(COPY_REFUSAL)
    );
    assert_eq!(
        COPY_REFUSAL,
        "That chat is a copy Codex made of a chat from another app. Send to the original chat instead."
    );
    // The real chat beside it still resolves and passes the recheck.
    let real = fixture.resolve(REAL_ID, &HashSet::new()).unwrap();
    revalidate_connected_session_target(&fixture.source, &real, None, &HashSet::new()).unwrap();
    real.require_codex_app_queue().unwrap();
    // Polyphonic's own sessions keep their current refusal, copy or not.
    let own = HashSet::from([COPY_ID.to_owned()]);
    let refused = fixture.resolve(COPY_ID, &own).err().unwrap();
    assert!(
        refused.contains("missing, excluded, or invalid"),
        "{refused}"
    );
    let refused = revalidate_connected_session_target(&fixture.source, &before_record, None, &own)
        .err()
        .unwrap();
    assert!(
        refused.contains("missing, excluded, or invalid"),
        "{refused}"
    );
}

/// Proof (c): a copy recorded between listing and sending is refused at the recheck.
#[test]
fn a_copy_recorded_after_listing_is_refused_at_the_recheck() {
    let fixture = CopyFixture::new();
    let listed = fixture.list(&HashSet::new()).unwrap();
    let copy = listed
        .candidates
        .iter()
        .find(|candidate| candidate.target.provider_session_id.to_string() == COPY_ID)
        .unwrap()
        .target
        .clone();
    revalidate_connected_session_target(&fixture.source, &copy, None, &HashSet::new()).unwrap();
    fixture.profile.record_copies(&[COPY_ID]);
    assert_eq!(
        revalidate_connected_session_target(&fixture.source, &copy, None, &HashSet::new())
            .err()
            .as_deref(),
        Some(COPY_REFUSAL)
    );
    // Reading the one chat (the owner's dashboard) goes through the same recheck.
    assert_eq!(
        copy.visible_messages(&fixture.source, &HashSet::new())
            .err()
            .as_deref(),
        Some(COPY_REFUSAL)
    );
}

/// Proof (e), strict: a record that can't be read safely withholds Codex chats
/// with the words an unreadable exclusion set already gives.
#[test]
fn an_unreadable_record_withholds_codex_chats_from_handoffs() {
    let fixture = CopyFixture::new();
    let real = fixture.resolve(REAL_ID, &HashSet::new()).unwrap();
    let unreadable: [&[u8]; 4] = [
        b"not json",
        br#"{"detected_connector_records": []}"#,
        br#"{"records": [{"imported_thread_id": 7}]}"#,
        br#"{"records": [{"imported_thread_id": "not-a-uuid"}]}"#,
    ];
    for bytes in unreadable {
        fixture.profile.write_record_bytes(bytes);
        assert_eq!(
            fixture.list(&HashSet::new()).err().as_deref(),
            Some(EXCLUSIONS_UNAVAILABLE)
        );
        assert_eq!(
            fixture.resolve(REAL_ID, &HashSet::new()).err().as_deref(),
            Some(EXCLUSIONS_UNAVAILABLE)
        );
        assert_eq!(
            revalidate_connected_session_target(&fixture.source, &real, None, &HashSet::new())
                .err()
                .as_deref(),
            Some(EXCLUSIONS_UNAVAILABLE)
        );
    }
    // A row that names no thread is skipped, not unreadable (ruling 4).
    fixture
        .profile
        .write_record_bytes(br#"{"records": [{"title": "no id"}, {"imported_thread_id": ""}]}"#);
    assert_eq!(fixture.listed_ids(), vec![REAL_ID, COPY_ID]);
    // Past the copy limit.
    fixture
        .profile
        .record_many(&crate::luca::codex_copies::tests::many_ids(
            crate::luca::codex_copies::MAX_COPY_IDS + 1,
        ));
    assert_eq!(
        fixture.list(&HashSet::new()).err().as_deref(),
        Some(EXCLUSIONS_UNAVAILABLE)
    );
    // A folder where the record should be.
    fs::remove_file(fixture.profile.record_path()).unwrap();
    fs::create_dir(fixture.profile.record_path()).unwrap();
    assert_eq!(
        fixture.list(&HashSet::new()).err().as_deref(),
        Some(EXCLUSIONS_UNAVAILABLE)
    );
}

/// Proof (g): listing, resolving and rechecking never change Codex's record.
#[test]
fn handoffs_leave_the_record_untouched() {
    let fixture = CopyFixture::new();
    fixture.profile.record_copies(&[COPY_ID]);
    let bytes = fs::read(fixture.profile.record_path()).unwrap();
    let modified = fs::metadata(fixture.profile.record_path())
        .unwrap()
        .modified()
        .unwrap();
    let real = fixture.resolve(REAL_ID, &HashSet::new()).unwrap();
    fixture.list(&HashSet::new()).unwrap();
    let _ = fixture.resolve(COPY_ID, &HashSet::new());
    revalidate_connected_session_target(&fixture.source, &real, None, &HashSet::new()).unwrap();
    assert_eq!(fs::read(fixture.profile.record_path()).unwrap(), bytes);
    assert_eq!(
        fs::metadata(fixture.profile.record_path())
            .unwrap()
            .modified()
            .unwrap(),
        modified
    );
}
