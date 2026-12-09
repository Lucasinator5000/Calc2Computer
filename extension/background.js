'use strict';
const APP_SOURCE = 'CALC2COMPUTER_APP';
const DUCK_AI = 'https://duck.ai/';
const DDG = 'https://duckduckgo.com/';
const CHAT_TAB_KEY = 'calc2computerDuckChatTab';
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

const JOB_PREFIX = 'calc2computerDuckJob:';
const DUCK_SOURCE = 'CALC2COMPUTER_DUCKAI';

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (!message) return;

  if (message.source === APP_SOURCE && message.type === 'ASK_DUCKAI') {
    startDuckAIJob(message, sender).then(sendResponse).catch(error =>
      sendResponse({ ok: false, error: error?.message || String(error) })
    );
    return true;
  }

  if (message.source === DUCK_SOURCE && message.type === 'DUCK_AI_RESULT') {
    deliverDuckAIResult(message).then(() => sendResponse({ ok: true })).catch(error =>
      sendResponse({ ok: false, error: error?.message || String(error) })
    );
    return true;
  }

  if (message.source !== APP_SOURCE) return;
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

async function startDuckAIJob(message, sender) {
  const question = String(message.payload?.question || '').trim();
  if (!question) throw new Error('Question is empty.');
  if (!sender.tab?.id) throw new Error('Could not identify the Calc2Computer browser tab.');

  const tab = await getOrCreateChatTab();
  await waitForTabComplete(tab.id, 15000);
  const jobId = 'duck-' + Date.now() + '-' + Math.random().toString(36).slice(2);
  const job = {
    appTabId: sender.tab.id,
    requestId: message.requestId || '',
    duckTabId: tab.id,
    createdAt: Date.now()
  };
  await chrome.storage.local.set({ [JOB_PREFIX + jobId]: job });

  let acknowledged = false;
  let lastError = null;
  for (let attempt = 0; attempt < 12; attempt++) {
    try {
      const response = await chrome.tabs.sendMessage(tab.id, {
        source: DUCK_SOURCE,
        type: 'ASK',
        jobId,
        question
      });
      if (response?.ok) { acknowledged = true; break; }
      lastError = new Error(response?.error || 'Duck.ai content script rejected the request.');
    } catch (error) {
      lastError = error;
      await sleep(350);
    }
  }
  if (!acknowledged) {
    await chrome.storage.local.remove(JOB_PREFIX + jobId);
    throw new Error('Could not reach the Duck.ai page script. Reload the Duck.ai tab and try again. ' +
      (lastError?.message || 'No content-script response.'));
  }
  return { ok: true, started: true, jobId };
}

async function deliverDuckAIResult(message) {
  const key = JOB_PREFIX + String(message.jobId || '');
  const saved = await chrome.storage.local.get(key);
  const job = saved[key];
  if (!job) return;
  await chrome.storage.local.remove(key);
  await chrome.tabs.sendMessage(job.appTabId, {
    source: APP_SOURCE,
    type: 'JOB_RESULT',
    requestId: job.requestId,
    ok: !!message.ok,
    result: message.result || '',
    error: message.error || ''
  });
}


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

async function waitForTabComplete(tabId, timeoutMs = 30000) {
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
    default:
      throw new Error('Unknown extension action: ' + type);
  }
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
