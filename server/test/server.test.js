"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const fsp = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const { execFileSync } = require("node:child_process");
const { Readable } = require("node:stream");
const { createBridgeServer } = require("../server");
const { parseEnv } = require("../env");

const TEST_TOKEN = "test-secret-token-1234567890abcdef";

async function startTestServer(options = {}) {
  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), "claude-bridge-test-"));
  const dataDir = path.join(tmpDir, "data");
  const { server, store, host, handleRequest } = createBridgeServer({
    token: options.token || TEST_TOKEN,
    dataDir,
    targetRepoPath: options.targetRepoPath || ""
  });

  async function request(method, reqPath, opts = {}) {
    const rawHeaders = { ...(opts.headers || {}) };
    if (opts.auth !== false) {
      rawHeaders["X-Bridge-Token"] = opts.token || TEST_TOKEN;
    }
    let bodyStr = "";
    if (opts.body !== undefined) {
      rawHeaders["Content-Type"] = "application/json";
      bodyStr = JSON.stringify(opts.body);
    }

    const headers = {};
    for (const [k, v] of Object.entries(rawHeaders)) {
      headers[k.toLowerCase()] = v;
    }

    const req = Readable.from(bodyStr ? [Buffer.from(bodyStr, "utf8")] : []);
    req.method = method;
    req.url = reqPath;
    req.headers = headers;

    return new Promise((resolve, reject) => {
      let statusCode = 200;
      const resHeaders = new Map();
      const chunks = [];

      const res = {
        writeHead(code, hdrs = {}) {
          statusCode = code;
          for (const [k, v] of Object.entries(hdrs)) {
            resHeaders.set(k.toLowerCase(), String(v));
          }
          return res;
        },
        end(chunk) {
          if (chunk !== undefined && chunk !== null) {
            chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), "utf8"));
          }
          const text = Buffer.concat(chunks).toString("utf8");
          let json = null;
          try {
            json = JSON.parse(text);
          } catch (_) {
            // Plain text / markdown response
          }
          resolve({
            status: statusCode,
            headers: {
              get(name) {
                return resHeaders.get(String(name).toLowerCase()) ?? null;
              }
            },
            text,
            json
          });
        }
      };

      Promise.resolve(handleRequest(req, res)).catch(reject);
    });
  }

  async function cleanup() {
    await fsp.rm(tmpDir, { recursive: true, force: true });
  }

  return { server, store, host, tmpDir, dataDir, request, cleanup };
}

test("env parser handles comments, quotes, and CRLF", () => {
  const parsed = parseEnv(
    "# Comment\r\nBRIDGE_TOKEN=\"abc123\"\r\nPORT=47800\r\nTARGET_REPO_PATH='C:\\code\\app'\r\n"
  );
  assert.equal(parsed.BRIDGE_TOKEN, "abc123");
  assert.equal(parsed.PORT, "47800");
  assert.equal(parsed.TARGET_REPO_PATH, "C:\\code\\app");
});

test("authentication and origin security guardrails", async () => {
  const ctx = await startTestServer();
  try {
    // Missing token -> 401
    const noAuth = await ctx.request("GET", "/threads", { auth: false });
    assert.equal(noAuth.status, 401);

    // Wrong token -> 401
    const badAuth = await ctx.request("GET", "/threads", { token: "wrong-token" });
    assert.equal(badAuth.status, 401);

    // Untrusted web origin -> 403
    const evilOrigin = await ctx.request("GET", "/threads", {
      headers: { Origin: "https://evil.example.com" }
    });
    assert.equal(evilOrigin.status, 403);

    // Chrome extension origin + valid token -> 200
    const extOrigin = await ctx.request("GET", "/health", {
      headers: { Origin: "chrome-extension://abcdefghijklmnop" }
    });
    assert.equal(extOrigin.status, 200);
    assert.equal(extOrigin.json.ok, true);
    assert.equal(
      extOrigin.headers.get("access-control-allow-origin"),
      "chrome-extension://abcdefghijklmnop"
    );

    // Path traversal thread ID -> 400
    const traversal = await ctx.request("GET", "/threads/..%2F..%2Fsecret");
    assert.equal(traversal.status, 400);
  } finally {
    await ctx.cleanup();
  }
});

test("multi-chat CRUD, pinning, sorting, and keyword search", async () => {
  const ctx = await startTestServer();
  try {
    const t1 = await ctx.request("POST", "/threads", {
      body: { title: "Auth Microservice Refactor", summary: "Sliding window rate limiter." }
    });
    assert.equal(t1.status, 201);
    const id1 = t1.json.thread.id;
    assert.match(id1, /^thr_\d{8}_[a-f0-9]{6}$/);

    const t2 = await ctx.request("POST", "/threads", {
      body: { title: "Billing Webhook Fixes", pinned: false }
    });
    assert.equal(t2.status, 201);
    const id2 = t2.json.thread.id;

    // Pin thread 1 -> should appear first even though thread 2 is newer
    const pinned = await ctx.request("PATCH", `/threads/${id1}`, {
      body: { pinned: true, title: "Auth Microservice v2" }
    });
    assert.equal(pinned.status, 200);
    assert.equal(pinned.json.thread.pinned, true);
    assert.equal(pinned.json.thread.title, "Auth Microservice v2");

    const list = await ctx.request("GET", "/threads");
    assert.equal(list.status, 200);
    assert.equal(list.json.threads.length, 2);
    assert.equal(list.json.threads[0].id, id1);
    assert.equal(list.json.threads[1].id, id2);

    // Append message to thread 2 and search inside message content
    await ctx.request("POST", `/threads/${id2}/messages`, {
      body: {
        id: "msg_stripe_1",
        role: "user",
        content: "Handle idempotency keys for Stripe invoice.paid events",
        accountTag: "Profile A"
      }
    });

    const searchByMessage = await ctx.request("GET", "/threads?q=idempotency");
    assert.equal(searchByMessage.status, 200);
    assert.equal(searchByMessage.json.threads.length, 1);
    assert.equal(searchByMessage.json.threads[0].id, id2);

    const searchBySummary = await ctx.request("GET", "/threads?q=sliding%20window");
    assert.equal(searchBySummary.status, 200);
    assert.equal(searchBySummary.json.threads.length, 1);
    assert.equal(searchBySummary.json.threads[0].id, id1);

    // Delete thread 2
    const del = await ctx.request("DELETE", `/threads/${id2}`);
    assert.equal(del.status, 200);
    assert.equal(del.json.deleted, true);
    assert.equal(fs.existsSync(path.join(ctx.dataDir, "threads", `${id2}.json`)), false);
  } finally {
    await ctx.cleanup();
  }
});

test("message deduplication, concurrent appends, and recording pause toggle", async () => {
  const ctx = await startTestServer();
  try {
    const created = await ctx.request("POST", "/threads", { body: { title: "Concurrency Test" } });
    const id = created.json.thread.id;

    // Duplicate ID append
    const first = await ctx.request("POST", `/threads/${id}/messages`, {
      body: { id: "msg_01", role: "user", content: "Hello Claude", accountTag: "Profile A" }
    });
    assert.equal(first.status, 200);
    assert.equal(first.json.added.length, 1);

    const dup = await ctx.request("POST", `/threads/${id}/messages`, {
      body: { id: "msg_01", role: "user", content: "Hello Claude", accountTag: "Profile A" }
    });
    assert.equal(dup.status, 200);
    assert.equal(dup.json.added.length, 0);
    assert.deepEqual(dup.json.duplicates, ["msg_01"]);

    // Pause recording -> auto-captured turns skipped, manual turns still allowed
    await ctx.request("PATCH", `/threads/${id}`, { body: { recording: false } });
    const skippedAuto = await ctx.request("POST", `/threads/${id}/messages`, {
      body: {
        source: "auto",
        id: "msg_02",
        role: "assistant",
        content: "Off-topic reply that should not be saved",
        accountTag: "Profile A"
      }
    });
    assert.equal(skippedAuto.status, 200);
    assert.equal(skippedAuto.json.skipped, "recording_paused");
    assert.equal(skippedAuto.json.messageCount, 1);

    // Resume recording and fire parallel writes
    await ctx.request("PATCH", `/threads/${id}`, { body: { recording: true } });
    await Promise.all(
      Array.from({ length: 6 }, (_, i) =>
        ctx.request("POST", `/threads/${id}/messages`, {
          body: {
            source: "auto",
            id: `msg_parallel_${i}`,
            role: i % 2 === 0 ? "user" : "assistant",
            content: `Parallel turn ${i}`,
            accountTag: i < 3 ? "Profile A" : "Profile B"
          }
        })
      )
    );

    const full = await ctx.request("GET", `/threads/${id}`);
    assert.equal(full.json.thread.messages.length, 7);
  } finally {
    await ctx.cleanup();
  }
});

test("clear chat supports Archive & Reset and Hard Clear modes", async () => {
  const ctx = await startTestServer();
  try {
    const created = await ctx.request("POST", "/threads", {
      body: { title: "Clear Modes", summary: "Keep this summary across Archive & Reset." }
    });
    const id = created.json.thread.id;

    await ctx.request("POST", `/threads/${id}/messages`, {
      body: { id: "m1", role: "user", content: "Turn 1", accountTag: "Profile A" }
    });

    // Mode 1: Archive & Reset
    const archivedClear = await ctx.request("POST", `/threads/${id}/clear`, {
      body: { archive: true }
    });
    assert.equal(archivedClear.status, 200);
    assert.equal(archivedClear.json.archived, true);
    assert.equal(archivedClear.json.clearedCount, 1);
    assert.equal(archivedClear.json.thread.messages.length, 0);
    assert.equal(archivedClear.json.thread.summary, "Keep this summary across Archive & Reset.");

    const archiveFiles = await fsp.readdir(path.join(ctx.dataDir, "archives"));
    assert.equal(archiveFiles.length, 1);
    const archivedData = JSON.parse(
      await fsp.readFile(path.join(ctx.dataDir, "archives", archiveFiles[0]), "utf8")
    );
    assert.equal(archivedData.messages.length, 1);
    assert.equal(archivedData.messages[0].content, "Turn 1");

    // Mode 2: Hard Clear
    await ctx.request("POST", `/threads/${id}/messages`, {
      body: { id: "m2", role: "user", content: "Turn 2", accountTag: "Profile B" }
    });
    const hardClear = await ctx.request("POST", `/threads/${id}/clear`, {
      body: { archive: false }
    });
    assert.equal(hardClear.status, 200);
    assert.equal(hardClear.json.archived, false);
    assert.equal(hardClear.json.thread.messages.length, 0);
    const archiveFilesAfter = await fsp.readdir(path.join(ctx.dataDir, "archives"));
    assert.equal(archiveFilesAfter.length, 1);
  } finally {
    await ctx.cleanup();
  }
});

test("handoff rolling context trim, export markdown, and live git diff", async () => {
  const repoDir = await fsp.mkdtemp(path.join(os.tmpdir(), "claude-bridge-repo-"));
  execFileSync("git", ["init"], { cwd: repoDir, stdio: "ignore" });
  execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: repoDir, stdio: "ignore" });
  execFileSync("git", ["config", "user.name", "Test User"], { cwd: repoDir, stdio: "ignore" });
  await fsp.writeFile(path.join(repoDir, "app.js"), "console.log('v1');\n", "utf8");
  execFileSync("git", ["add", "app.js"], { cwd: repoDir, stdio: "ignore" });
  execFileSync("git", ["commit", "-m", "init"], { cwd: repoDir, stdio: "ignore" });
  // Create uncommitted change for git diff
  await fsp.writeFile(path.join(repoDir, "app.js"), "console.log('v2-rate-limited');\n", "utf8");

  const ctx = await startTestServer({ targetRepoPath: repoDir });
  try {
    const created = await ctx.request("POST", "/threads", {
      body: {
        title: "OTP Rate Limiter",
        summary: "Express server ready. Next: enforce Redis sliding window on /otp/send."
      }
    });
    const id = created.json.thread.id;

    for (let i = 1; i <= 5; i++) {
      await ctx.request("POST", `/threads/${id}/messages`, {
        body: {
          id: `turn_${i}`,
          role: i % 2 === 1 ? "user" : "assistant",
          content: `Message number ${i}`,
          accountTag: i <= 3 ? "Profile A" : "Profile B"
        }
      });
    }

    // Rolling trim to last 2 turns + live git diff
    const handoff = await ctx.request("GET", `/threads/${id}/handoff?limit=2&diff=true`);
    assert.equal(handoff.status, 200);
    assert.match(handoff.headers.get("content-type"), /text\/markdown/);
    assert.match(handoff.text, /# Continuity Handoff: OTP Rate Limiter/);
    assert.match(handoff.text, /Express server ready/);
    assert.doesNotMatch(handoff.text, /Message number 1/);
    assert.doesNotMatch(handoff.text, /Message number 3/);
    assert.match(handoff.text, /Message number 4/);
    assert.match(handoff.text, /Message number 5/);
    assert.match(handoff.text, /v2-rate-limited/);

    // JSON handoff mode used by extension
    const handoffJson = await ctx.request(
      "GET",
      `/threads/${id}/handoff?limit=2&diff=true&format=json`
    );
    assert.equal(handoffJson.status, 200);
    assert.equal(handoffJson.json.meta.totalMessages, 5);
    assert.equal(handoffJson.json.meta.includedMessages, 2);
    assert.equal(handoffJson.json.meta.gitIncluded, true);

    // Full export includes all 5 turns
    const exported = await ctx.request("GET", `/threads/${id}/export`);
    assert.equal(exported.status, 200);
    assert.match(exported.headers.get("content-disposition"), /attachment; filename="otp-rate-limiter-/);
    assert.match(exported.text, /Message number 1/);
    assert.match(exported.text, /Message number 5/);
  } finally {
    await ctx.cleanup();
    await fsp.rm(repoDir, { recursive: true, force: true });
  }
});
