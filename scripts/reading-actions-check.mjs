/** Exercise the shipped CSS, feedback persistence and both hover modes in Edge. */
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { setTimeout as delay } from 'node:timers/promises';
import { openFixtureBrowser } from './chromium-fixture.mjs';
import { SCHEMA_VERSION } from './schema-version.mjs';

const sources = ['The first item is here.', 'Second short paragraph.', 'Third short paragraph.'];
const long = 'Read all the way to the end. '.repeat(60) + 'Last word.';
const server = createServer(async (request, response) => {
  if (request.method === 'POST' && request.url === '/translate') {
    let body = '';
    for await (const chunk of request) body += chunk;
    const { q } = JSON.parse(body);
    response.writeHead(200, { 'content-type': 'application/json' })
      .end(JSON.stringify({ translations: q.map(text => `译 ${text}`) }));
    return;
  }
  response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }).end(
    `<!doctype html><title>Reader actions</title><style>body{padding:60px;min-height:3200px;font:16px/24px sans-serif}p,li{margin:30px 0}</style>
    <ul><li>${sources[0]}<button>Ignored action</button></li></ul>
    <p id="second">${sources[1]}</p><p>${sources[2]}</p><p id="long">${long}</p>`);
});
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
const origin = `http://127.0.0.1:${server.address().port}`;
let browser;
async function until(label, fn) {
  const end = Date.now() + 10000;
  do {
    const value = await fn();
    if (value) return value;
    await delay(50);
  } while (Date.now() < end);
  throw new Error(`Timed out: ${label}`);
}

function contrast(element) {
  const style = getComputedStyle(element);
  const rgb = color => color.match(/[\d.]+/g).map(Number);
  const over = ([r, g, b, a = 1], bg) => [r, g, b].map((v, i) => a * v + (1 - a) * bg[i]);
  const lum = color => color.reduce((sum, c, i) => {
    const n = c / 255;
    return sum + [0.2126, 0.7152, 0.0722][i] * (n <= .04045 ? n / 12.92 : ((n + .055) / 1.055) ** 2.4);
  }, 0);
  const bg = over(rgb(style.backgroundColor), rgb(getComputedStyle(document.body).backgroundColor));
  const fg = over(rgb(style.color), bg);
  return (Math.max(lum(fg), lum(bg)) + .05) / (Math.min(lum(fg), lum(bg)) + .05);
}

try {
  browser = await openFixtureBrowser(process.argv[2] || 'dist');
  const opts = await browser.page(`chrome-extension://${browser.extensionId}/options/options.html`);
  await until('Options', () => opts.eval('!!document.querySelector(".provider-row")'));
  const settings = {
    schemaVersion: SCHEMA_VERSION, activeProviderId: 'local', cacheEnabled: false,
    providers: [{ id: 'local', name: 'Local', enabled: true, type: 'custom-http', baseUrl: origin + '/translate',
      sourceLanguage: 'en', targetLanguage: 'zh', method: 'POST', bodyTemplate: '{"q":{{texts}}}', responsePath: 'translations' }],
  };
  const saved = await opts.eval(`chrome.runtime.sendMessage({type:'save-settings', settings:${JSON.stringify(settings)}})`);
  assert.equal(saved?.ok, true);
  const page = await browser.page(origin + '/');
  await page.send('Emulation.setDeviceMetricsOverride', { width: 1050, height: 840, deviceScaleFactor: 1, mobile: false });
  const tab = await until('reader tab', () => opts.eval(`chrome.tabs.query({}).then(t=>t.find(x=>x.url===${JSON.stringify(origin + '/')})?.id)`));
  const send = cmd => opts.eval(`chrome.tabs.sendMessage(${tab},${JSON.stringify(cmd)},{frameId:0}).catch(()=>null)`);
  await until('paragraphs', async () => (await send({ type: 'wt:get-state' }))?.total >= 4);
  assert.equal((await send({ type: 'wt:translate', mode: 'bilingual' })).ok, true);
  await until('bilingual results', () => page.eval(`document.querySelectorAll('.wt-bilingual-block[tabindex]').length===4`));
  const ratios = {};
  for (const theme of ['light', 'dark']) {
    await page.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: theme }] });
    for (const dark of [true, false]) {
      const values = await page.eval(`document.body.style.background='${dark ? '#111' : '#fff'}';
        document.body.style.color='${dark ? '#eee' : '#111'}';
        [document.querySelector('.wt-bilingual-block'),document.querySelector('#second')].map(${contrast})`);
      ratios[theme + (dark ? '/#111' : '/white')] = values.map(v => Number(v.toFixed(2)));
      assert.ok(values.every(v => v >= 4.5), JSON.stringify(ratios));
    }
  }
  console.log('双语块及原文对比度', ratios);
  const move = (x, y, type = 'mouseMoved') => page.send('Input.dispatchMouseEvent',
    { type, x, y, button: type === 'mouseMoved' ? 'none' : 'left', clickCount: 1 });
  const log = () => opts.eval(`chrome.runtime.sendMessage({type:'get-feedback-log'}).then(x=>x.entries)`);
  for (const i of [0, 1]) {
    const r = await page.eval(`document.querySelectorAll('.wt-bilingual-block')[${i}].getBoundingClientRect().toJSON()`);
    const x = Math.round(r.left) + 4, y = i ? Math.floor(r.bottom) - 1 : Math.ceil(r.top) + 1;
    await move(x, y);
    const b = await until('feedback', () => page.eval(`document.querySelector('.wt-feedback-btn')?.getBoundingClientRect().toJSON()`));
    if (i === 0) assert.ok(r.top > b.bottom, 'upper-edge path must cross a gap');
    const bx = b.left + b.width / 2, by = b.top + b.height / 2;
    for (let j = 1; j <= 6; j++) await move(x + (bx - x) * j / 6, y + (by - y) * j / 6);
    await move(bx, by, 'mousePressed');
    await move(bx, by, 'mouseReleased');
    await until('saved pair', async () => (await log()).length === i + 1);
    await move(1, 1);
    await until('feedback hidden', () => page.eval(`!document.querySelector('.wt-feedback-btn')`));
  }
  await page.eval(`document.querySelectorAll('.wt-bilingual-block')[2].focus()`);
  for (const type of ['keyDown', 'keyUp']) await page.send('Input.dispatchKeyEvent', { type, key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 });
  await until('keyboard mark', async () => (await log()).length === 3);
  assert.deepEqual((await log()).reverse().map(e => [e.source, e.translation]), sources.map(s => [s, '译 ' + s]));
  console.log('列表、普通段落与相邻段落通过鼠标及键盘保存，回读三对原译文一致');

  const tooltip = `document.querySelector('.wt-tooltip-host')?.shadowRoot.querySelector('.wt-tooltip')`;
  for (const mode of ['translated_hover_original', 'original_hover_translated']) {
    assert.equal((await send({ type: 'wt:set-mode', mode })).ok, true);
    await move(1, 1);
    await page.eval(`document.querySelector('#long').scrollIntoView()`);
    await delay(100);
    await move(90, 50);
    const bounds = await until(mode, () => page.eval(`(() => {const el=${tooltip};
      return el?.textContent===${JSON.stringify(mode.startsWith('original') ? '译 ' + long : long)} &&
        el.scrollHeight>el.clientHeight && el.getBoundingClientRect().toJSON()})()`));
    const y = await page.eval('scrollY');
    await move(bounds.x + 20, bounds.y + 25);
    await page.send('Input.dispatchMouseEvent', { type: 'mouseWheel', x: bounds.x + 20, y: bounds.y + 25, deltaX: 0, deltaY: 5000 });
    await until('末尾', () => page.eval(`(() => {const e=${tooltip};return e.scrollTop>0 && e.scrollTop+e.clientHeight>=e.scrollHeight-1})()`));
    await delay(350);
    assert.equal(await page.eval('scrollY'), y);
    assert.ok(await page.eval(`${tooltip}.textContent.endsWith('Last word.')`));
    await move(1, 1);
    await until('离开气泡', () => page.eval(`!${tooltip}.textContent`));
    await page.eval('scrollTo(0,0)');
    await delay(100);
    const short = await page.eval(`document.getElementById('second').getBoundingClientRect().toJSON()`);
    await move(short.left + 5, short.top + 5);
    await until('短文穿透', () => page.eval(`${tooltip}.textContent.includes("Second short") && ${tooltip}.style.pointerEvents==="none"`));
  }
  console.log('长原文和长译文均滚动到末尾，页面未滚动，短文本保持穿透');
} finally {
  server.close();
  server.closeAllConnections();
  await browser?.close();
}
