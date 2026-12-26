/** Browser-level DOM, routing, storage rollback and selection checks. */
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { setTimeout as sleep } from 'node:timers/promises';
import { background, taskRows, until, withProbes } from './fixtures/browser-probes.mjs';
import { textPdf } from './fixtures/text-pdf.mjs';
import { openLiveOptions } from './live-settings.mjs';

const source = 'A carefully preserved text.';
const second = 'Another paragraph on screen.';
const shadow = 'A sentence in the shadow tree.';
const calls = [];
let rejectShadow = true;
let serveDocument = false;
const server = createServer(async (req, res) => {
  if (req.url === '/frame' && serveDocument) {
    return res.writeHead(200, { 'Content-Type': 'application/pdf' }).end(textPdf(1,1,'Frame document'));
  }
  if (req.url === '/api') {
    let data = '';
    for await (const chunk of req) data += chunk;
    const { q, title, section } = JSON.parse(data);
    for (const text of q) calls.push({ text, title, section });
    if (q.includes(shadow) && rejectShadow) return res.writeHead(400).end('fixture');
    return res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({
      output: q.map(t => '译 ' + section + ' ' + t),
    }));
  }
  const body = {
    '/append': '<p><b>' + source + '</b></p>',
    '/list': '<article><h2>First heading</h2><p>' + source + '</p><p>' + second + '</p></article>',
    '/shadow': '<div id="root"></div><script>document.querySelector("#root").attachShadow({mode:"open"}).innerHTML = "<input style=height:20px><p><span>' + shadow + '</span></p>"</script>',
    '/top': '<p>Top selected sentence.</p><iframe src="/frame"></iframe>',
    '/frame': '<p>Frame selected sentence.</p>',
    '/voice': '<p>' + source + '</p>',
    '/idb': '<p>' + source + '</p><p>' + second + '</p>',
  }[req.url] ?? '';
  res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
    .end('<!doctype html><title>Dynamic</title><style>body{height:5000px}p{font:18px/2 Arial}</style><main>' + body + '</main><aside></aside>');
});
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
const origin = 'http://127.0.0.1:' + server.address().port;

function observe() {
  const keyboard = chrome.commands.onCommand;
  const subscribe = keyboard.addListener.bind(keyboard);
  keyboard.addListener = handler => {
    globalThis.shortcut = handler;
    subscribe(handler);
  };
  const click = chrome.contextMenus.onClicked;
  const add = click.addListener.bind(click);
  click.addListener = handler => {
    globalThis.menu = handler;
    add(handler);
  };
  const send = chrome.tabs.sendMessage.bind(chrome.tabs);
  globalThis.routes = [];
  chrome.tabs.sendMessage = (id, message, ...args) => {
    if (['wt:open-pdf-viewer','wt:translate-selection'].includes(message.type)) routes.push([id,message.type,args[0].frameId]);
    return send(id, message, ...args);
  };
}

async function check(browser) {
  const opts = await openLiveOptions(browser);
  const send = m => opts.eval('chrome.runtime.sendMessage(' + JSON.stringify(m) + ')');
  const seed = {
    schemaVersion: 6, activeProviderId: 'local', providers: [{
      name: 'Fixture', id: 'local', baseUrl: origin + '/api', type: 'custom-http', enabled: true,
      sourceLanguage: 'English', targetLanguage: '简体中文', method: 'POST', responsePath: 'output',
      bodyTemplate: '{"q":{{texts}},"section":"{{section}}","title":"{{documentTitle}}"}',
    }],
    siteRules: [{ id: 'local', match: ['127.0.0.1'], includeSelectors: ['main'], enabled: true }],
    selectionSpeak: true, selectionTranslate: 'always', autoTranslate: false, cacheEnabled: false,
    translationMemory: { enabled: false },
  };
  assert.equal((await send({ type: 'save-settings', settings: seed })).ok, true);
  const worker = await background(browser);
  async function open(route, total) {
    const url = origin + route;
    const page = await browser.page(url);
    await page.send('Emulation.setDeviceMetricsOverride', { width: 820, height: 540, deviceScaleFactor: 1, mobile: false });
    const id = await until('tab', () => opts.eval('chrome.tabs.query({}).then(t=>t.find(x=>x.url===' + JSON.stringify(url) + ')?.id)'));
    const command = (type, mode) => opts.eval('chrome.tabs.sendMessage(' + id + ',' +
      JSON.stringify({ type: 'wt:' + type, mode }) + ',{frameId:0})');
    const state = () => command('get-state');
    await until('scan ' + route, async () => (await state().catch(() => null))?.total === total);
    const done = async count => until('translated ' + route, async () => (await state()).translated === count);
    calls.length = 0;
    return { page, id, command, done, state };
  }

  // Throw during the second write to the real IDB transaction. Translation
  // should still work and the first row must never survive on its own.
  {
    const { id, command, done } = await open('/idb', 2);
    await worker.eval(`
      globalThis.countAdds = 0;
      globalThis.addRow = IDBObjectStore.prototype.add;
      IDBObjectStore.prototype.add = function (...args) {
        if (this.name === 'tasks' && ++countAdds === 2) throw new DOMException('fixture', 'DataCloneError');
        return addRow.apply(this,args);
      };`);
    await command('translate', 'bilingual');
    await done(2);
    assert.equal(await worker.eval('IDBObjectStore.prototype.add = addRow; countAdds'), 2);
    assert.deepEqual(await opts.eval('(' + taskRows + ')(' + id + ')'), []);
    console.log('IDB write 2 rejected, 2 translations, 0 orphan rows.');
  }

  for (const mode of ['translated','inline']) {
    const { page, command, done } = await open('/append', 1);
    await page.eval('window.original = document.querySelector("b"); true');
    await command('translate', mode);
    await done(1);
    await page.eval('document.querySelector("p").insertAdjacentHTML("beforeend","<em> Extra details.</em>")');
    await command('rescan');
    await until('second request', () => calls.length >= 2);
    await done(1);
    assert.deepEqual(calls.map(c => c.text), [source, source + ' Extra details.']);
    await command('restore');
    assert.equal(await page.eval('original === document.querySelector("b")'), true);
    assert.equal(await page.eval('document.querySelector("p").innerHTML'), '<b>' + source + '</b><em> Extra details.</em>');
    console.log(mode, 'preserved append, node identity and restored markup.');
    await browser.send('Target.closeTarget', { targetId: page.targetId });
  }

  {
    const { page, command, done, state } = await open('/list', 3);
    await command('translate', 'bilingual');
    await done(3);
    await page.eval(`
      const article = document.querySelector('article'), [first, last] = article.querySelectorAll('p');
      first.nextElementSibling.remove();
      article.insertBefore(last,first);
    `);
    await command('rescan');
    const pairs = () => page.eval("[...document.querySelectorAll('p')].map(n=>n.nextElementSibling?.textContent)");
    assert.deepEqual(await pairs(), [second,source].map(t => '译 First heading ' + t));
    assert.equal(calls.length, 3);
    await page.eval('document.querySelector("h2").textContent="New heading"');
    await command('rescan');
    await until('new heading', async () => (await pairs()).every(t => t?.startsWith('译 New heading')));
    assert.deepEqual(calls.filter(c => c.text === source).map(c => c.section), ['First heading','New heading']);
    assert.ok(calls.every(c => c.title === 'Dynamic'));
    await page.eval('document.querySelector("aside").append(first);first.textContent="Outside private text."');
    await command('rescan');
    assert.equal((await state()).total, 2);
    await sleep(1000);
    assert.equal(await page.eval('first.hasAttribute("data-wt-id")'), false);
    assert.equal(calls.length, 6);
    assert.ok(!calls.some(c => c.text.includes('private')));
    console.log('List reorder, detached blocks, new heading and excluded sidebar:', calls);
  }

  {
    const { page, command, done, state } = await open('/shadow', 1);
    const point = selector => page.eval(`(() => {
      const b = document.querySelector('#root').shadowRoot.querySelector('${selector}').getBoundingClientRect();
      return { x:b.left+8, y:b.top+b.height/2 };
    })()`);
    await command('translate', 'bilingual');
    await until('failed block', async () => (await state()).failed === 1);
    const prior = calls.length;
    rejectShadow = false;
    const hit = await point('.wt-bilingual-error');
    for (const type of ['mousePressed','mouseReleased']) {
      await page.send('Input.dispatchMouseEvent', { type, ...hit, button:'left', clickCount:1 });
    }
    await done(1);
    assert.equal(calls.length, prior + 1);
    assert.ok(calls.every(c => c.text === shadow));
    await command('set-mode','translated_hover_original');
    // Both endpoints are in the same root. The browser suppresses this
    // mouseover at the document boundary even though it is composed.
    await page.send('Input.dispatchMouseEvent', { type:'mouseMoved', ...await point('input') });
    await page.send('Input.dispatchMouseEvent', { type:'mouseMoved', ...await point('p') });
    await until('shadow hover', async () => (await page.eval(
      'document.querySelector(".wt-tooltip-host")?.shadowRoot.querySelector(".wt-tooltip")?.textContent')) === shadow);
    console.log('Trusted Shadow DOM retry and hover passed, requests:', calls.length);
  }

  await checkSelection({ browser, opts, send, seed, worker, open });
}

async function checkSelection({ browser, opts, send, seed, worker, open }) {
  const { page, command } = await open('/voice', 1);
  const contextId = await page.contentWorld();
  const isolated = expression => page.eval(expression, { contextId, userGesture: true });
  const wait = (label, expression) => until(label, () => page.eval(expression));
  await page.eval(`
    window.selPanel = () => document.querySelector('.wt-selection-host')?.shadowRoot.querySelector('.wt-sel-panel');
    getSelection().selectAllChildren(document.querySelector('p'));
  `);
  assert.equal((await command('translate-selection')).ok, true);
  await wait('selection', 'selPanel()?.getAttribute("aria-busy")==="false"');
  await page.eval('getSelection().removeAllRanges();scrollTo(0,3200)');
  await wait('panel dismissed', 'selPanel()?.style.display==="none" && scrollY>3000');
  assert.equal((await command('repeat-selection')).ok, true);
  const bounds = await page.eval('selPanel().getBoundingClientRect().toJSON()');
  assert.ok(bounds.top >= 0 && bounds.left >= 0 && bounds.right <= 820 && bounds.bottom <= 540, JSON.stringify(bounds));
  console.log('Replayed selection visible after scrolling 3200px', bounds);
  const languages = await isolated(`(async () => {
    const synth = speechSynthesis;
    synth.getVoices();
    await new Promise(resolve => setTimeout(resolve,500));
    globalThis.playback = [];
    const speak = synth.speak.bind(synth), cancel = synth.cancel.bind(synth);
    synth.speak = u => {
      playback.push({ chosen: u.voice?.lang, tag: u.lang, local: u.voice?.localService });
      for (const name of ['start','end','error']) u.addEventListener(name,e=>playback.push([name,e.error]));
      // Never hand a fixture to an unconfirmed or online voice.
      if (u.voice?.localService) { u.volume = 0; speak(u); }
    };
    synth.cancel = () => { playback.push('cancel'); cancel(); };
    return synth.getVoices().map(v => [v.lang, v.localService]);
  })()`);
  const play = () => isolated(`[...document.querySelector('.wt-selection-host').shadowRoot.querySelectorAll('button')]
    .find(b => b.textContent==="朗读").click()`);
  await play();
  await sleep(150);
  const played = await isolated('playback');
  assert.match(played[0].tag, /^zh/i);
  if (languages.some(([lang]) => lang === 'zh-CN')) assert.equal(played[0].chosen, 'zh-CN');
  await page.eval('scrollTo(0,3500)');
  await wait('stop on scroll', 'selPanel()?.style.display==="none" && scrollY>3400');
  const afterScroll = await isolated('playback');
  assert.ok(afterScroll.includes('cancel') || afterScroll.some(e => ['error','end'].includes(e[0])));
  assert.equal((await command('repeat-selection')).ok, true);
  await play();
  await sleep(150);
  assert.equal((await send({ type:'save-settings', settings:{ ...seed, selectionSpeak:false } })).ok, true);
  await wait('voice switch', '[...selPanel().querySelectorAll("button")].find(b=>b.textContent==="朗读").disabled');
  const events = await isolated('playback');
  const second = events.slice(afterScroll.length);
  assert.match(second[0].tag, /^zh/i);
  assert.ok(second.includes('cancel') || second.some(e => ['error','end'].includes(e[0])));
  console.log('Speech API', JSON.stringify({ languages, events }));

  const top = await open('/top', 1);
  const frames = await until('child frame', async () => {
    const { frames } = await send({ type:'get-frame-states', tabId:top.id });
    return frames.length === 2 && frames;
  });
  const frameId = frames.find(f => f.frameId !== 0).frameId;
  await top.page.eval(`
    const child = document.querySelector('iframe').contentWindow;
    getSelection().selectAllChildren(document.querySelector('p'));
    child.getSelection().selectAllChildren(child.document.querySelector('p'));
  `);
  const menu = menuItemId => worker.eval('menu(' + JSON.stringify({
    menuItemId, frameId, pageUrl:origin+'/top', frameUrl:origin+'/frame',
  }) + ',{id:' + top.id + '})');
  await menu('wt-translate-selection');
  await until('child selection', () => calls.length);
  await sleep(250);
  assert.deepEqual(calls.map(c => c.text), ['Frame selected sentence.']);
  await top.page.send('Page.bringToFront');
  await top.page.eval('child.focus(); true');
  assert.equal(await top.page.eval('child.document.hasFocus() && document.activeElement === child.frameElement'), true);
  calls.length = 0;
  await worker.eval("shortcut('repeat-selection')");
  await until('focused selection', () => calls.length);
  await sleep(250);
  assert.deepEqual(calls.map(c => c.text), ['Frame selected sentence.']);
  serveDocument = true;
  await menu('wt-open-pdf');
  const viewer = await until('reader URL', () => opts.eval(
    'chrome.tabs.query({}).then(t=>t.find(x=>x.url?.includes("/viewer/pdf-viewer.html?src="))?.url)'));
  assert.equal(new URL(viewer).searchParams.get('src'), origin + '/frame');
  assert.deepEqual(await worker.eval('routes'), [[top.id,'wt:translate-selection',frameId],[top.id,'wt:open-pdf-viewer',frameId]]);
  const reader = await until('reader', async () =>
    (await browser.send('Target.getTargets')).targetInfos.find(t => t.url === viewer));
  const client = await browser.attach(reader.targetId);
  await until('frame PDF text', () => client.eval('document.body.textContent.includes("Frame document page 1")'));
  console.log('Only the selected iframe received selection and document commands:', frameId);
}

try {
  await withProbes({ 'background.js':observe }, check);
} finally {
  server.closeAllConnections();
  server.close();
}
