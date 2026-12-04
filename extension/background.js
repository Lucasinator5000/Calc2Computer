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
      const nodes = [...document.querySelectorAll('[data-testid*="message"],[data-testid*="answer"],[data-role="assistant"],[class*="assistant"],[class*="message-content"]')];
      const items = nodes.filter(el => {
        const r = el.getBoundingClientRect();
        const mark = ((el.getAttribute('data-testid') || '') + ' ' + (el.getAttribute('data-role') || '') + ' ' + String(el.className || '')).toLowerCase();
        return r.width && r.height && (el.innerText || '').trim().length > 15 && !/user|prompt|question/.test(mark);
      });
      return items.length ? (items[items.length - 1].innerText || '').trim() : '';
    }
  });
  const previousAnswer = String(baseline?.[0]?.result || '');
  const submitted = await chrome.scripting.executeScript({
    target: { tabId: tab.id },
    args: [question],
    func: async prompt => {
      const visible = el => {
        const r = el.getBoundingClientRect(), s = getComputedStyle(el);
        return r.width > 0 && r.height > 0 && s.display !== 'none' && s.visibility !== 'hidden' &&
          !el.disabled && el.getAttribute('aria-disabled') !== 'true';
      };
      const readText = el => el.isContentEditable || el.getAttribute('role') === 'textbox'
        ? (el.innerText || el.textContent || '') : (el.value || '');
      const started = Date.now();
      let input = null;
      while (Date.now() - started < 45000) {
        const candidates = [...document.querySelectorAll('textarea,[contenteditable="true"],[role="textbox"]')]
          .filter(visible)
          .filter(el => !/search|filter/i.test((el.getAttribute('aria-label') || '') + ' ' +
            (el.getAttribute('placeholder') || '') + ' ' + (el.getAttribute('data-testid') || '')));
        if (candidates.length) {
          candidates.sort((a,b) => {
            const score = el => /message|chat|prompt|ask/i.test((el.getAttribute('aria-label') || '') + ' ' + (el.getAttribute('placeholder') || '')) ? 1 : 0;
            return score(b)-score(a) || b.getBoundingClientRect().bottom-a.getBoundingClientRect().bottom;
          });
          input = candidates[0];
          break;
        }
        await new Promise(r => setTimeout(r, 300));
      }
      if (!input) return {ok:false,error:'Duck.ai loaded, but no visible chat composer was found.'};
      input.focus();
      let inserted = false;
      try {
        if (input.isContentEditable || input.getAttribute('role') === 'textbox') {
          const sel = window.getSelection(), range = document.createRange();
          range.selectNodeContents(input); sel.removeAllRanges(); sel.addRange(range);
          inserted = document.execCommand('insertText', false, prompt);
        } else if (input.tagName === 'TEXTAREA') {
          input.setRangeText(prompt, 0, input.value.length, 'end');
          input.dispatchEvent(new InputEvent('input',{bubbles:true,inputType:'insertText',data:prompt}));
          inserted = true;
        }
      } catch (_) {}
      if (!inserted || readText(input).trim() !== prompt.trim()) {
        if (input.isContentEditable || input.getAttribute('role') === 'textbox') {
          input.focus(); input.textContent = prompt;
          input.dispatchEvent(new InputEvent('input',{bubbles:true,inputType:'insertText',data:prompt}));
        } else {
          const proto = input.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
          const setter = Object.getOwnPropertyDescriptor(proto,'value')?.set;
          if (setter) setter.call(input,prompt); else input.value = prompt;
          input.dispatchEvent(new InputEvent('input',{bubbles:true,inputType:'insertText',data:prompt}));
          input.dispatchEvent(new Event('change',{bubbles:true}));
        }
      }
      let actual = '';
      for (let i=0;i<20;i++) {
        actual = readText(input).trim();
        if (actual === prompt.trim()) break;
        await new Promise(r => setTimeout(r,100));
      }
      if (actual !== prompt.trim()) return {ok:false,error:'Duck.ai rejected the inserted text. No message was sent.'};
      await new Promise(r => setTimeout(r,350));
      const form = input.closest('form');
      let send = form?.querySelector('button[type="submit"],button[data-testid*="send"]');
      const isVisible = el => el && visible(el);
      if (!isVisible(send)) {
        send = [...document.querySelectorAll('button,[role="button"]')].find(el => {
          const label = ((el.getAttribute('aria-label') || '')+' '+(el.getAttribute('title') || '')+' '+
            (el.getAttribute('data-testid') || '')+' '+(el.innerText || '')).toLowerCase();
          return visible(el) && /send|submit/.test(label);
        });
      }
      if (send && !send.disabled) send.click();
      else if (form?.requestSubmit) form.requestSubmit();
      else return {ok:false,error:'The question is in Duck.ai, but its Send button was not found.'};
      return {ok:true};
    }
  });
  const submit = submitted?.[0]?.result;
  if (!submit?.ok) throw new Error(submit?.error || 'Could not insert the prompt into Duck.ai.');
  const started = Date.now();
  let latest = '', stable = 0;
  while (Date.now()-started < 120000) {
    await sleep(750);
    const result = await chrome.scripting.executeScript({
      target:{tabId:tab.id},
      func:() => {
        const visible = el => {const r=el.getBoundingClientRect();return r.width>0&&r.height>0;};
        const nodes=[...document.querySelectorAll('[data-testid*="message"],[data-testid*="answer"],[data-role="assistant"],[class*="assistant"],[class*="message-content"],[class*="chat-message"]')].filter(visible);
        const candidates=nodes.map(el=>{
          const mark=((el.getAttribute('data-testid')||'')+' '+(el.getAttribute('data-role')||'')+' '+String(el.className||'')).toLowerCase();
          return {text:(el.innerText||'').trim(),mark};
        }).filter(x=>x.text.length>15&&!/user|prompt|question/.test(x.mark));
        const generating=[...document.querySelectorAll('button,[role="button"]')].some(el=>{
          const label=((el.getAttribute('aria-label')||'')+' '+(el.getAttribute('title')||'')+' '+(el.innerText||'')).toLowerCase();
          return /stop generating|stop response|cancel generation/.test(label)&&visible(el);
        });
        return {text:candidates.length?candidates[candidates.length-1].text:'',generating};
      }
    });
    const capture=result?.[0]?.result||{}, text=String(capture.text||'').trim();
    if(text&&text!==previousAnswer){
      if(text!==latest){latest=text;stable=0;}else stable++;
      if(!capture.generating&&stable>=3&&latest.length>15)return latest.slice(-12000);
    }
  }
  if(latest.length>15)return latest.slice(-12000);
  throw new Error('Duck.ai accepted the prompt, but no new answer was detected before timeout.');
}

async function extractDuckDuckGoResults(tabId, query) {
  const result = await chrome.scripting.executeScript({
    target:{tabId},
    args:[query],
    func:async searchQuery => {
      const started=Date.now();
      let found=[];
      while(Date.now()-started<30000){
        const cards=[...document.querySelectorAll('.result,article,[data-testid="result"],[data-layout="organic"]')];
        found=cards.map(card=>{
          const a=card.querySelector('.result__title a,h2 a,h3 a,a[data-testid="result-title-a"]');
          const snip=card.querySelector('.result__snippet,[data-result="snippet"],.result__body,[data-testid*="snippet"]');
          const title=(a?.innerText||'').replace(/\s+/g,' ').trim();
          const description=(snip?.innerText||'').replace(/\s+/g,' ').trim();
          let site='';
          try{
            const u=new URL(a?.href||'');
            const redirect=u.searchParams.get('uddg');
            site=(redirect?new URL(redirect):u).hostname.replace(/^www\./i,'');
          }catch(_){}
          return {title,description,site};
        }).filter(x=>x.title&&x.site);
        if(found.length)break;
        await new Promise(r=>setTimeout(r,450));
      }
      if(!found.length)return {ok:false,error:'DuckDuckGo loaded, but its result cards could not be parsed.'};
      const unique=[],seen=new Set();
      for(const item of found){
        const key=item.site+'|'+item.title;
        if(seen.has(key))continue;
        seen.add(key);unique.push(item);
        if(unique.length>=6)break;
      }
      const lines=unique.map((item,i)=>{
        const snippet=(item.description||'No summary was provided by the search result.')
          .replace(/https?:\/\/\S+/g,'').slice(0,190);
        return (i+1)+'. '+item.title+'\nSITE: '+item.site+'\n'+snippet;
      });
      return {ok:true,text:'WEB SEARCH: '+searchQuery+'\n\n'+lines.join('\n\n')};
    }
  });
  const data=result?.[0]?.result;
  if(!data?.ok)throw new Error(data?.error||'Could not extract DuckDuckGo results.');
  return data.text;
}
