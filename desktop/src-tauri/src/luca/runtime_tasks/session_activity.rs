//! The one background reader of what native sessions are doing after a send.
//!
//! It reads files only: Claude Code's own `sessions/<pid>.json` records, and
//! the session file of a message this app sent. It never starts a model, a
//! session or a page. The one program it may start is `/bin/ps`, and only to
//! settle a (pid, start time) pair it has not settled before, all such pids of
//! one tick in one call. A session's title and every message text are the
//! person's words: they are hashed or prefix-checked for comparison, never
//! kept, logged or sent.
//!
//! Claude Code's own records are the one answer to "which Claude Code
//! sessions are open". A list reads them through the board when the board's
//! reading is at most 3 s old, else reads them itself (the same code, the
//! same `ps` answers); it starts `claude agents` only when that reading
//! failed. A list's "can send" follows the send's own rules; the strict check
//! that guards a send keeps its own call.
//!
//! Scope: the board describes this Mac's sessions, not a community's data.
//! Change events are emitted only while the owner and relay that last listed
//! sessions are still current. A sent message's progress is saved by its own
//! path under the task-memory lock (owner-scoped) and emitted only in the
//! task's own scope; a failed save changes nothing and is tried again next
//! tick. Tracks are keyed by task and dropped once the task is not watched.
//! A session file that shrank or was replaced is no longer the file being
//! followed: the follow ends (`LostTrack`), the last proven step stays, and
//! nothing later in it is read as the message's.
//!
//! What stays past the watch, for a finished send only: when the turn that
//! took the message is proven finished, the same write that ends the watch
//! (and drops the hash) keeps where that turn sits in the session's file
//! (`NativeReplySpanV1`: the file's path and two byte offsets; no hash, no
//! text), in the saved receipt only. It is there so the resident that
//! proposed the send, in the conversation it was approved in, can read the
//! session's reply once (`read_reply`: bounded in bytes; Polyphonic never
//! keeps, logs or emits it. The asking resident's own runtime keeps its tool
//! results in its own transcript, and the resident may quote the reply into
//! the conversation). It is dropped 24 hours after the ending
//! (`REPLY_KEPT_MS`, from the ending's own time), and with the task. A send
//! that ends any other way keeps nothing past its watch. The follower itself
//! still never reads, keeps or logs message text.

use std::{
    collections::{HashMap, HashSet},
    fs::File,
    io::{Read as _, Seek as _, SeekFrom},
    sync::{
        atomic::{AtomicBool, Ordering},
        mpsc, Arc,
    },
    thread::JoinHandle,
    time::SystemTime,
};

use chrono::DateTime;
use sha2::{Digest as _, Sha256};

use super::*;

/// The one event: "something changed, read again". Never an id, title or text.
const ACTIVITY_EVENT_NAME: &str = "luca://session-activity";
const FAST_TICK: Duration = Duration::from_secs(2);
const SLOW_TICK: Duration = Duration::from_secs(15);
const PAGE_INTEREST: Duration = Duration::from_secs(5 * 60);
/// A watched message keeps the fast pace this long after its step changed.
const RECENT_CHANGE: Duration = Duration::from_secs(10 * 60);
const WATCH_LIMIT_MS: i64 = 24 * 60 * 60 * 1000;
const INTERRUPTED_BLOCK_MS: i64 = 10 * 60 * 1000;
const CODEX_RECENT_WRITE: Duration = Duration::from_secs(2 * 60);
/// A line written this long before the send cannot be the sent message.
const CLOCK_SLACK_MS: i64 = 2_000;
const MAX_READ_PER_TICK: u64 = 8 * 1024 * 1024;
/// A list never shows a reading of Claude Code's records older than this.
const CLAUDE_FRESH: Duration = Duration::from_secs(3);
/// After loading the saved tasks failed, it is tried again no sooner than this.
const LOAD_RETRY: Duration = Duration::from_secs(60);
/// How far back from the dispatch point a Codex file is read to learn whether
/// a turn was already open when the message was sent.
const CODEX_LOOK_BACK: u64 = 1024 * 1024;
/// How far back from the send a Claude Code file is read, once, to know
/// whether a turn was already running.
const CLAUDE_LOOK_BACK: u64 = 1024 * 1024;
/// Claude Code's own line for a turn the person stopped (seen 7 times on this
/// Mac, 4 of them as a turn's last line). A fixed prefix, never the person's.
const INTERRUPT_MARKER: &str = "[Request interrupted by user";
/// The most of a reply a resident is given.
const MAX_REPLY_BYTES: usize = 8 * 1024;
/// Where a finished reply sits is kept this long after the ending.
const REPLY_KEPT_MS: i64 = 24 * 60 * 60 * 1000;

/// What an open session is doing, as far as the evidence goes.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SessionActivityStateV1 {
    /// Busy, or a state this reader does not know.
    Working,
    /// Waiting on the person in the session's own app.
    NeedsYou,
    /// Open and not doing anything.
    Idle,
}

/// What a waiting session is waiting on.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum NeedsYouKindV1 {
    /// A permission prompt, sandbox request, worker request or goal proposal.
    Permission,
    /// A question to the person.
    Question,
    /// A reason this reader does not know.
    Other,
}

/// One session's activity and when it last changed (ms).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) struct SessionActivityV1 {
    pub activity: SessionActivityStateV1,
    pub needs_you_kind: Option<NeedsYouKindV1>,
    pub at_ms: Option<i64>,
}

/// How far a sent message has got. Each step is set only on evidence.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum NativeProgressStepV1 {
    /// The session took the message up after the send.
    PickedUp,
    /// The turn that took it is running.
    Working,
    /// The session is waiting on the person.
    NeedsYou,
    /// The turn that took it ended.
    Finished,
    /// The turn that took it failed. Set for Claude Code only: Codex has shown
    /// no failure shape.
    Failed,
    /// The turn that took it was stopped. Set for Claude Code only: Codex has
    /// shown no stopped shape.
    Interrupted,
    /// The message was dropped from the session's queue. No shape for this has
    /// been seen, so the reader never sets it; it is kept for the page's type.
    NotDelivered,
}

impl NativeProgressStepV1 {
    pub(super) fn is_final(self) -> bool {
        matches!(
            self,
            Self::Finished | Self::Failed | Self::Interrupted | Self::NotDelivered
        )
    }

    /// The order a message moves in: sent (no step), picked up, working or
    /// needs-you (the same height: a session moves between them), one ending.
    fn height(self) -> u8 {
        match self {
            Self::PickedUp => 1,
            Self::Working | Self::NeedsYou => 2,
            Self::Finished | Self::Failed | Self::Interrupted | Self::NotDelivered => 3,
        }
    }
}

/// Whether a new reading may replace the saved progress. A step never goes
/// back, nothing follows an ending, and the same reading again is no change.
pub(super) fn progress_may_replace(
    current: Option<NativeProgressV1>,
    next: NativeProgressV1,
) -> bool {
    match current {
        None => true,
        Some(current) => {
            !current.step.is_final()
                && next.step.height() >= current.step.height()
                && (next.step, next.needs_you_kind) != (current.step, current.needs_you_kind)
        }
    }
}

/// The sent message's progress past "delivered", as saved on its task.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NativeProgressV1 {
    pub step: NativeProgressStepV1,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub needs_you_kind: Option<NeedsYouKindV1>,
    /// When the evidence for this step was written (ms).
    pub at: i64,
}

/// Why the reader stopped following a sent message that never reached an
/// ending. Not a step: the saved step stays the last one proven.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum NativeFollowEndV1 {
    /// It could never be followed: in Codex a turn was already open when it
    /// was sent, or that could not be ruled out; or the send itself could not
    /// be read back.
    CouldNeverBeFollowed,
    /// A day passed with no ending.
    StoppedAfterADay,
    /// The session's file shrank or was replaced: it is no longer the file
    /// being followed, and nothing later in it is read as this message's.
    LostTrack,
}

/// Why a watch that is over ends: `None` when an ending came first.
pub(super) fn watch_end_reason(
    task: &RuntimeTaskProjectionV1,
    now: DateTime<Utc>,
) -> Option<NativeFollowEndV1> {
    if task
        .native_progress
        .is_some_and(|progress| progress.step.is_final())
    {
        return None;
    }
    match sent_age_ms(task, now) {
        Some(age) if age >= WATCH_LIMIT_MS => Some(NativeFollowEndV1::StoppedAfterADay),
        _ => Some(NativeFollowEndV1::CouldNeverBeFollowed),
    }
}

/// What the reader needs to recognise a sent message. Kept in the saved
/// receipt only, and only while it is watched: never in an event, a command
/// answer or the page's types.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NativeWatchV1 {
    /// Lowercase hex SHA-256 of the exact message bytes, the courier's form.
    pub message_sha256: String,
    /// The receiving session's own file, resolved at dispatch.
    pub session_file: String,
    /// That file's length at dispatch: reading starts here.
    #[serde(default)]
    pub session_file_length: u64,
    /// That file's (device, inode) at dispatch, where the platform says: a
    /// file at the same path that is not this one is never followed. Absent
    /// in older receipts, which are followed as before.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub session_file_identity: Option<NativeFileIdentityV1>,
}

/// A file's (device, inode), to tell the file sent into from another one
/// later found at the same path.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct NativeFileIdentityV1 {
    /// The device the file is on.
    pub dev: u64,
    /// The file's inode on that device.
    pub ino: u64,
}

impl NativeFileIdentityV1 {
    /// The identity of the file at `path`, where the platform says.
    pub fn of(path: &Path) -> Option<Self> {
        Self::from_metadata(&std::fs::metadata(path).ok()?)
    }

    /// The identity in `metadata`, where the platform says.
    pub fn from_metadata(metadata: &std::fs::Metadata) -> Option<Self> {
        file_identity(metadata).map(|(dev, ino)| Self { dev, ino })
    }
}

/// Where the turn that answered a sent message sits in the receiving
/// session's file, kept once that turn is proven finished. Saved in the
/// receipt only, like `NativeWatchV1`: never in an event, a command answer or
/// the page's types. No hash and no text: only the file and two offsets.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NativeReplySpanV1 {
    /// The receiving session's own file, as resolved at dispatch.
    pub session_file: String,
    /// Just after the line that took the message.
    pub start: u64,
    /// Just after the line that ended the turn that took it.
    pub end: u64,
    /// That ending's own time (ms). The step may end later than our first
    /// ending, so the reply is checked against this. Absent in places kept
    /// before it was recorded: those use the step's time, as then.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ended_at: Option<i64>,
}

/// The receiving session's reply, read on demand and never kept.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(super) struct NativeReplyV1 {
    /// At most `MAX_REPLY_BYTES`, cut on a character boundary.
    pub text: String,
    pub truncated: bool,
    /// The whole reply's size in bytes.
    pub size_bytes: usize,
}

/// The lowercase hex SHA-256 of a message, the same form the courier uses.
pub(super) fn message_sha256(text: &str) -> String {
    hex::encode(Sha256::digest(text.as_bytes()))
}

fn same_message(text: &str, expected: &str) -> bool {
    message_sha256(text) == expected || message_sha256(text.trim()) == expected
}

fn timestamp_ms(value: Option<&str>) -> Option<i64> {
    DateTime::parse_from_rfc3339(value?)
        .ok()
        .map(|time| time.timestamp_millis())
}

fn sent_age_ms(task: &RuntimeTaskProjectionV1, now: DateTime<Utc>) -> Option<i64> {
    timestamp_ms(Some(&task.started_at)).map(|sent| now.timestamp_millis() - sent)
}

// ---------------------------------------------------------------------------
// What the lists ask of a Claude Code session's controller.

/// What a Claude Code session's own status says, through the one mapping
/// the board, the lists and a send all use.
// Only the unix record reader reads all of it; elsewhere a send reads `refuses`.
#[cfg_attr(not(unix), allow(dead_code))]
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) struct ClaudeStatusV1 {
    /// `None` when the status says nothing this reader can stand behind.
    pub activity: Option<SessionActivityStateV1>,
    pub needs_you_kind: Option<NeedsYouKindV1>,
    /// A status a send accepts at all (`idle`, `busy` or `waiting`).
    pub known: bool,
    /// The words a send is refused with because of this status, if it is.
    pub refuses: Option<&'static str>,
}

/// The one mapping from a record's `status` and `waitingFor` to what a list
/// shows and whether a send is refused. Never more than the evidence.
///
/// | status  | waitingFor                                  | activity  | kind       | send refused with |
/// |---------|---------------------------------------------|-----------|------------|-------------------|
/// | idle    | -                                           | idle      | -          | -                 |
/// | busy    | -                                           | working   | -          | -                 |
/// | shell   | -                                           | working   | -          | (not sendable)    |
/// | waiting | permission prompt, sandbox request, worker request, goal proposal | needs_you | permission | waiting for your OK |
/// | waiting | input needed                                | needs_you | question   | waiting for an answer |
/// | waiting | dialog open, anything else, none            | needs_you | other      | something open    |
/// | other   | -                                           | not known | -          | (not sendable)    |
///
/// `shell` is one of the four statuses Claude Code itself writes, and its
/// own screens show it as working (read in the 2.1.323 binary); a send's
/// own check does not accept it.
pub(super) fn claude_status(status: Option<&str>, waiting_for: Option<&str>) -> ClaudeStatusV1 {
    use NeedsYouKindV1::{Other, Permission, Question};
    use SessionActivityStateV1::{Idle, NeedsYou, Working};
    let (activity, needs_you_kind, known, refuses) = match status {
        Some("idle") => (Some(Idle), None, true, None),
        Some("busy") => (Some(Working), None, true, None),
        Some("shell") => (Some(Working), None, false, None),
        Some("waiting") => match waiting_for {
            Some("permission prompt" | "sandbox request" | "worker request" | "goal proposal") => (
                Some(NeedsYou),
                Some(Permission),
                true,
                Some(delegation::CLAUDE_WAITING_FOR_OK),
            ),
            Some("input needed") => (
                Some(NeedsYou),
                Some(Question),
                true,
                Some(delegation::CLAUDE_WAITING),
            ),
            _ => (
                Some(NeedsYou),
                Some(Other),
                true,
                Some(delegation::CLAUDE_SOMETHING_OPEN),
            ),
        },
        _ => (None, None, false, None),
    };
    ClaudeStatusV1 {
        activity,
        needs_you_kind,
        known,
        refuses,
    }
}

/// One Claude Code session's controller, as a list may show it.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum ClaudeControllerV1 {
    /// Open in Claude Code, and a send's own check would take a message.
    Live,
    /// Open in Claude Code with something waiting on the person: it takes no
    /// message, and a send is refused with these words.
    Waiting(&'static str),
    /// Proven not open.
    Saved,
    /// Not known, or a send's own check would refuse it for another reason.
    Unknown,
}

impl ClaudeControllerV1 {
    /// The answer from one `claude agents --json` snapshot, by the same strict
    /// check a send uses. Only used when a fresh reading of the records failed.
    pub(super) fn from_snapshot(
        snapshot: Option<&str>,
        target: &targets::RuntimeTaskExistingTargetV1,
    ) -> Self {
        let Some(output) = snapshot else {
            return Self::Unknown;
        };
        match delegation::dashboard_claude_is_live(output, target) {
            Ok(true) => Self::Live,
            Ok(false) => Self::Saved,
            Err(reason) => [
                delegation::CLAUDE_WAITING,
                delegation::CLAUDE_WAITING_FOR_OK,
                delegation::CLAUDE_SOMETHING_OPEN,
            ]
            .into_iter()
            .find(|sentence| reason == *sentence)
            .map_or(Self::Unknown, Self::Waiting),
        }
    }
}

/// One proven-open Claude Code session on the board.
// Only the unix record reader builds entries; elsewhere the board stays empty.
#[cfg_attr(not(unix), allow(dead_code))]
#[derive(Clone, Debug, PartialEq, Eq)]
pub(super) struct ClaudeBoardEntryV1 {
    /// `None` when the record's status says nothing this reader can stand behind.
    pub activity: Option<SessionActivityV1>,
    pub interactive: bool,
    /// Why a send is refused because of the session's status, if it is.
    pub refuses: Option<&'static str>,
    /// Passes a send's own rules on this reading, apart from the folder:
    /// interactive, a status a send knows, exactly one record for the
    /// session, a clean title no other record carries.
    pub sendable: bool,
    /// The record's working folder, canonical. Memory only.
    pub cwd: Option<PathBuf>,
}

/// What one read of Claude Code's records proved.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub(super) struct ClaudeViewV1 {
    /// Sessions whose record is proven to belong to its running process.
    pub entries: HashMap<Uuid, ClaudeBoardEntryV1>,
    /// Sessions with a record that could not be proven either way, or that
    /// could not be fully read.
    pub unproven: HashSet<Uuid>,
    /// The records folder was read. Without it nothing is "not open".
    pub readable: bool,
    /// Every record in the folder was read and tied to a session. Without it
    /// a session with no proven record is not known, never "not open".
    pub complete: bool,
    /// Sessions with an odd record `claude agents` would still list: a send
    /// would see more than one record, so none of them is sendable.
    pub odd_listed: HashSet<Uuid>,
    /// Sessions with more than one record (odd, unproven or proven): a sent
    /// message's progress reads them as not known. Lists do not use this.
    pub several: HashSet<Uuid>,
}

/// Whether a Claude Code session is open, as the same-process check found it.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum ClaudeOpenV1 {
    Open(SessionActivityV1),
    /// No record, or its process is gone or proven different.
    NotOpen,
    /// A record exists but is not proven, or the folder was not read.
    Unknown,
}

impl ClaudeViewV1 {
    /// No proven record: not known unless every record was read and none of
    /// them is this session's.
    fn not_known(&self, session: Uuid) -> bool {
        !self.readable || !self.complete || self.unproven.contains(&session)
    }

    pub(super) fn open_state(&self, session: Uuid) -> ClaudeOpenV1 {
        match self.entries.get(&session) {
            // Open, but its status says nothing to stand behind: not known.
            Some(entry) => entry
                .activity
                .map_or(ClaudeOpenV1::Unknown, ClaudeOpenV1::Open),
            None if self.not_known(session) => ClaudeOpenV1::Unknown,
            None => ClaudeOpenV1::NotOpen,
        }
    }

    /// Whether the session is open, for following a sent message only: a
    /// session with another record beside the chosen one is not known, so
    /// one record's idle never finishes it.
    pub(super) fn progress_state(&self, session: Uuid) -> ClaudeOpenV1 {
        if self.several.contains(&session) {
            return ClaudeOpenV1::Unknown;
        }
        self.open_state(session)
    }

    /// The list's answer for one target, by a send's own rules: "can send"
    /// here only where a send's own check would take the message.
    pub(super) fn controller(
        &self,
        target: &targets::RuntimeTaskExistingTargetV1,
    ) -> ClaudeControllerV1 {
        let session = target.provider_session_id;
        match self.entries.get(&session) {
            Some(entry)
                if entry.sendable
                    && !self.odd_listed.contains(&session)
                    && entry.cwd.as_deref() == Some(target.canonical_working_folder.as_path()) =>
            {
                match entry.refuses {
                    Some(reason) => ClaudeControllerV1::Waiting(reason),
                    None => ClaudeControllerV1::Live,
                }
            }
            Some(_) => ClaudeControllerV1::Unknown,
            None if self.not_known(session) => ClaudeControllerV1::Unknown,
            None => ClaudeControllerV1::Saved,
        }
    }

    /// Sessions that may be open in an interactive Claude Code, kept out of
    /// automated runs. When in doubt a session is the person's: a record that
    /// could not be proven or fully read counts.
    pub(super) fn open_interactive(&self) -> HashSet<Uuid> {
        self.entries
            .iter()
            .filter(|(_, entry)| entry.interactive)
            .map(|(id, _)| *id)
            .chain(self.unproven.iter().copied())
            .collect()
    }

    /// The session's activity, when its record is proven.
    pub(super) fn activity(&self, session: Uuid) -> Option<SessionActivityV1> {
        self.entries.get(&session).and_then(|entry| entry.activity)
    }
}

// ---------------------------------------------------------------------------
// The board: what the lists read. Machine-level, not community data.

/// What the lists read; fields stay private to this module and its tests.
#[derive(Default)]
pub(super) struct Board {
    /// The last reading of Claude Code's records, `None` when it failed.
    claude: Option<ClaudeViewV1>,
    /// When that reading was taken.
    claude_read_at: Option<Instant>,
    codex: HashMap<Uuid, SessionActivityV1>,
    page_asked: Option<Instant>,
    page_scope: Option<(String, luca_protocol::Sha256Ref)>,
    wake: Option<mpsc::SyncSender<()>>,
}

fn board() -> &'static Mutex<Board> {
    static BOARD: OnceLock<Mutex<Board>> = OnceLock::new();
    BOARD.get_or_init(|| Mutex::new(Board::default()))
}

/// The last known Codex activity of one session, or `None` when not known.
pub(super) fn codex_activity_of(session: Uuid) -> Option<SessionActivityV1> {
    board().lock().ok()?.codex.get(&session).copied()
}

/// A view of Claude Code's records no older than `CLAUDE_FRESH`: the
/// board's when it is that fresh, else a reading taken now by `read`. `None`
/// only when that reading failed.
pub(super) fn fresh_claude_view(
    board: &Mutex<Board>,
    now: Instant,
    read: impl FnOnce() -> Option<ClaudeViewV1>,
) -> Option<ClaudeViewV1> {
    if let Ok(board) = board.lock() {
        if let (Some(view), Some(at)) = (board.claude.as_ref(), board.claude_read_at) {
            if now.saturating_duration_since(at) <= CLAUDE_FRESH {
                return Some(view.clone());
            }
        }
    }
    read()
}

/// The lists' view of Claude Code: fresh, read here when the board's is old
/// or missing. It needs no reader thread; the `ps` answers stay shared.
pub(super) fn claude_listing() -> Option<ClaudeViewV1> {
    fresh_claude_view(board(), Instant::now(), read_claude_now)
}

/// What a list knows about Claude Code: a fresh reading of the records, or,
/// only when that failed, one `claude agents --json` snapshot.
pub(super) enum ClaudeListingV1 {
    Records(ClaudeViewV1),
    Snapshot(Option<String>),
}

impl ClaudeListingV1 {
    /// Read the records; start `snapshot` (the one program) only when that
    /// failed.
    pub(super) async fn read<F>(
        records: impl FnOnce() -> Option<ClaudeViewV1>,
        snapshot: impl FnOnce() -> F,
    ) -> Self
    where
        F: std::future::Future<Output = Option<String>>,
    {
        match records() {
            Some(view) => Self::Records(view),
            None => Self::Snapshot(snapshot().await),
        }
    }

    pub(super) fn controller(
        &self,
        target: &targets::RuntimeTaskExistingTargetV1,
    ) -> ClaudeControllerV1 {
        match self {
            Self::Records(view) => view.controller(target),
            Self::Snapshot(snapshot) => {
                ClaudeControllerV1::from_snapshot(snapshot.as_deref(), target)
            }
        }
    }

    pub(super) fn open_interactive(&self) -> HashSet<Uuid> {
        match self {
            Self::Records(view) => view.open_interactive(),
            Self::Snapshot(snapshot) => {
                delegation::dashboard_claude_open_sessions(snapshot.as_deref())
            }
        }
    }

    pub(super) fn activity(&self, session: Uuid) -> Option<SessionActivityV1> {
        match self {
            Self::Records(view) => view.activity(session),
            Self::Snapshot(_) => None,
        }
    }
}

/// A page asked for the list: read at the fast pace for a while, and send
/// change events to this owner and relay only.
pub(super) fn note_page_request(owner: &str, relay: &luca_protocol::Sha256Ref) {
    if let Ok(mut board) = board().lock() {
        board.page_asked = Some(Instant::now());
        board.page_scope = Some((owner.to_owned(), relay.clone()));
        if let Some(wake) = board.wake.as_ref() {
            let _ = wake.try_send(());
        }
    }
}

/// Put a new Claude Code reading on the board, stamped; whether it changed.
pub(super) fn publish_claude(board: &mut Board, claude: Option<ClaudeViewV1>, at: Instant) -> bool {
    let changed = board.claude != claude;
    board.claude_read_at = claude.is_some().then_some(at);
    board.claude = claude;
    changed
}

/// Put a new Codex reading on the board; whether it changed.
pub(super) fn publish_codex(board: &mut Board, codex: HashMap<Uuid, SessionActivityV1>) -> bool {
    let changed = board.codex != codex;
    board.codex = codex;
    changed
}

/// The event's scope: the owner and relay that listed are the current ones.
pub(super) fn scope_matches(
    listed: Option<&(String, luca_protocol::Sha256Ref)>,
    owner: Option<&str>,
    relay: Option<&luca_protocol::Sha256Ref>,
) -> bool {
    match (listed, owner, relay) {
        (Some((listed_owner, listed_relay)), Some(owner), Some(relay)) => {
            listed_owner == owner && listed_relay == relay
        }
        _ => false,
    }
}

// ---------------------------------------------------------------------------
// Decision 4, and when watching ends.

/// Whether one earlier task still blocks a new send to the same session.
pub(super) fn blocks_new_send(task: &RuntimeTaskProjectionV1, now: DateTime<Utc>) -> bool {
    match task.state {
        RuntimeTaskStateV1::Queued | RuntimeTaskStateV1::Active | RuntimeTaskStateV1::Stopping => {
            true
        }
        RuntimeTaskStateV1::Interrupted => {
            if task.operation != RuntimeTaskOperationV1::SendMessage {
                return true;
            }
            if task.native_progress.is_some() {
                return false;
            }
            sent_age_ms(task, now).is_none_or(|age| age < INTERRUPTED_BLOCK_MS)
        }
        _ => false,
    }
}

fn is_native_send(task: &RuntimeTaskProjectionV1) -> bool {
    task.operation == RuntimeTaskOperationV1::SendMessage
        && task.control_owner == RuntimeTaskControlOwnerV1::NativeApp
        && matches!(
            task.state,
            RuntimeTaskStateV1::AwaitingNative | RuntimeTaskStateV1::Interrupted
        )
}

/// Whether the reader still looks at this task's message.
pub(super) fn watched(task: &RuntimeTaskProjectionV1, now: DateTime<Utc>) -> bool {
    is_native_send(task)
        && task.native_watch.is_some()
        && task
            .provider_session_id
            .as_deref()
            .is_some_and(|id| Uuid::parse_str(id).is_ok())
        && !task
            .native_progress
            .is_some_and(|progress| progress.step.is_final())
        && sent_age_ms(task, now).is_some_and(|age| age < WATCH_LIMIT_MS)
}

/// A watch that is over (final step, 24 hours, unreadable send time) and
/// whose hash and file path should leave the saved receipt.
pub(super) fn watch_is_over(task: &RuntimeTaskProjectionV1, now: DateTime<Utc>) -> bool {
    task.native_watch.is_some() && is_native_send(task) && !watched(task, now)
}

/// The kept place of a finished reply, while it may still be read: the
/// ending is `Finished` and less than `REPLY_KEPT_MS` old.
pub(super) fn kept_reply(
    task: &RuntimeTaskProjectionV1,
    now: DateTime<Utc>,
) -> Option<&NativeReplySpanV1> {
    let ending = task.native_progress?;
    (ending.step == NativeProgressStepV1::Finished
        && now.timestamp_millis().saturating_sub(ending.at) < REPLY_KEPT_MS)
        .then_some(task.native_reply.as_ref())
        .flatten()
}

/// A kept reply place whose time is up (or that no finished ending backs),
/// and which should leave the saved receipt.
pub(super) fn reply_is_over(task: &RuntimeTaskProjectionV1, now: DateTime<Utc>) -> bool {
    task.native_reply.is_some() && kept_reply(task, now).is_none()
}

// ---------------------------------------------------------------------------
// Claude Code: the pid records and the same-process check (unix only).

#[cfg(unix)]
mod records {
    use std::io::Read as _;

    use super::*;

    const MAX_PID_FILES: usize = 512;
    const MAX_PID_FILE_BYTES: u64 = 64 * 1024;
    const MAX_PS_PIDS: usize = 64;
    const PS_TIMEOUT: Duration = Duration::from_secs(2);
    /// A pair `ps` could not answer is asked about again no sooner than this.
    pub(in super::super) const PS_RETRY: Duration = Duration::from_secs(60);

    /// What a record's title shows, for a send's two title rules, without the
    /// title: whether it is clean, and its hash to find another record with the
    /// same one. Memory only, for one reading: never printed, logged, saved or
    /// returned.
    #[derive(Clone, PartialEq, Eq)]
    pub(in super::super) struct ClaudeTitleV1 {
        pub clean: bool,
        pub sha256: String,
    }

    impl ClaudeTitleV1 {
        pub(in super::super) fn of(name: &str) -> Self {
            Self {
                clean: delegation::claude_title_is_clean(name),
                sha256: message_sha256(name),
            }
        }
    }

    impl std::fmt::Debug for ClaudeTitleV1 {
        fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
            formatter
                .debug_struct("ClaudeTitleV1")
                .field("clean", &self.clean)
                .finish_non_exhaustive()
        }
    }

    /// One readable `sessions/<pid>.json` record. The title is kept only as
    /// `ClaudeTitleV1`.
    #[derive(Clone, Debug, PartialEq, Eq)]
    pub(in super::super) struct ClaudePidFileV1 {
        pub pid: u32,
        pub session_id: Uuid,
        pub interactive: bool,
        pub status: Option<String>,
        pub waiting_for: Option<String>,
        pub proc_start: Option<String>,
        pub status_updated_at: Option<i64>,
        pub cwd: Option<String>,
        pub title: Option<ClaudeTitleV1>,
    }

    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct RawPidFile {
        pid: Option<serde_json::Value>,
        session_id: Option<serde_json::Value>,
        kind: Option<serde_json::Value>,
        status: Option<serde_json::Value>,
        waiting_for: Option<serde_json::Value>,
        proc_start: Option<serde_json::Value>,
        status_updated_at: Option<serde_json::Value>,
        cwd: Option<serde_json::Value>,
        name: Option<serde_json::Value>,
        parked_job_id: Option<serde_json::Value>,
    }

    fn text(value: Option<serde_json::Value>) -> Result<Option<String>, ()> {
        match value {
            None | Some(serde_json::Value::Null) => Ok(None),
            Some(serde_json::Value::String(text)) => Ok(Some(text)),
            Some(_) => Err(()),
        }
    }

    /// Why a record was not read whole, or is one `claude agents` leaves out.
    #[derive(Clone, Copy, Debug, PartialEq, Eq)]
    pub(in super::super) struct PidFileFaultV1 {
        /// The session it belongs to, when that much was read.
        pub session_id: Option<Uuid>,
        /// `claude agents --json`, the listing a send checks, would show it.
        pub listed: bool,
    }

    /// Parse one record. Anything odd is a fault, with the session id when the
    /// record names one. The pid must match the file's name.
    pub(in super::super) fn parse_pid_file(
        stem_pid: u32,
        bytes: &[u8],
    ) -> Result<ClaudePidFileV1, PidFileFaultV1> {
        let untied = PidFileFaultV1 {
            session_id: None,
            listed: false,
        };
        let raw: RawPidFile = serde_json::from_slice(bytes).map_err(|_| untied)?;
        let session_id = text(raw.session_id)
            .ok()
            .flatten()
            .and_then(|id| Uuid::parse_str(&id).ok())
            .ok_or(untied)?;
        // Read whole or not, a record of kind `interactive` or `bg` that is
        // not parked is one `claude agents --json` lists (2.1.323 binary).
        let kind = text(raw.kind).ok().flatten();
        let parked = matches!(raw.parked_job_id, Some(serde_json::Value::String(_)));
        let listed = matches!(kind.as_deref(), Some("interactive" | "bg")) && !parked;
        let odd = PidFileFaultV1 {
            session_id: Some(session_id),
            listed,
        };
        let pid = raw
            .pid
            .and_then(|pid| pid.as_u64())
            .and_then(|pid| u32::try_from(pid).ok())
            .filter(|pid| *pid > 1 && *pid == stem_pid && i32::try_from(*pid).is_ok())
            .ok_or(odd)?;
        // Claude Code writes `interactive`, `bg`, `daemon` or `daemon-worker`,
        // and `claude agents --json` prints `bg` as `background` and leaves
        // every other kind, and parked records, out. Those are the session's
        // records all the same: not known, never "not open".
        if !listed {
            return Err(odd);
        }
        let interactive = kind.as_deref() == Some("interactive");
        let title = match raw.name {
            None | Some(serde_json::Value::Null) => None,
            Some(serde_json::Value::String(name)) => Some(ClaudeTitleV1::of(&name)),
            Some(_) => return Err(odd),
        };
        let status_updated_at = match raw.status_updated_at {
            None | Some(serde_json::Value::Null) => None,
            Some(value) => Some(value.as_i64().ok_or(odd)?),
        };
        Ok(ClaudePidFileV1 {
            pid,
            session_id,
            interactive,
            status: text(raw.status).map_err(|_| odd)?,
            waiting_for: text(raw.waiting_for).map_err(|_| odd)?,
            proc_start: text(raw.proc_start)
                .map_err(|_| odd)?
                .filter(|start| !start.trim().is_empty()),
            status_updated_at,
            cwd: text(raw.cwd).map_err(|_| odd)?,
            title,
        })
    }

    /// What reading the folder could not settle.
    #[derive(Clone, Debug, Default, PartialEq, Eq)]
    pub(in super::super) struct PidFaultsV1 {
        /// Sessions with a record that names them but could not be read whole.
        pub odd: HashSet<Uuid>,
        /// Of those, sessions whose odd record `claude agents` would still
        /// list: a send would see more than one record for them.
        pub odd_listed: HashSet<Uuid>,
        /// Something could not be tied to a session (not JSON, no id, over
        /// the size cap, unreadable, the file cap reached, a folder error).
        pub incomplete: bool,
    }

    /// Every record in `sessions/`, and what could not be read. Files that
    /// are not `.json` (Claude Code keeps a `.key` beside each record) are
    /// not records.
    #[derive(Debug, Default)]
    pub(in super::super) struct PidFilesV1 {
        pub files: Vec<ClaudePidFileV1>,
        pub faults: PidFaultsV1,
    }

    /// Read every record in `sessions/`. `None` when the folder itself could
    /// not be read.
    pub(in super::super) fn read_pid_files(directory: &Path) -> Option<PidFilesV1> {
        let entries = std::fs::read_dir(directory).ok()?;
        let mut read = PidFilesV1::default();
        let mut records = 0usize;
        for (index, entry) in entries.enumerate() {
            if index >= MAX_PID_FILES * 4 {
                read.faults.incomplete = true;
                break;
            }
            let Ok(entry) = entry else {
                read.faults.incomplete = true;
                continue;
            };
            let path = entry.path();
            if path.extension().and_then(|value| value.to_str()) != Some("json") {
                continue;
            }
            if records >= MAX_PID_FILES {
                read.faults.incomplete = true;
                break;
            }
            records += 1;
            match read_one(&path) {
                Some(Ok(record)) => read.files.push(record),
                Some(Err(PidFileFaultV1 {
                    session_id: Some(id),
                    listed,
                })) => {
                    read.faults.odd.insert(id);
                    if listed {
                        read.faults.odd_listed.insert(id);
                    }
                }
                Some(Err(PidFileFaultV1 {
                    session_id: None, ..
                }))
                | None => read.faults.incomplete = true,
            }
        }
        Some(read)
    }

    /// One record file; `None` when it could not be read at all.
    fn read_one(path: &Path) -> Option<Result<ClaudePidFileV1, PidFileFaultV1>> {
        let stem_pid = path
            .file_stem()
            .and_then(|value| value.to_str())
            .and_then(|value| value.parse::<u32>().ok())?;
        let metadata = std::fs::symlink_metadata(path).ok()?;
        if !metadata.is_file() || metadata.len() > MAX_PID_FILE_BYTES {
            return None;
        }
        let mut bytes = Vec::new();
        File::open(path)
            .ok()?
            .take(MAX_PID_FILE_BYTES)
            .read_to_end(&mut bytes)
            .ok()?;
        Some(parse_pid_file(stem_pid, &bytes))
    }

    /// What signal 0 says about a pid.
    #[derive(Clone, Copy, Debug, PartialEq, Eq)]
    pub(in super::super) enum LivenessV1 {
        /// It exists and is ours to signal.
        Running,
        /// No such process.
        Gone,
        /// It exists but is not ours to signal (another user's): not known,
        /// never gone.
        NotOurs,
    }

    /// The two questions the same-process check asks of the system.
    pub(in super::super) trait ProcessProbe {
        /// Cheap liveness by signal 0.
        fn liveness(&self, pid: u32) -> LivenessV1;
        /// Each pid's `ps -o lstart=` text in the C locale and UTC, in one call.
        /// `None` when the question could not be answered (missing, timeout).
        fn start_tokens(&self, pids: &[u32]) -> Option<HashMap<u32, String>>;
    }

    /// The real probe: signal 0, and `/bin/ps` asked the way Claude Code asks.
    pub(in super::super) struct SystemProbe;

    impl ProcessProbe for SystemProbe {
        fn liveness(&self, pid: u32) -> LivenessV1 {
            if crate::managed_agents::process_is_running(pid) {
                return LivenessV1::Running;
            }
            // That check is `kill(pid, 0)`; its failure's reason is read
            // straight after it. Only "no such process" is gone: any other
            // reason (not allowed to signal it) means it exists.
            match std::io::Error::last_os_error().raw_os_error() {
                Some(code) if code == libc::ESRCH => LivenessV1::Gone,
                _ => LivenessV1::NotOurs,
            }
        }

        fn start_tokens(&self, pids: &[u32]) -> Option<HashMap<u32, String>> {
            run_ps(Path::new("/bin/ps"), pids, PS_TIMEOUT)
        }
    }

    /// Run `ps -o pid=,lstart= -p <pids>` once, bounded by `timeout`.
    pub(in super::super) fn run_ps(
        executable: &Path,
        pids: &[u32],
        timeout: Duration,
    ) -> Option<HashMap<u32, String>> {
        if pids.is_empty() {
            return Some(HashMap::new());
        }
        let list = pids
            .iter()
            .map(u32::to_string)
            .collect::<Vec<_>>()
            .join(",");
        let mut child = std::process::Command::new(executable)
            .args(["-o", "pid=,lstart=", "-p", &list])
            .env_clear()
            .env("LC_ALL", "C")
            .env("TZ", "UTC")
            .env("PATH", "/usr/bin:/bin")
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .spawn()
            .ok()?;
        let deadline = Instant::now() + timeout;
        loop {
            match child.try_wait() {
                Ok(Some(_)) => break,
                Ok(None) if Instant::now() < deadline => {
                    thread::sleep(Duration::from_millis(15));
                }
                _ => {
                    let _ = child.kill();
                    let _ = child.wait();
                    return None;
                }
            }
        }
        let mut output = String::new();
        child
            .stdout
            .take()?
            .take(64 * 1024)
            .read_to_string(&mut output)
            .ok()?;
        Some(parse_ps_output(&output))
    }

    /// `"  123 Wed Dec  4 10:23:45 2026"` → `{123: "Wed Dec  4 10:23:45 2026"}`.
    pub(in super::super) fn parse_ps_output(output: &str) -> HashMap<u32, String> {
        output
            .lines()
            .filter_map(|line| {
                let line = line.trim();
                let (pid, rest) = line.split_once(char::is_whitespace)?;
                let pid = pid.parse::<u32>().ok()?;
                let start = rest.trim();
                (!start.is_empty()).then(|| (pid, start.to_owned()))
            })
            .collect()
    }

    /// The records proven to belong to their running process, and the
    /// sessions whose record could not be proven either way.
    #[derive(Debug, Default)]
    pub(in super::super) struct VerifiedV1 {
        pub files: Vec<ClaudePidFileV1>,
        pub unproven: HashSet<Uuid>,
        /// Records of live processes that could not be proven: a send's own
        /// listing may show them, so their titles still count as taken.
        pub unproven_files: Vec<ClaudePidFileV1>,
    }

    /// Settled (pid, procStart) pairs. A pair is forgotten the first time its
    /// pid fails signal 0 or its record goes away, so a reused pid is asked
    /// about again.
    #[derive(Default)]
    pub(in super::super) struct PidCheck {
        settled: HashMap<(u32, String), bool>,
        retry_after: HashMap<(u32, String), Instant>,
    }

    impl PidCheck {
        /// Sort records into proven, unproven and gone.
        pub(in super::super) fn verify(
            &mut self,
            files: Vec<ClaudePidFileV1>,
            probe: &dyn ProcessProbe,
            now: Instant,
        ) -> VerifiedV1 {
            let present = files
                .iter()
                .filter_map(|file| Some((file.pid, file.proc_start.clone()?)))
                .collect::<HashSet<_>>();
            self.settled.retain(|pair, _| present.contains(pair));
            self.retry_after.retain(|pair, _| present.contains(pair));
            let mut verified = VerifiedV1::default();
            let mut unsettled = Vec::new();
            for file in files {
                let liveness = probe.liveness(file.pid);
                if liveness != LivenessV1::Running {
                    if let Some(start) = file.proc_start.clone() {
                        self.settled.remove(&(file.pid, start.clone()));
                        self.retry_after.remove(&(file.pid, start));
                    }
                    // Not ours to signal: it exists, so not known, never gone.
                    if liveness == LivenessV1::NotOurs {
                        verified.unproven.insert(file.session_id);
                        verified.unproven_files.push(file);
                    }
                    continue;
                }
                let Some(start) = file.proc_start.clone() else {
                    // Alive, but nothing to prove it by: never open on signal 0 alone.
                    verified.unproven.insert(file.session_id);
                    verified.unproven_files.push(file);
                    continue;
                };
                let pair = (file.pid, start);
                match self.settled.get(&pair) {
                    Some(true) => verified.files.push(file),
                    Some(false) => {}
                    None => {
                        let due = self
                            .retry_after
                            .get(&pair)
                            .is_none_or(|after| *after <= now);
                        if due && unsettled.len() < MAX_PS_PIDS {
                            unsettled.push((pair, file));
                        } else {
                            verified.unproven.insert(file.session_id);
                            verified.unproven_files.push(file);
                        }
                    }
                }
            }
            if !unsettled.is_empty() {
                let mut pids = unsettled
                    .iter()
                    .map(|((pid, _), _)| *pid)
                    .collect::<Vec<_>>();
                pids.sort_unstable();
                pids.dedup();
                let answers = probe.start_tokens(&pids);
                for (pair, file) in unsettled {
                    match answers.as_ref().and_then(|answers| answers.get(&pair.0)) {
                        Some(token) => {
                            let same = token.trim() == pair.1.trim();
                            self.retry_after.remove(&pair);
                            self.settled.insert(pair, same);
                            if same {
                                verified.files.push(file);
                            }
                        }
                        None => {
                            self.retry_after.insert(pair, now + PS_RETRY);
                            verified.unproven.insert(file.session_id);
                            verified.unproven_files.push(file);
                        }
                    }
                }
            }
            // A session proven open by one record is not unproven by another.
            for file in &verified.files {
                verified.unproven.remove(&file.session_id);
            }
            verified
        }
    }

    /// What a record's status says, through the one mapping; `None` when it
    /// says nothing this reader can stand behind.
    pub(in super::super) fn claude_activity(file: &ClaudePidFileV1) -> Option<SessionActivityV1> {
        let status = claude_status(file.status.as_deref(), file.waiting_for.as_deref());
        status.activity.map(|activity| SessionActivityV1 {
            activity,
            needs_you_kind: status.needs_you_kind,
            at_ms: file.status_updated_at,
        })
    }

    /// One entry per proven-open session: an interactive record wins, then
    /// the newest. Whether a send's own rules would take a message is judged
    /// over every live record, proven or not, as a send's listing would show
    /// them.
    pub(in super::super) fn claude_view(verified: VerifiedV1, faults: PidFaultsV1) -> ClaudeViewV1 {
        let live = || verified.files.iter().chain(verified.unproven_files.iter());
        let mut chosen: HashMap<Uuid, &ClaudePidFileV1> = HashMap::new();
        for file in &verified.files {
            let replace = chosen.get(&file.session_id).is_none_or(|current| {
                (file.interactive, file.status_updated_at)
                    > (current.interactive, current.status_updated_at)
            });
            if replace {
                chosen.insert(file.session_id, file);
            }
        }
        let entries = chosen
            .into_iter()
            .map(|(id, file)| {
                let status = claude_status(file.status.as_deref(), file.waiting_for.as_deref());
                let one_record =
                    delegation::exactly_one_listed(live().map(|other| other.session_id), &id);
                let title_ok = file.title.as_ref().is_some_and(|title| {
                    title.clean
                        && delegation::exactly_one_listed(
                            live().map(|other| other.title.as_ref().map(|t| t.sha256.as_str())),
                            &Some(title.sha256.as_str()),
                        )
                });
                let entry = ClaudeBoardEntryV1 {
                    activity: claude_activity(file),
                    interactive: file.interactive,
                    refuses: status.refuses,
                    sendable: file.interactive && status.known && one_record && title_ok,
                    cwd: file
                        .cwd
                        .as_deref()
                        .and_then(|cwd| Path::new(cwd).canonicalize().ok()),
                };
                (id, entry)
            })
            .collect();
        // Any record of a live process beside another of the same session,
        // proven or not, and any odd record: progress cannot tell which one
        // is doing what. A record whose process is gone is not counted.
        let mut records: HashMap<Uuid, usize> = HashMap::new();
        for file in live() {
            *records.entry(file.session_id).or_default() += 1;
        }
        let several = records
            .into_iter()
            .filter(|(_, count)| *count > 1)
            .map(|(id, _)| id)
            .chain(faults.odd.iter().copied())
            .collect();
        let mut unproven = verified.unproven;
        unproven.extend(faults.odd);
        ClaudeViewV1 {
            entries,
            unproven,
            readable: true,
            complete: !faults.incomplete,
            odd_listed: faults.odd_listed,
            several,
        }
    }

    /// Read Claude Code's records folder once. Not readable when the folder
    /// is missing or could not be listed.
    pub(in super::super) fn read_claude_view(
        pids: &mut PidCheck,
        probe: &dyn ProcessProbe,
    ) -> ClaudeViewV1 {
        let Some(directory) = native_sources::current_profile_root("claude_code")
            .ok()
            .and_then(|root| root.parent().map(|profile| profile.join("sessions")))
        else {
            return ClaudeViewV1::default();
        };
        if !directory.is_dir() {
            return ClaudeViewV1::default();
        }
        let Some(read) = read_pid_files(&directory) else {
            return ClaudeViewV1::default();
        };
        claude_view(pids.verify(read.files, probe, Instant::now()), read.faults)
    }

    /// The same-process answers, shared by the reader's tick and a list's own
    /// reading, so `ps` is asked about a pair once.
    pub(in super::super) fn shared_pid_check() -> &'static Mutex<PidCheck> {
        static CHECK: OnceLock<Mutex<PidCheck>> = OnceLock::new();
        CHECK.get_or_init(|| Mutex::new(PidCheck::default()))
    }

    /// Numbers only, for the structure-only read of the person's real files.
    #[cfg(test)]
    #[derive(Debug)]
    pub(in super::super) struct RealClaudeNumbersV1 {
        pub records: usize,
        pub without_proc_start: usize,
        pub odd_records: usize,
        pub incomplete: bool,
        pub open_sessions: usize,
        pub sendable_sessions: usize,
        pub unproven_sessions: usize,
        pub states: Vec<(&'static str, usize)>,
        pub tick_ms: u128,
    }

    #[cfg(test)]
    pub(in super::super) fn real_claude_numbers(
        probe: &dyn ProcessProbe,
    ) -> Option<RealClaudeNumbersV1> {
        let directory = native_sources::current_profile_root("claude_code")
            .ok()?
            .parent()?
            .join("sessions");
        let started = Instant::now();
        let read = read_pid_files(&directory)?;
        let records = read.files.len();
        let without_proc_start = read
            .files
            .iter()
            .filter(|file| file.proc_start.is_none())
            .count();
        let odd_records = read.faults.odd.len();
        let incomplete = read.faults.incomplete;
        let view = claude_view(
            PidCheck::default().verify(read.files, probe, Instant::now()),
            read.faults,
        );
        let sendable_sessions = view.entries.values().filter(|entry| entry.sendable).count();
        let tick_ms = started.elapsed().as_millis();
        let mut states: HashMap<&'static str, usize> = HashMap::new();
        for entry in view.entries.values() {
            let key = match entry
                .activity
                .map(|activity| (activity.activity, activity.needs_you_kind))
            {
                None => "not_known",
                Some((SessionActivityStateV1::Working, _)) => "working",
                Some((SessionActivityStateV1::Idle, _)) => "idle",
                Some((SessionActivityStateV1::NeedsYou, Some(NeedsYouKindV1::Permission))) => {
                    "needs_you_permission"
                }
                Some((SessionActivityStateV1::NeedsYou, Some(NeedsYouKindV1::Question))) => {
                    "needs_you_question"
                }
                Some((SessionActivityStateV1::NeedsYou, _)) => "needs_you_other",
            };
            *states.entry(key).or_insert(0) += 1;
        }
        let mut states = states.into_iter().collect::<Vec<_>>();
        states.sort_unstable();
        Some(RealClaudeNumbersV1 {
            records,
            without_proc_start,
            odd_records,
            incomplete,
            open_sessions: view.entries.len(),
            sendable_sessions,
            unproven_sessions: view.unproven.len(),
            states,
            tick_ms,
        })
    }
}

#[cfg(unix)]
pub(super) use records::*;

// ---------------------------------------------------------------------------
// The session files: read forward from the length recorded at dispatch.

/// A forward reader over one append-only session file.
#[derive(Debug, Default)]
pub(super) struct FileCursor {
    offset: u64,
    skipping_long_line: bool,
    /// The file first read (device, inode), where the platform says.
    identity: Option<(u64, u64)>,
    /// The file shrank or was replaced: this cursor reads nothing more.
    lost: bool,
}

/// A file's (device, inode), to tell a replaced file from the one read.
#[cfg(unix)]
fn file_identity(metadata: &std::fs::Metadata) -> Option<(u64, u64)> {
    use std::os::unix::fs::MetadataExt as _;
    Some((metadata.dev(), metadata.ino()))
}

#[cfg(not(unix))]
fn file_identity(_metadata: &std::fs::Metadata) -> Option<(u64, u64)> {
    None
}

impl FileCursor {
    /// Start where the file ended when the message was sent.
    #[cfg(test)]
    pub(super) fn starting_at(offset: u64) -> Self {
        Self {
            offset,
            ..Self::default()
        }
    }

    /// Start where the watch says, knowing which file was sent into when
    /// the watch recorded it: another file at that path is never read.
    pub(super) fn following(watch: &NativeWatchV1) -> Self {
        Self {
            offset: watch.session_file_length,
            identity: watch
                .session_file_identity
                .map(|identity| (identity.dev, identity.ino)),
            ..Self::default()
        }
    }

    /// Whether the file shrank or was replaced since it was first read.
    pub(super) fn lost(&self) -> bool {
        self.lost
    }

    /// `read_new_ending` without the offsets.
    #[cfg(test)]
    pub(super) fn read_new(&mut self, path: &Path) -> Option<Vec<Vec<u8>>> {
        self.read_new_ending(path)
            .map(|lines| lines.into_iter().map(|(_, line)| line).collect())
    }

    /// Complete new lines since the last call, at most `MAX_READ_PER_TICK`
    /// bytes, each with the file offset just after its newline. A file now
    /// shorter than the cursor (cut or rotated), or another file at the same
    /// path, is no longer the file being followed: the cursor is lost and
    /// reads nothing more, from that file or any other. A line longer than
    /// one read is skipped.
    ///
    /// Named limit: a file cut and rewritten in place (same inode) that has
    /// grown past the cursor again by the next read is not told apart. Both
    /// apps only ever append to a session file.
    pub(super) fn read_new_ending(&mut self, path: &Path) -> Option<Vec<(u64, Vec<u8>)>> {
        if self.lost {
            return Some(Vec::new());
        }
        let mut file = File::open(path).ok()?;
        let metadata = file.metadata().ok()?;
        let identity = file_identity(&metadata);
        let replaced = matches!((self.identity, identity), (Some(seen), Some(now)) if seen != now);
        self.identity = self.identity.or(identity);
        let len = metadata.len();
        if replaced || len < self.offset {
            self.lost = true;
            return Some(Vec::new());
        }
        let start = self.offset;
        file.seek(SeekFrom::Start(start)).ok()?;
        let mut buffer = Vec::new();
        file.take(MAX_READ_PER_TICK).read_to_end(&mut buffer).ok()?;
        let mut body = &buffer[..];
        let mut consumed = 0usize;
        if self.skipping_long_line {
            match body.iter().position(|byte| *byte == b'\n') {
                Some(end) => {
                    body = &body[end + 1..];
                    consumed = end + 1;
                    self.skipping_long_line = false;
                }
                None => {
                    self.offset = start + buffer.len() as u64;
                    return Some(Vec::new());
                }
            }
        }
        let complete = body
            .iter()
            .rposition(|byte| *byte == b'\n')
            .map_or(0, |end| end + 1);
        if complete == 0 && buffer.len() as u64 >= MAX_READ_PER_TICK {
            self.skipping_long_line = true;
            self.offset = start + buffer.len() as u64;
            return Some(Vec::new());
        }
        self.offset = start + (consumed + complete) as u64;
        let mut at = start + consumed as u64;
        let mut lines = Vec::new();
        for line in body[..complete].split_inclusive(|byte| *byte == b'\n') {
            at += line.len() as u64;
            let line = line.strip_suffix(b"\n").unwrap_or(line);
            if !line.is_empty() {
                lines.push((at, line.to_vec()));
            }
        }
        Some(lines)
    }
}

fn json_text<'a>(value: &'a serde_json::Value, key: &str) -> Option<&'a str> {
    value.get(key).and_then(|value| value.as_str())
}

/// How the turn that took our message stands, from the file's last lines.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
enum ClaudeTail {
    #[default]
    Running,
    /// Last assistant line `end_turn` (seen 1,272 times as a turn's end).
    Finished,
    /// Last line Claude Code's own interrupt line (seen 4 times as a turn's end).
    Interrupted,
    /// Last assistant line Claude Code's own error reply, marked
    /// `isApiErrorMessage: true` (seen 6 of 6 after API errors; never on an
    /// ordinary reply).
    Failed,
}

/// What one Claude Code session file has shown about our message so far.
///
/// Our claim is judged only inside our own span, which starts at the pick-up
/// line. Later `user` lines are sorted by how Claude Code marks them (counted
/// on this Mac by structure only): a proven new prompt after an ending fixes
/// our outcome for good; a proven continuation keeps the span open; a line
/// that cannot be proven either way, after an `end_turn`, leaves only
/// "finished" to claim.
#[derive(Default, Debug, PartialEq, Eq)]
pub(super) struct ClaudeTrack {
    picked_at: Option<i64>,
    tail: ClaudeTail,
    tail_at: Option<i64>,
    /// Our outcome and its time, fixed by a proven new prompt after it.
    frozen: Option<(ClaudeTail, Option<i64>)>,
    /// A line nobody can place followed our `end_turn`: from here on only
    /// "finished" can be claimed.
    finished_only: bool,
    /// The latest `end_turn` in our span, and no later once only
    /// "finished" is left: then it is our own ending's time.
    last_end_at: Option<i64>,
    /// The file offset just after the line being folded in, when known.
    line_end: Option<u64>,
    /// Just after the pick-up line.
    picked_end: Option<u64>,
    /// Our first proven ending after pick-up: it fixes the reply place and
    /// `joined`; nothing later moves either. The step may still go on.
    first_end: Option<FirstEndingV1>,
    /// Another prompt (a person's, or another peer's) joined our running
    /// turn: its ending answers both, so its reply is no one message's.
    joined: bool,
    /// Before pick-up: the lines read since the send show a turn running
    /// (and not yet ended), so a pick-up now lands inside it.
    running_before_pick_up: bool,
    /// The look back before the send has been made.
    seeded: bool,
}

/// Our first proven ending after pick-up: an `end_turn`, an interrupt or an
/// error reply. Only an `end_turn` gives a reply place: when an interrupt or
/// an error comes first, no place is ever kept, even if the session goes on
/// and later ends its turn (a lost reply, on the safe side).
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
struct FirstEndingV1 {
    /// It was an `end_turn`.
    finished: bool,
    /// Just after the ending line, when known.
    line_end: Option<u64>,
    /// The ending's own time (ms).
    at: Option<i64>,
}

/// How a later `user` line in our span is marked.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum LaterUserLineV1 {
    /// A tool's answer inside the running turn.
    ToolResult,
    /// Claude Code's own interrupt line.
    Interrupt,
    /// The session waking itself: a task notification (`origin.kind`
    /// `task-notification`, `turnOrigin` absent or `task_notification`; seen
    /// 485 times). No hook-feedback shape has been seen, so none is listed.
    Continuation,
    /// A new prompt: a person's (`turnOrigin` and `origin.kind` both `human`;
    /// seen 170 times) or another peer's (`turnOrigin` and `origin.kind` both
    /// `peer`, with a body that is not our message).
    NewPrompt,
    /// Anything else: compaction summaries, host-made lines, scheduled
    /// prompts, meta lines, kinds never seen.
    Unprovable,
}

fn is_tool_result(value: &serde_json::Value) -> bool {
    value
        .get("message")
        .and_then(|message| message.get("content"))
        .and_then(|content| content.as_array())
        .is_some_and(|items| {
            items
                .iter()
                .any(|item| json_text(item, "type") == Some("tool_result"))
        })
}

fn is_interrupt_line(value: &serde_json::Value) -> bool {
    let Some(content) = value
        .get("message")
        .and_then(|message| message.get("content"))
    else {
        return false;
    };
    match content {
        serde_json::Value::String(text) => text.starts_with(INTERRUPT_MARKER),
        serde_json::Value::Array(items) => items.iter().any(|item| {
            json_text(item, "text").is_some_and(|text| text.starts_with(INTERRUPT_MARKER))
        }),
        _ => false,
    }
}

/// A line Claude Code marks as not the session's own conversation: a meta
/// line, a compaction summary, or a helper agent's line. The same four
/// markers hide a line from the session's own list (`connected_brain`'s
/// `claude_record_is_hidden`); none of them is counted as a prompt.
///
/// Named limit: a person's command written wholly as meta lines, with no
/// visible line of its own, would not be told apart. A person's command
/// shows as an unmarked line, which is counted; none written only as meta
/// lines has been seen.
fn is_helper_line(value: &serde_json::Value) -> bool {
    ["isMeta", "isCompactSummary", "isSummary", "isSidechain"]
        .iter()
        .any(|field| value.get(*field) == Some(&serde_json::Value::Bool(true)))
}

/// Whether a turn is running after `value`, or `None` when the line says
/// nothing about it (a helper's or meta line, bookkeeping, a system line).
/// An `end_turn`, an interrupt or an error reply ends a turn; any other
/// assistant line, any other user line and an absorbed queue line show one
/// running.
///
/// Named limits, both on the safe side or narrow:
/// - A user line with no origin marks (for example a local slash command's
///   own lines, which the repo's fixtures show unmarked) reads as running.
///   If it is the last line that says before the send, the reply to that
///   message is never handed back.
/// - A Stop hook that blocks after an `end_turn` writes only meta feedback,
///   so a send whose offset falls between that feedback and the next
///   assistant line reads as not running although the turn goes on.
fn turn_running_after(value: &serde_json::Value, kind: &str, expected: &str) -> Option<bool> {
    if is_helper_line(value) {
        return None;
    }
    match kind {
        "assistant" => {
            // Claude Code's own error reply ends the turn, as it does after
            // pick-up.
            let error_reply =
                value.get("isApiErrorMessage") == Some(&serde_json::Value::Bool(true));
            let reason = value
                .get("message")
                .and_then(|message| json_text(message, "stop_reason"));
            Some(!error_reply && reason != Some("end_turn"))
        }
        "user" => Some(later_user_line(value, expected) != LaterUserLineV1::Interrupt),
        "queue-operation" if is_absorbed_mid_turn(value) => Some(true),
        _ => None,
    }
}

/// Whether a turn was running where a Claude Code session file stood at
/// `offset` (the send), from the last line before it that says, reading
/// back at most `CLAUDE_LOOK_BACK` bytes once. Lines are parsed for keys and
/// markers only; a peer body is only hashed. No text is taken, kept or
/// logged. When unsure it says running, so no reply is handed back: the
/// look-back runs out (or meets a line too long to read) before a line that
/// says, the offset falls mid-line, or the file is shorter than it. Only the
/// start of the file with no such line before it says not running.
fn claude_running_at(path: &Path, offset: u64, expected: &str) -> bool {
    let start = offset.saturating_sub(CLAUDE_LOOK_BACK);
    let Some(buffer) = File::open(path).ok().and_then(|mut file| {
        file.seek(SeekFrom::Start(start)).ok()?;
        let mut buffer = Vec::new();
        file.take(offset - start).read_to_end(&mut buffer).ok()?;
        Some(buffer)
    }) else {
        return true;
    };
    if (buffer.len() as u64) < offset - start || (offset > 0 && buffer.last() != Some(&b'\n')) {
        return true;
    }
    let mut body = &buffer[..];
    if start > 0 {
        // The first line may be cut: start after it.
        let Some(first) = body.iter().position(|byte| *byte == b'\n') else {
            return true;
        };
        body = &body[first + 1..];
    }
    let said = body
        .split(|byte| *byte == b'\n')
        .filter_map(|line| serde_json::from_slice::<serde_json::Value>(line).ok())
        .filter_map(|value| {
            turn_running_after(
                &value,
                json_text(&value, "type").unwrap_or_default(),
                expected,
            )
        })
        .next_back();
    said.unwrap_or(start > 0)
}

/// Claude Code's line for a queued prompt taken into the running turn
/// (`queue-operation`, `remove`, reason `absorbed_mid_turn`).
fn is_absorbed_mid_turn(value: &serde_json::Value) -> bool {
    json_text(value, "operation") == Some("remove")
        && json_text(value, "reason") == Some("absorbed_mid_turn")
}

/// Sort a later `user` line by its markers only. The one text it touches is
/// a peer body, hashed to tell our message from another.
fn later_user_line(value: &serde_json::Value, expected: &str) -> LaterUserLineV1 {
    // An interrupt is read first: a line carrying both is still the stop.
    if is_interrupt_line(value) {
        return LaterUserLineV1::Interrupt;
    }
    if is_tool_result(value) {
        return LaterUserLineV1::ToolResult;
    }
    let turn_origin = json_text(value, "turnOrigin");
    let origin = value.get("origin");
    let origin_kind = origin.and_then(|origin| json_text(origin, "kind"));
    match (turn_origin, origin_kind) {
        (None | Some("task_notification"), Some("task-notification")) => {
            LaterUserLineV1::Continuation
        }
        (Some("human"), Some("human")) => LaterUserLineV1::NewPrompt,
        (Some("peer"), Some("peer")) => match origin.and_then(|origin| json_text(origin, "body")) {
            Some(body) if !same_message(body, expected) => LaterUserLineV1::NewPrompt,
            _ => LaterUserLineV1::Unprovable,
        },
        _ => LaterUserLineV1::Unprovable,
    }
}

impl ClaudeTrack {
    /// `observe`, knowing where the line ends in the file, so a finished
    /// turn's place can be kept.
    pub(super) fn observe_ending(&mut self, end: u64, line: &[u8], sent_ms: i64, expected: &str) {
        self.line_end = Some(end);
        self.observe(line, sent_ms, expected);
        self.line_end = None;
    }

    /// Before pick-up, follow whether a turn is running, from the lines
    /// read since the send. A helper's or meta line changes nothing.
    fn note_before_pick_up(&mut self, value: &serde_json::Value, kind: &str, expected: &str) {
        if let Some(running) = turn_running_after(value, kind, expected) {
            self.running_before_pick_up = running;
        }
    }

    /// Seed "a turn is running" from the lines just before the send, once,
    /// before anything after it is read: a turn already running when the
    /// message was sent is then known even if the pick-up is the next line.
    pub(super) fn seed_running_before(&mut self, path: &Path, offset: u64, expected: &str) {
        if !self.seeded {
            self.seeded = true;
            self.running_before_pick_up = claude_running_at(path, offset, expected);
        }
    }

    /// Mark our first ending; a later one changes nothing.
    fn mark_first_end(&mut self, finished: bool, at: Option<i64>) {
        if self.first_end.is_none() && !self.finished_only {
            self.first_end = Some(FirstEndingV1 {
                finished,
                line_end: self.line_end,
                at,
            });
        }
    }

    /// Another prompt came into the turn that took our message, before its
    /// first ending. Once that ending is marked, the reply is fixed and later
    /// turns are past it.
    fn join_running_turn(&mut self) {
        if self.first_end.is_none() && !self.finished_only {
            self.joined = true;
        }
    }

    /// Where the turn that took our message sits: from just after the
    /// pick-up line to just after our first `end_turn` line, with that
    /// ending's time.
    fn finished_span(&self) -> Option<(u64, u64, Option<i64>)> {
        if self.joined {
            return None;
        }
        let first = self.first_end.filter(|first| first.finished)?;
        let (start, end) = (self.picked_end?, first.line_end?);
        (start < end).then_some((start, end, first.at))
    }

    /// Fold one line in. Lines are parsed for a few keys; text is only hashed
    /// or checked against Claude Code's own fixed interrupt line.
    pub(super) fn observe(&mut self, line: &[u8], sent_ms: i64, expected: &str) {
        if self.frozen.is_some() {
            return;
        }
        let Ok(value) = serde_json::from_slice::<serde_json::Value>(line) else {
            return;
        };
        let kind = json_text(&value, "type").unwrap_or_default();
        let at = timestamp_ms(json_text(&value, "timestamp"));
        if self.picked_at.is_none() {
            // Pick-up is only a peer `user` line whose body hash matches, at
            // or after the send (the courier's shape, seen 7 of 7, each into a
            // session that was not running). A message landing in a busy
            // session has not been seen; it shows as sent until this line
            // appears. Queue lines never count: none held the message.
            let in_time = at.is_some_and(|at| at >= sent_ms - CLOCK_SLACK_MS);
            let taken = in_time && kind == "user" && {
                let origin = value.get("origin");
                let from_peer = json_text(&value, "turnOrigin") == Some("peer")
                    || origin.and_then(|origin| json_text(origin, "kind")) == Some("peer");
                from_peer
                    && origin
                        .and_then(|origin| json_text(origin, "body"))
                        .is_some_and(|body| same_message(body, expected))
            };
            if taken {
                self.picked_at = at;
                self.picked_end = self.line_end;
                self.tail = ClaudeTail::Running;
                // Taken into a turn already running: that turn's reply
                // answers what started it as well, so it is no one message's.
                self.joined = self.running_before_pick_up;
            } else {
                self.note_before_pick_up(&value, kind, expected);
            }
            return;
        }
        match kind {
            "user" => match later_user_line(&value, expected) {
                // A task notification is the session's own event, not another
                // party's prompt: inside our turn it does not join it, and
                // after our ending the step may follow the work it reports.
                // The reply place stays at our first ending either way. Named
                // limit: our turn's last text may speak to a notification
                // that arrived inside it as well.
                LaterUserLineV1::ToolResult | LaterUserLineV1::Continuation => {
                    self.tail = ClaudeTail::Running;
                }
                LaterUserLineV1::Interrupt => {
                    self.tail = ClaudeTail::Interrupted;
                    self.tail_at = at;
                    self.mark_first_end(false, at);
                }
                LaterUserLineV1::NewPrompt => {
                    // After an ending it is someone else's turn: ours stands.
                    // Into a running turn it is shared: the span stays open,
                    // and its reply can no longer be told apart. A tool's
                    // answer, an interrupt and a task notification are
                    // sorted apart by `later_user_line`, by their own
                    // markers; a helper's or meta line by `is_helper_line`.
                    if self.tail != ClaudeTail::Running {
                        self.freeze();
                    } else {
                        self.join_running_turn();
                    }
                }
                LaterUserLineV1::Unprovable => match self.tail {
                    ClaudeTail::Finished => {
                        self.finished_only = true;
                        self.tail = ClaudeTail::Running;
                    }
                    // An interrupt or an error before it is ours and stands.
                    ClaudeTail::Interrupted | ClaudeTail::Failed => self.freeze(),
                    // Inside the running turn, a line that is not provably
                    // a helper's or a meta line may be a prompt (a scheduled
                    // one, an older shape with no origin): the turn is
                    // counted as joined, so no reply is ever handed back for
                    // a turn that might answer someone else too.
                    ClaudeTail::Running => {
                        if !is_helper_line(&value) {
                            self.join_running_turn();
                        }
                    }
                },
            },
            // A queued prompt taken into the running turn: the turn answers
            // it too.
            "queue-operation"
                if is_absorbed_mid_turn(&value) && self.tail == ClaudeTail::Running =>
            {
                self.join_running_turn();
            }
            "assistant" => {
                // Claude Code marks its own error reply with this flag.
                let error_reply =
                    value.get("isApiErrorMessage") == Some(&serde_json::Value::Bool(true));
                let reason = value
                    .get("message")
                    .and_then(|message| json_text(message, "stop_reason"));
                if error_reply {
                    self.tail = ClaudeTail::Failed;
                    self.tail_at = at;
                    self.mark_first_end(false, at);
                } else if let Some(reason) = reason {
                    if reason == "end_turn" {
                        self.tail = ClaudeTail::Finished;
                        // After a line nobody can place, a later ending may
                        // be another turn's: the time stays our own.
                        if !self.finished_only {
                            self.last_end_at = at;
                        }
                        self.mark_first_end(true, at);
                    } else {
                        self.tail = ClaudeTail::Running;
                    }
                    self.tail_at = at;
                }
            }
            _ => {}
        }
    }

    /// Fix the outcome the span shows now. Once only "finished" is left, any
    /// ending is our earlier `end_turn`.
    fn freeze(&mut self) {
        self.frozen = Some(if self.finished_only {
            (ClaudeTail::Finished, self.last_end_at)
        } else {
            (self.tail, self.tail_at)
        });
    }
}

fn ending_step(tail: ClaudeTail) -> Option<NativeProgressStepV1> {
    match tail {
        ClaudeTail::Finished => Some(NativeProgressStepV1::Finished),
        ClaudeTail::Interrupted => Some(NativeProgressStepV1::Interrupted),
        ClaudeTail::Failed => Some(NativeProgressStepV1::Failed),
        ClaudeTail::Running => None,
    }
}

/// The step the evidence supports now, or `None` for "no change".
pub(super) fn claude_step(
    track: &ClaudeTrack,
    open: ClaudeOpenV1,
    now: i64,
) -> Option<NativeProgressV1> {
    let picked_at = track.picked_at?;
    let progress = |step, needs_you_kind, at: Option<i64>| {
        Some(NativeProgressV1 {
            step,
            needs_you_kind,
            at: at.unwrap_or(now),
        })
    };
    let idle_or_closed = matches!(
        open,
        ClaudeOpenV1::NotOpen
            | ClaudeOpenV1::Open(SessionActivityV1 {
                activity: SessionActivityStateV1::Idle,
                ..
            })
    );
    // Fixed for good: whatever the session is doing now is someone else's.
    if let Some((tail, at)) = track.frozen {
        return ending_step(tail).and_then(|step| progress(step, None, at));
    }
    // Only "finished" is left, and only once the session has settled.
    if track.finished_only {
        return if idle_or_closed {
            progress(NativeProgressStepV1::Finished, None, track.last_end_at)
        } else {
            None
        };
    }
    match open {
        ClaudeOpenV1::Open(SessionActivityV1 {
            activity: SessionActivityStateV1::Working,
            at_ms,
            ..
        }) => progress(NativeProgressStepV1::Working, None, at_ms),
        ClaudeOpenV1::Open(SessionActivityV1 {
            activity: SessionActivityStateV1::NeedsYou,
            needs_you_kind,
            at_ms,
        }) => progress(
            NativeProgressStepV1::NeedsYou,
            needs_you_kind.or(Some(NeedsYouKindV1::Other)),
            at_ms,
        ),
        // Proven idle or proven closed: the file's last lines decide.
        _ if idle_or_closed => match ending_step(track.tail) {
            Some(step) => progress(step, None, track.tail_at),
            None => progress(NativeProgressStepV1::PickedUp, None, Some(picked_at)),
        },
        _ => progress(NativeProgressStepV1::PickedUp, None, Some(picked_at)),
    }
}

/// Whether a Codex turn was open at the dispatch point.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub(super) enum CodexDispatchV1 {
    /// Not looked at yet: nothing is claimed.
    #[default]
    Unread,
    /// Proven: no turn was open when the message was sent.
    Clear,
    /// A turn was open, or that cannot be ruled out: nothing is ever claimed
    /// for this message.
    NotClear,
}

/// Whether a turn was open where the file ended at dispatch, reading back
/// at most `CODEX_LOOK_BACK` bytes. `None` when it cannot be ruled out.
pub(super) fn codex_turn_open_before(path: &Path, length: u64) -> Option<bool> {
    let start = length.saturating_sub(CODEX_LOOK_BACK);
    let mut file = File::open(path).ok()?;
    file.seek(SeekFrom::Start(start)).ok()?;
    let mut buffer = Vec::new();
    file.take(length - start).read_to_end(&mut buffer).ok()?;
    if (buffer.len() as u64) < length - start {
        return None;
    }
    let mut body = &buffer[..];
    if start > 0 {
        // The first line may be cut: start after it.
        let first = body.iter().position(|byte| *byte == b'\n')?;
        body = &body[first + 1..];
    }
    let mut open: Option<Option<String>> = None;
    let mut seen = false;
    for line in body.split(|byte| *byte == b'\n') {
        let Ok(value) = serde_json::from_slice::<serde_json::Value>(line) else {
            continue;
        };
        if json_text(&value, "type") != Some("event_msg") {
            continue;
        }
        let Some(payload) = value.get("payload") else {
            continue;
        };
        let turn_id = json_text(payload, "turn_id").map(str::to_owned);
        match json_text(payload, "type") {
            Some("task_started") => {
                seen = true;
                open = Some(turn_id);
            }
            Some("task_complete") => {
                seen = true;
                if turn_id.is_none() || open.as_ref().is_none_or(|open| *open == turn_id) {
                    open = None;
                }
            }
            _ => {}
        }
    }
    if seen {
        Some(open.is_some())
    } else if start == 0 {
        // The whole file before dispatch held no turn at all.
        Some(false)
    } else {
        None
    }
}

/// What one Codex rollout has shown about our message so far. A turn is
/// ours only when no turn was open at dispatch, its start is read after the
/// dispatch point, and our message arrives inside it (seen 122 of 122). The
/// one final step is Finished, on a `task_complete` carrying our own turn's
/// id (seen 191 of 191 turns). No stopped or failed shape has been seen, so
/// none is claimed.
#[derive(Default, Debug, PartialEq, Eq)]
pub(super) struct CodexTrack {
    dispatch: CodexDispatchV1,
    running: bool,
    running_id: Option<String>,
    /// When a turn last started or ended in this file (ms).
    turn_changed_at: Option<i64>,
    our_turn: Option<String>,
    picked_at: Option<i64>,
    turn_seen_for_us: bool,
    outcome: Option<(NativeProgressStepV1, Option<i64>)>,
    /// The file offset just after the line being folded in, when known.
    line_end: Option<u64>,
    /// Just after our message's line.
    picked_end: Option<u64>,
    /// Just after our own turn's `task_complete` line.
    outcome_end: Option<u64>,
    /// Another `user_message` arrived after ours and before our turn ended:
    /// the turn answers both, so its reply is no one message's.
    joined: bool,
    /// Before pick-up: the open turn already shows something besides its
    /// own start, so a message landing in it joins someone else's turn.
    open_turn_busy: bool,
}

impl CodexTrack {
    /// A track for a message whose dispatch point has been looked at.
    #[cfg(test)]
    pub(super) fn after_dispatch(dispatch: CodexDispatchV1) -> Self {
        Self {
            dispatch,
            ..Self::default()
        }
    }

    /// Whether the dispatch point still needs looking at.
    pub(super) fn dispatch_unread(&self) -> bool {
        self.dispatch == CodexDispatchV1::Unread
    }

    /// Record what the look back found.
    pub(super) fn set_dispatch(&mut self, turn_open: Option<bool>) {
        self.dispatch = match turn_open {
            Some(false) => CodexDispatchV1::Clear,
            _ => CodexDispatchV1::NotClear,
        };
    }

    /// `observe`, knowing where the line ends in the file, so a finished
    /// turn's place can be kept.
    pub(super) fn observe_ending(&mut self, end: u64, line: &[u8], sent_ms: i64, expected: &str) {
        self.line_end = Some(end);
        self.observe(line, sent_ms, expected);
        self.line_end = None;
    }

    /// Where our finished turn sits: from just after our message's line to
    /// just after our own turn's `task_complete` line, with its time.
    fn finished_span(&self) -> Option<(u64, u64, Option<i64>)> {
        if self.joined {
            return None;
        }
        let (start, end) = (self.picked_end?, self.outcome_end?);
        let at = self.outcome.and_then(|(_, at)| at);
        (start < end).then_some((start, end, at))
    }

    /// Fold one rollout line in: `{timestamp, type, payload{type, …}}`.
    pub(super) fn observe(&mut self, line: &[u8], sent_ms: i64, expected: &str) {
        let Ok(value) = serde_json::from_slice::<serde_json::Value>(line) else {
            return;
        };
        if self.picked_at.is_none() && self.running && codex_line_shows_work(&value, expected) {
            self.open_turn_busy = true;
        }
        if json_text(&value, "type") != Some("event_msg") {
            return;
        }
        let Some(payload) = value.get("payload") else {
            return;
        };
        let at = timestamp_ms(json_text(&value, "timestamp"));
        let turn_id = json_text(payload, "turn_id").map(str::to_owned);
        let ours = turn_id.is_some() && turn_id == self.our_turn && self.outcome.is_none();
        match json_text(payload, "type").unwrap_or_default() {
            "task_started" => {
                self.running = true;
                self.running_id = turn_id;
                self.turn_changed_at = at;
                self.open_turn_busy = false;
            }
            "user_message"
                if self.picked_at.is_none()
                    && at.is_some_and(|at| at >= sent_ms - CLOCK_SLACK_MS)
                    && json_text(payload, "message")
                        .is_some_and(|text| same_message(text, expected)) =>
            {
                self.picked_at = at;
                self.picked_end = self.line_end;
                // Only inside a turn whose start was read after dispatch,
                // with none open at dispatch. A message outside a turn has
                // not been seen: nothing is claimed for it.
                if self.running && self.dispatch == CodexDispatchV1::Clear {
                    self.our_turn = self.running_id.clone();
                    self.turn_seen_for_us = true;
                    // Landed in a turn someone else's prompt had opened:
                    // its reply answers that prompt too.
                    self.joined = self.open_turn_busy;
                }
            }
            // Any other prompt between ours and our turn's end joins the turn.
            // A tool's output or reasoning is never a `user_message`.
            "user_message" if self.picked_at.is_some() && self.outcome.is_none() => {
                self.joined = true;
            }
            "task_complete" => {
                if ours {
                    self.outcome = Some((NativeProgressStepV1::Finished, at));
                    self.outcome_end = self.line_end;
                }
                if turn_id.is_none() || turn_id == self.running_id {
                    self.running = false;
                    self.running_id = None;
                    self.turn_changed_at = at;
                }
            }
            _ => {}
        }
    }

    /// Whether a turn is running in this thread, as far as the file shows.
    pub(super) fn turn_open(&self) -> bool {
        self.running
    }
}

/// Whether a rollout line, read while a turn is open and before our message,
/// shows that turn already at work. Shapes relied on, as this repo's own
/// hand-built fixtures and the follower already read them (no real rollout
/// is kept in this repo, so none of this is verified against one):
/// `event_msg` with `task_started` / `task_complete` (`turn_id`) and
/// `user_message` (`message`). A turn's own start, its end, and our own
/// message (as an `event_msg` or echoed as a `response_item` user message)
/// show nothing; neither do `token_count` events and `turn_context` or
/// `session_meta` lines, which are bookkeeping. Every other line, of any
/// shape, counts as work: when unsure, the turn is someone else's.
fn codex_line_shows_work(value: &serde_json::Value, expected: &str) -> bool {
    let payload = value.get("payload");
    let payload_type = payload.and_then(|payload| json_text(payload, "type"));
    match json_text(value, "type") {
        Some("turn_context" | "session_meta") => false,
        Some("event_msg") => match payload_type {
            Some("task_started" | "task_complete" | "token_count") => false,
            Some("user_message") => !payload
                .and_then(|payload| json_text(payload, "message"))
                .is_some_and(|text| same_message(text, expected)),
            _ => true,
        },
        Some("response_item") if payload_type == Some("message") => {
            let ours = payload.is_some_and(|payload| {
                json_text(payload, "role") == Some("user")
                    && payload
                        .get("content")
                        .and_then(|content| content.as_array())
                        .is_some_and(|items| {
                            items.iter().any(|item| {
                                json_text(item, "text")
                                    .is_some_and(|text| same_message(text, expected))
                            })
                        })
            });
            !ours
        }
        _ => true,
    }
}

/// The step the Codex evidence supports now, or `None` for "no change".
pub(super) fn codex_step(
    track: &CodexTrack,
    written_recently: bool,
    now: i64,
) -> Option<NativeProgressV1> {
    let progress = |step, at: Option<i64>| {
        Some(NativeProgressV1 {
            step,
            needs_you_kind: None,
            at: at.unwrap_or(now),
        })
    };
    if track.dispatch != CodexDispatchV1::Clear || !track.turn_seen_for_us {
        return None;
    }
    if let Some((step, at)) = track.outcome {
        return progress(step, at);
    }
    if track.running && track.running_id == track.our_turn && written_recently {
        return progress(NativeProgressStepV1::Working, track.turn_changed_at);
    }
    progress(NativeProgressStepV1::PickedUp, track.picked_at)
}

/// A Codex session's activity; the time is kept while the activity is the same.
pub(super) fn codex_activity(
    track: &CodexTrack,
    written_recently: bool,
    previous: Option<&SessionActivityV1>,
    now: i64,
) -> SessionActivityV1 {
    let activity = if track.turn_open() && written_recently {
        SessionActivityStateV1::Working
    } else {
        SessionActivityStateV1::Idle
    };
    let at_ms = match previous {
        Some(previous) if previous.activity == activity => previous.at_ms,
        // A running turn that went quiet changed by time, not by a line.
        _ if activity == SessionActivityStateV1::Idle && track.turn_open() => Some(now),
        _ => track.turn_changed_at.or(Some(now)),
    };
    SessionActivityV1 {
        activity,
        needs_you_kind: None,
        at_ms,
    }
}

/// The receiving session's file, only if it still sits in `root`.
pub(super) fn checked_session_file_in(root: &Path, recorded: &str) -> Option<PathBuf> {
    let path = PathBuf::from(recorded);
    let canonical = path.canonicalize().ok()?;
    (canonical == path
        && canonical.starts_with(root)
        && std::fs::symlink_metadata(&canonical).ok()?.is_file())
    .then_some(canonical)
}

// ---------------------------------------------------------------------------
// The loop.

enum Track {
    Claude(FileCursor, ClaudeTrack),
    Codex(FileCursor, CodexTrack),
}

impl Track {
    /// A Codex message whose dispatch point is not clear can never be
    /// followed: its watch ends at once.
    fn never_followable(&self) -> bool {
        matches!(self, Self::Codex(_, codex) if codex.dispatch == CodexDispatchV1::NotClear)
    }

    /// The session's file shrank or was replaced since it was first read.
    fn lost_track(&self) -> bool {
        match self {
            Self::Claude(cursor, _) | Self::Codex(cursor, _) => cursor.lost(),
        }
    }

    /// Another prompt joined the turn that took the message.
    fn joined(&self) -> bool {
        match self {
            Self::Claude(_, claude) => claude.joined,
            Self::Codex(_, codex) => codex.joined,
        }
    }

    /// Where the finished turn that took the message sits in `session_file`.
    fn reply_span(&self, session_file: &str) -> Option<NativeReplySpanV1> {
        let (start, end, ended_at) = match self {
            Self::Claude(_, claude) => claude.finished_span()?,
            Self::Codex(_, codex) => codex.finished_span()?,
        };
        Some(NativeReplySpanV1 {
            session_file: session_file.to_owned(),
            start,
            end,
            ended_at,
        })
    }
}

/// The reply in a finished turn's span, or `None` when it cannot be shown to
/// be that turn's: the file is not a regular file inside `root` (checked
/// again on the file actually opened), is shorter than the span, or the
/// span's last line is not an ending written at the span's own ending time
/// (`step_at`, the step's time, for a place kept without one). Reads at
/// most `MAX_READ_PER_TICK` bytes, once, from the span's end backwards. Only
/// the reply's text is taken: never thinking, tool calls or tool results,
/// nothing before the message or after the end. A proven ending with no
/// text gives an empty reply.
pub(super) fn read_reply(
    root: &Path,
    span: &NativeReplySpanV1,
    runtime_family: &str,
    step_at: i64,
) -> Option<NativeReplyV1> {
    if span.start >= span.end {
        return None;
    }
    let ended_at = span.ended_at.unwrap_or(step_at);
    let path = checked_session_file_in(root, &span.session_file)?;
    let mut file = File::open(&path).ok()?;
    let opened = file.metadata().ok()?;
    if !opened.is_file() || !same_file(&opened, &path) || opened.len() < span.end {
        return None;
    }
    let from = span.start.max(span.end.saturating_sub(MAX_READ_PER_TICK));
    file.seek(SeekFrom::Start(from)).ok()?;
    let mut buffer = Vec::new();
    file.take(span.end - from).read_to_end(&mut buffer).ok()?;
    if (buffer.len() as u64) < span.end - from || buffer.last() != Some(&b'\n') {
        return None;
    }
    let mut body = &buffer[..buffer.len() - 1];
    if from > span.start {
        // The window starts inside the turn: its first line may be cut.
        let first = body.iter().position(|byte| *byte == b'\n')?;
        body = &body[first + 1..];
    }
    let lines = body
        .split(|byte| *byte == b'\n')
        .filter(|line| !line.is_empty())
        .filter_map(|line| serde_json::from_slice::<serde_json::Value>(line).ok())
        .collect::<Vec<_>>();
    let ending = lines.last()?;
    if timestamp_ms(json_text(ending, "timestamp")) != Some(ended_at) {
        return None;
    }
    let text = if runtime_family == "codex" {
        codex_reply(ending)?
    } else {
        claude_reply(&lines)?
    };
    Some(bounded_reply(text))
}

/// Whether the file opened is the one `path` names now: a swap between the
/// check and the open is refused.
#[cfg(unix)]
fn same_file(opened: &std::fs::Metadata, path: &Path) -> bool {
    use std::os::unix::fs::MetadataExt as _;
    std::fs::symlink_metadata(path)
        .is_ok_and(|named| (named.dev(), named.ino()) == (opened.dev(), opened.ino()))
}

#[cfg(not(unix))]
fn same_file(_opened: &std::fs::Metadata, _path: &Path) -> bool {
    true
}

/// Claude Code: the last line must be the `end_turn` reply; the reply is the
/// `text` blocks of assistant lines after the span's last `user` line (a
/// tool's answer, or anything else a person or the host wrote). Lines of a
/// helper agent (`isSidechain: true`) are not the session's reply.
fn claude_reply(lines: &[serde_json::Value]) -> Option<String> {
    let ending = lines.last()?;
    if json_text(ending, "type") != Some("assistant")
        || ending
            .get("message")
            .and_then(|message| json_text(message, "stop_reason"))
            != Some("end_turn")
    {
        return None;
    }
    let mut texts: Vec<&str> = Vec::new();
    for line in lines {
        if line.get("isSidechain") == Some(&serde_json::Value::Bool(true)) {
            continue;
        }
        match json_text(line, "type") {
            Some("user") => texts.clear(),
            Some("assistant") => {
                let items = line
                    .get("message")
                    .and_then(|message| message.get("content"))
                    .and_then(|content| content.as_array());
                for item in items.into_iter().flatten() {
                    if json_text(item, "type") == Some("text") {
                        if let Some(text) = json_text(item, "text") {
                            texts.push(text);
                        }
                    }
                }
            }
            _ => {}
        }
    }
    Some(texts.join("\n\n"))
}

/// Codex: the last line must be the turn's `task_complete`; the reply is
/// the `last_agent_message` it carries (`null` is a turn with no text).
///
/// Not verified on real files: this field is taken from a scout's reading
/// of Codex rollouts and appears in no other code or test in this repo.
/// When it is missing or not text, nothing is claimed.
fn codex_reply(ending: &serde_json::Value) -> Option<String> {
    let payload = ending.get("payload")?;
    if json_text(ending, "type") != Some("event_msg")
        || json_text(payload, "type") != Some("task_complete")
    {
        return None;
    }
    match payload.get("last_agent_message")? {
        serde_json::Value::Null => Some(String::new()),
        serde_json::Value::String(text) => Some(text.clone()),
        _ => None,
    }
}

/// At most `MAX_REPLY_BYTES`, cut on a character boundary.
fn bounded_reply(text: String) -> NativeReplyV1 {
    let size_bytes = text.len();
    if size_bytes <= MAX_REPLY_BYTES {
        return NativeReplyV1 {
            text,
            truncated: false,
            size_bytes,
        };
    }
    let mut cut = MAX_REPLY_BYTES;
    while !text.is_char_boundary(cut) {
        cut -= 1;
    }
    NativeReplyV1 {
        text: text[..cut].to_owned(),
        truncated: true,
        size_bytes,
    }
}

struct TaskTrack {
    track: Track,
    last_change: Instant,
    next_look: Instant,
}

#[derive(Default)]
struct ReaderState {
    tracks: HashMap<String, TaskTrack>,
    codex_seen: HashMap<Uuid, SessionActivityV1>,
    /// After loading the saved tasks failed: not tried again before this.
    load_retry_after: Option<Instant>,
}

impl ReaderState {
    /// Whether the saved tasks are in memory. A healthy load runs every tick;
    /// after a failure the next try waits `LOAD_RETRY`.
    fn receipts_ready(&mut self, now: Instant, load: impl FnOnce() -> Result<(), String>) -> bool {
        if self.load_retry_after.is_some_and(|after| now < after) {
            return false;
        }
        match load() {
            Ok(()) => {
                self.load_retry_after = None;
                true
            }
            Err(_) => {
                self.load_retry_after = Some(now + LOAD_RETRY);
                false
            }
        }
    }
}

struct Shared {
    closing: AtomicBool,
}

struct Loop {
    shared: Arc<Shared>,
    wake: mpsc::SyncSender<()>,
    worker: JoinHandle<()>,
}

fn close_loop(running: Loop) {
    running.shared.closing.store(true, Ordering::Release);
    let _ = running.wake.try_send(());
    let _ = running.worker.join();
}

/// The app's one session-activity reader. `Default` starts nothing.
#[derive(Default)]
pub(crate) struct SessionActivityReaderV1 {
    inner: Mutex<Option<Loop>>,
}

impl SessionActivityReaderV1 {
    /// Start the reader thread. Safe to call again: it restarts.
    pub(crate) fn initialize(&self, app: AppHandle) -> Result<(), String> {
        self.shutdown();
        let shutting_down = |app: &AppHandle| {
            app.state::<crate::app_state::AppState>()
                .shutdown_started
                .load(Ordering::Acquire)
        };
        if shutting_down(&app) {
            return Err("The app is shutting down.".into());
        }
        let (wake, events) = mpsc::sync_channel(1);
        let shared = Arc::new(Shared {
            closing: AtomicBool::new(false),
        });
        let worker_shared = Arc::clone(&shared);
        let worker_app = app.clone();
        let worker = thread::Builder::new()
            .name("luca-session-activity".into())
            .spawn(move || reader_loop(worker_app, worker_shared, events))
            .map_err(|_| "The session reader could not start.".to_owned())?;
        let running = Loop {
            shared,
            wake,
            worker,
        };
        let Ok(mut inner) = self.inner.lock() else {
            close_loop(running);
            return Err("The session reader is unavailable.".into());
        };
        if shutting_down(&app) {
            drop(inner);
            close_loop(running);
            return Err("The app is shutting down.".into());
        }
        if let Ok(mut board) = board().lock() {
            board.wake = Some(running.wake.clone());
        }
        *inner = Some(running);
        Ok(())
    }

    /// Stop and join the reader thread.
    pub(crate) fn shutdown(&self) {
        let running = self.inner.lock().ok().and_then(|mut inner| inner.take());
        if let Some(running) = running {
            if let Ok(mut board) = board().lock() {
                board.wake = None;
            }
            close_loop(running);
        }
    }
}

impl Drop for SessionActivityReaderV1 {
    fn drop(&mut self) {
        self.shutdown();
    }
}

fn reader_loop(app: AppHandle, shared: Arc<Shared>, events: mpsc::Receiver<()>) {
    let mut reader = ReaderState::default();
    let mut pace = FAST_TICK;
    loop {
        let _ = events.recv_timeout(pace);
        if shared.closing.load(Ordering::Acquire)
            || app
                .state::<crate::app_state::AppState>()
                .shutdown_started
                .load(Ordering::Acquire)
        {
            break;
        }
        let fast = tick(&app, &mut reader);
        let page_recent = board()
            .lock()
            .ok()
            .and_then(|board| board.page_asked)
            .is_some_and(|asked| asked.elapsed() < PAGE_INTEREST);
        pace = if fast || page_recent {
            FAST_TICK
        } else {
            SLOW_TICK
        };
    }
}

/// Read Claude Code's records now. The tick and a list share this and its
/// `ps` answers. `None` when the folder could not be read.
#[cfg(unix)]
fn read_claude_now() -> Option<ClaudeViewV1> {
    // A panic inside an earlier check leaves its answers usable: settled
    // pairs are only ever true or false, never half written.
    let mut pids = shared_pid_check()
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner);
    let view = read_claude_view(&mut pids, &SystemProbe);
    view.readable.then_some(view)
}

/// Elsewhere the reader says nothing about Claude Code sessions.
#[cfg(not(unix))]
fn read_claude_now() -> Option<ClaudeViewV1> {
    None
}

/// One watched message for one look.
struct LookV1<'a> {
    task: &'a RuntimeTaskProjectionV1,
    watch: &'a NativeWatchV1,
    session: Uuid,
    claude: &'a ClaudeViewV1,
    codex_previous: Option<&'a SessionActivityV1>,
    now_ms: i64,
}

/// One change the reader saves on a sent message's task.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub(super) struct NativeUpdateV1 {
    /// A step the evidence now supports.
    pub progress: Option<NativeProgressV1>,
    /// The watch ends: the message's hash and file leave the receipt.
    pub end_watch: bool,
    /// Why it ended, when no ending came.
    pub reason: Option<NativeFollowEndV1>,
    /// Where a finished turn sits, kept with a `Finished` ending only.
    pub reply: Option<NativeReplySpanV1>,
    /// Another prompt joined that finished turn: no place is kept.
    pub joined: bool,
}

impl NativeUpdateV1 {
    /// The watch ends with no new step.
    pub(super) fn end(reason: Option<NativeFollowEndV1>) -> Self {
        Self {
            end_watch: true,
            reason,
            ..Self::default()
        }
    }
}

/// The watched tasks, and each task whose watch is over with why.
type WatchListV1 = (
    Vec<RuntimeTaskProjectionV1>,
    Vec<(String, Option<NativeFollowEndV1>)>,
);

/// What one reading needs from the app: the app itself, or a fake in tests.
trait TickHost {
    fn read_claude(&mut self) -> Option<ClaudeViewV1>;
    fn load_receipts(&mut self) -> Result<(), String>;
    /// The watched tasks, and the tasks whose watch is over with why. `None`
    /// when task memory is unavailable.
    fn tasks(&mut self, now: DateTime<Utc>) -> Option<WatchListV1>;
    /// Save one update. `Ok(true)` only when it was written.
    fn record(&mut self, task_id: &str, update: NativeUpdateV1) -> Result<bool, String>;
    /// The tasks whose finished reply's kept place has had its time.
    fn replies_over(&mut self, now: DateTime<Utc>) -> Vec<String>;
    /// Drop a finished reply's kept place whose time is up. `Ok(true)` only
    /// when it was written.
    fn forget_reply(&mut self, task_id: &str, now: DateTime<Utc>) -> Result<bool, String>;
    fn look(
        &mut self,
        input: LookV1<'_>,
        track: &mut Track,
        codex_now: &mut HashMap<Uuid, SessionActivityV1>,
    ) -> Option<NativeProgressV1>;
    /// Say these families changed, if the page that listed is still current.
    fn emit(
        &mut self,
        families: &[&'static str],
        scope: Option<&(String, luca_protocol::Sha256Ref)>,
    );
}

struct AppHost<'a> {
    app: &'a AppHandle,
}

impl TickHost for AppHost<'_> {
    fn read_claude(&mut self) -> Option<ClaudeViewV1> {
        read_claude_now()
    }

    fn load_receipts(&mut self) -> Result<(), String> {
        // Saved tasks must be in memory even if no page has opened.
        load_receipts(self.app)
    }

    fn tasks(&mut self, now: DateTime<Utc>) -> Option<WatchListV1> {
        let state = memory().lock().ok()?;
        Some((
            state
                .projections
                .values()
                .filter(|task| watched(task, now))
                .cloned()
                .collect(),
            state
                .projections
                .values()
                .filter(|task| watch_is_over(task, now))
                .map(|task| (task.task_id.clone(), watch_end_reason(task, now)))
                .collect(),
        ))
    }

    fn record(&mut self, task_id: &str, update: NativeUpdateV1) -> Result<bool, String> {
        record_native_update(self.app, task_id, update)
    }

    fn replies_over(&mut self, now: DateTime<Utc>) -> Vec<String> {
        memory().lock().map_or_else(
            |_| Vec::new(),
            |state| {
                state
                    .projections
                    .values()
                    .filter(|task| reply_is_over(task, now))
                    .map(|task| task.task_id.clone())
                    .collect()
            },
        )
    }

    fn forget_reply(&mut self, task_id: &str, now: DateTime<Utc>) -> Result<bool, String> {
        forget_native_reply(self.app, task_id, now)
    }

    fn look(
        &mut self,
        input: LookV1<'_>,
        track: &mut Track,
        codex_now: &mut HashMap<Uuid, SessionActivityV1>,
    ) -> Option<NativeProgressV1> {
        look(input, track, codex_now)
    }

    fn emit(
        &mut self,
        families: &[&'static str],
        scope: Option<&(String, luca_protocol::Sha256Ref)>,
    ) {
        let owner = delegation::owner(self.app).ok();
        let relay = delivery::current_origin(self.app)
            .ok()
            .map(|(relay, _)| relay);
        if scope_matches(
            scope,
            owner.as_ref().map(|owner| owner.as_str()),
            relay.as_ref(),
        ) {
            for family in families {
                let _ = self
                    .app
                    .emit(ACTIVITY_EVENT_NAME, serde_json::json!({ "family": family }));
            }
        }
    }
}

fn tick(app: &AppHandle, reader: &mut ReaderState) -> bool {
    tick_with(
        &mut AppHost { app },
        reader,
        board(),
        Utc::now(),
        Instant::now(),
    )
}

/// One reading. Claude Code's view is published first, so a failing task
/// load can never freeze it. Returns whether a watched message wants the
/// fast pace.
fn tick_with(
    host: &mut impl TickHost,
    reader: &mut ReaderState,
    board: &Mutex<Board>,
    now: DateTime<Utc>,
    instant: Instant,
) -> bool {
    let claude = host.read_claude();
    let mut changed = Vec::new();
    let scope = match board.lock() {
        Ok(mut board) => {
            if publish_claude(&mut board, claude.clone(), instant) {
                changed.push("claude_code");
            }
            board.page_scope.clone()
        }
        Err(_) => None,
    };
    let fast = if reader.receipts_ready(instant, || host.load_receipts()) {
        watch_tasks(
            host,
            reader,
            board,
            claude.as_ref(),
            (now, instant),
            &mut changed,
        )
    } else {
        forget_codex(board, &mut changed);
        false
    };
    if !changed.is_empty() {
        host.emit(&changed, scope.as_ref());
    }
    fast
}

/// While the tasks cannot be read, nothing is looked at: the Codex activity
/// seen last is withdrawn from the board, so no list shows it as current. The
/// reader keeps it, and puts it back once looking resumes.
fn forget_codex(board: &Mutex<Board>, changed: &mut Vec<&'static str>) {
    if let Ok(mut board) = board.lock() {
        if publish_codex(&mut board, HashMap::new()) {
            changed.push("codex");
        }
    }
}

/// Look at every watched message that is due, save what moved forward, and
/// publish the Codex activity seen on the way.
fn watch_tasks(
    host: &mut impl TickHost,
    reader: &mut ReaderState,
    board: &Mutex<Board>,
    claude: Option<&ClaudeViewV1>,
    (now, instant): (DateTime<Utc>, Instant),
    changed: &mut Vec<&'static str>,
) -> bool {
    let now_ms = now.timestamp_millis();
    let Some((watched_tasks, over)) = host.tasks(now) else {
        forget_codex(board, changed);
        return false;
    };
    // A day passed, or the send could not be read back: the watch ends,
    // saying why unless an ending came first.
    for (task_id, reason) in over {
        let _ = host.record(&task_id, NativeUpdateV1::end(reason));
    }
    // A finished reply's place is kept for a day after its ending, no longer.
    for task_id in host.replies_over(now) {
        let _ = host.forget_reply(&task_id, now);
    }
    reader
        .tracks
        .retain(|task_id, _| watched_tasks.iter().any(|task| task.task_id == *task_id));
    let empty = ClaudeViewV1::default();
    let claude_now = claude.unwrap_or(&empty);
    let mut codex_now = HashMap::new();
    let mut fast = false;
    for task in &watched_tasks {
        let (Some(watch), Some(session)) = (
            task.native_watch.as_ref(),
            task.provider_session_id
                .as_deref()
                .and_then(|id| Uuid::parse_str(id).ok()),
        ) else {
            continue;
        };
        let entry = reader
            .tracks
            .entry(task.task_id.clone())
            .or_insert_with(|| TaskTrack {
                track: if task.runtime_family == "codex" {
                    Track::Codex(FileCursor::following(watch), CodexTrack::default())
                } else {
                    Track::Claude(FileCursor::following(watch), ClaudeTrack::default())
                },
                last_change: instant,
                next_look: instant,
            });
        let mut current = task.native_progress;
        if entry.next_look <= instant {
            let step = host.look(
                LookV1 {
                    task,
                    watch,
                    session,
                    claude: claude_now,
                    codex_previous: reader.codex_seen.get(&session),
                    now_ms,
                },
                &mut entry.track,
                &mut codex_now,
            );
            // The file shrank or was replaced: the follow ends, the last
            // proven step stays, and nothing later in it is read as ours.
            if entry.track.lost_track() {
                let reason = (!current.is_some_and(|progress| progress.step.is_final()))
                    .then_some(NativeFollowEndV1::LostTrack);
                let _ = host.record(&task.task_id, NativeUpdateV1::end(reason));
                continue;
            }
            // Never followable: end the watch now, saying why. Nothing is
            // claimed for it, and the next tick no longer watches it.
            if entry.track.never_followable() {
                let reason = (!current.is_some_and(|progress| progress.step.is_final()))
                    .then_some(NativeFollowEndV1::CouldNeverBeFollowed);
                let _ = host.record(&task.task_id, NativeUpdateV1::end(reason));
                continue;
            }
            // A reading that would lower the step is ignored: no write, no
            // event. Only a write that happened counts.
            if let Some(step) = step.filter(|step| progress_may_replace(current, *step)) {
                // A finished turn's place is kept with the ending, in the
                // same write: the only thing that outlives the watch.
                let finished = step.step == NativeProgressStepV1::Finished;
                let joined = finished && entry.track.joined();
                let reply = finished
                    .then(|| entry.track.reply_span(&watch.session_file))
                    .flatten();
                if matches!(
                    host.record(
                        &task.task_id,
                        NativeUpdateV1 {
                            progress: Some(step),
                            end_watch: step.step.is_final(),
                            reason: None,
                            reply,
                            joined,
                        }
                    ),
                    Ok(true)
                ) {
                    entry.last_change = instant;
                    current = Some(step);
                }
            }
        } else if let Some(previous) = reader.codex_seen.get(&session) {
            codex_now.insert(session, *previous);
        }
        let busy = current.is_some_and(|progress| {
            matches!(
                progress.step,
                NativeProgressStepV1::Working | NativeProgressStepV1::NeedsYou
            )
        });
        let entry_fast =
            busy || instant.saturating_duration_since(entry.last_change) < RECENT_CHANGE;
        if entry.next_look <= instant {
            entry.next_look = instant + if entry_fast { FAST_TICK } else { SLOW_TICK };
        }
        fast |= entry_fast;
    }
    reader.codex_seen.clone_from(&codex_now);
    if let Ok(mut board) = board.lock() {
        if publish_codex(&mut board, codex_now) {
            changed.push("codex");
        }
    }
    fast
}

/// Read what is new in one watched message's session file.
fn look(
    input: LookV1<'_>,
    track: &mut Track,
    codex_now: &mut HashMap<Uuid, SessionActivityV1>,
) -> Option<NativeProgressV1> {
    let root = native_sources::current_profile_root(&input.task.runtime_family).ok()?;
    let path = checked_session_file_in(&root, &input.watch.session_file)?;
    look_at(&path, &input, track, codex_now)
}

/// `look` once the session's file is found: read on, and say the step.
fn look_at(
    path: &Path,
    input: &LookV1<'_>,
    track: &mut Track,
    codex_now: &mut HashMap<Uuid, SessionActivityV1>,
) -> Option<NativeProgressV1> {
    let sent_ms = timestamp_ms(Some(&input.task.started_at))?;
    match track {
        Track::Claude(cursor, track) => {
            track.seed_running_before(
                path,
                input.watch.session_file_length,
                &input.watch.message_sha256,
            );
            for (end, line) in cursor.read_new_ending(path)? {
                track.observe_ending(end, &line, sent_ms, &input.watch.message_sha256);
            }
            claude_step(
                track,
                input.claude.progress_state(input.session),
                input.now_ms,
            )
        }
        Track::Codex(cursor, track) => {
            if track.dispatch_unread() {
                track.set_dispatch(codex_turn_open_before(
                    path,
                    input.watch.session_file_length,
                ));
            }
            for (end, line) in cursor.read_new_ending(path)? {
                track.observe_ending(end, &line, sent_ms, &input.watch.message_sha256);
            }
            // A file that is no longer the one followed says nothing about
            // the session, not even whether it is working.
            if cursor.lost() {
                return None;
            }
            let recent = std::fs::metadata(path)
                .and_then(|meta| meta.modified())
                .ok()
                .and_then(|modified| SystemTime::now().duration_since(modified).ok())
                .is_some_and(|age| age < CODEX_RECENT_WRITE);
            codex_now.insert(
                input.session,
                codex_activity(track, recent, input.codex_previous, input.now_ms),
            );
            codex_step(track, recent, input.now_ms)
        }
    }
}

#[cfg(test)]
#[path = "session_activity_tests.rs"]
mod tests;
