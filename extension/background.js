'use strict';
const APP_SOURCE = 'CALC2COMPUTER_APP';
const DUCK_AI = 'https://duck.ai/';
const DDG = 'https://duckduckgo.com/';
const CHAT_TAB_KEY = 'calc2computerDuckChatTab';
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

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

async function getSavedChatTab() {
  const saved = await chrome.storage.local.get(CHAT_TAB_KEY);
  const id = saved[CHAT_TAB_KEY];
  if (Number.isInteger(id)) {
    try {
      const tab = await chrome.tabs.get(id);
      if (tab.url && tab.url.startsWith(DUCK_AI)) return tab;
    } catch (_) {}
  }
  const matches = await chrome.tabs.query({ url: ['https://duck.ai/*'] });
  if (!matches.length) return null;
  const tab = matches.find(item => item.active) || matches[matches.length - 1];
  await chrome.storage.local.set({ [CHAT_TAB_KEY]: tab.id });
  return tab;
}

async function rememberChatTab(tab) {
  await chrome.storage.local.set({ [CHAT_TAB_KEY]: tab.id });
  return tab;
}

async function getOrCreateChatTab() {
  let tab = await getSavedChatTab();
  if (!tab) tab = await chrome.tabs.create({ url: DUCK_AI, active: true });
  else await chrome.tabs.update(tab.id, { active: true });
  return rememberChatTab(tab);
}

async function waitForTabComplete(tabId, timeoutMs = 45000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    let tab;
    try { tab = await chrome.tabs.get(tabId); }
    catch (_) { throw new Error('The Duck.ai tab was closed.'); }
    if (tab.status === 'complete') return;
    await sleep(300);
  }
  throw new Error('The page did not finish loading before the timeout.');
}

async function handleAction(type, payload) {
  switch (type) {
    case 'PING': return 'Calc2Computer extension is active.';
    case 'OPEN_DUCKAI': {
      const tab = await getOrCreateChatTab();
      await waitForTabComplete(tab.id);
      return 'Opened the current Duck.ai conversation. Questions will continue in this chat.';
    }
    case 'NEW_CHAT': {
      const tab = await chrome.tabs.create({ url: DUCK_AI, active: true });
      await rememberChatTab(tab);
      await waitForTabComplete(tab.id);
      return 'Started a fresh Duck.ai chat. Future questions will continue here.';
    }
    case 'SEARCH_DDG': {
      const query = String(payload.query || '').trim();
      if (!query) throw new Error('Search query is empty.');
      const tab = await chrome.tabs.create({
        url: DDG + '?q=' + encodeURIComponent(query),
        active: true
      });
      await waitForTabComplete(tab.id);
      return await extractDuckDuckGoResults(tab.id, query);
    }
    case 'ASK_DUCKAI':
      return await askDuckAI(String(payload.question || '').trim());
    default:
      throw new Error('Unknown extension action: ' + type);
  }
}

async function askDuckAI(question) {
  if (!question) throw new Error('Question is empty.');
  const tab = await getOrCreateChatTab();
  await waitForTabComplete(tab.id);

  const baseline = await chrome.scripting.executeScript({
    target: { tabId: tab.id },
    func: () => {
      const selectors = [
        '[data-testid*="message"]', '[data-testid*="answer"]',
        '[data-role="assistant"]', '[class*="assistant"]',
        '[class*="message-content"]', 'main article', 'main p'
      ];
      const nodes = [...document.querySelectorAll(selectors.join(','))];
      const candidates = nodes.filter(el => {
        const r = el.getBoundingClientRect();
        const t = (el.innerText || '').trim();
        const marker = ((el.getAttribute('data-testid') || '') + ' ' +
          (el.getAttribute('data-role') || '') + ' ' + (el.className || '')).toString().toLowerCase();
        return r.width > 0 && r.height > 0 && t.length > 15 &&
          !/user|prompt|question/.test(marker);
      });
      return candidates.length ? (candidates[candidates.length - 1].innerText || '').trim() : '';
    }
  });
  const previousAnswer = String(baseline?.[0]?.result || '');

  const submitted = await chrome.scripting.executeScript({
    target: { tabId: tab.id },
    args: [question],
    func: async (prompt) => {
      const started = Date.now();
      let input = null;
      while (Date.now() - started < 45000) {
        const candidates = [...document.querySelectorAll(
          'textarea, [contenteditable="true"], [role="textbox"], input[type="text"]'
        )];
        input = candidates.find(el => {
          const r = el.getBoundingClientRect();
          return r.width > 0 && r.height > 0 && !el.disabled &&
            el.getAttribute('aria-disabled') !== 'true';
        }) || null;
        if (input) break;
        await new Promise(resolve => setTimeout(resolve, 350));
      }
      if (!input) return { ok: false, error: 'Duck.ai loaded, but its message box never became available. Try opening Duck.ai manually once, then retry.' };

      input.focus();
      if (input.isContentEditable || input.getAttribute('role') === 'textbox') {
        input.textContent = prompt;
        input.dispatchEvent(new InputEvent('input', {
          bubbles: true, inputType: 'insertText', data: prompt
        }));
      } else {
        const proto = input.tagName === 'TEXTAREA'
          ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
        const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
        if (setter) setter.call(input, prompt);
        else input.value = prompt;
        input.dispatchEvent(new Event('input', { bubbles: true }));
        input.dispatchEvent(new Event('change', { bubbles: true }));
      }

      await new Promise(resolve => setTimeout(resolve, 250));
      const form = input.closest('form');
      const sendButton = [...document.querySelectorAll('button')].find(button => {
        const label = ((button.getAttribute('aria-label') || '') + ' ' +
          (button.getAttribute('title') || '') + ' ' + (button.innerText || '')).toLowerCase();
        const r = button.getBoundingClientRect();
        return r.width > 0 && r.height > 0 && !button.disabled &&
          /send|submit/.test(label);
      });
      if (sendButton) sendButton.click();
      else if (form) form.requestSubmit();
      else {
        input.dispatchEvent(new KeyboardEvent('keydown', {
          key: 'Enter', code: 'Enter', bubbles: true, cancelable: true
        }));
        input.dispatchEvent(new KeyboardEvent('keyup', {
          key: 'Enter', code: 'Enter', bubbles: true, cancelable: true
        }));
      }
      return { ok: true };
    }
  });

  const submitResult = submitted?.[0]?.result;
  if (!submitResult?.ok) throw new Error(submitResult?.error || 'Could not submit the prompt to Duck.ai.');

  const started = Date.now();
  let latest = '';
  let stablePolls = 0;
  let sawNewAnswer = false;
  while (Date.now() - started < 120000) {
    await sleep(750);
    let capture;
    try {
      const result = await chrome.scripting.executeScript({
        target: { tabId: tab.id },
        func: () => {
          const visible = el => {
            const r = el.getBoundingClientRect();
            return r.width > 0 && r.height > 0;
          };
          const nodes = [...document.querySelectorAll([
            '[data-testid*="message"]', '[data-testid*="answer"]',
            '[data-role="assistant"]', '[class*="assistant"]',
            '[class*="message-content"]', '[class*="chat-message"]',
            'main article', 'main p'
          ].join(','))].filter(visible);
          const candidates = nodes.map(el => {
            const marker = ((el.getAttribute('data-testid') || '') + ' ' +
              (el.getAttribute('data-role') || '') + ' ' + String(el.className || '')).toLowerCase();
            return { text: (el.innerText || '').trim(), marker };
          }).filter(item => item.text.length > 15 &&
            !/user|prompt|question/.test(item.marker));
          const stop = [...document.querySelectorAll('button,[role="button"]')].some(el => {
            const label = ((el.getAttribute('aria-label') || '') + ' ' +
              (el.getAttribute('title') || '') + ' ' + (el.innerText || '')).toLowerCase();
            return /stop generating|stop response|cancel generation/.test(label) && visible(el);
          });
          let text = candidates.length ? candidates[candidates.length - 1].text : '';
          if (!text) {
            const paragraphs = [...document.querySelectorAll('main p')].filter(visible);
            if (paragraphs.length) text = (paragraphs[paragraphs.length - 1].innerText || '').trim();
          }
          return { text, generating: stop };
        }
      });
      capture = result?.[0]?.result || {};
    } catch (error) {
      throw new Error('Lost access to the Duck.ai tab: ' + error.message);
    }

    const text = String(capture.text || '').trim();
    if (text && text !== previousAnswer) {
      sawNewAnswer = true;
      if (text !== latest) { latest = text; stablePolls = 0; }
      else stablePolls++;
      if (sawNewAnswer && !capture.generating && stablePolls >= 3 && latest.length > 15) {
        return latest.slice(-12000);
      }
    }
  }
  if (latest.length > 15) return latest.slice(-12000);
  throw new Error('Duck.ai did not produce a new readable answer. The prompt may not have been accepted, or Duck.ai changed its page layout.');
}

async function extractDuckDuckGoResults(tabId, query) {
  const result = await chrome.scripting.executeScript({
    target: { tabId },
    args: [query],
    func: async (searchQuery) => {
      const started = Date.now();
      let results = [];
      while (Date.now() - started < 30000) {
        const cards = [...document.querySelectorAll(
          '.result, article, [data-testid="result"], [data-layout="organic"]'
        )];
        results = cards.map(card => {
          const titleLink = card.querySelector('.result__title a, h2 a, h3 a, a[data-testid="result-title-a"]');
          const snippet = card.querySelector('.result__snippet, [data-result="snippet"], .result__body');
          const title = (titleLink?.innerText || '').trim();
          const description = (snippet?.innerText || '').trim();
          const url = titleLink?.href || '';
          return { title, description, url };
        }).filter(item => item.title && item.url && !item.url.includes('duckduckgo.com/y.js'));
        if (results.length) break;
        await new Promise(resolve => setTimeout(resolve, 500));
      }
      if (!results.length) {
        return {
          ok: false,
          error: 'DuckDuckGo loaded, but no ordinary search results were found. A consent page, network block, or layout change may be interfering.'
        };
      }
      const unique = [];
      const seen = new Set();
      for (const item of results) {
        if (seen.has(item.url)) continue;
        seen.add(item.url);
        unique.push(item);
        if (unique.length >= 7) break;
      }
      return {
        ok: true,
        text: 'WEB SEARCH: ' + searchQuery + '\n\n' + unique.map((item, index) =>
          (index + 1) + '. ' + item.title + '\n' +
          (item.description || 'No snippet available.') + '\n' + item.url
        ).join('\n\n')
      };
    }
  });
  const data = result?.[0]?.result;
  if (!data?.ok) throw new Error(data?.error || 'Could not extract DuckDuckGo results.');
  return data.text;
}
