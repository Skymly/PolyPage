/** Real Edge worker + IDB + PDF reader. Hold a pull and inject stale / duplicate
 * records. Only the translation replies are synthetic. */
import assert from 'node:assert/strict';
import { openFixtureBrowser } from './chromium-fixture.mjs';
import { openLiveOptions } from './live-settings.mjs';
import { textPdf } from './fixtures/text-pdf.mjs';
import { taskRows, restartBackground, until } from './fixtures/browser-probes.mjs';
import { hashText } from '../src/shared/utils.ts';

const browser = await openFixtureBrowser();
const url = `chrome-extension://${browser.extensionId}/viewer/pdf-viewer.html`;
try {
  const options = await openLiveOptions(browser);
  const page = await browser.page(url);
  await until('viewer ready', () => page.eval('document.readyState==="complete" && !!document.querySelector("#local-file")'));
  const tab = await page.eval('chrome.tabs.getCurrent().then(t=>t.id)');
  const rows = (add = []) => page.eval(`(${taskRows})(${tab},${JSON.stringify(add)})`);
  await page.eval(`(()=>{
    const send=chrome.runtime.sendMessage.bind(chrome.runtime);
    globalThis.requests=[]; globalThis.pushes=[]; globalThis.acks=[];
    chrome.runtime.onMessage.addListener(m=>{
      if(m.type==='viewer:resume-inflight') pushes.push(m.tasks);
    });
    chrome.runtime.sendMessage=(m,done)=>{
      if(m.type==='translate'){
        requests.push(m.items);
        return done({results:{},errors:Object.fromEntries(m.items.map(i=>[i.key,{message:'fixture'}]))});
      }
      if(m.type==='get-inflight'){
        globalThis.pull=()=>send(m,r=>{globalThis.snapshot=r.tasks;globalThis.release=()=>done(r)});
        return;
      }
      if(m.type==='ack-inflight') acks.push(m);
      return send(m,done);
    };
    const input=document.getElementById('local-file'), transfer=new DataTransfer();
    transfer.items.add(new File([Uint8Array.from(atob('${textPdf(1,2).toString('base64')}'),c=>c.charCodeAt(0))],'a.pdf',{type:'application/pdf'}));
    input.files=transfer.files;
    input.dispatchEvent(new Event('change'));
  })()`);
  const [first, second] = await until('two failed paragraphs', () => page.eval(
    `typeof pull==='function' && document.querySelectorAll('.dst.error').length===2 && requests[0]`));
  const row = (item, recordId) => ({
    taskKey: item.key, textHash: hashText(item.cacheScope + item.text), pageUrl: url, recordId,
  });
  const original = row(first, 'original');
  const wrong = { ...row(second, 'wrong'), textHash: 'wrong' };
  await rows([original, wrong]);
  await page.eval('pull()');
  const snapshot = await until('inflight snapshot', () => page.eval('globalThis.snapshot'));
  assert.deepEqual(snapshot.map(r => r.key), [first.key, second.key]);
  const ids = async () => (await rows()).map(r => r.recordId);
  assert.deepEqual(await ids(), ['original', 'wrong'], 'reading must not acknowledge');
  const foreignAck = {type:'ack-inflight',tabId:tab,acceptedTasks:snapshot};
  assert.equal((await options.eval(`chrome.runtime.sendMessage(${JSON.stringify(foreignAck)})`)).ok,false);
  assert.deepEqual(await ids(), ['original', 'wrong'], 'other extension pages cannot acknowledge another tab');
  await rows([{ ...original, recordId: 'added' }]);
  await page.eval('release()');
  await until('partial pull accepted', async () => !(await ids()).includes('original'));
  assert.deepEqual(await ids(), ['wrong', 'added']);
  const [ack] = await page.eval('acks');
  assert.deepEqual(ack.acceptedTasks, [{ key:first.key, textHash:original.textHash, recordId:'original' }]);
  assert.equal((await page.eval(`chrome.runtime.sendMessage(${JSON.stringify(ack)})`)).ok, true);
  assert.deepEqual(await ids(), ['wrong', 'added']);
  await until('one replay finished', () => page.eval(`requests.length===2 && document.querySelectorAll('.dst.error').length===2`));
  assert.deepEqual(await page.eval('requests[1].map(i=>i.key)'), [first.key]);
  console.log('PDF pull: retained both until acceptance, then kept mismatched and concurrent same-key records after duplicate acknowledgment.');

  await rows([row(second, 'second')]);
  await restartBackground(browser, options);
  await until('partial push settled', async () => (await ids()).length < 3);
  assert.deepEqual(await ids(), ['wrong']);
  const [push] = await page.eval('pushes');
  assert.equal(push.length, 3);
  await until('replayed matched paragraphs', () => page.eval('requests.length===3'));
  assert.deepEqual(await page.eval('requests[2].map(i=>i.key).sort()'), [first.key, second.key]);
  await restartBackground(browser, options);
  await until('unaccepted row sent again', () => page.eval('pushes.length===2'));
  assert.deepEqual(await page.eval('pushes[1].map(t=>t.textHash)'), ['wrong']);
  assert.deepEqual(await ids(), ['wrong']);
  assert.equal(await page.eval('requests.length'), 3);
  console.log('PDF push: 3 records, 2 accepted, 1 wrong hash retained through a second worker restart. No extra translations.');
} finally {
  await browser.close();
}
