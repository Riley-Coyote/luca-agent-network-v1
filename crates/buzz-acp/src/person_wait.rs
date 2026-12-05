//! Time spent waiting on the person is not the turn's time.
//!
//! A turn that raises a question or an approval for the person stops at that
//! request until the person answers, dismisses it, or the card ends. None of
//! the turn's own clocks may run during that wait:
//!
//! - [`TurnClocks`] are the idle limit and the hard limit of one prompt. The
//!   read loop awaits the person inline, so neither limit can fire during the
//!   wait; [`TurnClocks::resume_after_person`] moves both forward by exactly the
//!   time waited, so each goes on from where it stopped.
//! - [`PersonWaitClock`] is shared between one channel turn and the main
//!   loop's lost-turn safety net (`EventQueue`'s in-flight deadline), which
//!   runs in another task. While the clock says "waiting", that safety net
//!   does not expire the turn; afterwards it is moved forward by the time
//!   waited.
//!
//! - [`PersonWaitMark`] is one request's way to the person. The wait begins
//!   only once the request HAS BEEN WRITTEN to the channel: time queued behind
//!   another turn's open card is the channel's, not the person's, so it counts
//!   as this turn's activity but stops neither its hard limit nor the safety
//!   net, and it ends at the turn's own hard deadline (`lock_until`).
//!
//! A turn that is silent with nothing open for the person is untouched: both
//! structures only ever move a deadline by time measured around a request
//! that was actually sent to the person's channel. A card that ran out its
//! whole limit unanswered moves nothing either: the turn ends.

use std::sync::{Arc, Mutex, MutexGuard};
use std::time::{Duration, Instant};

/// Which of a prompt's two limits ran out first.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum TurnClockExpiry {
    /// No agent activity for the whole idle limit.
    Idle,
    /// The absolute cap on the whole prompt; `silence` is the time since the
    /// last activity.
    Hard { silence: Duration },
}

/// The idle limit and the hard limit of one prompt, on tokio's clock (so tests
/// drive them with paused time).
#[derive(Debug, Clone, Copy)]
pub(crate) struct TurnClocks {
    idle_timeout: Duration,
    idle_deadline: tokio::time::Instant,
    hard_deadline: tokio::time::Instant,
    last_activity_at: tokio::time::Instant,
}

impl TurnClocks {
    /// Start both clocks at `now`. `hard_deadline` is absolute so a cancel
    /// drain can inherit the remaining budget of the turn it cleans up.
    pub(crate) fn start(
        now: tokio::time::Instant,
        idle_timeout: Duration,
        hard_deadline: tokio::time::Instant,
    ) -> Self {
        Self {
            idle_timeout,
            idle_deadline: now + idle_timeout,
            hard_deadline,
            last_activity_at: now,
        }
    }

    /// The agent did something: the idle limit starts again from `now`.
    pub(crate) fn activity(&mut self, now: tokio::time::Instant) {
        self.idle_deadline = now + self.idle_timeout;
        self.last_activity_at = now;
    }

    /// Whether the idle limit is the one that would fire next. Decided before
    /// sleeping so the classification is immune to scheduler jitter.
    pub(crate) fn idle_fires_first(&self) -> bool {
        self.idle_deadline < self.hard_deadline
    }

    /// The earlier of the two deadlines.
    pub(crate) fn next_deadline(&self) -> tokio::time::Instant {
        if self.idle_fires_first() {
            self.idle_deadline
        } else {
            self.hard_deadline
        }
    }

    /// The absolute hard deadline, for the cancel path to inherit.
    pub(crate) fn hard_deadline(&self) -> tokio::time::Instant {
        self.hard_deadline
    }

    /// What ran out at `now`, classified as the loop classified it before it
    /// slept (`idle_first`), or `None` if nothing has.
    pub(crate) fn expired(
        &self,
        now: tokio::time::Instant,
        idle_first: bool,
    ) -> Option<TurnClockExpiry> {
        let deadline = if idle_first {
            self.idle_deadline
        } else {
            self.hard_deadline
        };
        if now < deadline {
            return None;
        }
        Some(self.classify(now, idle_first))
    }

    /// Name the expiry the loop is about to report.
    pub(crate) fn classify(&self, now: tokio::time::Instant, idle_first: bool) -> TurnClockExpiry {
        if idle_first {
            TurnClockExpiry::Idle
        } else {
            TurnClockExpiry::Hard {
                silence: now.saturating_duration_since(self.last_activity_at),
            }
        }
    }

    /// A successful steer grants a fresh hard budget; it never moves the cap
    /// backward. Returns whether it moved.
    pub(crate) fn renew_hard(&mut self, candidate: tokio::time::Instant) -> bool {
        if candidate > self.hard_deadline {
            self.hard_deadline = candidate;
            return true;
        }
        false
    }

    /// One request's way to the person is over. The wait for the channel was
    /// activity, so the idle limit starts again from its end. The person's
    /// wait stood both clocks still, so both move forward by it. A card that
    /// ran out its whole limit moves nothing: returns `true`, the turn ends.
    pub(crate) fn after_person(&mut self, outcome: PersonWaitOutcome) -> bool {
        if let Some(at) = outcome.channel_activity_at {
            self.activity(at);
        }
        if outcome.expired {
            return true;
        }
        self.resume_after_person(outcome.waited);
        false
    }

    /// The turn waited `waited` on the person: both clocks stood still for that
    /// long, so both deadlines (and the last-activity mark the hard limit's
    /// "silence" is measured from) move forward by exactly that much. A
    /// deadline that cannot move without overflowing stays where it is.
    pub(crate) fn resume_after_person(&mut self, waited: Duration) {
        if waited.is_zero() {
            return;
        }
        if let Some(idle) = self.idle_deadline.checked_add(waited) {
            self.idle_deadline = idle;
        }
        if let Some(hard) = self.hard_deadline.checked_add(waited) {
            self.hard_deadline = hard;
        }
        if let Some(last) = self.last_activity_at.checked_add(waited) {
            self.last_activity_at = last;
        }
    }
}

#[derive(Debug, Default)]
struct PersonWaitState {
    /// Requests open for the person right now (one at a time in practice).
    open: u32,
    /// When the current wait began, while `open > 0`.
    since: Option<Instant>,
    /// Total time of every finished wait.
    finished: Duration,
}

/// How long one channel turn has waited on the person, shared with the main
/// loop. Cheap to clone; every clone is the same clock.
#[derive(Debug, Clone, Default)]
pub struct PersonWaitClock {
    state: Arc<Mutex<PersonWaitState>>,
}

impl PersonWaitClock {
    /// A clock that has never waited.
    pub fn new() -> Self {
        Self::default()
    }

    fn lock(&self) -> MutexGuard<'_, PersonWaitState> {
        // The state is three plain numbers updated whole; a panic elsewhere
        // cannot leave it half-written, so a poisoned lock is still sound.
        match self.state.lock() {
            Ok(state) => state,
            Err(poisoned) => poisoned.into_inner(),
        }
    }

    /// A request went to the person. The wait ends when the guard is ended
    /// or dropped, so a cancelled turn never leaves the clock "waiting".
    pub fn begin(&self) -> PersonWaitGuard {
        self.begin_at(Instant::now())
    }

    pub(crate) fn begin_at(&self, now: Instant) -> PersonWaitGuard {
        let mut state = self.lock();
        if state.open == 0 {
            state.since = Some(now);
        }
        state.open = state.open.saturating_add(1);
        PersonWaitGuard {
            clock: self.clone(),
            ended: false,
        }
    }

    fn end_at(&self, now: Instant) {
        let mut state = self.lock();
        state.open = state.open.saturating_sub(1);
        if state.open == 0 {
            if let Some(since) = state.since.take() {
                state.finished = state
                    .finished
                    .saturating_add(now.saturating_duration_since(since));
            }
        }
    }

    /// Whether a request is open for the person right now.
    pub fn is_waiting(&self) -> bool {
        self.lock().open > 0
    }

    /// Total time waited on the person at `now`, including a wait still
    /// running.
    pub(crate) fn waited_at(&self, now: Instant) -> Duration {
        let state = self.lock();
        let running = state
            .since
            .map(|since| now.saturating_duration_since(since))
            .unwrap_or_default();
        state.finished.saturating_add(running)
    }
}

/// One request's way through the private channel to the person, and what it
/// tells the turn afterwards (WP-82).
#[derive(Debug, Default)]
pub(crate) struct PersonWaitMark {
    clock: Option<PersonWaitClock>,
    lock_until: Option<tokio::time::Instant>,
    channel_activity_at: Option<tokio::time::Instant>,
    written_at: Option<tokio::time::Instant>,
    guard: Option<PersonWaitGuard>,
    expired: bool,
}

/// What one request's way to the person means for the turn's clocks.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) struct PersonWaitOutcome {
    /// When the wait for the channel ended (got, or given up at the turn's
    /// hard deadline): that wait was activity, so the idle limit starts again
    /// from here.
    pub(crate) channel_activity_at: Option<tokio::time::Instant>,
    /// The person's wait: from the request written to its end. Zero when
    /// nothing was written.
    pub(crate) waited: Duration,
    /// The card ran out its whole limit unanswered: move nothing, end the
    /// turn.
    pub(crate) expired: bool,
}

impl PersonWaitMark {
    /// A request on a turn whose own hard deadline is `lock_until`, with that
    /// turn's shared clock if the pool installed one.
    pub(crate) fn new(clock: Option<PersonWaitClock>, lock_until: tokio::time::Instant) -> Self {
        Self {
            clock,
            lock_until: Some(lock_until),
            ..Self::default()
        }
    }

    /// The latest the channel may be waited for; `None` for no bound.
    pub(crate) fn lock_until(&self) -> Option<tokio::time::Instant> {
        self.lock_until
    }

    /// The wait for the channel ended at `at`, whether it was got or not.
    pub(crate) fn channel_activity(&mut self, at: tokio::time::Instant) {
        self.channel_activity_at = Some(at);
    }

    /// The request is on its way to the person: the wait begins now, and
    /// the shared clock holds the safety net from here.
    pub(crate) fn written(&mut self, at: tokio::time::Instant) {
        if self.written_at.is_none() {
            self.written_at = Some(at);
            self.guard = self.clock.as_ref().map(PersonWaitClock::begin);
        }
    }

    /// The card ran out its whole limit without an answer.
    pub(crate) fn expired(&mut self) {
        self.expired = true;
    }

    /// Whether a cancelled reply arriving at `now` can only be the card's
    /// own limit running out: the request has been open the whole limit.
    pub(crate) fn ran_out(&self, now: tokio::time::Instant) -> bool {
        self.written_at.is_some_and(|at| {
            now.saturating_duration_since(at)
                >= Duration::from_secs(luca_protocol::MANAGED_PERMISSION_TIMEOUT_SECS)
        })
    }

    /// End the wait at `now` and say what it means for the turn.
    pub(crate) fn settle(mut self, now: tokio::time::Instant) -> PersonWaitOutcome {
        drop(self.guard.take());
        let waited = self
            .written_at
            .map(|at| now.saturating_duration_since(at))
            .unwrap_or_default();
        PersonWaitOutcome {
            channel_activity_at: self.channel_activity_at,
            waited,
            expired: self.expired,
        }
    }
}

/// One open request on a [`PersonWaitClock`]. Ends the wait on drop.
#[derive(Debug)]
pub struct PersonWaitGuard {
    clock: PersonWaitClock,
    ended: bool,
}

impl PersonWaitGuard {
    #[cfg(test)]
    pub(crate) fn end_at(mut self, now: Instant) {
        self.ended = true;
        self.clock.end_at(now);
    }
}

impl Drop for PersonWaitGuard {
    fn drop(&mut self) {
        if !self.ended {
            self.ended = true;
            self.clock.end_at(Instant::now());
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const IDLE: Duration = Duration::from_secs(5 * 60);
    const HARD: Duration = Duration::from_secs(8 * 60);
    const TEN_MINUTES: Duration = Duration::from_secs(10 * 60);

    fn clocks() -> TurnClocks {
        let now = tokio::time::Instant::now();
        TurnClocks::start(now, IDLE, now + HARD)
    }

    /// Run the loop's own check the way the read loop runs it.
    fn check(clocks: &TurnClocks) -> Option<TurnClockExpiry> {
        clocks.expired(tokio::time::Instant::now(), clocks.idle_fires_first())
    }

    #[tokio::test(start_paused = true)]
    async fn a_question_open_ten_minutes_then_answered_does_not_time_the_turn_out() {
        let mut clocks = clocks();
        // The question arrives one minute in; reading it is activity.
        tokio::time::advance(Duration::from_secs(60)).await;
        clocks.activity(tokio::time::Instant::now());
        let asked = tokio::time::Instant::now();
        // The person takes ten minutes, longer than both limits.
        tokio::time::advance(TEN_MINUTES).await;
        let waited = tokio::time::Instant::now() - asked;
        clocks.resume_after_person(waited);
        assert_eq!(check(&clocks), None, "neither clock ran during the wait");
        // Each clock goes on from where it stopped: the idle limit had its
        // whole five minutes left, the hard limit seven.
        tokio::time::advance(IDLE - Duration::from_secs(1)).await;
        assert_eq!(check(&clocks), None);
        tokio::time::advance(Duration::from_secs(1)).await;
        assert_eq!(check(&clocks), Some(TurnClockExpiry::Idle));
    }

    #[tokio::test(start_paused = true)]
    async fn the_same_ten_minutes_silent_with_nothing_open_times_out_on_the_idle_limit() {
        let mut clocks = clocks();
        tokio::time::advance(Duration::from_secs(60)).await;
        clocks.activity(tokio::time::Instant::now());
        tokio::time::advance(IDLE - Duration::from_secs(1)).await;
        assert_eq!(check(&clocks), None);
        // Exactly at five minutes of silence, as today: not one second later.
        tokio::time::advance(Duration::from_secs(1)).await;
        assert_eq!(check(&clocks), Some(TurnClockExpiry::Idle));
    }

    #[tokio::test(start_paused = true)]
    async fn the_hard_limit_stands_still_during_the_wait_and_fires_on_time_without_one() {
        // Keep the idle limit out of the way: activity every minute.
        let long_idle = Duration::from_secs(60 * 60);
        let start = tokio::time::Instant::now();
        let mut waiting = TurnClocks::start(start, long_idle, start + HARD);
        let mut silent = TurnClocks::start(start, long_idle, start + HARD);
        tokio::time::advance(Duration::from_secs(60)).await;
        waiting.activity(tokio::time::Instant::now());
        silent.activity(tokio::time::Instant::now());
        let asked = tokio::time::Instant::now();
        tokio::time::advance(TEN_MINUTES).await;
        // Without a question: eight minutes after the start, hard timeout.
        assert!(matches!(check(&silent), Some(TurnClockExpiry::Hard { .. })));
        // With the question open those ten minutes: seven minutes of budget
        // remain after the answer.
        waiting.resume_after_person(tokio::time::Instant::now() - asked);
        assert_eq!(check(&waiting), None);
        tokio::time::advance(Duration::from_secs(7 * 60) - Duration::from_secs(1)).await;
        assert_eq!(check(&waiting), None);
        tokio::time::advance(Duration::from_secs(1)).await;
        assert_eq!(
            check(&waiting),
            Some(TurnClockExpiry::Hard {
                silence: Duration::from_secs(7 * 60)
            })
        );
    }

    #[tokio::test(start_paused = true)]
    async fn a_zero_wait_changes_nothing_and_steer_never_moves_the_cap_back() {
        let mut clocks = clocks();
        let before = clocks.hard_deadline();
        clocks.resume_after_person(Duration::ZERO);
        assert_eq!(clocks.hard_deadline(), before);
        assert!(!clocks.renew_hard(before - Duration::from_secs(1)));
        assert!(clocks.renew_hard(before + Duration::from_secs(1)));
        assert_eq!(clocks.hard_deadline(), before + Duration::from_secs(1));
    }

    #[tokio::test(start_paused = true)]
    async fn queued_behind_another_card_longer_than_idle_survives_and_the_hard_limit_runs_on() {
        let mut clocks = clocks();
        let shared = PersonWaitClock::new();
        tokio::time::advance(Duration::from_secs(60)).await;
        clocks.activity(tokio::time::Instant::now());
        let mut mark = PersonWaitMark::new(Some(shared.clone()), clocks.hard_deadline());
        // Six minutes queued behind another turn's open card: longer than
        // the idle limit, shorter than the hard one. Not the person's wait:
        // the safety net's clock is not held.
        tokio::time::advance(Duration::from_secs(6 * 60)).await;
        assert!(!shared.is_waiting());
        mark.channel_activity(tokio::time::Instant::now());
        mark.written(tokio::time::Instant::now());
        assert!(shared.is_waiting(), "the person's wait begins once written");
        // The person answers after two minutes.
        tokio::time::advance(Duration::from_secs(2 * 60)).await;
        let outcome = mark.settle(tokio::time::Instant::now());
        assert!(!shared.is_waiting());
        assert_eq!(outcome.waited, Duration::from_secs(2 * 60));
        assert!(!clocks.after_person(outcome));
        // Nine minutes in: the idle limit started again when the channel was
        // got, so the turn is alive.
        assert_eq!(check(&clocks), None);
        // The hard limit moved by the person's two minutes only, not by the
        // six queued: eight plus two is ten.
        tokio::time::advance(Duration::from_secs(60) - Duration::from_secs(1)).await;
        assert_eq!(check(&clocks), None);
        tokio::time::advance(Duration::from_secs(1)).await;
        assert!(matches!(check(&clocks), Some(TurnClockExpiry::Hard { .. })));
    }

    #[tokio::test(start_paused = true)]
    async fn a_channel_wait_given_up_at_the_hard_deadline_moves_nothing_and_the_turn_ends() {
        let mut clocks = clocks();
        let mark = PersonWaitMark::new(None, clocks.hard_deadline());
        assert_eq!(mark.lock_until(), Some(clocks.hard_deadline()));
        let mut mark = mark;
        tokio::time::advance(HARD).await;
        mark.channel_activity(tokio::time::Instant::now());
        let outcome = mark.settle(tokio::time::Instant::now());
        assert_eq!(outcome.waited, Duration::ZERO, "nothing was written");
        assert!(!clocks.after_person(outcome));
        assert!(matches!(check(&clocks), Some(TurnClockExpiry::Hard { .. })));
    }

    #[tokio::test(start_paused = true)]
    async fn a_card_that_ran_out_its_whole_limit_moves_no_clock() {
        let limit = Duration::from_secs(luca_protocol::MANAGED_PERMISSION_TIMEOUT_SECS);
        let mut clocks = clocks();
        let before = clocks.hard_deadline();
        let mut mark = PersonWaitMark::new(None, before);
        mark.channel_activity(tokio::time::Instant::now());
        mark.written(tokio::time::Instant::now());
        tokio::time::advance(limit - Duration::from_secs(1)).await;
        assert!(!mark.ran_out(tokio::time::Instant::now()));
        tokio::time::advance(Duration::from_secs(1)).await;
        assert!(mark.ran_out(tokio::time::Instant::now()));
        mark.expired();
        assert!(clocks.after_person(mark.settle(tokio::time::Instant::now())));
        assert_eq!(
            clocks.hard_deadline(),
            before,
            "no shift for an expired card"
        );
    }

    #[test]
    fn the_shared_clock_counts_only_open_time_and_ends_on_drop() {
        let clock = PersonWaitClock::new();
        let t0 = Instant::now();
        assert!(!clock.is_waiting());
        assert_eq!(clock.waited_at(t0), Duration::ZERO);
        let guard = clock.begin_at(t0);
        assert!(clock.is_waiting());
        assert_eq!(clock.waited_at(t0 + TEN_MINUTES), TEN_MINUTES);
        guard.end_at(t0 + TEN_MINUTES);
        assert!(!clock.is_waiting());
        // Time after the answer is not waiting time.
        assert_eq!(clock.waited_at(t0 + TEN_MINUTES * 3), TEN_MINUTES);
        // A guard dropped by a cancelled turn still ends the wait.
        let dropped = clock.begin();
        drop(dropped);
        assert!(!clock.is_waiting());
        // Clones are the same clock.
        let other = clock.clone();
        let guard = other.begin_at(Instant::now());
        assert!(clock.is_waiting());
        drop(guard);
        assert!(!clock.is_waiting());
    }
}
