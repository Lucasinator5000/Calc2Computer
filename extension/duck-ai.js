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
function collectAssistantText(prompt) {
  const selectors=[
    '[data-message-author-role="assistant"]','[data-role="assistant"]','[data-testid*="assistant"]',
    '[data-testid*="answer"]','[class*="assistant-message"]','[class*="message-content"]',
    '[class*="chat-message"]','[data-testid*="message"]'
  ];
  const nodes=[...document.querySelectorAll(selectors.join(','))].filter(isVisible);
  const entries=nodes.map(node=>{
    const marker=[node.getAttribute('data-testid'),node.getAttribute('data-role'),node.getAttribute('data-message-author-role'),String(node.className||'')].join(' ').toLowerCase();
    return {node,marker,text:(node.innerText||'').trim()};
  }).filter(x=>x.text.length>15&&!/user|prompt|question|human/.test(x.marker)&&x.text!==prompt&&!x.text.startsWith(prompt+'\n'));
  const outer=entries.filter(x=>!entries.some(y=>y!==x&&y.node.contains(x.node)));
  let text=outer.length?outer[outer.length-1].text:(entries.length?entries[entries.length-1].text:'');
  if(!text) {
    const main=document.querySelector('main')||document.body;
    const paras=[...main.querySelectorAll('p,[class*="prose"],[class*="markdown"]')].filter(isVisible)
      .map(n=>(n.innerText||'').trim()).filter(t=>t.length>20&&t!==prompt&&!t.startsWith(prompt));
    if(paras.length)text=paras[paras.length-1];
  }
  if(!text) {
    const body=(document.querySelector('main')?.innerText||'').trim(),at=body.lastIndexOf(prompt);
    if(at>=0)text=body.slice(at+prompt.length).replace(/^\s*(you|user)\s*/i,'').trim();
  }
  return text;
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
  const prompt=String(message.question||'').trim();
  if(!prompt)throw new Error('Question is empty.');
  const baseline=collectAssistantText(prompt);
  const input=await waitForComposer();
  if(!insertPrompt(input,prompt))throw new Error('Duck.ai did not accept the question in its composer. No request was submitted.');
  let verified=false;
  for(let i=0;i<30;i++){if(elementText(input)===prompt){verified=true;break;}await sleep(100);}
  if(!verified)throw new Error('The question did not remain in Duck.ai’s message box.');
  await sleep(250);
  const button=findSendButton(input);
  if(button)button.click();
  else {
    const form=input.closest('form');
    if(form?.requestSubmit)form.requestSubmit();
    else {
      input.dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',code:'Enter',bubbles:true}));
      input.dispatchEvent(new KeyboardEvent('keyup',{key:'Enter',code:'Enter',bubbles:true}));
    }
  }
  const started=Date.now();let latest='',stable=0,sawNew=false;
  while(Date.now()-started<150000) {
    await sleep(650);
    const current=collectAssistantText(prompt);
    if(current&&current!==baseline&&current.length>15) {
      sawNew=true;
      if(current!==latest){latest=current;stable=0;}else stable++;
      if(!isGenerating()&&stable>=4)return latest.slice(-12000);
    }
  }
  if(sawNew&&latest.length>15)return latest.slice(-12000);
  throw new Error('Duck.ai did not produce a readable new answer. The prompt was submitted, but answer extraction timed out.');
}
async function reportResult(jobId,ok,result,error) {
  try {
    await chrome.runtime.sendMessage({source:DUCK_SOURCE,type:'DUCK_AI_RESULT',jobId,ok,result,error});
  } catch(_) {}
}
