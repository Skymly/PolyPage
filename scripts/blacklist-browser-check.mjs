/**
 * Blacklist boundary check in an isolated Edge profile.
 * Exercises page, selection, frame, subtitle, OCR, ASR and PDF entries.
 */
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { openFixtureBrowser } from './chromium-fixture.mjs';
import { openLiveOptions } from './live-settings.mjs';
import { background, withProbes } from './fixtures/browser-probes.mjs';
import { asrPath, replyToAsr, syntheticVideo } from './smoke-checks.mjs';
import { textPdf } from './fixtures/text-pdf.mjs';

const hello = await readFile(new URL('./fixtures/hello-world.png', import.meta.url));
let calls = 0;
const uploads = {attempts:0, accepted:[]};
const clip = syntheticVideo(process.env.FFMPEG_PATH || 'ffmpeg');
let held = 0, interrupted = 0;
const heldTexts = [];
const server = createServer(async (req, res) => {
  if (req.url === asrPath) return replyToAsr(req, res, uploads);
  if (req.url === '/v1/chat/completions') {
    calls++;
    req.resume();
    res.writeHead(200, { 'content-type':'application/json' });
    res.end(JSON.stringify({choices:[{message:{content:'测试转写'}}]}));
    return;
  }
  if (req.url === '/tone.webm') {
    res.writeHead(200, { 'content-type':'video/webm', 'content-length':clip.length });
    res.end(clip);
    return;
  }
  if (req.url === '/auto.pdf') {
    res.writeHead(200, { 'content-type': 'application/pdf', 'cache-control': 'no-store' });
    res.end(textPdf());
    return;
  }
  if (req.url === '/hello-world.png') {
    res.writeHead(200, { 'content-type': 'image/png', 'content-length': hello.byteLength });
    res.end(hello);
    return;
  }
  if (req.url === '/translate') {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    calls += 1;
    if (body.q?.some(text => text.startsWith('Held cue '))) {
      held++;
      heldTexts.push(...body.q);
      res.once('close', () => { if (!res.writableEnded) interrupted++; });
      return;
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ translations: (body.q ?? []).map((text) => `译 ${text}`) }));
    return;
  }
  res.writeHead(200, { 'content-type': 'text/html;charset=utf-8' });
  res.end(`<!doctype html><title>Blacklist fixture</title>
    <article id="main">This is a sufficiently long paragraph used for the blacklist boundary check.</article>
    ${req.url === '/' ? '<iframe src="/frame" title="frame"></iframe>' : ''}
    <img id="sample" width="360" height="100" src="/hello-world.png">`);
});

// A fresh headless profile cannot accept the optional browser permission
// prompt. Supply only the permission response and the completion event in a
// temporary copy. Keep the real router, tabs.update, viewer and HTTP requests.
function navigationFixture() {
  const contains = chrome.permissions.contains.bind(chrome.permissions);
  chrome.permissions.contains = opts => opts.permissions?.includes('webNavigation')
    ? Promise.resolve(true) : contains(opts);
  globalThis.pdfEvents = [];
  globalThis.pdfOpens = [];
  const update = chrome.tabs.update.bind(chrome.tabs);
  chrome.tabs.update = (id, opts, ...rest) => {
    if (opts.url?.startsWith(chrome.runtime.getURL('viewer/pdf-viewer.html'))) pdfOpens.push(id);
    return update(id, opts, ...rest);
  };
  Object.defineProperty(chrome, 'webNavigation', { value: { onCompleted: {
    addListener(listener) {
      chrome.tabs.onUpdated.addListener((tabId, change, tab) => {
        if (change.status !== 'complete' || !tab.url?.endsWith('/auto.pdf')) return;
        pdfEvents.push(tabId);
        listener({tabId, frameId:0, url:tab.url});
      });
    },
  } } });
}

async function checkPdfNavigation(settings) {
  await withProbes({'background.js':navigationFixture}, async fixture => {
    const opts = await openLiveOptions(fixture);
    const sw = await background(fixture);
    const url = origin + '/auto.pdf';
    const navigate = async blacklist => {
      const result = await opts.eval(`chrome.runtime.sendMessage(${JSON.stringify({
        type:'save-settings', settings:{...settings, blacklist},
      })})`);
      assert.equal(result.settings.pdfViewer.autoOpen, true);
      return opts.eval(`chrome.tabs.create({url:'${url}'}).then(t=>t.id)`);
    };
    const before = calls;
    const blocked = await navigate(['127.0.0.1']);
    await until('blocked navigation observed',()=>sw.eval(`pdfEvents.includes(${blocked})`));
    assert.deepEqual(await sw.eval('pdfOpens'), []);
    assert.equal(calls,before);
    const allowed = await navigate([]);
    await until('allowed automatic PDF translation',()=>calls>before);
    assert.deepEqual(await sw.eval('pdfEvents'),[blocked,allowed]);
    assert.deepEqual(await sw.eval('pdfOpens'),[allowed]);
    const tabs = await opts.eval('chrome.tabs.query({})');
    assert.equal(tabs.find(t=>t.id===blocked)?.url,url);
    assert.equal(tabs.find(t=>t.id===allowed)?.url,
      `chrome-extension://${fixture.extensionId}/viewer/pdf-viewer.html?src=${encodeURIComponent(url)}`);
    assert.equal(calls,before+1);
    console.log('Optional navigation fixture: same PDF blocked then allowed, two completions, one viewer and one translation.');
  });
}
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const origin = `http://127.0.0.1:${server.address().port}`;
const browser = await openFixtureBrowser('dist');

async function until(label, fn, timeout = 30_000) {
  const end = performance.now() + timeout;
  while (performance.now() < end) {
    const value = await fn();
    if (value) return value;
    await new Promise((resolve) => setTimeout(resolve, 120));
  }
  throw new Error(`Timed out: ${label}`);
}

try {
  const ext = await openLiveOptions(browser);
  const baseSettings = {
    schemaVersion: 6,
    activeProviderId: 'fixture',
    providers: [{
      id: 'fixture',
      name: 'Blacklist fixture',
      type: 'custom-http',
      enabled: true,
      baseUrl: `${origin}/translate`,
      method: 'POST',
      bodyTemplate: '{"q":{{texts}}}',
      responsePath: 'translations',
      sourceLanguage: 'auto',
      targetLanguage: '简体中文',
      timeoutMs: 5000,
      maxBatchItems: 10,
      maxBatchChars: 4000,
    }],
    autoTranslate: false,
    blacklist: [],
    cacheEnabled: false,
    imageTranslate: { enabled: true, trigger: 'both', engine: 'tesseract-wasm', tessLangs: ['eng'] },
    subtitles: { enabled: true, subtitleSelectors: [] },
    pdfViewer: { enabled: true, autoOpen: false },
    asr: { enabled: true },
    siteRules: [],
  };
  async function save(settings) {
    const result = await ext.eval(`chrome.runtime.sendMessage({type:'save-settings',settings:${JSON.stringify(settings)}})`);
    assert.equal(result?.ok, true);
  }
  await save(baseSettings);
  const page = await browser.page(`${origin}/`);

  async function command(type, extra = {}, frameId = 0) {
    return ext.eval(`(async()=> {
      const tabs = await chrome.tabs.query({});
      const tab = tabs.find(t => (t.url ?? '').startsWith(${JSON.stringify(origin)}));
      if (!tab) throw new Error('blacklist fixture tab not found');
      return chrome.tabs.sendMessage(tab.id, ${JSON.stringify({ type, ...extra })}, { frameId: ${frameId} });
    })()`);
  }
  async function state(frameId = 0) {
    return command('wt:get-state', {}, frameId);
  }
  const injected = async () => (await state().catch(() => null))?.injected === true;
  await until('top content script', injected);
  const frameId = await until('frame content script', () => ext.eval(`(async()=> {
    const tabs = await chrome.tabs.query({});
    const tab = tabs.find(t => (t.url ?? '').startsWith(${JSON.stringify(origin)}));
    const states = await chrome.runtime.sendMessage({type:'get-frame-states',tabId:tab.id});
    return states.frames.find(frame => frame.frameId !== 0)?.frameId ?? false;
  })()`));
  assert.ok(frameId > 0);

  // A missing blacklist guard must not pass because a page lacks playable media
  // or the configured provider has no transcription endpoint.
  const asr = { ...baseSettings, providers:[{
    id:'fixture', type:'openai-compatible', enabled:true, name:'ASR fixture',
    sourceLanguage:'en', targetLanguage:'简体中文', baseUrl:origin+'/v1',
    model:'fixture-text', transcriptionModel:'whisper-1', supportsAsr:true, apiKey:'fixture',
  }], asr:{enabled:true,confirmFull:false} };
  await save(asr);
  await page.eval(`document.body.insertAdjacentHTML('beforeend','<video id="control" preload="auto" src="/tone.webm"></video>');
    control.volume=0;control.playbackRate=2;void 0`);
  await until('playable clip', () => page.eval('control.readyState>=3'));
  const context = await page.contentWorld();
  await page.eval(`globalThis.captureCount=0; const capture=HTMLMediaElement.prototype.captureStream;
    HTMLMediaElement.prototype.captureStream=function(){captureCount++;return capture.call(this)};void 0`,{contextId:context});
  const allowed = await command('wt:transcribe-media');
  assert.equal(allowed.ok, true, allowed.error);
  assert.equal(uploads.attempts,1);
  assert.equal(uploads.accepted.length,1);
  assert.ok((await state()).asrWindow);
  assert.equal((await command('wt:transcribe-media')).cancelled,true);
  await page.eval('control.currentTime=0;control.pause()');
  await save({...asr, blacklist:['127.0.0.1']});
  await until('same media blocked', async () => (await state()).blacklisted && await page.eval('control.readyState>=3 && !control.seeking'));
  const blocked = await command('wt:transcribe-media');
  assert.equal(blocked.ok,false);
  assert.equal(blocked.error,'当前网站已列入黑名单，入口已停用');
  assert.equal(await page.eval('captureCount',{contextId:context}),1);
  assert.equal(uploads.attempts,1);
  assert.equal(uploads.accepted.length,1);
  console.log('ASR same-page control: allowed 1 capture, 1/1 upload, blocked 0 additional captures or attempts.');
  await page.eval('control.remove()');
  await save(baseSettings);
  await until('top enabled', async () => !(await state()).blacklisted);
  const beforePage = calls;
  await command('wt:translate');
  await until('allowed page translation', () => calls > beforePage);
  await command('wt:restore');
  await page.eval(`(() => {
    const node = document.querySelector('#main');
    const range = document.createRange();
    range.selectNodeContents(node);
    const selection = getSelection();
    selection.removeAllRanges();
    selection.addRange(range);
  })()`);
  const beforeSelection = calls;
  const selection = await command('wt:translate-selection');
  assert.equal(selection?.ok, true);
  await until('allowed selection translation', () => calls > beforeSelection);
  await command('wt:restore');

  const blockedSettings = {
    ...baseSettings,
    blacklist: ['127.0.0.1'],
    pdfViewer: { enabled: true, autoOpen: true },
  };
  // A content frame can have in-flight cue work without any page paragraphs
  // pending. Exercise the background boundary independently of the tab UI.
  const contextId = context;
  const fromFrame = expression => page.eval(expression, {contextId});
  await fromFrame(`globalThis.heldCues = Array.from({length: 5}, (_, i) =>
    chrome.runtime.sendMessage({type:'translate-cue',text:'Held cue '+i})); void 0`);
  await until('two active cue requests', () => held === 2, 3000);
  await save(blockedSettings);
  await until('top becomes blacklisted', async () => (await state())?.blacklisted === true);
  await until('iframe becomes blacklisted', async () => (await state(frameId))?.blacklisted === true);
  await until('revoked active requests interrupted', () => interrupted === 2, 2500);
  const cancelled = await fromFrame('Promise.all(heldCues)');
  assert.equal(cancelled.length, 5);
  assert.ok(cancelled.every(r => !r.ok && r.kind === 'aborted'), JSON.stringify(cancelled));
  assert.equal(heldTexts.length, 2, 'three queued cues must never reach HTTP');
  const beforeBlocked = calls;
  for (const type of [
    'wt:translate',
    'wt:rescan',
    'wt:retry-failed',
    'wt:translate-selection',
    'wt:translate-image',
    'wt:toggle-subtitles',
    'wt:transcribe-media',
  ]) {
    const response = await command(type, type === 'wt:translate-image' ? { url: `${origin}/hello-world.png` } : {});
    assert.equal(response?.ok, false, `${type} must be blocked`);
    if (type === 'wt:transcribe-media') assert.equal(response.error,'当前网站已列入黑名单，入口已停用');
  }
  const frameResponse = await command('wt:translate', {}, frameId);
  assert.equal(frameResponse?.ok, false);
  const denied = await fromFrame(`Promise.all([
    {type:'translate',items:[{key:'page',text:'Blocked page.'}]},
    {type:'translate-cue',text:'Blocked caption.'},
    {type:'translate-selection',text:'Blocked selection.'},
    {type:'translate-draft',texts:['Blocked draft.']},
    {type:'ocr-request',requestId:'image',url:location.origin+'/hello-world.png'},
    {type:'asr-start',requestId:'audio',mime:'audio/webm',base64:'AQID',windowStart:0,windowDuration:1},
  ].map(m => chrome.runtime.sendMessage(m)))`);
  assert.match(denied[0].errors.page.message, /黑名单/);
  for (const r of denied.slice(1)) {
    assert.equal(r.ok, false);
    assert.match(r.error, /黑名单/);
  }
  assert.equal(calls, beforeBlocked);
  const pdf = await ext.eval(`chrome.runtime.sendMessage({type:'pdf-open',url:${JSON.stringify(`${origin}/blocked.pdf`)}})`);
  assert.equal(pdf?.ok, false);
  await page.send('Page.navigate', { url: `${origin}/blocked.pdf` });
  await new Promise((resolve) => setTimeout(resolve, 700));
  const tabsAfterPdf = await ext.eval('chrome.tabs.query({})');
  assert.ok(tabsAfterPdf.some((tab) => (tab.url ?? '').endsWith('/blocked.pdf')));
  const blockedCalls = calls - beforeBlocked;
  assert.equal(blockedCalls, 0);

  await save(baseSettings);
  await until('top leaves blacklist', async () => (await injected()) && (await state()).blacklisted === false);
  const beforeRestored = calls;
  await command('wt:translate');
  await until('translation resumes after blacklist removal', () => calls > beforeRestored);
  console.log(JSON.stringify({ frameId, interrupted, queuedCancelled:cancelled.length-held, blockedCalls, totalProviderCalls: calls }));
  await checkPdfNavigation(blockedSettings);
} finally {
  await browser.close();
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
}
