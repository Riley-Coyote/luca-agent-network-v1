//! Codex's own record of the chats it copied in from other apps.
//!
//! The Codex app can import another app's chats (Claude Code's) as ordinary
//! Codex chats. Nothing inside a copy marks it: Codex lists every copy in
//! `external_agent_session_imports.json`, beside its `sessions` folder. A chat
//! whose id is in that record is a copy, and Polyphonic never offers, follows,
//! learns from or sends to it; the work happens in the original chat.
//!
//! The record is Codex's file, not ours: it is opened read-only and nothing is
//! ever written near it. This module is the only reader of it.

use std::{
    collections::HashSet,
    ffi::OsStr,
    fs::{self, Metadata, OpenOptions},
    io::Read,
    path::{Path, PathBuf},
    sync::{Arc, Mutex, OnceLock},
    time::{Duration, Instant, SystemTime},
};

use luca_protocol::{ConnectedBrainIndexEntryV1, ConnectedBrainSourceKindV1};
use serde::Deserialize;
use uuid::Uuid;

/// What a person hears when a hand-off names one of Codex's copies.
pub(crate) const COPY_REFUSAL: &str =
    "That chat is a copy Codex made of a chat from another app. Send to the original chat instead.";

const RECORD_FILE_NAME: &str = "external_agent_session_imports.json";
const SESSIONS_FOLDER_NAME: &str = "sessions";
const MAX_RECORD_BYTES: u64 = 64 * 1024 * 1024;
/// The most copies a record may list; beyond it the record can't be read safely.
pub(crate) const MAX_COPY_IDS: usize = 100_000;
/// How far above a picked chat file its `sessions` folder may sit
/// (`sessions/YYYY/MM/DD/rollout-….jsonl`).
const MAX_PICK_DEPTH: usize = 4;
/// Budget for surfaces that have none of their own.
const BEST_EFFORT_BUDGET: Duration = Duration::from_secs(2);
/// A hyphenated UUID's length in text.
const UUID_TEXT_LEN: usize = 36;
/// Distinct Codex profiles remembered at once.
const MAX_CACHED_RECORDS: usize = 4;

/// Codex's copy record exists but can't be read safely: not a regular file,
/// too large, not the expected shape, an id that isn't a UUID, or too slow.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) struct CopyRecordUnreadable;

#[derive(Deserialize)]
struct CopyRecordFile {
    records: Vec<CopyRecordEntry>,
}

#[derive(Deserialize)]
struct CopyRecordEntry {
    /// None when the row has no id or a null one.
    imported_thread_id: Option<String>,
}

/// The file as it was when read: any change means it is read again.
#[derive(Clone, PartialEq, Eq)]
struct RecordStamp {
    path: PathBuf,
    len: u64,
    modified: Option<SystemTime>,
    #[cfg(unix)]
    device: u64,
    #[cfg(unix)]
    inode: u64,
}

impl RecordStamp {
    fn of(path: &Path, metadata: &Metadata) -> Self {
        #[cfg(unix)]
        use std::os::unix::fs::MetadataExt;
        Self {
            path: path.to_path_buf(),
            len: metadata.len(),
            modified: metadata.modified().ok(),
            #[cfg(unix)]
            device: metadata.dev(),
            #[cfg(unix)]
            inode: metadata.ino(),
        }
    }
}

type CachedRecords = Mutex<Vec<(RecordStamp, Arc<HashSet<String>>)>>;

fn cache() -> &'static CachedRecords {
    static CACHE: OnceLock<CachedRecords> = OnceLock::new();
    CACHE.get_or_init(|| Mutex::new(Vec::new()))
}

/// The ids of the chats Codex copied in from other apps, for the Codex profile
/// whose `sessions` folder is `sessions_root`, as lowercase hyphenated UUIDs
/// (the form every exclusion set uses).
///
/// Where the record is: in the Codex home hand-offs read (`CODEX_HOME`, else
/// `~/.codex`) when `sessions_root` is that home's `sessions` folder; else
/// beside `sessions_root` when it is itself named `sessions`; else nowhere, so
/// there are no copies. No record means no copies.
///
/// Read fresh at every call; a remembered answer is reused only while the
/// file's path, device, inode, size and modified time are all unchanged. A
/// record that changes while it is read is read once more at once; a second
/// change makes it unreadable.
pub(crate) fn copy_ids(
    sessions_root: &Path,
    deadline: Instant,
) -> Result<Arc<HashSet<String>>, CopyRecordUnreadable> {
    copy_ids_in(sessions_root, codex_home().as_deref(), deadline)
}

/// `copy_ids`, given the Codex home hand-offs read.
fn copy_ids_in(
    sessions_root: &Path,
    home: Option<&Path>,
    deadline: Instant,
) -> Result<Arc<HashSet<String>>, CopyRecordUnreadable> {
    let Some(path) = record_path(sessions_root, home) else {
        return Ok(Arc::default());
    };
    match read_once(&path, deadline) {
        Err(ReadFailure::Changed) => read_once(&path, deadline).map_err(|_| CopyRecordUnreadable),
        result => result.map_err(|_| CopyRecordUnreadable),
    }
}

/// Join Codex's copies for the profile at `sessions_root` to a strict
/// surface's exclusion set. Only the `codex` family has copies. On error the
/// set is left as it was and the caller withholds Codex chats, as it does when
/// its own exclusion set can't be read.
pub(crate) fn join_copies(
    excluded: &mut HashSet<String>,
    family: &str,
    sessions_root: &Path,
    deadline: Instant,
) -> Result<(), CopyRecordUnreadable> {
    if family != "codex" {
        return Ok(());
    }
    excluded.extend(copy_ids(sessions_root, deadline)?.iter().cloned());
    Ok(())
}

/// Join Codex's copies to a best-effort surface's exclusion set. A record
/// that can't be read adds nothing, as an unreadable ledger adds nothing there.
pub(crate) fn join_copies_best_effort(
    excluded: &mut HashSet<String>,
    kind: ConnectedBrainSourceKindV1,
    sessions_root: &Path,
) {
    if kind != ConnectedBrainSourceKindV1::CodexHistory {
        return;
    }
    if let Ok(ids) = copy_ids(sessions_root, Instant::now() + BEST_EFFORT_BUDGET) {
        excluded.extend(ids.iter().cloned());
    }
}

/// Leave Codex's copies out of entries already stored in a Brain index, before
/// they are ranked or shown. Best effort, like the index build: a record that
/// can't be read leaves the entries as they are.
pub(crate) fn leave_out_stored_copies(
    entries: &mut Vec<ConnectedBrainIndexEntryV1>,
    kind: ConnectedBrainSourceKindV1,
    sessions_root: &Path,
) {
    let mut copies = HashSet::new();
    join_copies_best_effort(&mut copies, kind, sessions_root);
    if copies.is_empty() {
        return;
    }
    entries.retain(|entry| !locator_names_a_copy(&entry.relative_locator, &copies));
}

/// Whether a chat file's locator ends in one of `copies`' ids, the way Codex
/// names its chat files (`rollout-<time>-<id>.jsonl`, or `<id>.jsonl`).
fn locator_names_a_copy(relative_locator: &str, copies: &HashSet<String>) -> bool {
    let Some(stem) = Path::new(relative_locator)
        .file_stem()
        .and_then(OsStr::to_str)
    else {
        return false;
    };
    let Some(split) = stem.len().checked_sub(UUID_TEXT_LEN) else {
        return false;
    };
    let (Some(prefix), Some(id)) = (stem.get(..split), stem.get(split..)) else {
        return false;
    };
    (prefix.is_empty() || prefix.ends_with('-')) && copies.contains(&id.to_ascii_lowercase())
}

/// The `sessions` folder a picked Codex chat file lives under, given the
/// folder it sits in: the nearest ancestor that is the Codex home's own
/// `sessions` folder or is named `sessions`. None when there is none, so the
/// pick has no copy record.
pub(crate) fn sessions_root_above(folder: &Path) -> Option<&Path> {
    let home_sessions = codex_home().and_then(|home| canonical_sessions_of(&home));
    sessions_root_above_in(folder, home_sessions.as_deref())
}

/// `sessions_root_above`, given the canonical `sessions` folder of the Codex home.
fn sessions_root_above_in<'a>(folder: &'a Path, home_sessions: Option<&Path>) -> Option<&'a Path> {
    folder.ancestors().take(MAX_PICK_DEPTH).find(|ancestor| {
        Some(*ancestor) == home_sessions
            || ancestor.file_name() == Some(OsStr::new(SESSIONS_FOLDER_NAME))
    })
}

/// The Codex home hand-offs read. Tests name their own home, never the person's.
#[cfg(not(test))]
fn codex_home() -> Option<PathBuf> {
    super::runtime_tasks::current_codex_home()
}

#[cfg(test)]
fn codex_home() -> Option<PathBuf> {
    tests::codex_home_for_this_test()
}

fn canonical_sessions_of(home: &Path) -> Option<PathBuf> {
    home.join(SESSIONS_FOLDER_NAME).canonicalize().ok()
}

fn record_path(sessions_root: &Path, home: Option<&Path>) -> Option<PathBuf> {
    if let Some(home) = home {
        let root = sessions_root.canonicalize().ok();
        let root = root.as_deref().unwrap_or(sessions_root);
        if canonical_sessions_of(home).as_deref() == Some(root) {
            return Some(home.join(RECORD_FILE_NAME));
        }
    }
    if sessions_root.file_name() != Some(OsStr::new(SESSIONS_FOLDER_NAME)) {
        return None;
    }
    Some(sessions_root.parent()?.join(RECORD_FILE_NAME))
}

/// Why one read of the record failed.
enum ReadFailure {
    /// The file changed while it was read; reading again may succeed.
    Changed,
    Unreadable,
}

fn read_once(path: &Path, deadline: Instant) -> Result<Arc<HashSet<String>>, ReadFailure> {
    if Instant::now() >= deadline {
        return Err(ReadFailure::Unreadable);
    }
    let metadata = match fs::symlink_metadata(path) {
        Ok(metadata) => metadata,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(Arc::default()),
        Err(_) => return Err(ReadFailure::Unreadable),
    };
    if !metadata.file_type().is_file() || metadata.len() > MAX_RECORD_BYTES {
        return Err(ReadFailure::Unreadable);
    }
    let stamp = RecordStamp::of(path, &metadata);
    if let Some(ids) = cached(&stamp) {
        return Ok(ids);
    }
    let ids = Arc::new(read_record(path, &stamp, deadline)?);
    remember(stamp, Arc::clone(&ids));
    Ok(ids)
}

fn read_record(
    path: &Path,
    stamp: &RecordStamp,
    deadline: Instant,
) -> Result<HashSet<String>, ReadFailure> {
    let mut options = OpenOptions::new();
    options.read(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.custom_flags(libc::O_NOFOLLOW);
    }
    let file = match options.open(path) {
        Ok(file) => file,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            return Err(ReadFailure::Changed)
        }
        Err(_) => return Err(ReadFailure::Unreadable),
    };
    let opened = file.metadata().map_err(|_| ReadFailure::Unreadable)?;
    if !opened.is_file() {
        return Err(ReadFailure::Unreadable);
    }
    if RecordStamp::of(path, &opened) != *stamp {
        return Err(ReadFailure::Changed);
    }
    let mut bytes = Vec::with_capacity(usize::try_from(stamp.len).unwrap_or(0));
    (&file)
        .take(MAX_RECORD_BYTES + 1)
        .read_to_end(&mut bytes)
        .map_err(|_| ReadFailure::Unreadable)?;
    #[cfg(test)]
    tests::while_reading(path);
    let after = file.metadata().map_err(|_| ReadFailure::Unreadable)?;
    let now = fs::symlink_metadata(path).map_err(|_| ReadFailure::Changed)?;
    if bytes.len() as u64 != stamp.len
        || RecordStamp::of(path, &after) != *stamp
        || RecordStamp::of(path, &now) != *stamp
    {
        return Err(ReadFailure::Changed);
    }
    if Instant::now() >= deadline {
        return Err(ReadFailure::Unreadable);
    }
    let record: CopyRecordFile =
        serde_json::from_slice(&bytes).map_err(|_| ReadFailure::Unreadable)?;
    if record.records.len() > MAX_COPY_IDS {
        return Err(ReadFailure::Unreadable);
    }
    let mut ids = HashSet::with_capacity(record.records.len());
    for (index, entry) in record.records.iter().enumerate() {
        if index % 256 == 0 && Instant::now() >= deadline {
            return Err(ReadFailure::Unreadable);
        }
        // A row that names no thread (missing, null, empty or the nil UUID)
        // copied nothing Polyphonic could list; any other id must be a UUID.
        let Some(raw) = entry
            .imported_thread_id
            .as_deref()
            .filter(|raw| !raw.is_empty())
        else {
            continue;
        };
        let id = Uuid::parse_str(raw).map_err(|_| ReadFailure::Unreadable)?;
        if !id.is_nil() {
            ids.insert(id.hyphenated().to_string());
        }
    }
    if Instant::now() >= deadline {
        return Err(ReadFailure::Unreadable);
    }
    Ok(ids)
}

fn cached(stamp: &RecordStamp) -> Option<Arc<HashSet<String>>> {
    let entries = cache().lock().ok()?;
    entries
        .iter()
        .find(|(known, _)| known == stamp)
        .map(|(_, ids)| Arc::clone(ids))
}

fn remember(stamp: RecordStamp, ids: Arc<HashSet<String>>) {
    let Ok(mut entries) = cache().lock() else {
        return;
    };
    entries.retain(|(known, _)| known.path != stamp.path);
    if entries.len() >= MAX_CACHED_RECORDS {
        entries.remove(0);
    }
    entries.push((stamp, ids));
}

#[cfg(test)]
#[path = "codex_copies_tests.rs"]
pub(crate) mod tests;
