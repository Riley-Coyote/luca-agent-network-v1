//! WP-82: the person's wait and the reply lease's window. Synthetic signed
//! owner events and disposable body-free stores only; the fixture and the
//! lease helpers are the parent's (`awareness_tests.rs`).
use super::*;
use crate::luca::managed_dispatch_store::{
    PersonWaitExtensionV1, PersonWaitLink, MAX_DISPATCH_AUTHORITY_SECONDS,
};

// ── WP-82: an owner's answer moves the row's life, never the lease's binding

/// What the owner's answer leaves on a running turn's row: the row is
/// Active in its session (an extension is only ever recorded on one), and
/// its window is moved forward by `seconds`.
fn extend_row(fixture: &mut Fixture, seconds: u64) {
    let row = fixture
        .store
        .dispatches
        .get_mut(&(
            fixture.trigger.id.to_hex(),
            fixture.resident.public_key().to_hex(),
        ))
        .unwrap();
    row.state = ManagedDispatchState::Active;
    row.session_epoch = Some(7);
    row.person_wait = Some(PersonWaitExtensionV1 {
        seconds,
        last_extended_at: 150,
    });
}

#[test]
fn a_lease_issued_before_the_row_was_extended_is_still_accepted() {
    let mut fixture = Fixture::new();
    let (turn, lease) = lease_for(&fixture);
    fixture
        .store
        .bind_leased_awareness_turn(&turn, &lease, 100)
        .unwrap();
    let key = (
        fixture.trigger.id.to_hex(),
        fixture.resident.public_key().to_hex(),
    );
    let original = fixture.store.dispatches[&key].expires_at;
    extend_row(&mut fixture, 3 * 60 * 60);
    // The row's original expiry, which the lease is bound to, is unchanged.
    assert_eq!(fixture.store.dispatches[&key].expires_at, original);
    assert_eq!(lease.expires_unix_secs(), original);
    let receipt = fixture.store.dispatches[&key]
        .awareness_context_binding
        .clone()
        .unwrap();
    assert!(fixture.store.awareness_reply_lease(&receipt, 500).is_ok());
}

#[test]
fn a_lease_for_another_expiry_or_another_row_is_refused() {
    let mut fixture = Fixture::new();
    let (turn, lease) = lease_for(&fixture);
    fixture
        .store
        .bind_leased_awareness_turn(&turn, &lease, 100)
        .unwrap();
    let key = (
        fixture.trigger.id.to_hex(),
        fixture.resident.public_key().to_hex(),
    );
    let original = fixture.store.dispatches[&key].expires_at;
    extend_row(&mut fixture, 60 * 60);
    let receipt = fixture.store.dispatches[&key]
        .awareness_context_binding
        .clone()
        .unwrap();
    // A lease naming another expiry than the row's original is not the lease
    // that was issued. (One naming the extended expiry cannot even be
    // reserved: a reservation reaches at most one work window from now.)
    let (_, moved) = lease_expiring(&fixture, original - 1);
    fixture
        .store
        .dispatches
        .get_mut(&key)
        .unwrap()
        .awareness_reply_lease = Some(moved);
    assert!(fixture.store.awareness_reply_lease(&receipt, 500).is_err());
    // A lease issued for another row is refused too.
    let other = Fixture::new();
    let (_, foreign) = lease_for(&other);
    fixture
        .store
        .dispatches
        .get_mut(&key)
        .unwrap()
        .awareness_reply_lease = Some(foreign);
    assert!(fixture.store.awareness_reply_lease(&receipt, 500).is_err());
}

#[test]
fn an_expired_row_refuses_its_lease_even_when_extended() {
    let mut fixture = Fixture::new();
    let (turn, lease) = lease_for(&fixture);
    fixture
        .store
        .bind_leased_awareness_turn(&turn, &lease, 100)
        .unwrap();
    let key = (
        fixture.trigger.id.to_hex(),
        fixture.resident.public_key().to_hex(),
    );
    extend_row(&mut fixture, 60 * 60);
    let receipt = fixture.store.dispatches[&key]
        .awareness_context_binding
        .clone()
        .unwrap();
    let in_force = fixture.store.dispatches[&key].effective_expires_at();
    assert!(fixture
        .store
        .awareness_reply_lease(&receipt, in_force)
        .is_err());
}

// ── WP-82: the lease's time follows its own row's window in force ──────────

fn bound_receipt(fixture: &Fixture) -> ManagedTurnAwarenessBindingV1 {
    fixture.store.dispatches[&(
        fixture.trigger.id.to_hex(),
        fixture.resident.public_key().to_hex(),
    )]
        .awareness_context_binding
        .clone()
        .unwrap()
}

fn original_expiry(fixture: &Fixture) -> u64 {
    fixture.store.dispatches[&(
        fixture.trigger.id.to_hex(),
        fixture.resident.public_key().to_hex(),
    )]
        .expires_at
}

#[test]
fn a_leased_reply_after_the_original_expiry_inside_the_extended_window_passes_the_row_check() {
    let mut fixture = Fixture::new();
    let (turn, lease) = lease_for(&fixture);
    fixture
        .store
        .bind_leased_awareness_turn(&turn, &lease, 100)
        .unwrap();
    let original = original_expiry(&fixture);
    let receipt = bound_receipt(&fixture);
    // Unextended, the reply's time ends at the original expiry.
    assert!(fixture
        .store
        .awareness_reply_lease(&receipt, original + 60)
        .is_err());
    extend_row(&mut fixture, 60 * 60);
    assert_eq!(
        fixture
            .store
            .awareness_reply_lease(&receipt, original + 60)
            .unwrap(),
        lease
    );
    // The lease itself was not rewritten: on its own it has run out.
    assert_eq!(lease.expires_unix_secs(), original);
    assert!(!lease.current_unix_secs(original + 60));
}

#[test]
fn a_leased_reply_after_the_extended_window_is_refused() {
    let mut fixture = Fixture::new();
    let (turn, lease) = lease_for(&fixture);
    fixture
        .store
        .bind_leased_awareness_turn(&turn, &lease, 100)
        .unwrap();
    let original = original_expiry(&fixture);
    extend_row(&mut fixture, 60 * 60);
    let receipt = bound_receipt(&fixture);
    let in_force = original + 60 * 60;
    assert!(fixture
        .store
        .awareness_reply_lease(&receipt, in_force - 1)
        .is_ok());
    assert!(fixture
        .store
        .awareness_reply_lease(&receipt, in_force)
        .is_err());
}

#[test]
fn a_lease_bound_to_another_row_is_refused_even_when_that_row_is_extended() {
    let mut fixture = Fixture::new();
    let (turn, lease) = lease_for(&fixture);
    fixture
        .store
        .bind_leased_awareness_turn(&turn, &lease, 100)
        .unwrap();
    let mut other = Fixture::new();
    let (other_turn, foreign) = lease_for(&other);
    other
        .store
        .bind_leased_awareness_turn(&other_turn, &foreign, 100)
        .unwrap();
    let original = original_expiry(&fixture);
    extend_row(&mut fixture, 60 * 60);
    extend_row(&mut other, 60 * 60);
    // On its own row, the other lease is good inside the extended window.
    assert!(other
        .store
        .awareness_reply_lease(&bound_receipt(&other), original + 60)
        .is_ok());
    // Carried onto this row, it is refused, extended or not.
    let key = (
        fixture.trigger.id.to_hex(),
        fixture.resident.public_key().to_hex(),
    );
    fixture
        .store
        .dispatches
        .get_mut(&key)
        .unwrap()
        .awareness_reply_lease = Some(foreign);
    let receipt = bound_receipt(&fixture);
    assert!(fixture.store.awareness_reply_lease(&receipt, 500).is_err());
    assert!(fixture
        .store
        .awareness_reply_lease(&receipt, original + 60)
        .is_err());
}

/// A lease the row does not hold yet gets the old rule, its own expiry
/// alone, even when the row was extended: only the lease attached to a row
/// follows it. Binding happens right after reserving, which needs the
/// original window still open, so a real turn binds well inside it.
#[test]
fn binding_a_turn_after_the_original_expiry_is_refused_even_on_an_extended_row() {
    let mut fixture = Fixture::new();
    let (turn, lease) = lease_for(&fixture);
    let original = original_expiry(&fixture);
    assert!(fixture
        .store
        .bind_leased_awareness_turn(&turn, &lease, original + 60)
        .is_err());
    extend_row(&mut fixture, 60 * 60);
    assert_eq!(
        fixture.store.lease_row_window(&lease, original + 60),
        LeaseRowWindow::NONE
    );
    assert!(fixture
        .store
        .bind_leased_awareness_turn(&turn, &lease, original + 60)
        .is_err());
    // Inside the original window it binds, and then it follows the row.
    fixture
        .store
        .bind_leased_awareness_turn(&turn, &lease, 500)
        .unwrap();
    assert!(fixture
        .store
        .lease_row_window(&lease, original + 60)
        .in_force()
        .is_some());
}

// ── WP-82 round 4: one answer to "until when is this lease good" ───────────

fn at(unix_secs: u64) -> luca_protocol::CanonicalTimestamp {
    luca_protocol::CanonicalTimestamp::parse(
        chrono::DateTime::from_timestamp(i64::try_from(unix_secs).unwrap(), 0)
            .unwrap()
            .to_rfc3339_opts(chrono::SecondsFormat::Secs, true),
    )
    .unwrap()
}

/// The reply admission's own check, as `admit_reply` makes it.
fn admits(fixture: &Fixture, lease: &NativeReplyLeaseV1, now: u64, row: LeaseRowWindow) -> bool {
    lease.matches_admission(
        &fixture.authority.owner_pubkey,
        &fixture.authority.resident_pubkey,
        &hash('a'),
        &[id("leased-context")],
        &[fixture.observation(1)],
        &at(now),
        row,
    )
}

fn bound_and_extended(seconds: u64) -> (Fixture, NativeReplyLeaseV1, u64) {
    let mut fixture = Fixture::new();
    let (turn, lease) = lease_for(&fixture);
    fixture
        .store
        .bind_leased_awareness_turn(&turn, &lease, 100)
        .unwrap();
    let original = original_expiry(&fixture);
    extend_row(&mut fixture, seconds);
    (fixture, lease, original)
}

#[test]
fn admission_follows_the_extended_row_and_ends_with_it() {
    let (fixture, lease, original) = bound_and_extended(60 * 60);
    let inside = original + 60;
    let end = original + 60 * 60;
    let row = fixture.store.lease_row_window(&lease, inside);
    assert_eq!(row.in_force(), Some(end));
    assert!(admits(&fixture, &lease, inside, row));
    // The old rule alone refuses it: the extension is what admits it.
    assert!(!admits(&fixture, &lease, inside, LeaseRowWindow::NONE));
    // At the end of the extended window it is over.
    let row = fixture.store.lease_row_window(&lease, end);
    assert!(!admits(&fixture, &lease, end, row));
    assert_eq!(lease.good_until(row), end);
}

/// The book's clean-up still cancels, on time, a lease no Active row holds.
/// The held lease in the same pass is kept. The order a real wait happens in
/// is `a_waiting_leased_reply_survives_both_clean_ups_and_is_admitted_after_the_answer`.
#[test]
fn the_clean_up_pass_still_cancels_an_expired_lease_no_row_holds() {
    let (fixture, held, original) = bound_and_extended(60 * 60);
    // Another lease with the same original expiry, bound to no row.
    let (_, plain) = lease_expiring(&fixture, original);
    let inside = original + 60;
    // The snapshot the pass takes, from the store, before it locks the book.
    let windows = fixture.store.lease_windows(inside);
    crate::luca::companion_awareness::source_runtime::synthetic_sweep(
        &[&held, &plain],
        &at(inside),
        &windows,
    );
    assert!(held.good_at_unix_secs(inside, fixture.store.lease_row_window(&held, inside)));
    // Cancelled for good: not even its own early window answers any more.
    assert!(!plain.good_at_unix_secs(101, LeaseRowWindow::NONE));
}

#[test]
fn a_stopped_or_finished_row_gives_no_extra_time() {
    for state in [
        ManagedDispatchState::Cancelled,
        ManagedDispatchState::Published,
        ManagedDispatchState::Failed,
        ManagedDispatchState::Interrupted,
    ] {
        let (mut fixture, lease, original) = bound_and_extended(60 * 60);
        let key = (
            fixture.trigger.id.to_hex(),
            fixture.resident.public_key().to_hex(),
        );
        fixture.store.dispatches.get_mut(&key).unwrap().state = state;
        let inside = original + 60;
        let row = fixture.store.lease_row_window(&lease, inside);
        assert_eq!(row, LeaseRowWindow::NONE, "{state:?}");
        assert!(!admits(&fixture, &lease, inside, row), "{state:?}");
        // The old rule still holds before the original expiry.
        assert!(admits(
            &fixture,
            &lease,
            500,
            fixture.store.lease_row_window(&lease, 500)
        ));
    }
}

#[test]
fn a_row_that_does_not_match_the_lease_exactly_gives_no_extra_time() {
    let (fixture, lease, original) = bound_and_extended(60 * 60);
    let inside = original + 60;
    let key = (
        fixture.trigger.id.to_hex(),
        fixture.resident.public_key().to_hex(),
    );
    // A lease naming another expiry than the row's original one.
    let (_, other_expiry) = lease_expiring(&fixture, original - 1);
    assert_eq!(
        fixture.store.lease_row_window(&other_expiry, inside),
        LeaseRowWindow::NONE
    );
    // A lease for another session.
    let (mut other_turn, _) = lease_for(&fixture);
    other_turn.scope.session_epoch = number(8);
    let other_session = crate::luca::companion_awareness::source_runtime::synthetic_reply_lease(
        &other_turn,
        &[crate::luca::companion_awareness::source_runtime::SourceMaterialBindingV1 {
            reference: fixture.observation(1),
            scope: crate::luca::companion_awareness::source_runtime::SourceMaterialScopeV1::ProfileChild(id("native-child")),
        }],
        original,
        &fixture.observation(1).captured_at,
    );
    assert_eq!(
        fixture.store.lease_row_window(&other_session, inside),
        LeaseRowWindow::NONE
    );
    // A lease the row is not holding, while it holds another.
    let (_, stranger) = lease_for(&fixture);
    assert_eq!(
        fixture.store.lease_row_window(&stranger, inside),
        LeaseRowWindow::NONE
    );
    assert!(!admits(
        &fixture,
        &stranger,
        inside,
        fixture.store.lease_row_window(&stranger, inside)
    ));
    // The lease the row does hold is still followed.
    assert!(
        fixture.store.dispatches[&key]
            .awareness_reply_lease
            .as_ref()
            == Some(&lease)
    );
    assert!(fixture
        .store
        .lease_row_window(&lease, inside)
        .in_force()
        .is_some());
    // A lease on a row that holds none yet is not followed either.
    let mut empty = Fixture::new();
    let (_, unattached) = lease_for(&empty);
    extend_row(&mut empty, 60 * 60);
    assert_eq!(
        empty
            .store
            .lease_row_window(&unattached, original_expiry(&empty) + 60),
        LeaseRowWindow::NONE
    );
}

// ── WP-82 round 5: the lease is kept while its turn waits (F-1) ─────────────

fn row_key(fixture: &Fixture) -> (String, String) {
    (
        fixture.trigger.id.to_hex(),
        fixture.resident.public_key().to_hex(),
    )
}

fn attached(fixture: &Fixture) -> Option<&NativeReplyLeaseV1> {
    fixture.store.dispatches[&row_key(fixture)]
        .awareness_reply_lease
        .as_ref()
}

/// A lease bound to its turn and the turn live (its row Active in session
/// 7), as a reply's is when it reads session material and asks the owner.
fn live_leased_turn() -> (Fixture, NativeReplyLeaseV1) {
    let mut fixture = Fixture::new();
    let (turn, lease) = lease_for(&fixture);
    fixture
        .store
        .bind_leased_awareness_turn(&turn, &lease, 100)
        .unwrap();
    fixture
        .store
        .bind_communication_turn_start(
            &fixture.trigger.id.to_hex(),
            &fixture.resident.public_key().to_hex(),
            CHANNEL,
            7,
            100,
        )
        .unwrap();
    assert_eq!(attached(&fixture), Some(&lease));
    (fixture, lease)
}

/// The card the turn raised, as the desktop links it.
fn card_link(fixture: &Fixture) -> PersonWaitLink {
    PersonWaitLink {
        dispatch_receipt_id: fixture.trigger.id.to_hex(),
        resident_pubkey: fixture.resident.public_key().to_hex(),
        conversation_id: CHANNEL.into(),
        session_epoch: 7,
        ceiling_unix_secs: 100 + MAX_DISPATCH_AUTHORITY_SECONDS,
    }
}

/// The store's clean-up, as any owner message to any resident runs it.
fn another_owner_message(fixture: &mut Fixture, now: u64) {
    let other = Keys::generate();
    let message = event(&fixture.owner, &other, "MEANWHILE_NOT_PERSISTED");
    fixture
        .store
        .stage_owner_event(&message, &[other.public_key().to_hex()], now)
        .unwrap();
}

/// The book's clean-up, as any snapshot or reservation runs it: the
/// windows gathered from the store first, then the pass.
fn book_clean_up(fixture: &Fixture, lease: &NativeReplyLeaseV1, now: u64) {
    crate::luca::companion_awareness::source_runtime::synthetic_sweep(
        &[lease],
        &at(now),
        &fixture.store.lease_windows(now),
    );
}

fn cancelled(lease: &NativeReplyLeaseV1) -> bool {
    lease.diagnostic_state_unix_secs(150, LeaseRowWindow::NONE) == "cancelled"
}

/// F-1 in the order it happens: the turn reads session material (the
/// lease), asks the owner, and waits past the original expiry with the card
/// open. Meanwhile both clean-ups run. Only then does the owner answer, and
/// every lease gate the publisher meets passes, in its order: the
/// publication check, the book's clean-up its preload runs, admission, the
/// per-observation recheck. Past the extended window every one refuses.
/// Reading the material is
/// `source_material_tests::reading_material_follows_the_row_window`.
#[test]
fn a_waiting_leased_reply_survives_both_clean_ups_and_is_admitted_after_the_answer() {
    let (mut fixture, lease) = live_leased_turn();
    let original = original_expiry(&fixture);
    let waiting = original + 60;
    let receipt = bound_receipt(&fixture);
    another_owner_message(&mut fixture, waiting);
    book_clean_up(&fixture, &lease, waiting);
    // Kept, though not usable: its time is still its own expiry.
    assert_eq!(attached(&fixture), Some(&lease));
    assert!(!cancelled(&lease));
    assert!(fixture
        .store
        .awareness_reply_lease(&receipt, waiting)
        .is_err());
    let row = fixture.store.lease_row_window(&lease, waiting);
    assert!(!admits(&fixture, &lease, waiting, row));
    // The owner answers the card the turn raised at 200 s.
    let end = fixture
        .store
        .extend_for_owner_answer(&card_link(&fixture), 200 * 1000, waiting * 1000)
        .unwrap();
    assert_eq!(end, original + (waiting - 200));
    let after = waiting + 60;
    assert_eq!(
        fixture
            .store
            .awareness_reply_lease(&receipt, after)
            .unwrap(),
        lease
    );
    book_clean_up(&fixture, &lease, after);
    let row = fixture.store.lease_row_window(&lease, after);
    assert_eq!(row.in_force(), Some(end));
    assert!(admits(&fixture, &lease, after, row));
    assert!(lease.allows(&fixture.observation(1), &at(after), row));
    // At the end of the extended window every gate refuses.
    assert!(fixture.store.awareness_reply_lease(&receipt, end).is_err());
    let row = fixture.store.lease_row_window(&lease, end);
    assert!(!admits(&fixture, &lease, end, row));
    assert!(!lease.allows(&fixture.observation(1), &at(end), row));
}

/// The same wait, but the turn is stopped while it waits: the lease is
/// cancelled, the clean-up lets go of it on time as before, the answer
/// extends nothing, and nothing is admitted.
#[test]
fn a_leased_reply_stopped_while_it_waits_is_cancelled_and_admits_nothing() {
    let (mut fixture, lease) = live_leased_turn();
    let original = original_expiry(&fixture);
    let waiting = original + 60;
    let receipt = bound_receipt(&fixture);
    fixture
        .store
        .cancel_exact(
            &fixture.owner.public_key().to_hex(),
            CHANNEL,
            &fixture.resident.public_key().to_hex(),
            &fixture.trigger.id.to_hex(),
            7,
        )
        .unwrap();
    assert!(cancelled(&lease));
    another_owner_message(&mut fixture, waiting);
    book_clean_up(&fixture, &lease, waiting);
    assert_eq!(attached(&fixture), None);
    assert_eq!(
        fixture
            .store
            .extend_for_owner_answer(&card_link(&fixture), 200 * 1000, waiting * 1000),
        Err(DispatchAuthorizationError::Cancelled)
    );
    let after = waiting + 60;
    assert!(fixture
        .store
        .awareness_reply_lease(&receipt, after)
        .is_err());
    let row = fixture.store.lease_row_window(&lease, after);
    assert!(!admits(&fixture, &lease, after, row));
    // Cancelled for good: not even inside its own original window.
    assert!(!lease.good_at_unix_secs(101, LeaseRowWindow::NONE));
}

/// A day after it was reserved, a lease is cancelled by either clean-up
/// whatever its row says, Active included: no slot is held for good.
#[test]
fn a_lease_a_day_old_is_cancelled_even_while_its_row_is_active() {
    let (mut fixture, lease) = live_leased_turn();
    let day = lease.kept_until_unix_secs();
    assert_eq!(day, 100 + MAX_DISPATCH_AUTHORITY_SECONDS);
    fixture.store.prune(day - 1);
    assert_eq!(attached(&fixture), Some(&lease));
    assert!(!cancelled(&lease));
    fixture.store.prune(day);
    assert_eq!(attached(&fixture), None);
    assert!(cancelled(&lease));
    assert_eq!(
        fixture.store.dispatches[&row_key(&fixture)].state,
        ManagedDispatchState::Active
    );

    let (fixture, lease) = live_leased_turn();
    book_clean_up(&fixture, &lease, day - 1);
    assert!(!cancelled(&lease));
    book_clean_up(&fixture, &lease, day);
    assert!(cancelled(&lease));
}
