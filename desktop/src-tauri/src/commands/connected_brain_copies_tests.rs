//! Brain never shows Codex's copies of other apps' chats.
//! Synthetic Codex profiles in temp folders only.
use super::*;
use crate::luca::codex_copies::tests::{SyntheticCodexProfile, COPY_ID, REAL_ID};

/// Proof (f), Brain: the session rail and its context never show Codex's
/// copies; an unreadable copy record leaves Brain as it is today.
#[test]
fn brain_leaves_codex_copies_out() {
    let profile = SyntheticCodexProfile::new();
    let copy = profile.write_chat(COPY_ID, "A chat Codex copied in.");
    profile.write_chat(REAL_ID, "A chat made in Codex.");
    let source = OpaqueId::parse("connected-synthetic-brain").unwrap();
    let own = HashSet::new();
    let excluded = || {
        source_exclusions(&own, ConnectedBrainSourceKindV1::CodexHistory, || {
            Some(profile.sessions.clone())
        })
    };
    let titles = |excluded: &HashSet<String>| {
        connected_brain::list_native_sessions(
            &profile.sessions,
            ConnectedBrainSourceKindV1::CodexHistory,
            &source,
            &mut connected_brain::SessionReadBudget::for_rail_list(),
            excluded,
        )
        .unwrap()
        .sessions
        .into_iter()
        .map(|session| session.title)
        .collect::<HashSet<_>>()
    };
    let copy_session = connected_brain::native_session_opaque_id(&source, &copy).unwrap();
    let context = |excluded: &HashSet<String>| {
        connected_brain::context_for_native_session(
            &profile.sessions,
            ConnectedBrainSourceKindV1::CodexHistory,
            &source,
            &copy_session,
            excluded,
        )
        .unwrap()
        .is_some()
    };
    let both = HashSet::from([
        "A chat Codex copied in.".to_owned(),
        "A chat made in Codex.".to_owned(),
    ]);
    assert_eq!(titles(&excluded()), both);
    assert!(context(&excluded()));
    profile.record_copies(&[COPY_ID]);
    assert_eq!(
        titles(&excluded()),
        HashSet::from(["A chat made in Codex.".to_owned()])
    );
    assert!(!context(&excluded()));
    // Claude Code sources are never asked for a Codex folder.
    let claude = source_exclusions(&own, ConnectedBrainSourceKindV1::ClaudeHistory, || {
        panic!("a Claude Code source has no Codex copy record")
    });
    assert!(claude.is_empty());
    // Best effort: an unreadable record, or a source whose folder can't be
    // read, leaves the list as it is today.
    profile.write_record_bytes(b"{\"records\": {}}");
    assert_eq!(titles(&excluded()), both);
    assert_eq!(
        source_exclusions(&own, ConnectedBrainSourceKindV1::CodexHistory, || None),
        own
    );
}
