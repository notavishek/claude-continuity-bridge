"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const {
  extractRequestMeta,
  parseUserTurnFromBodyText,
  createSseAccumulator,
  extractAssistantFromJson
} = require("../../extension/interceptor");

test("extractRequestMeta matches claude.ai chat POST endpoints and ignores others", () => {
  const m1 = extractRequestMeta(
    "https://claude.ai/api/organizations/org-123/chat_conversations/conv-abc/completion",
    { method: "POST" }
  );
  assert.deepEqual(m1, {
    url: "https://claude.ai/api/organizations/org-123/chat_conversations/conv-abc/completion",
    method: "POST",
    conversationId: "conv-abc"
  });

  const m2 = extractRequestMeta(
    "https://claude.ai/api/organizations/org-123/chat_conversations/conv-abc/retry_completion",
    { method: "POST" }
  );
  assert.equal(m2.conversationId, "conv-abc");

  // GET requests or non-chat endpoints must be ignored
  assert.equal(
    extractRequestMeta(
      "https://claude.ai/api/organizations/org-123/chat_conversations/conv-abc",
      { method: "GET" }
    ),
    null
  );
  assert.equal(
    extractRequestMeta("https://claude.ai/api/organizations/org-123/settings", { method: "POST" }),
    null
  );
});

test("parseUserTurnFromBodyText captures prompt cleanly without duplicating attachments", () => {
  const meta = { conversationId: "conv-42" };
  const body = JSON.stringify({
    prompt: "Add sliding window rate limiting to /otp/send",
    parent_message_uuid: "parent-0001",
    attachments: [{ file_name: "thread-handoff.md", extracted_content: "HUGE PREVIOUS LOG" }]
  });

  const turn = parseUserTurnFromBodyText(body, meta);
  assert.equal(turn.role, "user");
  assert.equal(turn.content, "Add sliding window rate limiting to /otp/send");
  assert.equal(turn.conversationId, "conv-42");
  assert.match(turn.id, /^user_conv-42_parent-0001_/);
});

test("SSE accumulator handles Anthropic content_block_delta while skipping thinking blocks", () => {
  const acc = createSseAccumulator("conv-99");

  const stream = [
    'event: message_start\ndata: {"type":"message_start","message":{"uuid":"asst-uuid-777"}}\n\n',
    'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"thinking","thinking":""}}\n\n',
    'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"thinking_delta","thinking":"Internal chain of thought"}}\n\n',
    'event: content_block_stop\ndata: {"type":"content_block_stop","index":0}\n\n',
    'event: content_block_start\ndata: {"type":"content_block_start","index":1,"content_block":{"type":"text","text":""}}\n\n',
    'event: content_block_delta\ndata: {"type":"content_block_delta","index":1,"delta":{"type":"text_delta","text":"Use Redis ZREMRANGEBYSCORE "}}\n\n',
    'event: content_block_delta\ndata: {"type":"content_block_delta","index":1,"delta":{"type":"text_delta","text":"for sliding windows."}}\n\n',
    'event: message_stop\ndata: {"type":"message_stop"}\n\n'
  ].join("");

  // Feed in tiny uneven chunks to prove boundary reassembly
  for (let i = 0; i < stream.length; i += 17) {
    acc.feed(stream.slice(i, i + 17));
  }

  const turn = acc.finish();
  assert.equal(turn.id, "asst-uuid-777");
  assert.equal(turn.role, "assistant");
  assert.equal(turn.content, "Use Redis ZREMRANGEBYSCORE for sliding windows.");
  assert.doesNotMatch(turn.content, /Internal chain of thought/);
});

test("SSE accumulator handles classic claude.ai completion chunks", () => {
  const acc = createSseAccumulator("conv-classic");
  acc.feed('event: completion\ndata: {"type":"completion","completion":"Hello ","message_uuid":"msg-c1"}\n\n');
  acc.feed('event: completion\ndata: {"type":"completion","completion":"world!"}\n\n');

  const turn = acc.finish();
  assert.equal(turn.id, "msg-c1");
  assert.equal(turn.content, "Hello world!");
});

test("extractAssistantFromJson handles non-streaming fallback", () => {
  const turn = extractAssistantFromJson(
    { uuid: "json-1", content: [{ type: "text", text: "Direct reply" }] },
    "conv-json"
  );
  assert.equal(turn.id, "json-1");
  assert.equal(turn.content, "Direct reply");
});
