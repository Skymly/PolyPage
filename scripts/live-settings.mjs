import { SCHEMA_VERSION } from './schema-version.mjs';
import { openFixtureBrowser } from './chromium-fixture.mjs';
import { hasThinkResidue } from './translation-output-check.mjs';
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

const dist = fileURLToPath(new URL('../dist/', import.meta.url));
async function until(label, fn, timeout) {
  const end = Date.now() + timeout;
  do {
    const value = await fn();
    if (value) return value;
    await delay(100);
  } while (Date.now() < end);
  throw new Error(`Timed out: ${label}`);
}

export async function openLiveOptions(browser) {
  const options = await browser.page(`chrome-extension://${browser.extensionId}/options/options.html`);
  await until('Options startup', () => options.eval(`!!document.querySelector('.provider-row') &&
    chrome.storage.local.get("settings").then(x=>!!x.settings)`), 10000);
  return options;
}

/** Send from Options, then force a storage read and check the projected capabilities. */
export async function configureLive(options, script, { model, baseUrl, key = '' }) {
  const manual = script === 'load-edge-ollama';
  const vision = script === 'minimax-live-check';
  if (!manual && !vision && script !== 'ollama-live-check') throw new Error('Unknown live check');
  const id = vision ? 'minimax-live' : 'ollama-local';
  const provider = {
    id, name: vision ? 'MiniMax live' : manual ? `Ollama (${model})` : 'Ollama live',
    type: 'openai-compatible', enabled: true, baseUrl, model, apiKey: vision ? key : '',
    sourceLanguage: manual ? 'auto' : 'English', targetLanguage: '简体中文',
    timeoutMs: 180000, maxTokens: manual ? 4096 : vision ? 512 : 256, temperature: .2,
    systemPrompt: manual ? '' : 'You are a translation engine. Output ONLY the Simplified Chinese translation. No thinking, no explanation.',
    userPromptTemplate: manual ? '' : 'Translate from {{sourceLanguage}} to {{targetLanguage}}:\n\n{{text}}',
    headers: {}, supportsVision: vision,
  };
  const settings = {
    schemaVersion: SCHEMA_VERSION, activeProviderId: id, providers: [provider],
    defaultDisplayMode: 'bilingual', autoTranslate: false, blacklist: [],
    defaultSourceLanguage: 'auto', defaultTargetLanguage: '简体中文',
    cacheEnabled: manual, minTextLength: 6,
    ...(!manual && { translationMemory: { enabled: false, maxEntries: 5000 } }),
    ...((manual || vision) && {
      imageTranslate: { enabled: true, trigger: 'both', engine: vision ? 'llm-vision' : 'tesseract-wasm',
        maxEdgePx: 4096, tessLangs: ['eng', 'chi_sim'] },
    }),
  };
  const ok = await options.eval(`chrome.runtime.sendMessage({ type: "save-settings", settings: ${JSON.stringify(settings)} }).then(r=>r?.ok)`);
  if (ok !== true) throw new Error('save-settings failed');
  const stored = await options.eval(`chrome.runtime.sendMessage({ type: 'get-full-settings' }).then(({settings:s})=>{
    const p=s?.providers.find(p=>p.id===s.activeProviderId);
    return {schemaVersion:s?.schemaVersion,id:p?.id,model:p?.model,baseUrl:p?.baseUrl,vision:p?.supportsVision,engine:s?.imageTranslate?.engine};
  })`);
  if (stored?.schemaVersion !== SCHEMA_VERSION || stored.id !== id || stored.model !== model ||
      stored.baseUrl !== baseUrl || (vision && (stored.vision !== true || stored.engine !== 'llm-vision'))) {
    throw new Error('Active provider, schema, endpoint, model or OCR settings did not persist');
  }
  const summary = await options.eval(`chrome.runtime.sendMessage({ type: 'get-settings-summary' })`);
  if (!summary?.providerConfigured || summary.providerName !== provider.name || (vision && !summary.visionSupported)) {
    throw new Error('Configured live provider does not support the requested operation');
  }
  return summary;
}

export async function checkVision(options, url) {
  const result = await options.eval(`chrome.runtime.sendMessage({
    type:'ocr-request', requestId:'mm-live', url:${JSON.stringify(url)}, naturalWidth:360, naturalHeight:80
  })`, { timeoutMs: 120000 });
  if (!result?.ok || !Array.isArray(result.segments) ||
      !result.segments.some(s => /HELLO/i.test(s?.text)) ||
      !result.segments.every(s => typeof s?.translation === 'string' &&
        /\p{Script=Han}/u.test(s.translation) && !/(?:HELLO|WORLD)/i.test(s.translation) &&
        !hasThinkResidue(s.translation))) {
    throw new Error(`OCR missing recognized text or translation (${result?.kind ?? 'invalid output'})`);
  }
  return result.segments;
}

export async function runLiveCheck(script, config) {
  const vision = script === 'minimax-live-check';
  const png = vision && await readFile(new URL('./fixtures/hello-world.png', import.meta.url));
  const sentence = vision ? 'Open source software changed the world.' : 'The translation memory should reuse this exact sentence.';
  const server = createServer((req, res) => {
    if (vision && req.url === '/hello-world.png') return res.writeHead(200, { 'content-type': 'image/png' }).end(png);
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }).end(
      `<!doctype html><p id="live">${sentence}</p>${vision ? '<img id="photo" src="/hello-world.png" width="360" height="80">' : ''}`);
  });
  let browser;
  try {
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const url = `http://127.0.0.1:${server.address().port}/`;
    browser = await openFixtureBrowser(dist);
    const options = await openLiveOptions(browser);
    const summary = await configureLive(options, script, config);
    const reader = await browser.page(url);
    await until('content script', () => options.eval(`(async()=>{
      const tab=(await chrome.tabs.query({})).find(t=>t.url===${JSON.stringify(url)});
      if(!tab) return false;
      const state=await chrome.tabs.sendMessage(tab.id,{type:"wt:get-state"}).catch(()=>null);
      if(!state?.total) return false;
      return (await chrome.tabs.sendMessage(tab.id,{type:"wt:translate"}))?.ok;
    })()`), 10000);
    const text = await until('final translation', async () => {
      const block = await reader.eval(`document.querySelector('#live + .wt-bilingual-block')?.textContent`);
      if (!block || block.includes('翻译中') || block === '待翻译') return null;
      if (!/[\u4e00-\u9fff]/.test(block) || block.includes('失败') || hasThinkResidue(block)) {
        throw new Error('Invalid live translation');
      }
      return block;
    }, vision ? 90000 : 180000);
    const segments = vision ? await checkVision(options, url + 'hello-world.png') : [];
    return { summary, text, segments };
  } finally {
    server.close();
    server.closeAllConnections();
    await browser?.close();
  }
}
