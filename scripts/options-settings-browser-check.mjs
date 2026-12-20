/** Options settings/import/concurrency acceptance checks in an isolated Edge profile. */
import assert from 'node:assert/strict';
import { setTimeout as sleep } from 'node:timers/promises';
import { openFixtureBrowser } from './chromium-fixture.mjs';
import { randomUUID } from 'node:crypto';

const browser = await openFixtureBrowser('dist');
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

try {
  let page = await openOptions();
  await saveDirect(page, settings);
  await page.send('Page.navigate', { url: optionsUrl + '?baseline=' + Date.now() });
  await until('baseline provider list', () => page.eval('document.querySelectorAll(".provider-row").length >= 2'));

  // Record calls while importing malformed files. None may reach save-settings.
  await page.eval(`(() => {
    window.__ppCalls = [];
    window.__ppConfirm = false;
    window.confirm = () => window.__ppConfirm;
    window.__ppOriginalSend = chrome.runtime.sendMessage.bind(chrome.runtime);
    chrome.runtime.sendMessage = (message, callback) => {
      window.__ppCalls.push(message);
      return window.__ppOriginalSend(message, callback);
    };
  })()`);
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
    await page.eval('window.__ppCalls = []');
    await setFile(page, value);
    const calls = await page.eval('window.__ppCalls.map((message) => message.type)');
    assert.equal(calls.includes('save-settings'), false, `invalid import wrote settings: ${JSON.stringify(value)}`);
    assert.deepEqual(await stored(page), beforeInvalid);
  }

  const imported = { ...settings, defaultTargetLanguage: 'Deutsch', providers: [provider('x', 'Imported')] };
  await setFile(page, imported);
  assert.deepEqual(await stored(page).then((value) => value.defaultTargetLanguage), 'French');
  await page.eval('window.__ppConfirm = true');
  await setFile(page, imported);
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
  await setFile(page, { ...imported, defaultTargetLanguage: 'Italiano' });
  assert.equal((await stored(page)).defaultTargetLanguage, 'Deutsch');
  assert.match(await page.eval('document.querySelector("#toast").textContent'), /导入失败/);

  await page.eval('window.__ppConfirm = true; window.__ppMode = "clear-failure"');
  for (const id of ['clear-cache', 'tm-clear', 'feedback-clear', 'clear-log']) {
    await page.eval(`document.querySelector('#${id}').click()`);
    await sleep(120);
    assert.match(await page.eval('document.querySelector("#toast").textContent'), /失败/);
  }
  await page.eval('window.__ppMode = "throw-clear"; document.querySelector("#clear-cache").click()');
  await sleep(120);
  assert.match(await page.eval('document.querySelector("#toast").textContent'), /失败/);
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
