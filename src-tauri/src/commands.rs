//! Tauri commands exposed to the frontend.
//!
//! Every command here is a thin wrapper around the shared `QueueManager` or
//! `SettingsStore`, taking/returning only JSON-serializable types so
//! `tauri::generate_handler!` can expose them directly.

use std::collections::HashMap;
use std::sync::Arc;
use std::time::Duration;

use loadout::download::queue::QueueManager;
use loadout::download::types::{DownloadInfo, DownloadRequest};
use loadout::extract::binaries::BinaryManager;
use loadout::extract::jobs::{ExtractJobInfo, ExtractJobManager, PlaylistGroupInfo};
use loadout::history::DownloadHistory;
use loadout::server::{PAIRING_MODE_DURATION, PairedProfileInfo, PairingState};
use reqwest::header::{CONTENT_TYPE, RANGE, USER_AGENT};
use serde::{Deserialize, Serialize};
use tauri::{Manager, State};
use tauri_plugin_autostart::ManagerExt;
use tauri_plugin_clipboard_manager::ClipboardExt;
use tauri_plugin_dialog::DialogExt;
use tauri_plugin_opener::OpenerExt;

use crate::settings::SettingsDto;
use crate::settings::SettingsStore;

/// Queues a new download and returns its generated id.
///
/// The current default speed limit is applied by `QueueManager::add`
/// itself (see `QueueManager::set_default_speed_limit`).
#[tauri::command]
pub fn add_download(
    url: String,
    filename: Option<String>,
    queue: State<Arc<QueueManager>>,
) -> Result<String, String> {
    if url.trim().is_empty() {
        return Err("URL must not be empty".to_string());
    }

    let req = DownloadRequest {
        url,
        filename,
        headers: HashMap::new(),
    };
    Ok(queue.add(req))
}

/// A real browser UA string, not this app's own -- several file-hosting
/// pages (pixeldrain, Google Drive, gofile, ...) serve a different (or no)
/// response to a request that doesn't look like a browser.
const SNIFF_USER_AGENT: &str = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

/// Short: this only gates which of two already-fast paths `smart_add`
/// takes, so a slow/unresponsive server should fall through to a decision
/// quickly rather than make pasting a link feel stuck.
const SNIFF_TIMEOUT: Duration = Duration::from_secs(6);

/// Whether a response's `Content-Type` is present and starts with
/// `text/html` -- `None` means "don't know" (header missing or not valid
/// UTF-8), distinct from `Some(false)` ("known, and it's not HTML"), so the
/// caller can tell "confirmed not a page" apart from "couldn't tell".
fn is_html_content_type(response: &reqwest::Response) -> Option<bool> {
    response
        .headers()
        .get(CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .map(|ct| ct.to_ascii_lowercase().starts_with("text/html"))
}

/// Whether `url` looks like a page (needs `yt-dlp` extraction) rather than
/// a directly downloadable file -- its `Content-Type` starting with
/// `text/html`, same signal a browser itself uses to render a page instead
/// of offering a download.
///
/// Tries a `HEAD` request first; if that doesn't yield a usable
/// `Content-Type` -- the server rejects `HEAD` outright (`405`/`501`), or
/// (seen in the wild from pixeldrain's page: a `200` with no `Content-Type`
/// header at all) answers but omits it -- falls back to a ranged `GET`
/// (`Range: bytes=0-0`), which every site tested in developing this
/// actually sets it on.
///
/// Defaults to "looks like a page" (`true`) whenever neither attempt
/// resolves it -- a probe failure, a timeout, or both responses missing
/// `Content-Type`. `yt-dlp` fails a genuinely unsupported URL with a clear
/// "unsupported URL" error on the resulting extract-job row; treating an
/// ambiguous response as a direct file instead would just queue a doomed
/// download of whatever bytes that response happened to contain.
async fn looks_like_html_page(client: &reqwest::Client, url: &str) -> bool {
    let head = client
        .head(url)
        .header(USER_AGENT, SNIFF_USER_AGENT)
        .timeout(SNIFF_TIMEOUT)
        .send()
        .await;

    if let Ok(response) = head {
        if let Some(is_html) = is_html_content_type(&response) {
            return is_html;
        }
    }

    let ranged = client
        .get(url)
        .header(USER_AGENT, SNIFF_USER_AGENT)
        .header(RANGE, "bytes=0-0")
        .timeout(SNIFF_TIMEOUT)
        .send()
        .await;

    match ranged {
        Ok(response) => is_html_content_type(&response).unwrap_or(true),
        Err(_) => true,
    }
}

/// Backs the addbar's "paste a link, press enter": unlike `add_download`
/// (always a direct file), this works for anything the browser extension's
/// hover-to-download button does too -- YouTube/Vimeo/etc., but also
/// non-video file-hosting pages like pixeldrain, Google Drive, or gofile,
/// since `yt-dlp` has extractors for those as well, not just video sites.
///
/// Sniffs `url` first (see `looks_like_html_page`) and routes to whichever
/// of the two already-existing paths fits: a direct file goes straight to
/// `QueueManager::add` (the fast, resumable multi-segment downloader); a
/// page goes to `ExtractJobManager::probe`, the same call the local
/// server's `/extract` route makes for the extension's hover button.
/// Returns the new download's or extract job's id.
#[tauri::command]
pub async fn smart_add(
    url: String,
    queue: State<'_, Arc<QueueManager>>,
    extract_jobs: State<'_, Arc<ExtractJobManager>>,
) -> Result<String, String> {
    let url = url.trim().to_string();
    if url.is_empty() {
        return Err("URL must not be empty".to_string());
    }

    let client = reqwest::Client::new();
    if looks_like_html_page(&client, &url).await {
        Ok(extract_jobs.probe(url, HashMap::new()))
    } else {
        Ok(queue.add(DownloadRequest {
            url,
            filename: None,
            headers: HashMap::new(),
        }))
    }
}

/// Returns the current snapshot of every tracked download.
#[tauri::command]
pub fn list_downloads(queue: State<Arc<QueueManager>>) -> Vec<DownloadInfo> {
    queue.list()
}

/// Pauses a currently-downloading entry. A no-op if it isn't downloading.
#[tauri::command]
pub fn pause_download(id: String, queue: State<Arc<QueueManager>>) -> Result<(), String> {
    queue.pause(&id);
    Ok(())
}

/// Resumes a paused entry. A no-op if it isn't paused.
#[tauri::command]
pub fn resume_download(id: String, queue: State<Arc<QueueManager>>) -> Result<(), String> {
    queue.resume(&id);
    Ok(())
}

/// Cancels an entry, discarding any partial download.
#[tauri::command]
pub fn cancel_download(id: String, queue: State<Arc<QueueManager>>) -> Result<(), String> {
    queue.cancel(&id);
    Ok(())
}

/// Removes an entry from the queue entirely. Never deletes a `Completed`
/// entry's finished file -- see `remove_download_and_delete_file` for that.
#[tauri::command]
pub fn remove_download(id: String, queue: State<Arc<QueueManager>>) -> Result<(), String> {
    queue.remove(&id);
    Ok(())
}

/// Removes an entry from the queue *and*, if it is `Completed`, deletes its
/// finished file from disk. The frontend only calls this after the user
/// has explicitly confirmed the deletion.
#[tauri::command]
pub fn remove_download_and_delete_file(
    id: String,
    queue: State<Arc<QueueManager>>,
) -> Result<(), String> {
    queue.remove_and_delete_file(&id);
    Ok(())
}

/// Requeues a `Failed` entry, resuming from whatever partial progress it
/// kept. A no-op for any other status.
#[tauri::command]
pub fn retry_download(id: String, queue: State<Arc<QueueManager>>) -> Result<(), String> {
    queue.retry(&id);
    Ok(())
}

/// Sets (or clears, with `None`) a per-download speed limit.
#[tauri::command]
pub fn set_download_speed_limit(
    id: String,
    bytes_per_sec: Option<u64>,
    queue: State<Arc<QueueManager>>,
) -> Result<(), String> {
    queue.set_speed_limit(&id, bytes_per_sec);
    Ok(())
}

/// Returns the current persisted settings.
#[tauri::command]
pub fn get_settings(settings: State<Arc<SettingsStore>>) -> SettingsDto {
    settings.get()
}

/// Opens the OS's native folder-picker for the Settings panel's download
/// folder field, replacing manual path-typing. Blocks this command's own
/// thread while the dialog is open (fine -- Tauri commands run off the
/// main thread by default). `None` covers both "the user canceled" and
/// "the picked location isn't representable as a plain path" -- either
/// way, the frontend leaves the existing field value alone, exactly like
/// the user backing out of a native "choose a folder" dialog normally
/// would.
#[tauri::command]
pub fn pick_download_folder(app: tauri::AppHandle) -> Option<String> {
    let picked = app.dialog().file().blocking_pick_folder()?;
    picked
        .into_path()
        .ok()
        .map(|path| path.to_string_lossy().into_owned())
}

/// Persists new settings.
///
/// `max_concurrent` changes here only take effect the next time the app
/// starts (see `settings.rs`'s doc comment). `default_speed_limit_bytes_per_sec`
/// and `download_dir` are additionally pushed into the running
/// `QueueManager`/`ExtractJobManager` immediately, so both apply to every
/// download/extraction added from now on (UI- or extension-added alike).
#[tauri::command]
pub fn set_settings(
    settings: SettingsDto,
    store: State<Arc<SettingsStore>>,
    queue: State<Arc<QueueManager>>,
    extract_jobs: State<Arc<ExtractJobManager>>,
) -> Result<(), String> {
    let default_speed_limit = settings.default_speed_limit_bytes_per_sec;
    let download_dir = std::path::PathBuf::from(&settings.download_dir);
    store.set(settings).map_err(|e| e.to_string())?;
    queue.set_default_speed_limit(default_speed_limit);
    queue.set_download_dir(download_dir.clone());
    extract_jobs.set_download_dir(download_dir);
    Ok(())
}

/// Backs the Settings panel's "Start at login" toggle: persists `enabled`
/// into the stored settings (so `main.rs` applies it again on the next
/// launch) and also applies it to the real OS autostart entry
/// immediately, via the same `tauri_plugin_autostart` call `main.rs`'s own
/// startup path uses.
#[tauri::command]
pub fn set_autostart(
    enabled: bool,
    app: tauri::AppHandle,
    store: State<Arc<SettingsStore>>,
) -> Result<(), String> {
    let mut settings = store.get();
    settings.start_at_login = enabled;
    store.set(settings).map_err(|e| e.to_string())?;

    let autolaunch = app.autolaunch();
    if enabled {
        autolaunch.enable().map_err(|e| e.to_string())
    } else {
        autolaunch.disable().map_err(|e| e.to_string())
    }
}

/// Opens `path` with the OS's default app for it -- backs the queue row
/// context menu's "Open file" action and double-click-to-open, both gated
/// in the frontend to a `Completed` row's own `dest_path`, so in practice
/// `path` always names a real, finished download.
#[tauri::command]
pub fn open_path_in_default_app(app: tauri::AppHandle, path: String) -> Result<(), String> {
    app.opener().open_path(path, None::<&str>).map_err(|e| e.to_string())
}

/// Opens `path`'s containing folder in the OS file explorer with `path`
/// itself selected -- backs the queue row context menu's "Open file
/// location" action, same gating as `open_path_in_default_app`.
#[tauri::command]
pub fn reveal_path_in_file_manager(app: tauri::AppHandle, path: String) -> Result<(), String> {
    app.opener().reveal_item_in_dir(path).map_err(|e| e.to_string())
}

/// Writes `chrome://extensions` to the OS clipboard, for the Browser
/// Companion Setup Guide's "OPEN PAGE" step.
///
/// This is deliberately clipboard-only. `chrome://extensions` has no
/// registered OS-level protocol handler on a typical system, so attempting
/// to open it via `tauri-plugin-opener`'s `Opener::open_url` is very likely
/// to trigger the OS's own "choose an app" dialog (on Windows,
/// `ShellExecuteExW`'s app-picker) instead of actually doing anything
/// useful -- and nothing in this environment has a real display to confirm
/// which approach actually works. Rather than pop that dialog on every use,
/// this command never calls `open_url` at all: it always writes the URL to
/// the clipboard via `tauri-plugin-clipboard-manager`'s
/// `Clipboard::write_text` and returns a confirmation string that
/// accurately describes only that, with no mention of "opening" or the
/// browser doing something automatically. The clipboard write's own
/// failure is the only real error case, surfaced as `Err`.
#[tauri::command]
pub async fn open_extensions_page(app: tauri::AppHandle) -> Result<String, String> {
    const EXTENSIONS_URL: &str = "chrome://extensions";

    app.clipboard()
        .write_text(EXTENSIONS_URL)
        .map(|_| {
            "Copied chrome://extensions — paste it into your browser's address bar.".to_string()
        })
        .map_err(|e| e.to_string())
}

/// Resolves the bundled `extension/` folder (packaged as an installer
/// resource -- see `tauri.conf.json`'s `bundle.resources`) and opens it in
/// the OS file explorer, for the Browser Companion Setup Guide's
/// "OPEN FOLDER" step.
#[tauri::command]
pub fn open_extension_folder(app: tauri::AppHandle) -> Result<(), String> {
    let folder = app
        .path()
        .resolve("extension", tauri::path::BaseDirectory::Resource)
        .map_err(|e| e.to_string())?;

    app.opener()
        .open_path(folder.to_string_lossy().to_string(), None::<&str>)
        .map_err(|e| e.to_string())
}

/// Returns the Settings panel's "PAIRED BROWSERS" list.
#[tauri::command]
pub fn list_paired_profiles(pairing: State<Arc<PairingState>>) -> Vec<PairedProfileInfo> {
    pairing.list()
}

/// Backs the Settings panel's "ALLOW NEW PAIRING" button: opens `/pair`
/// back up for `PAIRING_MODE_DURATION` and returns that duration (in
/// seconds) so the frontend's countdown starts from the same number this
/// actually used, rather than a second copy of the constant.
#[tauri::command]
pub fn allow_new_pairing(pairing: State<Arc<PairingState>>) -> u64 {
    pairing.allow_new_pairing(PAIRING_MODE_DURATION);
    PAIRING_MODE_DURATION.as_secs()
}

/// How many seconds pairing mode has left, or `None` if it's closed --
/// read when the Settings panel opens, so a live countdown already in
/// progress (started from an earlier visit to the panel) resumes showing
/// the right remaining time instead of silently resetting.
#[tauri::command]
pub fn pairing_mode_remaining_seconds(pairing: State<Arc<PairingState>>) -> Option<u64> {
    pairing.pairing_mode_remaining().map(|d| d.as_secs())
}

/// Removes one paired profile by id (the Settings panel's per-row FORGET
/// button) -- the browser itself still holds its now-invalid token until
/// it next tries to use it, exactly like the extension's own "Forget
/// Pairing"/`\/unpair` already works, just triggered from the app side
/// instead.
#[tauri::command]
pub fn forget_paired_profile(id: String, pairing: State<Arc<PairingState>>) -> Result<(), String> {
    if pairing.forget_by_id(&id) {
        Ok(())
    } else {
        Err(format!("no paired profile with id '{id}'"))
    }
}

/// Renames one paired profile (the Settings panel's per-row label field) --
/// cosmetic only, never affects the token or what it's allowed to do.
#[tauri::command]
pub fn rename_paired_profile(
    id: String,
    label: String,
    pairing: State<Arc<PairingState>>,
) -> Result<(), String> {
    if pairing.rename(&id, &label) {
        Ok(())
    } else {
        Err(format!("no paired profile with id '{id}'"))
    }
}

/// Returns the current snapshot of every tracked extract job (video/
/// social-platform URLs handed off from the browser extension).
#[tauri::command]
pub fn list_extract_jobs(jobs: State<Arc<ExtractJobManager>>) -> Vec<ExtractJobInfo> {
    jobs.list()
}

/// Starts the download for an extract job awaiting a format choice.
#[tauri::command]
pub fn choose_extract_format(
    id: String,
    format_label: String,
    jobs: State<Arc<ExtractJobManager>>,
) -> Result<(), String> {
    jobs.choose_format(&id, &format_label)
}

/// Confirms a playlist/channel selection for an extract job awaiting one,
/// turning it into a group plus one fresh per-video job per selected
/// entry, each probing at `quality_label`.
#[tauri::command]
pub fn choose_playlist_selection(
    id: String,
    selected_entry_ids: Vec<String>,
    quality_label: String,
    jobs: State<Arc<ExtractJobManager>>,
) -> Result<(), String> {
    jobs.choose_playlist_selection(&id, &selected_entry_ids, &quality_label)
}

/// Returns the current snapshot of every confirmed playlist/channel group.
#[tauri::command]
pub fn list_playlist_groups(jobs: State<Arc<ExtractJobManager>>) -> Vec<PlaylistGroupInfo> {
    jobs.list_groups()
}

/// Kills an extract job's live subprocess (if any) and marks it canceled.
#[tauri::command]
pub fn cancel_extract_job(id: String, jobs: State<Arc<ExtractJobManager>>) -> Result<(), String> {
    jobs.cancel(&id);
    Ok(())
}

/// Re-probes a failed extract job from scratch, using its originally
/// captured source URL/headers.
#[tauri::command]
pub fn retry_extract_job(id: String, jobs: State<Arc<ExtractJobManager>>) -> Result<(), String> {
    jobs.retry(&id)
}

/// Removes a terminal-status (`Completed`/`Failed`/`Canceled`) extract job
/// from the tracked jobs list and drops its cached extraction data. Errors
/// (removing nothing) for a job that's missing or still live.
#[tauri::command]
pub fn remove_extract_job(id: String, jobs: State<Arc<ExtractJobManager>>) -> Result<(), String> {
    jobs.remove(&id)
}

/// Removes an extract job *and*, if it is `Completed`, deletes its
/// finished file from disk. The frontend only calls this after the user
/// has explicitly confirmed the deletion -- mirrors
/// `remove_download_and_delete_file` for ordinary downloads.
#[tauri::command]
pub fn remove_extract_job_and_delete_file(
    id: String,
    jobs: State<Arc<ExtractJobManager>>,
) -> Result<(), String> {
    jobs.remove_and_delete_file(&id)
}

/// Cancels every member of a playlist/channel group, in one call.
#[tauri::command]
pub fn cancel_playlist_group(id: String, jobs: State<Arc<ExtractJobManager>>) -> Result<(), String> {
    jobs.cancel_group(&id);
    Ok(())
}

/// Removes every terminal-status member of a playlist/channel group, in
/// one call. A member still live is left alone.
#[tauri::command]
pub fn remove_playlist_group(id: String, jobs: State<Arc<ExtractJobManager>>) -> Result<(), String> {
    jobs.remove_group(&id)
}

/// Same as `remove_playlist_group`, but each removed member that's
/// `Completed` also has its finished file deleted from disk.
#[tauri::command]
pub fn remove_playlist_group_and_delete_files(
    id: String,
    jobs: State<Arc<ExtractJobManager>>,
) -> Result<(), String> {
    jobs.remove_group_and_delete_files(&id)
}

/// Unconditionally re-fetches and overwrites `yt-dlp.exe`.
#[tauri::command]
pub async fn check_ytdlp_update(binaries: State<'_, Arc<BinaryManager>>) -> Result<String, String> {
    binaries
        .update_ytdlp()
        .await
        .map(|_| "yt-dlp updated to the latest version.".to_string())
        .map_err(|e| e.to_string())
}

/// Records that `url` finished downloading to `dest_path` -- called from
/// the frontend's own status-polling loop the moment a download/extract
/// job it's tracking reaches `Completed`.
#[tauri::command]
pub fn record_download_history(
    url: String,
    dest_path: String,
    history: State<Arc<DownloadHistory>>,
) {
    history.record(url, dest_path);
}

/// Returns the previously-downloaded file's path only if history has an
/// entry for `url` AND that file still exists on disk -- a file deleted
/// since (by the user, or by `remove_..._and_delete_file`) must never be
/// offered as "still there". Backs the addbar's "you already downloaded
/// this" duplicate-link warning.
#[tauri::command]
pub fn check_download_history(url: String, history: State<Arc<DownloadHistory>>) -> Option<String> {
    history
        .lookup(&url)
        .filter(loadout::history::still_exists)
        .map(|entry| entry.dest_path)
}

/// GitHub's API returns 403 on any request without a `User-Agent`
/// header -- same constraint `BinaryManager`'s own GitHub calls have
/// (`src-tauri/src/extract/binaries.rs`), just a separate constant since
/// this is a different client for a different purpose.
const UPDATE_CHECK_USER_AGENT: &str = "loadout-update-checker";

const GITHUB_API_BASE: &str = "https://api.github.com";

const UPDATE_CHECK_TIMEOUT: Duration = Duration::from_secs(6);

/// What a newer release's banner needs: the bare version string (no
/// leading "v") and the release's own GitHub page to link to.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct UpdateInfo {
    pub version: String,
    pub url: String,
}

/// The subset of GitHub's release JSON this feature actually reads.
#[derive(Deserialize)]
struct GhRelease {
    tag_name: String,
    html_url: String,
}

/// Core of `check_for_update`, parameterized by `api_base` so tests can
/// point it at a stubbed server instead of the real GitHub API (same
/// pattern as `BinaryManager::new_with_endpoints`). Never returns an
/// error -- any failure (network, non-success status, malformed JSON,
/// unparseable version) collapses to `None`.
async fn check_for_update_against(client: &reqwest::Client, api_base: &str, current_version: &str) -> Option<UpdateInfo> {
    let url = format!("{api_base}/repos/naufalalief/loadout-download-manager/releases/latest");
    let response = client
        .get(&url)
        .header(USER_AGENT, UPDATE_CHECK_USER_AGENT)
        .timeout(UPDATE_CHECK_TIMEOUT)
        .send()
        .await
        .ok()?;
    let body = response.text().await.ok()?;
    let release: GhRelease = serde_json::from_str(&body).ok()?;
    let candidate = release.tag_name.strip_prefix('v').unwrap_or(&release.tag_name);
    if is_newer(candidate, current_version) {
        Some(UpdateInfo {
            version: candidate.to_string(),
            url: release.html_url,
        })
    } else {
        None
    }
}

/// Silently checks whether a newer release than this build exists on
/// GitHub, for the frontend's startup "update available" banner. Never
/// errors; `None` covers both "already up to date" and "couldn't check".
#[tauri::command]
pub async fn check_for_update() -> Option<UpdateInfo> {
    let client = reqwest::Client::new();
    check_for_update_against(&client, GITHUB_API_BASE, env!("CARGO_PKG_VERSION")).await
}

/// Opens `url` in the system's default browser -- backs the update
/// banner's "View release" button. Distinct from
/// `open_path_in_default_app`, which calls `Opener::open_path` (for
/// filesystem paths, not URLs).
#[tauri::command]
pub fn open_url(app: tauri::AppHandle, url: String) -> Result<(), String> {
    app.opener().open_url(url, None::<&str>).map_err(|e| e.to_string())
}

/// Parses a semver-ish tag/version string (an optional leading `v`,
/// then exactly three dot-separated numeric components) into a
/// comparable tuple. Anything else -- too few/many components, a
/// non-numeric component, trailing pre-release/build metadata -- returns
/// `None` rather than guessing.
fn parse_semver(s: &str) -> Option<(u32, u32, u32)> {
    let s = s.strip_prefix('v').unwrap_or(s);
    let mut parts = s.split('.');
    let major = parts.next()?.parse().ok()?;
    let minor = parts.next()?.parse().ok()?;
    let patch = parts.next()?.parse().ok()?;
    if parts.next().is_some() {
        return None;
    }
    Some((major, minor, patch))
}

/// Whether `candidate` (as fetched from GitHub, e.g. `"v1.3.0"`) is a
/// strictly newer version than `current` (this build's own
/// `CARGO_PKG_VERSION`, no leading `v`). An unparseable `candidate` is
/// never treated as newer -- see this task's Review Focus on unexpected
/// tag formats.
fn is_newer(candidate: &str, current: &str) -> bool {
    match (parse_semver(candidate), parse_semver(current)) {
        (Some(candidate), Some(current)) => candidate > current,
        _ => false,
    }
}

#[cfg(test)]
mod update_check_tests {
    use super::*;
    use wiremock::matchers::{method, path};
    use wiremock::{Mock, MockServer, ResponseTemplate};

    #[tokio::test]
    async fn check_for_update_returns_info_when_newer_release_exists() {
        let server = MockServer::start().await;
        Mock::given(method("GET"))
            .and(path("/repos/naufalalief/loadout-download-manager/releases/latest"))
            .respond_with(ResponseTemplate::new(200).set_body_json(serde_json::json!({
                "tag_name": "v9.9.9",
                "html_url": "https://github.com/naufalalief/loadout-download-manager/releases/tag/v9.9.9"
            })))
            .mount(&server)
            .await;

        let client = reqwest::Client::new();
        let result = check_for_update_against(&client, &server.uri(), "1.2.0").await;

        assert_eq!(
            result,
            Some(UpdateInfo {
                version: "9.9.9".to_string(),
                url: "https://github.com/naufalalief/loadout-download-manager/releases/tag/v9.9.9".to_string(),
            })
        );
    }

    #[tokio::test]
    async fn check_for_update_returns_none_when_already_up_to_date() {
        let server = MockServer::start().await;
        Mock::given(method("GET"))
            .and(path("/repos/naufalalief/loadout-download-manager/releases/latest"))
            .respond_with(ResponseTemplate::new(200).set_body_json(serde_json::json!({
                "tag_name": "v1.2.0",
                "html_url": "https://example.invalid/whatever"
            })))
            .mount(&server)
            .await;

        let client = reqwest::Client::new();
        let result = check_for_update_against(&client, &server.uri(), "1.2.0").await;

        assert_eq!(result, None);
    }

    #[tokio::test]
    async fn check_for_update_returns_none_on_server_error() {
        let server = MockServer::start().await;
        Mock::given(method("GET"))
            .and(path("/repos/naufalalief/loadout-download-manager/releases/latest"))
            .respond_with(ResponseTemplate::new(500))
            .mount(&server)
            .await;

        let client = reqwest::Client::new();
        let result = check_for_update_against(&client, &server.uri(), "1.2.0").await;

        assert_eq!(result, None);
    }

    #[tokio::test]
    async fn check_for_update_returns_none_on_malformed_json() {
        let server = MockServer::start().await;
        Mock::given(method("GET"))
            .and(path("/repos/naufalalief/loadout-download-manager/releases/latest"))
            .respond_with(ResponseTemplate::new(200).set_body_string("not json"))
            .mount(&server)
            .await;

        let client = reqwest::Client::new();
        let result = check_for_update_against(&client, &server.uri(), "1.2.0").await;

        assert_eq!(result, None);
    }

    #[test]
    fn is_newer_true_for_higher_patch() {
        assert!(is_newer("1.2.1", "1.2.0"));
    }

    #[test]
    fn is_newer_false_for_equal_version() {
        assert!(!is_newer("1.2.0", "1.2.0"));
    }

    #[test]
    fn is_newer_false_for_lower_version() {
        assert!(!is_newer("1.1.9", "1.2.0"));
    }

    #[test]
    fn is_newer_strips_leading_v_on_candidate() {
        assert!(is_newer("v1.3.0", "1.2.0"));
    }

    #[test]
    fn is_newer_false_for_unparseable_candidate() {
        assert!(!is_newer("nightly", "1.2.0"));
    }
}
