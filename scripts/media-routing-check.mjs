/**
 * Real isolated Chrome extension, recorder, media clocks, popup and message
 * routing. Only the native port and selection of the Chrome menu item are
 * simulated. A trusted right click must reach the actual player first.
 */
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { setTimeout as delay } from 'node:timers/promises';
import { background, withProbes } from './fixtures/browser-probes.mjs';
import { openLiveOptions } from './live-settings.mjs';
import { syntheticVideo } from './smoke-checks.mjs';

const clip = syntheticVideo(process.env.FFMPEG_PATH || 'ffmpeg');
let fail = 'partial';
const texts = [];
const server = createServer(async (req, res) => {
  if (req.url === '/translate') {
    const parts = [];
    for await (const part of req) parts.push(part);
    const { q } = JSON.parse(Buffer.concat(parts));
    texts.push(...q);
    if (fail === 'all' || (fail === 'partial' && q.includes('First line'))) {
      res.writeHead(400).end('Refused fixture text');
    } else res.writeHead(200, {'Content-Type':'application/json'}).end(JSON.stringify({translations:q.map(t=>'译 '+t)}));
    return;
  }
  if (req.url.startsWith('/tone.webm')) {
    const start = Number(req.headers.range?.match(/^bytes=(\d+)-/)?.[1] ?? 0);
    const body = clip.subarray(start);
    res.writeHead(req.headers.range ? 206 : 200, { 'Content-Type':'video/webm', 'Content-Length':body.length,
      'Accept-Ranges':'bytes', ...(req.headers.range ? {'Content-Range':`bytes ${start}-${clip.length-1}/${clip.length}`} : {}) }).end(body);
    return;
  }
  const player = id => `<video id="${id}" preload="auto" width="180" height="110" src="/tone.webm"></video>`;
  res.writeHead(200, {'Content-Type':'text/html;charset=utf-8'}).end(
    '<!doctype html><title>Frame test</title><style>body{margin:0} iframe{border:0}</style>' +
    (req.url === '/' ? '<iframe width="500" height="160" src="/player"></iframe>'+player('outer')
      : player('decoy')+player('target')) +
    '<script>for(const v of document.querySelectorAll("video")) {v.volume=0;v.playbackRate=2}</script>');
});

function workerProbe() {
  globalThis.results = [];
  globalThis.calls = [];
  globalThis.windowsSeen = [];
  const listen = chrome.contextMenus.onClicked.addListener.bind(chrome.contextMenus.onClicked);
  chrome.contextMenus.onClicked.addListener = fn => { globalThis.invoke = fn; listen(fn); };
  const send = chrome.tabs.sendMessage.bind(chrome.tabs);
  chrome.tabs.sendMessage = (id, msg, ...args) => {
    if (msg.type !== 'wt:transcribe-media') return send(id,msg,...args);
    const [opts, cb] = args;
    return send(id,msg,opts,r=>{ results.push({ frame:opts.frameId, r }); cb(r); });
  };
  chrome.runtime.onMessage.addListener((m,sender)=>{
    if (m.type === 'asr-start') windowsSeen.push({frame:sender.frameId, id:m.requestId, start:m.windowStart, seconds:m.windowDuration});
  });
  chrome.runtime.connectNative = () => {
    let receive;
    return {
      disconnect(){},
      onDisconnect:{addListener(){}},onMessage:{addListener(fn){receive=fn;}},
      postMessage({id,method,params}) {
        const reply = result => receive({jsonrpc:'2.0',id,result});
        if (method === 'ping') return reply({protocol:2});
        if (method === 'capabilities') return reply({protocol:2, backend:params.backend, supportsAsr:true, supportsText:false,
          asrInputFormats:params.backend === 'wav' ? ['wav'] : ['webm']});
        if (method === 'binary.chunk') {
          calls.push({method,bytes:atob(params.data).length,mime:params.mime});
          return reply({ok:true});
        }
        if (method === 'transcribe') {
          calls.push({method});
          const finish = () => reply({text:'First line. Later line.',segments:[
            {start:0,end:0.75,text:'First line'}, {start:0.75,end:1.5,text:'Later line'},
          ]});
          if (!globalThis.autoFinish) globalThis.finish = finish;
          else finish();
          return;
        }
        if (id != null) receive({jsonrpc:'2.0',id,error:{code:-32007,message:'unexpected '+method}});
      },
    };
  };
}

function captureProbe() {
  const capture = HTMLMediaElement.prototype.captureStream;
  HTMLMediaElement.prototype.captureStream = function(){
    this.dataset.captured = String(Number(this.dataset.captured || 0)+1);
    return capture.call(this);
  };
}

async function until(label, predicate) {
  const deadline = Date.now() + 22000;
  do {
    const result = await predicate();
    if (result) return result;
    await delay(70);
  } while (Date.now() < deadline);
  throw Error('Timeout: '+label);
}

await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
const origin = 'http://127.0.0.1:'+server.address().port;
try {
  await withProbes({'background.js':workerProbe,'content.js':captureProbe},async browser=>{
    const options = await openLiveOptions(browser);
    const sw = await background(browser);
    const gateway = {id:'gateway',type:'native-host',name:'Speech fixture',enabled:true,
      hostName:'com.skymly.polypage.gateway.fixture',backend:'speech',fallbackProviderId:'text'};
    const fallback = {id:'text',type:'custom-http',enabled:true,name:'Text only',baseUrl:origin+'/translate',
      method:'POST',bodyTemplate:'{"q":{{texts}}}',responsePath:'translations',maxBatchItems:1};
    const runtime = msg => options.eval(`chrome.runtime.sendMessage(${JSON.stringify(msg)})`);
    const settings = {schemaVersion:6, activeProviderId:'gateway', providers:[gateway,fallback],
      subtitles:{enabled:false}, asr:{enabled:true,confirmFull:false,streaming:false}, cacheEnabled:false, translationMemory:{enabled:false}};
    async function save() {
      const result = await runtime({type:'save-settings',settings});
      assert.ok(result.ok,result.error);
      await until('ASR capability',async()=> (await runtime({type:'get-settings-summary'})).asrSupported);
    }
    await save();
    const popup = await browser.page('about:blank');
    const page = await browser.page(origin+'/');
    const tabId = await until('tab',()=>options.eval(`chrome.tabs.query({}).then(t=>t.find(x=>x.url===${JSON.stringify(origin+'/')})?.id)`));
    const frame = await until('embedded frame',async()=>(await runtime({type:'get-frame-states',tabId})).frames.find(f=>f.frameId!==0)?.frameId);
    const cmd = (type,extra={},id=frame)=>options.eval(
      `chrome.tabs.sendMessage(${tabId},${JSON.stringify({type,...extra})},{frameId:${id}})`);
    const state = () => cmd('wt:get-state');
    const child = code => page.eval(`(()=>{const doc=document.querySelector('iframe').contentDocument, v=doc.querySelector('#target'),
        decoy=doc.querySelector('#decoy'), layer=doc.querySelector('.wt-subtitle-host')?.shadowRoot;return ${code}})()`);
    const ready = () => child('v?.readyState>=3 && !v.seeking && !v.ended');
    const rewind = async () => {
      await child('(v.pause(), v.playbackRate=2, v.currentTime=0)');
      await until('reposition',ready);
    };
    const click = id => popup.eval(`document.getElementById('${id}').click()`);
    const hint = () => popup.eval('document.getElementById("media-hint")?.textContent');
    await until('media readiness',ready);
    const rightClick = async () => {
      const pt = await child('v.getBoundingClientRect().toJSON()');
      for (const type of ['mouseMoved','mousePressed','mouseReleased']) {
        await page.send('Input.dispatchMouseEvent',{type,x:pt.left+50,y:pt.top+45,
          button:type==='mouseMoved'?'none':'right',clickCount:1});
      }
    };
    const selectMenu = async () => {
      await sw.eval(`invoke({menuItemId:'wt-transcribe-media',frameId:${frame},srcUrl:'${origin}/tone.webm'},{id:${tabId}});void 0`);
    };
    await rightClick();
    await child('decoy.click()'); // same URL, more recent interaction
    await selectMenu();
    await until('clicked player recording',()=>child('v.dataset.captured==="1"'));
    assert.equal(await child('decoy.dataset.captured'),undefined);
    assert.equal(await page.eval('outer.dataset.captured'),undefined);
    await browser.send('Target.activateTarget',{targetId:page.targetId});
    await popup.send('Page.navigate',{url:`chrome-extension://${browser.extensionId}/popup/popup.html`});
    await until('pending in embedded frame',async()=> (await hint())?.includes('转写或翻译中'));
    assert.ok((await hint()).includes('子帧 '+frame));
    await until('ASR before reply',()=>sw.eval('!!globalThis.finish'));
    const [window] = await sw.eval('windowsSeen');
    assert.equal(window.frame,frame);
    assert.ok(Math.abs(window.seconds-3.5)<0.1);
    assert.equal((await cmd('wt:asr-partial',{requestId:window.id,cues:[{start:0,end:1,text:'First line'}]},0)).ok,false);
    assert.equal((await cmd('wt:asr-partial',{requestId:window.id,cues:[{start:0,end:1,text:'First line'}]})).ok,true);
    await child('(v.pause(),v.currentTime=0.25)');
    await until('partial transcript',()=>child('layer?.querySelector(".wt-sub-box")?.textContent.includes("First line…")'));
    await sw.eval('globalThis.autoFinish=true;finish();void 0');
    await until('context reply',()=>sw.eval('results.length===1'));
    assert.deepEqual(await sw.eval('results[0]'),{frame,r:{ok:true}});
    const completed = await state();
    assert.equal(completed.asrTranslationStatus,'partial',JSON.stringify({completed,texts}));
    assert.ok(Math.abs(completed.asrWindow.end-7)<0.1);
    assert.equal((await cmd('wt:get-state',{},0)).asrActive,false);
    await until('first cue error',()=>child('layer?.querySelector(".wt-sub-box")?.textContent.includes("First line部分字幕翻译失败")'));
    await until('partial status',async()=> (await hint()).includes('部分字幕翻译失败'));
    const srt = await cmd('wt:export-srt');
    assert.equal(srt.source,'视频 2');
    assert.match(srt.srt,/00:00:01,500 --> 00:00:03,000\r\nLater line\r\n译 Later line/);
    assert.ok((await hint()).includes('子帧 '+frame+' 视频 2'));
    await save();
    await runtime({type:'host-status'});
    await delay(500);
    assert.deepEqual((await state()).asrWindow,completed.asrWindow);
    await click('btn-replay-asr');
    await until('later translated line at double speed',()=>child('v.currentTime>=1.5 && v.currentTime<3 && layer?.querySelector(".wt-sub-dst")?.textContent==="译 Later line"'));
    assert.ok(await child('decoy.paused'));
    assert.ok(await page.eval('outer.paused'));
    await click('btn-transcribe');
    await until('closed in frame',async()=>!(await state()).asrActive);
    console.log('Child menu, pending, partial, replay and popup close', {frame,recorded:window.seconds,media:completed.asrWindow,source:srt.source});

    await rewind();
    await child('v.click()');
    for (const action of ['v.pause()', 'v.currentTime=5', 'v.playbackRate=1', 'v.src="/tone.webm?replacement"']) {
      const pending = cmd('wt:transcribe-media');
      await until('play before '+action,()=>child('!v.paused && v.currentTime>0.2'));
      await child(action);
      const r = await pending;
      assert.ok(!r.ok || r.cancelled, JSON.stringify({action,r}));
      assert.equal((await state()).asrActive,false);
      assert.equal((await sw.eval('windowsSeen')).length,1);
      await rewind();
    }
    await rightClick();
    await selectMenu(); // src supplied by Chrome no longer matches this player
    await until('reject stale context',()=>sw.eval('results.length===2'));
    assert.match(await sw.eval('results[1].r.error'),/无法定位/);
    const count = await child('v.dataset.captured');
    settings.providers=[gateway,{...fallback,type:'deepl',apiKey:''}];
    await save();
    const noKey = await cmd('wt:transcribe-media');
    assert.match(noKey.error,/必填密钥/);
    settings.providers=[{...gateway,backend:'wav'},fallback];
    await save();
    const wavOnly = await cmd('wt:transcribe-media');
    assert.match(wavOnly.error,/录音格式/);
    assert.equal(await child('v.dataset.captured'),count);
    assert.equal((await sw.eval('windowsSeen')).length,1);
    console.log('Pause, jump, speed change, replacement, stale context, missing key and incompatible container: no extra uploads.');

    settings.providers=[gateway,fallback];
    fail = 'all';
    await save();
    assert.equal((await cmd('wt:transcribe-media')).ok,true);
    assert.equal((await state()).asrTranslationStatus,'failed');
    await until('failure status',async()=>/字幕翻译失败，已保留原文/.test(await hint()) && !(await hint()).includes('部分'));
    await child('(v.pause(),v.currentTime=0.2)');
    await until('source kept',()=>child('layer?.querySelector(".wt-sub-box")?.textContent.includes("First line翻译失败")'));
    await child('v.src="/tone.webm?changed"');
    await until('source change cleans up without popup',()=>child('!layer'));
    assert.equal((await state()).asrActive,false);
    assert.equal((await state()).asrWindow,undefined);
    await rewind();
    fail = 'none';
    assert.equal((await cmd('wt:transcribe-media')).ok,true);
    assert.equal((await state()).asrTranslationStatus,'complete');
    await child('v.remove()');
    await until('removal cleans up',()=>child('!layer'));
    assert.equal((await state()).asrActive,false);
    const calls = await sw.eval('calls');
    assert.equal(calls.filter(c=>c.method==='transcribe').length,3);
    const chunks = calls.filter(c=>c.method==='binary.chunk');
    assert.equal(chunks.length,3);
    assert.ok(chunks.every(c=>c.bytes>100 && c.mime.startsWith('audio/webm')));
    assert.ok(texts.every(t=>['First line','Later line'].includes(t)));
    console.log('All failed, next fully translated, source replacement and removal cleared subtitles.',{uploads:chunks.length,texts});

    // Simultaneous live video subtitles and a separate audio transcription.
    settings.subtitles.enabled=true;
    await save();
    await page.eval(`const track=outer.addTextTrack('subtitles','English','en');
      track.addCue(new VTTCue(0,3,'Video caption')); track.mode='showing'; outer.click();
      const audio=document.createElement('audio');audio.preload='auto';audio.src='/tone.webm';audio.controls=true;
      audio.volume=0;audio.playbackRate=2;document.body.append(audio)`);
    await cmd('wt:toggle-subtitles',{},0);
    const exported = () => cmd('wt:export-srt',{},0);
    await until('video subtitle',async()=> (await exported()).srt?.includes('译 Video caption'));
    await until('audio ready',()=>page.eval('audio.readyState>=3'));
    await page.eval('audio.click()');
    await until('audio frame',async()=>(await hint()).includes('转写 · 主页面'));
    await click('btn-transcribe');
    await until('audio now selected',async()=> (await hint()).includes('导出 · 主页面 音频 1') &&
      (await cmd('wt:get-state',{},0)).asrTranslationStatus==='complete');
    const audioSrt=await exported();
    assert.match(audioSrt.srt,/译 Later line/);
    assert.doesNotMatch(audioSrt.srt,/Video caption/);
    await page.eval('outer.click()');
    await until('back to video',async()=>(await hint()).includes('导出 · 主页面 视频 1'));
    const videoSrt=await exported();
    assert.match(videoSrt.srt,/译 Video caption/);
    assert.doesNotMatch(videoSrt.srt,/Later line/);
    assert.equal((await sw.eval('calls.filter(c=>c.method==="transcribe").length')),4);
    console.log('Coexisting subtitle exports', {audio:audioSrt.source,video:videoSrt.source});
  });
} finally {
  server.closeAllConnections();
  server.close();
}
