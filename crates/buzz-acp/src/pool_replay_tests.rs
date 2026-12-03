//! WP-71: a continuing session leaves out only what it provably holds.
//!
//! Dec 3: a task result the host posted in the resident's name (written in a
//! separate private session) was hidden from the resident's next turn,
//! because every message under its key was assumed to be already known.

use super::*;
use crate::queue::ContextMessage;
use crate::runtime_session_map::{RuntimeSessionEntry, RuntimeSessionMap};

const OWNER: &str = "0101010101010101010101010101010101010101010101010101010101010101";
const RESIDENT: &str = "0202020202020202020202020202020202020202020202020202020202020202";
const SESSION: &str = "provider-session-1";

fn id(n: u8) -> String {
    format!("{n:02x}").repeat(32)
}

fn message(n: u8, pubkey: &str, content: &str) -> ContextMessage {
    ContextMessage {
        event_id: id(n),
        pubkey: pubkey.to_owned(),
        timestamp: "2026-12-03T15:45:57Z".into(),
        content: content.into(),
    }
}

fn shown(context: &ConversationContext) -> Vec<String> {
    conversation_context_messages(context)
        .iter()
        .map(|message| message.event_id.clone())
        .collect()
}

fn entry(session: &str, cwd: &str) -> RuntimeSessionEntry {
    RuntimeSessionEntry::new(session.into(), "fixture".into(), cwd.into())
}

/// A managed resident: no key of its own, every reply published by the host.
fn managed() -> OwnReplies<'static> {
    OwnReplies::for_resident(true, Some(RESIDENT))
}

/// A throwaway session map, removed when dropped.
struct MapFixture {
    root: std::path::PathBuf,
    store: RuntimeSessionMap,
}

impl MapFixture {
    fn new() -> Self {
        let root = std::env::temp_dir().join(format!("wp71-replay-{}", Uuid::new_v4()));
        std::fs::create_dir(&root).unwrap();
        let store = RuntimeSessionMap::test_fixture(root.join("sessions.json"), "wp71-scope");
        Self { root, store }
    }

    fn cwd(&self) -> String {
        self.root.to_string_lossy().into_owned()
    }
}

impl Drop for MapFixture {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.root);
    }
}

/// The Dec 3 conversation as the next turn fetched it: twelve messages (the
/// fetch limit). Five owner messages this session was shown before, five
/// replies this session produced (recorded when the host published them), the
/// task result the host posted in the resident's name from a private
/// session, and the owner's answer that triggered this turn.
fn dec3_session(
    fixture: &MapFixture,
    channel: &Uuid,
) -> (ConversationContext, RuntimeSessionEntry) {
    let mut messages = Vec::new();
    let mut session_entries = HashMap::new();
    let mut held = entry(SESSION, &fixture.cwd());
    let mut delivered = Vec::new();
    for turn in 0..5u8 {
        messages.push(message(turn * 2 + 1, OWNER, "owner asks"));
        delivered.push(id(turn * 2 + 1));
        messages.push(message(turn * 2 + 2, RESIDENT, "resident's own reply"));
    }
    held.record_delivery(
        delivered.iter().map(|id| content_digest(id)),
        std::iter::empty(),
    );
    fixture
        .store
        .save(&channel.to_string(), held.clone())
        .unwrap();
    session_entries.insert(*channel, held);
    for turn in 0..5u8 {
        record_own_reply(
            &mut session_entries,
            Some(&fixture.store),
            channel,
            SESSION,
            &id(turn * 2 + 2),
        );
    }
    messages.push(message(
        11,
        RESIDENT,
        "Fable's result: ... two questions for you",
    ));
    messages.push(message(12, OWNER, "here are my answers"));
    let saved = fixture.store.get(&channel.to_string()).unwrap().unwrap();
    (
        ConversationContext::Dm {
            messages,
            total: 13,
            truncated: true,
        },
        saved,
    )
}

#[test]
fn a_result_posted_in_the_residents_name_reaches_its_next_turn() {
    let fixture = MapFixture::new();
    let channel = Uuid::new_v4();
    let (context, saved) = dec3_session(&fixture, &channel);

    let replayed = filter_replayed_context(context, Some(&saved), managed(), true);

    assert_eq!(shown(&replayed.context), vec![id(11), id(12)]);
    assert_eq!(replayed.already_held, 10);
    assert!(replayed.had_overlap);

    let trigger = nostr::EventBuilder::new(nostr::Kind::Custom(9), "here are my answers")
        .sign_with_keys(&nostr::Keys::generate())
        .unwrap();
    let batch = FlushBatch {
        channel_id: channel,
        events: vec![crate::queue::BatchEvent {
            event: trigger,
            prompt_tag: "dm".into(),
            exchange: None,
            received_at: std::time::Instant::now(),
        }],
        cancelled_events: vec![],
        cancel_reason: None,
    };
    let info = crate::queue::PromptChannelInfo {
        name: "DM".into(),
        channel_type: "dm".into(),
        is_guest: false,
    };
    let prompt = crate::queue::format_prompt(
        &batch,
        &crate::queue::FormatPromptArgs {
            channel_info: Some(&info),
            conversation_context: Some(&replayed.context),
            context_already_held: replayed.already_held,
            managed_publication: true,
            ..Default::default()
        },
    )
    .join("\n\n");
    assert!(prompt.contains(
        "[Conversation Context (2 shown; 10 already in this session; older messages not shown)]"
    ));
    assert!(prompt.contains("Fable's result: ... two questions for you"));
}

#[test]
fn an_initiative_return_in_the_residents_name_reaches_the_next_turn() {
    // Initiative returns are published by the desktop in the resident's name
    // from a private session too; nothing records them as this session's.
    let mut held = entry(SESSION, "/tmp");
    held.record_delivery([content_digest(&id(1))], std::iter::empty());
    held.record_own_reply(content_digest(&id(2)));
    let context = ConversationContext::Room {
        messages: vec![
            message(1, OWNER, "owner asks"),
            message(2, RESIDENT, "resident's own reply"),
            message(3, RESIDENT, "I came back to this while you were away: ..."),
        ],
        total: 3,
        truncated: false,
    };

    let replayed = filter_replayed_context(context, Some(&held), managed(), true);

    assert_eq!(shown(&replayed.context), vec![id(3)]);
    assert_eq!(replayed.already_held, 2);
}

#[test]
fn a_published_reply_is_recorded_for_the_session_that_made_it() {
    let fixture = MapFixture::new();
    let channel = Uuid::new_v4();
    let reply = id(7);
    fixture
        .store
        .save(&channel.to_string(), entry(SESSION, &fixture.cwd()))
        .unwrap();
    let mut session_entries = HashMap::from([(channel, entry(SESSION, &fixture.cwd()))]);

    record_own_reply(
        &mut session_entries,
        Some(&fixture.store),
        &channel,
        SESSION,
        &reply,
    );

    let saved = fixture.store.get(&channel.to_string()).unwrap().unwrap();
    assert!(saved.has_delivered_id(&content_digest(&reply)));
    assert_eq!(saved.turn_count, 0, "recording a reply is not a turn");
    assert!(session_entries[&channel].has_delivered_id(&content_digest(&reply)));

    // The session's own recorded reply is still left out of its next turn.
    let context = ConversationContext::Dm {
        messages: vec![message(7, RESIDENT, "my reply"), message(8, OWNER, "next")],
        total: 2,
        truncated: false,
    };
    let replayed = filter_replayed_context(context, Some(&saved), managed(), true);
    assert_eq!(shown(&replayed.context), vec![id(8)]);
    assert_eq!(replayed.already_held, 1);

    // A session that has since been replaced records nothing.
    let other = id(9);
    record_own_reply(
        &mut session_entries,
        Some(&fixture.store),
        &channel,
        "a-later-session",
        &other,
    );
    let saved = fixture.store.get(&channel.to_string()).unwrap().unwrap();
    assert!(!saved.has_delivered_id(&content_digest(&other)));
    assert!(!session_entries[&channel].has_delivered_id(&content_digest(&other)));
}

#[test]
fn a_session_without_a_saved_entry_still_knows_its_own_replies() {
    // A runtime that cannot restore keeps no saved entry; the in-memory one
    // still learns the session's own replies.
    let channel = Uuid::new_v4();
    let mut session_entries = HashMap::from([(channel, entry(SESSION, "/tmp"))]);
    record_own_reply(&mut session_entries, None, &channel, SESSION, &id(4));

    let context = ConversationContext::Dm {
        messages: vec![
            message(4, RESIDENT, "my reply"),
            message(5, RESIDENT, "Fable's result: ..."),
            message(6, OWNER, "answers"),
        ],
        total: 3,
        truncated: false,
    };
    let replayed = filter_replayed_context(context, session_entries.get(&channel), managed(), true);
    assert_eq!(shown(&replayed.context), vec![id(5), id(6)]);
    assert_eq!(replayed.already_held, 1);
}

#[test]
fn a_fresh_session_gets_exactly_what_it_got_before() {
    // Before this change a fresh session dropped only what its entry said was
    // delivered, never anything by signature. Both rules still do exactly that.
    let mut held = entry(SESSION, "/tmp");
    held.record_delivery([content_digest(&id(1))], std::iter::empty());
    held.record_own_reply(content_digest(&id(2)));
    let context = ConversationContext::Dm {
        messages: vec![
            message(1, OWNER, "delivered"),
            message(3, RESIDENT, "an older reply"),
            message(4, OWNER, "new"),
        ],
        total: 3,
        truncated: false,
    };
    for own_replies in [managed(), OwnReplies::for_resident(false, Some(RESIDENT))] {
        let fresh = filter_replayed_context(context.clone(), Some(&held), own_replies, false);
        assert_eq!(shown(&fresh.context), vec![id(3), id(4)]);
        let without_entry = filter_replayed_context(context.clone(), None, own_replies, false);
        assert_eq!(shown(&without_entry.context), vec![id(1), id(3), id(4)]);
    }
}

#[test]
fn a_runtime_that_signs_its_own_replies_keeps_the_rule_by_signature() {
    // The harness never learns the ids of replies a keyed runtime publishes
    // itself, so for it nothing changes.
    let context = ConversationContext::Dm {
        messages: vec![message(1, RESIDENT, "mine"), message(2, OWNER, "yours")],
        total: 2,
        truncated: false,
    };
    let replayed = filter_replayed_context(
        context,
        None,
        OwnReplies::for_resident(false, Some(RESIDENT)),
        true,
    );
    assert_eq!(shown(&replayed.context), vec![id(2)]);
    assert_eq!(replayed.already_held, 1);
}
