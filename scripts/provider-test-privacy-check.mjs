/**
 * Verify that Options' "test provider" sends only its sample context.
 * The saved glossary is intentionally different from the unsaved provider.
 */
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { setTimeout as sleep } from 'node:timers/promises';
import { openFixtureBrowser } from './chromium-fixture.mjs';

const requests = [];
const attempts = [];
const privateTokens = /sampleKey88|sampleHeader77|sampleQuery66/;
let errorStatus = 401;
const streams=[];
const server = createServer(async (req, res) => {
  if (req.url.startsWith('/primary/') || req.url === '/backup/') {
    const body = [];
    for await (const chunk of req) body.push(chunk);
    const { q } = JSON.parse(Buffer.concat(body));
    const auth = req.headers.authorization;
    const custom = req.headers['x-private'];
    attempts.push({ url: req.url, q, auth, custom });
    const backup = req.url === '/backup/';
    res.writeHead(backup ? 200 : errorStatus, { 'content-type': 'application/json' });
    return res.end(JSON.stringify(backup ? { translations: q.map(s => '备用译文 ' + s) } :
      { error: { message: `${auth} ${custom} ${req.url} ${'x'.repeat(300)}` } }));
  }
  if (req.url === '/v1/chat/completions') {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body=JSON.parse(Buffer.concat(chunks).toString('utf8'));
    if(body.stream) {
      res.writeHead(200,{'content-type':'text/event-stream'});
      const delta=content=>res.write(`data: ${JSON.stringify({choices:[{delta:{content}}]})}\n\n`);
      const stream={delta,res,closed:false};
      streams.push(stream);
      res.on('close',()=>{stream.closed=true;});
      res.flushHeaders();
      return;
    }
    requests.push(body);
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ choices: [{ message: { content: '你好，世界' } }] }));
    return;
  }
  res.writeHead(200, { 'content-type': 'text/html' });
  res.end('<p>fixture</p>');
});
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const origin = `http://127.0.0.1:${server.address().port}`;
const browser = await openFixtureBrowser('dist');

try {
  const options = await browser.page(`chrome-extension://${browser.extensionId}/options/options.html`);
  for (let attempt = 0; attempt < 100; attempt++) {
    if (await options.eval('document.readyState === "complete" && typeof chrome !== "undefined" && !!chrome.runtime')) break;
    await sleep(50);
  }
  const saved = {
    schemaVersion: 6,
    activeProviderId: 'saved',
    providers: [{
      id: 'saved',
      name: 'Saved provider',
      type: 'openai-compatible',
      baseUrl: `${origin}/v1`,
      apiKey: 'saved-key',
      model: 'fixture',
      sourceLanguage: 'English',
      targetLanguage: '简体中文',
      systemPrompt: 'Translate with {{glossary}}',
      userPromptTemplate: '{{text}}',
      enabled: true,
    }],
    glossary: [{
      source: 'Synthetic_phrase',
      target: '合成词',
      note: 'Synthetic_note',
    }],
    autoTranslate: false,
    cacheEnabled: false,
  };
  assert.equal((await options.eval(`chrome.runtime.sendMessage({type:'save-settings',settings:${JSON.stringify(saved)}})`))?.ok, true);

  const draft = {
    id: 'draft',
    name: 'Unsaved provider',
    type: 'openai-compatible',
    baseUrl: `${origin}/v1`,
    apiKey: 'draft-key',
    model: 'fixture',
    sourceLanguage: 'English',
    targetLanguage: '简体中文',
    systemPrompt: 'Translate with {{glossary}}',
    userPromptTemplate: '{{text}}',
    enabled: true,
  };
  const result = await options.eval(`chrome.runtime.sendMessage({type:'test-provider',provider:${JSON.stringify(draft)}})`);
  assert.equal(result?.ok, true);
  assert.equal(requests.length, 1);
  const body = JSON.stringify(requests[0]);
  assert.match(body, /Hello, world!/);
  assert.doesNotMatch(body, /Synthetic_phrase|Synthetic_note|合成词/);
  console.log('Provider test sample excludes saved glossary; captured one request with only the sample text.');
  const primary = {
    ...draft, type:'custom-http', id:'primary', baseUrl:origin+'/primary/?token=sampleQuery66/',
    apiKey:'sampleKey88', headers:{'X-Private':'sampleHeader77'}, method:'POST',
    bodyTemplate:'{"q":{{texts}}}', responsePath:'translations',
  };
  const backup = { ...primary, id:'backup', name:'Backup', baseUrl:origin+'/backup/', apiKey:'', headers:{} };
  const config = { ...saved, activeProviderId:'primary', providers:[primary,backup], failoverChain:['backup','primary'] };
  const send = args => options.eval(`chrome.runtime.sendMessage(${JSON.stringify(args)})`);
  assert.equal((await send({type:'save-settings',settings:config})).ok, true);
  await options.send('Page.reload');
  async function wait(fn) {
    for(let i=0;i<100;i++) { if(await fn()) return; await sleep(60); }
    throw new Error('Fixture did not settle');
  }
  await wait(()=>options.eval(`document.querySelector('#f-apikey')?.value==='sampleKey88'`));
  await options.eval(`document.querySelector('#test-provider').click()`);
  await wait(()=>options.eval(`!!document.querySelector('#test-result.bad')`));
  const text = await options.eval(`document.querySelector('#test-result').textContent`);
  assert.match(text, /auth.*HTTP 401.*认证/);
  const translate = {type:'translate',items:[{key:'one',text:'Test sentence'}]};
  const denial = await send(translate);
  assert.equal(denial.errors.one.kind,'auth');
  assert.equal(attempts.length,2);
  assert.ok(attempts.every(r=>r.auth==='Bearer sampleKey88' && r.custom==='sampleHeader77' && r.url==='/primary/?token=sampleQuery66/'));
  await wait(async()=> (await send({type:'get-error-log'})).entries.length>=2);
  const log = await send({type:'get-error-log'});
  assert.ok(log.entries.some(e=>e.kind==='auth' && e.message.includes('HTTP 401')));
  assert.doesNotMatch(JSON.stringify([text,denial,log]), privateTokens);
  const page = await browser.page(origin+'/page');
  await wait(()=>page.eval('document.readyState==="complete" && !!document.querySelector("p")'));
  const contextId = await page.contentWorld();
  const access = await page.eval(`(async()=>{
    const send=type=>chrome.runtime.sendMessage({type});
    let direct=false;
    try {direct=!!(await chrome.storage.local.get('settings')).settings}catch{}
    return {direct, full:await send('get-full-settings'), summary:await send('get-content-settings')}
  })()`, {contextId});
  assert.equal(access.direct,false);
  assert.equal(access.full.settings,null);
  assert.ok(access.full.error);
  assert.equal(access.summary.autoTranslate,false);
  assert.doesNotMatch(JSON.stringify(access),privateTokens);
  console.log('401: Options, translate and error log redacted. Content storage denied, projected settings available.');
  errorStatus = 503;
  attempts.length = 0;
  const fallback = await send(translate);
  assert.equal(fallback.results.one,'备用译文 Test sentence');
  assert.equal(fallback.actualProviderId,'backup');
  const first = attempts.slice(0,-1);
  assert.ok(first.length && first.every(r=>r.url.startsWith('/primary/') && r.q[0]==='Test sentence'));
  assert.deepEqual(attempts.at(-1),{url:'/backup/',q:['Test sentence'],auth:undefined,custom:undefined});
  console.log('503: primary requests',first.length,'fallback requests 1; only text resent.');
  const stream = () => page.eval(`new Promise((resolve,reject)=>{
    const port=chrome.runtime.connect({name:'wt-stream'}), messages=[];
    globalThis.lastStreamDelta=null;
    port.onMessage.addListener(msg=>{
      messages.push(msg);
      if(msg.type==='delta') globalThis.lastStreamDelta=msg.delta;
      if(msg.type==='finished'){port.disconnect();resolve(messages)}
    });
    port.onDisconnect.addListener(()=>reject(new Error('unexpected disconnect')));
    port.postMessage({items:[{key:'one',text:'Test sentence'}]});
  })`, {contextId});
  assert.deepEqual(await stream(), [
    {type:'done',key:'one',text:'备用译文 Test sentence',actualProviderId:'backup',actualProviderName:'Backup'},
    {type:'finished'},
  ]);
  console.log('Stream fallback: correct name and ID on the real port, one terminal frame.');
  await send({type:'save-settings',settings:{...config,failoverChain:[]}});
  attempts.length = 0;
  assert.equal((await send(translate)).errors.one.kind,'server');
  assert.ok(attempts.length && attempts.every(r=>r.url.startsWith('/primary/')));
  console.log('Disabled chain: fallback requests 0.');
  assert.equal((await send({type:'save-settings',settings:saved})).ok,true);
  for(const close of [[0],[1],[0,1]]) {
    const index=streams.length;
    await page.eval(`(()=>{
      globalThis.seen=[[],[]];
      globalThis.pair=seen.map((frames)=>{
        const port=chrome.runtime.connect({name:'wt-stream'});
        port.onMessage.addListener(m=>frames.push(m));
        port.postMessage({items:[{key:'duplicate',text:'Concurrent test ${index}'}]});
        return port;
      });
    })()`,{contextId});
    const seen=()=>page.eval('globalThis.seen',{contextId});
    await wait(()=>streams.length>index);
    const current=streams[index];
    // A standalone closing tag ends a qwen3 draft. Same-line mentions
    // are literal text in the final hygiene pass (M-79).
    current.delta('private draft\n</thi');
    current.delta('nk>streamed prefix text for two subscribers. ');
    await wait(async()=> (await seen()).every(msgs=>msgs.some(m=>m.type==='delta')));
    for (const frames of await seen()) {
      assert.deepEqual(frames.map(m => m.delta), ['streamed prefix text for two subscribers. ']);
    }
    await page.eval(`${JSON.stringify(close)}.forEach(i=>pair[i].disconnect())`,{contextId});
    if(close.length===2) await wait(()=>current.closed);
    else {
      const other=1-close[0];
      current.delta('final');
      current.res.end('data: [DONE]\n\n');
      await wait(async()=> (await seen())[other].at(-1)?.type==='finished');
      const messages=await seen();
      assert.equal(messages[other].find(m=>m.type==='done')?.text,'streamed prefix text for two subscribers. final');
      assert.equal(messages[close[0]].some(m=>m.type==='done'),false);
      await page.eval(`pair[${other}].disconnect()`,{contextId});
    }
    assert.equal(streams.length,index+1);
  }
  console.log('Two real ports: first, second, both closed; 3 streams, 2 surviving clients, final cancellation closed HTTP.');

  // Keep the source identical: a partial write would hide the next real request.
  const probe = {
    ...saved, activeProviderId: 'completion', providers: [{ ...saved.providers[0], id: 'completion' }],
    cacheEnabled: true, translationMemory: { enabled: true, maxEntries: 100 },
  };
  assert.equal((await send({ type: 'save-settings', settings: probe })).ok, true);
  const baseline = streams.length;
  for (const [i, ending] of ['error', 'eof', 'unclosed', 'read', 'success'].entries()) {
    const index = baseline + i;
    const pending = stream();
    await wait(() => streams.length > index);
    const current = streams[index];
    // Signal the dedicated reasoning channel before testing stream endings.
    current.res.write('data: {"choices":[{"delta":{"reasoning_content":"private draft"}}]}\n\n');
    current.delta('首');
    if (ending === 'read') {
      // Wait until the client actually observed the first delta before interrupting the body.
      await wait(() => page.eval('globalThis.lastStreamDelta === "首"', { contextId }));
      current.res.destroy();
    } else if (ending === 'error') {
      current.res.end('data: {"error":{"message":"fixture failure"}}\n\ndata: [DONE]\n\n');
    } else if (ending === 'eof') {
      current.res.end();
    } else if (ending === 'unclosed') {
      current.res.write('data: [DONE]\r');
      current.res.end('\n');
    } else {
      current.res.write('data: {"choices":[\r');
      current.res.end('\ndata: {"delta":{"content":"尾"}}]}\r\n\r\ndata: [DONE]\r\n\r\n');
    }
    const frames = await pending;
    const success = ending === 'success';
    assert.deepEqual(frames.map(f => f.type), success ? ['delta', 'delta', 'done', 'finished'] : ['delta', 'error', 'finished']);
    assert.equal(frames[0].delta, '首');
    if (success) {
      assert.equal(frames[1].delta, '尾');
      assert.equal(frames[2].text, '首尾');
    } else {
      assert.equal(frames[1].kind, ending === 'read' ? 'network' : 'invalid_response');
    }
    assert.equal(streams.length, index + 1);
    const stats = (await send({ type: 'get-provider-stats' })).stats.completion;
    assert.equal(stats.calls, i + 1);
    assert.equal(stats.ok, Number(success));
    assert.equal((await send({ type: 'get-cache-stats' })).entries, Number(success));
    assert.equal((await send({ type: 'tm-stats' })).entries, Number(success));
  }
  assert.deepEqual(await stream(), [{ type: 'done', key: 'one', text: '首尾' }, { type: 'finished' }]);
  assert.equal(streams.length, baseline + 5);
  console.log('SSE: 4 interrupted or invalid streams, 1 success, 1 cached replay. One cache entry and one TM entry.');
} finally {
  await browser.close();
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
}
