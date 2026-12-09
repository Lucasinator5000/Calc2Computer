'use strict';
const APP_SOURCE = 'CALC2COMPUTER_APP';
const EXT_SOURCE = 'CALC2COMPUTER_EXTENSION';

window.addEventListener('message', (event) => {
  if (event.source !== window || !event.data || event.data.source !== APP_SOURCE) return;
  const message = event.data;
  if (message.type === 'PING') {
    window.postMessage({ source: EXT_SOURCE, type: 'PONG', ready: true, version: '1.3.0' }, '*');
    return;
  }
  chrome.runtime.sendMessage({
    source: APP_SOURCE,
    type: message.type,
    requestId: message.requestId || '',
    payload: message.payload || {}
  }).then((response) => {
    if (response?.started) {
      window.postMessage({source:EXT_SOURCE,type:'STARTED',requestId:message.requestId||'',action:message.type},'*');
      return;
    }
    window.postMessage({
      source: EXT_SOURCE, type: 'RESULT', requestId: message.requestId || '',
      action: message.type, ok: !!response?.ok,
      result: response?.result || '', error: response?.error || ''
    }, '*');
  }).catch((error) => {
    window.postMessage({
      source: EXT_SOURCE, type: 'RESULT', requestId: message.requestId || '',
      action: message.type, ok: false, error: error?.message || String(error)
    }, '*');
  });
});

chrome.runtime.onMessage.addListener((message) => {
  if (!message || message.source !== APP_SOURCE || message.type !== 'JOB_RESULT') return;
  window.postMessage({
    source: EXT_SOURCE, type: 'RESULT', requestId: message.requestId || '',
    action: 'ASK_DUCKAI', ok: !!message.ok,
    result: message.result || '', error: message.error || ''
  }, '*');
});

window.postMessage({source:EXT_SOURCE,type:'STATUS',installed:true,version:'1.3.0'},'*');
