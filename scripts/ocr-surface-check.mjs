/** Isolated Edge: production menus, real Tesseract v7 boxes, trusted hover,
 * then controlled late replies in the content script's own isolated world. */
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { setTimeout as sleep } from 'node:timers/promises';
import { openFixtureBrowser } from './chromium-fixture.mjs';
import { openLiveOptions } from './live-settings.mjs';

let png;
const server=createServer((req,res)=>{
  if(req.url.endsWith('.png')) res.writeHead(200,{'Content-Type':'image/png'}).end(png);
  else res.writeHead(200,{'Content-Type':'text/html'}).end(
    '<!doctype html><body style="margin:0;height:1800px;padding-top:320px"><img id="sample" width="450" src="/a.png"><img width="240" src="/b.png"></body>');
});
const browser=await openFixtureBrowser();
const until=async(label,fn)=>{
  const end=Date.now()+12000;
  do {const v=await fn();if(v)return v;await sleep(40);}while(Date.now()<end);
  throw Error(label);
};
try {
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  const origin=`http://127.0.0.1:${server.address().port}`;
  const opts=await openLiveOptions(browser);
  const send=m=>opts.eval(`chrome.runtime.sendMessage(${JSON.stringify(m)})`);
  const target=(await browser.send('Target.getTargets')).targetInfos.find(t=>t.url===`chrome-extension://${browser.extensionId}/background.js`);
  const worker=await browser.attach(target.targetId);
  await worker.eval(`globalThis.created=[];const create=chrome.contextMenus.create.bind(chrome.contextMenus);
    chrome.contextMenus.create=(menu,...args)=>{if(menu.contexts.includes('image'))created.push(menu);return create(menu,...args)};void 0`);
  const config=(await send({type:'get-full-settings'})).settings;
  config.cacheEnabled=false;
  config.providers.forEach(p=>{p.enabled=false;p.baseUrl=''});
  config.imageOverlay.enabled=true;
  async function save(trigger,enabled=true,engine='tesseract-wasm'){
    Object.assign(config.imageTranslate,{trigger,enabled,engine});
    await worker.eval('created.length=0');
    assert.equal((await send({type:'save-settings',settings:config})).ok,true);
    const created=await worker.eval('created');
    assert.deepEqual(created.map(m=>m.enabled),!enabled||trigger==='hoverButton'?[]:[engine==='tesseract-wasm']);
  }
  await save('hoverButton');
  png=Buffer.from(await opts.eval(`(()=>{
    const c=document.createElement('canvas'); c.width=900;c.height=260;
    const ctx=c.getContext('2d'); ctx.fillStyle='white';ctx.fillRect(0,0,900,260);
    ctx.fillStyle='black';ctx.font='bold 62px Arial';
    ctx.fillText('HELLO WORLD',68,98);ctx.fillText('SECOND LINE',144,202);
    return c.toDataURL().split(',')[1];
  })()`),'base64');
  const page=await browser.page(origin+'/');
  const resize=(width,height)=>page.send('Emulation.setDeviceMetricsOverride',{width,height,deviceScaleFactor:1,mobile:false});
  await resize(1000,485);
  await until('fixture',()=>page.eval('document.querySelector("img")?.naturalWidth===900'));
  const contextId=await page.contentWorld();
  const iso=expr=>page.eval(expr,{contextId});
  const tab=await opts.eval(`chrome.tabs.query({}).then(t=>t.find(x=>x.url==='${origin}/').id)`);
  const menu=(file='a')=>opts.eval(`chrome.tabs.sendMessage(${tab},{type:'wt:translate-image',url:'${origin}/${file}.png'},{frameId:0})`);
  const mouse=(x,y)=>page.send('Input.dispatchMouseEvent',{type:'mouseMoved',x,y});
  const hover=async()=>{
    await mouse(2,2);await mouse(66,355);
    return until('hover',()=>page.eval(`(()=>{const r=document.querySelector('.wt-img-btn')?.getBoundingClientRect();return r&&[r.x+10,r.y+8]})()`));
  };
  await iso(`globalThis.writes=[];globalThis.responses=[];globalThis.held=[];
    const attach=Element.prototype.attachShadow, send=chrome.runtime.sendMessage.bind(chrome.runtime);
    Element.prototype.attachShadow=function(arg){const s=attach.call(this,arg);if(this.className==='wt-ocr-host')globalThis.panel=s;return s};
    Object.defineProperty(navigator,'clipboard',{value:{writeText:async t=>{writes.push(t);if(globalThis.rejectCopy)throw Error('denied')}}});
    chrome.runtime.sendMessage=(msg,done)=>{
      if(msg.type!=='ocr-request')return send(msg,done);
      if(globalThis.stub){held.push(done);return;}
      return send(msg,r=>{responses.push(r);done(r)});
    };void 0`);
  await menu();
  assert.equal(await page.eval('!!document.querySelector(".wt-ocr-host")'),false);
  const [x,y]=await hover();
  for(const type of ['mousePressed','mouseReleased'])await page.send('Input.dispatchMouseEvent',{type,x,y,button:'left',clickCount:1});
  const result=await until('local OCR',()=>iso('responses[0]'));
  assert.equal(result.ok,true,result.error);
  assert.deepEqual(result.segments.map(s=>s.text),['HELLO WORLD','SECOND LINE']);
  const rects=()=>page.eval(`(()=>{
    const rect=e=>{const {x,y,width,height}=e.getBoundingClientRect();return [x,y,width,height]};
    const host=document.querySelector('.wt-ocr-overlay-host');
    return host && [rect(document.querySelector('img')),rect(host),...[...host.children].map(rect)];
  })()`);
  async function boxes() {
    const [image,host,...blocks]=await until('overlay',rects);
    assert.deepEqual(host,image);
    const [x,y,w,h]=image;
    const expected=result.segments.map(({bbox:b})=>[x+Math.round(b.x0*w/900),y+Math.round(b.y0*h/260),
      Math.round((b.x1-b.x0)*w/900),Math.round(Math.max(14,(b.y1-b.y0)*h/260))]);
    assert.deepEqual(blocks,expected);
  }
  const frames=()=>page.eval('new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(()=>r(true))))');
  await boxes();
  await page.eval('scrollTo(0,160)');await frames();await boxes();
  await page.eval('sample.width=720');await resize(880,485);await frames();await boxes();
  console.log('Tesseract v7 boxes at 50%, scroll, 80% + resize:',result.segments.map(s=>s.bbox));
  await iso('globalThis.stub=true');
  await save('contextMenu');
  await mouse(1,1);await mouse(35,188);
  assert.equal(await page.eval('!!document.querySelector(".wt-img-btn")'),false);
  await menu('b');
  await until('menu',()=>iso('held.length'));
  assert.equal(await page.eval('document.querySelectorAll(".wt-ocr-overlay-host").length'),1);
  await save('both',false);
  await until('cleared',()=>page.eval('!document.querySelector(".wt-img-btn,.wt-ocr-overlay-host,.wt-ocr-host")'));
  await iso(`held.shift()({ok:true,segments:[{text:'late',translation:'old'}]})`);
  await frames();
  assert.equal(await page.eval('!!document.querySelector(".wt-ocr-host,.wt-ocr-overlay-host")'),false);
  await save('both',true,'llm-vision');
  await menu();
  await until('disabled reason',()=>iso(`globalThis.panel?.querySelector('.wt-ocr-error')?.textContent`));
  assert.equal(await iso('held.length'),0);
  await save('both');
  await page.eval('scrollTo(0,0)');await frames();await hover();
  console.log('Menus and hover switched; master switch removed active and pending results; no vision request without capability.');
  const empty=async()=>{
    assert.deepEqual(await iso(`(()=>{const b=panel.querySelector('.wt-ocr-copyall');b.click();return [b.disabled,writes.length]})()`),[true,0]);
  };
  for(const r of [{ok:false,error:'fixture'},{ok:true,segments:[]}]){
    await menu();await until('pending',()=>iso('held.length'));await empty();
    await iso(`held.shift()(${JSON.stringify(r)})`);await empty();
  }
  await menu();await until('28 rows',()=>iso('held.length'));
  await iso(`held.shift()({ok:true,segments:Array.from({length:28},(_,i)=>({text:'line '+i,translation:'译文 '+i}))})`);
  const last=async()=>{
    await frames();
    const result=await iso(`(()=>{
      const p=panel.querySelector('.wt-ocr-panel');p.scrollTop=p.scrollHeight;
      const last=panel.querySelectorAll('.wt-ocr-seg')[27].getBoundingClientRect();
      const buttons=[...panel.querySelectorAll('.wt-ocr-head button')].map(b=>b.getBoundingClientRect());
      return [visualViewport.height,last.bottom,buttons.every(b=>b.y>=0&&b.bottom<=visualViewport.height&&b.right<=visualViewport.width),last.top>=buttons[0].bottom];
    })()`);
    assert.ok(result[1]<=result[0] && result[2] && result[3],JSON.stringify(result));
    return result[1];
  };
  const bottom=await last();
  await resize(460,360);const resized=await last();
  await page.send('Emulation.setPageScaleFactor',{pageScaleFactor:1.25});
  const zoom=await last();
  await iso(`panel.querySelector('.wt-ocr-copyall').click()`);
  assert.deepEqual(await iso('writes'),[Array.from({length:28},(_,i)=>`line ${i} -> 译文 ${i}`).join('\n')]);
  await iso(`globalThis.rejectCopy=true;panel.querySelector('.wt-ocr-copy').click()`);
  assert.match(await iso(`panel.querySelector('.wt-ocr-copy').textContent`),/复制失败/);
  console.log('Copy: 0 writes for loading/error/empty, 28 exact pairs, rejection shown. Last row at',bottom,resized,zoom);
} finally {
  await browser.close();server.closeAllConnections();server.close();
}
