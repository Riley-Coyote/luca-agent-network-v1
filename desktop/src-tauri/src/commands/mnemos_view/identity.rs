//! Whether a Mnemos store is still the file the owner chose: the one rule
//! the agent tab's link, the place's grants and the place's sessions share.
//! The same real path, the same inode and the same birth time. The device
//! number is compared only when no birth time was recorded: the Mac gives a
//! disk a new one each time it mounts it, so it can't outlive a restart.
use crate::managed_agents::storage::atomic_write_json_restricted;
use std::{
    fs,
    path::{Path, PathBuf},
    sync::Mutex,
    time::SystemTime,
};

/// A store file's identity, as recorded or as it is now.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) struct FileId {
    pub(crate) device: u64,
    pub(crate) inode: u64,
    pub(crate) birth: Option<SystemTime>,
}

impl FileId {
    /// The regular file at `path`, followed to its real path, and its identity.
    pub(crate) fn of(path: &Path) -> Option<(PathBuf, Self)> {
        use std::os::unix::fs::MetadataExt;
        let real = path.canonicalize().ok()?;
        let meta = fs::metadata(&real).ok()?;
        meta.is_file().then(|| {
            let id = Self {
                device: meta.dev(),
                inode: meta.ino(),
                birth: meta.created().ok(),
            };
            (real, id)
        })
    }

    /// Whether `now` is the file this recorded identity names.
    pub(crate) fn matches(&self, now: &Self) -> bool {
        self.inode == now.inode
            && match self.birth {
                Some(birth) => now.birth == Some(birth),
                None => self.device == now.device,
            }
    }
}

/// Whether the store recorded at `file` is still that same file, there.
pub(crate) fn still(file: &Path, recorded: &FileId) -> bool {
    FileId::of(file).is_some_and(|(real, now)| real == file && recorded.matches(&now))
}

/// Give a record made before birth times were kept the birth time it lacks,
/// when the file at its path still has its inode. True when it changed.
pub(crate) fn carry_over(file: &Path, recorded: &mut FileId) -> bool {
    if recorded.birth.is_some() {
        return false;
    }
    match FileId::of(file) {
        Some((real, now)) if real == file && now.inode == recorded.inode && now.birth.is_some() => {
            recorded.birth = now.birth;
            true
        }
        _ => false,
    }
}

/// Write a carried-over record back: only while nothing else holds `lock`
/// (every other writer of these records takes it), and only if the file at
/// `path` still holds `read`, the bytes it was carried over from.
pub(crate) fn rewrite_carried(lock: &Mutex<()>, path: &Path, read: &[u8], carried: &[u8]) {
    if let Ok(_guard) = lock.try_lock() {
        if fs::read(path).is_ok_and(|now| now == read) {
            let _ = atomic_write_json_restricted(path, carried);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_new_device_number_is_the_same_file_and_a_replacement_is_not() {
        let tmp = tempfile::tempdir().unwrap();
        let file = tmp.path().canonicalize().unwrap().join("store.db");
        fs::write(&file, b"a").unwrap();
        let (_, mut recorded) = FileId::of(&file).unwrap();
        assert!(recorded.birth.is_some());
        recorded.device ^= 1;
        assert!(still(&file, &recorded));
        let other = tmp.path().join("other.db");
        fs::write(&other, b"b").unwrap();
        fs::rename(&other, &file).unwrap();
        assert!(!still(&file, &recorded));
    }

    #[test]
    fn with_no_birth_time_the_device_number_still_counts() {
        let tmp = tempfile::tempdir().unwrap();
        let file = tmp.path().canonicalize().unwrap().join("store.db");
        fs::write(&file, b"a").unwrap();
        let (_, mut recorded) = FileId::of(&file).unwrap();
        recorded.birth = None;
        assert!(still(&file, &recorded));
        recorded.device ^= 1;
        assert!(!still(&file, &recorded));
        assert!(carry_over(&file, &mut recorded));
        assert!(still(&file, &recorded));
        recorded.birth = None;
        recorded.inode ^= 1;
        assert!(!carry_over(&file, &mut recorded));
        assert_eq!(recorded.birth, None);
    }

    #[test]
    fn a_carried_record_is_written_only_unheld_and_unchanged() {
        let tmp = tempfile::tempdir().unwrap();
        let path = tmp.path().join("record.json");
        let lock = Mutex::new(());
        fs::write(&path, b"{\"old\":1}").unwrap();
        let held = lock.lock().unwrap();
        rewrite_carried(&lock, &path, b"{\"old\":1}", b"{\"new\":1}");
        assert_eq!(fs::read(&path).unwrap(), b"{\"old\":1}");
        drop(held);
        rewrite_carried(&lock, &path, b"{\"stale\":1}", b"{\"new\":1}");
        assert_eq!(fs::read(&path).unwrap(), b"{\"old\":1}");
        rewrite_carried(&lock, &path, b"{\"old\":1}", b"{\"new\":1}");
        assert_eq!(fs::read(&path).unwrap(), b"{\"new\":1}");
    }
}
