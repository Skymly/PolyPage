/** Drive production viewer events with real pdf.js. Only translation replies
 * and visibility notifications are controlled to force the race order. */
import assert from 'node:assert/strict';
import { setTimeout as sleep } from 'node:timers/promises';
import { openFixtureBrowser } from './chromium-fixture.mjs';
import { openLiveOptions } from './live-settings.mjs';
import { textPdf } from './fixtures/text-pdf.mjs';
import { hashText } from './shared-source.mjs';

const browser = await openFixtureBrowser();
const root = `chrome-extension://${browser.extensionId}/`;
const bytes = textPdf(6,9).toString('base64');
const until = async (p,expr) => {
  const end = Date.now()+7000;
  do {
    const v = await p.eval(expr);
    if(v) return v;
    await sleep(30);
  } while(Date.now()<end);
  throw Error(expr+': '+JSON.stringify(await p.eval('[trace,document.querySelector("#fatal").textContent]')));
};
async function prepare(data,phase) {
  const pdf = await import('/vendor/pdf.min.mjs');
  pdf.GlobalWorkerOptions.workerSrc=chrome.runtime.getURL('viewer/pdf-worker.mjs');
  const doc=await pdf.getDocument({data:atob(data)}).promise;
  const pagePrototype=Object.getPrototypeOf(await doc.getPage(1));
  const docPrototype=Object.getPrototypeOf(doc);
  await doc.destroy();
  globalThis.trace={render:[],destroy:0,errors:[],batches:[],cancel:0,pull:0};
  const render=pagePrototype.render, destroy=docPrototype.destroy;
  docPrototype.destroy=function(...args){trace.destroy++;return destroy.apply(this,args)};
  pagePrototype.render=function(...args){
    const n=this.pageNumber;
    trace.render.push(n);
    const task=render.apply(this,args);
    task.promise.catch(e=>trace.errors.push(e.message));
    if(phase==='scroll' && n===2 && trace.render.filter(i=>i===2).length===1) {
      task.onContinue=go=>{globalThis.paint=()=>{task.onContinue=null;go()}};
    }
    return task;
  };
  const visibility=[];
  globalThis.IntersectionObserver=class {
    constructor(cb){this.cb=cb}
    observe(target){
      if (target.dataset.page) visibility[target.dataset.page]=value=>this.cb([{target,isIntersecting:value}]);
      else queueMicrotask(()=>this.cb([{target,isIntersecting:true}]));
    }
    disconnect(){}
    unobserve(){}
  };
  globalThis.visible=(...ids)=>ids.forEach(i=>visibility[Math.abs(i)](i>0));
  globalThis.complete=()=>{};
  globalThis.held=[];
  const send=chrome.runtime.sendMessage.bind(chrome.runtime);
  chrome.runtime.sendMessage=(msg,done)=>{
    if(msg.type==='get-viewer-settings') return done({imageTranslate:{},pdfViewer:{
      defaultMode:phase==='mode'?'original':'bilingual',skipHeadersFooters:false,maxConcurrentPages:1}});
    if(msg.type==='get-inflight'){
      trace.pull++;
      if(phase==='hide') globalThis.releasePull=()=>done({tasks:[]});
      else done({tasks:[]});
      return;
    }
    if(msg.type==='cancel-translations'){trace.cancel++;return done({ok:true})}
    if(msg.type!=='translate') return send(msg,done);
    trace.batches.push(msg.items);
    const reply=(fail=false)=>{
      const results={},errors={};
      for(const item of msg.items) {
        if(fail || (phase==='resume' && trace.batches.length<=2 && ['p1-0','p1-1','p1-8'].includes(item.key))) {
          errors[item.key]={message:'fixture failure'};
        } else results[item.key]='译文：'+item.text;
      }
      done({results,errors});
    };
    if (phase==='retry') {
      if (trace.batches.length===1) reply(true);
      else if (trace.batches.length===2) held.push(reply);
      else reply();
    } else if(phase==='mode' || phase==='initial') held.push(reply);
    else if(phase!=='resume' && trace.batches.length===1) globalThis.complete=reply;
    else reply();
  };
  const transfer=new DataTransfer();
  transfer.items.add(new File([Uint8Array.from(atob(data),c=>c.charCodeAt(0))],'fixture.pdf',{type:'application/pdf'}));
  const input=document.getElementById('local-file');
  input.files=transfer.files;
  input.dispatchEvent(new Event('change'));
}
async function open(phase) {
  const p=await browser.page(root+'viewer/pdf-viewer.html');
  await until(p,`document.readyState==='complete' && !!document.getElementById('local-file')`);
  const fourPages = phase==='mode' || phase==='initial';
  const data = fourPages ? textPdf(4,1).toString('base64') : bytes;
  await p.eval(`(${prepare.toString()})('${data}','${phase}')`);
  if (fourPages) {
    await until(p,`trace.pull===1 && !!document.querySelector('[data-page="4"]')`);
    await p.eval('visible(1,2,3,4)');
    await until(p,`document.querySelectorAll('.src').length===4`);
  } else {
    await until(p,`trace.batches.length>0 && trace.pull===1 && !!document.querySelector('[data-page="6"]')`);
  }
  return p;
}

async function releaseFourPages(p, start, fail) {
  for (let i=0;i<4;i++) {
    await until(p,'held.length>0');
    assert.deepEqual(await p.eval('[held.length,trace.batches.length]'),[1,start+i+1]);
    await p.eval(`held.shift()(${fail})`);
  }
  const items=await p.eval(`trace.batches.slice(${start}).flat()`);
  assert.deepEqual(items.map(x=>x.key).sort(),['p1-0','p2-0','p3-0','p4-0']);
  await until(p,fail ? `document.querySelectorAll('.dst.error').length===4` :
    `[...document.querySelectorAll('.dst')].filter(el=>el.textContent.startsWith('译文：')).length===4`);
  assert.equal(await p.eval('held.length'),0);
  return items;
}

try {
  await openLiveOptions(browser);
  const target=(await browser.send('Target.getTargets')).targetInfos.find(t=>t.url===root+'background.js');
  assert.ok(target, 'Options must have started the extension background worker');
  const sw=await browser.attach(target.targetId);
  for (const phase of ['initial','mode']) {
    const p=await open(phase);
    if (phase==='mode') {
      assert.equal(await p.eval('trace.batches.length'),0);
      await p.eval(`const mode=document.querySelector('#mode-select');mode.value='bilingual';mode.dispatchEvent(new Event('change'))`);
    }
    const items=await releaseFourPages(p,0,true);
    if (phase==='mode') {
      await p.eval(`document.querySelector('#retry-btn').click()`);
    } else {
      const tasks=items.map(({key,cacheScope,text})=>({key,textHash:hashText(cacheScope+text)}));
      const reply=await sw.eval(`chrome.runtime.sendMessage({type:'viewer:resume-inflight',tasks:${JSON.stringify(tasks)}})`);
      assert.equal(reply.ok,true);
      assert.deepEqual(reply.acceptedTasks,tasks);
    }
    await releaseFourPages(p,4,false);
    console.log('Four pages, peak 1:', phase==='mode'?'original to bilingual + retry':'initial + resume');
    await browser.send('Target.closeTarget',{targetId:p.targetId});
  }
  for(const key of ['p1-0','p1-8']) {
    const p=await open('resume');
    const initial=await until(p,"trace.batches.length===2 && trace.batches.flat()");
    const tasks=[key,'p1-1','p1-3'].map(k=>{
      const item=initial.find(i=>i.key===k);
      return {key:k,textHash:k==='p1-1'?'wrong':hashText(item.cacheScope+item.text)};
    });
    await p.eval('visible(-1)');
    const response=await sw.eval(`chrome.runtime.sendMessage({type:'viewer:resume-inflight',tasks:${JSON.stringify(tasks)}})`);
    assert.equal(response.ok,true);
    assert.deepEqual(response.acceptedTasks,[tasks[0]]);
    assert.equal(await p.eval('trace.batches.length'),2,'must wait for reentry');
    await p.eval('visible(1,1)');
    await until(p,"trace.batches.length>=3 && document.querySelectorAll('.dst.error').length===2");
    assert.deepEqual(await p.eval('trace.batches.slice(2).flat().map(i=>i.key)'),[key]);
    await browser.send('Target.closeTarget',{targetId:p.targetId});
  }
  console.log('PDF resume: only p1-0 / p1-8 sent on reentry; wrong hash, failures and completed paragraphs excluded.');
  const retry = await open('retry');
  await until(retry, "held.length === 1 && document.querySelectorAll('.dst.error').length === 8");
  await retry.eval("document.querySelector('#retry-btn').click();document.querySelector('#retry-btn').click()");
  assert.equal(await retry.eval('trace.batches.length'), 2);
  await retry.eval('held.shift()()');
  await until(retry, "document.querySelectorAll('.dst:not(.error):not(.pending)').length === 9");
  const firstEight = Array.from({length:8}, (_,i) => 'p1-' + i);
  assert.deepEqual(await retry.eval('trace.batches.map(batch=>batch.map(i=>i.key))'), [firstEight, ['p1-8'], firstEight]);
  await browser.send('Target.closeTarget', {targetId:retry.targetId});
  console.log('PDF retry: 8 failures retried once after the ninth paragraph finished.');

  const stopped = await open('retry');
  await until(stopped, "held.length === 1 && document.querySelectorAll('.dst.error').length === 8");
  await stopped.eval(`document.querySelector('#retry-btn').click();
    const select = document.querySelector('#mode-select');
    select.value = 'original'; select.dispatchEvent(new Event('change')); held.shift()()`);
  await stopped.eval('new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(()=>r(true))))');
  assert.deepEqual(await stopped.eval("[trace.batches.length,document.querySelector('#retry-btn').disabled]"), [2,true]);
  await browser.send('Target.closeTarget', {targetId:stopped.targetId});

  const page=await open('scroll');
  await page.eval('visible(-1,2,3,4)');
  await until(page,"typeof paint==='function'");
  await page.eval('visible(-2,-3,-4,6,2);paint()');
  await until(page,`document.querySelector('[data-page="2"] .src') && document.querySelector('[data-page="6"] .src') && true`);
  await page.eval('complete()');
  await until(page,`document.querySelectorAll('[data-page="6"] .dst:not(.pending)').length===9 &&
    document.querySelectorAll('[data-page="2"] .dst:not(.pending)').length===9`);
  const trace=await page.eval('trace');
  assert.deepEqual(trace.errors,[]);
  assert.equal(trace.render.some(n=>n===3 || n===4),false);
  assert.ok(await page.eval(`document.querySelector('[data-page="2"] canvas').height>300`));
  const items=trace.batches.flat();
  const keys=items.map(x=>x.key);
  assert.equal(new Set(keys).size,keys.length);
  assert.ok(!keys.some(k=>/^p[34]-/.test(k)));
  const expectedKeys = [...firstEight];
  for (const number of [2, 6]) {
    const rows = await page.eval(`Array.from(document.querySelectorAll('[data-page="${number}"] .para'), row => {
      const dst = row.querySelector('.dst');
      return [row.querySelector('.src').textContent, dst.textContent, dst.matches('.pending,.error')];
    })`);
    assert.equal(rows.length, 9);
    for (let i = 0; i < 9; i++) {
      const key = `p${number}-${i}`;
      const text = `Reader test page ${number} paragraph ${i}.`;
      expectedKeys.push(key);
      assert.deepEqual(rows[i], [text, '译文：' + text, false], key);
      assert.equal(items.find(item => item.key === key)?.text, text, key);
    }
  }
  assert.deepEqual(keys.sort(), expectedKeys.sort());
  console.log('PDF scroll: real rendering paused on page 2; renders',trace.render,'unique submissions',keys.length);
  for(const phase of ['hide','normal']) {
    const p=await open(phase);
    await p.eval(`dispatchEvent(new PageTransitionEvent('pagehide'));dispatchEvent(new PageTransitionEvent('pagehide'));
      globalThis.releasePull?.(); complete()`);
    await p.eval('new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(()=>r(true))))');
    assert.deepEqual(await p.eval('[trace.destroy,trace.batches.length,trace.cancel]'),[1,1,1]);
    console.log(phase,'pagehide: 1 destroy, 1 batch, 1 cancellation');
  }
} finally { await browser.close(); }
