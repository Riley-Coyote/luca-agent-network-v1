use super::{
    protocol::{self, Page, Scope, Section},
    Binding,
};
use serde_json::json;

fn scope() -> Scope {
    Scope {
        agent_id: "wren".into(),
        person_id: "pat-example".into(),
        project_scope: "lighthouse".into(),
    }
}
fn sample() -> serde_json::Value {
    json!({"protocol_version":1,"mnemos_version":"0.6.7","schema_version":19,
    "scope":scope(),"section":"notes","limit":50,"items":[{"id":"internal-id","text":"The first line","author":"resident","extra":"not for the view"}],
    "truncated":true,"next_cursor":"cGFnZQ"})
}
fn project(v: &serde_json::Value) -> Result<Page, String> {
    protocol::project(
        &serde_json::to_vec(v).unwrap(),
        &scope(),
        "first",
        Section::Notes,
    )
}
#[test]
fn exact_scope_and_bounded_projection() {
    let orig = sample();
    let v = serde_json::to_value(project(&orig).unwrap()).unwrap();
    assert_eq!(v["items"][0]["text"], "The first line");
    assert!(v["items"][0].get("author").is_none());
    let mut known = orig.clone();
    known["items"][0]["author"] = json!("person");
    assert_eq!(
        serde_json::to_value(project(&known).unwrap()).unwrap()["items"][0]["author"],
        "person"
    );
    assert!(!v.to_string().contains("internal-id") && !v.to_string().contains("not for the view"));
    for flag in [json!(false), json!(true), json!("false"), json!(null)] {
        let mut value = orig.clone();
        value["items"][0]["clipped"] = flag.clone();
        match flag.as_bool() {
            Some(mark) => assert_eq!(
                serde_json::to_value(project(&value).unwrap()).unwrap()["items"][0]["clipped"],
                mark
            ),
            None => assert!(project(&value).is_err()),
        }
    }
    let mut wire = serde_json::to_vec(&orig).unwrap();
    wire.resize(protocol::MAX_REPLY, b' ');
    let check = |wire: &[u8]| protocol::project(wire, &scope(), "first", Section::Notes);
    assert!(check(&wire).is_ok());
    wire.push(b'\n');
    assert!(check(&wire).is_ok());
    wire.pop();
    wire.push(b' ');
    assert!(check(&wire).is_err());
    wire.push(b'\n');
    assert!(check(&wire).is_err());
    for key in ["agent_id", "person_id", "project_scope"] {
        let mut other = orig.clone();
        other["scope"][key] = json!("elsewhere");
        assert!(project(&other).is_err());
    }
    for (key, value) in [
        ("protocol_version", json!(2)),
        ("schema_version", json!(null)),
        ("section", json!("journal")),
        ("limit", json!(200)),
        ("truncated", json!(false)),
    ] {
        let mut wrong = orig.clone();
        wrong[key] = value;
        assert!(project(&wrong).is_err());
    }
    let mut large = orig;
    large["items"][0]["text"] = json!("x".repeat(16385));
    assert!(project(&large).is_err());
    assert!(protocol::project(
        &vec![b'x'; protocol::MAX_REPLY + 2],
        &scope(),
        "first",
        Section::Notes
    )
    .is_err());
}
#[test]
fn cursor_does_not_cross_a_grant_or_section() {
    let Page::Items {
        next_cursor: Some(cursor),
        ..
    } = project(&sample()).unwrap()
    else {
        panic!("missing page")
    };
    assert_eq!(
        protocol::cursor_for("first", Section::Notes, &cursor).unwrap(),
        "cGFnZQ"
    );
    assert!(protocol::cursor_for("second", Section::Notes, &cursor).is_err());
    assert!(protocol::cursor_for("first", Section::Journal, &cursor).is_err());
    assert!(protocol::cursor_for("first", Section::Summary, "first:summary:x").is_err());
    for (length, allowed) in [(0, false), (1, true), (1024, true), (1025, false)] {
        let token = "a".repeat(length);
        let mut reply = sample();
        reply["next_cursor"] = json!(token);
        assert_eq!(project(&reply).is_ok(), allowed);
        assert_eq!(
            protocol::cursor_for("first", Section::Notes, &format!("first:notes:{token}")).is_ok(),
            allowed
        );
    }
}
#[test]
fn refuse_noncanonical_ids() {
    for id in ["", "Wren", " a", "a/other", "-other", "other-", "a b"] {
        let mut s = scope();
        s.agent_id = id.into();
        assert!(!s.valid());
    }
    assert!(scope().valid());
    for (value, valid) in [
        ("_".into(), true),
        ("a--b_2".into(), true),
        ("a".repeat(128), true),
        ("a".repeat(129), false),
        ("a\n".into(), false),
    ] {
        assert_eq!(
            Scope {
                person_id: value,
                ..scope()
            }
            .valid(),
            valid
        );
    }
}
#[test]
fn a_managed_provider_is_not_a_local_memory_resident() {
    use crate::managed_agents::BackendKind;
    assert!(super::require_local(&BackendKind::Local).is_ok());
    assert!(super::require_local(&BackendKind::Provider {
        id: "external".into(),
        config: json!({})
    })
    .is_err());
}
#[test]
fn stored_approval_is_not_a_different_owner_or_resident() {
    let tmp = tempfile::tempdir().unwrap();
    let file = tmp.path().join("store.db");
    std::fs::write(&file, b"synthetic").unwrap();
    let b = Binding::selected("owner".into(), "resident".into(), scope(), &file).unwrap();
    let config = tmp.path().join("binding.json");
    std::fs::write(&config, serde_json::to_vec(&b).unwrap()).unwrap();
    assert!(super::load(&config, &("other".into(), "resident".into())).is_err());
    assert!(super::load(&config, &("owner".into(), "other".into())).is_err());
    assert_eq!(
        super::load(&config, &("owner".into(), "resident".into()))
            .unwrap()
            .unwrap()
            .grant,
        b.grant
    );
}
#[cfg(unix)]
#[test]
fn replaced_or_redirected_store_needs_new_consent() {
    let tmp = tempfile::tempdir().unwrap();
    let file = tmp.path().join("store.db");
    std::fs::write(&file, b"a").unwrap();
    let b = Binding::selected("owner".into(), "resident".into(), scope(), &file).unwrap();
    assert!(b.same_file());
    let other = tmp.path().join("other");
    std::fs::write(&other, b"b").unwrap();
    std::fs::rename(&other, &file).unwrap();
    assert!(!b.same_file());
    std::fs::rename(&file, &other).unwrap();
    std::os::unix::fs::symlink(&other, &file).unwrap();
    assert!(!b.same_file());
}
#[test]
fn artifact_matches_the_compiled_pin() {
    use sha2::{Digest, Sha256};
    assert_eq!(
        hex::encode(Sha256::digest(include_bytes!(
            "../../../helpers/mnemos-read-view.pyz"
        ))),
        include_str!("reader.sha256").trim()
    );
}
#[cfg(unix)]
#[test]
fn oversized_or_symlinked_connection_is_unavailable() {
    let tmp = tempfile::tempdir().unwrap();
    let key = ("owner".into(), "resident".into());
    let cfg = tmp.path().join("binding.json");
    assert!(super::load(&cfg, &key).unwrap().is_none());
    std::fs::write(&cfg, vec![b' '; 8193]).unwrap();
    assert!(super::load(&cfg, &key).is_err());
    let link = tmp.path().join("link.json");
    std::os::unix::fs::symlink(&cfg, &link).unwrap();
    assert!(super::load(&link, &key).is_err());
}
/// (a) The Mac gives a disk a new device number when it mounts it: a record
/// made before a restart still names the same file.
#[cfg(unix)]
#[test]
fn a_restart_that_renumbers_the_disk_keeps_the_same_file() {
    let tmp = tempfile::tempdir().unwrap();
    let file = tmp.path().join("store.db");
    std::fs::write(&file, b"a").unwrap();
    let mut b = Binding::selected("owner".into(), "resident".into(), scope(), &file).unwrap();
    b.device ^= 1;
    assert!(b.same_file());
}

/// A record as the app wrote it before birth times were kept, for the
/// temporary store at `file`.
#[cfg(unix)]
fn old_record(file: &std::path::Path, device: u64, inode: u64) -> serde_json::Value {
    json!({"owner":"a".repeat(64),"resident":"b".repeat(64),
        "grant":"0b6f3c1e-8a2d-4f5b-9c7e-1d2a3b4c5d6e",
        "scope":{"agent_id":"lighthouse-test","person_id":"user","project_scope":"global"},
        "file":file,"device":device,"inode":inode,"linked":true})
}
#[cfg(unix)]
fn temp_store() -> (tempfile::TempDir, std::path::PathBuf, u64, u64) {
    use std::os::unix::fs::MetadataExt;
    let tmp = tempfile::tempdir().unwrap();
    let file = tmp
        .path()
        .canonicalize()
        .unwrap()
        .join("lighthouse-test.db");
    std::fs::write(&file, b"synthetic").unwrap();
    let meta = std::fs::metadata(&file).unwrap();
    (tmp, file, meta.dev(), meta.ino())
}
#[cfg(unix)]
fn key() -> (String, String) {
    ("a".repeat(64), "b".repeat(64))
}
/// A carry-over rewrites only when nothing else holds the commit lock, so
/// the tests that carry records over take turns.
#[cfg(unix)]
static CARRYING: std::sync::Mutex<()> = std::sync::Mutex::new(());

/// (c) A record from before birth times, with the right inode, is accepted
/// and is on disk with its birth time afterwards.
#[cfg(unix)]
#[test]
fn an_old_record_is_carried_over_with_its_birth_time() {
    let _turn = CARRYING.lock().unwrap_or_else(|e| e.into_inner());
    let (tmp, file, device, inode) = temp_store();
    let cfg = tmp.path().join("binding.json");
    std::fs::write(
        &cfg,
        serde_json::to_vec(&old_record(&file, device ^ 1, inode)).unwrap(),
    )
    .unwrap();
    let b = super::load(&cfg, &key()).unwrap().unwrap();
    assert!(b.birth.is_some() && b.same_file());
    let saved: serde_json::Value = serde_json::from_slice(&std::fs::read(&cfg).unwrap()).unwrap();
    assert!(saved["birth"].is_object());
    assert_eq!(saved["device"], json!(device ^ 1));
    let again = super::load(&cfg, &key()).unwrap().unwrap();
    assert!(again == b);
}

/// (d) The same with a wrong inode is refused and left as it was.
#[cfg(unix)]
#[test]
fn an_old_record_for_another_inode_is_refused_and_left_alone() {
    let _turn = CARRYING.lock().unwrap_or_else(|e| e.into_inner());
    let (tmp, file, device, inode) = temp_store();
    let cfg = tmp.path().join("binding.json");
    let bytes = serde_json::to_vec(&old_record(&file, device, inode ^ 1)).unwrap();
    std::fs::write(&cfg, &bytes).unwrap();
    let b = super::load(&cfg, &key()).unwrap().unwrap();
    assert!(b.birth.is_none() && !b.same_file());
    assert_eq!(std::fs::read(&cfg).unwrap(), bytes);
    assert!(super::reach(Some(b), None).1.is_none());
}

/// (e) Riley's record by shape: his fields, a temporary store's path and
/// inode, a device number that is not the file's. It loads, is linked, and
/// is reachable when a stand-in `mnemos` command exists (never run).
#[cfg(unix)]
#[test]
fn a_record_shaped_like_rileys_is_linked_and_reachable() {
    let _turn = CARRYING.lock().unwrap_or_else(|e| e.into_inner());
    use std::os::unix::fs::PermissionsExt;
    let (tmp, file, device, inode) = temp_store();
    let cfg = tmp.path().join("binding.json");
    std::fs::write(
        &cfg,
        serde_json::to_vec(&old_record(&file, device ^ 6, inode)).unwrap(),
    )
    .unwrap();
    let home = tmp.path().join("home");
    let command = home.join(".local/bin/mnemos");
    std::fs::create_dir_all(command.parent().unwrap()).unwrap();
    std::fs::write(&command, b"#!/bin/sh\nexit 1\n").unwrap();
    std::fs::set_permissions(&command, std::fs::Permissions::from_mode(0o755)).unwrap();
    let b = super::load(&cfg, &key()).unwrap().unwrap();
    let (linked, mind) = super::reach(Some(b), Some(&home));
    let mind = mind.expect("reachable");
    assert!(linked);
    assert_eq!((mind.command, mind.db), (command, file));
    assert_eq!(mind.agent_id, "lighthouse-test");
}

/// (f) Linked with the store gone: linked, not reachable, no mind to attach.
/// (g) Linked with the store there: reachable.
#[cfg(unix)]
#[test]
fn a_linked_store_that_is_gone_is_linked_and_not_reachable() {
    use std::os::unix::fs::PermissionsExt;
    let tmp = tempfile::tempdir().unwrap();
    let file = tmp.path().join("store.db");
    std::fs::write(&file, b"a").unwrap();
    let mut b = Binding::selected("owner".into(), "resident".into(), scope(), &file).unwrap();
    b.linked = true;
    let home = tmp.path().join("home");
    let command = home.join(".local/bin/mnemos");
    std::fs::create_dir_all(command.parent().unwrap()).unwrap();
    std::fs::write(&command, b"#!/bin/sh\nexit 1\n").unwrap();
    std::fs::set_permissions(&command, std::fs::Permissions::from_mode(0o755)).unwrap();
    let (linked, mind) = super::reach(Some(b.clone()), Some(&home));
    assert!(linked && mind.is_some());
    std::fs::remove_file(&file).unwrap();
    let (linked, mind) = super::reach(Some(b.clone()), Some(&home));
    assert!(linked && mind.is_none());
    b.linked = false;
    assert!(!super::reach(Some(b), Some(&home)).0);
    assert!(!super::reach(None, Some(&home)).0);
}
