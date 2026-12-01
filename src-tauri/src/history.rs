//! A record of every download/extraction that has ever reached
//! `Completed`, keyed by its source URL, kept entirely separate from
//! `QueueManager`'s own persisted queue (which forgets an entry the
//! moment it's removed from the ledger). Backs the addbar's "you already
//! downloaded this" duplicate-link warning: `smart_add`'s own caller in
//! `src/app.js` checks it before queuing a pasted link.

use std::collections::HashMap;
use std::fs;
use std::path::PathBuf;
use std::sync::Mutex;

use serde::{Deserialize, Serialize};

use crate::download::queue::now_unix;

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct HistoryEntry {
    pub dest_path: String,
    pub completed_at: i64,
}

/// Thread-safe, disk-backed download history, managed as Tauri state --
/// same shape as `settings::SettingsStore`, a flat JSON file loaded once
/// and rewritten on every change.
pub struct DownloadHistory {
    path: PathBuf,
    entries: Mutex<HashMap<String, HistoryEntry>>,
}

impl DownloadHistory {
    /// Loads history from `path`, falling back to an empty history if the
    /// file doesn't exist yet or fails to parse -- same "no usable prior
    /// state == fresh start" convention `SettingsStore::load`/
    /// `PairingState::new` use.
    pub fn load(path: PathBuf) -> Self {
        let entries = fs::read_to_string(&path)
            .ok()
            .and_then(|contents| serde_json::from_str(&contents).ok())
            .unwrap_or_default();

        Self {
            path,
            entries: Mutex::new(entries),
        }
    }

    /// Records (or overwrites) `url`'s entry and persists the whole
    /// history to disk.
    pub fn record(&self, url: String, dest_path: String) {
        let mut entries = self.entries.lock().unwrap();
        entries.insert(
            url,
            HistoryEntry {
                dest_path,
                completed_at: now_unix(),
            },
        );

        if let Some(parent) = self.path.parent() {
            let _ = fs::create_dir_all(parent);
        }
        if let Ok(json) = serde_json::to_string_pretty(&*entries) {
            let _ = fs::write(&self.path, json);
        }
    }

    /// Returns `url`'s entry, if any. A pure in-memory lookup -- never
    /// checks whether the file it names still exists; see `still_exists`
    /// for that.
    pub fn lookup(&self, url: &str) -> Option<HistoryEntry> {
        self.entries.lock().unwrap().get(url).cloned()
    }
}

/// Whether `entry`'s file is still on disk -- split out as its own pure,
/// unit-testable function (rather than inlined in the Tauri command,
/// which this codebase's convention leaves untested) because it's the
/// one piece of real logic in "was this already downloaded": a stale
/// entry whose file is gone must never be offered as "still there".
pub fn still_exists(entry: &HistoryEntry) -> bool {
    std::path::Path::new(&entry.dest_path).exists()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn tempfile_dir() -> std::path::PathBuf {
        let mut dir = std::env::temp_dir();
        let unique = format!(
            "download-manager-history-test-{}-{}",
            std::process::id(),
            uuid::Uuid::new_v4()
        );
        dir.push(unique);
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn record_then_lookup_returns_the_entry() {
        let dir = tempfile_dir();
        let history = DownloadHistory::load(dir.join("history.json"));
        history.record("https://example.invalid/a.bin".to_string(), "C:\\dl\\a.bin".to_string());

        let entry = history.lookup("https://example.invalid/a.bin").expect("expected an entry");
        assert_eq!(entry.dest_path, "C:\\dl\\a.bin");

        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn lookup_on_an_unknown_url_returns_none() {
        let dir = tempfile_dir();
        let history = DownloadHistory::load(dir.join("history.json"));
        assert!(history.lookup("https://example.invalid/never-seen.bin").is_none());
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn a_second_record_for_the_same_url_overwrites_the_first() {
        let dir = tempfile_dir();
        let history = DownloadHistory::load(dir.join("history.json"));
        history.record("https://example.invalid/a.bin".to_string(), "C:\\dl\\a.bin".to_string());
        history.record("https://example.invalid/a.bin".to_string(), "C:\\dl\\a (1).bin".to_string());
        assert_eq!(history.lookup("https://example.invalid/a.bin").unwrap().dest_path, "C:\\dl\\a (1).bin");
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn history_persists_across_a_reload() {
        let dir = tempfile_dir();
        let path = dir.join("history.json");
        DownloadHistory::load(path.clone()).record("https://example.invalid/a.bin".to_string(), "C:\\dl\\a.bin".to_string());

        let reloaded = DownloadHistory::load(path);
        assert_eq!(reloaded.lookup("https://example.invalid/a.bin").unwrap().dest_path, "C:\\dl\\a.bin");
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn an_unparseable_storage_file_is_treated_as_empty_history() {
        let dir = tempfile_dir();
        let path = dir.join("history.json");
        std::fs::write(&path, "not valid json").unwrap();

        let history = DownloadHistory::load(path);
        assert!(history.lookup("https://example.invalid/anything").is_none());
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn still_exists_is_false_once_the_file_is_gone() {
        let dir = tempfile_dir();
        let file = dir.join("a.bin");
        std::fs::write(&file, b"bytes").unwrap();
        let entry = HistoryEntry { dest_path: file.to_string_lossy().into_owned(), completed_at: 0 };
        assert!(still_exists(&entry));

        std::fs::remove_file(&file).unwrap();
        assert!(!still_exists(&entry));

        std::fs::remove_dir_all(&dir).ok();
    }
}
