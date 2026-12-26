/** Exercise the real editor, storage and test-provider dispatch in a disposable browser. */
import assert from 'node:assert/strict';
import { setTimeout as sleep } from 'node:timers/promises';
import { openFixtureBrowser } from './chromium-fixture.mjs';

const browser = await openFixtureBrowser(process.argv[2] || 'dist');
const origin = 'chrome-extension://' + browser.extensionId + '/';
const url = origin + 'options/options.html';

async function until(label, fn) {
  const end = performance.now() + 10000;
  do {
    const result = await fn();
    if (result) return result;
    await sleep(50);
  } while (performance.now() < end);
  throw new Error('Timeout waiting for ' + label);
}

async function options() {
  const page = await browser.page(url);
  await until('provider editor', () => page.eval('!!document.querySelector(".provider-row")'));
  return page;
}

try {
  const seed = await options();
  const target = await until('service worker', async () =>
    (await browser.send('Target.getTargets')).targetInfos.find(t =>
      t.type === 'service_worker' && t.url.startsWith(origin)));
  const worker = await browser.attach(target.targetId);
  // Capture the final wire body without using a real service, key or model.
  await worker.send('Network.enable');
  await worker.send('Network.setBlockedURLs', { urls: ['https://*', 'http://*'] });
  await worker.eval(`
    globalThis.requests = [];
    globalThis.fetch = async (url, init) => {
      requests.push({ url: String(url), body: JSON.parse(init.body) });
      return Response.json(String(url).includes('/v2/translate')
        ? { translations: [{text:'你好'}] }
        : { choices: [{message:{content:'你好'}}] });
    };
  `);
  for (const [host, model, levels, level] of [
    ['api.minimax.io', 'MiniMax-M4', ['', 'low', 'medium', 'high', 'xhigh', 'max'], 'xhigh'],
    ['api.moonshot.cn', 'kimi-k3.1-pro', ['', 'low', 'high', 'max'], 'low'],
    ['api-free.deepl.com', '', ['default', 'more', 'less'], 'more'],
  ]) {
    const provider = {
      id: 'test', name: host, type: model ? 'openai-compatible' : 'deepl',
      baseUrl: 'https://' + host + (model ? '/v1' : ''), apiKey: 'synthetic', model,
      sourceLanguage: 'English', targetLanguage: '简体中文', enabled: true,
    };
    const save = p => seed.eval('chrome.runtime.sendMessage(' + JSON.stringify({
      type: 'save-settings', replaceAll: true,
      settings: { schemaVersion: 6, activeProviderId: provider.id, providers: [p] },
    }) + ')');
    assert.equal((await save(provider)).ok, true);
    if (model) {
      const denied = await save({ ...provider, thinkingLevel: 'none' });
      assert.equal(denied.ok, false);
      assert.match(denied.error, /思考级别/);
    }
    const page = await options();
    const input = 'document.querySelector("#f-' + (model ? 'thinking-level' : 'formality') + '")';
    assert.deepEqual(await page.eval('[...' + input + '.options].map(o => o.value)'), levels);
    if (!model) assert.match(await page.eval(input + '.parentElement.textContent'), /默认语气/);
    await page.eval(`(() => {
      const select = ${input};
      select.value = ${JSON.stringify(level)};
      select.dispatchEvent(new Event('change', { bubbles: true }));
      document.querySelector('#save').click();
    })()`);
    await until('save acknowledgement', () => page.eval('document.querySelector("#toast").textContent.includes("设置已保存")'));
    const reload = await options();
    assert.equal(await reload.eval(input + '.value'), level);
    await reload.eval('document.querySelector("#test-provider").click()');
    await until('provider response', () => reload.eval('document.querySelector("#test-result").textContent.includes("你好")'));
    const captured = await worker.eval('requests.splice(0)');
    assert.equal(captured.length, 1);
    const [{ url, body }] = captured;
    assert.equal(url, provider.baseUrl + (model ? '/chat/completions' : '/v2/translate'));
    if (model) {
      assert.equal(body.model, model);
      assert.equal(body.reasoning_effort, level);
      assert.equal(body.thinking, undefined);
    } else {
      assert.equal(body.formality, 'prefer_more');
      assert.equal(body.target_lang, 'ZH');
    }
    console.log(host, 'available', levels, 'restored', level, 'request', body.reasoning_effort ?? body.formality);
  }
  // Exercise the native diagnostics UI without touching machine registration.
  await worker.eval(`
    globalThis.methods = [];
    chrome.runtime.connectNative = () => {
      let reply;
      return {
        disconnect() {},
        onMessage: { addListener(fn) { reply = fn; } },
        onDisconnect: { addListener() {} },
        postMessage({ id, method, params }) {
          methods.push(method);
          const send = result => reply({ jsonrpc: '2.0', id, result });
          if (method === 'ping') send({ protocol: 2 });
          else if (method === 'capabilities' && params.backend === 'speech') {
            send({ protocol: 2, supportsAsr: true, supportsText: false, backend: 'speech' });
          } else reply({ jsonrpc: '2.0', id, error: { code: -32007, message: 'unknown backend' } });
        },
      };
    };
  `);
  const native = (backend, hostName = 'com.skymly.polypage.gateway.fixture') => seed.eval(
    'chrome.runtime.sendMessage(' + JSON.stringify({ type: 'save-settings', replaceAll: true,
      settings: { schemaVersion: 6, activeProviderId: 'n', providers: [
        { id: 'n', type: 'native-host', name: 'Fixture', enabled: true, hostName, backend },
      ] },
    }) + ')');
  assert.equal((await native('speech', 'com.skymly.polypage.dev-test')).ok, false);
  assert.equal((await native('speech')).ok, true);
  const speech = await options();
  await speech.eval('document.querySelector("#test-provider").click()');
  const status = await until('ASR-only result', () => speech.eval(
    'document.querySelector("#test-result.ok")?.textContent'));
  assert.match(status, /支持转写.*未实测/);
  assert.doesNotMatch(status, /示例译文/);
  assert.equal((await native('unknown')).ok, true);
  const bad = await options();
  await bad.eval('document.querySelector("#host-check").click()');
  const error = await until('capability failure', () => bad.eval(
    'document.querySelector("#host-status.bad")?.textContent'));
  assert.match(error, /网关已连接.*后端能力查询失败/);
  const methods = await worker.eval('methods');
  assert.deepEqual([...new Set(methods)].sort(), ['capabilities', 'ping']);
  console.log(status, error, methods);
} finally {
  await browser.close();
}
