/**
 * Isolated DOM selectors for claude.ai.
 * Keep all site-specific selectors here so frontend updates take < 1 minute to fix.
 */
(() => {
  "use strict";

  const SELECTORS = {
    // Hidden/native file inputs used by claude.ai's composer attachment flow
    fileInput: [
      'input[type="file"][data-testid="file-upload"]',
      'input[type="file"][aria-label*="upload" i]',
      'input[type="file"][multiple]',
      'input[type="file"]'
    ],

    // Active message composer (ProseMirror contenteditable or textarea fallback)
    composer: [
      'div.ProseMirror[contenteditable="true"]',
      '[data-testid="chat-input"] [contenteditable="true"]',
      '[data-testid="chat-input"]',
      'fieldset [contenteditable="true"]',
      'div[contenteditable="true"][role="textbox"]',
      'textarea[placeholder*="Claude" i]',
      'textarea'
    ],

    // Drag-and-drop fallback target if fileInput is lazily mounted
    dropZone: [
      '[data-testid="chat-input-ssr"]',
      '[data-testid="chat-input"]',
      'fieldset',
      'form',
      'main'
    ],

    // Optional send button locator (not auto-clicked by default)
    sendButton: [
      'button[aria-label="Send message" i]',
      'button[aria-label="Send Message" i]',
      'button[data-testid="send-button"]'
    ],

    // Optional fallback DOM selectors for manual "Capture Visible Page" import
    userMessages: [
      '[data-testid="user-message"]',
      '.font-user-message'
    ],

    assistantMessages: [
      '[data-testid="assistant-message"]',
      '.font-claude-message',
      '.font-claude-response'
    ]
  };

  function queryFirst(selectorList, root = document) {
    const list = Array.isArray(selectorList) ? selectorList : [selectorList];
    for (const sel of list) {
      try {
        const el = root.querySelector(sel);
        if (el) return el;
      } catch (_) {
        // Ignore invalid selector syntax
      }
    }
    return null;
  }

  function queryAllUnique(selectorList, root = document) {
    const list = Array.isArray(selectorList) ? selectorList : [selectorList];
    const seen = new Set();
    const out = [];
    for (const sel of list) {
      try {
        const nodes = root.querySelectorAll(sel);
        for (const node of nodes) {
          if (!seen.has(node)) {
            seen.add(node);
            out.push(node);
          }
        }
      } catch (_) {
        // Ignore invalid selector
      }
    }
    return out;
  }

  window.CLAUDE_BRIDGE_SELECTORS = SELECTORS;
  window.CLAUDE_BRIDGE_DOM = { queryFirst, queryAllUnique };
})();
