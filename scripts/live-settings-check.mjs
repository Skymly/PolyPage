/** Exercise Options import, page initialization, settings broadcasts, and
 * worker recovery using a new profile and a synthetic loopback document. */
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { setTimeout as sleep } from 'node:timers/promises';
import { openFixtureBrowser } from './chromium-fixture.mjs';

const calls = [];
const mixed = '가나다라 abcdefghijkl';
const korean = '안녕하세요 이 문장은 한국어입니다';
const server = createServer(async (req, res) => {
  if (req.url === '/translate' && req.method === 'POST') {
    const body = [];
    for await (const chunk of req) body.push(chunk);
    const { q, source } = JSON.parse(Buffer.concat(body));
    calls.push({ q, source });
    res.writeHead(200, { 'content-type': 'application/json' });
    return res.end(JSON.stringify({ translations:q.map(() => '译文示例') }));
  }
  const text = req.url.startsWith('/mixed') ? mixed : korean;
  res.writeHead(200, { 'content-type': 'text/html;charset=utf-8' });
  res.end(`<p>${text}</p><p style="margin-top:5000px">${text}!</p>`);
});
async function until(label, test) {
  for (let i=0; i<120; i++) {
    const result = await test();
    if (result) return result;
    await sleep(50);
  }
  throw Error(`Timed out: ${label} (${JSON.stringify(calls)})`);
}

let browser;
try {
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const origin = `http://127.0.0.1:${server.address().port}`;
  browser = await openFixtureBrowser();
  const optionsURL = `chrome-extension://${browser.extensionId}/options/options.html`;
  const opts = await browser.page(optionsURL);
  const ready = () => until('options', () => opts.eval(`!!document.querySelector('.provider-row')`));
  await ready();
  const seed = {
    schemaVersion:6, activeProviderId:'local', cacheEnabled:false, autoTranslate:true,
    defaultDisplayMode:'bilingual', languageDetection:'auto', defaultTargetLanguage:'French',
    translationMemory:{enabled:false,maxEntries:100},
    providers:[{id:'local', type:'custom-http', enabled:true, name:'Local', method:'POST',
      baseUrl:origin+'/translate', sourceLanguage:'auto', targetLanguage:'French',
      bodyTemplate:'{"q":{{texts}},"source":"{{sourceLanguage}}"}', responsePath:'translations'}],
    siteRules:[{id:'wild',match:['*.0.0.1'],viewportOnly:true}, {id:'exact',match:['127.0.0.1'],viewportOnly:false}],
  };
  const send = cmd => opts.eval(`chrome.runtime.sendMessage(${JSON.stringify(cmd)})`);
  const get = async () => (await send({type:'get-full-settings'})).settings;
  const save = async changes => assert.equal((await send({type:'save-settings',settings:{...await get(),...changes}})).ok,true);
  await opts.eval(`(() => {
    window.confirm=()=>true;
    const input=document.getElementById('import-file'), data=new DataTransfer();
    data.items.add(new File([${JSON.stringify(JSON.stringify(seed))}],'settings.json',{type:'application/json'}));
    input.files=data.files;
    input.dispatchEvent(new Event('change',{bubbles:true}));
  })()`);
  const rule = async () => (await get()).siteRules.find(r=>r.id==='exact');
  await until('explicit false imported', async () => (await rule())?.viewportOnly === false);
  // The worker commits before the import reply reaches renderRules(). Wait
  // for the actual editable row, including after navigation to a new document.
  const edit = async () => {
    const result = await until('exact rule editor', () => opts.eval(`(() => {
      const row=[...document.querySelectorAll('.rule-row')].find(el=>el.textContent.includes('127.0.0.1'));
      if (!row) return null;
      row.querySelector('button').click();
      return { value:document.querySelector('#r-viewport').value };
    })()`));
    return result.value;
  };
  const reload = async () => {
    await opts.eval('window.previousDocument=true');
    await opts.send('Page.reload');
    await until('reloaded options', () => opts.eval(`!window.previousDocument && !!document.querySelector('.provider-row')`));
  };
  assert.equal(await edit(), 'false');
  await opts.eval(`document.querySelector('#r-minlen').value='7';document.querySelector('#rule-save').click();document.querySelector('#save').click()`);
  await until('edited',async () => (await rule()).minTextLength===7);
  await reload();
  assert.equal(await edit(), 'false');
  const open = async path => {
    calls.length = 0;
    const url = origin+path;
    const page = await browser.page(url);
    const tab = await until('tab',()=>opts.eval(`chrome.tabs.query({}).then(t=>t.find(x=>x.url===${JSON.stringify(url)})?.id)`));
    const state = () => opts.eval(`chrome.tabs.sendMessage(${tab},{type:'wt:get-state'},{frameId:0}).catch(()=>null)`);
    await until('auto-translate',async () => (await state())?.translated>=1);
    return { page, state, url, tab };
  };
  const { page, state, url, tab } = await open('/mixed');
  await until('full page',async () => (await state()).translated===2);
  assert.equal((await state()).viewportOnly,false);
  assert.equal((await state()).pageLanguage,'ko');
  assert.deepEqual(calls,[{q:[mixed,mixed+'!'],source:'auto'}]);
  const contextId=await page.contentWorld();
  const isolated = expr=>page.eval(expr,{contextId});
  await isolated(`globalThis.arrivals=[];chrome.runtime.onMessage.addListener(m=>{
    if(m.type==='wt:settings-changed') arrivals.push(m.settings.languageDetection);
    if(m.type==='wt:resume-inflight') globalThis.resume=m.tasks;
  })`);
  await save({languageDetection:'off',minTextLength:45});
  await until('live disable',async () => (await state()).pageLanguage===null);
  await save({selectionSpeak:false});
  await until('both broadcasts',async () => (await isolated('arrivals.length'))>=2);
  assert.deepEqual(await isolated('arrivals'),['off','off']);
  await sleep(300);
  assert.equal(calls.length,1);
  assert.equal((await state()).active,true);
  assert.equal((await state()).translated,2);
  console.log('25% Hangul: ko visible, auto sent; exact false overrides wildcard true. Two broadcasts, no duplicate requests.');

  const records = [
    ['late',90,'inflight',url], ['completed',10,'done',url],
    ['other',20,'inflight',url+'/other'], ['early',30,'inflight',url],
  ].map(([taskKey,ts,state,pageUrl])=>({taskKey,ts,state,pageUrl,tabId:tab,frameId:0,textHash:'hash-'+taskKey,recordId:'row-'+taskKey}));
  await opts.eval(`new Promise((resolve,reject)=>{
    const open=indexedDB.open('polypage-tasktable');
    open.onsuccess=()=>{
      const db=open.result, tx=db.transaction('tasks','readwrite');
      for(const row of ${JSON.stringify(records)}) tx.objectStore('tasks').add(row);
      tx.oncomplete=()=>{db.close();resolve(true)};
      tx.onabort=()=>reject(tx.error);
    };
    open.onerror=()=>reject(open.error);
  })`);
  const worker=(await browser.send('Target.getTargets')).targetInfos.find(t=>t.type==='service_worker' && t.url===`chrome-extension://${browser.extensionId}/background.js`);
  assert.ok(worker);
  await browser.send('Target.closeTarget',{targetId:worker.targetId});
  await until('old worker gone', async () => !(await browser.send('Target.getTargets')).targetInfos.some(t=>t.targetId===worker.targetId));
  await until('worker wake',async()=>get().then(s=>s?.activeProviderId==='local').catch(()=>false));
  const delivered=await until('resume',()=>isolated('globalThis.resume'));
  assert.deepEqual(delivered,[{key:'early',textHash:'hash-early',recordId:'row-early'}, {key:'late',textHash:'hash-late',recordId:'row-late'}]);
  console.log('Worker restart: received early, late only in that order, excluding completed and other-document records.');
  await save({languageDetection:'auto'});
  const high = await open('/high');
  assert.equal((await high.state()).pageLanguage,'ko');
  assert.deepEqual(calls,[{q:[korean,korean+'!'],source:'ko'}]);
  await save({providers:[{...seed.providers[0],sourceLanguage:'ja'}]});
  await open('/explicit');
  assert.equal(calls.length,1);
  assert.equal(calls[0].source,'ja');
  await reload();
  assert.equal(await edit(),'false');
  await opts.eval(`document.querySelector('#r-viewport').value='';document.querySelector('#rule-save').click();document.querySelector('#save').click()`);
  await until('inherit',async () => !('viewportOnly' in await rule()));
  const inherited=await open('/inherit');
  assert.equal((await inherited.state()).viewportOnly,true);
  assert.deepEqual(calls,[{q:[korean],source:'ja'}]);
  console.log('Confident Korean: ko sent, explicit ja retained. Unset exact rule inherits viewport-only; offscreen paragraph excluded.');
} finally {
  await browser?.close();
  server.closeAllConnections();
  await new Promise(resolve => server.close(resolve));
}
