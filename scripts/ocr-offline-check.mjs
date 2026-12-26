/** Drive the packaged Chromium offscreen Worker, with an in-memory PNG and no provider. */
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { openFixtureBrowser } from './chromium-fixture.mjs';
import { openLiveOptions } from './live-settings.mjs';
import { installPacks, optionalPacks, verifyWorkerPacks } from './ocr-worker-probe.mjs';

const checkPacks = process.argv.includes('--check-packs');
const browser = await openFixtureBrowser('dist');
try {
  const options = await openLiveOptions(browser);
  assert.equal(await options.eval(`(async()=>{
    const {settings:s}=await chrome.runtime.sendMessage({type:'get-full-settings'});
    s.cacheEnabled=false;
    s.imageTranslate.engine='tesseract-wasm';
    s.imageTranslate.tessLangs=['eng'];
    for(const p of s.providers) {p.enabled=false;p.baseUrl=''}
    return (await chrome.runtime.sendMessage({type:'save-settings',settings:s})).ok
  })()`), true);
  if (checkPacks) await options.eval(`(${installPacks})(chrome,${JSON.stringify(optionalPacks)})`);
  const origin = `chrome-extension://${browser.extensionId}/`;
  const target = (await browser.send('Target.getTargets')).targetInfos.find(t => t.url === origin+'background.js');
  const sw = await browser.attach(target.targetId);
  console.log('Offscreen API availability', await sw.eval(
    '[typeof chrome.offscreen.createDocument, typeof chrome.offscreen.hasDocument]'));
  await sw.eval(`chrome.offscreen.createDocument({url:'offscreen/offscreen.html',reasons:['WORKERS'],justification:'Offline OCR verification'})`);
  const doc = (await browser.send('Target.getTargets')).targetInfos.find(t => t.url === origin+'offscreen/offscreen.html');
  const workerPage = await browser.attach(doc.targetId);
  await workerPage.eval(`globalThis.loads=[]; globalThis.terminated=0; globalThis.rejections=[];
    globalThis.Worker=class extends Worker {
      constructor(url,...rest){
        super(url,...rest);loads.push(url);
        this.addEventListener('message', ({data})=>{
          if(data.status==='reject') rejections.push(data.action);
        })
      }
      terminate(){terminated++;super.terminate()}
      postMessage(message,...rest){
        if(message.action==='loadLanguage' && globalThis.pauseLanguage){
          globalThis.releaseLanguage=()=>super.postMessage(message,...rest);
          globalThis.pauseLanguage=false; return;
        }
        if(message.action==='recognize') {
          globalThis.ocrWorker=this;
          if(globalThis.holdRecognition){ globalThis.holdRecognition=false; return; }
        }
        const {corePath,langPath}=message?.payload?.options??{};
        if(corePath) loads.push(corePath);
        if(langPath) loads.push(langPath);
        return super.postMessage(message,...rest)
      }
    }; void 0`);
  const png = await readFile(new URL('./fixtures/hello-world.png', import.meta.url));
  const result = await options.eval(`chrome.runtime.sendMessage({type:'ocr-request',requestId:'packaged',
    url:'data:image/png;base64,${png.toString('base64')}',naturalWidth:360,naturalHeight:80})`);
  assert.ok(result.ok, result.error);
  assert.match(result.segments.map(s=>s.text).join(' '), /HELLO\s+WORLD/i);
  const loads = await workerPage.eval('loads');
  assert.ok(loads.includes(origin+'vendor/tesseract-worker.min.js'));
  assert.ok(loads.includes(origin+'vendor/tesseract-core-simd-lstm.wasm.js'));
  assert.ok(loads.every(url => url.startsWith(origin+'vendor/')));
  const cached = await workerPage.eval(`new Promise((resolve, reject) => {
    const req = indexedDB.open('keyval-store');
    req.onerror = () => reject(req.error);
    req.onsuccess = () => {
      const db = req.result;
      const tx = db.transaction('keyval');
      const keys = tx.objectStore('keyval').getAllKeys();
      tx.oncomplete = () => { db.close(); resolve(keys.result); };
      tx.onabort = () => reject(tx.error);
    };
  })`);
  assert.deepEqual(cached, checkPacks ? optionalPacks.map(id=>'./'+id+'.traineddata').sort() : [],
    'The Worker should read only the optional seeds and never cache bundled languages');
  console.log((await browser.send('Browser.getVersion')).product, 'offline OCR', loads.map(url=>url.slice(origin.length)), result.segments.map(s=>s.text));
  if (checkPacks) {
    const sizes = await workerPage.eval(`(${verifyWorkerPacks})(ocrWorker,${JSON.stringify(optionalPacks)})`);
    console.log('Worker matched verified traineddata:', sizes);
  }

  const dataUrl = 'data:image/png;base64,' + png.toString('base64');
  const recognize = (id, lang) => sw.eval(`chrome.runtime.sendMessage(${JSON.stringify({
    type: 'tesseract-recognize', requestId: id, langs: [lang], dataUrl,
  })})`, { timeoutMs: 12_000 });
  const before = await workerPage.eval('terminated');
  const missing = recognize('missing', 'zzz');
  const recover = recognize('recovery', 'eng');
  const [failed, healthy] = await Promise.all([missing, recover]);
  assert.equal(failed.ok, false);
  assert.ok(failed.error);
  assert.ok((await workerPage.eval('rejections')).includes('loadLanguage'));
  assert.ok(await workerPage.eval('terminated') >= before + 2, 'replace old Worker and reclaim failed Worker');
  assert.ok(healthy.ok, healthy.error);
  assert.match(healthy.text, /HELLO\s+WORLD/i);
  console.log('Missing language rejected and queued English recognition recovered.');

  async function waitForHeldRecognition() {
    const end = Date.now() + 8000;
    while (await workerPage.eval('holdRecognition')) {
      assert.ok(Date.now() < end, 'Worker did not start recognition');
      await delay(25);
    }
  }
  await workerPage.eval('globalThis.holdRecognition=true');
  const firstSame = recognize('cancel-active', 'eng');
  const secondSame = recognize('same-lang', 'eng');
  await waitForHeldRecognition();
  await sw.eval(`chrome.runtime.sendMessage({type:'tesseract-abort',requestId:'cancel-active'}).catch(()=>{})`);
  assert.match((await firstSame).error, /取消/);
  assert.match((await secondSame).text, /HELLO\s+WORLD/i);
  console.log('Concurrent English requests. Only the active item was cancelled.');

  // Trigger only the SW timeout, leaving the real offscreen timer untouched.
  await sw.eval(`(() => {
    const schedule = globalThis.setTimeout;
    const send = chrome.runtime.sendMessage.bind(chrome.runtime);
    globalThis.forwarded = [];
    chrome.runtime.sendMessage = (msg,...args) => {
      if (msg.type.startsWith('tesseract-')) forwarded.push([msg.type, msg.requestId]);
      return send(msg,...args);
    };
    globalThis.setTimeout = (fn,ms,...args) => {
      if (ms !== 90000) return schedule(fn,ms,...args);
      globalThis.setTimeout = schedule;
      globalThis.fireDeadline = fn;
      return schedule(fn,ms,...args);
    };
  })()`);
  await workerPage.eval('globalThis.holdRecognition=true');
  const expiring = options.eval(`chrome.runtime.sendMessage({type:'ocr-request',requestId:'expiring',
    url:${JSON.stringify(dataUrl)},naturalWidth:360,naturalHeight:80})`);
  await waitForHeldRecognition();
  const afterDeadline = recognize('timeout-next', 'eng');
  await sw.eval('fireDeadline()');
  const expired = await expiring;
  assert.equal(expired.ok, false);
  assert.match(expired.error, /超时/);
  assert.match((await afterDeadline).text, /HELLO\s+WORLD/i);
  const calls = await sw.eval('forwarded');
  assert.deepEqual(calls, [
    ['tesseract-recognize', calls[0][1]],
    ['tesseract-recognize', 'timeout-next'],
    ['tesseract-abort', calls[0][1]],
  ]);
  console.log('Triggered the 90s deadline. One matching abort. Queued English recognition recovered.');

  async function pauseInitialization(id, lang) {
    await workerPage.eval('globalThis.releaseLanguage = undefined; globalThis.pauseLanguage = true');
    const first = recognize(id, lang);
    const next = recognize(id + '-next', 'eng');
    const end = Date.now() + 5000;
    while (!await workerPage.eval('!!globalThis.releaseLanguage')) {
      assert.ok(Date.now() < end, 'Worker did not start loading ' + lang);
      await delay(25);
    }
    return { first, next };
  }
  const cancelled = await pauseInitialization('cancel-init', 'chi_sim');
  await sw.eval(`chrome.runtime.sendMessage({ type:'tesseract-abort', requestId:'cancel-init' }).catch(() => {})`);
  const [aborted, afterAbort] = await Promise.all([cancelled.first, cancelled.next]);
  assert.equal(aborted.ok, false);
  assert.match(aborted.error, /取消/);
  assert.match(afterAbort.text, /HELLO\s+WORLD/i);
  console.log('Cancelled during language initialization. Queued English recognition recovered.');

  if (checkPacks) {
    const pending = await pauseInitialization('pack-removal', 'fra');
    const removed = await options.eval(`chrome.runtime.sendMessage({type:'ocr-pack-remove', lang:'fra'})`);
    assert.ok(removed.ok, removed.error);
    const priorFailures = await workerPage.eval('rejections.length');
    await workerPage.eval('releaseLanguage()');
    const [unavailable, afterRemoval] = await Promise.all([pending.first, pending.next]);
    assert.equal(unavailable.ok, false);
    assert.deepEqual(await workerPage.eval(`rejections.slice(${priorFailures})`), ['loadLanguage']);
    assert.match(afterRemoval.text, /HELLO\s+WORLD/i);
    console.log('Removed verified French pack during Worker initialization. Queued English recognition recovered.');
  }
} finally { await browser.close(); }
