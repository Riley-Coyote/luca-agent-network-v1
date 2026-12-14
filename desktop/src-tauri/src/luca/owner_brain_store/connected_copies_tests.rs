//! WP-90: Brain never serves one of Codex's copies, even from an index stored
//! before the copy was known. Synthetic Codex profiles in temp folders only.
use super::*;
use crate::luca::{
    codex_copies::tests::{SyntheticCodexProfile, COPY_ID, REAL_ID},
    connected_brain::{build_index, source_id_for_candidate, ConnectedBrainDiscoveryCandidateV1},
    continuity_store::{ContinuityStore, ContinuityStoreCustody, ContinuityStoreOpen},
};

const COPY_TEXT: &str = "The copied chat says the launch color is cobalt.";
const REAL_TEXT: &str = "The real chat says the launch color is cobalt.";

fn owner() -> Hex64 {
    Hex64::parse("a".repeat(64)).unwrap()
}

/// A Brain store holding a Codex history source indexed before the record
/// listed the copy, so the stored entries include it.
struct StoredCodexSource {
    _store: tempfile::TempDir,
    profile: SyntheticCodexProfile,
    generation: StoredRevisionGenerationV1,
    namespace: NamespaceKey,
    namespace_key: [u8; 32],
    resident: Hex64,
    source_id: OpaqueId,
    candidate: ConnectedBrainDiscoveryCandidateV1,
}

impl StoredCodexSource {
    fn new(profile: SyntheticCodexProfile) -> Self {
        profile.write_chat(COPY_ID, COPY_TEXT);
        profile.write_chat(REAL_ID, REAL_TEXT);
        let candidate = ConnectedBrainDiscoveryCandidateV1 {
            discovery_id: OpaqueId::parse("discovery-synthetic-codex").unwrap(),
            source_kind: luca_protocol::ConnectedBrainSourceKindV1::CodexHistory,
            display_name: "Codex".to_owned(),
            canonical_root: profile.sessions.clone(),
            item_count: 2,
            earliest_at: None,
            latest_at: None,
            discovered_at: Instant::now(),
        };
        let source_id = source_id_for_candidate(&candidate).unwrap();
        let build = build_index(&source_id, &candidate).unwrap();
        assert_eq!(
            build.item_count, 2,
            "both chats are stored before the record"
        );
        let store = tempfile::tempdir().unwrap();
        let mut runtime =
            match ContinuityStore::open(store.path(), ContinuityStoreCustody::Ready).unwrap() {
                ContinuityStoreOpen::Ready(store) => ContinuityRuntime {
                    owner_pubkey: owner(),
                    store,
                },
                ContinuityStoreOpen::Degraded(_) => panic!("expected ready store"),
            };
        let root = ContinuityMasterKey::new_for_test([29_u8; 32]);
        let resident = Hex64::parse("b".repeat(64)).unwrap();
        let authority = ConnectedBrainResidentAuthorityV1 {
            resident_pubkey: resident.clone(),
            binding_ref: binding(),
            provider_egress: ProviderEgressV1::Remote,
        };
        connect_source_with_runtime(
            &root,
            &mut runtime,
            owner(),
            candidate.clone(),
            build,
            std::slice::from_ref(&authority),
        )
        .unwrap();
        let generation = runtime
            .store
            .load_revision_generation(&owner())
            .unwrap()
            .unwrap();
        let key_version = runtime.store.active_owner_key_version(&owner()).unwrap();
        let namespace = owner_brain_namespace(&owner(), key_version).unwrap();
        let namespace_key = *derive_namespace_key(&root, &namespace).unwrap().as_bytes();
        Self {
            _store: store,
            profile,
            generation,
            namespace,
            namespace_key,
            resident,
            source_id,
            candidate,
        }
    }

    /// The bodies Brain serves for a cue both chats match.
    fn served(&self) -> BTreeSet<String> {
        retrieve_from_generation(
            &self.generation,
            &self.namespace,
            &self.namespace_key,
            OwnerBrainRetrievalRequestV1 {
                request_id: OpaqueId::parse("request-synthetic-codex").unwrap(),
                owner_pubkey: owner(),
                resident_pubkey: self.resident.clone(),
                binding_ref: binding(),
                provider_egress: ProviderEgressV1::Remote,
                cue: RetrievalText::from("launch color cobalt"),
                selected_source_ids: BTreeSet::new(),
                deadline: Instant::now() + std::time::Duration::from_secs(2),
            },
        )
        .unwrap()
        .selected
        .iter()
        .map(|chunk| chunk.body.as_str().to_owned())
        .collect()
    }
}

fn binding() -> Sha256Ref {
    Sha256Ref::parse(format!("sha256:{}", "1".repeat(64))).unwrap()
}

fn texts(values: &[&str]) -> BTreeSet<String> {
    values.iter().map(|value| (*value).to_owned()).collect()
}

#[test]
fn stored_brain_entries_never_serve_a_codex_copy() {
    let stored = StoredCodexSource::new(SyntheticCodexProfile::new());
    // No record: both chats are served, exactly as before.
    assert_eq!(stored.served(), texts(&[COPY_TEXT, REAL_TEXT]));
    // An unreadable record changes nothing (best effort).
    stored.profile.write_record_bytes(b"not json");
    assert_eq!(stored.served(), texts(&[COPY_TEXT, REAL_TEXT]));
    // The record lists the copy: the stored copy is never served.
    stored.profile.record_copies(&[COPY_ID]);
    assert_eq!(stored.served(), texts(&[REAL_TEXT]));
}

/// WP-90 ruling 3: the same through a Codex home whose `sessions` is a link.
#[test]
fn stored_brain_entries_find_the_record_in_the_codex_home() {
    for (layout, profile) in SyntheticCodexProfile::every_layout() {
        let stored = StoredCodexSource::new(profile);
        stored.profile.record_copies(&[COPY_ID]);
        stored.profile.as_codex_home(|| {
            assert_eq!(stored.served(), texts(&[REAL_TEXT]), "{layout}");
            // The next index pass leaves the copy out too.
            let rebuilt = build_index(&stored.source_id, &stored.candidate).unwrap();
            assert_eq!(rebuilt.item_count, 1, "{layout}");
        });
    }
}
