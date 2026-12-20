/** Drive the packaged Edge offscreen Worker, with an in-memory PNG and no provider. */
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { openFixtureBrowser } from './chromium-fixture.mjs';
import { openLiveOptions } from './live-settings.mjs';
import { installPacks, optionalPacks, verifyWorkerPacks } from './ocr-worker-probe.mjs';

const checkPacks = process.argv.includes('--check-packs');
const browser = await openFixtureBrowser('dist');
try {
  const options = await openLiveOptions(browser);
  assert.equal(await options.eval(`(async()=>{
    const {settings:s}=await chrome.runtime.sendMessage({type:'get-full-settings'});
    s.imageTranslate.engine='tesseract-wasm';
    s.imageTranslate.tessLangs=['eng'];
    for(const p of s.providers) {p.enabled=false;p.baseUrl=''}
    return (await chrome.runtime.sendMessage({type:'save-settings',settings:s})).ok
  })()`), true);
  if (checkPacks) await options.eval(`(${installPacks})(chrome,${JSON.stringify(optionalPacks)})`);
  const origin = `chrome-extension://${browser.extensionId}/`;
  const target = (await browser.send('Target.getTargets')).targetInfos.find(t => t.url === origin+'background.js');
  const sw = await browser.attach(target.targetId);
  await sw.eval(`chrome.offscreen.createDocument({url:'offscreen/offscreen.html',reasons:['WORKERS'],justification:'Offline OCR verification'})`);
  const doc = (await browser.send('Target.getTargets')).targetInfos.find(t => t.url === origin+'offscreen/offscreen.html');
  const workerPage = await browser.attach(doc.targetId);
  await workerPage.eval(`globalThis.loads=[];
    globalThis.Worker=class extends Worker {
      constructor(url,...rest){super(url,...rest);loads.push(url)}
      postMessage(message,...rest){
        if(message.action==='recognize') globalThis.ocrWorker=this;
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
  console.log('Edge offline OCR', loads.map(url=>url.slice(origin.length)), result.segments.map(s=>s.text));
  if (checkPacks) {
    const sizes = await workerPage.eval(`(${verifyWorkerPacks})(ocrWorker,${JSON.stringify(optionalPacks)})`);
    console.log('Edge Worker matched verified traineddata:', sizes);
  }
} finally { await browser.close(); }
