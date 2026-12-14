//! Pure notifications and disposable app-owned purpose metadata only.
use super::*;
use crate::luca::companion_awareness::native_profile::NativeProfileObservationClassV1;
const UUID:&str="aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
fn selection(root:&Path,resident:char)->NativeProfileSelectionV1 {
    let owner=Hex64::parse("11".repeat(32)).unwrap();let resident=Hex64::parse(resident.to_string().repeat(64)).unwrap();let device=OpaqueId::parse("internal-device").unwrap();
    let source=NativeProfileSelectionV1::source_id_for_selection(&owner,&resident,&device,root,NativeProfileKindV1::CodexSessions,NativeProfileObservationClassV1::Metadata).unwrap();
    NativeProfileSelectionV1::new(AwarenessGrantKeyV1 {source:AwarenessSourceKeyV1 {owner_pubkey:owner,source_id:source,device_id:device},resident_pubkey:resident},
        root.to_owned(),NativeProfileKindV1::CodexSessions,NativeProfileObservationClassV1::Metadata).unwrap()
}
#[test]
fn notifications_are_known_child_only_and_exclusion_tokens_are_profile_scoped() {
    let profile=selection(Path::new("/synthetic/chosen/sessions"),'2');
    let child=format!("2026/10/08/rollout-2026-10-08T10-00-00-{UUID}.jsonl");
    let event=Event::new(EventKind::Any).add_path(profile.transcript_root().join(&child))
        .add_path(profile.transcript_root().join("credentials.json"))
        .add_path(Path::new("/synthetic/other/sessions").join(&child));
    assert_eq!(relevant_children(&event,&profile),vec![child]);
    let other=selection(Path::new("/synthetic/other/sessions"),'2');
    assert_ne!(profile.exclusion_token(UUID).unwrap(),other.exclusion_token(UUID).unwrap());
    assert_ne!(profile.exclusion_token(UUID).unwrap(),selection(profile.transcript_root(),'3').exclusion_token(UUID).unwrap());
    assert!(relevant_children(&Event::new(EventKind::Access(notify::event::AccessKind::Any)).add_path(event.paths[0].clone()),&profile).is_empty());
    assert!(scope_gap(&Event::new(EventKind::Other).set_flag(notify::event::Flag::Rescan),&profile));
    assert!(scope_gap(&Event::new(EventKind::Remove(notify::event::RemoveKind::Folder)).add_path(profile.transcript_root().to_owned()),&profile));
}
#[test]
fn complete_purpose_reader_rejects_partial_unknown_and_late_records() {
    let temp=tempfile::tempdir_in("/tmp").unwrap();let root=temp.path().canonicalize().unwrap();
    let directory=root.join("luca/runtime-session-purposes");fs::create_dir_all(&directory).unwrap();
    let path=directory.join(format!("{}.jsonl","11".repeat(32)));
    let good=format!("{{\"protocol\":\"polyphonic.runtime-session-purpose.v1\",\"providerSessionId\":\"{UUID}\",\"runtimeFamily\":\"codex\",\"purpose\":\"continuity_internal\"}}\n");
    fs::write(&path,&good).unwrap();
    #[cfg(unix)] {use std::os::unix::fs::PermissionsExt;fs::set_permissions(&directory,fs::Permissions::from_mode(0o700)).unwrap();fs::set_permissions(&path,fs::Permissions::from_mode(0o600)).unwrap();}
    let deadline=||Instant::now()+Duration::from_secs(1);
    assert!(read_complete_exclusions(&root.join("missing-app"),"codex",deadline()).is_err());
    assert_eq!(read_complete_exclusions(&root,"codex",deadline()).unwrap(),HashSet::from([UUID.to_owned()]));
    fs::write(&path,format!("{good}{{unfinished")).unwrap();assert!(read_complete_exclusions(&root,"codex",deadline()).is_err());
    fs::write(&path,good.replace("continuity_internal","unknown_purpose")).unwrap();assert!(read_complete_exclusions(&root,"codex",deadline()).is_err());
    fs::write(&path,good).unwrap();assert!(read_complete_exclusions(&root,"codex",Instant::now()).is_err());
}

#[test]
#[cfg(target_os = "macos")]
fn native_watcher_delivers_changed_session_without_a_scan_or_project_selection() {
    let temp = tempfile::tempdir().unwrap();
    let root = temp.path().canonicalize().unwrap();
    let profile = selection(&root, '2');
    let child = format!("2026/10/08/rollout-2026-10-08T10-00-00-{UUID}.jsonl");
    fs::create_dir_all(root.join("2026/10/08")).unwrap();
    let (commands, received) = mpsc::sync_channel(16);
    let (wake, _events) = mpsc::sync_channel(1);
    let shared = Arc::new(Shared {
        facts: Arc::new(Mutex::new(MaterialBook::default())),
        priority: Mutex::new(VecDeque::new()),
        closing: AtomicBool::new(false),
        wake,
        machine_stops: Arc::new(MachineSourceStopsV1::default()),
    });
    let fault = Arc::new(AtomicBool::new(false));
    let _watcher = start_watcher(&profile, &commands, &shared, &fault).unwrap();
    fs::write(root.join(&child), "DISPOSABLE_NOTIFICATION_SENTINEL\n").unwrap();
    let deadline = Instant::now() + Duration::from_secs(15);
    loop {
        let event = received
            .recv_timeout(deadline.saturating_duration_since(Instant::now()))
            .expect("native session change must reach the collector");
        if let Command::ProfileChanged(key, relative) = event.command {
            assert_eq!(&key, profile.grant_key());
            assert_eq!(relative, child);
            assert!(!fault.load(Ordering::Acquire));
            break;
        }
    }
}

/// Polyphonic's complete purpose ledger, written as the host writes it, private.
fn private_ledger(app_data:&Path,ids:&[&str]) {
    let directory=app_data.join("luca/runtime-session-purposes");fs::create_dir_all(&directory).unwrap();
    let path=directory.join(format!("{}.jsonl","11".repeat(32)));
    let rows=ids.iter().map(|id|format!("{{\"protocol\":\"polyphonic.runtime-session-purpose.v1\",\"providerSessionId\":\"{id}\",\"runtimeFamily\":\"codex\",\"purpose\":\"continuity_internal\"}}\n")).collect::<String>();
    fs::write(&path,rows).unwrap();
    #[cfg(unix)] {use std::os::unix::fs::PermissionsExt;fs::set_permissions(&directory,fs::Permissions::from_mode(0o700)).unwrap();fs::set_permissions(&path,fs::Permissions::from_mode(0o600)).unwrap();}
}

/// Proof (f), awareness: following, initial context and source material read
/// one joined set, Polyphonic's ledger plus Codex's copies for that profile.
#[test]
fn awareness_exclusions_join_codex_copies_for_the_profile_being_read() {
    use crate::luca::codex_copies::tests::{SyntheticCodexProfile,COPY_ID,REAL_ID};
    let temp=tempfile::tempdir_in("/tmp").unwrap();let app_data=temp.path().canonicalize().unwrap();
    private_ledger(&app_data,&[UUID]);
    let profile=SyntheticCodexProfile::new();
    let deadline=||Instant::now()+Duration::from_secs(1);
    let followed=selection(&profile.sessions,'2');
    let read=|family:&str|read_complete_exclusions_for(&app_data,family,Some(followed.transcript_root()),deadline());
    assert_eq!(read("codex").unwrap(),HashSet::from([UUID.to_owned()]),"no record: as today");
    profile.record_copies(&[COPY_ID]);
    assert_eq!(read("codex").unwrap(),HashSet::from([UUID.to_owned(),COPY_ID.to_owned()]));
    assert!(!read("codex").unwrap().contains(REAL_ID));
    assert!(read("claude_code").unwrap().is_empty(),"only Codex has copies");
    assert_eq!(read_complete_exclusions_for(&app_data,"codex",None,deadline()).unwrap(),HashSet::from([UUID.to_owned()]));
    // An unreadable copy record denies, as an unreadable ledger does.
    profile.write_record_bytes(b"{\"records\": [{\"imported_thread_id\": \"not-a-uuid\"}]}");
    assert!(matches!(read("codex"),Err(AwarenessStoreError::Unavailable)));
    profile.record_copies(&[COPY_ID]);
    assert!(read_complete_exclusions_for(&app_data,"codex",Some(followed.transcript_root()),Instant::now()).is_err());
    // A followed profile's purpose facts carry the copy, so its file events are left out.
    let facts=NativeProfilePurposeFactsV1::new(&followed,crate::luca::continuity_jobs::current_canonical_timestamp().unwrap(),read("codex").unwrap()).unwrap();
    assert!(format!("{facts:?}").contains("exclusion_count: 2"));
}

/// A picked Codex chat, chosen the way the picker chooses it (its own folder).
fn pick(sessions:&Path,locator:&str)->SelectedSourceSelectionV1 {
    let path=sessions.join(locator);
    let (root,relative)=(path.parent().unwrap().to_path_buf(),path.file_name().unwrap().to_str().unwrap().to_owned());
    let class=SelectedSourceClassV1::CodexSessionMetadata;
    let owner=Hex64::parse("11".repeat(32)).unwrap();let device=OpaqueId::parse("internal-device").unwrap();
    let key=AwarenessGrantKeyV1 {source:AwarenessSourceKeyV1 {owner_pubkey:owner,source_id:class.source_id(&root,&relative).unwrap(),device_id:device},
        resident_pubkey:Hex64::parse("22".repeat(32)).unwrap()};
    SelectedSourceSelectionV1::new(key,class,root,relative).unwrap()
}
/// The picked chat's state, and whether its handle accepts the set, as resume and refresh see them.
fn picked_state(selection:&SelectedSourceSelectionV1,own:&HashSet<String>)->Result<(AwarenessMaterialStateV1,usize),AwarenessStoreError> {
    let mut excluded=own.clone();
    selection.exclude_if_codex_copy(&mut excluded,Instant::now()+Duration::from_secs(5))?;
    let (root,relative)=selection.metadata_locator();
    crate::luca::companion_awareness::native_work::NativeWorkHandleV1::new(selection.key().clone(),root.to_owned(),relative.to_owned(),
        luca_protocol::ConnectedBrainSourceKindV1::CodexHistory,crate::luca::companion_awareness::native_work::NativeObservationClassV1::Metadata,excluded.clone())?;
    Ok((selection.safe_exclusion_scope(&excluded)?.material.material_state,excluded.len()))
}

/// Proof (f), awareness: a picked Codex chat that is a copy is excluded.
#[test]
fn a_picked_codex_copy_is_excluded() {
    use crate::luca::codex_copies::tests::{SyntheticCodexProfile,COPY_ID,REAL_ID};
    let profile=SyntheticCodexProfile::new();
    let (copy,real)=(pick(&profile.sessions,&profile.write_chat(COPY_ID,"A chat Codex copied in.")),pick(&profile.sessions,&profile.write_chat(REAL_ID,"A chat made in Codex.")));
    assert_eq!(copy.codex_sessions_root(),Some(profile.sessions.as_path()));
    let own=HashSet::new();
    assert_eq!(picked_state(&copy,&own).unwrap().0,AwarenessMaterialStateV1::Available,"no record: as today");
    profile.record_copies(&[COPY_ID]);
    assert_eq!(picked_state(&copy,&own).unwrap().0,AwarenessMaterialStateV1::Excluded);
    assert_eq!(picked_state(&real,&own).unwrap().0,AwarenessMaterialStateV1::Available);
    profile.write_record_bytes(b"{\"records\": [{\"imported_thread_id\": 7}]}");
    assert!(matches!(picked_state(&real,&own),Err(AwarenessStoreError::Unavailable)),"strict: withheld");
}

/// WP-90 ruling: 5,000 copies plus Polyphonic's own sessions, and following
/// and exact picks still work; past the copy limit, both are withheld.
#[test]
fn awareness_works_with_five_thousand_copies_and_withholds_past_the_limit() {
    use crate::luca::codex_copies::{tests::{many_ids,SyntheticCodexProfile,COPY_ID,REAL_ID},MAX_COPY_IDS};
    let temp=tempfile::tempdir_in("/tmp").unwrap();let app_data=temp.path().canonicalize().unwrap();
    private_ledger(&app_data,&[UUID]);
    let profile=SyntheticCodexProfile::new();
    let (copy,real)=(pick(&profile.sessions,&profile.write_chat(COPY_ID,"A chat Codex copied in.")),pick(&profile.sessions,&profile.write_chat(REAL_ID,"A chat made in Codex.")));
    let mut ids=many_ids(4_999);ids.push(COPY_ID.to_owned());
    profile.record_many(&ids);
    let followed=selection(&profile.sessions,'2');
    let read=||read_complete_exclusions_for(&app_data,"codex",Some(followed.transcript_root()),Instant::now()+Duration::from_secs(5));
    // Following: one set of 5,001 (one own session, 5,000 copies) is accepted.
    let excluded=read().unwrap();
    assert_eq!(excluded.len(),5_001);
    let facts=NativeProfilePurposeFactsV1::new(&followed,crate::luca::continuity_jobs::current_canonical_timestamp().unwrap(),excluded).unwrap();
    assert!(format!("{facts:?}").contains("exclusion_count: 5001"));
    // Exact picks: the real chat works, the copy is refused, each handle's set stays tiny.
    let own=HashSet::from([UUID.to_owned()]);
    assert_eq!(picked_state(&real,&own).unwrap(),(AwarenessMaterialStateV1::Available,1));
    assert_eq!(picked_state(&copy,&own).unwrap(),(AwarenessMaterialStateV1::Excluded,2));
    // Retained source facts read the full joined set, under the raised limit.
    let joined=read_complete_exclusions_for(&app_data,"codex",copy.codex_sessions_root(),Instant::now()+Duration::from_secs(5)).unwrap();
    assert_eq!(copy.safe_exclusion_scope(&joined).unwrap().material.material_state,AwarenessMaterialStateV1::Excluded);
    assert_eq!(real.safe_exclusion_scope(&joined).unwrap().material.material_state,AwarenessMaterialStateV1::Available);
    // Past the copy limit the record can't be read safely: both withhold.
    profile.record_many(&many_ids(MAX_COPY_IDS+1));
    assert!(matches!(read(),Err(AwarenessStoreError::Unavailable)));
    assert!(matches!(picked_state(&real,&own),Err(AwarenessStoreError::Unavailable)));
}

/// Pins the join in the desktop following binding (`profile_purpose`): the
/// followed profile's purpose facts carry Codex's copies, and an unreadable
/// record withholds them.
#[test]
fn the_desktop_following_binding_joins_codex_copies() {
    use crate::luca::codex_copies::tests::{with_app_data,SyntheticCodexProfile,COPY_ID};
    let temp=tempfile::tempdir_in("/tmp").unwrap();let app_data=temp.path().canonicalize().unwrap();
    private_ledger(&app_data,&[UUID]);
    let profile=SyntheticCodexProfile::new();
    let followed=selection(&profile.sessions,'2');
    let state=crate::app_state::build_isolated_test_app_state();
    let purpose=desktop_source_bindings().profile_purpose;
    let now=crate::luca::continuity_jobs::current_canonical_timestamp().unwrap();
    let facts=||with_app_data(&app_data,||purpose(&state,&followed,&now)).map(|facts|format!("{facts:?}"));
    assert!(facts().unwrap().contains("exclusion_count: 1"),"no record: as today");
    profile.record_copies(&[COPY_ID]);
    assert!(facts().unwrap().contains("exclusion_count: 2"));
    profile.write_record_bytes(br#"{"records": [{"imported_thread_id": 7}]}"#);
    assert!(facts().is_none(),"strict: withheld");
}
