/** Exercise the distribution viewer, its dedicated module worker and loopback fetch. */
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { setTimeout as sleep } from 'node:timers/promises';
import { openFixtureBrowser } from './chromium-fixture.mjs';
import { openLiveOptions } from './live-settings.mjs';
import { textPdf } from './fixtures/text-pdf.mjs';

const max = 50*1024*1024;
const pdf = textPdf();
const started = new Map(), closed = new Map();
let calls = 0;
const server = createServer(async (req,res) => {
  const url = req.url;
  if (url === '/translate') {
    calls++;
    let body = '';
    for await (const b of req) body += b;
    res.writeHead(200, {'Content-Type':'application/json'}).end(JSON.stringify({out:JSON.parse(body).q.map(text=>'译文：'+text)}));
    return;
  }
  const time = Date.now();
  started.set(url,time);
  res.on('close',()=>closed.set(url,Date.now()-time));
  if (url === '/slow-head.pdf') return;
  const type = ({
    '/100%.pdf':'application/PDF', '/100%25.pdf':'application/pdf; charset=UTF-8',
    '/fake.pdf':'application/pdfx', '/wrong.pdf':'text/plain; name=test.pdf',
  })[url] ?? 'application/pdf';
  res.writeHead(200, {'Content-Type':type,'Cache-Control':'no-store'});
  if (url === '/slow-body.pdf') { res.write(pdf.subarray(0,10)); return; }
  if (url === '/jump.pdf') { res.end(textPdf(4)); return; }
  if (url === '/limit.pdf' || url === '/over.pdf') {
    const size = max + (url === '/over.pdf' ? 1 : 0);
    const bytes = textPdf(1,1,'Reader test',size);
    assert.equal(bytes.length,size);
    res.write(bytes);
    if (url === '/limit.pdf') res.end();
    return;
  }
  res.end(pdf);
});
await new Promise(r=>server.listen(0,'127.0.0.1',r));
const origin = `http://127.0.0.1:${server.address().port}`;
let browser;
async function until(check, why, ms = 10000) {
  const end = Date.now()+ms;
  do {
    const v = await check();
    if (v) return v;
    await sleep(45);
  } while(Date.now()<end);
  throw Error('Timeout: '+why);
}
try {
  browser = await openFixtureBrowser();
  const base = 'chrome-extension://'+browser.extensionId;
  const opts = await openLiveOptions(browser);
  const settings = {activeProviderId:'pdf', cacheEnabled:true, translationMemory:{enabled:false},
    providers:[{id:'pdf',name:'PDF fixture',type:'custom-http',baseUrl:origin+'/translate',method:'POST',
      bodyTemplate:'{"q":{{texts}}}',responsePath:'out',enabled:true,sourceLanguage:'en',targetLanguage:'zh'}]};
  async function save(patch) {
    const result = await opts.eval(`chrome.runtime.sendMessage({type:'save-settings', settings:${JSON.stringify({...settings,...patch})}})`);
    assert.equal(result.ok,true);
    const id = await opts.eval(`chrome.runtime.sendMessage({type:'get-full-settings'}).then(r=>r.settings.activeProviderId)`);
    assert.equal(id,settings.activeProviderId);
  }
  await save({});
  // Submit as soon as a reader can see the jump form. An unhandled submit
  // navigates away from the document and drops the src query string.
  const jump = await browser.page('about:blank');
  await jump.send('Page.enable');
  await jump.send('Page.addScriptToEvaluateOnNewDocument', {source:`if (location.search) {
    const observer = new MutationObserver(() => {
      const form = document.querySelector('#page-jump');
      if (!form?.offsetWidth) return;
      observer.disconnect();
      form.addEventListener('submit', event => {
        sessionStorage.jumpHandled = String(event.defaultPrevented);
      }, {once:true});
      form.requestSubmit();
    });
    observer.observe(document, {subtree:true, childList:true, attributes:true, attributeFilter:['class','hidden']});
  }`});
  const firstUrl = base+'/viewer/pdf-viewer.html?src='+encodeURIComponent(origin+'/jump.pdf');
  await jump.send('Page.navigate', {url:firstUrl});
  const handled = await until(() => jump.eval(`location.protocol==='chrome-extension:' && sessionStorage.jumpHandled`),
    'first visible page jump');
  assert.equal(handled, 'true', 'Visible jump form submitted before the reader bound its handler');
  await until(()=>jump.eval(`document.querySelector('.dst')?.textContent==='译文：Reader test page 1 paragraph 0.'`),
    'translation after first visible jump');
  assert.equal(await jump.eval('location.href'),firstUrl);
  await jump.eval(`document.querySelector('#page-number').value = '2'; document.querySelector('#page-jump').requestSubmit()`);
  await until(()=>jump.eval(`(() => {
    const page = document.querySelector('[data-page="2"]');
    const rect = page?.getBoundingClientRect();
    return rect?.top < innerHeight && rect.bottom > 0 &&
      document.querySelector('#page-number').value === '2' &&
      page.querySelector('.src')?.textContent === 'Reader test page 2 paragraph 0.' &&
      page.querySelector('.dst')?.textContent === '译文：Reader test page 2 paragraph 0.';
  })()`),'visible page 2 after normal jump');
  assert.equal(await jump.eval('location.href'),firstUrl);
  await browser.send('Target.closeTarget',{targetId:jump.targetId});
  console.log('First visible page jump and page 2 handled in place, document URL preserved.');
  async function view(name, expected, compat=false) {
    const page = await browser.page('about:blank');
    await page.send('Page.enable');
    if (compat) await page.send('Page.addScriptToEvaluateOnNewDocument',{source:`delete Promise.withResolvers;
      window.before=typeof Promise.withResolvers;
      window.workers=[];window.Worker=class extends Worker {
        constructor(url,opts) { super(url,opts); this.addEventListener('message',()=>{if(!workers.includes(url))workers.push(url)}); }
      };`});
    await page.send('Page.navigate',{url:base+'/viewer/pdf-viewer.html?src='+encodeURIComponent(origin+name)});
    const result = await until(()=>page.eval(`document.querySelector('#fatal')?.textContent ||
      (document.querySelector('.dst')?.textContent === '译文：Reader test page 1 paragraph 0.' ? document.querySelector('#doc-title').textContent : '')`),
      name,name.startsWith('/slow-') ? 34000 : 12000).catch(async error=>{
        console.log(name,closed.get(name),await page.eval('document.body.innerText.slice(0,500)'));
        throw error;
      });
    assert.ok(started.has(new URL(origin+name).pathname));
    if(typeof expected==='string') assert.equal(result,expected);
    else assert.match(result,expected);
    if (compat) {
      assert.deepEqual(await page.eval(`[before,typeof Promise.withResolvers,workers.map(w=>new URL(w).pathname)]`),
        ['undefined','function',['/viewer/pdf-worker.mjs']]);
    }
    await browser.send('Target.closeTarget',{targetId:page.targetId});
  }
  await view('/100%.pdf','100%.pdf');
  await view('/100%25.pdf','100%.pdf');
  await view('/文档.pdf','文档.pdf');
  await view('/fake.pdf',/不是 PDF/);
  await view('/wrong.pdf',/不是 PDF/);
  await view('/compat.pdf','compat.pdf',true);
  console.log('PDF: names, MIME, missing Promise.withResolvers and dedicated worker passed.');
  for (const [label,patch,expected] of [['warm',{},0],['cache off',{cacheEnabled:false},1],
    ['sanitize off',{outputSanitize:{enabled:false}},1],['miss',{},1]]) {
    await save(patch);
    await view('/cache.pdf','cache.pdf');
    if(label==='miss') await save({providers:[{...settings.providers[0],targetLanguage:'fr'}]});
    const before=calls;
    await view('/cache.pdf','cache.pdf');
    assert.equal(calls-before,expected,label);
    console.log(label,'second open requests:',calls-before);
  }
  // Keep the foreground tab for the real pdf.js render; hidden tabs can
  // suspend requestAnimationFrame. Error paths below need only the network.
  await view('/limit.pdf','limit.pdf');
  await Promise.all([view('/over.pdf',/超过大小上限/),
    ...['/slow-head.pdf','/slow-body.pdf'].map(name=>view(name,/超时/))]);
  for(const name of ['/slow-head.pdf','/slow-body.pdf']) {
    assert.ok(closed.get(name)>=29000 && closed.get(name)<33000, `${name} ${closed.get(name)}`);
  }
  assert.ok(closed.get('/over.pdf')<12000);
  console.log('50 MiB accepted. Over-limit and slow HTTP closed (ms):',Object.fromEntries([...closed].filter(([n])=>/^\/(slow|over)/.test(n))));
} finally {
  server.closeAllConnections();
  server.close();
  await browser?.close();
}
