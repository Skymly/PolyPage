/** Verify the real content listener, its debounced observer and the request
 * bodies after restoring and reactivating a translated tab in isolated Edge. */
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { setTimeout as delay } from 'node:timers/promises';
import { openFixtureBrowser } from './chromium-fixture.mjs';
import { SCHEMA_VERSION } from './schema-version.mjs';

const original = 'First visible sentence. Last visible sentence.';
const requests = [];
const server = createServer(async (req, res) => {
  if (req.url === '/translate' && req.method === 'POST') {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const { q } = JSON.parse(Buffer.concat(chunks));
    requests.push(...q);
    res.writeHead(200, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({ translations: q.map(s => `译:${s}`) }));
  }
  res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
  res.end(`<!doctype html><style>.invisible { display: none }</style>
    <p id="sample">First visible sentence. <script type="application/json">{"secret":true}</script><code>privateCode()</code><button>private control</button><span class="skip"><b>private rule</b></span><span class="invisible">private CSS</span>Last visible sentence.</p>`);
});

async function until(label, condition) {
  const end = Date.now() + 7500;
  do {
    const value = await condition();
    if (value) return value;
    await delay(40);
  } while (Date.now() < end);
  throw Error(`Timed out: ${label}. Requests: ${JSON.stringify(requests)}`);
}

const browser = await openFixtureBrowser();
try {
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const origin = `http://127.0.0.1:${server.address().port}`;
  const options = await browser.page(`chrome-extension://${browser.extensionId}/options/options.html`);
  await until('Options', () => options.eval('!!document.querySelector(".provider-row")'));
  const settings = {
    schemaVersion: SCHEMA_VERSION, activeProviderId: 'fixture', autoTranslate: false,
    cacheEnabled: false, translationMemory: { enabled: false }, defaultDisplayMode: 'bilingual',
    siteRules: [{ id: 'exclude', enabled: true, match: ['127.0.0.1'], excludeSelectors: ['.skip'] }],
    providers: [{ id: 'fixture', name: 'Fixture', type: 'custom-http', enabled: true,
      baseUrl: `${origin}/translate`, method: 'POST', sourceLanguage: 'en', targetLanguage: 'zh',
      bodyTemplate: '{"q":{{texts}}}', responsePath: 'translations' }],
  };
  const saved = await options.eval(`chrome.runtime.sendMessage({type:'save-settings',settings:${JSON.stringify(settings)}})`);
  assert.equal(saved.ok, true);
  const page = await browser.page(origin + '/');
  const tabId = await until('fixture tab', () => options.eval(
    `chrome.tabs.query({}).then(t=>t.find(x=>x.url===${JSON.stringify(origin + '/')})?.id)`));
  const send = (type, mode) => options.eval(
    `chrome.tabs.sendMessage(${tabId},${JSON.stringify({ type, mode })},{frameId:0}).catch(()=>null)`);
  const complete = (count, mode) => until(`${mode}: ${count} paragraphs`, async () => {
    const state = await send('wt:get-state');
    return state?.active && state.mode === mode && state.total === count && state.translated === count &&
      state.pending === 0 && state.failed === 0;
  });
  await until('initial scan', async () => (await send('wt:get-state'))?.total === 1);
  const before = await page.eval('sample.innerHTML');
  for (const command of ['wt:set-mode', 'wt:translate']) {
    assert.equal((await send(command, 'original')).ok, true);
    assert.equal((await send('wt:get-state')).active, false);
    assert.deepEqual(requests, []);
  }
  assert.equal((await send('wt:restore')).ok, true);
  for (const [command, mode] of [
    ['wt:toggle', 'bilingual'], ['wt:set-mode', 'translated'], ['wt:translate', 'inline'],
  ]) {
    requests.length = 0;
    assert.equal((await send(command, command === 'wt:toggle' ? undefined : mode)).ok, true);
    await complete(1, mode);
    assert.deepEqual(requests, [original]);
    const next = `Dynamic sentence from ${mode}.`;
    await page.eval(`(() => {const el=document.createElement('p');el.id='dynamic';el.textContent=${JSON.stringify(next)};document.body.append(el)})()`);
    await complete(2, mode);
    assert.deepEqual(requests, [original, next]);
    if (mode === 'bilingual') {
      const updated = 'Text node changed without replacing its parent.';
      await page.eval(`dynamic.firstChild.data=${JSON.stringify(updated)}`);
      await until('replacement translation', () => page.eval(`dynamic.nextElementSibling.textContent===${JSON.stringify('译:' + updated)}`));
      assert.deepEqual(requests, [original, next, updated]);
      await page.eval('dynamic.remove()');
      await complete(1, mode);
    }
    // Allow one rescan after our synthetic mutation, then watch a full debounce
    // period. Replacing textContent on each render used to schedule another one.
    await delay(1000);
    await page.eval(`window.changes=0;window.monitor=new MutationObserver(list=>changes+=list.length);
      monitor.observe(document.body,{subtree:true,childList:true,characterData:true})`);
    await delay(1100);
    assert.equal(await page.eval('monitor.disconnect();changes'), 0, `${mode}: unexpected redraws`);
    assert.equal(requests.length, mode === 'bilingual' ? 3 : 2);
    assert.equal((await send('wt:restore')).ok, true);
    assert.equal(await page.eval(`document.getElementById('dynamic')?.remove();sample.innerHTML`), before);
    assert.equal(await page.eval('document.querySelectorAll("[data-wt-id],.wt-bilingual-block,.wt-inline-dst,.wt-inline-src").length'), 0);
    assert.equal(await page.eval('sample.hasAttribute("class")'), false);
    console.log(command, mode, 'requests:', requests.length, 'observer idle, exact source restored');
  }

  assert.equal((await send('wt:translate', 'bilingual')).ok, true);
  await complete(1, 'bilingual');
  requests.length = 0;
  await page.eval(`window.roots=[0,1].map(()=>{const host=document.createElement('section');
    const inner=document.createElement('section');host.attachShadow({mode:'open'}).append(inner);
    document.body.append(host);return inner.attachShadow({mode:'open'})})`);
  await delay(1000);
  const titles = ['Nested first shadow paragraph.', 'Nested second shadow paragraph.'];
  await page.eval(`roots.forEach((r,i)=>{const p=document.createElement('p');p.textContent=${JSON.stringify(titles)}[i];r.append(p)})`);
  await complete(3, 'bilingual');
  assert.deepEqual(requests.slice().sort(), titles);
  await page.eval(`roots[0].host.getRootNode().host.remove()`);
  await complete(2, 'bilingual');
  await page.eval(`roots[0].querySelector('p').textContent='Removed shadow tree.'`);
  await delay(1000);
  assert.equal(requests.length, 2);
  assert.equal((await send('wt:restore')).ok, true);
  assert.equal(await page.eval(`roots.every(root=>!root.querySelector('.wt-bilingual-block,[data-wt-id]'))`), true);
  console.log('Two nested shadow trees: 2 translations, 0 detached requests, restore passed.');
} finally {
  server.close();
  server.closeAllConnections();
  await browser.close();
}
