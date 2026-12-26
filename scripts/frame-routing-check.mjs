/** Drive the registered Edge image-menu listener with a trusted right click's
 * resource and frame. Keep production transport, renderer, translation and IDB. */
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { background, restartBackground, taskRows, until, withProbes } from './fixtures/browser-probes.mjs';
import { openLiveOptions } from './live-settings.mjs';
import { hashText } from './shared-source.mjs';

function observeMenu() {
  const event = chrome.contextMenus.onClicked, add = event.addListener.bind(event);
  event.addListener = handler => {
    globalThis.menuClick = handler;
    return add(handler);
  };
  const send = chrome.tabs.sendMessage.bind(chrome.tabs);
  globalThis.routes = [];
  globalThis.resumeReplies = [];
  chrome.tabs.sendMessage = (id, message, ...args) => {
    if (['wt:translate-image', 'wt:collect-export', 'wt:resume-inflight'].includes(message.type)) {
      routes.push([message.type, args[0]?.frameId, message.tasks]);
    }
    if (message.type === 'wt:resume-inflight') {
      const done = args.pop();
      const frame = args[0].frameId;
      args.push(result => {
        const finish = () => {
          resumeReplies.push({ frame, accepted: result?.ok === true, absent: !result });
          done(result);
        };
        if (message.tasks.some(t => t.key === 'refused')) globalThis.releaseLastReply = finish;
        else finish();
      });
    }
    return send(id, message, ...args);
  };
}

function delayExport() {
  const event = chrome.runtime.onMessage, add = event.addListener.bind(event);
  event.addListener = handler => add((message, sender, reply) => {
    if (message.type === 'wt:resume-inflight' && message.tasks[0]?.key === 'refused') {
      reply({ok:false,acceptedTasks:message.tasks});
      return true;
    }
    if (message.type !== 'wt:collect-export') return handler(message, sender, reply);
    const delay = window === top ? Number(document.body.dataset.delay) : 50;
    return handler(message, sender, result => setTimeout(() => reply(result), delay));
  });
}

const png = await readFile(new URL('./fixtures/hello-world.png', import.meta.url));
const texts = [], images = [];
const sentence = name => `This paragraph belongs exclusively to the ${name} document.`;
const serve = async (req, res) => {
  if (req.url === '/sample.png') return res.writeHead(200, { 'content-type':'image/png' }).end(png);
  if (req.method === 'POST' && req.url === '/v1/chat/completions') {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    const prompt = JSON.parse(raw).messages.at(-1).content;
    let content;
    if (Array.isArray(prompt)) {
      images.push(prompt.find(item => item.type === 'image_url')?.image_url.url);
      content = JSON.stringify([{ text:'HELLO WORLD', translation:`图像翻译${images.length}` }]);
    } else {
      const name = ['top', 'same', 'cross'].find(n => prompt.includes(sentence(n)));
      texts.push(name);
      content = `译文 ${name}`;
    }
    return res.writeHead(200, { 'content-type':'application/json' }).end(JSON.stringify({choices:[{message:{content}}]}));
  }
  const name = req.url.slice(1);
  res.writeHead(200, { 'content-type':'text/html;charset=utf-8' }).end(`<!doctype html><title>${name}</title>
    <style>body,p{margin:0}img,iframe{display:block;border:0}</style><body data-delay="0">
    <img width="350" height="70" src="${origin}/sample.png"><p>${sentence(name)}</p>
    ${name === 'top' ? `<iframe width="480" height="130" id="same" src="/same"></iframe>
      <iframe width="480" height="130" id="cross" src="${other}/cross"></iframe>` : ''}
    <script>
      addEventListener('contextmenu',e=>{
        e.preventDefault();
        if(e.isTrusted && e.target.tagName==='IMG') top.postMessage({name:document.title,url:e.target.currentSrc},'${origin}');
      });
      addEventListener('message',e=>{if(e.origin==='${origin}'||e.origin==='${other}')window.clicked=e.data});
    </script>`);
};
const servers = [createServer(serve), createServer(serve)];
const [origin, other] = await Promise.all(servers.map(server => new Promise(resolve =>
  server.listen(0, '127.0.0.1', () => resolve(`http://127.0.0.1:${server.address().port}`)))));

async function check(browser) {
  const options = await openLiveOptions(browser);
  const send = message => options.eval(`chrome.runtime.sendMessage(${JSON.stringify(message)})`);
  const config = {
    activeProviderId:'fixture', autoTranslate:false, cacheEnabled:false, translationMemory:{enabled:false},
    imageTranslate:{enabled:true,trigger:'both',engine:'llm-vision'},
    providers:[{id:'fixture',name:'fixture',type:'openai-compatible',baseUrl:origin+'/v1',model:'sample',
      sourceLanguage:'English',targetLanguage:'简体中文',supportsVision:true,enabled:true}],
  };
  const saved = await send({type:'save-settings',settings:config});
  assert.equal(saved.settings.cacheEnabled,false);
  const url = origin+'/top';
  const page = await browser.page(url);
  await page.send('Emulation.setDeviceMetricsOverride',{width:840,height:600,deviceScaleFactor:1,mobile:false});
  const tabId = await until('tab', () => options.eval(`chrome.tabs.query({}).then(t=>t.find(x=>x.url==='${url}')?.id)`));
  const frames = await until('frame scans', async () => {
    const {frames} = await send({type:'get-frame-states',tabId});
    return frames.length===3 && frames.every(f=>f.state.total===1) && frames;
  });
  const ids = Object.fromEntries(frames.map(f=>[new URL(f.state.frameUrl).pathname.slice(1), f.frameId]));
  assert.equal(ids.top,0);
  assert.ok(ids.same > 0 && ids.cross > 0 && ids.same !== ids.cross);
  const command = (frameId,type) => options.eval(`chrome.tabs.sendMessage(${tabId},{type:'${type}'},{frameId:${frameId}})`);
  const names = ['top','same','cross'];
  const rows = add => options.eval(`(${taskRows})(${tabId},${JSON.stringify(add ?? [])})`);
  const seed = names.map(name => ({frameId:ids[name],pageUrl:url,taskKey:'wt-1',
    textHash:hashText(sentence(name)),recordId:name}));
  await rows([...seed,{...seed[0],textHash:'wrong',recordId:'unmatched'},
    {...seed[1],pageUrl:url+'/previous',recordId:'stale'}]);
  await restartBackground(browser, options);
  const sw = await background(browser);
  await until('all frames resumed', async () => {
    const states = await Promise.all(names.map(n=>command(ids[n],'wt:get-state')));
    return states.every(s => s.translated===1);
  });
  assert.deepEqual(texts.sort(),names.slice().sort());
  const routes = type => sw.eval(`routes.filter(r=>r[0]==='${type}')`);
  const resume = await routes('wt:resume-inflight');
  assert.equal(resume.length,3);
  for (const {frameId, textHash, recordId} of seed) {
    const tasks = resume.find(r=>r[1]===frameId)?.[2];
    assert.deepEqual(tasks, [{ key:'wt-1', textHash, recordId }, ...(frameId===0 ? [{ key:'wt-1', textHash:'wrong', recordId:'unmatched' }] : [])]);
  }
  await until('only unmatched record left', async () => (await rows()).length===1);
  assert.deepEqual((await rows()).map(r=>r.recordId),['unmatched']);
  console.log('Worker restart: three distinct hashes for wt-1, three matching frame translations, stale document excluded, unmatched row retained.', ids);

  for (const delay of [150, 0]) {
    await page.eval(`document.body.dataset.delay='${delay}'`);
    const control = await options.eval(`chrome.tabs.sendMessage(${tabId},{type:'wt:collect-export'})`);
    if (delay) assert.ok(['same','cross'].includes(control.title));
    else assert.equal(control.title,'top');
    for (let i=0; i<10; i++) {
      const result = await send({type:'get-export-payload',tabId});
      assert.equal(result.title,'top');
      assert.deepEqual(result.entries,[{original:sentence('top'),translated:'译文 top',status:'done',tag:'p'}]);
    }
    console.log('Broadcast control:',control.title,'production exports: top 10/10');
  }
  assert.deepEqual((await routes('wt:collect-export')).map(r=>r[1]),Array(20).fill(0));
  const click = (frameId,srcUrl) => sw.eval(`menuClick(${JSON.stringify({
    menuItemId:'wt-translate-image',mediaType:'image',frameId,srcUrl,
  })},{id:${tabId}})`);
  for (const [i,name] of names.entries()) {
    const y = await page.eval(`window.clicked=null;document.querySelector('${name==='top'?'img':'#'+name}').getBoundingClientRect().y+36`);
    for (const type of ['mousePressed','mouseReleased']) {
      await page.send('Input.dispatchMouseEvent',{type,x:40,y,button:'right',clickCount:1});
    }
    const hit = await until('trusted right click',()=>page.eval('window.clicked'));
    assert.deepEqual(hit,{name,url:origin+'/sample.png'});
    await click(ids[name],hit.url);
    await until('OCR result in target', async () => (await command(ids[name],'wt:get-state')).ocrPanelText.includes(`图像翻译${i+1}`));
    for (const n of names) {
      assert.equal(!!(await command(ids[n],'wt:get-state')).ocrPanelText, n===name);
    }
    assert.equal(images.length,i+1);
    assert.equal(images[i],`data:image/png;base64,${png.toString('base64')}`);
    await command(ids[name],'wt:restore');
  }
  await page.eval(`document.getElementById('cross').remove()`);
  await until('cross frame gone',()=>command(ids.cross,'wt:get-state').then(()=>false,()=>true));
  await click(ids.cross,origin+'/sample.png');
  for (const id of [0,ids.same]) assert.equal((await command(id,'wt:get-state')).ocrPanelText,'');
  assert.deepEqual((await routes('wt:translate-image')).map(r=>r[1]), [0,ids.same,ids.cross,ids.cross]);
  assert.equal(images.length,3);
  console.log('Three trusted image context events: one targeted panel and one matching POST each. Removed target: no broadcast and no POST.');

  // Give a failed delivery and an explicit refusal their own records. A live
  // top frame must not clear either one while acknowledging its own snapshot.
  // The last reply is held until IDB is inspected independently of navigation.
  await rows([{...seed[2],recordId:'gone'}, {...seed[1],taskKey:'refused',recordId:'refused'}]);
  await sw.close();
  await restartBackground(browser,options);
  const restarted = await background(browser);
  const attempts = await until('resume attempts in three frames',()=>restarted.eval(
    `routes.filter(r=>r[0]==='wt:resume-inflight').length===3 && routes.filter(r=>r[0]==='wt:resume-inflight')`));
  assert.deepEqual(attempts.map(r=>r[1]).sort(),[0,ids.same,ids.cross].sort());
  await until('last response waiting', () => restarted.eval('!!globalThis.releaseLastReply'));
  assert.deepEqual(await restarted.eval('resumeReplies.map(r => r.frame)'), [0, ids.cross]);
  assert.deepEqual((await rows()).map(r=>r.recordId),['unmatched','gone','refused']);
  await restarted.eval('releaseLastReply()');
  assert.deepEqual(await restarted.eval('resumeReplies'), [
    {frame:0,accepted:true,absent:false}, {frame:ids.cross,accepted:false,absent:true},
    {frame:ids.same,accepted:false,absent:false},
  ]);
  assert.deepEqual((await rows()).map(r=>r.recordId),['unmatched','gone','refused']);
  console.log('All three unaccepted records survived before and after the delayed response, before navigation.');
  await page.send('Page.navigate',{url:origin+'/next'});
  await until('navigation cleanup',async()=> (await rows()).length===0);
  await until('new document',async()=> (await command(0,'wt:get-state').catch(()=>null))?.frameUrl===origin+'/next');
  assert.equal((await command(0,'wt:get-state')).active,false);
  assert.equal(texts.length,3);
  console.log('Unmatched, ok:false and absent frame retained all three rows; real navigation removed old work without replay.');
}

try {
  await withProbes({'background.js':observeMenu,'content.js':delayExport},check);
} finally {
  for (const server of servers) { server.close(); server.closeAllConnections(); }
}
