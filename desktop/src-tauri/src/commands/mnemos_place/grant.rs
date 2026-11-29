//! The owner's answer to "show this mind here?", one small file per owner
//! and mind, bound to the store's file identity as the agent tab's own
//! connection is. A moved or replaced store asks again.
use super::session::MindKey;
use crate::{
    commands::mnemos_view::identity::{self, FileId},
    managed_agents::storage::atomic_write_json_restricted,
};
use serde::{Deserialize, Serialize};
use std::{
    fs,
    io::Read,
    path::{Path, PathBuf},
    sync::Mutex,
};

/// Held by every write of a grant record, so a carried-over record is never
/// written over one just remembered.
static WRITES: Mutex<()> = Mutex::new(());

const MAX_RECORD: u64 = 8192;
const UNAVAILABLE: &str = "view_unavailable";

#[derive(Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Grant {
    owner: String,
    mind: String,
    file: PathBuf,
    device: u64,
    inode: u64,
    /// When the file was made; none in records from before it was kept.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    birth: Option<std::time::SystemTime>,
}

/// What the owner has said about showing a mind here.
#[derive(Debug, PartialEq, Eq)]
pub(crate) enum Answer {
    /// Never asked (or the record was unreadable): ask.
    Unasked,
    /// Yes, for this very file.
    Shown,
    /// Yes, but for a file that has since moved or been replaced.
    Changed,
}

/// The record's place: `<base>/mnemos-place-v1/<owner>/<mind>.json`. Both
/// parts are ids already checked to be lowercase words (`Scope::valid`,
/// the owner's hex key).
pub(crate) fn record(base: &Path, owner: &str, mind: &str) -> Option<PathBuf> {
    let word = |s: &str| {
        !s.is_empty()
            && s.len() <= 128
            && s.bytes()
                .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-' || b == b'_')
    };
    (word(owner) && word(mind)).then(|| {
        base.join("mnemos-place-v1")
            .join(owner)
            .join(format!("{mind}.json"))
    })
}

/// The owner's answer for `key`'s mind. A record for another owner or mind,
/// one that is too large, or a link, device or pipe in its place reads as
/// never asked.
pub(crate) fn answer(base: &Path, owner: &str, key: &MindKey) -> Answer {
    let Some(path) = record(base, owner, &key.agent) else {
        return Answer::Unasked;
    };
    match load(&path) {
        Some((mut g, read)) if g.owner == owner && g.mind == key.agent => {
            let mut id = FileId {
                device: g.device,
                inode: g.inode,
                birth: g.birth,
            };
            if identity::carry_over(&g.file, &mut id) {
                g.birth = id.birth;
                if let Ok(carried) = serde_json::to_vec(&g) {
                    identity::rewrite_carried(&WRITES, &path, &read, &carried);
                }
            }
            if g.file == key.file && id.matches(&key.id()) {
                Answer::Shown
            } else {
                Answer::Changed
            }
        }
        _ => Answer::Unasked,
    }
}

/// Remember yes for `key`'s mind, for this owner.
pub(crate) fn remember(base: &Path, owner: &str, key: &MindKey) -> Result<(), String> {
    let path = record(base, owner, &key.agent).ok_or(UNAVAILABLE)?;
    let grant = Grant {
        owner: owner.to_owned(),
        mind: key.agent.clone(),
        file: key.file.clone(),
        device: key.device,
        inode: key.inode,
        birth: key.birth,
    };
    let _guard = WRITES.lock().map_err(|_| UNAVAILABLE)?;
    fs::create_dir_all(path.parent().ok_or(UNAVAILABLE)?).map_err(|_| UNAVAILABLE)?;
    let bytes = serde_json::to_vec(&grant).map_err(|_| UNAVAILABLE)?;
    atomic_write_json_restricted(&path, &bytes).map_err(|_| UNAVAILABLE.into())
}

/// The record at `path`, and the bytes it was read from.
fn load(path: &Path) -> Option<(Grant, Vec<u8>)> {
    use std::os::unix::fs::OpenOptionsExt;
    let mut options = fs::OpenOptions::new();
    options
        .read(true)
        .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK);
    let file = options.open(path).ok()?;
    let meta = file.metadata().ok()?;
    if !meta.is_file() || meta.len() > MAX_RECORD {
        return None;
    }
    let mut bytes = Vec::new();
    file.take(MAX_RECORD + 1).read_to_end(&mut bytes).ok()?;
    if bytes.len() as u64 > MAX_RECORD {
        return None;
    }
    Some((serde_json::from_slice(&bytes).ok()?, bytes))
}
