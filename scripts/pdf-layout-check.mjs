/** Offline production reader in a new Edge profile. The Firefox driver uses
 * the same file and source-link checks with --offline-pdf. */
import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import { openFixtureBrowser } from './chromium-fixture.mjs';
import { openLiveOptions } from './live-settings.mjs';
import { layoutPdf, textPdf } from './fixtures/text-pdf.mjs';
import { inspectLayout } from './pdf-layout-probe.mjs';

const browser = await openFixtureBrowser();
async function reader() {
  const page = await browser.page(`chrome-extension://${browser.extensionId}/viewer/pdf-viewer.html`);
  const end = Date.now()+6000;
  while (Date.now()<end) {
    if (await page.eval(`document.readyState==='complete' && !!document.querySelector('#local-file')`)) return page;
    await delay(25);
  }
  throw Error('Reader not ready');
}

// Check the negative control with the same vendor file and worker.
async function withoutCMap(bytes) {
  const pdf = await import('/vendor/pdf.min.mjs');
  pdf.GlobalWorkerOptions.workerSrc = chrome.runtime.getURL('viewer/pdf-worker.mjs');
  const doc = await pdf.getDocument({data:atob(bytes)}).promise;
  try {
    return (await (await doc.getPage(4)).getTextContent()).items.map(i=>i.str).join('');
  } finally { await doc.destroy(); }
}

async function inspectScan(bytes, engine, vision, enabled) {
  const settings = {
    activeProviderId:'scan', pdfViewer:{scannedPageOcr:true},
    imageTranslate:{engine,enabled,maxEdgePx:512},
    providers:[{id:'scan',name:'Fixture',type:'openai-compatible',enabled:true,
      baseUrl:'http://127.0.0.1:1/v1', model:'fixture', supportsVision:vision}],
  };
  const send = chrome.runtime.sendMessage.bind(chrome.runtime);
  if (!(await send({type:'save-settings',settings})).ok) throw Error('Failed to select scan engine');
  const projection = await send({type:'get-viewer-settings'});
  let attempts = 0, prompts = 0;
  window.confirm = () => { prompts++; return false; };
  chrome.runtime.sendMessage = (msg,done) => {
    if (msg.type !== 'ocr-request') return send(msg,done);
    if (!msg.url.startsWith('data:image/png;base64,')) throw Error('Expected a page image');
    // Twenty unsuccessful attempts must not consume the 20-page recognition budget.
    const segments = ++attempts <= 20 ? [] : [{text:'Read again',translation:'重试成功'}];
    done({ok:true,segments});
  };
  const transfer = new DataTransfer();
  transfer.items.add(new File([Uint8Array.from(atob(bytes),c=>c.charCodeAt(0))], 'empty.pdf', {type:'application/pdf'}));
  const input = document.querySelector('#local-file');
  input.files = transfer.files;
  input.dispatchEvent(new Event('change'));
  const end = Date.now()+6000;
  while (!document.querySelector('.scanned-hint')) {
    if (Date.now() >= end) throw Error('Missing scan hint');
    await new Promise(resolve=>setTimeout(resolve,20));
  }
  const hint = document.querySelector('.scanned-hint');
  const button = hint.querySelector('.ocr-page-btn');
  const available = projection.imageTranslate.ocrAvailable;
  if (available !== !!button) throw Error('Viewer disagrees with engine capability');
  if (!button) return {available,attempts,reason:hint.textContent};
  for (let i=0; i<21; i++) {
    button.click();
    await new Promise(resolve=>setTimeout(resolve,0));
    if (attempts !== i+1 || prompts) throw Error(`Unexpected attempts=${attempts}, prompts=${prompts}`);
    if (i<20 && (!button.isConnected || button.disabled || !hint.textContent.includes('未发现文字') ||
      !document.querySelector('#progress').textContent.includes('扫描页 1') || document.querySelector('.para'))) {
      throw Error('An empty response removed retry or was counted as text');
    }
  }
  if (hint.isConnected || document.querySelectorAll('.para').length!==1 ||
      document.querySelector('.dst')?.textContent!=='重试成功' ||
      !document.querySelector('#progress').textContent.includes('已译 1/1')) throw Error('Failed to replace scan after retry');
  return {available,attempts,prompts};
}

try {
  await openLiveOptions(browser);
  const p = await reader();
  const bytes = layoutPdf().toString('base64');
  assert.equal(await p.eval(`(${withoutCMap})('${bytes}')`),'');
  const layout = await p.eval(`(${inspectLayout})('${bytes}')`);
  console.log('CMap missing: empty. Packaged reader:', JSON.stringify(layout));
  await browser.send('Target.closeTarget',{targetId:p.targetId});
  for (const args of [['llm-vision',false,true],['llm-vision',true,true],
    ['tesseract-wasm',false,true],['tesseract-wasm',false,false]]) {
    const page = await reader();
    const data = [textPdf(1,0).toString('base64'),...args];
    const result = await page.eval(`(${inspectScan})(...${JSON.stringify(data)})`);
    if (args[2] && (args[1] || args[0]==='tesseract-wasm')) {
      assert.deepEqual(result,{available:true,attempts:21,prompts:0});
    } else {
      assert.equal(result.available,false);
      assert.equal(result.attempts,0);
      assert.match(result.reason,args[2] ? /不支持视觉识别/ : /图片识别已在设置中关闭/);
    }
    console.log('Scan',args,result);
    await browser.send('Target.closeTarget',{targetId:page.targetId});
  }
} finally { await browser.close(); }
