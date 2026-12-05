//! What each app calls a session, and which sessions were a program's one-shot runs.
//!
//! A name is a label for telling sessions apart, for the person and for Luca.
//! It never selects, routes or authorizes anything: exact opaque ids do that.
//! Message lines are never parsed for a name: a line's type is tested on its
//! leading bytes first, and only title lines are parsed.

use std::{
    collections::{HashMap, HashSet},
    fs::{self, File, Metadata},
    io::{BufReader, Read, Seek, SeekFrom},
    path::{Path, PathBuf},
    sync::{mpsc, Mutex, OnceLock},
    thread,
    time::{Duration, Instant, SystemTime},
};

use luca_protocol::ConnectedBrainSourceKindV1;
use rusqlite::{params_from_iter, Connection, OpenFlags};
use serde::Deserialize;
use uuid::Uuid;

use super::{
    exact_uuid, read_claude_metadata, read_codex_metadata, RuntimeTaskExistingTargetV1,
    RuntimeTaskTargetSourceV1, TargetFileMetadataV1,
};

/// A name is at most this many characters, cut with "…".
pub(super) const MAX_NAME_CHARS: usize = 80;
/// Claude Code writes its titles again and again; the latest is in the file's last 64 KB.
const TITLE_TAIL_BYTES: u64 = 64 * 1024;
const MAX_SIDE_TITLE_BYTES: u64 = 16 * 1024;
/// The Claude app's record keeps its id and title near the start of a file of up to ~1 MB.
const APP_RECORD_PREFIX_BYTES: u64 = 16 * 1024;
const MAX_APP_RECORDS: usize = 4096;
const MAX_INDEX_ENTRIES: usize = 20_000;
/// Only a Codex file this small is read whole to count its requests.
const SINGLE_REQUEST_MAX_BYTES: u64 = 256 * 1024;
/// Only a Claude Code file this small, started by a program, is read whole to
/// count its requests; anything larger is the person's.
const CLAUDE_ONE_SHOT_MAX_BYTES: u64 = 8 * 1024 * 1024;
/// So many single-request Codex sessions from one folder within the window are automated.
const AUTOMATED_RUN_COUNT: usize = 5;
const AUTOMATED_RUN_WINDOW: Duration = Duration::from_secs(24 * 60 * 60);
const CODEX_NAME_LIMIT: Duration = Duration::from_secs(1);
const MAX_CODEX_NAME_CHARS: i64 = 1024;

const CUSTOM_TITLE_LINE: &[u8] = br#"{"type":"custom-title""#;
const AI_TITLE_LINE: &[u8] = br#"{"type":"ai-title""#;
const CODEX_REQUEST: &[u8] = br#""type":"task_started""#;
/// Claude Code writes this key on each request's own line, and nowhere else.
const CLAUDE_REQUEST: &[u8] = br#""promptSource":""#;

#[cfg(test)]
thread_local! {
    /// Tests point the Claude app's records at a made-up folder (none by default).
    pub(super) static CLAUDE_APP_RECORDS: std::cell::RefCell<Option<PathBuf>> =
        const { std::cell::RefCell::new(None) };
}

/// One line, control characters removed, at most 80 characters. Empty is none.
pub(super) fn clean_name(raw: &str) -> Option<String> {
    let spaced = raw
        .chars()
        .map(|c| if c.is_whitespace() { ' ' } else { c })
        .filter(|c| !c.is_control() && !is_hidden_format(*c))
        .collect::<String>();
    let line = spaced.split_whitespace().collect::<Vec<_>>().join(" ");
    if line.chars().all(|c| c == ' ' || is_blank_letter(c)) {
        return None;
    }
    if line.chars().count() <= MAX_NAME_CHARS {
        return Some(line);
    }
    let mut cut = line
        .chars()
        .take(MAX_NAME_CHARS - 1)
        .collect::<String>()
        .trim_end()
        .to_owned();
    cut.push('…');
    Some(cut)
}

/// Invisible characters a person cannot see but a model reads, or that reorder the text around them.
/// The one definition: session titles drop them, and a proposal's text or title holding one is
/// refused.
///
/// Basis: Unicode's Default_Ignorable_Code_Point property (the characters a renderer draws as
/// nothing), checked against Unicode 16.0.0 (DerivedCoreProperties-16.0.0.txt, and the same table
/// in regex-syntax's ucd-16.0.0 data). Four are left out because visible text needs them: U+200C
/// and U+200D (the joiners: Persian, emoji sequences) and U+FE0E and U+FE0F (text and emoji
/// presentation). U+FFF9..FFFB (interlinear annotation) are kept beyond the property.
pub(crate) fn is_hidden_format(c: char) -> bool {
    matches!(
        c,
        '\u{ad}'
            | '\u{34f}'
            | '\u{61c}'
            | '\u{115f}'..='\u{1160}'
            | '\u{17b4}'..='\u{17b5}'
            | '\u{180b}'..='\u{180f}'
            | '\u{200b}'
            | '\u{200e}'..='\u{200f}'
            | '\u{202a}'..='\u{202e}'
            | '\u{2060}'..='\u{206f}'
            | '\u{3164}'
            | '\u{fe00}'..='\u{fe0d}'
            | '\u{feff}'
            | '\u{ffa0}'
            | '\u{fff0}'..='\u{fffb}'
            | '\u{1bca0}'..='\u{1bca3}'
            | '\u{1d173}'..='\u{1d17a}'
            | '\u{e0000}'..='\u{e0fff}'
    )
}

/// Letters that draw nothing: a name made only of these and spaces is none.
fn is_blank_letter(c: char) -> bool {
    matches!(
        c,
        '\u{3164}' | '\u{115f}' | '\u{1160}' | '\u{ffa0}' | '\u{2800}'
    )
}

/// Text read as bytes, with anything that is not valid text (a lone
/// surrogate escape, say) replaced rather than failing the whole line.
struct LossyTextV1(String);

impl<'de> Deserialize<'de> for LossyTextV1 {
    fn deserialize<D: serde::Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        struct Visitor;
        impl serde::de::Visitor<'_> for Visitor {
            type Value = LossyTextV1;
            fn expecting(&self, formatter: &mut std::fmt::Formatter) -> std::fmt::Result {
                formatter.write_str("text")
            }
            fn visit_str<E>(self, value: &str) -> Result<Self::Value, E> {
                Ok(LossyTextV1(value.to_owned()))
            }
            fn visit_bytes<E>(self, value: &[u8]) -> Result<Self::Value, E> {
                Ok(LossyTextV1(String::from_utf8_lossy(value).into_owned()))
            }
        }
        deserializer.deserialize_bytes(Visitor)
    }
}

/// Codex keeps a generated name, and a title made of the first words of the
/// first request: the name, else the title's first line.
fn codex_name(name: Option<&str>, title: Option<&str>) -> Option<String> {
    name.and_then(clean_name).or_else(|| {
        title?
            .lines()
            .map(str::trim)
            .find(|line| !line.is_empty())
            .and_then(clean_name)
    })
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
struct FileStampV1 {
    len: u64,
    modified: Option<SystemTime>,
    changed: (i64, i64),
}

impl FileStampV1 {
    fn of(metadata: &Metadata) -> Self {
        #[cfg(unix)]
        let changed = {
            use std::os::unix::fs::MetadataExt;
            (metadata.ctime(), metadata.ctime_nsec())
        };
        #[cfg(not(unix))]
        let changed = (0, 0);
        Self {
            len: metadata.len(),
            modified: metadata.modified().ok(),
            changed,
        }
    }
}

/// What can tell a person's session from a program's one-shot run.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub(super) struct SessionFactsV1 {
    /// Codex: the working folder its first line records.
    folder: Option<PathBuf>,
    /// The whole file was read, and it holds exactly one request.
    single_request: bool,
    /// Claude Code: started through a program's entry point (`sdk-…`).
    program_entry: bool,
}

#[derive(Clone, Debug, Default)]
struct TranscriptNamesV1 {
    custom: Option<String>,
    generated: Option<String>,
}

type Remembered<T> = HashMap<PathBuf, (FileStampV1, T)>;

/// In-memory only, keyed by path, size and modified (and changed) time.
#[derive(Default)]
struct NameIndexV1 {
    facts: Remembered<SessionFactsV1>,
    transcripts: Remembered<TranscriptNamesV1>,
    app_records: Remembered<Option<(Uuid, String)>>,
}

fn index() -> &'static Mutex<NameIndexV1> {
    static INDEX: OnceLock<Mutex<NameIndexV1>> = OnceLock::new();
    INDEX.get_or_init(|| Mutex::new(NameIndexV1::default()))
}

fn remembered<T: Clone>(
    pick: fn(&mut NameIndexV1) -> &mut Remembered<T>,
    path: &Path,
    stamp: FileStampV1,
    read: impl FnOnce() -> T,
) -> T {
    if let Ok(mut index) = index().lock() {
        if let Some((seen, value)) = pick(&mut index).get(path) {
            if *seen == stamp {
                return value.clone();
            }
        }
    }
    let value = read();
    if let Ok(mut index) = index().lock() {
        let entries = pick(&mut index);
        if entries.len() >= MAX_INDEX_ENTRIES {
            entries.clear();
        }
        entries.insert(path.to_path_buf(), (stamp, value.clone()));
    }
    value
}

/// The facts of one session file, read from its first lines (and, for a small
/// Codex file, a count of its requests that parses nothing).
pub(super) fn session_facts(
    kind: ConnectedBrainSourceKindV1,
    path: &Path,
    native_id: Uuid,
) -> SessionFactsV1 {
    let Ok(file) = File::open(path) else {
        return SessionFactsV1::default();
    };
    let Ok(metadata) = file.metadata() else {
        return SessionFactsV1::default();
    };
    if !metadata.is_file() {
        return SessionFactsV1::default();
    }
    remembered(
        |index| &mut index.facts,
        path,
        FileStampV1::of(&metadata),
        || read_facts(kind, file, metadata.len(), native_id),
    )
}

fn read_facts(
    kind: ConnectedBrainSourceKindV1,
    file: File,
    len: u64,
    native_id: Uuid,
) -> SessionFactsV1 {
    let mut reader = BufReader::with_capacity(4096, file);
    match kind {
        ConnectedBrainSourceKindV1::ClaudeHistory => {
            let program_entry = read_claude_metadata(&mut reader, native_id)
                .ok()
                .and_then(|metadata| metadata.claude_entrypoint)
                .is_some_and(|entry| entry.starts_with("sdk-"));
            SessionFactsV1 {
                folder: None,
                // Only a program's run is counted; the person's are never read whole.
                single_request: program_entry
                    && len <= CLAUDE_ONE_SHOT_MAX_BYTES
                    && reader.rewind().is_ok()
                    && counts_one_request(
                        &mut reader,
                        len,
                        CLAUDE_REQUEST,
                        CLAUDE_ONE_SHOT_MAX_BYTES,
                    ),
                program_entry,
            }
        }
        ConnectedBrainSourceKindV1::CodexHistory => {
            let Ok(metadata) = read_codex_metadata(&mut reader, native_id) else {
                return SessionFactsV1::default();
            };
            SessionFactsV1 {
                folder: Some(metadata.cwd),
                single_request: len <= SINGLE_REQUEST_MAX_BYTES
                    && reader.rewind().is_ok()
                    && counts_one_request(
                        &mut reader,
                        len,
                        CODEX_REQUEST,
                        SINGLE_REQUEST_MAX_BYTES,
                    ),
                program_entry: false,
            }
        }
        ConnectedBrainSourceKindV1::Repository => SessionFactsV1::default(),
    }
}

/// The whole file is read and holds exactly one request. The marker can only
/// be a record's own key: inside any written text its quotes are escaped.
fn counts_one_request(reader: &mut impl Read, len: u64, marker: &[u8], max: u64) -> bool {
    let mut bytes = Vec::with_capacity(len.min(max) as usize);
    if reader.take(max + 1).read_to_end(&mut bytes).is_err() || bytes.len() as u64 != len {
        return false;
    }
    bytes
        .windows(marker.len())
        .filter(|window| *window == marker)
        .take(2)
        .count()
        == 1
}

/// Which of the first `facts.len()` files are a program's one-shot runs.
///
/// Claude Code: only when all hold: it was started through a program's entry
/// point, it holds a single request, the Claude app keeps no record of it, and
/// it is not open now. When in doubt it is the person's. Codex: a program's runs carry the same
/// origin as the Codex app's own, so the rule is five or more single-request
/// sessions from one folder within 24 hours.
fn automated_runs(
    kind: ConnectedBrainSourceKindV1,
    files: &[TargetFileMetadataV1],
    facts: &[SessionFactsV1],
    names: &NameSourcesV1,
) -> Vec<bool> {
    match kind {
        ConnectedBrainSourceKindV1::ClaudeHistory => facts
            .iter()
            .zip(files)
            .map(|(fact, file)| {
                fact.program_entry
                    && fact.single_request
                    && !names.claude_app.contains_key(&file.native_id)
                    && !names.open.contains(&file.native_id)
            })
            .collect(),
        ConnectedBrainSourceKindV1::CodexHistory => {
            let mut flags = vec![false; facts.len()];
            let mut by_folder: HashMap<&Path, Vec<(SystemTime, usize)>> = HashMap::new();
            for (position, (fact, file)) in facts.iter().zip(files).enumerate() {
                if let (true, Some(folder), Some(at)) =
                    (fact.single_request, fact.folder.as_deref(), file.modified)
                {
                    by_folder.entry(folder).or_default().push((at, position));
                }
            }
            for runs in by_folder.values_mut() {
                runs.sort();
                let mut end = 0;
                for start in 0..runs.len() {
                    end = end.max(start);
                    while end + 1 < runs.len()
                        && runs[end + 1]
                            .0
                            .duration_since(runs[start].0)
                            .is_ok_and(|gap| gap <= AUTOMATED_RUN_WINDOW)
                    {
                        end += 1;
                    }
                    if end + 1 - start >= AUTOMATED_RUN_COUNT {
                        for (_, position) in &runs[start..=end] {
                            flags[*position] = true;
                        }
                    }
                }
            }
            flags
        }
        ConnectedBrainSourceKindV1::Repository => vec![false; facts.len()],
    }
}

/// Which files a list carries, newest first, by index into the sorted files.
pub(super) struct ListingChoiceV1 {
    /// Each chosen file, and whether it is an automated run.
    pub listed: Vec<(usize, bool)>,
    /// Automated runs found beyond the ones listed.
    pub automated_beyond: usize,
    /// Files were left unread, or more of the person's sessions were found than listed.
    pub incomplete: bool,
}

/// Read cheap facts newest first until `limit` of the person's own sessions
/// are known (for Codex, until a day past the last of them, since a run's
/// neighbours decide it), then choose those and the newest automated runs.
pub(super) fn choose_listed(
    kind: ConnectedBrainSourceKindV1,
    files: &[TargetFileMetadataV1],
    limit: usize,
    automated_limit: usize,
    names: &NameSourcesV1,
    deadline: Instant,
) -> ListingChoiceV1 {
    let mut facts = Vec::new();
    let mut timed_out = false;
    loop {
        if facts.len() >= limit {
            let flags = automated_runs(kind, files, &facts, names);
            let last_person = flags
                .iter()
                .enumerate()
                .filter(|(_, automated)| !**automated)
                .nth(limit - 1)
                .map(|(position, _)| position);
            if let Some(last_person) = last_person {
                let settled = kind != ConnectedBrainSourceKindV1::CodexHistory
                    || match (files.get(facts.len()), files[last_person].modified) {
                        (Some(next), Some(boundary)) => next.modified.is_none_or(|at| {
                            at.checked_add(AUTOMATED_RUN_WINDOW)
                                .is_some_and(|end| end < boundary)
                        }),
                        _ => true,
                    };
                if settled {
                    break;
                }
            }
        }
        let Some(file) = files.get(facts.len()) else {
            break;
        };
        if Instant::now() >= deadline {
            timed_out = true;
            break;
        }
        facts.push(session_facts(kind, &file.path, file.native_id));
    }
    let flags = automated_runs(kind, files, &facts, names);
    let mut listed = Vec::new();
    let (mut people, mut automated_listed, mut automated_beyond) = (0, 0, 0);
    let mut more_people = false;
    for (position, automated) in flags.into_iter().enumerate() {
        if automated {
            if automated_listed < automated_limit {
                automated_listed += 1;
                listed.push((position, true));
            } else {
                automated_beyond += 1;
            }
        } else if people < limit {
            people += 1;
            listed.push((position, false));
        } else {
            more_people = true;
        }
    }
    ListingChoiceV1 {
        listed,
        automated_beyond,
        incomplete: timed_out || more_people || facts.len() < files.len(),
    }
}

/// Names that are read once per list rather than once per session.
pub(super) struct NameSourcesV1 {
    /// Claude Code: the Claude app's own title for each session it keeps a record of.
    claude_app: HashMap<Uuid, String>,
    /// Codex: names from Codex's own database, for the sessions asked about.
    codex: HashMap<Uuid, String>,
    /// Claude Code: sessions open right now, which are never automated runs.
    open: HashSet<Uuid>,
}

impl NameSourcesV1 {
    /// The Claude app's records are read here (each at most once while unchanged).
    pub(super) fn for_source(
        source: &RuntimeTaskTargetSourceV1,
        open: &HashSet<Uuid>,
        deadline: Instant,
    ) -> Self {
        let claude_app = match source.source_kind {
            ConnectedBrainSourceKindV1::ClaudeHistory => claude_app_records_root()
                .map(|root| claude_app_names(&root, deadline))
                .unwrap_or_default(),
            _ => HashMap::new(),
        };
        Self {
            claude_app,
            codex: HashMap::new(),
            open: open.clone(),
        }
    }

    /// One bounded, read-only query for these Codex sessions' names.
    pub(super) fn load_codex_names(&mut self, source: &RuntimeTaskTargetSourceV1, ids: &[Uuid]) {
        if source.source_kind != ConnectedBrainSourceKindV1::CodexHistory || ids.is_empty() {
            return;
        }
        if let Some(database) = codex_state_database(&source.canonical_root) {
            self.codex = codex_names(&database, ids);
        }
    }

    /// Give a resolved target its own name, when its app has one.
    pub(super) fn name_target(
        &self,
        source: &RuntimeTaskTargetSourceV1,
        target: &mut RuntimeTaskExistingTargetV1,
    ) {
        let id = target.provider_session_id;
        let name = match source.source_kind {
            ConnectedBrainSourceKindV1::ClaudeHistory => {
                self.claude_app.get(&id).cloned().or_else(|| {
                    let path = target.canonical_source_root.join(&target.relative_locator);
                    let names = transcript_names(&path, id);
                    names
                        .custom
                        .or(names.generated)
                        .or_else(|| side_title(&path))
                })
            }
            ConnectedBrainSourceKindV1::CodexHistory => self.codex.get(&id).cloned(),
            ConnectedBrainSourceKindV1::Repository => None,
        };
        if let Some(name) = name {
            target.label = name;
            target.titled = true;
        }
    }
}

#[cfg(not(test))]
fn claude_app_records_root() -> Option<PathBuf> {
    dirs::data_dir().map(|root| root.join("Claude").join("claude-code-sessions"))
}

#[cfg(test)]
fn claude_app_records_root() -> Option<PathBuf> {
    CLAUDE_APP_RECORDS.with(|root| root.borrow().clone())
}

fn transcript_names(path: &Path, native_id: Uuid) -> TranscriptNamesV1 {
    let Ok(mut file) = File::open(path) else {
        return TranscriptNamesV1::default();
    };
    let Ok(metadata) = file.metadata() else {
        return TranscriptNamesV1::default();
    };
    remembered(
        |index| &mut index.transcripts,
        path,
        FileStampV1::of(&metadata),
        || read_transcript_names(&mut file, metadata.len(), native_id),
    )
}

#[derive(Deserialize)]
struct TitleRowV1 {
    #[serde(rename = "type")]
    kind: String,
    #[serde(rename = "customTitle")]
    custom_title: Option<LossyTextV1>,
    #[serde(rename = "aiTitle")]
    ai_title: Option<LossyTextV1>,
    #[serde(rename = "sessionId")]
    session_id: Option<String>,
}

/// The latest title lines in the last 64 KB. Any other line, and so every
/// message, is passed over on its first bytes without being parsed.
fn read_transcript_names(file: &mut File, len: u64, native_id: Uuid) -> TranscriptNamesV1 {
    let mut names = TranscriptNamesV1::default();
    // One byte more than the tail, so a line starting exactly at its edge is kept.
    let start = len.saturating_sub(TITLE_TAIL_BYTES + 1);
    let mut tail = Vec::new();
    if file.seek(SeekFrom::Start(start)).is_err()
        || file
            .take(TITLE_TAIL_BYTES + 1)
            .read_to_end(&mut tail)
            .is_err()
    {
        return names;
    }
    let lines = if start == 0 {
        &tail[..]
    } else {
        match tail.iter().position(|byte| *byte == b'\n') {
            Some(end) => &tail[end + 1..],
            None => return names,
        }
    };
    for line in lines.split(|byte| *byte == b'\n') {
        let wanted = if line.starts_with(CUSTOM_TITLE_LINE) {
            "custom-title"
        } else if line.starts_with(AI_TITLE_LINE) {
            "ai-title"
        } else {
            continue;
        };
        let Ok(row) = serde_json::from_slice::<TitleRowV1>(line) else {
            continue;
        };
        if row.kind != wanted
            || row
                .session_id
                .as_deref()
                .is_some_and(|id| exact_uuid(id).ok() != Some(native_id))
        {
            continue;
        }
        match wanted {
            "custom-title" => {
                if let Some(name) = row.custom_title.and_then(|text| clean_name(&text.0)) {
                    names.custom = Some(name);
                }
            }
            _ => {
                if let Some(name) = row.ai_title.and_then(|text| clean_name(&text.0)) {
                    names.generated = Some(name);
                }
            }
        }
    }
    names
}

/// The small side file Claude Code keeps beside a renamed session.
fn side_title(transcript: &Path) -> Option<String> {
    #[derive(Deserialize)]
    struct SideTitleV1 {
        #[serde(rename = "customTitle")]
        custom_title: LossyTextV1,
    }
    let folder = transcript.with_extension("");
    if !fs::symlink_metadata(&folder).ok()?.is_dir() {
        return None;
    }
    let path = folder.join("custom-title.json");
    let metadata = fs::symlink_metadata(&path).ok()?;
    if !metadata.is_file() || metadata.len() > MAX_SIDE_TITLE_BYTES {
        return None;
    }
    let mut bytes = Vec::new();
    File::open(&path)
        .ok()?
        .take(MAX_SIDE_TITLE_BYTES)
        .read_to_end(&mut bytes)
        .ok()?;
    clean_name(
        &serde_json::from_slice::<SideTitleV1>(&bytes)
            .ok()?
            .custom_title
            .0,
    )
}

/// The Claude app's records: `<account>/<organization>/local_*.json`.
fn claude_app_names(root: &Path, deadline: Instant) -> HashMap<Uuid, String> {
    let mut newest: HashMap<Uuid, (Option<SystemTime>, String)> = HashMap::new();
    let mut seen = 0;
    for account in directories(root) {
        for organization in directories(&account) {
            let Ok(entries) = fs::read_dir(&organization) else {
                continue;
            };
            for entry in entries.flatten() {
                if seen >= MAX_APP_RECORDS || Instant::now() >= deadline {
                    return newest
                        .into_iter()
                        .map(|(id, (_, name))| (id, name))
                        .collect();
                }
                let file_name = entry.file_name();
                let Some(file_name) = file_name.to_str() else {
                    continue;
                };
                if !file_name.starts_with("local_") || !file_name.ends_with(".json") {
                    continue;
                }
                // DirEntry metadata does not follow a symlink.
                let Ok(metadata) = entry.metadata() else {
                    continue;
                };
                if !metadata.is_file() {
                    continue;
                }
                seen += 1;
                let path = entry.path();
                let record = remembered(
                    |index| &mut index.app_records,
                    &path,
                    FileStampV1::of(&metadata),
                    || read_app_record(&path),
                );
                let Some((id, name)) = record else {
                    continue;
                };
                let modified = metadata.modified().ok();
                if newest.get(&id).is_none_or(|(kept, _)| *kept < modified) {
                    newest.insert(id, (modified, name));
                }
            }
        }
    }
    newest
        .into_iter()
        .map(|(id, (_, name))| (id, name))
        .collect()
}

fn directories(root: &Path) -> Vec<PathBuf> {
    let Ok(entries) = fs::read_dir(root) else {
        return Vec::new();
    };
    entries
        .flatten()
        .filter(|entry| entry.file_type().is_ok_and(|kind| kind.is_dir()))
        .map(|entry| entry.path())
        .collect()
}

fn read_app_record(path: &Path) -> Option<(Uuid, String)> {
    let mut bytes = Vec::new();
    File::open(path)
        .ok()?
        .take(APP_RECORD_PREFIX_BYTES)
        .read_to_end(&mut bytes)
        .ok()?;
    let fields = top_level_strings(&bytes, &["cliSessionId", "title"]);
    let id = exact_uuid(fields.get("cliSessionId")?).ok()?;
    Some((id, clean_name(fields.get("title")?)?))
}

/// The wanted string fields of a JSON object, read from the start of the
/// object only: every other value is passed over whole, so a key can only
/// match at the top level. Reading stops when they are all found or the bytes
/// end, so a large record need not be read to its end.
fn top_level_strings<'a>(bytes: &[u8], wanted: &[&'a str]) -> HashMap<&'a str, String> {
    let mut found = HashMap::new();
    let mut position = skip_space(bytes, 0);
    if bytes.get(position) != Some(&b'{') {
        return found;
    }
    position += 1;
    while found.len() < wanted.len() {
        position = skip_space(bytes, position);
        if bytes.get(position) != Some(&b'"') {
            break;
        }
        let mut keys =
            serde_json::Deserializer::from_slice(&bytes[position..]).into_iter::<String>();
        let Some(Ok(key)) = keys.next() else {
            break;
        };
        position += keys.byte_offset();
        position = skip_space(bytes, position);
        if bytes.get(position) != Some(&b':') {
            break;
        }
        position += 1;
        let mut values = serde_json::Deserializer::from_slice(&bytes[position..])
            .into_iter::<serde_json::Value>();
        match wanted.iter().find(|name| **name == key) {
            Some(name) => {
                let Some(Ok(value)) = values.next() else {
                    break;
                };
                if let serde_json::Value::String(value) = value {
                    found.insert(*name, value);
                }
                position += values.byte_offset();
            }
            None => {
                let mut skipped = serde_json::Deserializer::from_slice(&bytes[position..])
                    .into_iter::<serde::de::IgnoredAny>();
                let Some(Ok(_)) = skipped.next() else {
                    break;
                };
                position += skipped.byte_offset();
            }
        }
        position = skip_space(bytes, position);
        if bytes.get(position) != Some(&b',') {
            break;
        }
        position += 1;
    }
    found
}

fn skip_space(bytes: &[u8], mut position: usize) -> usize {
    while bytes
        .get(position)
        .is_some_and(|byte| matches!(byte, b' ' | b'\n' | b'\r' | b'\t'))
    {
        position += 1;
    }
    position
}

/// Codex's state database sits beside its `sessions` folder: the newest `state_<n>.sqlite`.
fn codex_state_database(sessions: &Path) -> Option<PathBuf> {
    if sessions.file_name()? != "sessions" {
        return None;
    }
    fs::read_dir(sessions.parent()?)
        .ok()?
        .flatten()
        .filter_map(|entry| {
            let name = entry.file_name();
            let version = name
                .to_str()?
                .strip_prefix("state_")?
                .strip_suffix(".sqlite")?
                .parse::<u32>()
                .ok()?;
            entry
                .file_type()
                .is_ok_and(|kind| kind.is_file())
                .then(|| (version, entry.path()))
        })
        .max_by_key(|(version, _)| *version)
        .map(|(_, path)| path)
}

/// Read-only. A plain read-only open sees changes not yet folded into the
/// main file; if it cannot open (no shared-memory file it may use), the
/// immutable open reads the main file alone. Never longer than a second.
fn codex_names(database: &Path, ids: &[Uuid]) -> HashMap<Uuid, String> {
    let deadline = Instant::now() + CODEX_NAME_LIMIT;
    for immutable in [false, true] {
        if Instant::now() >= deadline {
            break;
        }
        if let Some(names) = query_codex_names(database, ids, immutable, deadline) {
            return names;
        }
    }
    HashMap::new()
}

fn query_codex_names(
    database: &Path,
    ids: &[Uuid],
    immutable: bool,
    deadline: Instant,
) -> Option<HashMap<Uuid, String>> {
    let uri = format!(
        "file:{}?mode=ro{}",
        uri_path(database)?,
        if immutable { "&immutable=1" } else { "" }
    );
    let connection = Connection::open_with_flags(
        uri,
        OpenFlags::SQLITE_OPEN_READ_ONLY
            | OpenFlags::SQLITE_OPEN_URI
            | OpenFlags::SQLITE_OPEN_NO_MUTEX,
    )
    .ok()?;
    // A plain open waits at most half the time for a writer, leaving the rest
    // to the immutable open, which takes no lock at all.
    let remaining = deadline.saturating_duration_since(Instant::now());
    connection
        .busy_timeout(if immutable { remaining } else { remaining / 2 })
        .ok()?;
    let interrupt = connection.get_interrupt_handle();
    let (finished, wait) = mpsc::channel::<()>();
    let limit = deadline.saturating_duration_since(Instant::now());
    let watchdog = thread::spawn(move || {
        if let Err(mpsc::RecvTimeoutError::Timeout) = wait.recv_timeout(limit) {
            interrupt.interrupt();
        }
    });
    let names = read_codex_rows(&connection, ids);
    drop(finished);
    let _ = watchdog.join();
    names
}

fn read_codex_rows(connection: &Connection, ids: &[Uuid]) -> Option<HashMap<Uuid, String>> {
    let marks = vec!["?"; ids.len()].join(",");
    let mut statement = connection
        .prepare(&format!(
            "SELECT id, substr(name, 1, {MAX_CODEX_NAME_CHARS}), substr(title, 1, {MAX_CODEX_NAME_CHARS}) FROM threads WHERE id IN ({marks})"
        ))
        .ok()?;
    let mut rows = statement
        .query(params_from_iter(
            ids.iter().map(|id| id.hyphenated().to_string()),
        ))
        .ok()?;
    let mut names = HashMap::new();
    while let Some(row) = rows.next().ok()? {
        let Some(id) = row
            .get::<_, String>(0)
            .ok()
            .and_then(|id| exact_uuid(&id).ok())
        else {
            continue;
        };
        let name = row.get::<_, Option<String>>(1).ok().flatten();
        let title = row.get::<_, Option<String>>(2).ok().flatten();
        if let Some(name) = codex_name(name.as_deref(), title.as_deref()) {
            names.insert(id, name);
        }
    }
    Some(names)
}

/// A path as the path of an SQLite `file:` address, with every byte outside
/// a plain set written as `%HH`.
fn uri_path(path: &Path) -> Option<String> {
    let text = path.to_str()?;
    Some(
        text.bytes()
            .map(|byte| match byte {
                b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'/' | b'-' | b'_' | b'.' | b'~' => {
                    (byte as char).to_string()
                }
                _ => format!("%{byte:02X}"),
            })
            .collect(),
    )
}
