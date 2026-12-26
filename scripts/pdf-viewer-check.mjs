/** Exercise the built reader with real PDF.js tasks. Only the native port and
 * translation/OCR responses are simulated. No user files or external services. */
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { openFixtureBrowser } from './chromium-fixture.mjs';
import { openLiveOptions } from './live-settings.mjs';
import { textPdf, viewerFixturePdf } from './fixtures/text-pdf.mjs';

async function until(label, check) {
  const deadline = Date.now() + 8000;
  do {
    const value = await check();
    if (value) return value;
    await sleep(30);
  } while (Date.now() < deadline);
  throw Error('Timed out: ' + label);
}

async function observe(sample, delaySettings) {
  const pdf = await import('/vendor/pdf.min.mjs');
  pdf.GlobalWorkerOptions.workerSrc = chrome.runtime.getURL('viewer/pdf-worker.mjs');
  const task = pdf.getDocument({ data: atob(sample) });
  const doc = await task.promise;
  const page = Object.getPrototypeOf(await doc.getPage(1));
  await doc.destroy();
  const state = globalThis.trace = { renders: [], text: [], ocr: 0, requests: [], destroyed: 0, terminated: 0 };
  const terminate = Worker.prototype.terminate;
  Worker.prototype.terminate = function () { state.terminated++; return terminate.call(this); };
  const loadTask = Object.getPrototypeOf(task);
  const destroy = loadTask.destroy;
  loadTask.destroy = function () { state.destroyed++; return destroy.call(this); };
  const render = page.render;
  page.render = function (...args) {
    const result = render.apply(this, args);
    result.promise.then(() => state.renders.push('ok'), e => state.renders.push(e.message));
    return result;
  };
  const text = page.getTextContent;
  page.getTextContent = function (...args) {
    const result = text.apply(this, args);
    result.then(r => state.text.push(r.items.length), e => state.text.push(e.message));
    return result;
  };
  const send = chrome.runtime.sendMessage.bind(chrome.runtime);
  chrome.runtime.sendMessage = (msg, done) => {
    if (msg.type === 'ocr-request') {
      state.ocr++;
      return done({ ok: true, segments: [] });
    }
    if (msg.type === 'translate') {
      state.requests.push(...msg.items.map(i => i.key));
      return done({ results: Object.fromEntries(msg.items.map(i => [i.key, '译文：' + i.text])), errors: {} });
    }
    if (msg.type === 'get-viewer-settings' && delaySettings) {
      return send(msg, settings => { globalThis.releaseSettings = () => done(settings); });
    }
    return send(msg, done);
  };
}

function load(data) {
  const file = new File([Uint8Array.from(atob(data), c => c.charCodeAt(0))], 'sample.pdf', { type: 'application/pdf' });
  const input = document.querySelector('#local-file');
  const transfer = new DataTransfer();
  transfer.items.add(file);
  input.files = transfer.files;
  input.dispatchEvent(new Event('change'));
}

function holdGateway() {
  const calls = globalThis.calls = [];
  chrome.runtime.connectNative = () => {
    let receive;
    return {
      onMessage: { addListener(cb) { receive = cb; } },
      onDisconnect: { addListener() {} },
      disconnect() {},
      postMessage({ id, method, params }) {
        calls.push([method, params]);
        const reply = result => receive({ jsonrpc: '2.0', id, result });
        if (method === 'ping') globalThis.releasePing = () => reply({ protocol: 2 });
        else if (method === 'capabilities') reply({ protocol: 2, supportsVision: params.backend === 'scan' });
        else throw Error(method);
      },
    };
  };
}

const browser = await openFixtureBrowser();
const root = 'chrome-extension://' + browser.extensionId + '/';
const pick = (page, data) => page.eval(`(${load})('${data.toString('base64')}')`);
const close = page => browser.send('Target.closeTarget', { targetId: page.targetId });
const wait = (page, expr) => until(expr, () => page.eval(expr));

async function open(delaySettings = false) {
  const page = await browser.page(root + 'viewer/pdf-viewer.html');
  await wait(page, 'document.readyState==="complete" && !!document.querySelector("#local-file:enabled")');
  await page.eval(`(${observe})('${textPdf().toString('base64')}', ${delaySettings})`);
  return page;
}

try {
  const config = await openLiveOptions(browser);
  const target = (await browser.send('Target.getTargets')).targetInfos.find(t => t.url === root + 'background.js');
  const sw = await browser.attach(target.targetId);
  await sw.eval(`(${holdGateway})()`);
  for (const backend of ['plain', 'scan']) {
    const settings = {
      schemaVersion: 6, activeProviderId: 'test', imageTranslate: { enabled: true, engine: 'llm-vision' },
      providers: [{ id: 'test', name: 'slow', type: 'native-host', enabled: true, hostName: 'com.skymly.polypage.testpdf',
        backend, sourceLanguage: 'auto', targetLanguage: '简体中文' }],
    };
    await sw.eval('globalThis.releasePing = undefined');
    assert.ok(await config.eval(`chrome.runtime.sendMessage({type:'save-settings', settings:${JSON.stringify(settings)}}).then(r=>r.ok)`));
    await wait(sw, 'typeof releasePing === "function"');
    const page = await open();
    await pick(page, viewerFixturePdf('scan'));
    const hint = "document.querySelector('.scanned-hint')?.textContent";
    assert.match(await wait(page, hint), /正在检测/);
    assert.equal(await page.eval("!!document.querySelector('.ocr-page-btn')"), false);
    await sw.eval('releasePing()');
    if (backend === 'scan') {
      await wait(page, "!!document.querySelector('.ocr-page-btn')");
      await page.eval("document.querySelector('.ocr-page-btn').click()");
      await wait(page, 'trace.ocr === 1');
    } else {
      await wait(page, hint + ".includes('不支持')");
      assert.equal(await page.eval("!!document.querySelector('.ocr-page-btn')"), false);
    }
    await close(page);
  }
  assert.deepEqual(await sw.eval('calls'), ['plain', 'scan'].flatMap(backend => [['ping', {}], ['capabilities', { backend }]]));
  console.log('Slow gateway: pending scan updated in place for both backend outcomes.');

  for (const delayed of [false, true]) {
    const page = await open(delayed);
    const select = value => page.eval(`document.querySelector('#mode-select').value='${value}';
      document.querySelector('#mode-select').dispatchEvent(new Event('change'))`);
    if (!delayed) await select('original');
    await pick(page, textPdf());
    if (delayed) {
      await wait(page, 'typeof releaseSettings === "function"');
      await select('original');
      await page.eval('releaseSettings()');
    }
    await wait(page, "!!document.querySelector('.src')");
    assert.deepEqual(await page.eval("[document.querySelector('#mode-select').value,trace.requests]"), ['original', []]);
    await select('bilingual');
    await wait(page, "document.querySelector('.dst').textContent.startsWith('译文：')");
    assert.deepEqual(await page.eval('trace.requests'), ['p1-0']);
    await close(page);
  }
  console.log('Original mode: 0 translations before switching to bilingual, then 1, with and without delayed settings.');

  const damaged = await open();
  await pick(damaged, viewerFixturePdf('render-error'));
  await wait(damaged, "!!document.querySelector('.ocr-page-btn')");
  await damaged.eval("document.querySelector('.ocr-page-btn').click()");
  await wait(damaged, "!!document.querySelector('.ocr-page-error')");
  assert.deepEqual(await damaged.eval('[trace.renders,trace.ocr]'), [Array(2).fill('Bounding box is required.'), 0]);
  await close(damaged);

  const unreadable = await open();
  await pick(unreadable, viewerFixturePdf('text-error'));
  assert.match(await wait(unreadable, "document.querySelector('.page-error')?.textContent"), /Inconsistent generation/);
  assert.deepEqual(await unreadable.eval("[trace.renders,trace.ocr,!!document.querySelector('.scanned-hint')]"), [['ok'], 0, false]);
  const errors = await unreadable.eval('trace.text');
  assert.ok(errors.length > 0 && errors.every(error => /Inconsistent generation/.test(error)));
  await unreadable.eval("document.querySelector('.page-error').click()");
  await wait(unreadable, `trace.text.length > ${errors.length} && !!document.querySelector('.page-error')`);
  assert.match(await unreadable.eval("document.querySelector('.page-error').textContent"), /文本提取失败/);
  assert.equal(await unreadable.eval('trace.ocr'), 0);
  await unreadable.eval("document.querySelector('.ocr-page-btn').click()");
  await wait(unreadable, "trace.ocr === 1 && !!document.querySelector('.page-error:enabled')");
  assert.equal(await unreadable.eval("!!document.querySelector('.scanned-hint')"), false);
  await close(unreadable);

  const invalid = await open();
  await pick(invalid, Buffer.from('%PDF-1.4\n%%EOF'));
  assert.match(await wait(invalid, "document.querySelector('#fatal').textContent"), /Invalid PDF structure/);
  assert.deepEqual(await invalid.eval('[trace.destroyed,trace.terminated]'), [1, 1]);
  await close(invalid);
  console.log('PDF.js: failed renders sent 0 images, text extraction failure stayed retryable, invalid file destroyed its task and worker once.');

  const page = await open();
  await page.send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 900, deviceScaleFactor: 1, mobile: false });
  await pick(page, textPdf(6, 1));
  await wait(page, `!!document.querySelector('[data-page="6"]')`);
  const downloads = await mkdtemp(path.join(tmpdir(), 'polypage-page-export-'));
  try {
    await browser.send('Browser.setDownloadBehavior', { behavior: 'allow', downloadPath: downloads });
    const result = await page.eval(`document.querySelector('#export-range').value = 'page';
      document.querySelector('[data-page="6"]').scrollIntoView();
      document.querySelector('#export-btn').click();
      [document.elementFromPoint(400, 200).closest('.page').dataset.page, document.querySelector('#page-number').value]`);
    assert.deepEqual(result, ['6', '6']);
    const html = await until('page 6 download', () => readFile(path.join(downloads, 'sample.p6.bilingual.html'), 'utf8').catch(() => null));
    assert.deepEqual(html.match(/<h2>.*?<\/h2>/g), ['<h2>第 6 页</h2>']);
    await wait(page, `!!document.querySelector('[data-page="6"] .src')`);
    await page.eval('scrollTo(0,0)');
    await wait(page, "document.querySelector('#page-number').value === '1'");
    console.log('Rapid scroll: viewport, immediate page number, downloaded name and content all matched page 6. Scroll back restored page 1.');
  } finally {
    if (path.dirname(downloads) === path.resolve(tmpdir()) && path.basename(downloads).startsWith('polypage-page-export-')) {
      await rm(downloads, { recursive: true, force: true, maxRetries: 4, retryDelay: 100 });
    }
  }
} finally {
  await browser.close();
}
