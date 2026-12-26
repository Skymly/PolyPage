/** Compare the Options disclosure with requests seen by isolated loopback providers. */
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { openFixtureBrowser } from './chromium-fixture.mjs';
import { openLiveOptions } from './live-settings.mjs';

const calls = [];
const server = createServer(async (req, res) => {
  const buffers = [];
  for await (const chunk of req) buffers.push(chunk);
  calls.push({ path: req.url, body: JSON.parse(Buffer.concat(buffers).toString()) });
  res.setHeader('Content-Type', 'application/json');
  if (req.url === '/primary') return res.writeHead(503).end('{"error":"fixture"}');
  if (req.url === '/backup') return res.end('{"translations":["你好"]}');
  const content = JSON.stringify([{ text: 'HELLO WORLD', translation: '你好' }]);
  res.end(JSON.stringify({ choices: [{ message: { content } }] }));
});
const browser = await openFixtureBrowser('dist');
try {
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const origin = 'http://127.0.0.1:' + server.address().port;
  const options = await openLiveOptions(browser);
  const send = message => options.eval(`chrome.runtime.sendMessage(${JSON.stringify(message)})`);
  const settings = (await send({ type: 'get-full-settings' })).settings;
  settings.cacheEnabled = false;
  settings.translationMemory.enabled = false;
  settings.imageTranslate.enabled = true;
  settings.imageTranslate.engine = 'tesseract-wasm';
  settings.providers.forEach(p => { p.enabled = false; p.baseUrl = ''; });
  async function save() {
    const result = await send({ type: 'save-settings', settings });
    assert.ok(result.ok, result.error);
    const page = await openLiveOptions(browser);
    assert.equal(await page.eval('document.querySelector("#img-engine").value'), settings.imageTranslate.engine);
    return page;
  }
  function hint(page, engine) {
    return page.eval(`(() => {
      const field = document.querySelector('#img-engine');
      field.value = ${JSON.stringify(engine)};
      field.dispatchEvent(new Event('change', { bubbles: true }));
      return document.querySelector('#imagetranslate .hint').innerText;
    })()`);
  }
  const page = await save();
  const localHint = await page.eval('document.querySelector("#imagetranslate .hint").innerText');
  for (const word of ['本机', '图片', '仅识别', '文字', '当前翻译服务', '回退服务']) {
    assert.ok(localHint.includes(word), localHint);
  }
  assert.doesNotMatch(localHint, /多模态视觉模型/);
  const visionHint = await hint(page, 'llm-vision');
  assert.match(visionHint, /图片.*发送.*视觉/);
  assert.doesNotMatch(visionHint, /仅识别/);
  assert.equal(await hint(page, 'tesseract-wasm'), localHint);

  const png = await readFile(new URL('./fixtures/hello-world.png', import.meta.url));
  const url = 'data:image/png;base64,' + png.toString('base64');
  const ocr = requestId => send({ type: 'ocr-request', requestId, url, naturalWidth: 360, naturalHeight: 80 });
  const local = await ocr('local');
  assert.ok(local.ok, local.error);
  assert.equal(local.recognitionOnly, true);
  assert.match(local.segments[0].text, /HELLO\s+WORLD/i);
  assert.deepEqual(calls, []);

  settings.providers = ['primary', 'backup'].map(id => ({
    ...settings.providers[0], id, name: id, enabled: true, type: 'custom-http', baseUrl: origin + '/' + id,
    apiKey: '', method: 'POST', bodyTemplate: '{"q":{{texts}}}', responsePath: 'translations',
    sourceLanguage: 'English', targetLanguage: '简体中文',
  }));
  settings.activeProviderId = 'primary';
  settings.failoverChain = ['backup'];
  await save();
  const doc = (await browser.send('Target.getTargets')).targetInfos.find(target =>
    target.url === `chrome-extension://${browser.extensionId}/offscreen/offscreen.html`);
  const offscreen = await browser.attach(doc.targetId);
  await offscreen.eval(`(() => {
    const post = Worker.prototype.postMessage;
    Worker.prototype.postMessage = function (message, ...rest) {
      if (message.action !== 'recognize') return post.call(this, message, ...rest);
      Worker.prototype.postMessage = post;
      globalThis.releaseRecognition = () => post.call(this, message, ...rest);
    };
  })()`);
  const pending = ocr('switch-mid-recognition');
  const stop = Date.now() + 5000;
  while (!await offscreen.eval('!!globalThis.releaseRecognition')) {
    assert.ok(Date.now() < stop, 'The local recognition did not start');
    await delay(25);
  }
  settings.activeProviderId = 'backup';
  await save();
  await offscreen.eval('releaseRecognition()');
  const changed = await pending;
  assert.equal(changed.ok, false);
  assert.equal(changed.kind, 'config');
  assert.match(changed.error, /设置已变更/);
  assert.deepEqual(calls, []);
  console.log('No text sent when the active service changed during recognition.');
  settings.activeProviderId = 'primary';
  await save();
  const translated = await ocr('text');
  assert.ok(translated.ok, translated.error);
  assert.equal(translated.segments[0].translation, '你好', JSON.stringify(translated));
  assert.deepEqual([...new Set(calls.map(c => c.path))], ['/primary', '/backup']);
  for (const { body } of calls) assert.deepEqual(body, { q: [local.segments[0].text] });
  console.log('Tesseract local only, then text only', calls.map(c => c.path));
  calls.length = 0;

  Object.assign(settings.providers[0], {
    type: 'openai-compatible', model: 'fixture', supportsVision: true, baseUrl: origin + '/vision',
  });
  settings.imageTranslate.engine = 'llm-vision';
  const visionPage = await save();
  assert.equal(await visionPage.eval('document.querySelector("#imagetranslate .hint").innerText'), visionHint);
  const vision = await ocr('vision');
  assert.ok(vision.ok, vision.error);
  assert.equal(vision.segments[0].translation, '你好');
  assert.equal(calls.length, 1);
  assert.match(calls[0].path, /^\/vision\//);
  const content = calls[0].body.messages.flatMap(message => message.content);
  assert.match(content.find(item => item.type === 'image_url').image_url.url, /^data:image\/.+;base64,/);
  console.log('Vision image only to', calls[0].path);
} finally {
  server.close();
  server.closeAllConnections();
  await browser.close();
}
