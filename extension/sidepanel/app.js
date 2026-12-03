"use strict";

const SUMMARIZE_PROMPT = [
  "Before I switch sessions, please write a concise 12-15 line structured handoff summary of our thread so far.",
  "Include:",
  "1. Goal & current architecture/tech stack",
  "2. Key decisions & completed changes (with exact file paths/symbols)",
  "3. Open issues, constraints, or gotchas",
  "4. Exact next step to execute immediately upon resuming",
  "Keep it dense, factual, and ready to paste into a handoff summary box."
].join("\n");

const state = {
  settings: null,
  connected: false,
  repoStatus: null,
  threads: [],
  activeThreadId: null,
  activeThread: null,
  searchQuery: "",
  renamingId: null,
  pendingConfirm: null,
  summaryDirty: false,
  summaryTimer: null,
  searchTimer: null,
  toastTimer: null
};

const els = {
  connDot: document.getElementById("conn-dot"),
  connLabel: document.getElementById("conn-label"),
  profilePill: document.getElementById("profile-pill"),
  btnRefresh: document.getElementById("btn-refresh"),
  btnSettings: document.getElementById("btn-settings"),

  settingsPanel: document.getElementById("settings-panel"),
  btnCloseSettings: document.getElementById("btn-close-settings"),
  settingsForm: document.getElementById("settings-form"),
  inputToken: document.getElementById("input-token"),
  btnToggleToken: document.getElementById("btn-toggle-token"),
  inputAccountTag: document.getElementById("input-account-tag"),
  inputDefaultLimit: document.getElementById("input-default-limit"),
  inputBridgeUrl: document.getElementById("input-bridge-url"),
  inputResumePrompt: document.getElementById("input-resume-prompt"),

  statusBanner: document.getElementById("status-banner"),
  statusBannerText: document.getElementById("status-banner-text"),
  btnBannerSettings: document.getElementById("btn-banner-settings"),
  btnBannerRetry: document.getElementById("btn-banner-retry"),

  searchInput: document.getElementById("search-input"),
  btnNewThread: document.getElementById("btn-new-thread"),
  threadList: document.getElementById("thread-list"),
  threadsEmpty: document.getElementById("threads-empty"),

  workspacePanel: document.getElementById("workspace-panel"),
  activeRecIndicator: document.getElementById("active-rec-indicator"),
  activeRecText: document.getElementById("active-rec-text"),
  activeThreadTitle: document.getElementById("active-thread-title"),
  activeTurnCount: document.getElementById("active-turn-count"),
  btnToggleRecord: document.getElementById("btn-toggle-record"),
  btnClearMenu: document.getElementById("btn-clear-menu"),
  clearMenu: document.getElementById("clear-menu"),
  btnClearArchive: document.getElementById("btn-clear-archive"),
  btnClearHard: document.getElementById("btn-clear-hard"),
  btnExportMd: document.getElementById("btn-export-md"),

  inlineConfirm: document.getElementById("inline-confirm"),
  inlineConfirmText: document.getElementById("inline-confirm-text"),
  btnConfirmCancel: document.getElementById("btn-confirm-cancel"),
  btnConfirmOk: document.getElementById("btn-confirm-ok"),

  summaryInput: document.getElementById("summary-input"),
  summarySaveStatus: document.getElementById("summary-save-status"),
  btnCopySummaryPrompt: document.getElementById("btn-copy-summary-prompt"),
  handoffLimit: document.getElementById("handoff-limit"),
  chkGitDiff: document.getElementById("chk-git-diff"),
  repoBadge: document.getElementById("repo-badge"),
  btnResumeTab: document.getElementById("btn-resume-tab"),
  btnCopyHandoff: document.getElementById("btn-copy-handoff"),
  btnDownloadHandoff: document.getElementById("btn-download-handoff"),
  btnScrapeTab: document.getElementById("btn-scrape-tab"),
  tabStatusNote: document.getElementById("tab-status-note"),

  btnToggleManual: document.getElementById("btn-toggle-manual"),
  manualTurnForm: document.getElementById("manual-turn-form"),
  manualRole: document.getElementById("manual-role"),
  manualContent: document.getElementById("manual-content"),
  turnsList: document.getElementById("turns-list"),
  turnsEmpty: document.getElementById("turns-empty"),

  toast: document.getElementById("toast")
};

function sendRuntime(message) {
  return new Promise((resolve) => {
    chrome.runtime.sendMessage(message, (response) => {
      if (chrome.runtime.lastError) {
        resolve({ ok: false, error: chrome.runtime.lastError.message });
        return;
      }
      resolve(response || { ok: false, error: "Empty response from background worker." });
    });
  });
}

function api(method, path, body, extra = {}) {
  return sendRuntime({
    type: "API_REQUEST",
    method,
    path,
    body,
    ...extra
  });
}

function showToast(message, kind = "info") {
  clearTimeout(state.toastTimer);
  els.toast.textContent = message;
  els.toast.className = `toast ${kind}`;
  els.toast.classList.remove("hidden");
  state.toastTimer = setTimeout(() => {
    els.toast.classList.add("hidden");
  }, 3400);
}

function setConnectionUI(mode, label, bannerMsg = "") {
  els.connDot.className = "status-dot";
  if (mode === "online") {
    els.connDot.classList.add("dot-online");
  } else if (mode === "warn") {
    els.connDot.classList.add("dot-warn");
  } else {
    els.connDot.classList.add("dot-offline");
  }
  els.connLabel.textContent = label;

  if (bannerMsg) {
    els.statusBannerText.textContent = bannerMsg;
    els.statusBanner.classList.toggle("error", mode === "offline");
    els.statusBanner.classList.remove("hidden");
  } else {
    els.statusBanner.classList.add("hidden");
  }
}

function formatRelativeTime(iso) {
  if (!iso) return "";
  const diffMs = Date.now() - Date.parse(iso);
  if (!Number.isFinite(diffMs) || diffMs < 0) return "just now";
  const mins = Math.floor(diffMs / 60000);
  if (mins < 1) return "just now";
  if (mins < 60) return `${mins}m ago`;
  const hrs = Math.floor(mins / 60);
  if (hrs < 24) return `${hrs}h ago`;
  const days = Math.floor(hrs / 24);
  return `${days}d ago`;
}

function triggerDownload(filename, content) {
  const blob = new Blob([content], { type: "text/markdown; charset=utf-8" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function openSettings(open) {
  const shouldOpen = open !== undefined ? open : els.settingsPanel.classList.contains("hidden");
  els.settingsPanel.classList.toggle("hidden", !shouldOpen);
  els.btnSettings.setAttribute("aria-expanded", String(shouldOpen));
}

function populateSettingsForm(settings) {
  els.profilePill.textContent = settings.accountTag || "Profile A";
  els.inputToken.value = settings.bridgeToken || "";
  els.inputAccountTag.value = settings.accountTag || "Profile A";
  els.inputDefaultLimit.value = String(settings.handoffLimit || 12);
  els.inputBridgeUrl.value = settings.bridgeUrl || "http://127.0.0.1:47800";
  els.inputResumePrompt.value = settings.resumePrompt || "";
  els.handoffLimit.value = String(settings.handoffLimit || 12);
  els.chkGitDiff.checked = Boolean(settings.includeGitDiff);
}

function renderRepoBadge() {
  const repo = state.repoStatus;
  if (!repo || !repo.configured) {
    els.repoBadge.classList.add("hidden");
    els.chkGitDiff.title = "Optional: set TARGET_REPO_PATH in server/.env to enable live git diff";
    return;
  }

  els.repoBadge.classList.remove("hidden");
  if (repo.validGitRepo) {
    els.repoBadge.className = "repo-badge";
    els.repoBadge.textContent = repo.repoName;
    els.chkGitDiff.title = `Repo: ${repo.repoName} (${repo.branch || "HEAD"})`;
  } else {
    els.repoBadge.className = "repo-badge warn";
    els.repoBadge.textContent = "repo error";
    els.chkGitDiff.title = repo.warning || "Invalid TARGET_REPO_PATH";
  }
}

function showInlineConfirm(message, onConfirm) {
  state.pendingConfirm = onConfirm;
  els.inlineConfirmText.textContent = message;
  els.inlineConfirm.classList.remove("hidden");
}

function hideInlineConfirm() {
  state.pendingConfirm = null;
  els.inlineConfirm.classList.add("hidden");
}

function closeClearMenu() {
  els.clearMenu.classList.add("hidden");
  els.btnClearMenu.setAttribute("aria-expanded", "false");
}

function renderThreadList() {
  els.threadList.innerHTML = "";

  if (!state.threads.length) {
    els.threadsEmpty.classList.remove("hidden");
    return;
  }
  els.threadsEmpty.classList.add("hidden");

  for (const item of state.threads) {
    const isActive = item.id === state.activeThreadId;
    const isRecording = item.recording !== false;
    const li = document.createElement("li");
    li.className = `thread-item${isActive ? " active" : ""}${isRecording ? " recording" : " paused"}`;
    li.setAttribute("role", "option");
    li.setAttribute("aria-selected", String(isActive));

    const dot = document.createElement("span");
    dot.className = "thread-dot";
    dot.title = isActive
      ? isRecording
        ? "Actively recording"
        : "Recording paused"
      : "Click to switch to this thread";
    li.appendChild(dot);

    const main = document.createElement("div");
    main.className = "thread-main";

    if (state.renamingId === item.id) {
      const input = document.createElement("input");
      input.type = "text";
      input.className = "inline-rename-input";
      input.value = item.title;
      input.maxLength = 160;
      input.addEventListener("click", (e) => e.stopPropagation());
      input.addEventListener("keydown", async (e) => {
        if (e.key === "Enter") {
          e.preventDefault();
          await commitRename(item.id, input.value);
        } else if (e.key === "Escape") {
          state.renamingId = null;
          renderThreadList();
        }
      });
      input.addEventListener("blur", async () => {
        if (state.renamingId === item.id) {
          await commitRename(item.id, input.value);
        }
      });
      main.appendChild(input);
      setTimeout(() => {
        input.focus();
        input.select();
      }, 0);
    } else {
      const titleLine = document.createElement("div");
      titleLine.className = "thread-title-line";

      if (item.pinned) {
        const pin = document.createElement("span");
        pin.className = "pin-mark";
        pin.textContent = "★";
        pin.title = "Pinned";
        titleLine.appendChild(pin);
      }

      const titleSpan = document.createElement("span");
      titleSpan.className = "thread-title";
      titleSpan.textContent = item.title;
      titleSpan.title = "Double-click to rename";
      titleSpan.addEventListener("dblclick", (e) => {
        e.stopPropagation();
        state.renamingId = item.id;
        renderThreadList();
      });
      titleLine.appendChild(titleSpan);

      const meta = document.createElement("div");
      meta.className = "thread-meta";
      const countText = `${item.messageCount || 0} ${item.messageCount === 1 ? "turn" : "turns"}`;
      const timeText = formatRelativeTime(item.updatedAt);
      meta.textContent = timeText ? `${countText} · ${timeText}` : countText;

      main.appendChild(titleLine);
      main.appendChild(meta);
    }

    li.appendChild(main);

    const actions = document.createElement("div");
    actions.className = "thread-actions";

    const btnPin = document.createElement("button");
    btnPin.type = "button";
    btnPin.className = `mini-icon-btn${item.pinned ? " pinned" : ""}`;
    btnPin.title = item.pinned ? "Unpin thread" : "Pin to top";
    btnPin.textContent = item.pinned ? "★" : "☆";
    btnPin.addEventListener("click", (e) => {
      e.stopPropagation();
      togglePin(item);
    });

    const btnRename = document.createElement("button");
    btnRename.type = "button";
    btnRename.className = "mini-icon-btn";
    btnRename.title = "Rename thread";
    btnRename.textContent = "✎";
    btnRename.addEventListener("click", (e) => {
      e.stopPropagation();
      state.renamingId = item.id;
      renderThreadList();
    });

    const btnDel = document.createElement("button");
    btnDel.type = "button";
    btnDel.className = "mini-icon-btn danger";
    btnDel.title = "Delete thread";
    btnDel.textContent = "✕";
    btnDel.addEventListener("click", (e) => {
      e.stopPropagation();
      requestDeleteThread(item);
    });

    actions.appendChild(btnPin);
    actions.appendChild(btnRename);
    actions.appendChild(btnDel);
    li.appendChild(actions);

    li.addEventListener("click", () => {
      if (state.renamingId !== item.id) {
        selectThread(item.id);
      }
    });

    els.threadList.appendChild(li);
  }
}

function renderActiveWorkspace() {
  const thread = state.activeThread;
  if (!thread) {
    els.workspacePanel.classList.add("hidden");
    return;
  }

  els.workspacePanel.classList.remove("hidden");
  els.activeThreadTitle.textContent = thread.title;

  const count = Array.isArray(thread.messages) ? thread.messages.length : 0;
  els.activeTurnCount.textContent = `${count} ${count === 1 ? "turn" : "turns"}`;

  const isRecording = thread.recording !== false;
  els.activeRecIndicator.className = `rec-badge ${isRecording ? "rec-on" : "rec-paused"}`;
  els.activeRecText.textContent = isRecording ? "Recording" : "Paused";
  els.btnToggleRecord.textContent = isRecording ? "Pause Recording" : "Resume Recording";
  els.btnToggleRecord.classList.toggle("is-paused", !isRecording);

  if (!state.summaryDirty) {
    els.summaryInput.value = thread.summary || "";
    els.summarySaveStatus.textContent = "";
  }

  // Render recorded turns (most recent first or chronological? Show last 30 chronological, scrolled to bottom)
  els.turnsList.innerHTML = "";
  const messages = Array.isArray(thread.messages) ? thread.messages : [];
  if (!messages.length) {
    els.turnsEmpty.classList.remove("hidden");
  } else {
    els.turnsEmpty.classList.add("hidden");
    const recent = messages.slice(-30);
    for (const msg of recent) {
      const card = document.createElement("div");
      card.className = "turn-card";

      const head = document.createElement("div");
      head.className = "turn-head";

      const role = document.createElement("span");
      role.className = `role-pill ${msg.role === "assistant" ? "role-assistant" : "role-user"}`;
      role.textContent = msg.role === "assistant" ? "Assistant" : "User";

      const meta = document.createElement("span");
      const metaParts = [];
      if (msg.accountTag) metaParts.push(msg.accountTag);
      if (msg.timestamp) metaParts.push(formatRelativeTime(msg.timestamp));
      meta.textContent = metaParts.join(" · ");

      head.appendChild(role);
      head.appendChild(meta);

      const content = document.createElement("div");
      content.className = "turn-content";
      content.textContent = msg.content;
      content.title = "Click to expand or collapse";
      content.addEventListener("click", () => {
        content.classList.toggle("expanded");
      });

      card.appendChild(head);
      card.appendChild(content);
      els.turnsList.appendChild(card);
    }
    els.turnsList.scrollTop = els.turnsList.scrollHeight;
  }
}

async function refreshActiveTabStatus() {
  const info = await sendRuntime({ type: "CHECK_ACTIVE_TAB" });
  if (!info || !info.isClaude) {
    els.tabStatusNote.textContent = "Open a claude.ai tab to enable one-click Resume in Current Tab.";
    return;
  }
  if (!info.ready) {
    els.tabStatusNote.textContent =
      info.error || "Reload the claude.ai tab once after installing the extension.";
    return;
  }
  els.tabStatusNote.textContent = "Active claude.ai tab ready for one-click handoff attachment.";
}

async function loadThreadDetail(threadId) {
  if (!threadId) {
    state.activeThread = null;
    renderActiveWorkspace();
    return;
  }
  const res = await api("GET", `/threads/${encodeURIComponent(threadId)}`);
  if (!res.ok || !res.data || !res.data.thread) {
    state.activeThread = null;
    renderActiveWorkspace();
    return;
  }
  state.activeThread = res.data.thread;
  state.summaryDirty = false;
  renderActiveWorkspace();
}

async function refreshThreads({ preserveSelection = true } = {}) {
  const q = state.searchQuery.trim();
  const path = q ? `/threads?q=${encodeURIComponent(q)}` : "/threads";
  const res = await api("GET", path);

  if (!res.ok) {
    state.connected = false;
    if (res.code === "NO_TOKEN") {
      setConnectionUI("warn", "Setup needed", res.error);
      openSettings(true);
    } else if (res.code === "UNAUTHORIZED") {
      setConnectionUI("warn", "Invalid token", res.error);
      openSettings(true);
    } else {
      setConnectionUI("offline", "Server offline", res.error);
    }
    return false;
  }

  state.connected = true;
  state.threads = Array.isArray(res.data?.threads) ? res.data.threads : [];

  const serverActive = res.data?.activeThreadId || null;
  let nextActive = preserveSelection ? state.activeThreadId : null;

  if (!nextActive && state.settings?.activeThreadId) {
    nextActive = state.settings.activeThreadId;
  }
  if (!nextActive && serverActive) {
    nextActive = serverActive;
  }

  // If current selection doesn't exist in unfiltered list, fall back to serverActive or first thread
  if (!q) {
    const exists = state.threads.some((t) => t.id === nextActive);
    if (!exists) {
      nextActive =
        (serverActive && state.threads.some((t) => t.id === serverActive) && serverActive) ||
        (state.threads[0] ? state.threads[0].id : null);
    }
  }

  state.activeThreadId = nextActive;
  if (nextActive && state.settings && state.settings.activeThreadId !== nextActive) {
    const saved = await sendRuntime({ type: "SAVE_SETTINGS", patch: { activeThreadId: nextActive } });
    if (saved.ok) state.settings = saved.settings;
  }

  renderThreadList();
  await loadThreadDetail(state.activeThreadId);
  return true;
}

async function checkHealthAndLoad() {
  const health = await api("GET", "/health");
  if (!health.ok) {
    state.connected = false;
    state.repoStatus = null;
    renderRepoBadge();
    if (health.code === "NO_TOKEN") {
      setConnectionUI("warn", "Token required", health.error);
      openSettings(true);
    } else if (health.code === "UNAUTHORIZED") {
      setConnectionUI("warn", "Invalid token", health.error);
      openSettings(true);
    } else {
      setConnectionUI("offline", "Server offline", health.error);
    }
    return;
  }

  state.connected = true;
  state.repoStatus = health.data?.repo || null;
  setConnectionUI("online", "Connected · 127.0.0.1");
  renderRepoBadge();
  await refreshThreads();
}

async function selectThread(threadId) {
  if (state.summaryDirty && state.activeThread) {
    await saveSummaryNow();
  }
  hideInlineConfirm();
  closeClearMenu();
  state.activeThreadId = threadId;

  const saved = await sendRuntime({ type: "SAVE_SETTINGS", patch: { activeThreadId: threadId } });
  if (saved.ok) state.settings = saved.settings;

  // Also sync activeThreadId on the shared server so another profile picks it up automatically
  await api("PATCH", `/threads/${encodeURIComponent(threadId)}`, { active: true });

  renderThreadList();
  await loadThreadDetail(threadId);
}

async function createNewThread() {
  const res = await api("POST", "/threads", { setActive: true });
  if (!res.ok || !res.data?.thread) {
    showToast(res.error || "Could not create thread.", "error");
    return;
  }
  const newThread = res.data.thread;
  state.searchQuery = "";
  els.searchInput.value = "";
  state.activeThreadId = newThread.id;
  await sendRuntime({ type: "SAVE_SETTINGS", patch: { activeThreadId: newThread.id } });
  await refreshThreads({ preserveSelection: true });
  // Immediately allow naming the newly created thread
  state.renamingId = newThread.id;
  renderThreadList();
  showToast(`Created "${newThread.title}"`, "success");
}

async function commitRename(threadId, rawTitle) {
  const title = String(rawTitle || "").trim();
  state.renamingId = null;
  if (!title) {
    renderThreadList();
    return;
  }
  const res = await api("PATCH", `/threads/${encodeURIComponent(threadId)}`, { title });
  if (!res.ok) {
    showToast(res.error || "Rename failed.", "error");
    renderThreadList();
    return;
  }
  await refreshThreads();
}

async function togglePin(item) {
  const res = await api("PATCH", `/threads/${encodeURIComponent(item.id)}`, {
    pinned: !item.pinned
  });
  if (!res.ok) {
    showToast(res.error || "Could not update pin state.", "error");
    return;
  }
  await refreshThreads();
}

function requestDeleteThread(item) {
  // Ensure workspace is visible or show confirmation inside active area
  if (state.activeThreadId !== item.id) {
    selectThread(item.id).then(() => {
      showInlineConfirm(`Permanently delete "${item.title}"?`, () => deleteThreadConfirmed(item));
    });
    return;
  }
  showInlineConfirm(`Permanently delete "${item.title}"?`, () => deleteThreadConfirmed(item));
}

async function deleteThreadConfirmed(item) {
  hideInlineConfirm();
  const res = await api("DELETE", `/threads/${encodeURIComponent(item.id)}`);
  if (!res.ok) {
    showToast(res.error || "Delete failed.", "error");
    return;
  }
  if (state.activeThreadId === item.id) {
    state.activeThreadId = res.data?.activeThreadId || null;
  }
  await refreshThreads({ preserveSelection: true });
  showToast(`Deleted "${item.title}"`, "info");
}

async function toggleRecording() {
  if (!state.activeThread) return;
  const nextRecording = state.activeThread.recording === false;
  const res = await api("PATCH", `/threads/${encodeURIComponent(state.activeThread.id)}`, {
    recording: nextRecording
  });
  if (!res.ok) {
    showToast(res.error || "Could not toggle recording.", "error");
    return;
  }
  state.activeThread = res.data.thread;
  await refreshThreads();
  showToast(
    nextRecording ? "Recording resumed for this thread." : "Recording paused (off-topic turns skipped).",
    "info"
  );
}

async function clearThread(archive) {
  if (!state.activeThread) return;
  closeClearMenu();
  const id = state.activeThread.id;
  const res = await api("POST", `/threads/${encodeURIComponent(id)}/clear`, { archive });
  if (!res.ok) {
    showToast(res.error || "Failed to clear thread.", "error");
    return;
  }
  await refreshThreads();
  if (archive && res.data?.archiveFile) {
    showToast(`Archived to ${res.data.archiveFile} and reset messages.`, "success");
  } else {
    showToast(`Cleared ${res.data?.clearedCount || 0} messages.`, "info");
  }
}

async function saveSummaryNow() {
  if (!state.activeThread) return;
  clearTimeout(state.summaryTimer);
  const id = state.activeThread.id;
  const summary = els.summaryInput.value;
  els.summarySaveStatus.textContent = "Saving...";

  const res = await api("PATCH", `/threads/${encodeURIComponent(id)}`, { summary });
  if (!res.ok) {
    els.summarySaveStatus.textContent = "Save failed";
    showToast(res.error || "Could not save summary.", "error");
    return;
  }
  state.summaryDirty = false;
  if (state.activeThread && state.activeThread.id === id) {
    state.activeThread.summary = summary;
  }
  els.summarySaveStatus.textContent = "Saved";
}

async function fetchHandoffJson() {
  if (!state.activeThread) return null;
  if (state.summaryDirty) {
    await saveSummaryNow();
  }
  const limit = Math.max(1, Math.min(200, Number.parseInt(els.handoffLimit.value, 10) || 12));
  const diff = els.chkGitDiff.checked;
  const res = await api(
    "GET",
    `/threads/${encodeURIComponent(state.activeThread.id)}/handoff?limit=${limit}&diff=${diff ? "true" : "false"}&format=json`
  );
  if (!res.ok || !res.data) {
    showToast(res.error || "Failed to generate handoff.", "error");
    return null;
  }
  return res.data;
}

async function handleResumeInTab() {
  if (!state.activeThread) return;
  if (state.summaryDirty) {
    await saveSummaryNow();
  }

  const limit = Math.max(1, Math.min(200, Number.parseInt(els.handoffLimit.value, 10) || 12));
  const includeDiff = els.chkGitDiff.checked;

  els.btnResumeTab.disabled = true;
  els.btnResumeTab.textContent = "Attaching handoff...";

  try {
    const res = await sendRuntime({
      type: "RESUME_IN_ACTIVE_TAB",
      threadId: state.activeThread.id,
      limit,
      includeDiff
    });

    if (!res.ok) {
      showToast(res.error || "Could not attach handoff to current tab.", "error");
      return;
    }

    const parts = [`${res.meta?.includedMessages ?? 0} turns`];
    if (res.meta?.hasSummary) parts.push("summary");
    if (res.meta?.gitIncluded) parts.push("git diff");
    showToast(`Attached thread-handoff.md (${parts.join(" + ")})`, "success");
    if (res.meta?.gitWarning) {
      els.tabStatusNote.textContent = `Note: ${res.meta.gitWarning}`;
    } else {
      await refreshActiveTabStatus();
    }
  } finally {
    els.btnResumeTab.disabled = false;
    els.btnResumeTab.textContent = "Resume in Current Tab";
  }
}

async function handleExportFullMarkdown() {
  if (!state.activeThread) return;
  if (state.summaryDirty) {
    await saveSummaryNow();
  }
  const res = await api(
    "GET",
    `/threads/${encodeURIComponent(state.activeThread.id)}/export?format=json`
  );
  if (!res.ok || !res.data) {
    showToast(res.error || "Export failed.", "error");
    return;
  }
  triggerDownload(res.data.filename || `${state.activeThread.id}.md`, res.data.markdown);
  showToast(`Exported ${res.data.filename}`, "success");
}

async function handleCopyHandoff() {
  const handoff = await fetchHandoffJson();
  if (!handoff) return;
  try {
    await navigator.clipboard.writeText(handoff.markdown);
    showToast("Handoff Markdown copied to clipboard.", "success");
  } catch (_) {
    showToast("Clipboard permission denied. Use Download .md instead.", "error");
  }
}

async function handleDownloadHandoff() {
  const handoff = await fetchHandoffJson();
  if (!handoff) return;
  triggerDownload(handoff.filename || "thread-handoff.md", handoff.markdown);
  showToast("Downloaded thread-handoff.md", "success");
}

async function handleScrapePage() {
  if (!state.activeThread) return;
  els.btnScrapeTab.disabled = true;
  try {
    const res = await sendRuntime({
      type: "SCRAPE_ACTIVE_TAB",
      threadId: state.activeThread.id
    });
    if (!res.ok) {
      showToast(res.error || "Could not pull turns from page.", "error");
      return;
    }
    await refreshThreads();
    if (res.addedCount > 0) {
      showToast(`Imported ${res.addedCount} new turn(s) from current claude.ai page.`, "success");
    } else {
      showToast("All visible turns on this page were already captured.", "info");
    }
  } finally {
    els.btnScrapeTab.disabled = false;
  }
}

async function handleAddManualTurn(e) {
  e.preventDefault();
  if (!state.activeThread) return;
  const content = els.manualContent.value.trim();
  if (!content) return;

  const res = await api("POST", `/threads/${encodeURIComponent(state.activeThread.id)}/messages`, {
    source: "manual",
    role: els.manualRole.value,
    content,
    accountTag: state.settings?.accountTag || "Profile A"
  });

  if (!res.ok) {
    showToast(res.error || "Could not add turn.", "error");
    return;
  }

  els.manualContent.value = "";
  els.manualTurnForm.classList.add("hidden");
  await refreshThreads();
  showToast("Added turn to thread.", "success");
}

// Event Wiring
function bindEvents() {
  els.btnSettings.addEventListener("click", () => openSettings());
  els.profilePill.addEventListener("click", () => openSettings(true));
  els.btnCloseSettings.addEventListener("click", () => openSettings(false));
  els.btnBannerSettings.addEventListener("click", () => openSettings(true));
  els.btnBannerRetry.addEventListener("click", () => checkHealthAndLoad());
  els.btnRefresh.addEventListener("click", async () => {
    await checkHealthAndLoad();
    await refreshActiveTabStatus();
    showToast("Refreshed.", "info");
  });

  els.btnToggleToken.addEventListener("click", () => {
    const showing = els.inputToken.type === "text";
    els.inputToken.type = showing ? "password" : "text";
    els.btnToggleToken.textContent = showing ? "Show" : "Hide";
  });

  els.settingsForm.addEventListener("submit", async (e) => {
    e.preventDefault();
    const patch = {
      bridgeToken: els.inputToken.value.trim(),
      accountTag: els.inputAccountTag.value.trim() || "Profile A",
      handoffLimit: Number.parseInt(els.inputDefaultLimit.value, 10) || 12,
      bridgeUrl: els.inputBridgeUrl.value.trim() || "http://127.0.0.1:47800",
      resumePrompt: els.inputResumePrompt.value.trim()
    };
    const saved = await sendRuntime({ type: "SAVE_SETTINGS", patch });
    if (saved.ok) {
      state.settings = saved.settings;
      populateSettingsForm(state.settings);
      await checkHealthAndLoad();
      if (state.connected) {
        openSettings(false);
        showToast("Settings saved and connected.", "success");
      }
    }
  });

  els.btnNewThread.addEventListener("click", createNewThread);

  els.searchInput.addEventListener("input", () => {
    clearTimeout(state.searchTimer);
    state.searchQuery = els.searchInput.value;
    state.searchTimer = setTimeout(() => {
      refreshThreads();
    }, 180);
  });

  els.btnToggleRecord.addEventListener("click", toggleRecording);

  els.btnClearMenu.addEventListener("click", (e) => {
    e.stopPropagation();
    const opening = els.clearMenu.classList.contains("hidden");
    els.clearMenu.classList.toggle("hidden", !opening);
    els.btnClearMenu.setAttribute("aria-expanded", String(opening));
  });

  document.addEventListener("click", () => closeClearMenu());
  els.clearMenu.addEventListener("click", (e) => e.stopPropagation());

  els.btnClearArchive.addEventListener("click", () => clearThread(true));
  els.btnClearHard.addEventListener("click", () => {
    closeClearMenu();
    showInlineConfirm("Hard Clear empties messages with NO archive backup. Continue?", () => {
      hideInlineConfirm();
      clearThread(false);
    });
  });

  els.btnConfirmCancel.addEventListener("click", hideInlineConfirm);
  els.btnConfirmOk.addEventListener("click", () => {
    const fn = state.pendingConfirm;
    hideInlineConfirm();
    if (typeof fn === "function") fn();
  });

  els.btnExportMd.addEventListener("click", handleExportFullMarkdown);

  els.btnCopySummaryPrompt.addEventListener("click", async () => {
    try {
      await navigator.clipboard.writeText(SUMMARIZE_PROMPT);
      showToast("Summarize prompt copied — paste it into Claude.", "success");
    } catch (_) {
      showToast("Could not copy to clipboard.", "error");
    }
  });

  els.summaryInput.addEventListener("input", () => {
    state.summaryDirty = true;
    els.summarySaveStatus.textContent = "Unsaved...";
    clearTimeout(state.summaryTimer);
    state.summaryTimer = setTimeout(() => {
      saveSummaryNow();
    }, 900);
  });

  els.summaryInput.addEventListener("blur", () => {
    if (state.summaryDirty) {
      saveSummaryNow();
    }
  });

  els.handoffLimit.addEventListener("change", async () => {
    const limit = Math.max(1, Math.min(200, Number.parseInt(els.handoffLimit.value, 10) || 12));
    els.handoffLimit.value = String(limit);
    const saved = await sendRuntime({ type: "SAVE_SETTINGS", patch: { handoffLimit: limit } });
    if (saved.ok) state.settings = saved.settings;
  });

  els.chkGitDiff.addEventListener("change", async () => {
    const saved = await sendRuntime({
      type: "SAVE_SETTINGS",
      patch: { includeGitDiff: els.chkGitDiff.checked }
    });
    if (saved.ok) state.settings = saved.settings;
  });

  els.btnResumeTab.addEventListener("click", handleResumeInTab);
  els.btnCopyHandoff.addEventListener("click", handleCopyHandoff);
  els.btnDownloadHandoff.addEventListener("click", handleDownloadHandoff);
  els.btnScrapeTab.addEventListener("click", handleScrapePage);

  els.btnToggleManual.addEventListener("click", () => {
    els.manualTurnForm.classList.toggle("hidden");
    if (!els.manualTurnForm.classList.contains("hidden")) {
      els.manualContent.focus();
    }
  });
  els.manualTurnForm.addEventListener("submit", handleAddManualTurn);

  // Live updates when interceptor captures new turns on claude.ai
  chrome.runtime.onMessage.addListener((message) => {
    if (!message || message.type !== "THREAD_UPDATED") return;
    if (state.connected) {
      refreshThreads();
    }
  });

  // Refresh active tab readiness when user switches browser tabs
  if (chrome.tabs && chrome.tabs.onActivated) {
    chrome.tabs.onActivated.addListener(() => {
      refreshActiveTabStatus();
    });
  }
  if (chrome.tabs && chrome.tabs.onUpdated) {
    chrome.tabs.onUpdated.addListener((_tabId, changeInfo) => {
      if (changeInfo.status === "complete") {
        refreshActiveTabStatus();
      }
    });
  }
}

async function init() {
  bindEvents();
  const res = await sendRuntime({ type: "GET_SETTINGS" });
  if (res.ok && res.settings) {
    state.settings = res.settings;
    populateSettingsForm(state.settings);
  }
  await checkHealthAndLoad();
  await refreshActiveTabStatus();
}

init();
