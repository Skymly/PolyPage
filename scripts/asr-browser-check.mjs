/** Unpacked extension, isolated Edge, synthetic audio and loopback-only endpoints. */
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createServer } from 'node:http';
import { setTimeout as delay } from 'node:timers/promises';
import { openFixtureBrowser } from './chromium-fixture.mjs';

const long = process.argv.includes('--90');
const short = process.argv.includes('--short');
const start = short ? 0 : 12;
const duration = long ? 90 : short ? 4 : 10;
const wav = Buffer.alloc(44 + (long ? 106 : short ? 4 : 24) * 16000 * 2);
wav.write('RIFF');
wav.writeUInt32LE(wav.length - 8, 4);
wav.write('WAVEfmt ', 8);
wav.writeUInt32LE(16, 16);
wav.writeUInt16LE(1, 20);
wav.writeUInt16LE(1, 22);
wav.writeUInt32LE(16000, 24);
wav.writeUInt32LE(32000, 28);
wav.writeUInt16LE(2, 32);
wav.writeUInt16LE(16, 34);
wav.write('data', 36);
wav.writeUInt32LE(wav.length - 44, 40);
for (let i = 44; i < wav.length; i += 2) wav.writeInt16LE(2000 * Math.sin(i * .08) | 0, i);
const uploads = [];
let hold = true;
let cancelled = false;
let translations = 0;
const server = createServer(async (req, res) => {
  if (req.url === '/tone.wav') {
    const start = Number(req.headers.range?.match(/^bytes=(\d+)-/)?.[1] ?? 0);
    const body = wav.subarray(start);
    res.writeHead(req.headers.range ? 206 : 200, { 'content-type': 'audio/wav', 'content-length': body.length,
      'accept-ranges': 'bytes', ...(req.headers.range ? { 'content-range': `bytes ${start}-${wav.length - 1}/${wav.length}` } : {}) }).end(body);
    return;
  }
  if (req.method === 'POST') {
    const bytes = [];
    for await (const part of req) bytes.push(part);
    res.setHeader('content-type', 'application/json');
    if (req.url === '/v1/audio/transcriptions') {
      const body = await new Response(Buffer.concat(bytes), { headers: { 'content-type': req.headers['content-type'] } }).formData();
      uploads.push([body.get('language'), body.get('file')?.size]);
      if (hold) {
        res.once('close', () => { cancelled = !res.writableEnded; });
        return;
      }
      res.end(JSON.stringify({ text: 'fixture speech', segments: [{ start: 0, end: 3.9, text: 'fixture speech' }] }));
    } else if (req.url === '/v1/chat/completions') {
      translations++;
      res.end(JSON.stringify({ choices: [{ message: { content: '测试语音' } }] }));
    } else res.writeHead(404).end();
    return;
  }
  res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }).end(
    '<!doctype html><title>ASR fixture</title><p>This is the first of the examples and it is for the user in the browser.</p><main></main>');
});

async function until(name, fn, capture = false) {
  const end = Date.now() + (capture && long ? duration * 1000 + 5000 : 15000);
  do {
    const result = await fn();
    if (result) return result;
    await delay(100);
  } while (Date.now() < end);
  throw new Error('未达到状态：' + name);
}

await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
const origin = `http://127.0.0.1:${server.address().port}`;
const downloads = await mkdtemp(path.join(tmpdir(), 'polypage-asr-feedback-'));
let browser, popup, opts, tabId;
try {
  browser = await openFixtureBrowser(process.argv[2] ?? 'dist');
  await browser.send('Browser.setDownloadBehavior',{behavior:'allow',downloadPath:downloads});
  const base = `chrome-extension://${browser.extensionId}`;
  opts = await browser.page(base + '/options/options.html');
  await until('Options 扩展上下文', () => opts.eval('!!globalThis.chrome?.tabs?.query && !!document.querySelector(".provider-row")'));
  await until('初始配置落盘', () => opts.eval('chrome.storage.local.get("settings").then(r=>!!r.settings)'));
  const config = {
    schemaVersion: 6, autoTranslate: false, cacheEnabled: true,
    translationMemory: { enabled: true, maxEntries: 5000 },
    asr: { enabled: true, maxSeconds: long ? 90 : 10, maxUploadMb: 2, streaming: false, confirmFull: false },
    activeProviderId: 'fixture', providers: [{
      id: 'fixture', type: 'openai-compatible', enabled: true, name: 'ASR fixture',
      sourceLanguage: 'ja', targetLanguage: '简体中文', baseUrl: origin + '/v1',
      model: 'fixture-text', transcriptionModel: 'whisper-1', supportsAsr: true, apiKey: 'fixture',
    }],
  };
  const save = await opts.eval(`chrome.runtime.sendMessage({type:'save-settings',settings:${JSON.stringify(config)}})`);
  assert.equal(save.ok, true, save.error);
  const page = await browser.page(origin + '/');
  await until('测试页面', () => page.eval('!!document.querySelector("main")'));
  tabId = await until('精确标签', () => opts.eval(`chrome.tabs.query({}).then(t=>t.find(x=>x.url===${JSON.stringify(origin + '/')})?.id)`));
  const state = () => opts.eval(`chrome.tabs.sendMessage(${tabId},{type:'wt:get-state'},{frameId:0}).catch(()=>null)`);
  await until('内容脚本', async () => (await state())?.captionlessMedia === 0);
  await browser.send('Target.activateTarget', { targetId: page.targetId });
  assert.equal((await opts.eval(`chrome.runtime.sendMessage({type:'get-settings-summary'})`)).asrSupported, true);
  await opts.eval(`location.replace('/popup/popup.html')`);
  popup = opts;
  await until('Popup 初始化', () => popup.eval('document.querySelector("#info-progress")?.textContent.includes("段落")'));
  assert.equal(await popup.eval('chrome.tabs.query({active:true,currentWindow:true}).then(t=>t[0].id)'), tabId);
  const visible = id => popup.eval(`!!document.querySelector('#${id}')?.offsetWidth`);
  const button = () => visible('btn-transcribe');
  const click = (id = 'btn-transcribe') => popup.eval(`document.querySelector('#${id}').click()`);
  const message = () => popup.eval(`document.querySelector('#info-error').innerText`);
  const setMedia = html => page.eval(`document.querySelector('main').innerHTML=${JSON.stringify(html)}`);
  assert.equal(await button(), false);
  await setMedia('<video id="first"></video><video id="second"></video>');
  await until('动态媒体', button);
  assert.equal(await popup.eval('document.querySelector("#btn-transcribe").disabled'), false);
  await click();
  await until('多媒体选择提示', async () => (await message()).includes('点击目标播放器'));
  await page.eval('first.addTextTrack("subtitles", "English", "en").mode="showing"');
  await until('同页双入口', async () => await button() && await visible('btn-toggle-subtitles'));
  const contextId = await page.contentWorld();
  const inContent = expr => page.eval(expr, { contextId });
  const choose = async id => {
    const rect = await page.eval(`document.getElementById('${id}').getBoundingClientRect().toJSON()`);
    const x = rect.x + rect.width / 2, y = rect.y + 7;
    assert.equal(await page.eval(`document.elementFromPoint(${x},${y})?.id`), id);
    for (const type of ['mouseMoved', 'mousePressed', 'mouseReleased']) {
      await page.send('Input.dispatchMouseEvent', { type, x, y,
        button: type === 'mouseMoved' ? 'none' : 'left', clickCount: 1 });
    }
  };
  await choose('second');
  for (const [method, expected] of [
    ['() => new MediaStream()', '没有可采集的音轨'],
    ['undefined', '无法 captureStream'],
    ['() => {throw Error("测试采集异常")}', '测试采集异常'],
  ]) {
    await inContent(`document.getElementById("second").captureStream=${method};void 0`);
    await click();
    await until(expected, async () => (await message()).includes(expected));
    await delay(1400);
    assert.match(await message(), /已拒绝下载整段文件/);
    assert.equal(uploads.length, 0);
  }
  await setMedia('<video id="only"></video>');
  await page.eval('only.addTextTrack("subtitles", "English", "en").mode="showing"');
  await until('替换为有字幕视频', async () => !await button() && await visible('btn-toggle-subtitles'));
  await setMedia('');
  await until('动态移除', async () => !await button() && !await visible('btn-toggle-subtitles'));
  assert.equal((await state()).active, false);
  console.log('未翻译页面：动态新增、并存、无音轨错误跨刷新保留、替换、移除通过');

  await setMedia('<video id="other"></video><audio controls id="tone" preload="auto" src="/tone.wav"></audio>');
  await until('音轨加载', () => page.eval('tone.readyState>=2'));
  await page.eval('tone.volume=0');
  await choose('tone');
  await inContent(`globalThis.captured=[]; const originalCapture=HTMLMediaElement.prototype.captureStream;
    HTMLMediaElement.prototype.captureStream=function() { captured.push(this.id); return originalCapture.call(this) };void 0`);
  await inContent(`globalThis.tracks=[];const cap=HTMLMediaElement.prototype.captureStream;
    HTMLMediaElement.prototype.captureStream=function() {
      const stream=cap.call(this);tracks.push(...stream.getTracks());return stream
    };void 0`);
  await until('转写入口', button);
  const active = async () => (await state())?.asrActive;
  const rewind = async () => {
    await page.eval(`tone.pause();tone.currentTime=${start}`);
    await until('重新定位至采集起点', () => page.eval(`tone.currentTime===${start} && !tone.seeking && tone.readyState>=3 && !tone.ended`));
  };
  const closeButton = () => popup.eval('document.querySelector("#btn-transcribe").textContent.includes("关闭")');
  await click();
  await until('目标音轨采集', async () => await active() && await page.eval('!tone.paused && other.paused'));
  await until('关闭入口', closeButton);
  await click();
  await until('采集取消', async () => !await active() && !await closeButton());
  assert.deepEqual(await inContent('captured'), ['tone']);
  assert.equal(uploads.length, 0);
  const swTarget = (await browser.send('Target.getTargets')).targetInfos.find(t => t.url === base + '/background.js');
  const sw = await browser.attach(swTarget.targetId);
  await sw.eval(`globalThis.asrIds=[];
    chrome.runtime.onMessage.addListener(msg=>{if(msg.type==='asr-start')asrIds.push(msg.requestId)});
    const read=chrome.storage.local.get.bind(chrome.storage.local);
    chrome.storage.local.get=async (...args)=>{
      if(args[0]==='settings' && !globalThis.unblock) await new Promise(done=>globalThis.unblock=done);
      return read(...args)
    };void 0`);
  await rewind();
  await click();
  await until('后台读取设置', () => sw.eval('asrIds.length===1 && !!globalThis.unblock'), true);
  await until('设置读取中可关闭', closeButton);
  await click();
  await until('读取中中止', async () => !await active() && !await closeButton());
  const stale = await sw.eval('chrome.storage.local.get=read;unblock();asrIds[0]');
  assert.equal(uploads.length, 0);
  await rewind();
  await click();
  await until('重新录制', active);
  const late = { type: 'wt:asr-partial', requestId: stale, cues: [{ start: 0, end: 4, text: 'stale' }] };
  assert.equal((await opts.eval(`chrome.tabs.sendMessage(${tabId},${JSON.stringify(late)},{frameId:0})`)).ok, false);
  assert.equal(await page.eval('!!document.querySelector(".wt-subtitle-host")'), false);
  await until('等待转写结果', () => uploads.length === 1, true);
  assert.equal(uploads[0][0], 'ja');
  assert.ok(uploads[0][1] > 0);
  await until('等待中可关闭', closeButton);
  await click();
  await until('请求中断', async () => cancelled && !await active());
  assert.equal(translations, 0);
  assert.equal(await page.eval('!!document.querySelector(".wt-subtitle-host")'), false);
  hold = false;
  await rewind();
  await click();
  await until('重新转写、可回放', () => visible('btn-replay-asr'), true);
  const replayLabel = await popup.eval('document.getElementById("btn-replay-asr").textContent');
  assert.ok(replayLabel.includes(`${start}–${start + duration} 秒`), replayLabel);
  assert.equal(uploads.length, 2);
  assert.equal(translations, 1);
  assert.ok(await page.eval(`tone.currentTime>${start + duration - 1}`));
  await click('btn-replay-asr');
  await until('用户点击后同步字幕', () => page.eval(`tone.currentTime>=${start} && tone.currentTime<${start + 3} && document.querySelector(".wt-subtitle-host")?.shadowRoot.querySelector(".wt-sub-dst")?.textContent==="测试语音"`));
  const send = type => opts.eval(`chrome.runtime.sendMessage({type:'${type}'})`);
  const entries = async () => (await send('get-feedback-log')).entries;
  assert.deepEqual(await entries(), []);
  await page.eval(`tone.pause(); document.querySelector(".wt-subtitle-host").shadowRoot.querySelector(".wt-sub-mark").click()`);
  await until('标记转写字幕', async () => (await entries()).length===1);
  await click('btn-export-srt');
  const exported = name => readFile(path.join(downloads,name),'utf8').catch(()=>null);
  const srt = await until('转写 SRT 下载',()=>exported('ASR fixture.bilingual.srt'));
  assert.match(srt,/fixture speech\r\n测试语音/);
  await click();
  await until('关闭字幕', async () => !await active() && !await visible('btn-replay-asr'));
  assert.equal(await inContent('tracks.length===4 && tracks.every(t=>t.readyState==="ended")'), true);
  assert.equal(await page.eval('!!document.querySelector(".wt-subtitle-host")'), false);
  const cached = () => opts.eval(`chrome.storage.local.get(null).then(map=>
    Object.keys(map).filter(k=>k.startsWith('trcache:')).map(k=>map[k].t))`);
  assert.deepEqual(await cached(), ['测试语音']);
  assert.equal((await send('tm-stats')).entries, 1);
  assert.equal((await send('clear-cache')).ok, true);
  assert.deepEqual(await cached(), []);
  assert.equal((await send('tm-stats')).entries, 1);
  assert.equal((await send('tm-clear')).ok, true);
  assert.equal((await send('tm-stats')).entries, 0);
  const feedback = await entries();
  assert.equal(feedback.length,1);
  const [entry] = feedback;
  assert.deepEqual(entry,{ts:entry.ts,source:'fixture speech',translation:'测试语音',providerId:'fixture',
    providerName:'ASR fixture',where:'subtitle',pageUrl:origin+'/'});
  assert.ok(Number.isFinite(entry.ts));
  const options = await browser.page(base+'/options/options.html#feedback');
  await until('反馈列表',()=>options.eval('!!document.querySelector("#feedback-list .log-row")'));
  await options.eval('window.confirm=()=>true;document.querySelector("#feedback-export-json").click()');
  const json = await until('反馈 JSON 下载',()=>exported('polypage-feedback.json'));
  assert.deepEqual(JSON.parse(json),feedback);
  await options.eval('document.querySelector("#feedback-export-csv").click()');
  const csv = await until('反馈 CSV 下载',()=>exported('polypage-feedback.csv'));
  assert.match(csv,/fixture speech,测试语音/);
  await options.eval('document.querySelector("#feedback-clear").click()');
  await until('反馈单独清空',async()=>!(await entries()).length);
  assert.equal(await exported('polypage-feedback.json'),json);
  assert.equal(await exported('polypage-feedback.csv'),csv);
  assert.equal(await exported('ASR fixture.bilingual.srt'),srt);
  console.log('关闭后已释放采集轨和字幕，缓存、TM 和反馈各一条，分别清理后归零，三份导出副本均保留。');
  console.log('目标音轨、采集中止、上传中止、重启、手动回放通过', { uploads, translations, replayLabel });
} catch (error) {
  if (popup) console.error('Popup', await popup.eval(`({url:location.href,state:document.readyState,errors:window.fixtureErrors,
    provider:document.querySelector('#info-provider')?.textContent, error:document.querySelector('#info-error')?.textContent,
    status:document.querySelector('#status-pill')?.textContent, resources:performance.getEntriesByType('resource').map(r=>r.name)})`).catch(e => e.message));
  if (opts && tabId) console.error('当前标签', await opts.eval(`chrome.tabs.sendMessage(${tabId},{type:"wt:get-state"},{frameId:0})`).catch(() => null));
  throw error;
} finally {
  server.close();
  server.closeAllConnections();
  await browser?.close();
  await rm(downloads,{recursive:true,force:true,maxRetries:5});
}
