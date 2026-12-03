/**
 * MV3 Background Service Worker for Local Claude Bridge.
 * Acts as the authenticated localhost network bridge (http://127.0.0.1:47800/*),
 * avoiding Chrome Local Network Access (LNA) restrictions on public HTTPS pages.
 */
"use strict";

const DEFAULT_SETTINGS = {
  bridgeUrl: "http://127.0.0.1:47800",
  bridgeToken: "",
  accountTag: "Profile A",
  activeThreadId: "",
  handoffLimit: 12,
  includeGitDiff: false,
  resumePrompt:
    "Please review the attached thread-handoff.md file to restore context from our previous session, confirm you have loaded the current state, and let's continue from where we left off."
};

// Open the docked Side Panel when the toolbar icon is clicked
if (chrome.sidePanel && typeof chrome.sidePanel.setPanelBehavior === "function") {
  chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true }).catch(() => {});
}

function normalizeBridgeUrl(rawUrl) {
  const fallback = DEFAULT_SETTINGS.bridgeUrl;
  if (!rawUrl || typeof rawUrl !== "string") return fallback;
  try {
    const parsed = new URL(rawUrl.trim());
    // Security guardrail: only allow loopback HTTP targets so X-Bridge-Token never leaves localhost
    if (
      parsed.protocol !== "http:" ||
      (parsed.hostname !== "127.0.0.1" && parsed.hostname !== "localhost")
    ) {
      return fallback;
    }
    return `${parsed.protocol}//${parsed.host}`;
  } catch (_) {
    return fallback;
  }
}

async function getSettings() {
  const stored = await chrome.storage.local.get(Object.keys(DEFAULT_SETTINGS));
  return {
    ...DEFAULT_SETTINGS,
    ...stored,
    bridgeUrl: normalizeBridgeUrl(stored.bridgeUrl),
    handoffLimit: Number.isFinite(Number(stored.handoffLimit))
      ? Math.max(1, Math.min(200, Number(stored.handoffLimit)))
      : DEFAULT_SETTINGS.handoffLimit
  };
}

async function saveSettings(patch) {
  const current = await getSettings();
  const next = { ...current, ...(patch || {}) };
  next.bridgeUrl = normalizeBridgeUrl(next.bridgeUrl);
  if (patch && patch.handoffLimit !== undefined) {
    const parsed = Number.parseInt(patch.handoffLimit, 10);
    next.handoffLimit = Number.isFinite(parsed)
      ? Math.max(1, Math.min(200, parsed))
      : current.handoffLimit;
  }
  await chrome.storage.local.set(next);
  return next;
}

async function callBridgeApi({ method = "GET", path = "/health", body, responseType = "json", tokenOverride, urlOverride }) {
  const settings = await getSettings();
  const baseUrl = normalizeBridgeUrl(urlOverride || settings.bridgeUrl);
  const token = tokenOverride !== undefined ? String(tokenOverride).trim() : settings.bridgeToken.trim();

  if (!token) {
    return {
      ok: false,
      status: 0,
      code: "NO_TOKEN",
      error: "Bridge token is not configured. Paste BRIDGE_TOKEN from server/.env in Settings."
    };
  }

  const headers = {
    "X-Bridge-Token": token
  };
  if (responseType === "json") {
    headers["Accept"] = "application/json";
  }

  const fetchOpts = { method: method.toUpperCase(), headers };
  if (body !== undefined && method.toUpperCase() !== "GET" && method.toUpperCase() !== "HEAD") {
    headers["Content-Type"] = "application/json";
    fetchOpts.body = JSON.stringify(body);
  }

  const normalizedPath = path.startsWith("/") ? path : `/${path}`;

  try {
    const res = await fetch(`${baseUrl}${normalizedPath}`, fetchOpts);
    const text = await res.text();
    let data = null;
    try {
      data = JSON.parse(text);
    } catch (_) {
      // Plain text / markdown response
    }

    if (!res.ok) {
      return {
        ok: false,
        status: res.status,
        code: res.status === 401 ? "UNAUTHORIZED" : "HTTP_ERROR",
        data,
        text,
        error: (data && data.error) || `Bridge server returned HTTP ${res.status}`
      };
    }

    return {
      ok: true,
      status: res.status,
      data,
      text,
      contentDisposition: res.headers.get("content-disposition") || ""
    };
  } catch (err) {
    return {
      ok: false,
      status: 0,
      code: "OFFLINE",
      error: `Cannot reach local bridge server at ${baseUrl}. Start it with: node server/server.js`
    };
  }
}

function notifySidePanel(payload) {
  try {
    chrome.runtime.sendMessage(payload, () => {
      void chrome.runtime.lastError;
    });
  } catch (_) {
    // Side Panel is not open
  }
}

async function resolveActiveThreadId(settings) {
  // Prefer local selected thread if it still exists, otherwise pull server's shared activeThreadId
  const listRes = await callBridgeApi({ method: "GET", path: "/threads" });
  if (!listRes.ok || !listRes.data) return null;

  const threads = Array.isArray(listRes.data.threads) ? listRes.data.threads : [];
  if (settings.activeThreadId && threads.some((t) => t.id === settings.activeThreadId)) {
    return settings.activeThreadId;
  }
  if (listRes.data.activeThreadId && threads.some((t) => t.id === listRes.data.activeThreadId)) {
    await saveSettings({ activeThreadId: listRes.data.activeThreadId });
    return listRes.data.activeThreadId;
  }
  return null;
}

async function handleCapturedTurn(turn) {
  const settings = await getSettings();
  if (!settings.bridgeToken) {
    return { ok: false, skipped: "no_token" };
  }

  let threadId = settings.activeThreadId;
  if (!threadId) {
    threadId = await resolveActiveThreadId(settings);
  }
  if (!threadId) {
    return { ok: false, skipped: "no_active_thread" };
  }

  const payload = {
    source: "auto",
    id: turn.id,
    role: turn.role,
    content: turn.content,
    conversationId: turn.conversationId,
    accountTag: settings.accountTag || "Profile A",
    timestamp: turn.timestamp || new Date().toISOString()
  };

  let res = await callBridgeApi({
    method: "POST",
    path: `/threads/${encodeURIComponent(threadId)}/messages`,
    body: payload
  });

  // If cached local activeThreadId was deleted in another profile, re-resolve once
  if (!res.ok && res.status === 404) {
    const refreshedId = await resolveActiveThreadId({ ...settings, activeThreadId: "" });
    if (refreshedId) {
      threadId = refreshedId;
      res = await callBridgeApi({
        method: "POST",
        path: `/threads/${encodeURIComponent(threadId)}/messages`,
        body: payload
      });
    }
  }

  if (res.ok && res.data && Array.isArray(res.data.added) && res.data.added.length > 0) {
    notifySidePanel({
      type: "THREAD_UPDATED",
      threadId,
      added: res.data.added,
      messageCount: res.data.messageCount
    });
  }

  return res;
}

async function getActiveTab() {
  const tabs = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
  return tabs && tabs.length > 0 ? tabs[0] : null;
}

async function checkActiveClaudeTab() {
  const tab = await getActiveTab();
  if (!tab || !tab.id) {
    return { ok: false, isClaude: false, error: "No active browser tab found." };
  }
  const url = tab.url || "";
  const isClaude = /^https:\/\/claude\.ai(\/|$)/i.test(url);
  if (!isClaude) {
    return { ok: true, isClaude: false, tabId: tab.id, url };
  }

  return new Promise((resolve) => {
    chrome.tabs.sendMessage(tab.id, { type: "PING" }, (resp) => {
      if (chrome.runtime.lastError || !resp) {
        resolve({
          ok: true,
          isClaude: true,
          ready: false,
          tabId: tab.id,
          url,
          error: "Reload the claude.ai tab once after loading the extension."
        });
        return;
      }
      resolve({
        ok: true,
        isClaude: true,
        ready: true,
        tabId: tab.id,
        url,
        hasFileInput: Boolean(resp.hasFileInput),
        hasComposer: Boolean(resp.hasComposer)
      });
    });
  });
}

async function handleResumeInActiveTab({ threadId, limit, includeDiff, resumePrompt }) {
  const settings = await getSettings();
  const safeLimit = Number.isFinite(Number(limit)) ? Number(limit) : settings.handoffLimit;
  const diffFlag = includeDiff !== undefined ? Boolean(includeDiff) : Boolean(settings.includeGitDiff);

  const handoffRes = await callBridgeApi({
    method: "GET",
    path: `/threads/${encodeURIComponent(threadId)}/handoff?limit=${encodeURIComponent(safeLimit)}&diff=${diffFlag ? "true" : "false"}&format=json`,
    responseType: "json"
  });

  if (!handoffRes.ok || !handoffRes.data) {
    return { ok: false, error: handoffRes.error || "Failed to generate handoff document." };
  }

  const { markdown, filename, meta } = handoffRes.data;
  const tabInfo = await checkActiveClaudeTab();
  if (!tabInfo.isClaude) {
    return {
      ok: false,
      code: "NOT_CLAUDE_TAB",
      error: "Switch to a https://claude.ai tab first, then click Resume in Current Tab.",
      markdown,
      filename,
      meta
    };
  }
  if (!tabInfo.ready) {
    return {
      ok: false,
      code: "CONTENT_NOT_READY",
      error: tabInfo.error || "Please refresh the claude.ai tab once so the bridge script loads.",
      markdown,
      filename,
      meta
    };
  }

  return new Promise((resolve) => {
    chrome.tabs.sendMessage(
      tabInfo.tabId,
      {
        type: "RESUME_THREAD",
        markdown,
        filename: filename || "thread-handoff.md",
        resumePrompt: resumePrompt || settings.resumePrompt
      },
      (resp) => {
        if (chrome.runtime.lastError || !resp) {
          resolve({
            ok: false,
            code: "INJECT_FAILED",
            error:
              chrome.runtime.lastError?.message ||
              "Could not reach the claude.ai tab. Refresh the page and retry.",
            markdown,
            filename,
            meta
          });
          return;
        }
        if (!resp.ok) {
          resolve({
            ok: false,
            code: "INJECT_FAILED",
            error: resp.error || "Failed to attach thread-handoff.md.",
            markdown,
            filename,
            meta
          });
          return;
        }
        resolve({
          ok: true,
          attached: true,
          method: resp.method,
          composerFilled: resp.composerFilled,
          meta
        });
      }
    );
  });
}

async function handleScrapeActiveTabToThread({ threadId }) {
  const settings = await getSettings();
  const tabInfo = await checkActiveClaudeTab();
  if (!tabInfo.isClaude || !tabInfo.ready) {
    return {
      ok: false,
      error: "Open an active claude.ai conversation tab (and refresh it if just installed)."
    };
  }

  const scraped = await new Promise((resolve) => {
    chrome.tabs.sendMessage(tabInfo.tabId, { type: "SCRAPE_VISIBLE_MESSAGES" }, (resp) => {
      if (chrome.runtime.lastError || !resp) {
        resolve({ ok: false, error: "Could not read messages from the active claude.ai tab." });
        return;
      }
      resolve(resp);
    });
  });

  if (!scraped.ok || !Array.isArray(scraped.messages)) {
    return { ok: false, error: scraped.error || "No visible messages found." };
  }
  if (scraped.messages.length === 0) {
    return {
      ok: false,
      error: "No visible conversation messages matched selectors on this page."
    };
  }

  const enriched = scraped.messages.map((m) => ({
    ...m,
    accountTag: settings.accountTag || "Profile A"
  }));

  const appendRes = await callBridgeApi({
    method: "POST",
    path: `/threads/${encodeURIComponent(threadId)}/messages`,
    body: { source: "manual", messages: enriched }
  });

  if (!appendRes.ok) {
    return { ok: false, error: appendRes.error || "Failed to store captured messages." };
  }

  return {
    ok: true,
    addedCount: appendRes.data?.added?.length || 0,
    duplicateCount: appendRes.data?.duplicates?.length || 0,
    messageCount: appendRes.data?.messageCount || 0
  };
}

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (!message || typeof message !== "object") return false;

  switch (message.type) {
    case "GET_SETTINGS":
      getSettings()
        .then((settings) => sendResponse({ ok: true, settings }))
        .catch((err) => sendResponse({ ok: false, error: err.message }));
      return true;

    case "SAVE_SETTINGS":
      saveSettings(message.patch)
        .then((settings) => sendResponse({ ok: true, settings }))
        .catch((err) => sendResponse({ ok: false, error: err.message }));
      return true;

    case "API_REQUEST":
      callBridgeApi(message)
        .then((res) => sendResponse(res))
        .catch((err) => sendResponse({ ok: false, error: err.message }));
      return true;

    case "CAPTURED_TURN":
      handleCapturedTurn(message.turn)
        .then((res) => sendResponse(res))
        .catch((err) => sendResponse({ ok: false, error: err.message }));
      return true;

    case "CHECK_ACTIVE_TAB":
      checkActiveClaudeTab()
        .then((res) => sendResponse(res))
        .catch((err) => sendResponse({ ok: false, error: err.message }));
      return true;

    case "RESUME_IN_ACTIVE_TAB":
      handleResumeInActiveTab(message)
        .then((res) => sendResponse(res))
        .catch((err) => sendResponse({ ok: false, error: err.message }));
      return true;

    case "SCRAPE_ACTIVE_TAB":
      handleScrapeActiveTabToThread(message)
        .then((res) => sendResponse(res))
        .catch((err) => sendResponse({ ok: false, error: err.message }));
      return true;

    default:
      return false;
  }
});
