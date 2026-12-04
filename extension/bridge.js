'use strict';
const APP_SOURCE = 'CALC2COMPUTER_APP';
const EXT_SOURCE = 'CALC2COMPUTER_EXTENSION';

window.addEventListener('message', (event) => {
  if (event.source !== window || !event.data || event.data.source !== APP_SOURCE) return;
  const message = event.data;
  if (message.type === 'PING') {
    window.postMessage({ source: EXT_SOURCE, type: 'PONG', ready: true, version: '1.1.0' }, '*');
    return;
  }
  chrome.runtime.sendMessage({
    source: APP_SOURCE,
    type: message.type,
    requestId: message.requestId || '',
    payload: message.payload || {}
  }).then((response) => {
    window.postMessage({
      source: EXT_SOURCE,
      type: 'RESULT',
      requestId: message.requestId || '',
      action: message.type,
      ok: !!response?.ok,
      result: response?.result || '',
      error: response?.error || ''
    }, '*');
  }).catch((error) => {
    window.postMessage({
      source: EXT_SOURCE,
      type: 'RESULT',
      requestId: message.requestId || '',
      action: message.type,
      ok: false,
      error: error?.message || String(error)
    }, '*');
  });
});

window.postMessage({
  source: EXT_SOURCE,
  type: 'STATUS',
  installed: true,
  version: '1.1.0'
}, '*');
