/** Options settings/import/concurrency acceptance checks in an isolated Edge profile. */
import assert from 'node:assert/strict';
import { setTimeout as sleep } from 'node:timers/promises';
import { openFixtureBrowser } from './chromium-fixture.mjs';
import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { once } from 'node:events';

const browser = await openFixtureBrowser(process.argv[2] || 'dist');
const base = `chrome-extension://${browser.extensionId}`;
const optionsUrl = `${base}/options/options.html`;

async function until(label, fn, timeout = 10_000) {
  const end = performance.now() + timeout;
  while (performance.now() < end) {
    const value = await fn();
    if (value) return value;
    await sleep(80);
  }
  throw new Error(`Timed out: ${label}`);
}

const provider = (id, name) => ({
  id,
  name,
  type: 'custom-http',
  baseUrl: 'http://127.0.0.1:1/translate',
  apiKey: '',
  model: '',
  sourceLanguage: 'auto',
  targetLanguage: '简体中文',
  timeoutMs: 3000,
  maxBatchItems: 10,
  maxBatchChars: 4000,
  method: 'POST',
  bodyTemplate: '{"q":{{texts}}}',
  responsePath: 'translations',
  enabled: true,
});

const settings = {
  schemaVersion: 6,
  activeProviderId: 'a',
  providers: [provider('a', 'First'), provider('b', 'Second')],
  defaultDisplayMode: 'bilingual',
  autoTranslate: false,
  blacklist: ['example.test'],
  defaultSourceLanguage: 'auto',
  defaultTargetLanguage: 'French',
  selectionTranslate: 'always',
  cacheEnabled: true,
  siteRules: [{
    id: 'builtin-youtube',
    match: ['*.youtube.com', 'www.youtube-nocookie.com'],
    subtitleSelectors: ['.ytp-caption-segment'],
    minTextLength: 6,
    enabled: true,
  }],
};

async function openOptions(minProviders = 1) {
  const page = await browser.page(optionsUrl);
  await until('Options runtime', () => page.eval('document.readyState === "complete" && !!chrome?.runtime'));
  await until('provider editor', () => page.eval(`document.querySelectorAll(".provider-row").length >= ${minProviders}`));
  return page;
}

async function saveDirect(page, value) {
  const result = await page.eval(`chrome.runtime.sendMessage({type:'save-settings',settings:${JSON.stringify(value)}})`);
  assert.equal(result?.ok, true);
}

async function stored(page) {
  return page.eval('chrome.runtime.sendMessage({type:"get-full-settings"})').then((res) => res.settings);
}

async function edit(page, id, value) {
  await page.eval(`(() => {
    const field = document.getElementById('${id}');
    field.value = ${JSON.stringify(value)};
    field.dispatchEvent(new Event('input', { bubbles: true }));
    field.dispatchEvent(new Event('change', { bubbles: true }));
  })()`);
}

async function clearToast(page) {
  await page.eval(`document.querySelector('#toast').textContent = '';
    document.querySelector('#toast').classList.add('hidden')`);
}

async function readToast(page, label) {
  return until(label, () => page.eval(`(() => {
    const el = document.querySelector('#toast');
    return el.getClientRects().length && getComputedStyle(el).visibility === 'visible' &&
      el.textContent && { error: el.classList.contains('toast-error'), text: el.textContent };
  })()`));
}

async function savePage(page, expected = /^设置已保存$/, error = false) {
  await clearToast(page);
  await page.eval('document.querySelector("#save").click()');
  const message = await readToast(page, 'save response');
  assert.match(message.text, expected);
  assert.equal(message.error, error);
  return stored(page);
}

async function setFile(page, value) {
  await page.eval(`(() => {
    const input = document.querySelector('#import-file');
    const data = new DataTransfer();
    data.items.add(new File([${JSON.stringify(JSON.stringify(value))}], 'fixture.json', { type: 'application/json' }));
    input.files = data.files;
    input.dispatchEvent(new Event('change', { bubbles: true }));
  })()`);
  await sleep(180);
}

async function checkSiteRules() {
  const submitted = [];
  const article = 'Only this paragraph should reach the translator.';
  const server = createServer(async (req, res) => {
    if (req.url !== '/translate') {
      res.setHeader('Content-Type', 'text/html; charset=utf-8');
      res.end(`<!doctype html><article>
        <p>${article}</p>
        <p data-x="a,b">Excluded by a quoted comma in an attribute.</p>
        <p class="ad">Excluded by a selector function with a comma.</p>
        </article><p>Outside the included region.</p>`);
      return;
    }
    let body = '';
    for await (const chunk of req) body += chunk;
    const { q } = JSON.parse(body);
    submitted.push(...q);
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({ translations: q.map(() => '允许翻译的段落') }));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const origin = 'http://127.0.0.1:' + server.address().port;
  const page = await openOptions();
  async function scan(path) {
    const url = origin + path;
    const content = await browser.page(url);
    try {
      return await until('finished page scan', () => page.eval(`(async () => {
        const tab = (await chrome.tabs.query({})).find(t => t.url === ${JSON.stringify(url)});
        if (!tab) return;
        const { frames } = await chrome.runtime.sendMessage({type:'get-frame-states', tabId: tab.id});
        const state = frames.find(f => f.frameId === 0)?.state;
        return state && !state.pending && { active: state.active, translated: state.translated };
      })()`));
    } finally {
      await browser.send('Target.closeTarget', { targetId: content.targetId });
    }
  }
  try {
    const rule = {
      id: 'site-fixture', match: ['127.0.0.1'], enabled: true,
      includeSelectors: ['article', ':is(.main, .body)'],
      excludeSelectors: ['[data-x="a,b"]', ':is(.ad, .aside)'], subtitleSelectors: ['.caption'],
    };
    await page.eval('window.confirm = () => true');
    await setFile(page, {
      ...settings, providers: [{ ...settings.providers[0], baseUrl: origin + '/translate' }],
      cacheEnabled: false, languageDetection: 'off', autoTranslate: true, siteRules: [rule],
    });
    const open = () => page.eval(`[...document.querySelectorAll('.rule-row')]
      .find(row => row.textContent.includes('127.0.0.1')).querySelector('button').click()`);
    const apply = () => page.eval('document.querySelector("#rule-save").click()');
    const readRule = value => value.siteRules.find(r => r.id === rule.id);
    await until('rule imported', async () => readRule(await stored(page)));
    await open();
    await apply();
    const roundTrip = readRule(await savePage(page));
    const scanned = await scan('/inherited');
    assert.deepEqual({ roundTrip, scanned, submitted }, {
      roundTrip: rule, scanned: { active: true, translated: 1 }, submitted: [article],
    });
    await open();
    await edit(page, 'r-exclude', '.invalid,,.selector');
    await clearToast(page);
    await apply();
    const invalid = await readToast(page, 'invalid selector');
    assert.ok(invalid.error && invalid.text.includes('选择器'));
    assert.equal(await page.eval('document.querySelector("#rule-editor").classList.contains("hidden")'), false);
    assert.deepEqual(readRule(await savePage(page)), rule);
    console.log('Site-rule selector boundaries, validation and actual page translation scope verified.');

    const original = { ...rule, defaultMode: 'original' };
    const current = await stored(page);
    await setFile(page, { ...current, siteRules: [original] });
    await until('original preference imported', async () => readRule(await stored(page))?.defaultMode === 'original');
    await open();
    const selected = await page.eval('document.querySelector("#r-mode").value');
    await apply();
    const saved = readRule(await savePage(page));
    submitted.length = 0;
    const inactive = await scan('/original');
    assert.deepEqual({ selected, saved, inactive, submitted }, {
      selected: 'original', saved: original, inactive: { active: false, translated: 0 }, submitted: [],
    });
    await open();
    await edit(page, 'r-mode', '');
    await edit(page, 'r-exclude', '[data-x="a,b"]\n:is(.ad, .aside)\n.other, .extra');
    await apply();
    assert.deepEqual(readRule(await savePage(page)), { ...rule, excludeSelectors: [...rule.excludeSelectors, '.other, .extra'] });
    assert.deepEqual(await scan('/inherit-again'), { active: true, translated: 1 });
    assert.deepEqual(submitted, [article]);
    console.log('Explicit original blocks automatic translation, switching back to inheritance resumes it.');
  } finally {
    server.closeAllConnections();
    server.close();
  }
}

try {
  let page = await openOptions();
  await checkSiteRules();
  const staleResults = [];
  for (const action of ['add', 'remove']) {
    await saveDirect(page, { ...settings, failoverChain: ['b'] });
    const first = await openOptions(2);
    const second = await openOptions(2);
    if (action === 'add') {
      await first.eval('document.querySelector("#add-provider").click(); document.querySelector("#add-custom").click()');
      await edit(first, 'f-name', 'New');
      await edit(first, 'f-baseurl', 'http://127.0.0.1:1/added');
    } else {
      await first.eval('document.querySelectorAll(".provider-row .icon-btn")[1].click()');
    }
    const saved = await savePage(first);
    assert.equal(saved.providers.length, action === 'add' ? 3 : 1);
    await edit(second, 'draft-target', 'Français');
    const updated = await savePage(second);
    assert.equal(updated.draftTargetLanguage, 'Français');
    staleResults.push([updated.providers.map(p => p.name), updated.failoverChain]);
  }
  assert.deepEqual(staleResults, [[['First', 'Second', 'New'], ['b']], [['First'], []]]);
  console.log('Two Options pages preserve provider additions and removals.');

  const oldConnection = { ...settings.providers[0], apiKey: 'old-fixture', headers: { Authorization: 'header-old' } };
  await saveDirect(page, { ...settings, providers: [oldConnection] });
  const credentials = await openOptions();
  const endpoint = await openOptions();
  await edit(credentials, 'f-apikey', 'new-fixture');
  await edit(credentials, 'f-headers', JSON.stringify({ Authorization: 'header-new' }));
  await edit(credentials, 'f-name', 'Renamed');
  const latest = await savePage(credentials);
  const replacementUrl = 'http://127.0.0.1:1/replacement';
  await edit(endpoint, 'f-baseurl', replacementUrl);
  await endpoint.eval('window.prompts = []; window.confirm = text => { prompts.push(text); return !!window.approved }');
  const declined = await savePage(endpoint, /连接配置.*冲突/, true);
  assert.deepEqual(declined, latest);
  const prompt = await endpoint.eval('window.prompts[0]');
  assert.match(prompt, /类型.*地址.*API Key.*请求头/);
  assert.doesNotMatch(prompt, /new-fixture|old-fixture|header-new|header-old/);
  await endpoint.eval('window.approved = true');
  const approved = await savePage(endpoint);
  assert.equal(await endpoint.eval('window.prompts.length'), 2);
  assert.equal(approved.providers[0].name, 'Renamed');
  assert.equal(approved.providers[0].baseUrl, replacementUrl);
  assert.equal(approved.providers[0].apiKey, oldConnection.apiKey);
  assert.deepEqual(approved.providers[0].headers, oldConnection.headers);
  console.log('Conflicting endpoint and auth edits require confirmation of the complete connection.');

  await saveDirect(page, { ...settings, providers: [
    { ...settings.providers[0], type: 'openai-compatible', model: 'fixture-chat' },
  ] });
  const thinking = await openOptions();
  await edit(thinking, 'f-thinking-level', 'high');
  assert.equal((await savePage(thinking)).providers[0].thinkingLevel, 'high');
  await edit(thinking, 'f-thinking-level', '');
  assert.equal((await savePage(thinking)).providers[0].thinkingLevel, undefined);
  const reloaded = await openOptions();
  assert.equal(await reloaded.eval('document.querySelector("#f-thinking-level").value'), '');
  console.log('Resetting the thinking level removes the explicit value after reload.');

  await saveDirect(page, settings);
  const delayed = await openOptions(2);
  await saveDirect(page, { ...settings, selectionTranslate: 'off' });
  await edit(delayed, 'draft-target', 'Submitted');
  await delayed.eval(`(() => {
    const original = chrome.runtime.sendMessage.bind(chrome.runtime);
    chrome.runtime.sendMessage = (message, callback) => {
      if (message.type !== 'save-settings') return original(message, callback);
      chrome.runtime.sendMessage = original;
      original(message, response => { window.releaseSave = () => callback(response) });
    };
    document.querySelector('#save').click();
  })()`);
  await until('real save completed but response held', () => delayed.eval('!!window.releaseSave'));
  await edit(delayed, 'draft-target', 'Typed later');
  await edit(delayed, 'f-name', 'Later rename');
  assert.equal((await stored(delayed)).draftTargetLanguage, 'Submitted');
  await delayed.eval('window.releaseSave()');
  await until('first save acknowledged', () => delayed.eval('!document.querySelector("#save").disabled'));
  assert.deepEqual(await delayed.eval(`['draft-target','f-name','save-hint'].map(id => {
    const el = document.getElementById(id); return el.value ?? el.textContent;
  })`), ['Typed later', 'Later rename', '有未保存的更改']);
  const savedLater = await savePage(delayed);
  assert.equal(savedLater.draftTargetLanguage, 'Typed later');
  assert.equal(savedLater.providers[0].name, 'Later rename');
  assert.equal(savedLater.selectionTranslate, 'off');
  console.log('Late save response preserves live edits, dirty state and the next save.');

  await saveDirect(page, settings);
  const fallback = await openOptions(2);
  await edit(fallback, 'failover-select', 'b');
  await fallback.eval('document.querySelector("#add-provider").click(); document.querySelector("#add-custom").click()');
  const candidates = await fallback.eval(`(() => {
    const select = document.querySelector('#failover-select');
    return { selected: select.value, ids: Array.from(select.options, o => o.value) };
  })()`);
  assert.equal(candidates.ids.length, 3);
  assert.equal(candidates.selected, 'b');
  await edit(fallback, 'f-baseurl', 'http://127.0.0.1:1/fallback');
  await edit(fallback, 'failover-select', candidates.ids[2]);
  await fallback.eval('document.querySelector("#failover-add").click()');
  assert.equal((await stored(fallback)).providers.length, 2);
  const chained = await savePage(fallback);
  assert.deepEqual(chained.failoverChain, [chained.providers[2].id]);
  assert.equal(chained.providers[2].id, candidates.ids[2]);
  console.log('Draft providers are immediately available for failover without losing the prior selection.');

  await saveDirect(page, settings);
  await page.send('Page.navigate', { url: optionsUrl + '?baseline=' + Date.now() });
  await until('baseline provider list', () => page.eval('document.querySelectorAll(".provider-row").length >= 2'));

  // Record calls while importing malformed files. None may reach save-settings.
  await page.eval(`(() => {
    window.__ppCalls = [];
    window.__ppConfirm = true;
    window.__ppPrompts = [];
    window.confirm = text => { window.__ppPrompts.push(text); return window.__ppConfirm };
    window.__ppOriginalSend = chrome.runtime.sendMessage.bind(chrome.runtime);
    chrome.runtime.sendMessage = (message, callback) => {
      window.__ppCalls.push(message);
      return window.__ppOriginalSend(message, callback);
    };
  })()`);
  const resetAction = async () => {
    await clearToast(page);
    await page.eval('window.__ppCalls = []; window.__ppPrompts = []');
  };
  const requests = () => page.eval('window.__ppCalls.map(message => message.type)');
  const prompts = () => page.eval('window.__ppPrompts');
  const beforeInvalid = await stored(page);
  const invalid = [
    {},
    [],
    { app: 'polypage-site-rules', rules: [{ match: ['example.test'] }] },
    { app: 'wrong', settings: { providers: [provider('x', 'Wrong')] } },
    { providers: [] },
    { providers: [{}] },
    { providers: [{ id: 'empty', type: 'custom-http', baseUrl: '' }] },
  ];
  for (const value of invalid) {
    await resetAction();
    await setFile(page, value);
    assert.deepEqual(await prompts(), [], 'invalid import asked for confirmation');
    assert.deepEqual(await requests(), [], 'invalid import attempted a write');
    assert.deepEqual(await readToast(page, 'format error'), { error: true, text: '导入失败：文件格式无效或缺少必要配置' });
    assert.deepEqual(await stored(page), beforeInvalid);
  }

  const imported = { ...settings, defaultTargetLanguage: 'Deutsch', providers: [provider('x', 'Imported')] };
  await resetAction();
  await page.eval('window.__ppConfirm = false');
  await setFile(page, imported);
  const cancelled = await prompts();
  assert.equal(cancelled.length, 1);
  assert.match(cancelled[0], /导入将覆盖当前全部设置/);
  assert.deepEqual(await requests(), []);
  assert.deepEqual(await stored(page), beforeInvalid);
  await resetAction();
  await page.eval('window.__ppConfirm = true');
  await setFile(page, imported);
  assert.deepEqual(await prompts(), cancelled);
  assert.equal((await requests()).filter(type => type === 'save-settings').length, 1);
  await until('confirmed import', async () => (await stored(page)).defaultTargetLanguage === 'Deutsch');
  assert.equal((await stored(page)).providers[0].id, 'x');

  // Business failures and thrown sendMessage errors must leave success text absent.
  await page.eval(`(() => {
    window.__ppMode = '';
    const original = window.__ppOriginalSend;
    chrome.runtime.sendMessage = (message, callback) => {
      window.__ppCalls.push(message);
      if (window.__ppMode === 'save-failure' && message.type === 'save-settings') {
        callback({ ok: false, error: 'fixture save failure' });
        return;
      }
      if (window.__ppMode === 'clear-failure' &&
          ['clear-cache', 'tm-clear', 'clear-feedback-log', 'clear-error-log'].includes(message.type)) {
        callback({ ok: false, error: 'fixture clear failure' });
        return;
      }
      if (window.__ppMode === 'throw-clear' && message.type === 'clear-cache') {
        throw new Error('fixture transport failure');
      }
      return original(message, callback);
    };
  })()`);
  await page.eval('window.__ppMode = "save-failure"');
  await resetAction();
  await setFile(page, { ...imported, defaultTargetLanguage: 'Italiano' });
  assert.deepEqual(await requests(), ['save-settings']);
  assert.deepEqual(await readToast(page, 'import write failure'), { error: true, text: '导入失败：fixture save failure' });
  assert.equal((await stored(page)).defaultTargetLanguage, 'Deutsch');
  await edit(page, 'default-target', 'Italiano');
  await resetAction();
  await page.eval('document.querySelector("#save").click()');
  assert.deepEqual(await readToast(page, 'save failure'), { error: true, text: '保存失败：fixture save failure' });
  assert.deepEqual(await requests(), ['save-settings']);
  assert.equal((await stored(page)).defaultTargetLanguage, 'Deutsch');

  await page.eval('window.__ppConfirm = true');
  for (const [id, type, text, mode = 'clear-failure'] of [
    ['clear-cache', 'clear-cache', '缓存清空失败，请重试'],
    ['tm-clear', 'tm-clear', '句子记忆清空失败，请重试'],
    ['feedback-clear', 'clear-feedback-log', '反馈日志清空失败，请重试'],
    ['clear-log', 'clear-error-log', '错误日志清空失败，请重试'],
    ['clear-cache', 'clear-cache', '缓存清空失败：fixture transport failure', 'throw-clear'],
  ]) {
    await resetAction();
    await page.eval(`window.__ppMode = "${mode}"; document.querySelector('#${id}').click()`);
    assert.deepEqual(await requests(), [type], 'incorrect clear operation: ' + id);
    assert.deepEqual(await readToast(page, id + ' failure'), { error: true, text });
  }
  console.log('Options invalid import, cancel, write failure and clear failure checks passed.');

  // Stale Options draft and Popup write: only the changed Options field wins.
  await page.eval('window.__ppMode = ""');
  await saveDirect(page, settings);
  await page.send('Page.navigate', { url: optionsUrl + '?concurrency=' + Date.now() });
  await until('concurrency editor', () => page.eval('document.querySelectorAll(".provider-row").length >= 2'));
  await page.eval(`(() => {
    const field = document.querySelector('#f-name');
    field.value = 'First changed';
    field.dispatchEvent(new Event('input', { bubbles: true }));
  })()`);
  await page.eval('document.querySelectorAll(".provider-row .name")[1].click()');
  await page.eval(`(() => {
    const field = document.querySelector('#f-name');
    field.value = 'Second changed';
    field.dispatchEvent(new Event('input', { bubbles: true }));
  })()`);
  await page.eval('document.querySelectorAll(".provider-row .name")[0].click()');
  await page.eval('document.querySelector("#save").click()');
  await until('both provider names saved', async () => {
    const value = await stored(page);
    return value.providers.some((item) => item.name === 'First changed') &&
      value.providers.some((item) => item.name === 'Second changed');
  });

  await page.eval(`(() => {
    const current = chrome.runtime.sendMessage.bind(chrome.runtime);
    current({ type: 'get-full-settings' }, (response) => {
      const next = { ...response.settings, selectionTranslate: 'off' };
      current({ type: 'save-settings', settings: next }, () => {});
    });
  })()`);
  await sleep(180);
  await page.eval(`(() => {
    const field = document.querySelector('#default-target');
    field.value = '日本語';
    field.dispatchEvent(new Event('input', { bubbles: true }));
  })()`);
  await page.eval('document.querySelector("#save").click()');
  await until('stale draft merge', async () => (await stored(page)).defaultTargetLanguage === '日本語');
  assert.equal((await stored(page)).selectionTranslate, 'off');
  console.log('Options provider switch and stale-draft merge checks passed.');

  // Editing a visible rule field must retain its hidden subtitle selector.
  const ruleSettings = {
    ...settings,
    providers: [provider('a', 'First'), provider('b', 'Second')],
    siteRules: [{
      id: 'builtin-youtube',
      match: ['*.youtube.com', 'www.youtube-nocookie.com'],
      subtitleSelectors: ['.ytp-caption-segment'],
      minTextLength: 6,
      enabled: true,
    }],
  };
  await saveDirect(page, ruleSettings);
  await page.send('Page.navigate', { url: optionsUrl + '?rules=' + Date.now() });
  await until('rule editor page', () => page.eval('document.querySelector(".rule-row")'));
  await page.eval(`(() => {
    const row = [...document.querySelectorAll('.rule-row')].find((item) => item.textContent.includes('内置'));
    row.querySelectorAll('button')[0].click();
    const input = document.querySelector('#r-minlen');
    input.value = '13';
    input.dispatchEvent(new Event('input', { bubbles: true }));
    document.querySelector('#rule-save').click();
    document.querySelector('#save').click();
  })()`);
  await until('rule save', async () => (await stored(page)).siteRules.find((rule) => rule.id === 'builtin-youtube')?.minTextLength === 13);
  const savedRule = (await stored(page)).siteRules.find((rule) => rule.id === 'builtin-youtube');
  assert.deepEqual(savedRule.subtitleSelectors, ['.ytp-caption-segment']);
  console.log('Options hidden site-rule fields survive editor save.');

  const key='only-in-original', auth='header-in-original';
  const savedProviders = [{...settings.providers[0],apiKey:key,headers:{Authorization:auth}},settings.providers[1]];
  await saveDirect(page,{...settings,providers:savedProviders});
  page = await openOptions(2);
  const initial = await stored(page);
  await page.eval(`window.confirm=msg=>{window.notice=msg; return !!window.agree};
    const byId=id=>document.getElementById(id);
    const setField=(id,value)=>{byId(id).value=value;byId(id).dispatchEvent(new Event("change",{bubbles:true}))};
    const captured=new Map(), create=URL.createObjectURL.bind(URL);
    URL.createObjectURL=b=>{const url=create(b);captured.set(url,b);return url};
    HTMLAnchorElement.prototype.click=function(){window.backup=captured.get(this.href)};
    setField('default-target','Spanish');setField('pdf-layout','columns');setField('asr-maxsec','50');
    byId('img-enabled').checked=false;
    byId('export').click()`);
  const backup = JSON.parse(await page.eval('window.backup.text()'));
  assert.equal(backup.settings.defaultTargetLanguage,'Spanish');
  assert.equal(backup.settings.pdfViewer.layoutPreset,'columns');
  assert.equal(backup.settings.asr.maxSeconds,50);
  assert.equal(backup.settings.imageTranslate.enabled,false);
  assert.equal(backup.settings.providers[0].apiKey,'');
  assert.deepEqual(backup.settings.providers[0].headers,{});
  assert.doesNotMatch(JSON.stringify(backup), /only-in-original|header-in-original/);
  assert.deepEqual(await stored(page),initial);
  await page.eval(`byId('save').click()`);
  await until('saved media settings',async()=> (await stored(page)).asr.maxSeconds===50);
  const current=await stored(page);
  assert.deepEqual(backup.settings,{...current,providers:current.providers.map(p=>({...p,apiKey:'',headers:{}}))});
  await setFile(page,backup);
  assert.match(await page.eval('window.notice'),/API Key.*请求头.*清除/);
  assert.deepEqual(await stored(page),current);
  await page.eval('window.agree=true');
  await setFile(page,backup);
  assert.deepEqual(await stored(page),backup.settings);
  console.log('Unsaved export matches saved language, layout, image and ASR; redacted import warns, cancels and clears credentials.');

  const bad={...backup.settings.providers[0],method:'GET',apiKeyPlacement:'body'};
  const reject=await page.eval(`chrome.runtime.sendMessage({type:'save-settings',settings:${JSON.stringify({...settings,providers:[bad]})}})`);
  assert.equal(reject.ok,false);
  assert.match(reject.error,/GET.*Body/);
  await setFile(page,{...settings,providers:[bad]});
  assert.match(await page.eval(`byId('toast').textContent`),/导入失败.*GET.*Body/);
  await page.eval(`setField('f-method','GET');setField('f-key-placement','body');byId('save').click()`);
  assert.match(await page.eval(`byId('toast').textContent`),/GET.*Body/);
  assert.deepEqual(await stored(page),backup.settings);

  await setFile(page,initial);
  await page.eval(`window.agree=false;setField('f-type','native-host')`);
  assert.match(await page.eval('window.notice'),/API Key.*请求头/);
  assert.equal(await page.eval(`byId('f-type').value`),'custom-http');
  assert.equal(await page.eval(`byId('f-apikey').value`),key);
  assert.deepEqual(await stored(page),initial);
  const host='com.skymly.polypage.gateway.missing_'+randomUUID().replaceAll('-','');
  const worker = (await browser.send('Target.getTargets')).targetInfos.find(t => t.url === base+'/background.js');
  const sw = await browser.attach(worker.targetId);
  await sw.eval(`globalThis.attempts=[];
    const native=chrome.runtime.connectNative.bind(chrome.runtime);
    chrome.runtime.connectNative=name=>{
      attempts.push(name);
      if(name!=='${host}') throw Error('Unexpected native target');
      return native(name);
    };void 0`);
  const invalidHost = { id:'n', type:'native-host', hostName:'com.other.example' };
  for (const message of [
    {type:'save-settings',settings:{...settings,providers:[invalidHost]}},
    {type:'test-provider',provider:invalidHost},
    {type:'host-status',hostName:invalidHost.hostName},
  ]) {
    const result = await page.eval(`chrome.runtime.sendMessage(${JSON.stringify(message)})`);
    assert.match(result.error,/网关名称/);
  }
  await setFile(page,{providers:[invalidHost]});
  assert.match(await page.eval(`byId('toast').textContent`),/导入失败.*网关名称/);
  await page.eval(`window.agree=true;setField('f-type','native-host');setField('f-hostname','com.skymly.polypage.gateway..bad')`);
  for (const id of ['save','test-provider','export']) {
    await page.eval(`byId('toast').textContent='';byId('${id}').click()`);
    assert.match(await page.eval(`byId('toast').textContent`),/网关名称/);
  }
  assert.deepEqual(await stored(page),initial);
  assert.deepEqual(await sw.eval('attempts'), []);
  console.log('Invalid explicit native hosts rejected at import, save, export, test and probe. No native calls.');
  await page.eval(`setField('f-hostname','${host}');byId('save').click()`);
  await until('gateway saved',async()=> (await stored(page)).providers[0].hostName===host);
  await until('test gateway contacted',()=>sw.eval('attempts.length'));
  assert.deepEqual(await sw.eval('attempts'), [host]);
  const raw = await page.eval(`chrome.storage.local.get('settings').then(r=>r.settings.providers[0])`);
  assert.equal(raw.apiKey,'');
  assert.deepEqual(raw.headers,{});
  assert.equal(raw.baseUrl,'');
  await page.eval(`byId('export').click()`);
  assert.equal(JSON.parse(await page.eval('backup.text()')).settings.providers[0].hostName,host);
  assert.doesNotMatch(await page.eval('backup.text()'), /only-in-original|header-in-original/);
  await page.eval(`setField('f-type','custom-http')`);
  assert.deepEqual(await page.eval(`[byId('f-apikey').value,byId('f-headers').value]`),['','']);
  console.log('GET + Body refused at import and save. Cancel kept credentials; saved gateway and subsequent direct form are clean.');
  await saveDirect(page,settings);

  // A failed initial read must never create a default writable draft; retry reloads the real settings.
  page = await browser.page('about:blank');
  await page.send('Page.enable');
  await page.send('Page.addScriptToEvaluateOnNewDocument', {
    source: `(() => {
      window.__ppInjected = 'start';
      try {
        const original = chrome.runtime.sendMessage.bind(chrome.runtime);
        chrome.runtime.sendMessage = (message, callback) => {
          if (message?.type === 'get-full-settings' && sessionStorage.getItem('allow-settings-retry') !== '1') {
            callback({ settings: null, error: 'fixture settings read failure' });
            return;
          }
          return original(message, callback);
        };
        window.__ppInjected = 'ok';
      } catch (error) {
        window.__ppInjected = String(error);
      }
    })();`,
  });
  await page.send('Page.navigate', { url: optionsUrl + '?read-failure=' + Date.now() });
  try {
    await until('read failure blocked state', () => page.eval(
      'document.querySelector("#save")?.disabled && !document.querySelector("#retry-load")?.classList.contains("hidden")',
    ));
  } catch (error) {
    console.error(await page.eval(`JSON.stringify({
      href: location.href,
      ready: document.readyState,
      title: document.title,
      injected: window.__ppInjected,
      save: document.querySelector('#save')?.disabled,
      retry: document.querySelector('#retry-load')?.className,
      toast: document.querySelector('#toast')?.textContent,
    })`));
    throw error;
  }
  assert.equal(await page.eval('document.querySelectorAll(".provider-row").length'), 0);
  await page.eval('sessionStorage.setItem("allow-settings-retry", "1"); document.querySelector("#retry-load").click()');
  await until('read retry restores providers', () => page.eval('document.querySelectorAll(".provider-row").length >= 2'));
  console.log('Options failed-read guard and retry check passed.');
} finally {
  await browser.close();
}
