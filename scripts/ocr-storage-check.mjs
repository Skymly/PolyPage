/** Test-only catalog and loopback-free synthetic pack responses. No changes
 * to dist, the production catalog, or the actual hash verification code. */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { cp, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { openFixtureBrowser } from './chromium-fixture.mjs';
import { openLiveOptions } from './live-settings.mjs';

const temp=await mkdtemp(path.join(tmpdir(),'polypage-pack-test-'));
let browser;
try {
  await cp('dist',temp,{recursive:true});
  const src=await readFile('src/ocr/packs.ts','utf8');
  const bg=path.join(temp,'background.js');
  let code=await readFile(bg,'utf8');
  const ids=['fra','jpn','kor'];
  for(const lang of ids){
    const digest=src.match(new RegExp(`id: '${lang}',[^}]*?sha256: '([0-9a-f]{64})'`))[1];
    assert.ok(code.includes(digest));
    code=code.replace(digest,createHash('sha256').update('test-'+lang).digest('hex'));
  }
  await writeFile(bg,`{
    const originalFetch=fetch, save=chrome.storage.local.set.bind(chrome.storage.local);
    globalThis.fetch=(url,...rest)=>{
      const lang=String(url).match(/\\/([a-z]{3})\\.traineddata$/)?.[1];
      if(lang)return Promise.resolve(new Response((globalThis.bad?'bad-':'test-')+lang));
      return originalFetch(url,...rest);
    };
    chrome.storage.local.set=(data,...rest)=>data.settings && globalThis.failSave
      ? Promise.reject(new Error('fixture write failed')) : save(data,...rest);
  }\n`+code);
  browser=await openFixtureBrowser(temp);
  const opts=await openLiveOptions(browser);
  const sw=await browser.attach((await browser.send('Target.getTargets')).targetInfos.find(t=>t.url===`chrome-extension://${browser.extensionId}/background.js`).targetId);
  const send=m=>opts.eval(`chrome.runtime.sendMessage(${JSON.stringify(m)})`);
  const download=lang=>send({type:'ocr-pack-download',lang});
  const remove=lang=>send({type:'ocr-pack-remove',lang});
  const current=async()=>(await send({type:'get-full-settings'})).settings;
  async function check(expected) {
    const s=await current();
    assert.deepEqual(s.ocrPacks.extraLangs.sort(),expected);
    assert.deepEqual(s.imageTranslate.tessLangs.filter(id=>ids.includes(id)).sort(),expected);
    const read=`new Promise((resolve,reject)=>{
      const r=indexedDB.open('polypage-ocrpacks');
      r.onsuccess=()=>{const db=r.result,tx=db.transaction('packs');const keys=tx.objectStore('packs').getAllKeys();
        tx.oncomplete=()=>{db.close();resolve(keys.result)};tx.onabort=()=>reject(tx.error)};
    })`;
    assert.deepEqual(await opts.eval(read),expected);
    const statuses=await send({type:'ocr-pack-progress'});
    assert.deepEqual(statuses.packs.filter(p=>!p.bundled&&p.status==='ready').map(p=>p.id).sort(),expected);
    await opts.send('Page.reload');
    const end=Date.now()+5000;
    let actual;
    do {
      await sleep(50);
      actual=await opts.eval(`Array.from(document.querySelectorAll('.ocr-pack-row'),row=>row.textContent)`);
      if(actual.length>=6) break;
    } while(Date.now()<end);
    assert.equal(actual.length,6);
    assert.deepEqual(ids.filter(lang=>actual.some(text=>text.includes('('+lang+')')&&text.includes('ready')&&text.includes('删除'))).sort(),expected);
    console.log('files / enabled / Worker languages / Options ready:',expected);
  }
  await sw.eval('globalThis.bad=true');
  assert.match((await download('kor')).error,/hash/i);
  await sw.eval('bad=false');
  assert.ok((await Promise.all(['jpn','fra'].map(download))).every(r=>r.ok));
  await check(['fra','jpn']);
  await sw.eval('globalThis.failSave=true');
  assert.equal((await download('kor')).ok,false);
  assert.equal((await remove('jpn')).ok,false);
  await check(['fra','jpn']);
  await sw.eval('failSave=false');
  assert.equal((await download('kor')).ok,true);
  const baseSettings=await current();
  assert.equal((await remove('jpn')).ok,true);
  const settings=structuredClone(baseSettings);
  settings.imageTranslate.trigger='contextMenu';
  assert.equal((await send({type:'save-settings',settings,baseSettings})).ok,true);
  await check(['fra','kor']);
  // Both packs now have invalid bytes, one with obsolete metadata. The
  // very first recognition must only request the real bundled languages.
  await opts.eval(`new Promise((resolve,reject)=>{
    const r=indexedDB.open('polypage-ocrpacks');
    r.onsuccess=()=>{const db=r.result,tx=db.transaction('packs','readwrite'),store=tx.objectStore('packs');
      for(const id of ['fra','kor']){const q=store.get(id);q.onsuccess=()=>{const p=q.result;
        if(id==='fra')p.sha256='old';else new Uint8Array(p.data)[0]^=1;store.put(p)}}
      tx.oncomplete=()=>{db.close();resolve(true)};tx.onabort=()=>reject(tx.error)};
  })`);
  const s=await current();
  s.cacheEnabled=false;
  s.imageTranslate.enabled=true;
  s.imageTranslate.engine='tesseract-wasm';
  s.providers.forEach(p=>p.enabled=false);
  assert.equal((await send({type:'save-settings',settings:s})).ok,true);
  await sw.eval(`globalThis.languages=[];const send=chrome.runtime.sendMessage.bind(chrome.runtime);
    chrome.runtime.sendMessage=(msg,...rest)=>{if(msg.type==='tesseract-recognize')languages.push(msg.langs);return send(msg,...rest)};void 0`);
  const png=await readFile('scripts/fixtures/hello-world.png');
  for(const requestId of ['first','second']) {
    const res=await send({type:'ocr-request',requestId,url:'data:image/png;base64,'+png.toString('base64')});
    assert.equal(res.ok,true,res.error);
    assert.match(res.segments[0].text,/HELLO WORLD/i);
    assert.equal((await send({type:'ocr-pack-progress'})).packs.filter(p=>!p.bundled && p.status==='ready').length,0);
  }
  assert.deepEqual(await sw.eval('languages'),[['eng','chi_sim'],['eng','chi_sim']]);
  console.log('Invalid packs excluded before first real Worker run; HELLO WORLD twice.');

  // Hold the hash of a verified snapshot until deletion can race the seed.
  // Stop at the worker boundary because this catalog uses synthetic bytes.
  assert.ok((await download('jpn')).ok);
  await sw.eval(`(() => {
    const digest = crypto.subtle.digest.bind(crypto.subtle);
    crypto.subtle.digest = async (algorithm, bytes) => {
      if (bytes.byteLength === 8 && new TextDecoder().decode(bytes) === 'test-jpn') {
        await new Promise(resolve => { globalThis.releaseDigest = resolve; });
      }
      return digest(algorithm, bytes);
    };
    const original = chrome.runtime.sendMessage.bind(chrome.runtime);
    chrome.runtime.sendMessage = (msg, ...args) => msg.type === 'tesseract-recognize'
      ? Promise.resolve({ ok: true, text: 'HELLO WORLD' }) : original(msg, ...args);
  })()`);
  const recognizing = send({type:'ocr-request',requestId:'race',url:'data:image/png;base64,'+png.toString('base64')});
  const end = Date.now() + 5000;
  while (!await sw.eval('!!globalThis.releaseDigest')) {
    assert.ok(Date.now() < end, 'Recognition did not verify the Japanese pack');
    await sleep(25);
  }
  const removal = remove('jpn');
  await Promise.race([removal, sleep(500)]);
  await sw.eval('releaseDigest()');
  const [deleted, read] = await Promise.all([removal, recognizing]);
  assert.ok(deleted.ok, deleted.error);
  assert.ok(read.ok, read.error);
  assert.equal(await opts.eval(`new Promise((resolve, reject) => {
    const r = indexedDB.open('keyval-store');
    r.onsuccess = () => {
      const db = r.result, tx = db.transaction('keyval');
      const file = tx.objectStore('keyval').get('./jpn.traineddata');
      tx.oncomplete = () => { db.close(); resolve(file.result?.byteLength ?? 0); };
      tx.onabort = () => reject(tx.error);
    };
  })`), 0, 'A verification started before deletion must not restore deleted bytes');
  console.log('Concurrent removal cleared the verified snapshot from the Worker cache.');
} finally {
  await browser?.close();
  await rm(temp,{recursive:true,force:true,maxRetries:5,retryDelay:120});
}
