/** An isolated Edge extension with controlled Native Messaging replies.
 * Forward menu creation to Edge and observe actual content-script settings. */
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { background, restartBackground, until, withProbes } from './fixtures/browser-probes.mjs';
import { openLiveOptions } from './live-settings.mjs';

function observeGateway() {
  const create = chrome.contextMenus.create.bind(chrome.contextMenus);
  globalThis.menus = [];
  globalThis.errors = [];
  chrome.contextMenus.create = options => create(options, () => {
    if (chrome.runtime.lastError) errors.push(chrome.runtime.lastError.message);
    if (options.id === 'wt-translate-image' || options.id === 'wt-transcribe-media') {
      menus.push([options.id, options.enabled]);
    }
  });
  globalThis.calls = [];
  globalThis.pending = [];
  globalThis.received = [];
  chrome.runtime.onMessage.addListener(m => {
    if (m.type === 'host-status' || m.type === 'get-settings-summary') {
      received.push([m.type, m.hostName]);
    }
  });
  // Never open a system host, even if the selected host is unexpectedly rewritten.
  chrome.runtime.connectNative = name => {
    let reply;
    return {
      onMessage: { addListener(fn) { reply = fn; } },
      onDisconnect: { addListener() {} },
      disconnect() {},
      postMessage({ id, method, params }) {
        calls.push([name, method, params.backend]);
        pending.push({name,method,answer:data=>reply({jsonrpc:'2.0',id,...data})});
      },
    };
  };
  globalThis.answer = (name, method, data) => {
    const i = pending.findIndex(p=>p.name===name && p.method===method);
    if (i < 0) throw Error('Missing request');
    pending.splice(i,1)[0].answer(data);
  };
}

const standard = 'com.skymly.polypage.gateway';
const custom = standard + '.fixture';
const png = await readFile(new URL('./fixtures/hello-world.png', import.meta.url));
const server = createServer((req,res) => req.url === '/a.png' ?
  res.writeHead(200,{'content-type':'image/png'}).end(png) :
  res.writeHead(200,{'content-type':'text/html'}).end(
    '<!doctype html><body style="margin:0"><img width="400" height="100" src="/a.png"><p>Test the selected gateway.</p>'));
await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
async function check(browser) {
  const opts = await openLiveOptions(browser);
  const send = m => opts.eval(`chrome.runtime.sendMessage(${JSON.stringify(m)})`);
  const page = await browser.page(`http://127.0.0.1:${server.address().port}/`);
  await until('image',()=>page.eval(`document.querySelector('img')?.naturalWidth`));
  const contextId = await page.contentWorld();
  const isolated = expr=>page.eval(expr,{contextId});
  await isolated(`globalThis.projections=[];
    chrome.runtime.onMessage.addListener(m=>{
      if(m.type==='wt:settings-changed'){
        const s=m.settings;
        projections.push([s.visionSupported,s.asrSupported,s.streamingSupported]);
      }
    })`);
  let sw = await background(browser);
  const save = async (hostName, backend) => {
    const settings = {
      activeProviderId:'local', autoTranslate:false,
      providers:[{id:'local',name:'Local fixture',type:'native-host',enabled:true,hostName,backend}],
      imageTranslate:{enabled:true,trigger:'both',engine:'llm-vision'}, asr:{enabled:true},
    };
    const res = await send({type:'save-settings',settings});
    assert.equal(res.settings.providers[0].hostName,hostName);
    assert.equal(res.settings.providers[0].backend,backend);
  };
  async function answer(name, method, data) {
    await until(method,()=>sw.eval(`pending.some(p=>p.name==='${name}' && p.method==='${method}')`));
    await sw.eval(`answer('${name}','${method}',${JSON.stringify(data)})`);
  }
  const ping = (host, protocol) => answer(host,'ping',{result:{version:'4.2.0',protocol}});
  const caps = (host, protocol, vision, asr, streaming) => answer(host,'capabilities',{
    result:{protocol,supportsVision:vision,supportsAsr:asr,supportsStreaming:streaming},
  });
  const clear = async () => {
    await sw.eval('menus.length=0');
    await isolated('projections.length=0');
  };
  async function expectState(vision, asr, streaming) {
    const expected = [['wt-translate-image',vision],['wt-transcribe-media',asr]];
    const projection = [vision,asr,streaming];
    await until('Edge menus',()=>sw.eval(`JSON.stringify(menus.slice(-2))==='${JSON.stringify(expected)}'`));
    await until('content broadcast',()=>isolated(`JSON.stringify(projections.at(-1))==='${JSON.stringify(projection)}'`));
    assert.deepEqual(await sw.eval('errors'),[]);
    await page.send('Input.dispatchMouseEvent',{type:'mouseMoved',x:10,y:175});
    await page.send('Input.dispatchMouseEvent',{type:'mouseMoved',x:50,y:45});
    const style = await until('image hover button',()=>page.eval(`document.querySelector('.wt-img-btn')?.style.cursor`));
    assert.equal(style,vision?'pointer':'not-allowed');
  }
  await save(standard,'old');
  await expectState(false,false,false);
  await ping(standard,1);
  await until('old capabilities delayed',()=>sw.eval(`pending.some(p=>p.method==='capabilities')`));
  const old = send({type:'host-status',hostName:standard});
  // CDP calls to the options page and worker have independent queues. Wait
  // for the worker to receive each probe before switching or releasing it.
  await until('old probe joined',()=>sw.eval(`received.some(r=>r[1]==='${standard}')`));
  await clear();
  await save(custom,'combined');
  await expectState(false,false,false);
  await sw.eval('received.length=0');
  const concurrent = Promise.all([send({type:'host-status',hostName:custom}),send({type:'get-settings-summary'})]);
  await until('both concurrent messages delivered',()=>sw.eval(
    `received.some(r=>r[1]==='${custom}') && received.some(r=>r[0]==='get-settings-summary')`));
  await ping(custom,2);
  await caps(custom,2,true,true,true);
  const [status,summary] = await concurrent;
  assert.equal(status.probe,'ok',JSON.stringify({status,calls:await sw.eval('calls')}));
  assert.ok(summary.visionSupported && summary.asrSupported);
  await expectState(true,true,true);
  assert.deepEqual(await sw.eval('calls'),[
    [standard,'ping',null],[standard,'capabilities','old'],
    [custom,'ping',null],[custom,'capabilities','combined'],
  ]);
  await caps(standard,1,false,false,false);
  assert.equal((await old).probe,'stale-protocol');
  await expectState(true,true,true);
  console.log('First menus disabled; concurrent custom checks used one ping and one capabilities request. Old protocol 1 arrived last, selected protocol 2 remained enabled.');

  const implicit = send({type:'host-status',v:5});
  const actual = await until('implicit host ping',()=>sw.eval(`pending.find(p=>p.method==='ping')?.name`));
  await ping(actual,2);
  await caps(actual,2,true,true,true);
  const result = await implicit;
  assert.equal(actual,custom,'An omitted host name must probe the selected gateway');
  assert.equal(result.probe,'ok');
  assert.deepEqual(await sw.eval('calls.at(-1)'),[custom,'capabilities','combined']);
  const beforeInvalid = await sw.eval('calls.length');
  for (const hostName of [null,42,false,'com.other.host']) {
    const invalid = await send({type:'host-status',hostName});
    assert.equal(invalid.installed,false);
    assert.match(invalid.error,/网关名称/);
  }
  assert.equal(await sw.eval('calls.length'),beforeInvalid);
  console.log('v5 without a host used the selected custom backend; four invalid values triggered zero native calls.');

  await clear();
  const fail = send({type:'host-status',hostName:custom});
  await answer(custom,'ping',{error:{code:-32001,message:'offline'}});
  assert.equal((await fail).installed,false);
  await expectState(false,false,false);
  await clear();
  const retry = send({type:'host-status',hostName:custom});
  await ping(custom,2);
  await caps(custom,2,true,true,true);
  assert.equal((await retry).probe,'ok');
  await expectState(true,true,true);
  for (const backend of ['text','vision','audio']) {
    await clear();
    await save(custom,backend);
    await expectState(false,false,false);
    await clear();
    await ping(custom,2);
    await caps(custom,2,backend==='vision',backend==='audio',false);
    await expectState(backend==='vision',backend==='audio',false);
    assert.deepEqual(await sw.eval('calls.at(-1)'),[custom,'capabilities',backend]);
  }
  console.log('Manual failure disabled both menus; retry restored both. Text, vision and audio matched the registered menus, page settings and trusted image hover.');
  await sw.close();
  await isolated('projections.length=0');
  await restartBackground(browser,opts);
  sw = await background(browser);
  await ping(custom,2);
  await caps(custom,2,false,true,false);
  await expectState(false,true,false);
  assert.deepEqual(await sw.eval('calls'),[[custom,'ping',null],[custom,'capabilities','audio']]);
  console.log('Worker restart probed only the saved custom host and audio backend. No system hosts opened.');
}
try {
  await withProbes({'background.js':observeGateway}, check);
} finally {
  server.close();
  server.closeAllConnections();
}
