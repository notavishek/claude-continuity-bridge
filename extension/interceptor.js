/**
 * MAIN-world fetch interceptor for claude.ai.
 * Wraps window.fetch without altering or blocking page requests/responses,
 * clones chat completion streams, accumulates assistant text chunks,
 * and posts completed turns via window.postMessage to the isolated content script.
 */
(() => {
  "use strict";

  const INSTALL_FLAG = "__CLAUDE_LOCAL_BRIDGE_INTERCEPTOR_V1__";
  const SOURCE_TAG = "claude-local-bridge-interceptor";

  if (typeof window !== "undefined" && window[INSTALL_FLAG]) {
    return;
  }

  const CHAT_ENDPOINT_RE =
    /\/api\/(?:organizations\/[^/]+\/)?chat_conversations\/([^/?#]+)\/(?:completion|retry_completion|messages?)(?:$|\?)/i;
  const LEGACY_APPEND_RE = /\/api\/append_message(?:$|\?)/i;

  function fnv1aHash(str) {
    let hash = 0x811c9dc5;
    const input = String(str || "");
    for (let i = 0; i < input.length; i++) {
      hash ^= input.charCodeAt(i);
      hash = Math.imul(hash, 0x01000193);
    }
    return (hash >>> 0).toString(16).padStart(8, "0");
  }

  function extractRequestMeta(input, init) {
    let url = "";
    let method = "GET";

    if (typeof input === "string") {
      url = input;
    } else if (input instanceof URL) {
      url = input.href;
    } else if (input && typeof input.url === "string") {
      url = input.url;
      method = input.method || "GET";
    }

    if (init && init.method) {
      method = init.method;
    }

    method = String(method || "GET").toUpperCase();

    if (method !== "POST") return null;

    let conversationId = null;
    const match = url.match(CHAT_ENDPOINT_RE);
    if (match) {
      conversationId = match[1];
    } else if (LEGACY_APPEND_RE.test(url)) {
      conversationId = "legacy";
    } else {
      return null;
    }

    return { url, method, conversationId };
  }

  function extractUserTextFromPayload(payload) {
    if (!payload || typeof payload !== "object") return "";

    if (typeof payload.prompt === "string" && payload.prompt.trim()) {
      return payload.prompt.trim();
    }
    if (typeof payload.text === "string" && payload.text.trim()) {
      return payload.text.trim();
    }
    if (typeof payload.content === "string" && payload.content.trim()) {
      return payload.content.trim();
    }
    if (Array.isArray(payload.content)) {
      const parts = payload.content
        .filter((b) => b && b.type === "text" && typeof b.text === "string")
        .map((b) => b.text);
      if (parts.length) return parts.join("\n").trim();
    }
    if (payload.message && typeof payload.message.content === "string") {
      return payload.message.content.trim();
    }
    return "";
  }

  function parseUserTurnFromBodyText(bodyText, meta) {
    if (!bodyText || typeof bodyText !== "string") return null;
    let payload;
    try {
      payload = JSON.parse(bodyText);
    } catch (_) {
      return null;
    }

    const content = extractUserTextFromPayload(payload);
    if (!content) return null;

    const convId = payload.conversation_uuid || meta.conversationId || "unknown";
    const explicitId =
      payload.uuid || payload.message_uuid || payload.message_id || payload.id || null;
    const parentId = payload.parent_message_uuid || "";
    const id = explicitId
      ? String(explicitId)
      : `user_${convId}_${parentId ? parentId.slice(0, 12) : Date.now()}_${fnv1aHash(content)}`;

    return {
      id,
      role: "user",
      content,
      conversationId: String(convId),
      timestamp: new Date().toISOString()
    };
  }

  /**
   * Stateful SSE parser handling both Anthropic Messages-style streaming events
   * (content_block_start / content_block_delta text_delta, skipping thinking/tool_use)
   * and classic claude.ai completion chunks ({ type: "completion", completion: "..." }).
   */
  function createSseAccumulator(conversationId) {
    let buffer = "";
    let currentEvent = "";
    let dataLines = [];
    let activeBlockType = "text";
    let messageId = null;
    const textChunks = [];

    function processDataPayload(rawData) {
      const trimmed = rawData.trim();
      if (!trimmed || trimmed === "[DONE]") return;

      let json;
      try {
        json = JSON.parse(trimmed);
      } catch (_) {
        return;
      }
      if (!json || typeof json !== "object") return;

      // Capture upstream message ID wherever present
      const candidateId =
        json.message_uuid ||
        json.uuid ||
        (json.message && (json.message.uuid || json.message.id)) ||
        (json.type === "message_start" && json.id) ||
        null;
      if (candidateId && !messageId) {
        messageId = String(candidateId);
      }

      const eventType = json.type || currentEvent;

      // Track Anthropic content block type so we skip internal thinking/tool JSON
      if (eventType === "content_block_start" && json.content_block) {
        activeBlockType = json.content_block.type || "text";
        if (activeBlockType === "text" && typeof json.content_block.text === "string" && json.content_block.text) {
          textChunks.push(json.content_block.text);
        }
        return;
      }

      if (eventType === "content_block_stop") {
        activeBlockType = "text";
        return;
      }

      // Anthropic Messages API streaming delta
      if (eventType === "content_block_delta" && json.delta && typeof json.delta === "object") {
        const deltaType = json.delta.type || "";
        if (deltaType === "text_delta" && typeof json.delta.text === "string") {
          textChunks.push(json.delta.text);
        } else if (!deltaType && activeBlockType === "text" && typeof json.delta.text === "string") {
          textChunks.push(json.delta.text);
        }
        return;
      }

      // Classic claude.ai completion SSE chunk
      if (typeof json.completion === "string" && json.completion.length > 0) {
        textChunks.push(json.completion);
        return;
      }

      // Alternate delta shape
      if (
        json.delta &&
        typeof json.delta === "object" &&
        json.delta.type === "text_delta" &&
        typeof json.delta.text === "string"
      ) {
        textChunks.push(json.delta.text);
      }
    }

    function flushEvent() {
      if (dataLines.length > 0) {
        processDataPayload(dataLines.join("\n"));
      }
      currentEvent = "";
      dataLines = [];
    }

    function feed(chunkText) {
      if (!chunkText) return;
      buffer += chunkText;

      const lines = buffer.split(/\r?\n/);
      buffer = lines.pop() || "";

      for (const line of lines) {
        if (line === "") {
          flushEvent();
          continue;
        }
        if (line.startsWith(":")) {
          // SSE comment / keep-alive ping
          continue;
        }
        if (line.startsWith("event:")) {
          currentEvent = line.slice(6).trim();
        } else if (line.startsWith("data:")) {
          dataLines.push(line.slice(5).trimStart());
        }
      }
    }

    function finish() {
      if (buffer) {
        const tail = buffer;
        buffer = "";
        if (tail.startsWith("data:")) {
          dataLines.push(tail.slice(5).trimStart());
        }
      }
      flushEvent();

      const content = textChunks.join("").trim();
      if (!content) return null;

      const convId = String(conversationId || "unknown");
      const id = messageId || `asst_${convId}_${Date.now()}_${fnv1aHash(content)}`;
      return {
        id,
        role: "assistant",
        content,
        conversationId: convId,
        timestamp: new Date().toISOString()
      };
    }

    return { feed, finish };
  }

  function extractAssistantFromJson(json, conversationId) {
    if (!json || typeof json !== "object") return null;

    let content = "";
    if (typeof json.completion === "string") {
      content = json.completion.trim();
    } else if (Array.isArray(json.content)) {
      content = json.content
        .filter((b) => b && b.type === "text" && typeof b.text === "string")
        .map((b) => b.text)
        .join("\n")
        .trim();
    } else if (typeof json.text === "string") {
      content = json.text.trim();
    }

    if (!content) return null;
    const convId = String(conversationId || json.conversation_uuid || "unknown");
    const id =
      json.message_uuid ||
      json.uuid ||
      json.id ||
      `asst_${convId}_${Date.now()}_${fnv1aHash(content)}`;

    return {
      id: String(id),
      role: "assistant",
      content,
      conversationId: convId,
      timestamp: new Date().toISOString()
    };
  }

  function postCapturedTurn(turn) {
    if (!turn || !turn.content) return;
    try {
      window.postMessage(
        {
          source: SOURCE_TAG,
          type: "TURN_CAPTURED",
          payload: turn
        },
        window.location.origin
      );
    } catch (_) {
      // Never disrupt page execution
    }
  }

  async function inspectClonedResponse(clonedResponse, meta) {
    const contentType = (clonedResponse.headers.get("content-type") || "").toLowerCase();

    if (contentType.includes("text/event-stream") && clonedResponse.body) {
      const reader = clonedResponse.body.getReader();
      const decoder = new TextDecoder("utf-8");
      const accumulator = createSseAccumulator(meta.conversationId);

      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        if (value) {
          accumulator.feed(decoder.decode(value, { stream: true }));
        }
      }
      const trailing = decoder.decode();
      if (trailing) accumulator.feed(trailing);

      const turn = accumulator.finish();
      if (turn) postCapturedTurn(turn);
      return;
    }

    if (contentType.includes("application/json")) {
      const json = await clonedResponse.json();
      const turn = extractAssistantFromJson(json, meta.conversationId);
      if (turn) postCapturedTurn(turn);
    }
  }

  // Export helpers in Node/test environments without touching browser globals
  if (typeof module !== "undefined" && module.exports) {
    module.exports = {
      extractRequestMeta,
      parseUserTurnFromBodyText,
      createSseAccumulator,
      extractAssistantFromJson
    };
    return;
  }

  if (typeof window === "undefined" || typeof window.fetch !== "function") {
    return;
  }

  window[INSTALL_FLAG] = true;
  const originalFetch = window.fetch.bind(window);

  window.fetch = function bridgedFetch(input, init) {
    let meta = null;
    let bodyPromise = null;

    try {
      meta = extractRequestMeta(input, init);
      if (meta) {
        if (init && typeof init.body === "string") {
          bodyPromise = Promise.resolve(init.body);
        } else if (init && init.body instanceof Uint8Array) {
          bodyPromise = Promise.resolve(new TextDecoder("utf-8").decode(init.body));
        } else if (input instanceof Request) {
          // Clone synchronously before originalFetch consumes the Request body
          bodyPromise = input
            .clone()
            .text()
            .catch(() => "");
        }
      }
    } catch (_) {
      meta = null;
    }

    if (meta && bodyPromise) {
      bodyPromise
        .then((bodyText) => {
          const userTurn = parseUserTurnFromBodyText(bodyText, meta);
          if (userTurn) postCapturedTurn(userTurn);
        })
        .catch(() => {});
    }

    const fetchPromise = originalFetch(input, init);

    if (!meta) {
      return fetchPromise;
    }

    return fetchPromise.then((response) => {
      try {
        if (response && response.ok && response.body) {
          // Clone synchronously before returning response to claude.ai
          const cloned = response.clone();
          inspectClonedResponse(cloned, meta).catch(() => {});
        }
      } catch (_) {
        // Never disrupt claude.ai
      }
      return response;
    });
  };
})();
