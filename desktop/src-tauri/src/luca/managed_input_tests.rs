use super::*;
use luca_protocol::{
    Hex64, ManagedInputFieldV1, ManagedInputKindV1, OpaqueId, SafeU53, MANAGED_INPUT_PROTOCOL,
};

fn request(turn: &str) -> ManagedInputRequestV1 {
    ManagedInputRequestV1 {
        protocol: MANAGED_INPUT_PROTOCOL.into(),
        resident_pubkey: Hex64::parse("a".repeat(64)).unwrap(),
        session_epoch: SafeU53::new(7).unwrap(),
        turn_id: OpaqueId::parse(turn).unwrap(),
        conversation_id: OpaqueId::parse("conversation-1").unwrap(),
        provider_session_id: "native-1".into(),
        acp_request_id: "4".into(),
        tool_call_id: "ask-1".into(),
        message: "Which approach?".into(),
        fields: vec![ManagedInputFieldV1 {
            key: "question_0".into(),
            label: "Approach".into(),
            description: None,
            kind: ManagedInputKindV1::Text,
            required: true,
            options: vec![],
        }],
    }
}

fn answers() -> BTreeMap<String, ManagedInputValueV1> {
    BTreeMap::from([(
        "question_0".into(),
        ManagedInputValueV1::Text("private answer".into()),
    )])
}

#[test]
fn valid_answer_is_one_shot_and_projection_never_contains_answers() {
    let now = Instant::now();
    let mut registry = InputRegistry::default();
    let r = request("turn-1");
    let (id, rx) = registry
        .insert("owner".into(), r.clone(), now + Duration::from_secs(1))
        .unwrap();
    assert!(registry
        .insert("owner".into(), r.clone(), now + Duration::from_secs(1))
        .is_err());
    let projection = serde_json::to_string(&registry.list("owner", now)).unwrap();
    assert!(!projection.contains("private answer"));
    assert!(!projection.contains("answers"));
    registry
        .resolve("owner", &id, ManagedInputActionV1::Answered, answers(), now)
        .unwrap();
    let answer = rx.try_recv().unwrap().decision;
    assert!(answer.validate_for(&r).is_ok());
    assert_eq!(answer.answers, answers());
    assert!(registry.list("owner", now).is_empty());
    assert!(registry.entries[&id].tx.is_none());
    assert!(registry
        .resolve("owner", &id, ManagedInputActionV1::Answered, answers(), now)
        .is_err());
    assert!(registry
        .insert("owner".into(), r, now + Duration::from_secs(1))
        .is_err());
}

#[test]
fn malformed_answer_and_wrong_owner_do_not_consume_waiter() {
    let now = Instant::now();
    let mut registry = InputRegistry::default();
    let (id, rx) = registry
        .insert(
            "owner".into(),
            request("turn-1"),
            now + Duration::from_secs(1),
        )
        .unwrap();
    assert!(registry.list("other-owner", now).is_empty());
    assert!(registry
        .resolve(
            "other-owner",
            &id,
            ManagedInputActionV1::Answered,
            answers(),
            now
        )
        .is_err());
    assert!(registry
        .resolve(
            "owner",
            &id,
            ManagedInputActionV1::Answered,
            BTreeMap::new(),
            now
        )
        .is_err());
    assert!(registry
        .resolve("owner", &id, ManagedInputActionV1::Declined, answers(), now)
        .is_err());
    assert_eq!(registry.list("owner", now).len(), 1);
    assert!(matches!(rx.try_recv(), Err(mpsc::TryRecvError::Empty)));
    registry
        .resolve(
            "owner",
            &id,
            ManagedInputActionV1::Declined,
            BTreeMap::new(),
            now,
        )
        .unwrap();
    let answer = rx.try_recv().unwrap().decision;
    assert_eq!(answer.action, ManagedInputActionV1::Declined);
    assert!(answer.answers.is_empty());
}

#[test]
fn deadline_hides_questions_and_rejects_answers_at_exact_boundary() {
    let now = Instant::now();
    let deadline = now + Duration::from_secs(1);
    let mut registry = InputRegistry::default();
    let (id, rx) = registry
        .insert("owner".into(), request("turn-1"), deadline)
        .unwrap();
    assert_eq!(registry.list("owner", now).len(), 1);
    assert!(registry.list("owner", deadline).is_empty());
    assert!(registry
        .resolve(
            "owner",
            &id,
            ManagedInputActionV1::Answered,
            answers(),
            deadline
        )
        .is_err());
    assert!(matches!(rx.try_recv(), Err(mpsc::TryRecvError::Empty)));
    registry.cancel_matching(|_| true);
    assert_eq!(
        rx.try_recv().unwrap().decision.action,
        ManagedInputActionV1::Cancelled
    );
}

#[test]
fn cancellation_is_exact_resident_epoch_and_keeps_sibling_waiters() {
    let now = Instant::now();
    let mut registry = InputRegistry::default();
    let mut siblings = Vec::new();
    for i in 0..4 {
        let mut r = request(&format!("turn-{i}"));
        if i == 1 {
            r.session_epoch = SafeU53::new(8).unwrap();
        }
        if i == 2 {
            r.resident_pubkey = Hex64::parse("b".repeat(64)).unwrap();
        }
        siblings.push(
            registry
                .insert("owner".into(), r, now + Duration::from_secs(1))
                .unwrap(),
        );
    }
    registry.cancel_matching(|p| {
        p.request.resident_pubkey.as_str() == "a".repeat(64) && p.request.session_epoch.get() == 7
    });
    for (i, (id, rx)) in siblings.iter().enumerate() {
        if i == 0 || i == 3 {
            let answer = rx.try_recv().unwrap().decision;
            assert_eq!(answer.action, ManagedInputActionV1::Cancelled);
            assert!(answer.answers.is_empty());
            assert!(!registry.entries.contains_key(id));
        } else {
            assert!(matches!(rx.try_recv(), Err(mpsc::TryRecvError::Empty)));
            assert!(registry.entries.contains_key(id));
        }
    }
    registry.cancel_matching(|_| true);
    assert!(registry.entries.is_empty());
    for i in [1, 2] {
        assert_eq!(
            siblings[i].1.try_recv().unwrap().decision.action,
            ManagedInputActionV1::Cancelled
        );
    }
}

#[test]
fn fresh_request_id_prevents_stale_ui_answer_and_old_cleanup_from_crossing() {
    let now = Instant::now();
    let deadline = now + Duration::from_secs(1);
    let mut registry = InputRegistry::default();
    let r = request("turn-1");
    let (old_id, old_rx) = registry
        .insert("owner".into(), r.clone(), deadline)
        .unwrap();
    registry.cancel_matching(|_| true);
    assert_eq!(
        old_rx.try_recv().unwrap().decision.action,
        ManagedInputActionV1::Cancelled
    );
    let (new_id, new_rx) = registry.insert("owner".into(), r, deadline).unwrap();
    assert_ne!(old_id, new_id);
    registry.entries.remove(&old_id);
    assert!(registry
        .resolve(
            "owner",
            &old_id,
            ManagedInputActionV1::Answered,
            answers(),
            now
        )
        .is_err());
    assert!(matches!(new_rx.try_recv(), Err(mpsc::TryRecvError::Empty)));
    registry
        .resolve(
            "owner",
            &new_id,
            ManagedInputActionV1::Answered,
            answers(),
            now,
        )
        .unwrap();
    assert_eq!(
        new_rx.try_recv().unwrap().decision.action,
        ManagedInputActionV1::Answered
    );
}

#[test]
fn sibling_tool_calls_have_independent_waiters_and_exact_responses() {
    let now = Instant::now();
    let mut registry = InputRegistry::default();
    let first = request("turn-1");
    let mut second = first.clone();
    second.tool_call_id = "ask-2".into();
    let (id, rx) = registry
        .insert("owner".into(), first.clone(), now + Duration::from_secs(1))
        .unwrap();
    let (other_id, other_rx) = registry
        .insert("owner".into(), second.clone(), now + Duration::from_secs(1))
        .unwrap();
    registry
        .resolve("owner", &id, ManagedInputActionV1::Answered, answers(), now)
        .unwrap();
    let answer = rx.try_recv().unwrap().decision;
    assert!(answer.validate_for(&first).is_ok());
    assert!(answer.validate_for(&second).is_err());
    assert!(matches!(
        other_rx.try_recv(),
        Err(mpsc::TryRecvError::Empty)
    ));
    assert!(registry.entries[&other_id].tx.is_some());
}

#[test]
fn admission_is_bounded_and_invalid_requests_never_get_a_slot() {
    let now = Instant::now();
    let deadline = now + Duration::from_secs(1);
    let mut registry = InputRegistry::default();
    let mut malformed = request("turn-1");
    malformed.provider_session_id.push('\n');
    assert!(registry
        .insert("owner".into(), malformed, deadline)
        .is_err());
    assert!(registry.entries.is_empty());
    let mut receivers = Vec::new();
    for i in 0..MAX_PENDING {
        receivers.push(
            registry
                .insert("owner".into(), request(&format!("turn-{i}")), deadline)
                .unwrap()
                .1,
        );
    }
    assert!(registry
        .insert("owner".into(), request("overflow"), deadline)
        .is_err());
    assert_eq!(registry.entries.len(), MAX_PENDING);
}

#[test]
fn disconnected_waiter_fails_once_without_recording_an_answer() {
    let now = Instant::now();
    let mut registry = InputRegistry::default();
    let (id, rx) = registry
        .insert(
            "owner".into(),
            request("turn-1"),
            now + Duration::from_secs(1),
        )
        .unwrap();
    drop(rx);
    assert!(registry
        .resolve("owner", &id, ManagedInputActionV1::Answered, answers(), now)
        .is_err());
    assert!(registry.entries[&id].tx.is_none());
    assert!(registry.list("owner", now).is_empty());
}

#[test]
fn cancellation_invalidates_an_answer_already_queued_for_receipt() {
    let now = Instant::now();
    let mut registry = InputRegistry::default();
    let (id, rx) = registry
        .insert(
            "owner".into(),
            request("turn-1"),
            now + Duration::from_secs(1),
        )
        .unwrap();
    registry
        .resolve("owner", &id, ManagedInputActionV1::Answered, answers(), now)
        .unwrap();
    assert!(registry.contains_scope(&id));
    registry.cancel_matching(|_| true);
    assert_eq!(
        rx.try_recv().unwrap().decision.action,
        ManagedInputActionV1::Answered
    );
    // Production receipt checks this even after the channel delivered an answer.
    assert!(!registry.contains_scope(&id));
}

#[test]
fn scope_rechecks_cancel_late_answer_on_owner_exit_timeout_and_shutdown() {
    let now = Instant::now();
    let deadline = now + Duration::from_secs(1);
    assert!(scope_survives(
        "owner",
        Some("owner"),
        false,
        false,
        deadline,
        now
    ));
    assert!(!scope_survives(
        "owner",
        Some("other"),
        false,
        false,
        deadline,
        now
    ));
    assert!(!scope_survives("owner", None, false, false, deadline, now));
    assert!(!scope_survives(
        "owner",
        Some("owner"),
        true,
        false,
        deadline,
        now
    ));
    assert!(!scope_survives(
        "owner",
        Some("owner"),
        false,
        true,
        deadline,
        now
    ));
    assert!(!scope_survives(
        "owner",
        Some("owner"),
        false,
        false,
        deadline,
        deadline
    ));
}

fn link() -> PersonWaitLink {
    PersonWaitLink {
        dispatch_receipt_id: "dispatch-1".into(),
        resident_pubkey: "a".repeat(64),
        conversation_id: "conversation-1".into(),
        session_epoch: 7,
        ceiling_unix_secs: u64::MAX,
    }
}

#[test]
fn the_owners_answer_or_dismissal_carries_when_it_was_given() {
    let now = Instant::now();
    for action in [
        ManagedInputActionV1::Answered,
        ManagedInputActionV1::Declined,
    ] {
        let mut registry = InputRegistry::default();
        let (id, rx) = registry
            .insert_card(
                "owner".into(),
                request("turn-1"),
                now + Duration::from_secs(1),
                1_700_000_000_000,
                None,
            )
            .unwrap();
        let projection = serde_json::to_value(registry.list("owner", now)).unwrap();
        assert_eq!(projection[0]["askedAtMs"], 1_700_000_000_000_u64);
        let answers = if action == ManagedInputActionV1::Answered {
            answers()
        } else {
            BTreeMap::new()
        };
        registry
            .resolve_at("owner", &id, action, answers, now, 1_700_000_360_000)
            .unwrap();
        let delivery = rx.try_recv().unwrap();
        assert_eq!(delivery.decision.action, action);
        assert_eq!(delivery.owner_answered_at_unix_ms, Some(1_700_000_360_000));
        // The credit it may carry uses the desktop's own two stamps.
        assert_eq!(
            OwnerCredit::for_answer(
                Some(&link()),
                1_700_000_000_000,
                delivery.owner_answered_at_unix_ms
            ),
            Some(OwnerCredit {
                link: link(),
                asked_at_unix_ms: 1_700_000_000_000,
                answered_at_unix_ms: 1_700_000_360_000,
            })
        );
    }
}

#[test]
fn a_withdrawal_or_any_other_close_never_carries_a_credit() {
    let now = Instant::now();
    let mut registry = InputRegistry::default();
    let (_, rx) = registry
        .insert_card(
            "owner".into(),
            request("turn-1"),
            now + Duration::from_secs(1),
            1,
            None,
        )
        .unwrap();
    registry.cancel_matching(|_| true);
    let delivery = rx.try_recv().unwrap();
    assert_eq!(delivery.decision.action, ManagedInputActionV1::Cancelled);
    assert_eq!(delivery.owner_answered_at_unix_ms, None);
    assert_eq!(
        OwnerCredit::for_answer(Some(&link()), 1, delivery.owner_answered_at_unix_ms),
        None
    );
    // An owner answer to a card no dispatch is linked to renews nothing.
    assert_eq!(OwnerCredit::for_answer(None, 1, Some(2)), None);
}

#[test]
fn expiry_and_a_changed_owner_cannot_answer_through_the_shared_guard() {
    let now = Instant::now();
    let deadline = now + Duration::from_secs(1);
    let mut registry = InputRegistry::default();
    let (expired, rx) = registry
        .insert_card("owner".into(), request("turn-1"), deadline, 1, None)
        .unwrap();
    assert!(registry
        .resolve(
            "owner",
            &expired,
            ManagedInputActionV1::Answered,
            answers(),
            deadline
        )
        .is_err());
    assert!(registry
        .resolve(
            "other",
            &expired,
            ManagedInputActionV1::Answered,
            answers(),
            now
        )
        .is_err());
    assert!(matches!(rx.try_recv(), Err(mpsc::TryRecvError::Empty)));
    // The rule itself, as the approval path uses it too.
    assert!(answer_may_count(
        "owner",
        Some("owner"),
        deadline,
        now,
        true,
        false
    ));
    assert!(!answer_may_count(
        "owner",
        Some("other"),
        deadline,
        now,
        true,
        false
    ));
    assert!(!answer_may_count("owner", None, deadline, now, true, false));
    assert!(!answer_may_count(
        "owner",
        Some("owner"),
        deadline,
        deadline,
        true,
        false
    ));
    assert!(!answer_may_count(
        "owner",
        Some("owner"),
        deadline,
        now,
        false,
        false
    ));
    // Inside its own deadline, but its dispatch's day has passed.
    assert!(!answer_may_count(
        "owner",
        Some("owner"),
        deadline,
        now,
        true,
        true
    ));
}

const HOUR: u64 = 60 * 60;

/// The card's deadline runs on the steady clock, which stops while the
/// Mac sleeps; the amount an answer may renew, and the dispatch's day,
/// run on the wall. Asked at 9 pm, the Mac asleep eight hours, answered
/// at noon: fifteen hours on the wall, seven awake. The card is still
/// answerable and its credit is the whole fifteen hours (no twelve-hour
/// cap; the store side is
/// `a_card_answered_fifteen_wall_hours_later_keeps_the_reply_in_its_window`).
/// Once the dispatch's day has passed, the same card refuses the answer
/// and its waiter brings it down as ran out, though its own steady
/// deadline is hours away.
#[test]
fn a_card_answered_after_the_mac_slept_counts_the_whole_wall_clock_wait() {
    let raised = Instant::now();
    let deadline = raised + Duration::from_secs(luca_protocol::MANAGED_PERMISSION_TIMEOUT_SECS);
    let awake = raised + Duration::from_secs(7 * HOUR);
    // The dispatch was made at 8:50 pm; its day ends at 8:50 pm tomorrow.
    let nine_pm_ms = 1_700_000_000_000;
    let ceiling = nine_pm_ms / 1000 - 600 + 24 * HOUR;
    let noon_ms = nine_pm_ms + 15 * HOUR * 1000;
    let after_the_day_ms = (ceiling + 60) * 1000;
    let mut linked = link();
    linked.ceiling_unix_secs = ceiling;

    let mut registry = InputRegistry::default();
    let (id, rx) = registry
        .insert_card(
            "owner".into(),
            request("turn-1"),
            deadline,
            nine_pm_ms,
            Some(ceiling),
        )
        .unwrap();
    registry
        .resolve_at(
            "owner",
            &id,
            ManagedInputActionV1::Answered,
            answers(),
            awake,
            noon_ms,
        )
        .unwrap();
    let delivery = rx.try_recv().unwrap();
    let credit = OwnerCredit::for_answer(
        Some(&linked),
        nine_pm_ms,
        delivery.owner_answered_at_unix_ms,
    )
    .expect("an owner answer to a linked card");
    assert_eq!(credit.answered_at_unix_ms, noon_ms);
    assert_eq!(credit.asked_at_unix_ms, nine_pm_ms);

    // The same card, answered after the dispatch's day: refused, and
    // brought down as ran out, while its steady deadline is still ahead.
    let mut registry = InputRegistry::default();
    let (late, rx) = registry
        .insert_card(
            "owner".into(),
            request("turn-1"),
            deadline,
            nine_pm_ms,
            Some(ceiling),
        )
        .unwrap();
    assert!(registry
        .resolve_at(
            "owner",
            &late,
            ManagedInputActionV1::Answered,
            answers(),
            awake,
            after_the_day_ms,
        )
        .is_err());
    assert!(matches!(rx.try_recv(), Err(mpsc::TryRecvError::Empty)));
    assert!(awake < deadline);
    assert_eq!(
        card_scope(
            "owner",
            Some("owner"),
            false,
            false,
            deadline,
            awake,
            ceiling_passed(Some(ceiling), after_the_day_ms),
        ),
        CardScope::RanOut
    );
    assert_eq!(
        card_scope(
            "owner",
            Some("owner"),
            false,
            false,
            deadline,
            awake,
            ceiling_passed(Some(ceiling), noon_ms),
        ),
        CardScope::Wanted
    );
    // A card linked to no dispatch has no such day.
    assert!(!ceiling_passed(None, after_the_day_ms));
}

/// The 12-hour card limit, driven by an injected clock: answerable one
/// second before, hidden and refused at the limit.
#[test]
fn a_question_waits_twelve_hours_and_not_one_second_more() {
    let raised = Instant::now();
    let limit = Duration::from_secs(luca_protocol::MANAGED_PERMISSION_TIMEOUT_SECS);
    let mut registry = InputRegistry::default();
    let (id, rx) = registry
        .insert_card("owner".into(), request("turn-1"), raised + limit, 1, None)
        .unwrap();
    let almost = raised + limit - Duration::from_secs(1);
    assert_eq!(registry.list("owner", almost).len(), 1);
    assert!(registry.list("owner", raised + limit).is_empty());
    assert!(registry
        .resolve(
            "owner",
            &id,
            ManagedInputActionV1::Answered,
            answers(),
            raised + limit
        )
        .is_err());
    registry
        .resolve(
            "owner",
            &id,
            ManagedInputActionV1::Answered,
            answers(),
            almost,
        )
        .unwrap();
    assert_eq!(
        rx.try_recv().unwrap().decision.action,
        ManagedInputActionV1::Answered
    );
}

/// Only a question still wanted at its limit counts as running out, so
/// the "No answer in time" line is written for that and nothing else.
#[test]
fn a_question_that_runs_out_is_told_apart_from_one_closed_first() {
    let raised = Instant::now();
    let limit = raised + Duration::from_secs(luca_protocol::MANAGED_PERMISSION_TIMEOUT_SECS);
    let almost = limit - Duration::from_secs(1);
    let at = |owner: Option<&str>, closed: bool, shutdown: bool, now: Instant| {
        card_scope("owner", owner, closed, shutdown, limit, now, false)
    };
    assert_eq!(at(Some("owner"), false, false, almost), CardScope::Wanted);
    assert_eq!(at(Some("owner"), false, false, limit), CardScope::RanOut);
    // Closed some other way: never "ran out", even past the limit.
    assert_eq!(at(Some("other"), false, false, limit), CardScope::Closed);
    assert_eq!(at(None, false, false, limit), CardScope::Closed);
    assert_eq!(at(Some("owner"), true, false, limit), CardScope::Closed);
    assert_eq!(at(Some("owner"), false, true, limit), CardScope::Closed);
}
