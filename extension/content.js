/**
 * Isolated content script on claude.ai.
 * 1. Verifies window.postMessage events from the MAIN-world interceptor and relays
 *    captured turns to background.js.
 * 2. Handles RESUME_THREAD commands by attaching thread-handoff.md via DataTransfer
 *    and pre-filling Claude's composer with a concise resume instruction.
 * 3. Provides a fallback SCRAPE_VISIBLE_MESSAGES utility for importing an already-open chat.
 */
(() => {
  "use strict";

  const INTERCEPTOR_SOURCE = "claude-local-bridge-interceptor";
  const DEFAULT_RESUME_PROMPT =
    "Please review the attached thread-handoff.md file to restore context from our previous session, confirm you have loaded the current state, and let's continue from where we left off.";

  function getSelectors() {
    return window.CLAUDE_BRIDGE_SELECTORS || {
      fileInput: ['input[type="file"]'],
      composer: ['div.ProseMirror[contenteditable="true"]', 'textarea'],
      dropZone: ['fieldset', 'form', 'main'],
      userMessages: ['[data-testid="user-message"]'],
      assistantMessages: ['[data-testid="assistant-message"]']
    };
  }

  function queryFirst(list) {
    if (window.CLAUDE_BRIDGE_DOM && typeof window.CLAUDE_BRIDGE_DOM.queryFirst === "function") {
      return window.CLAUDE_BRIDGE_DOM.queryFirst(list);
    }
    for (const sel of list) {
      const el = document.querySelector(sel);
      if (el) return el;
    }
    return null;
  }

  function queryAllUnique(list) {
    if (window.CLAUDE_BRIDGE_DOM && typeof window.CLAUDE_BRIDGE_DOM.queryAllUnique === "function") {
      return window.CLAUDE_BRIDGE_DOM.queryAllUnique(list);
    }
    const set = new Set();
    const arr = [];
    for (const sel of list) {
      document.querySelectorAll(sel).forEach((el) => {
        if (!set.has(el)) {
          set.add(el);
          arr.push(el);
        }
      });
    }
    return arr;
  }

  function sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  function fnv1aHash(str) {
    let hash = 0x811c9dc5;
    const input = String(str || "");
    for (let i = 0; i < input.length; i++) {
      hash ^= input.charCodeAt(i);
      hash = Math.imul(hash, 0x01000193);
    }
    return (hash >>> 0).toString(16).padStart(8, "0");
  }

  // 1. Relay captured turns from MAIN-world interceptor to background service worker
  window.addEventListener("message", (event) => {
    if (event.source !== window) return;
    if (event.origin !== window.location.origin) return;

    const data = event.data;
    if (!data || data.source !== INTERCEPTOR_SOURCE || data.type !== "TURN_CAPTURED") {
      return;
    }

    const turn = data.payload;
    if (!turn || typeof turn.content !== "string" || !turn.content.trim()) {
      return;
    }

    try {
      chrome.runtime.sendMessage({ type: "CAPTURED_TURN", turn }, () => {
        // Consume lastError silently if service worker restarted or extension reloaded
        void chrome.runtime.lastError;
      });
    } catch (_) {
      // Extension context may be invalidated after hot-reload
    }
  });

  // 2. Attach thread-handoff.md via DataTransfer + file input (with drag-and-drop fallback)
  function attachHandoffFile(markdownText, filename = "thread-handoff.md") {
    const selectors = getSelectors();
    const file = new File([markdownText], filename, { type: "text/markdown" });
    const dt = new DataTransfer();
    dt.items.add(file);

    const fileInput = queryFirst(selectors.fileInput);
    if (fileInput) {
      fileInput.files = dt.files;
      fileInput.dispatchEvent(new Event("input", { bubbles: true }));
      fileInput.dispatchEvent(new Event("change", { bubbles: true }));
      return { attached: true, method: "fileInput" };
    }

    // Fallback: synthetic drag-and-drop onto composer / dropzone
    const dropTarget = queryFirst(selectors.dropZone) || queryFirst(selectors.composer);
    if (dropTarget) {
      const eventInit = { bubbles: true, cancelable: true, dataTransfer: dt };
      dropTarget.dispatchEvent(new DragEvent("dragenter", eventInit));
      dropTarget.dispatchEvent(new DragEvent("dragover", eventInit));
      dropTarget.dispatchEvent(new DragEvent("drop", eventInit));
      return { attached: true, method: "drop" };
    }

    return {
      attached: false,
      error: "Could not locate Claude's file upload input on this page. Check extension/selectors.js."
    };
  }

  // Pre-fill ProseMirror contenteditable or native textarea composer without auto-sending
  function fillComposer(promptText) {
    const text = String(promptText || DEFAULT_RESUME_PROMPT).trim();
    if (!text) return false;

    const selectors = getSelectors();
    const composer = queryFirst(selectors.composer);
    if (!composer) return false;

    composer.focus();

    if (composer.tagName === "TEXTAREA" || composer.tagName === "INPUT") {
      const proto =
        composer.tagName === "TEXTAREA"
          ? window.HTMLTextAreaElement.prototype
          : window.HTMLInputElement.prototype;
      const valueSetter = Object.getOwnPropertyDescriptor(proto, "value")?.set;
      if (valueSetter) {
        valueSetter.call(composer, text);
      } else {
        composer.value = text;
      }
      composer.dispatchEvent(new Event("input", { bubbles: true }));
      composer.dispatchEvent(new Event("change", { bubbles: true }));
      return true;
    }

    if (composer.isContentEditable) {
      const existing = (composer.innerText || "").trim();
      if (!existing) {
        const selection = window.getSelection();
        const range = document.createRange();
        range.selectNodeContents(composer);
        selection.removeAllRanges();
        selection.addRange(range);

        let inserted = false;
        try {
          inserted = document.execCommand("insertText", false, text);
        } catch (_) {
          inserted = false;
        }

        if (!inserted || !(composer.innerText || "").trim()) {
          composer.innerHTML = "";
          const p = document.createElement("p");
          p.textContent = text;
          composer.appendChild(p);
          composer.dispatchEvent(
            new InputEvent("input", {
              bubbles: true,
              inputType: "insertText",
              data: text
            })
          );
        }
      }
      return true;
    }

    return false;
  }

  async function handleResumeThread(message) {
    const markdown = String(message.markdown || "");
    if (!markdown.trim()) {
      return { ok: false, error: "Handoff markdown is empty." };
    }

    const attachResult = attachHandoffFile(markdown, message.filename || "thread-handoff.md");
    if (!attachResult.attached) {
      return { ok: false, error: attachResult.error };
    }

    // Give Claude's React/ProseMirror tree a moment to register the attachment chip
    await sleep(150);
    const composerFilled = fillComposer(message.resumePrompt || DEFAULT_RESUME_PROMPT);

    return {
      ok: true,
      attached: true,
      method: attachResult.method,
      composerFilled
    };
  }

  // 3. Fallback DOM scraper to import currently visible chat turns on demand
  function scrapeVisibleMessages() {
    const selectors = getSelectors();
    const userNodes = queryAllUnique(selectors.userMessages).map((el) => ({ role: "user", el }));
    const asstNodes = queryAllUnique(selectors.assistantMessages).map((el) => ({
      role: "assistant",
      el
    }));

    const combined = [...userNodes, ...asstNodes].sort((a, b) => {
      if (a.el === b.el) return 0;
      const pos = a.el.compareDocumentPosition(b.el);
      if (pos & Node.DOCUMENT_POSITION_FOLLOWING) return -1;
      if (pos & Node.DOCUMENT_POSITION_PRECEDING) return 1;
      return 0;
    });

    const convMatch = window.location.pathname.match(/\/chat\/([^/?#]+)/);
    const convId = convMatch ? convMatch[1] : "page";
    const messages = [];

    combined.forEach((item, idx) => {
      const content = (item.el.innerText || "").trim();
      if (!content) return;
      messages.push({
        id: `dom_${convId}_${idx}_${fnv1aHash(content)}`,
        role: item.role,
        content,
        conversationId: convId,
        timestamp: new Date().toISOString()
      });
    });

    return { ok: true, messages, conversationId: convId };
  }

  chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
    if (!message || typeof message !== "object") return false;

    if (message.type === "PING") {
      const selectors = getSelectors();
      sendResponse({
        ok: true,
        url: window.location.href,
        hasFileInput: Boolean(queryFirst(selectors.fileInput)),
        hasComposer: Boolean(queryFirst(selectors.composer))
      });
      return false;
    }

    if (message.type === "RESUME_THREAD") {
      handleResumeThread(message)
        .then((res) => sendResponse(res))
        .catch((err) => sendResponse({ ok: false, error: err.message || "Failed to attach handoff." }));
      return true;
    }

    if (message.type === "SCRAPE_VISIBLE_MESSAGES") {
      try {
        sendResponse(scrapeVisibleMessages());
      } catch (err) {
        sendResponse({ ok: false, error: err.message || "Failed to read visible messages." });
      }
      return false;
    }

    return false;
  });
})();
