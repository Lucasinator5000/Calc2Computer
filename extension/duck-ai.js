'use strict';
const DUCK_SOURCE = 'CALC2COMPUTER_DUCKAI';
const activeJobs = new Set();
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (!message || message.source !== DUCK_SOURCE || message.type !== 'ASK') return;
  if (activeJobs.has(message.jobId)) {
    sendResponse({ ok: true, duplicate: true });
    return;
  }
  activeJobs.add(message.jobId);
  runDuckAIJob(message).then(result => reportResult(message.jobId, true, result, ''))
    .catch(error => reportResult(message.jobId, false, '', error?.message || String(error)))
    .finally(() => activeJobs.delete(message.jobId));
  sendResponse({ ok: true, started: true });
});

function isVisible(element) {
  const rect = element.getBoundingClientRect(), style = getComputedStyle(element);
  return rect.width > 0 && rect.height > 0 && style.display !== 'none' && style.visibility !== 'hidden';
}
function elementText(element) {
  if (!element) return '';
  return element.isContentEditable || element.getAttribute('role') === 'textbox'
    ? (element.innerText || element.textContent || '').trim()
    : String(element.value || '').trim();
}
function findComposer() {
  const candidates = [...document.querySelectorAll('textarea,[contenteditable="true"],[role="textbox"],input[type="text"]')]
    .filter(isVisible).filter(el => {
      const meta = [el.getAttribute('aria-label'),el.getAttribute('placeholder'),el.getAttribute('data-testid'),el.getAttribute('name')].join(' ').toLowerCase();
      return !/search|filter|email|password/.test(meta);
    });
  candidates.sort((a,b) => {
    const score = el => {
      const meta = [el.getAttribute('aria-label'),el.getAttribute('placeholder'),el.getAttribute('data-testid')].join(' ').toLowerCase();
      return (/message|chat|prompt|ask/.test(meta)?100:0)+(el.isContentEditable?10:0)+Math.round(el.getBoundingClientRect().bottom/100);
    };
    return score(b)-score(a);
  });
  return candidates[0] || null;
}
async function waitForComposer(timeout=40000) {
  const start=Date.now();
  while(Date.now()-start<timeout) {
    const input=findComposer();
    if(input)return input;
    await sleep(250);
  }
  throw new Error('Duck.ai chat box was not found. Open a normal Duck.ai chat page and retry.');
}
function insertPrompt(input,prompt) {
  input.focus();
  if(input.isContentEditable||input.getAttribute('role')==='textbox') {
    try {
      const selection=window.getSelection(),range=document.createRange();
      range.selectNodeContents(input);selection.removeAllRanges();selection.addRange(range);
      document.execCommand('delete',false);
      const ok=document.execCommand('insertText',false,prompt);
      input.dispatchEvent(new InputEvent('input',{bubbles:true,inputType:'insertText',data:prompt}));
      return ok||elementText(input)===prompt;
    } catch(_) {
      input.textContent=prompt;
      input.dispatchEvent(new InputEvent('input',{bubbles:true,inputType:'insertText',data:prompt}));
      return elementText(input)===prompt;
    }
  }
  const proto=input.tagName==='TEXTAREA'?HTMLTextAreaElement.prototype:HTMLInputElement.prototype;
  const setter=Object.getOwnPropertyDescriptor(proto,'value')?.set;
  const old=input.value;
  if(input._valueTracker)input._valueTracker.setValue(old);
  if(setter)setter.call(input,prompt);else input.value=prompt;
  input.dispatchEvent(new InputEvent('input',{bubbles:true,inputType:'insertText',data:prompt}));
  input.dispatchEvent(new Event('change',{bubbles:true}));
  return elementText(input)===prompt;
}
function findSendButton(input) {
  const form=input.closest('form');
  const candidates=[...(form?[...form.querySelectorAll('button,[role="button"]')]:[]),...document.querySelectorAll('button,[role="button"]')];
  const usable=[...new Set(candidates)].filter(isVisible).filter(b=>!b.disabled&&b.getAttribute('aria-disabled')!=='true');
  const labeled=usable.find(b=>/send|submit/i.test([b.getAttribute('aria-label'),b.getAttribute('title'),b.getAttribute('data-testid'),b.innerText].join(' ')));
  if(labeled)return labeled;
  if(form) {
    const submit=form.querySelector('button[type="submit"],input[type="submit"]');
    if(submit&&isVisible(submit)&&!submit.disabled)return submit;
    const buttons=[...form.querySelectorAll('button,[role="button"]')].filter(b=>isVisible(b)&&!b.disabled);
    if(buttons.length)return buttons[buttons.length-1];
  }
  return null;
}
function readAssistantNode(node) {
  const copy = node.cloneNode(true);
  copy.querySelectorAll('button,[role="toolbar"],[data-testid*="action"],[aria-hidden="true"],h3.sr-only')
    .forEach(el => el.remove());
  return String(copy.innerText || copy.textContent || '').replace(/\\u00a0/g, ' ').trim();
}

function collectAssistantMessages() {
  // Duck.ai's current chat DOM gives each assistant turn a stable ID containing
  // "-assistant-message-" and marks its streaming state with data-activeresponse.
  const selectors = [
    'div[id*="-assistant-message-"]:not([id^="heading-"])',
    '[data-testid="assistant-message"]',
    '[data-message-author-role="assistant"]',
    '[data-role="assistant"]'
  ];
  const found = [];
  const seen = new Set();
  for (const selector of selectors) {
    for (const node of document.querySelectorAll(selector)) {
      if (!isVisible(node) || seen.has(node)) continue;
      seen.add(node);
      const text = readAssistantNode(node);
      if (text.length > 0) found.push({ node, id: node.id || '', text });
    }
  }
  // Prefer outer assistant-turn containers so nested markdown nodes are not
  // returned as separate, duplicate answers.
  return found.filter(item =>
    !found.some(other => other !== item && other.node.contains(item.node))
  );
}

function collectFallbackAssistantText(prompt) {
  const selectors = [
    '[data-testid*="assistant"]',
    '[class*="assistant-message"]',
    '[class*="message-content"]'
  ];
  const nodes = [...document.querySelectorAll(selectors.join(','))].filter(isVisible);
  const entries = nodes.map(node => readAssistantNode(node))
    .filter(text => text.length > 20 && !text.includes(prompt));
  return entries.length ? entries[entries.length - 1] : '';
}
function isGenerating() {
  return [...document.querySelectorAll('button,[role="button"]')].some(b=>{
    if(!isVisible(b))return false;
    return /stop generating|stop response|stop answering|cancel generation/i.test(
      [b.getAttribute('aria-label'),b.getAttribute('title'),b.getAttribute('data-testid'),b.innerText].join(' ')
    );
  });
}
async function runDuckAIJob(message) {
  const prompt = String(message.question || '').trim();
  if (!prompt) throw new Error('Question is empty.');

  const before = collectAssistantMessages();
  const baselineIds = new Set(before.map(item => item.id).filter(Boolean));
  const baselineTexts = new Set(before.map(item => item.text));
  const input = await waitForComposer();

  if (!insertPrompt(input, prompt))
    throw new Error('Duck.ai did not accept the question in its composer. No request was submitted.');

  let verified = false;
  for (let i = 0; i < 30; i++) {
    if (elementText(input) === prompt) { verified = true; break; }
    await sleep(100);
  }
  if (!verified) throw new Error('The question did not remain in Duck.ai’s message box.');

  await sleep(250);
  const button = findSendButton(input);
  if (button) button.click();
  else {
    const form = input.closest('form');
    if (form?.requestSubmit) form.requestSubmit();
    else {
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', bubbles: true }));
      input.dispatchEvent(new KeyboardEvent('keyup', { key: 'Enter', code: 'Enter', bubbles: true }));
    }
  }

  const started = Date.now();
  let latest = '';
  let latestNode = null;
  let stable = 0;
  let sawNew = false;
  let lastNodeCount = 0;

  while (Date.now() - started < 150000) {
    await sleep(500);
    const messages = collectAssistantMessages();
    lastNodeCount = messages.length;

    let fresh = messages.filter(item => {
      if (item.id) return !baselineIds.has(item.id);
      return !baselineTexts.has(item.text) && !item.text.includes(prompt);
    });

    // Some Duck.ai layouts reuse a message node. If so, compare its changed
    // text against the pre-submit snapshot rather than giving up.
    if (!fresh.length && messages.length) {
      fresh = messages.filter(item =>
        !baselineTexts.has(item.text) && !item.text.includes(prompt)
      );
    }

    if (!fresh.length) {
      const fallback = collectFallbackAssistantText(prompt);
      if (fallback && !baselineTexts.has(fallback)) {
        latest = fallback;
        sawNew = true;
        stable++;
        if (!isGenerating() && stable >= 5) return latest.slice(-12000);
      }
      continue;
    }

    const current = fresh[fresh.length - 1];
    if (!current.text || current.text.length < 8) continue;
    sawNew = true;

    if (current.text !== latest) {
      latest = current.text;
      latestNode = current.node;
      stable = 0;
    } else {
      stable++;
    }

    const responseState = latestNode?.getAttribute('data-activeresponse');
    const explicitlyComplete = responseState === 'true';
    const explicitlyStreaming = responseState === 'false';
    const complete = explicitlyComplete || (!explicitlyStreaming && !isGenerating());

    if (complete && stable >= 4) return latest.slice(-12000);
  }

  if (sawNew && latest.length > 15 && !isGenerating()) return latest.slice(-12000);
  throw new Error(
    'Duck.ai answer extraction timed out. Assistant message elements detected: ' +
    lastNodeCount + '. The question may have been submitted, but no completed answer was captured.'
  );
}
async function reportResult(jobId,ok,result,error) {
  try {
    await chrome.runtime.sendMessage({source:DUCK_SOURCE,type:'DUCK_AI_RESULT',jobId,ok,result,error});
  } catch(_) {}
}
