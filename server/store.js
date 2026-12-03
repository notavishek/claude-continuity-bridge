"use strict";

const fs = require("node:fs");
const fsp = require("node:fs/promises");
const path = require("node:path");
const crypto = require("node:crypto");
const { execFile } = require("node:child_process");
const { promisify } = require("node:util");

const execFileAsync = promisify(execFile);

const THREAD_ID_RE = /^[a-zA-Z0-9_-]{3,80}$/;
const MAX_DIFF_CHARS = 40000;
const DEFAULT_HANDOFF_LIMIT = 12;

function createHttpError(statusCode, message) {
  const err = new Error(message);
  err.statusCode = statusCode;
  return err;
}

function validateThreadId(id) {
  if (typeof id !== "string" || !THREAD_ID_RE.test(id)) {
    throw createHttpError(400, "Invalid thread id");
  }
  return id;
}

function formatDateCompact(date = new Date()) {
  const y = date.getUTCFullYear();
  const m = String(date.getUTCMonth() + 1).padStart(2, "0");
  const d = String(date.getUTCDate()).padStart(2, "0");
  return `${y}${m}${d}`;
}

function formatTimestampForFile(date = new Date()) {
  const iso = date.toISOString(); // 2026-12-01T12:10:05.123Z
  return iso.replace(/[:.]/g, "-").replace("T", "_").replace("Z", "Z");
}

function generateThreadId() {
  const rand = crypto.randomBytes(3).toString("hex");
  return `thr_${formatDateCompact()}_${rand}`;
}

function sanitizeFilename(name) {
  const cleaned = String(name || "thread")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48);
  return cleaned || "thread";
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Atomic JSON write with temp file + rename and Windows EPERM/EBUSY retry.
 */
async function writeJsonAtomic(filePath, data) {
  const dir = path.dirname(filePath);
  await fsp.mkdir(dir, { recursive: true });

  const tmpPath = `${filePath}.${process.pid}.${crypto.randomBytes(6).toString("hex")}.tmp`;
  const payload = JSON.stringify(data, null, 2) + "\n";

  try {
    await fsp.writeFile(tmpPath, payload, "utf8");

    let lastErr = null;
    for (let attempt = 0; attempt < 5; attempt++) {
      try {
        await fsp.rename(tmpPath, filePath);
        return;
      } catch (err) {
        lastErr = err;
        if (err && (err.code === "EPERM" || err.code === "EBUSY" || err.code === "EACCES")) {
          await sleep(25 * (attempt + 1));
          continue;
        }
        throw err;
      }
    }
    throw lastErr;
  } catch (err) {
    try {
      await fsp.unlink(tmpPath);
    } catch (_) {
      // Ignore cleanup errors
    }
    throw err;
  }
}

async function readJsonSafe(filePath) {
  try {
    const raw = await fsp.readFile(filePath, "utf8");
    return JSON.parse(raw);
  } catch (err) {
    if (err && err.code === "ENOENT") return null;
    throw err;
  }
}

async function runGit(repoPath, args) {
  const { stdout } = await execFileAsync("git", args, {
    cwd: repoPath,
    timeout: 5000,
    maxBuffer: 4 * 1024 * 1024,
    windowsHide: true
  });
  return stdout || "";
}

async function getGitDiffContext(repoPath) {
  if (!repoPath || !String(repoPath).trim()) {
    return {
      available: false,
      warning: "TARGET_REPO_PATH is not configured in server/.env."
    };
  }

  const resolved = path.resolve(repoPath);
  if (!fs.existsSync(resolved)) {
    return {
      available: false,
      warning: `Configured TARGET_REPO_PATH does not exist: ${resolved}`
    };
  }

  try {
    const inside = (await runGit(resolved, ["rev-parse", "--is-inside-work-tree"])).trim();
    if (inside !== "true") {
      return {
        available: false,
        warning: `TARGET_REPO_PATH is not a git repository: ${resolved}`
      };
    }

    let branch = "HEAD";
    try {
      branch = (await runGit(resolved, ["rev-parse", "--abbrev-ref", "HEAD"])).trim() || "HEAD";
    } catch (_) {
      // Fresh repo with no commits yet
      branch = "(unborn branch)";
    }

    const status = (await runGit(resolved, ["status", "--short"])).trim();
    const unstaged = (await runGit(resolved, ["diff"])).trim();
    const staged = (await runGit(resolved, ["diff", "--cached"])).trim();

    let combinedDiff = "";
    if (staged) {
      combinedDiff += "# Staged changes (git diff --cached)\n" + staged + "\n\n";
    }
    if (unstaged) {
      combinedDiff += "# Unstaged changes (git diff)\n" + unstaged + "\n";
    }
    combinedDiff = combinedDiff.trim();

    let truncated = false;
    if (combinedDiff.length > MAX_DIFF_CHARS) {
      combinedDiff =
        combinedDiff.slice(0, MAX_DIFF_CHARS) +
        `\n\n... [truncated ${combinedDiff.length - MAX_DIFF_CHARS} characters to preserve context budget]`;
      truncated = true;
    }

    return {
      available: true,
      repoName: path.basename(resolved),
      repoPath: resolved,
      branch,
      status,
      diff: combinedDiff,
      truncated
    };
  } catch (err) {
    return {
      available: false,
      warning: `Unable to read git diff (${err.message || "git error"})`
    };
  }
}

function summarizeThreadEntry(thread) {
  const messages = Array.isArray(thread.messages) ? thread.messages : [];
  const lastMsg = messages.length > 0 ? messages[messages.length - 1] : null;
  const previewSource = lastMsg ? lastMsg.content : thread.summary || "";
  const preview = String(previewSource || "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 140);

  return {
    id: thread.id,
    title: thread.title,
    pinned: Boolean(thread.pinned),
    recording: thread.recording !== false,
    hasSummary: Boolean(thread.summary && thread.summary.trim()),
    messageCount: messages.length,
    preview,
    createdAt: thread.createdAt,
    updatedAt: thread.updatedAt
  };
}

function sortIndexThreads(threads) {
  return [...threads].sort((a, b) => {
    if (Boolean(a.pinned) !== Boolean(b.pinned)) {
      return a.pinned ? -1 : 1;
    }
    const timeA = Date.parse(a.updatedAt || a.createdAt || 0) || 0;
    const timeB = Date.parse(b.updatedAt || b.createdAt || 0) || 0;
    return timeB - timeA;
  });
}

function createStore(options = {}) {
  const dataDir = path.resolve(options.dataDir || path.join(__dirname, "..", "data"));
  const threadsDir = path.join(dataDir, "threads");
  const archivesDir = path.join(dataDir, "archives");
  const indexPath = path.join(dataDir, "index.json");
  const getTargetRepoPath =
    typeof options.getTargetRepoPath === "function"
      ? options.getTargetRepoPath
      : () => options.targetRepoPath || "";

  let writeChain = Promise.resolve();
  function enqueue(fn) {
    const next = writeChain.then(fn, fn);
    writeChain = next.catch(() => {});
    return next;
  }

  function threadFilePath(id) {
    validateThreadId(id);
    const resolved = path.resolve(threadsDir, `${id}.json`);
    if (!resolved.startsWith(path.resolve(threadsDir) + path.sep)) {
      throw createHttpError(400, "Invalid thread path");
    }
    return resolved;
  }

  async function ensureInitialized() {
    await fsp.mkdir(threadsDir, { recursive: true });
    await fsp.mkdir(archivesDir, { recursive: true });

    let index = await readJsonSafe(indexPath);
    if (!index || !Array.isArray(index.threads)) {
      // Recover from any existing thread files on disk if index.json was missing
      const recovered = [];
      const files = await fsp.readdir(threadsDir);
      for (const file of files) {
        if (!file.endsWith(".json")) continue;
        try {
          const thread = await readJsonSafe(path.join(threadsDir, file));
          if (thread && thread.id) {
            recovered.push(summarizeThreadEntry(thread));
          }
        } catch (_) {
          // Skip malformed files
        }
      }
      const sorted = sortIndexThreads(recovered);
      index = {
        activeThreadId: sorted.length > 0 ? sorted[0].id : null,
        threads: sorted
      };
      await writeJsonAtomic(indexPath, index);
    }
    return index;
  }

  async function readIndex() {
    return ensureInitialized();
  }

  async function writeIndex(index) {
    index.threads = sortIndexThreads(index.threads);
    await writeJsonAtomic(indexPath, index);
    return index;
  }

  async function readThread(id) {
    await ensureInitialized();
    const thread = await readJsonSafe(threadFilePath(id));
    if (!thread) return null;
    if (!Array.isArray(thread.messages)) thread.messages = [];
    return thread;
  }

  async function listThreads(query = "") {
    const index = await readIndex();
    const q = String(query || "").trim().toLowerCase();
    const sorted = sortIndexThreads(index.threads);

    if (!q) {
      return {
        activeThreadId: index.activeThreadId || null,
        threads: sorted
      };
    }

    const matched = [];
    for (const entry of sorted) {
      const metaHaystack = `${entry.title || ""} ${entry.preview || ""} ${entry.id}`.toLowerCase();
      if (metaHaystack.includes(q)) {
        matched.push(entry);
        continue;
      }

      // Deep search inside summary and full messages for exact keyword matches
      try {
        const full = await readThread(entry.id);
        if (!full) continue;
        if (String(full.summary || "").toLowerCase().includes(q)) {
          matched.push(entry);
          continue;
        }
        const hitMessage = full.messages.some((m) =>
          String(m.content || "").toLowerCase().includes(q)
        );
        if (hitMessage) {
          matched.push(entry);
        }
      } catch (_) {
        // Ignore individual read error during search
      }
    }

    return {
      activeThreadId: index.activeThreadId || null,
      threads: matched
    };
  }

  async function getThread(id) {
    const thread = await readThread(id);
    if (!thread) {
      throw createHttpError(404, `Thread not found: ${id}`);
    }
    return thread;
  }

  async function createThread(input = {}) {
    return enqueue(async () => {
      const index = await readIndex();
      const now = new Date().toISOString();

      let id = generateThreadId();
      while (fs.existsSync(path.join(threadsDir, `${id}.json`))) {
        id = generateThreadId();
      }

      const rawTitle = typeof input.title === "string" ? input.title.trim() : "";
      const title = rawTitle || `Chat ${index.threads.length + 1}`;

      const thread = {
        id,
        title: title.slice(0, 160),
        pinned: Boolean(input.pinned),
        recording: input.recording !== false,
        summary: typeof input.summary === "string" ? input.summary : "",
        createdAt: now,
        updatedAt: now,
        messages: []
      };

      await writeJsonAtomic(threadFilePath(id), thread);

      index.threads.push(summarizeThreadEntry(thread));
      if (input.setActive !== false || !index.activeThreadId) {
        index.activeThreadId = id;
      }
      await writeIndex(index);

      return { thread, activeThreadId: index.activeThreadId };
    });
  }

  async function updateThread(id, patch = {}) {
    return enqueue(async () => {
      const index = await readIndex();
      const thread = await readThread(id);
      if (!thread) {
        throw createHttpError(404, `Thread not found: ${id}`);
      }

      let contentChanged = false;

      if (typeof patch.title === "string") {
        const trimmed = patch.title.trim();
        if (!trimmed) {
          throw createHttpError(400, "Thread title cannot be empty");
        }
        thread.title = trimmed.slice(0, 160);
        contentChanged = true;
      }

      if (typeof patch.pinned === "boolean") {
        thread.pinned = patch.pinned;
      }

      if (typeof patch.recording === "boolean") {
        thread.recording = patch.recording;
      }

      if (typeof patch.summary === "string") {
        thread.summary = patch.summary;
        contentChanged = true;
      }

      if (contentChanged) {
        thread.updatedAt = new Date().toISOString();
      }

      await writeJsonAtomic(threadFilePath(id), thread);

      const entry = summarizeThreadEntry(thread);
      const existingIdx = index.threads.findIndex((t) => t.id === id);
      if (existingIdx >= 0) {
        index.threads[existingIdx] = entry;
      } else {
        index.threads.push(entry);
      }

      if (patch.active === true) {
        index.activeThreadId = id;
      }

      await writeIndex(index);
      return { thread, activeThreadId: index.activeThreadId };
    });
  }

  async function deleteThread(id) {
    return enqueue(async () => {
      const index = await readIndex();
      const filePath = threadFilePath(id);
      const existedOnDisk = fs.existsSync(filePath);
      const existingIdx = index.threads.findIndex((t) => t.id === id);

      if (!existedOnDisk && existingIdx < 0) {
        throw createHttpError(404, `Thread not found: ${id}`);
      }

      if (existedOnDisk) {
        await fsp.unlink(filePath);
      }

      index.threads = index.threads.filter((t) => t.id !== id);
      index.threads = sortIndexThreads(index.threads);

      if (index.activeThreadId === id) {
        index.activeThreadId = index.threads.length > 0 ? index.threads[0].id : null;
      }

      await writeIndex(index);
      return { deleted: true, id, activeThreadId: index.activeThreadId };
    });
  }

  async function appendMessages(id, payload = {}) {
    return enqueue(async () => {
      const index = await readIndex();
      const thread = await readThread(id);
      if (!thread) {
        throw createHttpError(404, `Thread not found: ${id}`);
      }

      const source = payload.source || "manual";
      if (source === "auto" && thread.recording === false) {
        return {
          added: [],
          duplicates: [],
          skipped: "recording_paused",
          messageCount: thread.messages.length
        };
      }

      const rawItems = Array.isArray(payload.messages) ? payload.messages : [payload];
      const existingIds = new Set(thread.messages.map((m) => m.id));
      const added = [];
      const duplicates = [];

      for (const raw of rawItems) {
        if (!raw || typeof raw !== "object") continue;

        const role =
          raw.role === "assistant" || raw.role === "system" ? raw.role : "user";
        const content = typeof raw.content === "string" ? raw.content.trim() : "";
        if (!content) continue;

        const msgId =
          typeof raw.id === "string" && raw.id.trim()
            ? raw.id.trim().slice(0, 160)
            : `msg_${Date.now()}_${crypto.randomBytes(4).toString("hex")}`;

        if (existingIds.has(msgId)) {
          duplicates.push(msgId);
          continue;
        }

        const msg = {
          id: msgId,
          role,
          content,
          accountTag:
            typeof raw.accountTag === "string" && raw.accountTag.trim()
              ? raw.accountTag.trim().slice(0, 64)
              : "Default",
          timestamp:
            typeof raw.timestamp === "string" && !Number.isNaN(Date.parse(raw.timestamp))
              ? raw.timestamp
              : new Date().toISOString()
        };

        if (typeof raw.conversationId === "string" && raw.conversationId.trim()) {
          msg.conversationId = raw.conversationId.trim().slice(0, 128);
        }

        thread.messages.push(msg);
        existingIds.add(msgId);
        added.push(msg);
      }

      if (added.length > 0) {
        thread.updatedAt = new Date().toISOString();
        await writeJsonAtomic(threadFilePath(id), thread);

        const entry = summarizeThreadEntry(thread);
        const existingIdx = index.threads.findIndex((t) => t.id === id);
        if (existingIdx >= 0) {
          index.threads[existingIdx] = entry;
        } else {
          index.threads.push(entry);
        }
        await writeIndex(index);
      }

      return {
        added,
        duplicates,
        skipped: null,
        messageCount: thread.messages.length
      };
    });
  }

  async function clearThread(id, options = {}) {
    return enqueue(async () => {
      const index = await readIndex();
      const thread = await readThread(id);
      if (!thread) {
        throw createHttpError(404, `Thread not found: ${id}`);
      }

      const archive = Boolean(options.archive);
      const clearSummary = Boolean(options.clearSummary);
      let archiveFile = null;

      if (archive) {
        const stamp = formatTimestampForFile(new Date());
        const fileName = `${thread.id}_${stamp}.json`;
        const fullArchivePath = path.join(archivesDir, fileName);
        const snapshot = {
          ...thread,
          archivedAt: new Date().toISOString()
        };
        await writeJsonAtomic(fullArchivePath, snapshot);
        archiveFile = path.join("data", "archives", fileName);
      }

      const clearedCount = thread.messages.length;
      thread.messages = [];
      if (clearSummary) {
        thread.summary = "";
      }
      thread.updatedAt = new Date().toISOString();

      await writeJsonAtomic(threadFilePath(id), thread);

      const entry = summarizeThreadEntry(thread);
      const existingIdx = index.threads.findIndex((t) => t.id === id);
      if (existingIdx >= 0) {
        index.threads[existingIdx] = entry;
      }
      await writeIndex(index);

      return {
        thread,
        clearedCount,
        archived: Boolean(archiveFile),
        archiveFile
      };
    });
  }

  function formatMessagesMarkdown(messages) {
    if (!messages.length) {
      return "_No recorded conversation turns yet._\n";
    }

    return messages
      .map((msg, idx) => {
        const roleLabel =
          msg.role === "assistant"
            ? "Assistant"
            : msg.role === "system"
              ? "System"
              : "User";
        const metaParts = [];
        if (msg.accountTag) metaParts.push(msg.accountTag);
        if (msg.timestamp) metaParts.push(msg.timestamp);
        const metaSuffix = metaParts.length ? ` _(${metaParts.join(" · ")})_` : "";
        return `### Turn ${idx + 1} — ${roleLabel}${metaSuffix}\n\n${msg.content}\n`;
      })
      .join("\n---\n\n");
  }

  async function buildHandoff(threadId, limit = DEFAULT_HANDOFF_LIMIT, includeDiff = false) {
    const thread = await getThread(threadId);
    const parsedLimit = Number.parseInt(limit, 10);
    const safeLimit = Number.isFinite(parsedLimit)
      ? Math.max(1, Math.min(200, parsedLimit))
      : DEFAULT_HANDOFF_LIMIT;

    const totalMessages = thread.messages.length;
    const recentMessages = thread.messages.slice(-safeLimit);
    const accounts = Array.from(
      new Set(thread.messages.map((m) => m.accountTag).filter(Boolean))
    );

    const sections = [];
    sections.push(`# Continuity Handoff: ${thread.title}`);
    sections.push(
      [
        `- **Thread ID:** \`${thread.id}\``,
        `- **Generated:** ${new Date().toISOString()}`,
        `- **Context Window:** Showing last ${recentMessages.length} of ${totalMessages} recorded turns`,
        accounts.length ? `- **Profiles Involved:** ${accounts.join(", ")}` : null
      ]
        .filter(Boolean)
        .join("\n")
    );

    sections.push(
      "> **Instructions for Claude:** This file contains the verified continuity state from a previous session on this same project. Treat the summary and recent turns below as established conversation history, preserve decisions already made, and continue seamlessly without repeating completed work."
    );

    if (thread.summary && thread.summary.trim()) {
      sections.push(`## Current Summary\n\n${thread.summary.trim()}`);
    }

    const turnsHeading =
      totalMessages > recentMessages.length
        ? `## Recent Conversation Turns (Last ${recentMessages.length} of ${totalMessages})`
        : `## Conversation Turns (${recentMessages.length})`;

    sections.push(`${turnsHeading}\n\n${formatMessagesMarkdown(recentMessages).trimEnd()}`);

    let gitIncluded = false;
    let gitWarning = null;

    if (includeDiff) {
      const gitInfo = await getGitDiffContext(getTargetRepoPath());
      if (gitInfo.available) {
        gitIncluded = true;
        const gitParts = [
          `## Live Local Repository Context (\`${gitInfo.repoName}\` @ \`${gitInfo.branch}\`)`
        ];
        if (gitInfo.status) {
          gitParts.push("### `git status --short`\n```text\n" + gitInfo.status + "\n```");
        } else {
          gitParts.push("_Working tree is clean (no uncommitted local edits)._");
        }
        if (gitInfo.diff) {
          gitParts.push("### `git diff`\n```diff\n" + gitInfo.diff + "\n```");
        }
        sections.push(gitParts.join("\n\n"));
      } else {
        gitWarning = gitInfo.warning;
        sections.push(
          `## Live Local Repository Context\n\n_Skipped: ${gitInfo.warning}_`
        );
      }
    }

    const markdown = sections.join("\n\n") + "\n";

    return {
      markdown,
      filename: "thread-handoff.md",
      meta: {
        threadId: thread.id,
        title: thread.title,
        totalMessages,
        includedMessages: recentMessages.length,
        limit: safeLimit,
        includeDiff: Boolean(includeDiff),
        hasSummary: Boolean(thread.summary && thread.summary.trim()),
        gitIncluded,
        gitWarning
      }
    };
  }

  async function buildExport(threadId) {
    const thread = await getThread(threadId);
    const sections = [
      `# ${thread.title}`,
      [
        `- **Thread ID:** \`${thread.id}\``,
        `- **Created:** ${thread.createdAt}`,
        `- **Updated:** ${thread.updatedAt}`,
        `- **Pinned:** ${thread.pinned ? "Yes" : "No"}`,
        `- **Total Turns:** ${thread.messages.length}`
      ].join("\n")
    ];

    if (thread.summary && thread.summary.trim()) {
      sections.push(`## Summary\n\n${thread.summary.trim()}`);
    }

    sections.push(
      `## Full Transcript (${thread.messages.length} turns)\n\n${formatMessagesMarkdown(
        thread.messages
      ).trimEnd()}`
    );

    const filename = `${sanitizeFilename(thread.title)}-${thread.id}.md`;
    return {
      markdown: sections.join("\n\n") + "\n",
      filename
    };
  }

  async function getRepoStatus() {
    const target = getTargetRepoPath();
    if (!target || !String(target).trim()) {
      return { configured: false, validGitRepo: false, repoName: null, warning: "TARGET_REPO_PATH not set" };
    }
    const gitInfo = await getGitDiffContext(target);
    return {
      configured: true,
      validGitRepo: gitInfo.available,
      repoName: gitInfo.repoName || path.basename(path.resolve(target)),
      branch: gitInfo.branch || null,
      hasChanges: Boolean(gitInfo.status),
      warning: gitInfo.warning || null
    };
  }

  return {
    dataDir,
    threadsDir,
    archivesDir,
    indexPath,
    ensureInitialized,
    listThreads,
    getThread,
    createThread,
    updateThread,
    deleteThread,
    appendMessages,
    clearThread,
    buildHandoff,
    buildExport,
    getRepoStatus
  };
}

module.exports = {
  createStore,
  writeJsonAtomic,
  validateThreadId,
  sanitizeFilename,
  getGitDiffContext,
  createHttpError
};
