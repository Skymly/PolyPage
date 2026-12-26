/**
 * Isolated Edge check for optional OCR packs.
 *
 * This uses only a temporary browser profile, a loopback HTTP fixture and the
 * documented tessdata_fast download. It never installs the native host.
 */
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { execFileSync } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { openFixtureBrowser } from './chromium-fixture.mjs';
import { openLiveOptions } from './live-settings.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const temp = await mkdtemp(path.join(os.tmpdir(), 'polypage-ocr-pack-'));
const frenchPng = path.join(temp, 'french.png');
const font = 'C:/Windows/Fonts/arial.ttf';
execFileSync(process.env.PYTHON || 'python', ['-c', `
from PIL import Image, ImageDraw, ImageFont
import sys
image = Image.new("RGB", (1200, 220), "white")
draw = ImageDraw.Draw(image)
draw.text((45, 55), "ÉLÈVE FRANÇAIS À PARIS", fill="black",
          font=ImageFont.truetype(sys.argv[2], 76))
image.save(sys.argv[1], "PNG")
`, frenchPng, font], { windowsHide: true });

const french = await readFile(frenchPng);
const hello = await readFile(new URL('./fixtures/hello-world.png', import.meta.url));
let translationCalls = 0;
const server = createServer(async (req, res) => {
  if (req.url === '/hello-world.png' || req.url === '/french.png') {
    const body = req.url === '/hello-world.png' ? hello : french;
    res.writeHead(200, { 'content-type': 'image/png', 'content-length': body.byteLength });
    res.end(body);
    return;
  }
  if (req.url === '/translate') {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    translationCalls += 1;
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ translations: (body.q ?? []).map((text) => `译 ${text}`) }));
    return;
  }
  res.writeHead(200, { 'content-type': 'text/html;charset=utf-8' });
  res.end(`<!doctype html><title>OCR packs</title>
    <img id="sample" width="900" height="180" src="/hello-world.png">`);
});
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const origin = `http://127.0.0.1:${server.address().port}`;
const browser = await openFixtureBrowser('dist');

async function until(label, fn, timeout = 60_000) {
  const end = performance.now() + timeout;
  while (performance.now() < end) {
    const value = await fn();
    if (value) return value;
    await new Promise((resolve) => setTimeout(resolve, 150));
  }
  throw new Error(`Timed out: ${label}`);
}

try {
  const ext = await openLiveOptions(browser);
  const settings = {
    schemaVersion: 6,
    activeProviderId: 'fixture',
    providers: [{
      id: 'fixture',
      name: 'OCR fixture',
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
    imageTranslate: {
      enabled: true,
      trigger: 'both',
      engine: 'tesseract-wasm',
      tessLangs: ['eng'],
    },
    ocrPacks: { extraLangs: [] },
    siteRules: [],
  };
  const save = await ext.eval(`chrome.runtime.sendMessage({type:'save-settings',settings:${JSON.stringify(settings)}})`);
  assert.equal(save?.ok, true);
  const page = await browser.page(`${origin}/`);

  async function tabCommand(type, extra = {}) {
    return ext.eval(`(async()=> {
      const tabs = await chrome.tabs.query({});
      const tab = tabs.find(t => (t.url ?? '').startsWith(${JSON.stringify(origin)}));
      if (!tab) throw new Error('OCR fixture tab not found');
      return chrome.tabs.sendMessage(tab.id, ${JSON.stringify({ type, ...extra })}, { frameId: 0 });
    })()`);
  }
  async function panelText() {
    const state = await tabCommand('wt:get-state');
    return state?.ocrPanelText ?? '';
  }
  async function runImage(name) {
    const before = translationCalls;
    await page.eval(`(async()=>{const img=document.querySelector('#sample');
      img.src=${JSON.stringify(`${origin}/${name}.png`)};await img.decode()})()`);
    const started = await tabCommand('wt:translate-image', { url: `${origin}/${name}.png` });
    assert.equal(started.ok, true);
    return until(`${name} OCR`, async () => {
      const text = await panelText();
      return translationCalls > before && text.includes('译 ') && text;
    });
  }
  await until('content script', async () => (await tabCommand('wt:get-state').catch(() => null))?.injected === true);

  const bundled = await runImage('hello-world');
  assert.match(bundled, /HELLO\s+WORLD/i);
  const missingSettings = {
    ...settings,
    imageTranslate: { ...settings.imageTranslate, tessLangs: ['eng', 'fra'] },
    ocrPacks: { extraLangs: ['fra'] },
  };
  // Import on a fresh machine can reference a pack that is absent in IDB.
  // Ordinary draft saves preserve the actual download/remove selection.
  assert.equal((await ext.eval(`chrome.runtime.sendMessage({type:'save-settings',replaceAll:true,settings:${JSON.stringify(missingSettings)}})`))?.ok, true);
  assert.deepEqual(await ext.eval(`chrome.runtime.sendMessage({type:'get-full-settings'}).then(r=>r.settings.ocrPacks.extraLangs)`), ['fra']);
  const missing = await runImage('french');
  const errorLog = await ext.eval(`chrome.runtime.sendMessage({type:'get-error-log'})`);
  assert.ok(Array.isArray(errorLog?.entries) &&
    errorLog.entries.some((entry) => String(entry.message).includes('fra')));
  console.log('OCR bundled + missing-pack rounds passed', { bundled: bundled.slice(0, 100), missing: missing.slice(0, 100) });

  const downloaded = await ext.eval(`chrome.runtime.sendMessage({type:'ocr-pack-download',lang:'fra'})`);
  assert.equal(downloaded?.ok, true);
  const status = await ext.eval(`chrome.runtime.sendMessage({type:'ocr-pack-progress'})`);
  assert.equal(status?.packs?.find((pack) => pack.id === 'fra')?.status, 'ready');
  const installed = await runImage('french');
  assert.match(installed, /[ÉE]L[ÈE]VE|FRAN[ÇC]AIS/i);
  console.log('OCR French pack installed round passed', installed.slice(0, 120));

  // Force a new Worker so the offline round cannot reuse the first WASM FS.
  const targets = await browser.send('Target.getTargets');
  const sw = await browser.attach(targets.targetInfos.find(t => t.url === `chrome-extension://${browser.extensionId}/background.js`).targetId);
  await sw.send('Network.enable');
  await sw.send('Network.setBlockedURLs', { urls: ['*raw.githubusercontent.com*'] });
  await sw.eval(`chrome.offscreen.closeDocument()`);
  assert.equal(await sw.eval(`chrome.offscreen.hasDocument()`), false);
  const blocked = await sw.eval(`fetch('https://raw.githubusercontent.com/tesseract-ocr/tessdata_fast/main/fra.traineddata',
    {method:'HEAD',credentials:'omit'}).then(()=>false,()=>true)`);
  assert.equal(blocked, true, 'download origin must be blocked');
  const offlineInstalled = await runImage('french');
  assert.match(offlineInstalled, /[ÉE]L[ÈE]VE|FRAN[ÇC]AIS/i);
  console.log('OCR installed-pack blocked-network round passed', offlineInstalled.slice(0, 120));

  const removed = await ext.eval(`chrome.runtime.sendMessage({type:'ocr-pack-remove',lang:'fra'})`);
  assert.equal(removed?.ok, true);
  const afterRemove = await ext.eval(`chrome.runtime.sendMessage({type:'ocr-pack-progress'})`);
  assert.equal(afterRemove?.packs?.find((pack) => pack.id === 'fra')?.status, 'absent');
  const bundledAgain = await runImage('hello-world');
  assert.match(bundledAgain, /HELLO\s+WORLD/i);
  assert.equal(translationCalls, 5);
  console.log('OCR remove + bundled recovery round passed', bundledAgain.slice(0, 120));
  console.log(JSON.stringify({ translationCalls }));
} finally {
  await browser.close();
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
  await rm(temp, { recursive: true, force: true });
}
