'use strict';
const APP_SOURCE = 'CALC2COMPUTER_APP';
const DUCK_AI = 'https://duck.ai/';
const DDG = 'https://duckduckgo.com/';

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (!message || message.source !== APP_SOURCE) return;
  (async () => {
    try {
      const result = await handleAction(message.type, message.payload || {});
      sendResponse({ ok: true, result: result || 'Done.' });
    } catch (error) {
      sendResponse({ ok: false, error: error?.message || String(error) });
    }
  })();
  return true;
});

async function handleAction(type, payload) {
  switch (type) {
    case 'PING': return 'Calc2Computer extension is active.';
    case 'OPEN_DUCKAI': await chrome.tabs.create({ url: DUCK_AI, active: true }); return 'Opened Duck.ai.';
    case 'NEW_CHAT': await chrome.tabs.create({ url: DUCK_AI, active: true }); return 'Opened a new Duck.ai tab.';
    case 'SEARCH_DDG': {
      const query = String(payload.query || '').trim();
      if (!query) throw new Error('Search query is empty.');
      await chrome.tabs.create({ url: DDG + '?q=' + encodeURIComponent(query), active: true });
      return 'Opened DuckDuckGo search results.';
    }
    case 'ASK_DUCKAI': return await askDuckAI(String(payload.question || '').trim());
    default: throw new Error('Unknown extension action: ' + type);
  }
}

async function waitForTabComplete(tabId, timeoutMs = 25000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const tab = await chrome.tabs.get(tabId);
    if (tab.status === 'complete') return;
    await new Promise(resolve => setTimeout(resolve, 250));
  }
  throw new Error('Duck.ai did not finish loading in time.');
}

async function askDuckAI(question) {
  if (!question) throw new Error('Question is empty.');
  const tab = await chrome.tabs.create({ url: DUCK_AI, active: true });
  await waitForTabComplete(tab.id);
  await new Promise(resolve => setTimeout(resolve, 1400));

  const submitted = await chrome.scripting.executeScript({
    target: { tabId: tab.id },
    args: [question],
    func: (prompt) => {
      const candidates = [
        ...document.querySelectorAll('textarea, [contenteditable="true"], input[type="text"]')
      ];
      const visible = candidates.find(el => {
        const r = el.getBoundingClientRect();
        return r.width > 0 && r.height > 0 && !el.disabled;
      });
      if (!visible) return { ok: false, error: 'Could not find Duck.ai message input. Its page layout may have changed.' };
      visible.focus();
      if (visible.isContentEditable) {
        visible.textContent = prompt;
        visible.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: prompt }));
      } else {
        const setter = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(visible), 'value')?.set;
        if (setter) setter.call(visible, prompt); else visible.value = prompt;
        visible.dispatchEvent(new Event('input', { bubbles: true }));
        visible.dispatchEvent(new Event('change', { bubbles: true }));
      }
      const form = visible.closest('form');
      const buttons = [...document.querySelectorAll('button')];
      const send = buttons.find(b => {
        const label = ((b.getAttribute('aria-label') || '') + ' ' + (b.textContent || '')).toLowerCase();
        return /send|submit/.test(label) && !b.disabled;
      });
      if (send) send.click();
      else if (form) form.requestSubmit();
      else visible.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', bubbles: true }));
      return { ok: true };
    }
  });
  if (!submitted?.[0]?.result?.ok) throw new Error(submitted?.[0]?.result?.error || 'Could not submit the question to Duck.ai.');

  const started = Date.now();
  let previous = '';
  let stable = 0;
  while (Date.now() - started < 110000) {
    await new Promise(resolve => setTimeout(resolve, 1800));
    const captured = await chrome.scripting.executeScript({
      target: { tabId: tab.id },
      func: () => {
        const selectors = [
          '[data-testid*="answer"]', '[data-testid*="message"]',
          '[class*="message-content"]', '[class*="chat-message"]',
          'main'
        ];
        const texts = [];
        for (const selector of selectors) {
          for (const el of document.querySelectorAll(selector)) {
            const text = (el.innerText || '').trim();
            if (text.length > 40) texts.push(text);
          }
        }
        const body = (document.body?.innerText || '').trim();
        if (body.length > 40) texts.push(body);
        return texts.sort((a, b) => b.length - a.length)[0] || '';
      }
    });
    const text = String(captured?.[0]?.result || '').trim();
    if (text && text !== previous) { previous = text; stable = 0; }
    else if (text) stable++;
    if (text.length > 100 && stable >= 2) return text.slice(-12000);
  }
  if (previous.length > 100) return previous.slice(-12000);
  throw new Error('Duck.ai did not provide capturable answer text before timeout. The site may require interaction or may have changed its layout.');
}
