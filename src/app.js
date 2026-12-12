// Frontend for the download queue: polls `list_downloads`/`list_extract_jobs`
// and renders them as table rows, plus the always-visible add-link bar and
// the Settings / Browser setup pages. Plain JS, no framework, no build step
// -- `window.__TAURI__` is exposed because `withGlobalTauri` is enabled in
// `tauri.conf.json`.

import { appIcon, selectModeIcon, settingsIcon } from "./icons.js";

const { invoke } = window.__TAURI__.core;

const POLL_INTERVAL_MS = 1000;

const queueListEl = document.getElementById("queue-list");
const emptyStateEl = document.getElementById("empty-state");

const shedBtn = document.getElementById("shedbtn");
const shedIconEl = document.getElementById("shedbtn-icon");
const selectModeIconEl = document.getElementById("selectmodebtn-icon");
const addbarIconEl = document.getElementById("addbar-icon");
const emptyStateIconEl = document.getElementById("empty-state-icon");
const statusTasksEl = document.getElementById("status-tasks");
const statusWorkingEl = document.getElementById("status-working");

const addFormEl = document.getElementById("add-form");
const addUrlEl = document.getElementById("add-url");
const addErrorEl = document.getElementById("add-error");

const filterStatusGroupEl = document.getElementById("filter-status");
const emptyStateTitleEl = document.getElementById("empty-state-title");
const emptyStateSubEl = document.getElementById("empty-state-sub");

const theadEl = document.getElementById("thead");
const selectAllCheckboxEl = document.getElementById("select-all-checkbox");
const sortHeaderNameEl = document.getElementById("sort-name");
const sortHeaderStatusEl = document.getElementById("sort-status");
const sortHeaderDateEl = document.getElementById("sort-date");
const sortArrowNameEl = document.getElementById("sort-arrow-name");
const sortArrowStatusEl = document.getElementById("sort-arrow-status");
const sortArrowDateEl = document.getElementById("sort-arrow-date");

const settingsDownloadDirEl = document.getElementById("settings-download-dir");
const settingsBrowseDownloadDirEl = document.getElementById("settings-browse-download-dir");
const settingsMaxConcurrentEl = document.getElementById("settings-max-concurrent");
const settingsSpeedLimitEl = document.getElementById("settings-speed-limit");
const settingStartChimeEl = document.getElementById("setting-start-chime");
const settingDownloadChimeEl = document.getElementById("setting-download-chime");
const settingAutoRetryEl = document.getElementById("setting-auto-retry");
const settingShowNotificationsEl = document.getElementById("setting-show-notifications");
const settingStartAtLoginEl = document.getElementById("setting-start-at-login");
const settingsErrorEl = document.getElementById("settings-error");
const checkYtdlpUpdateBtn = document.getElementById("check-ytdlp-update-btn");
const ytdlpUpdateStatusEl = document.getElementById("ytdlp-update-status");
const allowNewPairingBtn = document.getElementById("allow-new-pairing-btn");
const allowPairingStatusEl = document.getElementById("allow-pairing-status");
const pairedProfilesListEl = document.getElementById("paired-profiles-list");
const pairedProfilesEmptyEl = document.getElementById("paired-profiles-empty");
const pairedProfilesDotEl = document.getElementById("paired-profiles-dot");
const pairedProfilesCountEl = document.getElementById("paired-profiles-count");

const updateBannerEl = document.getElementById("update-banner");
const updateBannerTextEl = document.getElementById("update-banner-text");
const updateBannerViewEl = document.getElementById("update-banner-view");
const updateBannerDismissEl = document.getElementById("update-banner-dismiss");

const browserSetupBtn = document.getElementById("browser-setup-btn");
const browserSetupErrorEl = document.getElementById("browser-setup-error");
const setupOpenPageBtn = document.getElementById("setup-open-page-btn");
const setupPageStatusEl = document.getElementById("setup-page-status");
const setupOpenFolderBtn = document.getElementById("setup-open-folder-btn");

// The three full-window pages. Exactly one is visible at a time; the
// statusbar sits outside all three and is always shown.
const ledgerPageEl = document.getElementById("ledger-page");
const settingsPageEl = document.getElementById("settings-page");
const browserSetupPageEl = document.getElementById("browser-setup-page");
const PAGES = [ledgerPageEl, settingsPageEl, browserSetupPageEl];
function showPage(page) {
  for (const p of PAGES) p.classList.toggle("hidden", p !== page);
}

// Icons are plain stroke-based SVG markup (icons.js exports each icon's
// inner <svg> markup as a string). The stroke presentation attributes are
// set here on the target <svg> itself -- no stylesheet rule supplies them --
// so the icon's color comes from the element's own CSS `color`.
function renderIconInto(svgEl, markup) {
  svgEl.setAttribute("fill", "none");
  svgEl.setAttribute("stroke", "currentColor");
  svgEl.setAttribute("stroke-width", "1.6");
  svgEl.setAttribute("stroke-linecap", "round");
  svgEl.setAttribute("stroke-linejoin", "round");
  svgEl.innerHTML = markup;
}

function formatBytes(bytes) {
  if (bytes == null) return "?";
  const units = ["B", "KB", "MB", "GB", "TB"];
  let value = bytes;
  let unitIndex = 0;
  while (value >= 1024 && unitIndex < units.length - 1) {
    value /= 1024;
    unitIndex += 1;
  }
  const precision = unitIndex === 0 ? 0 : 1;
  return `${value.toFixed(precision)} ${units[unitIndex]}`;
}

// `h:mm:ss` (or `m:ss` under an hour) for a playlist entry's duration, shown
// next to its title in `makePlaylistPicker`'s checklist. `null` (duration
// not reported by yt-dlp's flat-playlist probe) shows nothing at all --
// callers skip appending this rather than render an empty/placeholder span.
function formatDuration(seconds) {
  if (seconds == null) return null;
  const total = Math.round(seconds);
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const secs = total % 60;
  const paddedSecs = String(secs).padStart(2, "0");
  if (hours > 0) return `${hours}:${String(minutes).padStart(2, "0")}:${paddedSecs}`;
  return `${minutes}:${paddedSecs}`;
}

function progressPercent(download) {
  if (!download.total_bytes) return null;
  const pct = (download.downloaded_bytes / download.total_bytes) * 100;
  return Math.max(0, Math.min(100, pct));
}

/**
 * Live transfer speed for a row, in bytes/sec, estimated from the byte
 * delta between this call and the last one for this same row. The
 * `list_downloads` response carries no speed number -- `downloaded_bytes`
 * is the only thing the backend tracks -- so this is the only source for
 * the statusbar's combined speed and the progress cell's tooltip.
 *
 * `els` is the row's persistent per-id cache (`rowsById`), so the
 * previous sample survives across polls. Returns `null` when `active` is
 * false (nothing to measure a rate for) or on a row's very first active
 * sample (no earlier point yet to diff against) -- both cases clear the
 * stored sample too, so a row that stops and later restarts (retry,
 * resume) doesn't compute a speed from a stale pre-restart byte count.
 */
function liveSpeedBytesPerSec(els, downloadedBytes, active) {
  if (!active || downloadedBytes == null) {
    els.speedPrevBytes = null;
    els.speedPrevTime = null;
    els.speedLast = null;
    return null;
  }

  const now = Date.now();
  if (els.speedPrevTime != null) {
    const deltaSeconds = (now - els.speedPrevTime) / 1000;
    // A delta of 0 (two updates landing in the same millisecond) would
    // divide by zero -- keep whatever rate is already on record instead.
    if (deltaSeconds > 0) {
      const deltaBytes = Math.max(0, downloadedBytes - els.speedPrevBytes);
      els.speedLast = deltaBytes / deltaSeconds;
    }
  }

  els.speedPrevBytes = downloadedBytes;
  els.speedPrevTime = now;
  return els.speedLast ?? null;
}

/**
 * `<downloaded> of <total>` (or just `<downloaded>` when the total isn't
 * known yet), plus a ` -- <speed>/s` suffix whenever a live speed is
 * available. Shown as the progress cell's hover tooltip.
 */
function sizeAndSpeedText(downloadedBytes, totalBytes, speedBytesPerSec) {
  const sizeText =
    totalBytes != null
      ? `${formatBytes(downloadedBytes)} of ${formatBytes(totalBytes)}`
      : formatBytes(downloadedBytes);
  return speedBytesPerSec != null ? `${sizeText} — ${formatBytes(speedBytesPerSec)}/s` : sizeText;
}

// The table's Size column: the total once it's known, else whatever has
// been downloaded so far, else a dash (nothing known yet -- a pending row).
function sizeCellText(item) {
  if (item.total_bytes != null) return formatBytes(item.total_bytes);
  if (item.downloaded_bytes) return formatBytes(item.downloaded_bytes);
  return "—";
}

// The table's Added column. `created_at` is Unix seconds; a missing/0 value
// (entries saved before `created_at` existed) shows a dash.
function formatDateAdded(createdAtUnixSeconds) {
  if (!createdAtUnixSeconds) return "—";
  const date = new Date(createdAtUnixSeconds * 1000);
  const now = new Date();
  if (date.toDateString() === now.toDateString()) return "Today";
  // `en-GB` forces day-month-year order ("3 Dec 2026") regardless of the
  // system's own locale -- the year matters here since two entries a year
  // apart can otherwise land on the same day-and-month.
  return date.toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric" });
}

// Leading icon for the Status cell -- only these three statuses get one.
function statusIconMarkup(status) {
  if (status === "Completed") return '<svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M20 6L9 17l-5-5"/></svg>';
  if (status === "Failed") return '<svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="12" cy="12" r="9"/><path d="M12 8v5M12 16h.01"/></svg>';
  if (status === "Paused") return '<svg width="11" height="11" viewBox="0 0 24 24" fill="currentColor"><rect x="7" y="5" width="3" height="14" rx="0.5"/><rect x="14" y="5" width="3" height="14" rx="0.5"/></svg>';
  return "";
}

// Trailing chevron on an AwaitingFormatChoice row's clickable Status cell
// (rotated by CSS while that row's unfold is open).
const CHOOSE_CHEVRON_MARKUP =
  '<svg width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><path d="M6 9l6 6 6-6"/></svg>';

// Small stroke icons for the unfold's `.uf-opt` entries.
const UF_ICONS = {
  open: '<path d="M14 3h7v7"/><path d="M10 14L21 3"/><path d="M21 14v5a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5"/>',
  folder: '<path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/>',
  link: '<path d="M10 13a5 5 0 0 0 7 0l3-3a5 5 0 0 0-7-7l-1 1"/><path d="M14 11a5 5 0 0 0-7 0l-3 3a5 5 0 0 0 7 7l1-1"/>',
  pause: '<path d="M9 5v14M15 5v14"/>',
  resume: '<path d="M7 4l12 8-12 8z"/>',
  retry: '<path d="M3 12a9 9 0 1 0 3-6.7"/><path d="M3 4v5h5"/>',
  cancel: '<path d="M6 6l12 12M18 6L6 18"/>',
  remove: '<path d="M4 7h16"/><path d="M10 11v6M14 11v6"/><path d="M6 7l1 13h10l1-13"/><path d="M9 7V4h6v3"/>',
  speed: '<path d="M12 14l4-4"/><path d="M4 18a9 9 0 1 1 16 0"/>',
};

function ufIconMarkup(name) {
  return `<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">${UF_ICONS[name] ?? ""}</svg>`;
}

// Extract-job statuses that keep a live subprocess around and so can be
// canceled; `Failed` is the only one that can be retried.
const EXTRACT_CANCELABLE_STATUSES = ["Probing", "AwaitingFormatChoice", "Downloading"];

// Extract-job statuses the backend's `remove_extract_job` command accepts
// (mirrors `ExtractJobManager::remove`'s terminal-status check).
const EXTRACT_TERMINAL_STATUSES = ["Completed", "Failed", "Canceled"];

// Statuses (shared by downloads and extract jobs -- the strings happen to
// match exactly) that mean no further transfer will ever happen for this
// row.
const TERMINAL_STATUSES = ["Completed", "Failed", "Canceled"];

// The queue list's filter tab row (see
// buildFilterGroup/statusBucketFor/matchesFilters below). Defaults to
// "All" and is never persisted across restarts.
const STATUS_FILTER_TABS = ["All", "Downloading", "Completed", "Failed"];
let statusFilter = "All";

// A item's status bucket for the status filter tabs -- `null` for
// `Canceled` (and anything else not covered), so a Canceled row matches
// only the "All" tab, never "Downloading"/"Completed"/"Failed". A group's
// bucket reuses `groupStatusSummary`'s own rule (defined further down)
// rather than reinventing it, so this never drifts from what the group's
// own status cell already shows.
function statusBucketFor(item) {
  if (item.kind === "group") {
    const summary = groupStatusSummary(item);
    if (summary.label === "Downloading") return "Downloading";
    return summary.isError ? "Failed" : "Completed";
  }
  const terminal = item.kind === "extract" ? EXTRACT_TERMINAL_STATUSES : TERMINAL_STATUSES;
  if (!terminal.includes(item.status)) return "Downloading";
  if (item.status === "Completed") return "Completed";
  if (item.status === "Failed") return "Failed";
  return null; // Canceled
}

function matchesFilters(item) {
  return statusFilter === "All" || statusBucketFor(item) === statusFilter;
}

// Populates a .filtergroup with one .filtertab button per label, wiring
// each click to update the filter variable (via setCurrent), refresh
// every button's .active class, and re-render from the already-cached
// backend lists (no need to re-fetch just to change what's visible).
function buildFilterGroup(containerEl, tabs, getCurrent, setCurrent) {
  const buttons = tabs.map((label) => {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "filtertab";
    btn.textContent = label;
    btn.classList.toggle("active", label === getCurrent());
    btn.addEventListener("click", () => {
      setCurrent(label);
      for (const sibling of containerEl.children) {
        sibling.classList.toggle("active", sibling.textContent === label);
      }
      renderFromCache();
    });
    return btn;
  });
  containerEl.append(...buttons);
}

// Parses a speed-limit input's value into what the backend expects:
// `null` for "no limit" (empty, 0, or anything non-numeric), else a
// positive integer number of bytes/sec. 0 deliberately means "no limit",
// never "stall forever".
//
// The value must be *entirely* digits -- `parseInt` alone silently parses
// a leading numeric prefix and ignores the rest (e.g. "2MB" -> 2,
// "1,000,000" -> 1), which would turn a typo'd limit into a near-zero
// throttle instead of being rejected. A non-digit value is treated as
// invalid the same way genuinely empty input is: no limit.
function parseSpeedLimit(raw) {
  const trimmed = String(raw ?? "").trim();
  if (trimmed === "") return null;
  if (!/^\d+$/.test(trimmed)) return null;
  const value = parseInt(trimmed, 10);
  if (!Number.isFinite(value) || value <= 0) return null;
  return value;
}

// Status -> Status-cell word. Exact words, not open to rephrasing. (Colors
// come from the CSS -- `.c-status`, `.c-status.failed` -- not from here.)
const DOWNLOAD_BADGE = {
  Downloading: "Downloading",
  Paused: "Paused",
  Queued: "Queued",
  Completed: "Completed",
  Failed: "Failed",
  Canceled: "Canceled",
};
const EXTRACT_BADGE = {
  Probing: "Fetching info",
  Downloading: "Downloading",
  AwaitingPlaylistSelection: "Choose videos",
  AwaitingFormatChoice: "Choose a quality",
  Completed: "Completed",
  Failed: "Failed",
  Canceled: "Canceled",
};

// Rows are kept alive across polls, keyed by `rowIdFor`'s id, and only
// their contents are updated in place. Rebuilding the whole list every poll
// could destroy a button between mousedown and mouseup and silently lose
// the click, and would wipe a half-typed speed limit.
const rowsById = new Map();

// Last known status per row, keyed by `rowIdFor`'s id -- independent of
// `rowsById`/the DOM so `handleStatusTransition` (chimes, desktop
// notifications, history writes, auto-retry) still sees every status
// transition while the window is hidden in the tray, when the DOM rows
// themselves are never created (see `refreshList` below).
const lastStatusByRowId = new Map();

// Bulk-removal "Select" mode: off by default so the ledger stays as
// uncluttered as it is today, and entered only via the addbar's
// `#selectmodebtn` toggle. `selectedIds` holds `rowIdFor`'s ids, the same
// keys `rowsById` uses.
let selectionMode = false;
const selectedIds = new Set();

function updateSelectionCount() {
  const countEl = document.getElementById("selection-count");
  countEl.textContent = `${selectedIds.size} selected`;
  document.getElementById("selection-remove-btn").disabled = selectedIds.size === 0;
  updateSelectAllCheckbox();
}

// Reflects the current selection onto the thead's own checkbox: checked
// when every removable row is selected, indeterminate when only some are,
// unchecked (and disabled -- nothing to select) when none are removable.
// A no-op while selection mode is off, since the checkbox stays hidden.
function updateSelectAllCheckbox() {
  if (!selectionMode) return;
  const removableEls = Array.from(rowsById.values()).filter((els) => {
    const item = els.currentItem;
    return (
      els.row.isConnected &&
      item != null &&
      (item.kind === "extract" ? EXTRACT_TERMINAL_STATUSES : TERMINAL_STATUSES).includes(item.status)
    );
  });
  if (removableEls.length === 0) {
    selectAllCheckboxEl.checked = false;
    selectAllCheckboxEl.indeterminate = false;
    selectAllCheckboxEl.disabled = true;
    return;
  }
  selectAllCheckboxEl.disabled = false;
  const selectedCount = removableEls.filter((els) => selectedIds.has(els.rowId)).length;
  selectAllCheckboxEl.checked = selectedCount === removableEls.length;
  selectAllCheckboxEl.indeterminate = selectedCount > 0 && selectedCount < removableEls.length;
}

function setSelectionMode(on) {
  selectionMode = on;
  selectedIds.clear();
  for (const els of rowsById.values()) {
    els.row.classList.toggle("selecting", on);
    els.checkbox.checked = false;
  }
  theadEl.classList.toggle("selecting", on);
  document.getElementById("selection-bar").classList.toggle("hidden", !on);
  document.getElementById("statusbar").classList.toggle("hidden", on);
  updateSelectionCount();
}

document.getElementById("selectmodebtn").addEventListener("click", () => setSelectionMode(!selectionMode));

// Checks/unchecks every currently removable, currently visible row to
// match the thead checkbox's own new state -- mirrors
// `selection-remove-btn`'s own terminal-status filtering, so a row that
// can't be removed one at a time can't be mass-selected by "select all"
// either, and a row hidden by the status filter can't be swept up by a
// tab the user isn't even looking at.
selectAllCheckboxEl.addEventListener("change", () => {
  const checked = selectAllCheckboxEl.checked;
  for (const els of rowsById.values()) {
    if (!els.row.isConnected) continue;
    const item = els.currentItem;
    const removable =
      item != null && (item.kind === "extract" ? EXTRACT_TERMINAL_STATUSES : TERMINAL_STATUSES).includes(item.status);
    if (!removable) continue;
    els.checkbox.checked = checked;
    if (checked) selectedIds.add(els.rowId);
    else selectedIds.delete(els.rowId);
  }
  updateSelectionCount();
});

sortHeaderNameEl.addEventListener("click", () => setSortColumn("name"));
sortHeaderStatusEl.addEventListener("click", () => setSortColumn("status"));
sortHeaderDateEl.addEventListener("click", () => setSortColumn("date"));

// Removes every checked item in one action. Deliberately does not call
// the existing single-item `removeItem()` (which prompts per item) --
// asks once for the whole batch instead, then calls the same four
// existing remove commands directly.
document.getElementById("selection-remove-btn").addEventListener("click", async () => {
  const items = Array.from(selectedIds)
    .map((rowId) => rowsById.get(rowId)?.currentItem)
    .filter(Boolean)
    // Second line of defense alongside the disabled checkbox in
    // `updateRow` -- a row can't reach here unless it's terminal.
    .filter((item) =>
      (item.kind === "extract" ? EXTRACT_TERMINAL_STATUSES : TERMINAL_STATUSES).includes(item.status),
    );
  if (!items.length) return;

  const anyCompleted = items.some((item) => item.status === "Completed");
  let deleteFiles = false;
  if (anyCompleted) {
    deleteFiles = await confirmModal({
      message: `Delete the downloaded file(s) too? (${items.length} item${items.length === 1 ? "" : "s"} selected)`,
      confirmLabel: "Delete files",
      cancelLabel: "Keep files",
      danger: true,
    });
    // Dismissing without picking a button must abort the whole bulk
    // removal, not fall through as if "Keep files" had been chosen.
    if (deleteFiles === null) return;
  }

  for (const item of items) {
    const isExtract = item.kind === "extract";
    const removeCmd = deleteFiles && item.status === "Completed"
      ? (isExtract ? "remove_extract_job_and_delete_file" : "remove_download_and_delete_file")
      : (isExtract ? "remove_extract_job" : "remove_download");
    try {
      await invoke(removeCmd, { id: item.id });
    } catch (err) {
      console.error(`${removeCmd} failed for ${item.id}:`, err);
    }
  }
  setSelectionMode(false);
  await refreshList();
});

document.getElementById("selection-cancel-btn").addEventListener("click", () => setSelectionMode(false));

// Extract-job rows are kept in `rowsById` alongside HTTP download rows,
// keyed by this prefixed id so a yt-dlp job's uuid can never collide with
// an HTTP download's. A confirmed playlist/channel group gets its own
// `g:` prefix for the same reason -- its id is a `PlaylistGroupInfo.id`,
// which lives in its own namespace from both download and extract-job ids.
function rowIdFor(item) {
  return item.kind === "group" ? `g:${item.id}` : item.kind === "extract" ? `x:${item.id}` : item.id;
}

function makeCell(className) {
  const el = document.createElement("span");
  el.className = className;
  return el;
}

function createRow(item) {
  const rowId = rowIdFor(item);

  const row = document.createElement("div");
  row.className = "trow";
  // Keeps a row created while selection mode is already active (e.g. a
  // new item arriving mid-selection) in sync with the current mode,
  // instead of only rows that existed when `setSelectionMode` last ran.
  row.classList.toggle("selecting", selectionMode);
  // Focusable so a keyboard user can Tab onto the row itself and reveal
  // `.acts` via `:focus-within` (below) -- without this, `.acts`'s buttons
  // stay `display:none` until hovered, and a `display:none` element can
  // never receive focus in the first place, so Tab would otherwise skip
  // straight over every row's actions.
  row.tabIndex = 0;

  const cSelect = makeCell("c-select");
  const checkbox = document.createElement("input");
  checkbox.type = "checkbox";
  cSelect.appendChild(checkbox);
  const cName = makeCell("c-name");
  const cProgress = makeCell("c-progress");
  const cSize = makeCell("c-size");
  const cStatus = makeCell("c-status");
  const cDate = makeCell("c-date");
  // Hover-only action links (CSS swaps `.acts` in for `.c-status` on hover
  // or keyboard focus -- see `.trow:focus-within` in styles.css). Must sit
  // immediately after `cStatus` in DOM order (both are 84px, flex-shrink:
  // 0) so hiding one and showing the other fills the exact same slot --
  // placed after `cDate` instead, hiding `.c-status` would shift `cDate`
  // left into status's slot and `acts` into date's old slot.
  const acts = makeCell("acts");
  row.append(cSelect, cName, cProgress, cSize, cStatus, acts, cDate);

  // The row's one accordion panel -- right-click menu and the per-download
  // speed-limit form both render into this (see `openUnfold`/
  // `buildUnfoldContent`). Kept out of the DOM while closed (so closed
  // unfolds never count as `.tbody` children for the zebra striping) and
  // inserted directly after `row` when opened (`.trow.open + .unfold`).
  const unfold = document.createElement("div");
  unfold.className = "unfold hidden";

  const els = {
    rowId,
    row,
    checkbox,
    cName,
    cProgress,
    cSize,
    cStatus,
    cDate,
    acts,
    unfold,
    actionsKey: null,
    statusKey: null,
    currentItem: null,
  };

  checkbox.addEventListener("click", (event) => event.stopPropagation());
  checkbox.addEventListener("change", () => {
    if (checkbox.checked) selectedIds.add(els.rowId); else selectedIds.delete(els.rowId);
    updateSelectionCount();
  });

  // Right-click opens the row's unfold (FDM/IDM-style), double-click a
  // finished row to open its file directly -- both read `els.currentItem`
  // at the moment of the event (kept fresh every poll by `updateRow`), not
  // whatever `item` this row happened to be created with.
  row.addEventListener("contextmenu", (event) => {
    event.preventDefault();
    event.stopPropagation();
    const current = els.currentItem;
    if (!current) return;
    const content = buildUnfoldContent(current);
    if (!content.length) return;
    openUnfold(rowId, content);
  });
  row.addEventListener("dblclick", () => {
    const current = els.currentItem;
    if (!current || current.status !== "Completed") return;
    const path = current.kind === "extract" ? current.final_path : current.dest_path;
    if (!path) return;
    invoke("open_path_in_default_app", { path }).catch((err) =>
      console.error("open_path_in_default_app failed:", err),
    );
  });

  return els;
}

// `window.confirm()`/`alert()`/`prompt()` never actually show anything in
// this app's webview -- confirmed live: clicking an action that called
// `window.confirm()` deleted a file immediately, with no dialog ever
// appearing, meaning it silently resolved as if the user had clicked OK.
// Every yes/no prompt needs this instead: a real in-app modal (backdrop +
// box, styled like the rest of the app), resolving `true`/`false` for
// "confirm" vs. "cancel" (Escape and the backdrop both count as cancel).
function confirmModal({ message, confirmLabel = "OK", cancelLabel = "Cancel", danger = false }) {
  return new Promise((resolve) => {
    const backdrop = document.createElement("div");
    backdrop.className = "modal-backdrop";

    const box = document.createElement("div");
    box.className = "modal-box";

    const msg = document.createElement("div");
    msg.className = "modal-msg";
    msg.textContent = message;
    box.appendChild(msg);

    const actions = document.createElement("div");
    actions.className = "modal-actions";

    function finish(result) {
      document.removeEventListener("keydown", onKeydown);
      backdrop.remove();
      resolve(result);
    }
    // Dismissing without picking a button (Escape, or clicking the
    // backdrop) resolves `null` -- distinct from `false`, which is the
    // cancel BUTTON's own explicit choice. For a plain yes/no confirm
    // these mean the same thing to every caller (both are falsy), but a
    // caller whose cancel button has its own meaning beyond "abort" (e.g.
    // "Keep file", which still proceeds with a remove) needs to tell
    // "user explicitly chose that" apart from "user just closed the
    // dialog" -- see `removeItem` and the bulk-remove handler.
    function onKeydown(event) {
      if (event.key === "Escape") finish(null);
    }

    const cancelBtn = document.createElement("button");
    cancelBtn.type = "button";
    cancelBtn.className = "btn";
    cancelBtn.textContent = cancelLabel;
    cancelBtn.addEventListener("click", () => finish(false));

    const confirmBtn = document.createElement("button");
    confirmBtn.type = "button";
    confirmBtn.className = danger ? "btn danger" : "btn primary";
    confirmBtn.textContent = confirmLabel;
    confirmBtn.addEventListener("click", () => finish(true));

    actions.append(cancelBtn, confirmBtn);
    box.appendChild(actions);
    backdrop.appendChild(box);
    backdrop.addEventListener("click", (event) => {
      if (event.target === backdrop) finish(null);
    });

    document.body.appendChild(backdrop);
    document.addEventListener("keydown", onKeydown);
    confirmBtn.focus();
  });
}

// Removing a Completed entry asks whether to delete the finished file too;
// only an explicit "OK" deletes it. Every other status just removes the
// entry (the backend only ever cleans up its own partial files for those).
// Same choice for both kinds -- an extract job's finished file is just as
// permanently gone once deleted as an HTTP download's.
async function removeItem(item) {
  const isExtract = item.kind === "extract";
  const removeCmd = isExtract ? "remove_extract_job" : "remove_download";
  const removeAndDeleteCmd = isExtract ? "remove_extract_job_and_delete_file" : "remove_download_and_delete_file";

  if (item.status === "Completed") {
    const name = isExtract ? item.title || item.source_url : item.filename;
    const deleteFile = await confirmModal({
      message: `Delete the downloaded file "${name}" too?`,
      confirmLabel: "Delete file",
      cancelLabel: "Keep file",
      danger: true,
    });
    // Dismissing without picking a button (Escape/backdrop click) must
    // not remove anything -- only `null` means "the user backed out",
    // `false` is "Keep file" explicitly chosen, which still removes.
    if (deleteFile === null) return;
    if (deleteFile) {
      await invoke(removeAndDeleteCmd, { id: item.id });
      return;
    }
  }
  await invoke(removeCmd, { id: item.id });
}

// Same "delete the finished file(s) too?" confirm flow as `removeItem`
// (including its dismiss-must-abort fix), but for a whole playlist/channel
// group at once -- calls `remove_playlist_group`/
// `remove_playlist_group_and_delete_files` instead of the single-item
// commands. Only reachable once every member is terminal (see
// `actionsForGroup`/`buildGroupUnfoldContent`), same as a single item's own
// Remove.
async function removeGroup(group) {
  const anyCompleted = group.members.some((m) => m.status === "Completed");
  if (anyCompleted) {
    const deleteFiles = await confirmModal({
      message: `Delete the downloaded file(s) too? ("${group.title}")`,
      confirmLabel: "Delete files",
      cancelLabel: "Keep files",
      danger: true,
    });
    if (deleteFiles === null) return;
    if (deleteFiles) {
      await invoke("remove_playlist_group_and_delete_files", { id: group.id });
      return;
    }
  }
  await invoke("remove_playlist_group", { id: group.id });
}

function actionsFor(item) {
  if (item.kind === "group") return actionsForGroup(item);
  return item.kind === "extract" ? actionsForExtract(item) : actionsForDownload(item);
}

// Each entry is either `{ kind: "invoke", label, onClick, danger }` (an
// action link that calls `invoke` and refreshes -- see `makeActionLink`) or
// `{ kind: "unfold", label }` (only opens/closes this row's unfold, never
// calls `invoke` itself).
function actionsForDownload(download) {
  const id = download.id;
  const actions = [];
  if (download.status === "Downloading") {
    actions.push({ kind: "invoke", label: "Pause", onClick: () => invoke("pause_download", { id }) });
  }
  if (download.status === "Paused") {
    actions.push({ kind: "invoke", label: "Resume", onClick: () => invoke("resume_download", { id }) });
  }
  if (download.status === "Failed") {
    actions.push({ kind: "invoke", label: "Retry", onClick: () => invoke("retry_download", { id }) });
  }
  // The per-download speed limit is no longer a hover action -- it lives in
  // the row's unfold (see `buildUnfoldContent`, same `limitable` rule).
  if (["Queued", "Downloading", "Paused"].includes(download.status)) {
    actions.push({ kind: "invoke", label: "Cancel", onClick: () => invoke("cancel_download", { id }), danger: true });
  }
  // Gated to terminal statuses, same as extract jobs' Remove
  // (EXTRACT_TERMINAL_STATUSES) below.
  if (TERMINAL_STATUSES.includes(download.status)) {
    actions.push({
      kind: "invoke",
      label: "Remove",
      onClick: () => removeItem(download),
      danger: download.status === "Failed",
    });
  }
  return actions;
}

// Extract jobs only ever get Cancel (while a subprocess could still be
// running), Retry (once Failed), and Remove (once in any terminal status)
// -- never Pause/Resume (yt-dlp can't be paused mid-probe/download) and
// never a speed limit (no backend command exists for an extract job's
// speed). `AwaitingFormatChoice` additionally gets "Choose", which only
// opens this row's unfold on the quality picker: the Status cell's own
// click-to-choose affordance is hidden while the row is hovered (CSS swaps
// `.acts` in for `.c-status`), so this is the hover-time way to reach it.
function actionsForExtract(job) {
  const id = job.id;
  const actions = [];
  if (job.status === "AwaitingFormatChoice" || job.status === "AwaitingPlaylistSelection") {
    actions.push({ kind: "unfold", label: "Choose", primary: true });
  }
  if (EXTRACT_CANCELABLE_STATUSES.includes(job.status)) {
    actions.push({ kind: "invoke", label: "Cancel", onClick: () => invoke("cancel_extract_job", { id }), danger: true });
  }
  if (job.status === "Failed") {
    actions.push({ kind: "invoke", label: "Retry", onClick: () => invoke("retry_extract_job", { id }) });
  }
  if (EXTRACT_TERMINAL_STATUSES.includes(job.status)) {
    actions.push({ kind: "invoke", label: "Remove", onClick: () => removeItem(job) });
  }
  return actions;
}

// A group's hover actions: "Cancel all" while any member still has a live
// subprocess or is otherwise cancelable, "Remove" once every member is
// terminal (same terminality check `isTerminalItem` uses for a group).
// Never Retry -- a group itself doesn't fail, only individual members do,
// and those are retried from their own inline button in the unfold (see
// `makeGroupMemberRow`).
function actionsForGroup(group) {
  const actions = [];
  if (group.members.some((m) => EXTRACT_CANCELABLE_STATUSES.includes(m.status))) {
    actions.push({
      kind: "invoke",
      label: "Cancel all",
      onClick: () => invoke("cancel_playlist_group", { id: group.id }),
      danger: true,
    });
  }
  if (isTerminalItem(group)) {
    actions.push({ kind: "invoke", label: "Remove", onClick: () => removeGroup(group) });
  }
  return actions;
}

// One `.uf-opt` row: icon + label. Clicking it closes the unfold first, then
// runs `onClick` and (unless `skipRefresh`) refreshes the list.
function makeUnfoldOption(rowId, entry) {
  const opt = document.createElement("button");
  opt.type = "button";
  opt.className = entry.danger ? "uf-opt danger" : "uf-opt";
  opt.innerHTML = entry.icon ? ufIconMarkup(entry.icon) : "";
  const label = document.createElement("span");
  label.textContent = entry.label;
  opt.appendChild(label);
  opt.addEventListener("click", async () => {
    closeUnfold(rowId);
    try {
      await entry.onClick();
      if (!entry.skipRefresh) await refreshList();
    } catch (err) {
      console.error(`${entry.label} failed:`, err);
    }
  });
  return opt;
}

function makeUnfoldDivider() {
  const div = document.createElement("div");
  div.className = "uf-div";
  return div;
}

// Right-click content for a row, grouped with a `.uf-div` divider between
// each non-empty group: file actions (only once a real finished file
// exists), copying the original source link, the row's own status action
// (mirrors `actionsForDownload`/`actionsForExtract` above), then Remove. An
// empty group is never included, so there's never a leading/trailing/
// doubled divider. Returns an array of DOM elements.
function contextMenuItemsFor(item) {
  const isExtract = item.kind === "extract";
  const id = item.id;
  const rowId = rowIdFor(item);
  const groups = [];

  const filePath = isExtract ? item.final_path : item.dest_path;
  if (item.status === "Completed" && filePath) {
    groups.push([
      { label: "Open file", icon: "open", onClick: () => invoke("open_path_in_default_app", { path: filePath }) },
      { label: "Open file location", icon: "folder", onClick: () => invoke("reveal_path_in_file_manager", { path: filePath }) },
    ]);
  }

  const linkUrl = isExtract ? item.source_url : item.url;
  if (linkUrl) {
    groups.push([
      {
        label: "Copy download link",
        icon: "link",
        skipRefresh: true,
        onClick: () => navigator.clipboard.writeText(linkUrl),
      },
    ]);
  }

  const statusGroup = [];
  if (isExtract) {
    if (item.status === "Failed") {
      statusGroup.push({ label: "Retry", icon: "retry", onClick: () => invoke("retry_extract_job", { id }) });
    }
    if (EXTRACT_CANCELABLE_STATUSES.includes(item.status)) {
      statusGroup.push({ label: "Cancel", icon: "cancel", danger: true, onClick: () => invoke("cancel_extract_job", { id }) });
    }
  } else {
    if (item.status === "Downloading") {
      statusGroup.push({ label: "Pause", icon: "pause", onClick: () => invoke("pause_download", { id }) });
    }
    if (item.status === "Paused") {
      statusGroup.push({ label: "Resume", icon: "resume", onClick: () => invoke("resume_download", { id }) });
    }
    if (item.status === "Failed") {
      statusGroup.push({ label: "Retry", icon: "retry", onClick: () => invoke("retry_download", { id }) });
    }
    if (["Queued", "Downloading", "Paused"].includes(item.status)) {
      statusGroup.push({ label: "Cancel", icon: "cancel", danger: true, onClick: () => invoke("cancel_download", { id }) });
    }
  }
  if (statusGroup.length) groups.push(statusGroup);

  const terminal = isExtract
    ? EXTRACT_TERMINAL_STATUSES.includes(item.status)
    : TERMINAL_STATUSES.includes(item.status);
  if (terminal) {
    groups.push([
      {
        label: "Remove",
        icon: "remove",
        danger: item.status === "Failed",
        onClick: () => removeItem(item),
      },
    ]);
  }

  return groups.flatMap((group, groupIndex) => [
    ...(groupIndex > 0 ? [makeUnfoldDivider()] : []),
    ...group.map((entry) => makeUnfoldOption(rowId, entry)),
  ]);
}

// The unfold's first line on a Failed row: the raw error text (the Status
// cell itself only ever shows the plain word "Failed").
function makeErrorLine(text) {
  const line = document.createElement("div");
  line.className = "uf-error";
  line.innerHTML = statusIconMarkup("Failed");
  const span = document.createElement("span");
  span.textContent = text;
  line.appendChild(span);
  return line;
}

// The per-download speed limit, applied via the existing
// `set_download_speed_limit` command. Starts as one `.uf-opt` row; clicking
// it swaps that row in place for the `.uf-form` input + Set button.
function makeSpeedLimitOption(download) {
  const rowId = rowIdFor(download);
  const opt = document.createElement("button");
  opt.type = "button";
  opt.className = "uf-opt";
  opt.innerHTML = ufIconMarkup("speed");
  const label = document.createElement("span");
  label.textContent = "Limit speed…";
  opt.appendChild(label);

  opt.addEventListener("click", () => {
    const form = document.createElement("div");
    form.className = "uf-form";
    const limitInput = document.createElement("input");
    limitInput.type = "text";
    limitInput.inputMode = "numeric";
    limitInput.placeholder = "no limit (bytes/sec)";
    limitInput.title = "Speed limit for this download, in bytes/sec (empty or 0 = no limit)";
    const limitButton = document.createElement("button");
    limitButton.type = "button";
    limitButton.textContent = "Set";
    limitButton.title = "Apply this speed limit";
    limitButton.addEventListener("click", async () => {
      limitButton.disabled = true;
      try {
        await invoke("set_download_speed_limit", {
          id: download.id,
          bytesPerSec: parseSpeedLimit(limitInput.value),
        });
        closeUnfold(rowId);
        await refreshList();
      } catch (err) {
        console.error("set_download_speed_limit failed:", err);
      } finally {
        limitButton.disabled = false;
      }
    });
    limitInput.addEventListener("keydown", (event) => {
      if (event.key === "Enter") {
        event.preventDefault();
        limitButton.click();
      }
    });
    form.append(limitInput, limitButton);
    opt.replaceWith(form);
    limitInput.focus();
  });

  return opt;
}

// The quality picker: a title plus one `.uf-opt` per offered format. One
// click picks and starts via the existing `choose_extract_format` call.
function makeQualityPicker(job) {
  const rowId = rowIdFor(job);
  const title = document.createElement("div");
  title.className = "uf-title";
  title.textContent = "Choose a quality";
  const opts = job.formats.map((format) => {
    const opt = document.createElement("button");
    opt.type = "button";
    opt.className = "uf-opt";
    const label = document.createElement("span");
    label.textContent = format.label;
    opt.appendChild(label);
    if (format.size_bytes != null) {
      const size = document.createElement("span");
      size.className = "uf-size";
      size.textContent = formatBytes(format.size_bytes);
      opt.appendChild(size);
    }
    let busy = false;
    opt.addEventListener("click", async () => {
      if (busy) return;
      busy = true;
      try {
        await invoke("choose_extract_format", {
          id: job.id,
          formatLabel: format.label,
        });
        closeUnfold(rowId);
        await refreshList();
      } catch (err) {
        console.error("choose_extract_format failed:", err);
      } finally {
        busy = false;
      }
    });
    return opt;
  });
  return [title, ...opts];
}

// The fallback quality ladder for `makePlaylistPicker`'s dropdown, used
// only when the backend's own extra probe of the playlist/channel's first
// entry (see `land_in_awaiting_playlist_selection`) came back empty --
// `makePlaylistPicker` otherwise offers that entry's real probed formats,
// so the choice reflects what this particular source actually has instead
// of pretending every rung here exists for it. A sibling video in the same
// playlist can still lack the exact label this chose (see
// `ExtractJobInfo.group_format`'s own doc comment) -- that mismatch is
// handled per-member, not by this list.
const PLAYLIST_QUALITY_LADDER = ["2160p", "1440p", "1080p", "720p", "480p", "360p", "Audio (MP3)"];

// The playlist/channel selection checklist, shown while an extract job sits
// in `AwaitingPlaylistSelection` (see `buildUnfoldContent` below). Mirrors
// `makeQualityPicker`'s title + `.uf-opt`-styled structure, but adds: a
// "Select all" checkbox, one checkbox row per `job.playlist_entries`, a
// quality `<select>` (the first entry's real probed formats when the
// backend found any, else the fixed `PLAYLIST_QUALITY_LADDER` fallback --
// see its own doc comment), and a submit button disabled until at least
// one entry is checked. Confirming calls `choose_playlist_selection` with
// the checked entries' ids and the chosen quality label, then closes the
// unfold and refreshes, same as every other unfold action that calls
// `invoke`.
function makePlaylistPicker(job) {
  const rowId = rowIdFor(job);

  const title = document.createElement("div");
  title.className = "uf-title";
  title.textContent = "Choose videos";

  const selectAllRow = document.createElement("label");
  selectAllRow.className = "uf-check uf-check-all";
  const selectAllCheckbox = document.createElement("input");
  selectAllCheckbox.type = "checkbox";
  const selectAllLabel = document.createElement("span");
  selectAllLabel.textContent = "Select all";
  selectAllRow.append(selectAllCheckbox, selectAllLabel);

  const entryCheckboxes = [];
  const entryRows = job.playlist_entries.map((entry) => {
    const row = document.createElement("label");
    row.className = "uf-check";
    const checkbox = document.createElement("input");
    checkbox.type = "checkbox";
    checkbox.value = entry.id;
    const label = document.createElement("span");
    label.textContent = entry.title;
    row.append(checkbox, label);
    const durationText = formatDuration(entry.duration_seconds);
    if (durationText != null) {
      const duration = document.createElement("span");
      duration.className = "uf-size";
      duration.textContent = durationText;
      row.appendChild(duration);
    }
    entryCheckboxes.push(checkbox);
    return row;
  });

  const list = document.createElement("div");
  list.className = "uf-checklist";
  list.append(...entryRows);

  const form = document.createElement("div");
  form.className = "uf-form";
  const select = document.createElement("select");
  // `job.formats` holds the real probed formats for the playlist/
  // channel's first entry (see `land_in_awaiting_playlist_selection`'s own
  // extra probe), so the dropdown offers what's actually available for
  // this source instead of pretending every rung of the fixed canonical
  // ladder exists for it. Falls back to that ladder only when the
  // backend's extra probe came back empty (network hiccup, yt-dlp error,
  // ...) -- its own defined fallback case. Either way, each option's
  // `value` is still a plain label (`"<height>p"`/`"Audio (MP3)"`) that
  // `choose_playlist_selection`'s `qualityLabel` already expects -- this
  // only changes what's offered, never how the choice is submitted.
  const offeredFormats = job.formats.length
    ? job.formats
    : PLAYLIST_QUALITY_LADDER.map((label) => ({ label, size_bytes: null }));
  for (const format of offeredFormats) {
    const option = document.createElement("option");
    option.value = format.label;
    option.textContent =
      format.size_bytes != null ? `${format.label} (~${formatBytes(format.size_bytes)})` : format.label;
    select.appendChild(option);
  }
  const submitBtn = document.createElement("button");
  submitBtn.type = "button";
  form.append(select, submitBtn);

  function updateSubmitState() {
    const checkedCount = entryCheckboxes.filter((checkbox) => checkbox.checked).length;
    submitBtn.disabled = checkedCount === 0;
    submitBtn.textContent = `Download ${checkedCount} selected`;
    selectAllCheckbox.checked = checkedCount > 0 && checkedCount === entryCheckboxes.length;
    selectAllCheckbox.indeterminate = checkedCount > 0 && checkedCount < entryCheckboxes.length;
  }
  updateSubmitState();

  for (const checkbox of entryCheckboxes) {
    checkbox.addEventListener("change", updateSubmitState);
  }
  selectAllCheckbox.addEventListener("change", () => {
    for (const checkbox of entryCheckboxes) checkbox.checked = selectAllCheckbox.checked;
    updateSubmitState();
  });

  let busy = false;
  submitBtn.addEventListener("click", async () => {
    if (busy) return;
    const selectedEntryIds = entryCheckboxes.filter((checkbox) => checkbox.checked).map((checkbox) => checkbox.value);
    if (!selectedEntryIds.length) return;
    busy = true;
    submitBtn.disabled = true;
    try {
      await invoke("choose_playlist_selection", {
        id: job.id,
        selectedEntryIds,
        qualityLabel: select.value,
      });
      closeUnfold(rowId);
      await refreshList();
    } catch (err) {
      console.error("choose_playlist_selection failed:", err);
    } finally {
      busy = false;
      updateSubmitState();
    }
  });

  return [title, selectAllRow, list, form];
}

// One group member, rendered compactly inside the group's unfold: its name,
// a small status label (failed ones get the same `.failed` red treatment
// as an ordinary row), and whatever of Cancel/Retry/Remove is valid for its
// own status right now -- reusing `actionsForExtract`'s own per-status
// conditions rather than duplicating them, just rendered as small inline
// buttons instead of full `.uf-opt` rows. A member never offers "Choose"
// (the `unfold`-kind entry `actionsForExtract` only returns for
// `AwaitingFormatChoice`): a group member's quality is fixed at selection
// time (`group_format`) and it never reaches that status, but the filter
// below is kept anyway as a defensive guard, since an inline button here
// has no row of its own for an `unfold` action to open.
// Tracks which single member row (if any) has its own right-click menu
// open, keyed by the owning group's rowId + the member's id -- a member
// row has no `rowsById`/`els.unfold` slot of its own (it only ever exists
// nested inside its group's unfold), so this is tracked here instead and
// read back by `makeGroupMemberRow` on every rebuild (including the live
// per-tick refresh `refreshGroupUnfoldIfOpen` triggers), which is what
// keeps the menu open across those rebuilds.
let openMemberMenu = null;

function makeGroupMemberRow(member, group) {
  const row = document.createElement("div");
  row.className = "uf-member";

  const name = document.createElement("span");
  name.className = "uf-member-name";
  name.textContent = itemName(member);
  name.title = name.textContent;

  const status = document.createElement("span");
  status.className = member.status === "Failed" ? "uf-member-status failed" : "uf-member-status";
  status.textContent = EXTRACT_BADGE[member.status] ?? member.status;

  row.append(name, status);

  for (const action of actionsForExtract(member)) {
    if (action.kind !== "invoke") continue;
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = action.danger ? "uf-member-btn danger" : "uf-member-btn";
    btn.textContent = action.label;
    let busy = false;
    btn.addEventListener("click", async (event) => {
      event.stopPropagation();
      if (busy) return;
      busy = true;
      try {
        await action.onClick();
        await refreshList();
      } catch (err) {
        console.error(`${action.label} failed:`, err);
      } finally {
        busy = false;
      }
    });
    row.appendChild(btn);
  }

  const groupRowId = rowIdFor(group);
  const isMenuOpen = openMemberMenu?.groupRowId === groupRowId && openMemberMenu?.memberId === member.id;
  if (isMenuOpen) row.dataset.openMember = "1";

  row.addEventListener("contextmenu", (event) => {
    event.preventDefault();
    event.stopPropagation();
    openMemberMenu = isMenuOpen ? null : { groupRowId, memberId: member.id };
    refreshGroupUnfoldIfOpen(group);
  });
  row.addEventListener("dblclick", () => {
    if (member.status !== "Completed" || !member.final_path) return;
    invoke("open_path_in_default_app", { path: member.final_path }).catch((err) =>
      console.error("open_path_in_default_app failed:", err),
    );
  });

  if (!isMenuOpen) return [row];

  const menu = document.createElement("div");
  menu.className = "uf-member-menu";
  menu.dataset.openMember = "1";
  const content = buildUnfoldContent(member);
  if (!content.length) return [row];
  menu.append(...content);
  return [row, menu];
}

// A confirmed group's unfold: each member compactly (see
// `makeGroupMemberRow`), then a divider and the two group-level actions --
// "Cancel all" (while any member is still cancelable) and "Remove" (once
// every member is terminal) -- rendered the normal `.uf-opt` way via the
// same `makeUnfoldOption` every right-click entry uses.
function buildGroupUnfoldContent(group) {
  const content = group.members.flatMap((member) => makeGroupMemberRow(member, group));

  const rowId = rowIdFor(group);
  const groupActions = [];
  if (group.members.some((m) => EXTRACT_CANCELABLE_STATUSES.includes(m.status))) {
    groupActions.push({
      label: "Cancel all",
      icon: "cancel",
      danger: true,
      onClick: () => invoke("cancel_playlist_group", { id: group.id }),
    });
  }
  if (isTerminalItem(group)) {
    groupActions.push({ label: "Remove", icon: "remove", onClick: () => removeGroup(group) });
  }
  if (groupActions.length) {
    content.push(makeUnfoldDivider());
    content.push(...groupActions.map((entry) => makeUnfoldOption(rowId, entry)));
  }
  return content;
}

// Everything a row's unfold shows, for its current item:
//  - a confirmed playlist/channel group: each member plus the group-level
//    actions (see `buildGroupUnfoldContent`);
//  - an extract job awaiting a playlist/channel selection: the selection
//    checklist first, then (after a divider) the usual right-click entries;
//  - an extract job awaiting a format choice: the quality picker first,
//    then (after a divider) the usual right-click entries;
//  - otherwise: the error line (Failed only), the speed-limit option
//    (downloads with today's `limitable` rule: every status except
//    Completed/Canceled), then the usual right-click entries.
function buildUnfoldContent(item) {
  if (item.kind === "group") return buildGroupUnfoldContent(item);

  const menuItems = contextMenuItemsFor(item);

  if (item.kind === "extract" && item.status === "AwaitingPlaylistSelection") {
    const picker = makePlaylistPicker(item);
    return menuItems.length ? [...picker, makeUnfoldDivider(), ...menuItems] : picker;
  }

  if (item.kind === "extract" && item.status === "AwaitingFormatChoice") {
    const picker = makeQualityPicker(item);
    return menuItems.length ? [...picker, makeUnfoldDivider(), ...menuItems] : picker;
  }

  const content = [];
  if (item.status === "Failed") {
    content.push(makeErrorLine(item.error || "Failed"));
  }
  if (item.kind !== "extract") {
    const limitable = !["Completed", "Canceled"].includes(item.status);
    if (limitable) {
      content.push(makeSpeedLimitOption(item));
      if (menuItems.length) content.push(makeUnfoldDivider());
    }
  }
  content.push(...menuItems);
  return content;
}

// At most one row's unfold is open at a time.
const openUnfoldIds = new Set();

function closeUnfold(rowId) {
  const els = rowsById.get(rowId);
  if (!els) return;
  els.unfold.classList.add("hidden");
  els.unfold.replaceChildren();
  els.unfold.remove();
  els.row.classList.remove("open");
  openUnfoldIds.delete(rowId);
  if (openMemberMenu?.groupRowId === rowId) openMemberMenu = null;
}

function openUnfold(rowId, contentEls) {
  for (const id of Array.from(openUnfoldIds)) closeUnfold(id);
  const els = rowsById.get(rowId);
  if (!els) return;
  els.unfold.replaceChildren(...contentEls);
  els.unfold.classList.remove("hidden");
  els.row.after(els.unfold);
  els.row.classList.add("open");
  openUnfoldIds.add(rowId);
}

function toggleUnfold(rowId) {
  if (openUnfoldIds.has(rowId)) {
    closeUnfold(rowId);
    return;
  }
  const current = rowsById.get(rowId)?.currentItem;
  if (current) openUnfold(rowId, buildUnfoldContent(current));
}

// Closes an open unfold on an ordinary left-click or a right-click landing
// outside both it and its row, and on Escape. Uses `composedPath()` (fixed
// at dispatch time) rather than `contains(event.target)`, because a click
// inside the unfold can detach its own target before the event bubbles
// here (e.g. "Limit speed…" replacing itself with the form).
function closeUnfoldsOutside(event) {
  const path = event.composedPath();
  for (const id of Array.from(openUnfoldIds)) {
    const els = rowsById.get(id);
    if (els && !path.includes(els.unfold) && !path.includes(els.row)) closeUnfold(id);
  }
  closeMemberMenuOutside(path);
}
document.addEventListener("click", closeUnfoldsOutside);

// A member's own right-click menu (see `openMemberMenu` / `makeGroupMemberRow`)
// has no `rowsById` entry to check against, so it's closed separately: any
// click/right-click whose path doesn't land on the open member's row or
// its menu (both tagged `data-open-member` at render time) closes it.
function closeMemberMenuOutside(path) {
  if (!openMemberMenu) return;
  if (path.some((el) => el?.dataset?.openMember === "1")) return;
  const { groupRowId } = openMemberMenu;
  openMemberMenu = null;
  const group = rowsById.get(groupRowId)?.currentItem;
  if (group) refreshGroupUnfoldIfOpen(group);
}
// The OS-chrome right-click menu itself is suppressed natively (main.rs,
// via WebView2's `SetAreDefaultContextMenusEnabled(false)`) -- same as
// devtools/page-zoom/drag-drop-navigation via tauri.conf.json's
// devtools/zoomHotkeysEnabled/dragDropEnabled window settings. This
// listener just reuses the event to close an open dropdown when you
// right-click outside it (rows supply their own context menu via the
// handler in createRow, which stops propagation before this ever sees it).
document.addEventListener("contextmenu", closeUnfoldsOutside);
document.addEventListener("keydown", (event) => {
  if (event.key === "Escape") {
    for (const id of Array.from(openUnfoldIds)) closeUnfold(id);
    closeMemberMenuOutside([]);
  }

  // Suppress browser-native reload and "view source", which have no
  // Tauri-level equivalent to disable them natively.
  const mod = event.ctrlKey || event.metaKey;
  const key = event.key.toLowerCase();
  if (event.key === "F5" || (mod && key === "r") || (mod && key === "u")) event.preventDefault();
});

// A group's Status cell text: `{ label, isError }`. "Downloading" while any
// member is still probing or transferring, else a failure breakdown if any
// member ended Failed, else "Completed" -- there's no partial-success word,
// since once nothing is still running every member is either Completed or
// Failed/Canceled and the breakdown already says exactly how many of each.
function groupStatusSummary(group) {
  if (group.members.some((m) => m.status === "Probing" || m.status === "Downloading")) {
    return { label: "Downloading", isError: false };
  }
  const failed = group.members.filter((m) => m.status === "Failed").length;
  if (failed > 0) {
    return { label: `${group.members.length - failed}/${group.members.length} done, ${failed} failed`, isError: true };
  }
  return { label: "Completed", isError: false };
}

// A group's Progress/Size cells reuse the exact same single-item cell code
// (`updateProgressCell`/`sizeCellText`) by feeding it a synthetic item shape
// built from the aggregate across members whose own `total_bytes` is
// already known (a member still `Probing` hasn't reported one yet, and
// mixing a running total with an unknown one would understate it) --
// `downloaded_bytes` summed the same way, `total_bytes` only if at least
// one member actually contributed one. `status` is a plain "Downloading"/
// "Completed" (never the group's own real per-member statuses), just
// enough for `updateProgressCell`'s own `downloading` check and the live
// per-row speed sample it keeps on `els`.
function groupAggregateItem(group) {
  const downloading = group.members.some((m) => m.status === "Probing" || m.status === "Downloading");
  let downloadedBytes = 0;
  let totalBytes = 0;
  let anyTotalKnown = false;
  for (const member of group.members) {
    if (member.total_bytes == null) continue;
    anyTotalKnown = true;
    downloadedBytes += member.downloaded_bytes ?? 0;
    totalBytes += member.total_bytes;
  }
  return {
    status: downloading ? "Downloading" : "Completed",
    downloaded_bytes: downloadedBytes,
    total_bytes: anyTotalKnown ? totalBytes : null,
  };
}

// A group row's Status cell: like `updateStatusCell`'s `.choose` treatment
// for an AwaitingFormatChoice job (clickable, chevron, opens the unfold),
// but always clickable -- a confirmed group's unfold always has something
// to show (its members), never gated on one specific status -- and its
// word/color come from `groupStatusSummary` rather than a fixed badge map.
function updateGroupStatusCell(els, group) {
  const summary = groupStatusSummary(group);
  const statusKey = `${summary.label}|${summary.isError}`;
  if (els.statusKey === statusKey) return;
  els.statusKey = statusKey;

  els.cStatus.classList.toggle("failed", summary.isError);
  els.cStatus.classList.add("choose");
  els.cStatus.innerHTML = "";
  const wordEl = document.createElement("span");
  wordEl.textContent = summary.label;
  els.cStatus.appendChild(wordEl);
  els.cStatus.insertAdjacentHTML("beforeend", CHOOSE_CHEVRON_MARKUP);
  els.cStatus.onclick = () => toggleUnfold(els.rowId);
}

// A confirmed group's row: Size/Progress reuse the single-item cell code
// against the aggregate (`groupAggregateItem`), Status comes from
// `groupStatusSummary` (via `updateGroupStatusCell`), and the hover actions
// come from `actionsForGroup` -- rebuilt only when the summary label
// changes, same "only rebuild on an actual change" rule `updateActions`
// already follows for a download/extract row.
function updateGroupRow(els, group) {
  const aggregate = groupAggregateItem(group);
  const sizeText = sizeCellText(aggregate);
  if (els.cSize.textContent !== sizeText) els.cSize.textContent = sizeText;
  updateProgressCell(els, aggregate);
  updateGroupStatusCell(els, group);
  updateActions(els, group, groupStatusSummary(group).label, false);
  refreshGroupUnfoldIfOpen(group);
}

// Rebuilds an already-open group unfold from current member state -- called
// both on every poll tick (`updateGroupRow`, so the member list never goes
// stale while open) and immediately when a member's own right-click menu is
// toggled (`makeGroupMemberRow`, so that doesn't wait for the next tick).
// A no-op if this group's unfold isn't open.
function refreshGroupUnfoldIfOpen(group) {
  const rowId = rowIdFor(group);
  if (!openUnfoldIds.has(rowId)) return;
  const els = rowsById.get(rowId);
  if (!els) return;
  els.unfold.replaceChildren(...buildGroupUnfoldContent(group));
}

function updateRow(els, item) {
  // Kept fresh on every poll so the row's `contextmenu`/`dblclick`
  // listeners (bound once, in `createRow`) always act on current data --
  // status, `dest_path`/`final_path`, `url`/`source_url` -- not whatever
  // the row happened to show when it was first created.
  els.currentItem = item;

  // A row can only be selected/removed in bulk while it's in a terminal
  // status -- the same rule the single-row hover actions already follow
  // (Remove only ever shows up for a terminal row there too). Disabling
  // the checkbox here, every poll, also catches a row that WAS terminal
  // when checked but then left it (e.g. an auto-retried Failed row going
  // back to Downloading): it gets unchecked and dropped from the
  // selection the moment that happens, so bulk remove never cancels a
  // live transfer.
  const isTerminal = isTerminalItem(item);
  els.checkbox.disabled = !isTerminal;
  if (!isTerminal && els.checkbox.checked) {
    els.checkbox.checked = false;
    selectedIds.delete(els.rowId);
    updateSelectionCount();
  }
  const nameText = itemName(item);
  if (els.cName.textContent !== nameText) {
    els.cName.textContent = nameText;
    els.cName.title = nameText;
  }

  const dateText = formatDateAdded(item.created_at);
  if (els.cDate.textContent !== dateText) els.cDate.textContent = dateText;

  // A group has no `total_bytes`/`downloaded_bytes`/`status` of its own
  // (see `PlaylistGroupInfo`) -- its Size/Progress/Status/actions cells are
  // all built from its `members` instead, by `updateGroupRow`.
  if (item.kind === "group") {
    updateGroupRow(els, item);
    return;
  }

  const sizeText = sizeCellText(item);
  if (els.cSize.textContent !== sizeText) els.cSize.textContent = sizeText;

  updateProgressCell(els, item);

  if (item.kind === "extract") {
    updateExtractRow(els, item);
  } else {
    updateDownloadRow(els, item);
  }
}

// Progress cell: a `.bar > .fill` plus a `.pct` label while Downloading
// (indeterminate -- full, dimmed fill and no percentage -- when the total
// size isn't known), empty otherwise. The bar's elements are built once
// and reused across polls.
function updateProgressCell(els, item) {
  const downloading = item.status === "Downloading";
  const speed = liveSpeedBytesPerSec(els, item.downloaded_bytes, downloading);

  if (!downloading) {
    if (els.cProgress.firstChild) els.cProgress.replaceChildren();
    els.cProgress.title = "";
    return;
  }

  if (!els.bar) {
    els.bar = document.createElement("div");
    els.bar.className = "bar";
    els.fill = document.createElement("div");
    els.fill.className = "fill";
    els.bar.appendChild(els.fill);
    els.pct = document.createElement("span");
    els.pct.className = "pct";
  }
  if (els.bar.parentNode !== els.cProgress) els.cProgress.replaceChildren(els.bar, els.pct);

  const pct = progressPercent(item);
  els.fill.style.width = `${pct ?? 100}%`;
  els.fill.style.opacity = pct == null ? "0.35" : "";
  const pctText = pct == null ? "" : `${Math.floor(pct)}%`;
  if (els.pct.textContent !== pctText) els.pct.textContent = pctText;
  els.cProgress.title = sizeAndSpeedText(item.downloaded_bytes, item.total_bytes, speed);
}

// Status cell: the plain status word, with a leading icon for Completed/
// Failed/Paused. An AwaitingFormatChoice row's cell becomes clickable
// (`.choose` + chevron) and opens the quality picker -- same for
// AwaitingPlaylistSelection, which opens the selection checklist instead.
// Rebuilt only when the status changes. The raw error text never shows
// here -- only in the unfold.
function updateStatusCell(els, item, word) {
  if (els.statusKey === item.status) return;
  els.statusKey = item.status;

  const choose =
    item.kind === "extract" && (item.status === "AwaitingFormatChoice" || item.status === "AwaitingPlaylistSelection");
  els.cStatus.classList.toggle("failed", item.status === "Failed");
  els.cStatus.classList.toggle("choose", choose);
  els.cStatus.innerHTML = statusIconMarkup(item.status);
  const wordEl = document.createElement("span");
  wordEl.textContent = word;
  els.cStatus.appendChild(wordEl);
  if (choose) {
    els.cStatus.insertAdjacentHTML("beforeend", CHOOSE_CHEVRON_MARKUP);
    els.cStatus.onclick = () => toggleUnfold(els.rowId);
  } else {
    els.cStatus.onclick = null;
  }
}

// Hover action links only change when the status does, so they are only
// rebuilt then -- a click in progress is never interrupted by an ordinary
// poll. A status change also closes this row's unfold, whose contents were
// built for the old status -- except for a group (`closeOnChange = false`,
// see `updateGroupRow`), whose unfold is a live member list that should
// refresh in place instead of slamming shut mid-download.
function updateActions(els, item, actionsKey, closeOnChange = true) {
  if (els.actionsKey === actionsKey) return;
  const firstBuild = els.actionsKey === null;
  els.actionsKey = actionsKey;
  els.acts.replaceChildren(...actionsFor(item).map((action) => buildActionLink(els, action)));
  if (closeOnChange && !firstBuild && openUnfoldIds.has(els.rowId)) closeUnfold(els.rowId);
}

function updateDownloadRow(els, download) {
  updateStatusCell(els, download, DOWNLOAD_BADGE[download.status] ?? "");
  updateActions(els, download, `${download.status}|${download.filename}`);
}

function updateExtractRow(els, job) {
  updateStatusCell(els, job, EXTRACT_BADGE[job.status] ?? "");
  updateActions(els, job, `${job.status}|${job.title}`);
}

function makeActionLink(label, onClick, danger) {
  const link = document.createElement("button");
  link.type = "button";
  if (danger) link.className = "danger";
  link.textContent = label;
  let busy = false;
  link.addEventListener("click", async () => {
    if (busy) return;
    busy = true;
    try {
      await onClick();
      await refreshList();
    } catch (err) {
      console.error(`${label} failed:`, err);
    } finally {
      busy = false;
    }
  });
  return link;
}

function buildActionLink(els, action) {
  if (action.kind === "unfold") {
    const link = document.createElement("button");
    link.type = "button";
    if (action.primary) link.className = "primary";
    link.textContent = action.label;
    link.addEventListener("click", () => toggleUnfold(els.rowId));
    return link;
  }
  return makeActionLink(action.label, action.onClick, action.danger);
}

// Last-known-good lists, used so a transient failure of one `invoke` call
// below leaves that kind's rows exactly as they were on screen instead of
// the merged `items` list silently omitting that kind and the prune loop
// deleting every one of its rows for a single missed poll.
let lastDownloads = [];
let lastExtractJobs = [];
let lastGroups = [];

// Which column the list is currently sorted by, and which direction --
// clicking a header's `.sortable` span changes these (see the click
// handlers set up alongside `refreshList` below). Starts on "date"
// ascending (oldest first), matching the app's default view before any
// header has been clicked.
let sortColumn = "date";
let sortDirection = "asc";

// Both kinds' terminal-status arrays happen to hold the exact same three
// values; that's what lets `STATUS_SORT_PRIORITY` below be a single list
// instead of one per kind.
const STATUS_SORT_PRIORITY = ["Completed", "Failed", "Canceled"];

function itemName(item) {
  if (item.kind === "group") return item.title;
  return item.kind === "extract" ? item.title || item.source_url : item.filename;
}

function isTerminalItem(item) {
  if (item.kind === "group") return item.members.every((m) => EXTRACT_TERMINAL_STATUSES.includes(m.status));
  return (item.kind === "extract" ? EXTRACT_TERMINAL_STATUSES : TERMINAL_STATUSES).includes(item.status);
}

// Where a status falls in the fixed "Completed -> Failed -> Canceled"
// order the Status column sorts by; every other (still-active/queued)
// status shares one group after those three, in no particular order
// within it.
function statusSortRank(status) {
  const index = STATUS_SORT_PRIORITY.indexOf(status);
  return index === -1 ? STATUS_SORT_PRIORITY.length : index;
}

// Orders the merged `items` list for display, per `sortColumn`/
// `sortDirection`. For "name"/"date" (but not "status", which has its own
// fixed order below), a still-active/queued item always sorts before a
// terminal one regardless of direction, so what's in progress stays easy
// to spot at the top.
function compareItems(a, b) {
  if (sortColumn !== "status") {
    const aTerminal = isTerminalItem(a);
    const bTerminal = isTerminalItem(b);
    if (aTerminal !== bTerminal) return aTerminal ? 1 : -1;
  }

  if (sortColumn === "name") {
    const cmp = itemName(a).localeCompare(itemName(b), undefined, { sensitivity: "base" });
    return sortDirection === "asc" ? cmp : -cmp;
  }
  if (sortColumn === "status") {
    return statusSortRank(a.status) - statusSortRank(b.status);
  }
  // "date"
  const cmp = a.created_at - b.created_at;
  return sortDirection === "asc" ? cmp : -cmp;
}

// Activates `column` as the current sort (clicking its header). Clicking
// the already-active "name"/"date" column reverses its direction; "status"
// has one fixed order (see `statusSortRank`), so clicking it again is a
// no-op once it's already active. Clicking a different column always
// starts it at "asc".
function setSortColumn(column) {
  if (sortColumn === column) {
    if (column !== "status") sortDirection = sortDirection === "asc" ? "desc" : "asc";
  } else {
    sortColumn = column;
    sortDirection = "asc";
  }
  updateSortIndicators();
  refreshList();
}

// Shows a small arrow on whichever header is the active sort column --
// up/down for "name"/"date", a fixed up-arrow for "status" (it has no
// direction to show).
function updateSortIndicators() {
  for (const [column, arrowEl] of [
    ["name", sortArrowNameEl],
    ["status", sortArrowStatusEl],
    ["date", sortArrowDateEl],
  ]) {
    if (column !== sortColumn) {
      arrowEl.textContent = "";
    } else {
      arrowEl.textContent = column === "status" || sortDirection === "asc" ? "▲" : "▼";
    }
  }
}

// Whether the very first `refreshList()` call (the app's initial load,
// which can include items that were already Downloading/Completed/Failed
// from a previous session) has finished. `handleStatusTransition` uses
// this to tell "a row that's genuinely new since the app opened" apart
// from "a row this poll is seeing for the first time only because the
// app itself just started" -- without it, an ordinary direct download
// (queued and already Downloading by the time its very first poll sees
// it -- `QueueManager::add` schedules synchronously) or anything handed
// off by the browser extension would never earn a start chime or a
// history write on its own first sighting, since `lastStatusByRowId` starts
// with no entry for it, exactly the same way a pre-existing row's does.
let initialLoadDone = false;

async function refreshList() {
  try {
    lastDownloads = (await invoke("list_downloads")) || [];
  } catch (err) {
    console.error("Failed to list downloads:", err);
  }

  try {
    lastExtractJobs = (await invoke("list_extract_jobs")) || [];
  } catch (err) {
    console.error("Failed to list extract jobs:", err);
  }

  try {
    lastGroups = (await invoke("list_playlist_groups")) || [];
  } catch (err) {
    console.error("Failed to list playlist groups:", err);
  }

  renderFromCache();
}

// Everything that merges the three already-fetched backend lists into
// `items` and renders them, split out of `refreshList` so a filter-tab
// click (which only changes which already-fetched rows are visible, never
// needing a fresh backend round trip) can call straight into this instead
// of re-polling.
function renderFromCache() {
  // A confirmed group's own members never appear as their own top-level
  // row -- only inside the group's row (see `updateGroupRow`) and its
  // unfold (`buildGroupUnfoldContent`) -- so they're excluded here by their
  // `group_id` rather than merged in flat alongside ordinary extract jobs.
  const items = [
    ...lastDownloads.map((download) => ({ ...download, kind: "http" })),
    ...lastExtractJobs.filter((job) => !job.group_id).map((job) => ({ ...job, kind: "extract" })),
    ...lastGroups.map((group) => ({
      ...group,
      kind: "group",
      members: lastExtractJobs.filter((job) => job.group_id === group.id).map((job) => ({ ...job, kind: "extract" })),
    })),
  ];
  items.sort(compareItems);

  // Chimes, desktop notifications, history writes, and auto-retry must
  // keep firing even while the window is hidden in the tray -- downloads
  // keep progressing in the backend regardless of whether anyone's
  // watching. Only the DOM work below (the expensive part the idle-polling
  // perf fix targets) is worth skipping while hidden. Both run over the
  // full, unfiltered list -- the status/source filter tabs only ever gate
  // what gets positioned into #queue-list below, never these.
  for (const item of items) {
    handleStatusTransition(rowIdFor(item), item);
  }
  initialLoadDone = true;

  if (document.hidden) return;

  const isEmpty = items.length === 0;
  const visibleCount = items.filter(matchesFilters).length;
  const isFilteredEmpty = !isEmpty && visibleCount === 0;
  emptyStateEl.classList.toggle("hidden", !(isEmpty || isFilteredEmpty));
  queueListEl.classList.toggle("hidden", isEmpty || isFilteredEmpty);
  emptyStateTitleEl.textContent = isFilteredEmpty ? "No items match this filter" : "No downloads yet";
  emptyStateSubEl.textContent = isFilteredEmpty
    ? "Try a different status tab."
    : "Paste a link above, or hover a video in your browser once the extension is installed.";

  const seen = new Set();
  let previous = null;
  for (const item of items) {
    const rowId = rowIdFor(item);
    seen.add(rowId);
    let els = rowsById.get(rowId);
    if (!els) {
      els = createRow(item);
      rowsById.set(rowId, els);
    }
    updateRow(els, item);

    if (!matchesFilters(item)) {
      if (openUnfoldIds.has(rowId)) closeUnfold(rowId);
      if (els.row.isConnected) els.row.remove();
      selectedIds.delete(rowId);
      if (els.checkbox) els.checkbox.checked = false;
      continue;
    }

    // Keep DOM order matching the backend's order, moving a row only if
    // it's actually out of place (moving detaches it, which would also
    // interrupt a click). An open unfold must stay directly after its row.
    const expectedNext = previous ? previous.nextSibling : queueListEl.firstChild;
    if (expectedNext !== els.row) {
      queueListEl.insertBefore(els.row, expectedNext);
    }
    previous = els.row;
    if (els.unfold.isConnected) {
      if (els.row.nextSibling !== els.unfold) els.row.after(els.unfold);
      previous = els.unfold;
    }
  }

  for (const [id, els] of rowsById) {
    if (!seen.has(id)) {
      els.row.remove();
      els.unfold.remove();
      openUnfoldIds.delete(id);
      rowsById.delete(id);
      lastStatusByRowId.delete(id);
    }
  }

  updateStatusBar(items);
  updateSelectionCount();
}

// Status bar: "<N> item(s)", then "— <M> active, <speed>/s" while anything
// is downloading (empty otherwise). The combined speed sums each
// Downloading row's `els.speedLast`, already sampled this poll by
// `updateProgressCell` -- so this must run after the rows are updated.
function updateStatusBar(items) {
  const n = items.length;
  statusTasksEl.textContent = n === 0 ? "0 items" : `${n} item${n === 1 ? "" : "s"}`;

  let activeCount = 0;
  let combinedSpeed = 0;
  for (const item of items) {
    if (item.status !== "Downloading") continue;
    activeCount += 1;
    combinedSpeed += rowsById.get(rowIdFor(item))?.speedLast ?? 0;
  }
  statusWorkingEl.textContent =
    activeCount > 0 ? `— ${activeCount} active, ${formatBytes(combinedSpeed)}/s` : "";
}

function showError(el, message) {
  el.textContent = message;
  el.classList.remove("hidden");
}

function hideError(el) {
  el.classList.add("hidden");
}

// The addbar is always visible: Enter in the link field submits straight to
// `add_download` (no filename field -- the backend picks the name).
addFormEl.addEventListener("submit", async (event) => {
  event.preventDefault();
  hideError(addErrorEl);

  const url = addUrlEl.value.trim();

  try {
    try {
      const existing = await invoke("check_download_history", { url });
      if (existing) {
        const openInstead = await confirmModal({
          message: `You already downloaded this:\n${existing}\n\nOpen the existing file instead of downloading it again?`,
          confirmLabel: "Open existing",
          cancelLabel: "Download again",
        });
        if (openInstead) {
          await invoke("open_path_in_default_app", { path: existing });
          addUrlEl.value = "";
          return;
        }
      }
    } catch (err) {
      console.error("check_download_history failed:", err);
      // Fall through to the normal smart_add path -- a broken history
      // check must never block an otherwise-working download.
    }

    // Routes to a direct download or a yt-dlp extraction (YouTube, Vimeo,
    // pixeldrain, Google Drive, gofile, ...) depending on what `url` turns
    // out to be -- see `smart_add`'s doc comment.
    await invoke("smart_add", { url });
    addUrlEl.value = "";
    await refreshList();
  } catch (err) {
    showError(addErrorEl, String(err));
  }
});

// Cached copy of the persisted settings, kept in sync by every place that
// loads or saves them (the Settings page's open handler and its save), so
// `handleStatusTransition` below can check `download_chime`/
// `auto_retry_failed`/`show_notifications` on every poll without an
// `invoke` round-trip per row per poll. Defaults match
// `SettingsDto::default()` until the real startup fetch (below) resolves.
let currentSettings = {
  download_chime: true,
  auto_retry_failed: false,
  start_at_login: true,
  show_notifications: true,
};
invoke("get_settings")
  .then((settings) => {
    currentSettings = settings;
    checkForUpdate();
  })
  .catch((err) => console.error("Failed to load settings:", err));

// Silently checks once, at startup, whether a newer release exists, and
// shows a dismissible banner naming it if so. Never shows an error --
// `check_for_update` itself already collapses every failure (offline,
// GitHub unreachable, malformed response) into a plain `null`, so a
// user who's offline sees nothing different from one who's up to date.
// Run only after `currentSettings` resolves above, so the dismissed-
// version comparison below reads the real persisted value, not this
// module's pre-fetch placeholder.
async function checkForUpdate() {
  let info;
  try {
    info = await invoke("check_for_update");
  } catch (err) {
    console.error("check_for_update failed:", err);
    return;
  }
  if (!info || info.version === currentSettings.dismissed_update_version) return;

  updateBannerTextEl.textContent = `Update available: v${info.version}`;
  updateBannerEl.classList.remove("hidden");

  updateBannerViewEl.onclick = () => {
    invoke("open_url", { url: info.url }).catch((err) => console.error("open_url failed:", err));
  };
  updateBannerDismissEl.onclick = () => {
    updateBannerEl.classList.add("hidden");
    saveSettings({ dismissed_update_version: info.version });
  };
}

// How many times `handleStatusTransition` has auto-retried a row since its
// last non-Failed status, keyed by `rowIdFor`'s id. Capped so a download/
// extraction that keeps failing the same way doesn't retry forever; reset
// (by deletion) the moment a row is seen in any status other than Failed,
// so a later, unrelated failure of the same row starts counting fresh.
const autoRetryCounts = new Map();
const AUTO_RETRY_MAX_ATTEMPTS = 3;

// Plays a short sequence of notes via the Web Audio API -- synthesized at
// runtime rather than shipping sound assets, so there's no licensing/
// sourcing question for what file to bundle. `notes` is an array of
// `{ freq, offset, duration, gain }` scheduled relative to the call, each
// with a quick exponential attack/decay envelope (never a hard on/off click).
// Never throws: AudioContext can be unavailable (and in some browsers
// requires a prior user gesture, which every path that calls this already
// follows, since it only ever fires off the back of a poll reacting to a
// transfer the user themselves started).
function playChimeSequence(notes, type) {
  try {
    const ctx = new (window.AudioContext || window.webkitAudioContext)();
    const now = ctx.currentTime;
    let lastEnd = 0;
    for (const note of notes) {
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = type;
      osc.frequency.value = note.freq;
      const start = now + note.offset;
      gain.gain.setValueAtTime(0.0001, start);
      gain.gain.exponentialRampToValueAtTime(note.gain, start + 0.025);
      gain.gain.exponentialRampToValueAtTime(0.0001, start + note.duration);
      osc.connect(gain).connect(ctx.destination);
      osc.start(start);
      osc.stop(start + note.duration + 0.02);
      lastEnd = Math.max(lastEnd, note.offset + note.duration);
    }
    setTimeout(() => ctx.close().catch(() => {}), (lastEnd + 0.3) * 1000);
  } catch (err) {
    // No Web Audio support, or the browser blocked it -- a chime is a
    // nice-to-have, never worth surfacing an error for.
  }
}

// Three distinct motifs -- a listener should be able to tell which one
// happened without looking at the screen: a single soft tick when a
// transfer starts, a bright rising triplet on success, a dull falling pair
// on failure. Triangle wave for start/success (brighter, a bit "plastic"),
// plain sine for failure (duller, less attention-grabbing than the other
// two on purpose).
function playStartChime() {
  playChimeSequence([{ freq: 660, offset: 0, duration: 0.09, gain: 0.07 }], "triangle");
}

function playFinishChime() {
  playChimeSequence(
    [
      { freq: 988, offset: 0, duration: 0.11, gain: 0.11 }, // B5
      { freq: 1319, offset: 0.08, duration: 0.14, gain: 0.12 }, // E6
      { freq: 1568, offset: 0.16, duration: 0.22, gain: 0.12 }, // G6
    ],
    "triangle",
  );
}

function playFailChime() {
  playChimeSequence(
    [
      { freq: 392, offset: 0, duration: 0.14, gain: 0.1 }, // G4
      { freq: 311, offset: 0.1, duration: 0.22, gain: 0.1 }, // Eb4
    ],
    "sine",
  );
}

// Shows a native OS notification (a real Windows toast, via the
// `tauri-plugin-notification`-overridden `Notification` constructor --
// see `main.rs`), gated on the same setting the Settings page's "Desktop
// notifications" toggle controls. Permission is always pre-granted on
// Windows desktop, so no `requestPermission()` dance is needed.
function notify(title, body) {
  if (!currentSettings.show_notifications) return;
  try {
    new Notification(title, { body });
  } catch (err) {
    console.error("notification failed:", err);
  }
}

// Reacts to a row's status actually CHANGING since the last poll -- never
// to its current value alone, so a job that was already Completed/Failed
// before the app's first poll finished never fires a chime, history write,
// or auto-retry it didn't just newly earn. `justChanged` (see
// `initialLoadDone` above) still fires for a row's first sighting when
// that sighting happens after the initial load, since that's a real
// transition this app simply hadn't polled yet.
function handleStatusTransition(rowId, item) {
  const previousStatus = lastStatusByRowId.get(rowId) ?? null;
  lastStatusByRowId.set(rowId, item.status);
  const justChanged = previousStatus !== item.status && (previousStatus != null || initialLoadDone);

  if (justChanged && item.status === "Downloading" && currentSettings.start_chime) {
    playStartChime();
  }
  if (justChanged && item.status === "Completed") {
    if (currentSettings.download_chime) {
      playFinishChime();
    }
    notify("Download complete", itemName(item));
    const url = item.kind === "extract" ? item.source_url : item.url;
    const destPath = item.kind === "extract" ? item.final_path : item.dest_path;
    if (url && destPath) {
      invoke("record_download_history", { url, destPath }).catch((err) =>
        console.error("record_download_history failed:", err),
      );
    }
  }
  if (justChanged && item.status === "Failed") {
    if (currentSettings.download_chime) {
      playFailChime();
    }
    notify("Download failed", item.error || itemName(item));
  }

  if (item.status !== "Failed") {
    autoRetryCounts.delete(rowId);
    return;
  }

  if (justChanged && currentSettings.auto_retry_failed) {
    const attempts = autoRetryCounts.get(rowId) ?? 0;
    if (attempts < AUTO_RETRY_MAX_ATTEMPTS) {
      autoRetryCounts.set(rowId, attempts + 1);
      const command = item.kind === "extract" ? "retry_extract_job" : "retry_download";
      invoke(command, { id: item.id }).catch((err) => console.error(`${command} failed:`, err));
    }
  }
}

// Serializes every settings-mutating operation so a write only ever merges
// onto `currentSettings` after every earlier-queued write has actually
// finished -- without this, two near-simultaneous commits can race, and
// the later-resolving one can silently persist a stale snapshot over the
// other's change.
let settingsQueue = Promise.resolve();
function enqueueSettingsWrite(fn) {
  const result = settingsQueue.then(fn, fn);
  settingsQueue = result.catch(() => {});
  return result;
}

// Persists one Settings field change immediately. `set_settings` stores
// the whole DTO, not a diff, so `patch` is always merged onto the cached
// `currentSettings` and the cache is only updated once the save succeeds.
// A failure is shown in `#settings-error`. Returns whether the save
// succeeded.
async function saveSettings(patch) {
  return enqueueSettingsWrite(async () => {
    hideError(settingsErrorEl);
    const settings = { ...currentSettings, ...patch };
    try {
      await invoke("set_settings", { settings });
      currentSettings = settings;
      return true;
    } catch (err) {
      showError(settingsErrorEl, String(err));
      return false;
    }
  });
}

// Renders a paired-profile's `paired_at` (Unix seconds, from the backend --
// see `PairedProfile`'s doc comment) in the viewer's own locale/timezone.
function formatPairedAt(unixSeconds) {
  try {
    return new Date(unixSeconds * 1000).toLocaleString(undefined, {
      dateStyle: "medium",
      timeStyle: "short",
    });
  } catch (err) {
    return "";
  }
}

// One `.prow` in the paired-browsers list: the name (click to rename in
// place via `rename_paired_profile`), its paired date, and a hover-only
// "Forget" link (confirm, then `forget_paired_profile`).
function buildProfileRow(profile) {
  const row = document.createElement("div");
  row.className = "prow";
  // Focusable for the same reason `.trow` is (see createRow) -- reveals
  // the hover-only "Forget" button via `.prow:focus-within` in styles.css.
  row.tabIndex = 0;

  const left = document.createElement("div");
  const name = document.createElement("span");
  name.className = "pname";
  name.textContent = profile.label;
  name.title = "Click to rename";
  name.style.cursor = "text";
  const date = document.createElement("span");
  date.className = "pdate";
  date.textContent = `paired ${formatPairedAt(profile.paired_at)}`;
  left.append(name, date);

  name.addEventListener("click", () => {
    const input = document.createElement("input");
    input.type = "text";
    input.className = "pname";
    input.value = name.textContent;
    let finished = false;
    const finish = async (commit) => {
      if (finished) return;
      finished = true;
      const value = commit ? input.value.trim() || name.textContent : name.textContent;
      name.textContent = value;
      input.replaceWith(name);
      if (!commit) return;
      try {
        await invoke("rename_paired_profile", { id: profile.id, label: value });
      } catch (err) {
        console.error("rename_paired_profile failed:", err);
      }
    };
    input.addEventListener("keydown", (event) => {
      if (event.key === "Enter") {
        event.preventDefault();
        finish(true);
      } else if (event.key === "Escape") {
        finish(false);
      }
    });
    input.addEventListener("blur", () => finish(true));
    name.replaceWith(input);
    input.focus();
    input.select();
  });

  const forget = document.createElement("button");
  forget.type = "button";
  forget.className = "unpair";
  forget.textContent = "Forget";
  let busy = false;
  forget.addEventListener("click", async () => {
    if (busy) return;
    const confirmed = await confirmModal({
      message: `Forget "${name.textContent}"? That browser will need to pair again before it can send downloads here.`,
      confirmLabel: "Forget",
      danger: true,
    });
    if (!confirmed) return;
    busy = true;
    try {
      await invoke("forget_paired_profile", { id: profile.id });
      await refreshPairedProfiles();
    } catch (err) {
      console.error("forget_paired_profile failed:", err);
      busy = false;
    }
  });

  row.append(left, forget);
  return row;
}

// Rebuilds the Settings page's "Paired browsers" list (and its count row)
// from scratch -- called whenever Settings opens and after any forget,
// never kept in sync incrementally like the queue rows above.
async function refreshPairedProfiles() {
  let profiles = [];
  try {
    profiles = (await invoke("list_paired_profiles")) || [];
  } catch (err) {
    console.error("list_paired_profiles failed:", err);
  }

  pairedProfilesEmptyEl.classList.toggle("hidden", profiles.length > 0);
  pairedProfilesCountEl.textContent = `${profiles.length} browser${profiles.length === 1 ? "" : "s"} paired`;
  pairedProfilesDotEl.classList.toggle("off", profiles.length === 0);
  pairedProfilesListEl.replaceChildren(...profiles.map(buildProfileRow));
}

const ALLOW_PAIRING_IDLE_TEXT = "Lets one more browser profile connect, for 2 minutes";
let pairingCountdownId = null;

function formatCountdown(totalSeconds) {
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  return `${minutes}:${String(seconds).padStart(2, "0")}`;
}

// Drives the "Allow" button's live countdown from `remaining` seconds down
// to 0, ticking once a second -- called both right after the button is
// clicked (with the duration `allow_new_pairing` itself just opened) and
// when Settings is reopened while an earlier click's window is still
// counting down (with whatever `pairing_mode_remaining_seconds` reports),
// so the two can never show different numbers.
function startPairingCountdown(remaining) {
  if (pairingCountdownId != null) {
    clearInterval(pairingCountdownId);
  }
  allowNewPairingBtn.disabled = true;

  const tick = () => {
    if (remaining <= 0) {
      clearInterval(pairingCountdownId);
      pairingCountdownId = null;
      allowNewPairingBtn.disabled = false;
      allowPairingStatusEl.textContent = ALLOW_PAIRING_IDLE_TEXT;
      return;
    }
    allowPairingStatusEl.textContent = `Pairing open — ${formatCountdown(remaining)} left`;
    remaining -= 1;
  };
  tick();
  pairingCountdownId = setInterval(tick, 1000);
}

allowNewPairingBtn.addEventListener("click", async () => {
  allowNewPairingBtn.disabled = true;
  try {
    const seconds = await invoke("allow_new_pairing");
    startPairingCountdown(seconds);
  } catch (err) {
    console.error("allow_new_pairing failed:", err);
    allowNewPairingBtn.disabled = false;
  }
});

function setSwitch(el, on) {
  el.classList.toggle("on", on);
  el.classList.toggle("off", !on);
}

function isSwitchOn(el) {
  return el.classList.contains("on");
}

function setStatus(el, message, isError) {
  el.textContent = message;
  el.classList.toggle("error", Boolean(isError));
}

// Settings gear (in the addbar): loads the current settings into the
// Settings page's controls, then swaps to that page.
shedBtn.addEventListener("click", async () => {
  hideError(settingsErrorEl);
  ytdlpUpdateStatusEl.textContent = "";
  ytdlpUpdateStatusEl.classList.remove("error");
  try {
    const settings = await invoke("get_settings");
    currentSettings = settings;
    settingsDownloadDirEl.value = settings.download_dir;
    settingsMaxConcurrentEl.value = settings.max_concurrent;
    settingsSpeedLimitEl.value = settings.default_speed_limit_bytes_per_sec ?? "";
    setSwitch(settingStartChimeEl, settings.start_chime);
    setSwitch(settingDownloadChimeEl, settings.download_chime);
    setSwitch(settingAutoRetryEl, settings.auto_retry_failed);
    setSwitch(settingStartAtLoginEl, settings.start_at_login);
    setSwitch(settingShowNotificationsEl, settings.show_notifications);
    showPage(settingsPageEl);
    await refreshPairedProfiles();
    const remaining = await invoke("pairing_mode_remaining_seconds");
    if (remaining != null && remaining > 0) {
      startPairingCountdown(remaining);
    } else if (pairingCountdownId == null) {
      allowNewPairingBtn.disabled = false;
      allowPairingStatusEl.textContent = ALLOW_PAIRING_IDLE_TEXT;
    }
  } catch (err) {
    console.error("Failed to load settings:", err);
  }
});

// Change opens the OS's native folder picker (commands::pick_download_folder)
// instead of the field taking typed paths -- `settings-download-dir` is
// `readonly`. `null` covers the user canceling the dialog, which must leave
// the field exactly as it was, not clear it.
settingsBrowseDownloadDirEl.addEventListener("click", async () => {
  settingsBrowseDownloadDirEl.disabled = true;
  try {
    const picked = await invoke("pick_download_folder");
    if (picked) {
      const previous = settingsDownloadDirEl.value;
      settingsDownloadDirEl.value = picked;
      if (!(await saveSettings({ download_dir: picked }))) {
        settingsDownloadDirEl.value = previous;
      }
    }
  } catch (err) {
    console.error("pick_download_folder failed:", err);
  } finally {
    settingsBrowseDownloadDirEl.disabled = false;
  }
});

// Each switch saves itself on click; a failed save flips it back.
settingStartChimeEl.addEventListener("click", async () => {
  const next = !isSwitchOn(settingStartChimeEl);
  setSwitch(settingStartChimeEl, next);
  if (!(await saveSettings({ start_chime: next }))) setSwitch(settingStartChimeEl, !next);
});

settingDownloadChimeEl.addEventListener("click", async () => {
  const next = !isSwitchOn(settingDownloadChimeEl);
  setSwitch(settingDownloadChimeEl, next);
  if (!(await saveSettings({ download_chime: next }))) setSwitch(settingDownloadChimeEl, !next);
});

settingAutoRetryEl.addEventListener("click", async () => {
  const next = !isSwitchOn(settingAutoRetryEl);
  setSwitch(settingAutoRetryEl, next);
  if (!(await saveSettings({ auto_retry_failed: next }))) setSwitch(settingAutoRetryEl, !next);
});

settingShowNotificationsEl.addEventListener("click", async () => {
  const next = !isSwitchOn(settingShowNotificationsEl);
  setSwitch(settingShowNotificationsEl, next);
  if (!(await saveSettings({ show_notifications: next }))) setSwitch(settingShowNotificationsEl, !next);
});

// Downloads-at-once and the default speed limit commit on blur or Enter
// (a no-op when the value didn't actually change).
function commitOnBlurOrEnter(inputEl, commit) {
  inputEl.addEventListener("blur", commit);
  inputEl.addEventListener("keydown", (event) => {
    if (event.key === "Enter") {
      event.preventDefault();
      commit();
    }
  });
}

commitOnBlurOrEnter(settingsMaxConcurrentEl, () => {
  // Same native `required`/`min`/`step` checks the old <form> ran.
  if (!settingsMaxConcurrentEl.reportValidity()) return;
  const value = parseInt(settingsMaxConcurrentEl.value, 10);
  if (value === currentSettings.max_concurrent) return;
  saveSettings({ max_concurrent: value });
});

commitOnBlurOrEnter(settingsSpeedLimitEl, async () => {
  const value = parseSpeedLimit(settingsSpeedLimitEl.value.trim());
  if (value === (currentSettings.default_speed_limit_bytes_per_sec ?? null)) return;
  if (await saveSettings({ default_speed_limit_bytes_per_sec: value })) {
    settingsSpeedLimitEl.value = value ?? "";
  }
});

// Like the switches above, "Start at login" applies immediately on click,
// but via its own dedicated `set_autostart` command (a real OS-level
// effect) rather than `set_settings`. Still routed through
// `enqueueSettingsWrite` so it can't race a concurrent `saveSettings()`
// call and silently revert it (or be reverted by it).
settingStartAtLoginEl.addEventListener("click", async () => {
  const next = !isSwitchOn(settingStartAtLoginEl);
  setSwitch(settingStartAtLoginEl, next);
  settingStartAtLoginEl.disabled = true;
  const ok = await enqueueSettingsWrite(async () => {
    try {
      await invoke("set_autostart", { enabled: next });
      currentSettings = { ...currentSettings, start_at_login: next };
      return true;
    } catch (err) {
      console.error("set_autostart failed:", err);
      return false;
    }
  });
  if (!ok) setSwitch(settingStartAtLoginEl, !next);
  settingStartAtLoginEl.disabled = false;
});

// Settings has no Save button: every field saves itself at its own commit
// point (see the handlers above), so Close just navigates back.
document.getElementById("settings-close-btn").addEventListener("click", () => {
  showPage(ledgerPageEl);
});

checkYtdlpUpdateBtn.addEventListener("click", async () => {
  checkYtdlpUpdateBtn.disabled = true;
  ytdlpUpdateStatusEl.classList.remove("error");
  ytdlpUpdateStatusEl.textContent = "Checking…";
  try {
    const message = await invoke("check_ytdlp_update");
    ytdlpUpdateStatusEl.textContent = message;
  } catch (err) {
    ytdlpUpdateStatusEl.textContent = String(err);
    ytdlpUpdateStatusEl.classList.add("error");
  } finally {
    checkYtdlpUpdateBtn.disabled = false;
  }
});

// Settings' "Setup guide" link opens the Browser setup page; its Close and
// "Installed it" both return to Settings (no persisted "has the user set
// up the extension" state exists, so there's nothing to tell them apart).
browserSetupBtn.addEventListener("click", () => {
  hideError(browserSetupErrorEl);
  setStatus(setupPageStatusEl, "", false);
  showPage(browserSetupPageEl);
});
document.getElementById("browser-setup-close-btn").addEventListener("click", () => {
  showPage(settingsPageEl);
});
document.getElementById("setup-done-btn").addEventListener("click", () => {
  showPage(settingsPageEl);
});

// "Open page" -- copies chrome://extensions to the clipboard via the real
// `open_extensions_page` command. That command is clipboard-only on
// purpose: chrome://extensions has no registered OS protocol handler on a
// typical system, so attempting to open it would likely pop the OS's own
// "choose an app" dialog instead -- see that command's own doc comment. The
// confirmation is shown via `setStatus` (not `showError`) so this routine
// confirmation never renders as if something had gone wrong.
setupOpenPageBtn.addEventListener("click", async () => {
  setupOpenPageBtn.disabled = true;
  try {
    const message = await invoke("open_extensions_page");
    setStatus(setupPageStatusEl, message, false);
  } catch (err) {
    setStatus(setupPageStatusEl, String(err), true);
  } finally {
    setupOpenPageBtn.disabled = false;
  }
});

// "Open folder" -- opens the bundled extension/ folder in the OS file
// explorer. A successful open is its own confirmation (the explorer window
// appearing), so only a failure needs an inline message here.
setupOpenFolderBtn.addEventListener("click", async () => {
  hideError(browserSetupErrorEl);
  setupOpenFolderBtn.disabled = true;
  try {
    await invoke("open_extension_folder");
  } catch (err) {
    showError(browserSetupErrorEl, String(err));
  } finally {
    setupOpenFolderBtn.disabled = false;
  }
});

// Settings gear, addbar arrow, and empty-state icon: all static (never
// change at runtime), so rendered once here.
renderIconInto(shedIconEl, settingsIcon);
renderIconInto(selectModeIconEl, selectModeIcon);
renderIconInto(addbarIconEl, appIcon);
renderIconInto(emptyStateIconEl, appIcon);

// Closing the window only hides it (`main.rs`'s `CloseRequested` handler
// keeps the app alive in the tray). `refreshList` itself skips its DOM
// work -- an IPC round trip's worth of rendering every second, for a
// window nobody can see -- while hidden, but still detects status
// transitions every tick (so chimes/desktop notifications/history still
// fire while minimized to tray, since downloads keep progressing in the
// backend regardless). This listener just snaps the DOM straight back up
// the instant the window is shown again, instead of waiting for the next
// 1-second tick.
document.addEventListener("visibilitychange", () => {
  if (!document.hidden) refreshList();
});

buildFilterGroup(filterStatusGroupEl, STATUS_FILTER_TABS, () => statusFilter, (v) => { statusFilter = v; });

updateSortIndicators();
refreshList();
setInterval(refreshList, POLL_INTERVAL_MS);
