"use strict";

const http = require("node:http");
const crypto = require("node:crypto");
const path = require("node:path");
const { loadEnv } = require("./env");
const { createStore, createHttpError } = require("./store");

const HOST = "127.0.0.1"; // Security guardrail: strictly loopback, never 0.0.0.0
const MAX_BODY_BYTES = 10 * 1024 * 1024; // 10 MB

function sha256(str) {
  return crypto.createHash("sha256").update(String(str || ""), "utf8").digest();
}

function tokensMatch(expected, provided) {
  if (!expected || !provided || typeof provided !== "string") return false;
  return crypto.timingSafeEqual(sha256(expected), sha256(provided));
}

function isAllowedOrigin(origin) {
  if (!origin) return true;
  return (
    origin.startsWith("chrome-extension://") ||
    origin.startsWith("brave-extension://") ||
    origin.startsWith("moz-extension://")
  );
}

function sendJson(res, statusCode, payload, extraHeaders = {}) {
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(body),
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
    ...extraHeaders
  });
  res.end(body);
}

function sendText(res, statusCode, text, contentType = "text/markdown; charset=utf-8", extraHeaders = {}) {
  const buf = Buffer.from(String(text || ""), "utf8");
  res.writeHead(statusCode, {
    "Content-Type": contentType,
    "Content-Length": buf.length,
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
    ...extraHeaders
  });
  res.end(buf);
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    let totalBytes = 0;
    const chunks = [];

    req.on("data", (chunk) => {
      totalBytes += chunk.length;
      if (totalBytes > MAX_BODY_BYTES) {
        req.destroy();
        reject(createHttpError(413, "Request payload too large"));
        return;
      }
      chunks.push(chunk);
    });

    req.on("end", () => {
      if (chunks.length === 0) {
        resolve({});
        return;
      }
      const raw = Buffer.concat(chunks).toString("utf8").trim();
      if (!raw) {
        resolve({});
        return;
      }
      try {
        const parsed = JSON.parse(raw);
        if (parsed === null || typeof parsed !== "object") {
          reject(createHttpError(400, "JSON body must be an object"));
          return;
        }
        resolve(parsed);
      } catch (_) {
        reject(createHttpError(400, "Invalid JSON request body"));
      }
    });

    req.on("error", (err) => reject(err));
  });
}

function parseBoolParam(value, defaultValue = false) {
  if (value === null || value === undefined || value === "") return defaultValue;
  const normalized = String(value).trim().toLowerCase();
  if (normalized === "1" || normalized === "true" || normalized === "yes") return true;
  if (normalized === "0" || normalized === "false" || normalized === "no") return false;
  return defaultValue;
}

function createBridgeServer(options = {}) {
  const token = String(options.token || "").trim();
  if (!token) {
    throw new Error("BRIDGE_TOKEN must be configured and non-empty.");
  }

  const store =
    options.store ||
    createStore({
      dataDir: options.dataDir,
      targetRepoPath: options.targetRepoPath,
      getTargetRepoPath: options.getTargetRepoPath
    });

  const handleRequest = async (req, res) => {
    const origin = req.headers.origin;
    const corsHeaders = {};

    if (origin) {
      if (!isAllowedOrigin(origin)) {
        sendJson(res, 403, { error: "Forbidden origin" });
        return;
      }
      corsHeaders["Access-Control-Allow-Origin"] = origin;
      corsHeaders["Access-Control-Allow-Methods"] = "GET, POST, PATCH, DELETE, OPTIONS";
      corsHeaders["Access-Control-Allow-Headers"] = "Content-Type, X-Bridge-Token, Accept";
      corsHeaders["Vary"] = "Origin";
    }

    if (req.method === "OPTIONS") {
      res.writeHead(204, corsHeaders);
      res.end();
      return;
    }

    // Validate X-Bridge-Token on every non-OPTIONS request
    const providedToken = req.headers["x-bridge-token"];
    if (!tokensMatch(token, providedToken)) {
      sendJson(
        res,
        401,
        {
          error: "Unauthorized: invalid or missing X-Bridge-Token header",
          serverRunning: true
        },
        corsHeaders
      );
      return;
    }

    try {
      const url = new URL(req.url || "/", `http://${HOST}`);
      const pathname = url.pathname.replace(/\/+$/, "") || "/";
      const method = (req.method || "GET").toUpperCase();

      // GET /health
      if (method === "GET" && pathname === "/health") {
        await store.ensureInitialized();
        const repo = await store.getRepoStatus();
        sendJson(
          res,
          200,
          {
            ok: true,
            version: "1.0.0",
            host: HOST,
            repo
          },
          corsHeaders
        );
        return;
      }

      // GET /threads?q=keyword
      if (method === "GET" && pathname === "/threads") {
        const q = url.searchParams.get("q") || "";
        const result = await store.listThreads(q);
        sendJson(res, 200, result, corsHeaders);
        return;
      }

      // POST /threads
      if (method === "POST" && pathname === "/threads") {
        const body = await readJsonBody(req);
        const result = await store.createThread(body);
        sendJson(res, 201, result, corsHeaders);
        return;
      }

      // Match /threads/:id and /threads/:id/<action>
      const threadMatch = pathname.match(/^\/threads\/([^/]+)(?:\/([^/]+))?$/);
      if (threadMatch) {
        const threadId = decodeURIComponent(threadMatch[1]);
        const action = threadMatch[2] ? decodeURIComponent(threadMatch[2]) : null;

        // GET /threads/:id
        if (method === "GET" && !action) {
          const thread = await store.getThread(threadId);
          sendJson(res, 200, { thread }, corsHeaders);
          return;
        }

        // PATCH /threads/:id
        if (method === "PATCH" && !action) {
          const body = await readJsonBody(req);
          const result = await store.updateThread(threadId, body);
          sendJson(res, 200, result, corsHeaders);
          return;
        }

        // DELETE /threads/:id
        if (method === "DELETE" && !action) {
          const result = await store.deleteThread(threadId);
          sendJson(res, 200, result, corsHeaders);
          return;
        }

        // POST /threads/:id/messages
        if (method === "POST" && action === "messages") {
          const body = await readJsonBody(req);
          const result = await store.appendMessages(threadId, body);
          sendJson(res, 200, result, corsHeaders);
          return;
        }

        // POST /threads/:id/clear
        if (method === "POST" && action === "clear") {
          const body = await readJsonBody(req);
          const result = await store.clearThread(threadId, body);
          sendJson(res, 200, result, corsHeaders);
          return;
        }

        // GET /threads/:id/handoff?limit=12&diff=true
        if (method === "GET" && action === "handoff") {
          const limit = url.searchParams.get("limit") || "12";
          const includeDiff = parseBoolParam(url.searchParams.get("diff"), false);
          const format = (url.searchParams.get("format") || "").toLowerCase();
          const wantsJson =
            format === "json" ||
            String(req.headers.accept || "").includes("application/json");

          const result = await store.buildHandoff(threadId, limit, includeDiff);
          if (wantsJson) {
            sendJson(res, 200, result, corsHeaders);
          } else {
            sendText(res, 200, result.markdown, "text/markdown; charset=utf-8", {
              ...corsHeaders,
              "Content-Disposition": `inline; filename="${result.filename}"`
            });
          }
          return;
        }

        // GET /threads/:id/export
        if (method === "GET" && action === "export") {
          const format = (url.searchParams.get("format") || "").toLowerCase();
          const result = await store.buildExport(threadId);
          if (format === "json") {
            sendJson(res, 200, result, corsHeaders);
          } else {
            sendText(res, 200, result.markdown, "text/markdown; charset=utf-8", {
              ...corsHeaders,
              "Content-Disposition": `attachment; filename="${result.filename}"`
            });
          }
          return;
        }
      }

      sendJson(res, 404, { error: `Not found: ${method} ${pathname}` }, corsHeaders);
    } catch (err) {
      const statusCode =
        err && Number.isInteger(err.statusCode) && err.statusCode >= 400 && err.statusCode < 600
          ? err.statusCode
          : 500;
      const message =
        statusCode === 500 ? "Internal server error" : err.message || "Request error";
      if (statusCode === 500) {
        console.error("[claude-local-bridge] Error:", err);
      }
      sendJson(res, statusCode, { error: message }, corsHeaders);
    }
  };

  const server = http.createServer(handleRequest);

  return { server, store, host: HOST, handleRequest };
}

async function startCliServer() {
  const { env, envPath, created } = loadEnv();
  const port = Number.parseInt(env.PORT, 10) || 47800;
  const dataDir = env.DATA_DIR
    ? path.resolve(env.DATA_DIR)
    : path.resolve(__dirname, "..", "data");

  if (!env.BRIDGE_TOKEN) {
    console.error(`[claude-local-bridge] Missing BRIDGE_TOKEN in ${envPath}`);
    process.exit(1);
  }

  const { server, store } = createBridgeServer({
    token: env.BRIDGE_TOKEN,
    dataDir,
    targetRepoPath: env.TARGET_REPO_PATH
  });

  await store.ensureInitialized();
  const repo = await store.getRepoStatus();

  server.listen(port, HOST, () => {
    console.log("");
    console.log("==============================================================");
    console.log("  Local Claude Continuity Bridge Server");
    console.log("==============================================================");
    console.log(`  Listening : http://${HOST}:${port}  (loopback only)`);
    console.log(`  Data dir  : ${store.dataDir}`);
    console.log(`  Env file  : ${envPath}${created ? "  (auto-created)" : ""}`);
    console.log(
      `  Git repo  : ${
        repo.validGitRepo
          ? `${repo.repoName} (${repo.branch})`
          : repo.configured
            ? `Not ready (${repo.warning})`
            : "Not configured (optional TARGET_REPO_PATH in server/.env)"
      }`
    );
    if (created) {
      console.log("");
      console.log(`  BRIDGE_TOKEN=${env.BRIDGE_TOKEN}`);
      console.log("  Paste this token into the Chrome/Brave Side Panel Settings.");
    } else {
      const masked =
        env.BRIDGE_TOKEN.length > 8
          ? `${env.BRIDGE_TOKEN.slice(0, 4)}...${env.BRIDGE_TOKEN.slice(-4)}`
          : "****";
      console.log(`  Token     : loaded from server/.env (${masked})`);
    }
    console.log("==============================================================");
    console.log("  Press Ctrl+C to stop.");
    console.log("");
  });

  server.on("error", (err) => {
    if (err && err.code === "EADDRINUSE") {
      console.error(
        `[claude-local-bridge] Port ${port} on ${HOST} is already in use. Is the bridge server already running?`
      );
      process.exit(1);
    }
    console.error("[claude-local-bridge] Server error:", err);
    process.exit(1);
  });

  const shutdown = () => {
    console.log("\n[claude-local-bridge] Shutting down...");
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 2000).unref();
  };

  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

if (require.main === module) {
  startCliServer().catch((err) => {
    console.error("[claude-local-bridge] Failed to start:", err);
    process.exit(1);
  });
}

module.exports = { createBridgeServer, HOST };
