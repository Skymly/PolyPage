/** Headed Edge for manual development. Keep the dev profile across launches. */
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { openFixtureBrowser } from './chromium-fixture.mjs';
import { configureLive, openLiveOptions } from './live-settings.mjs';

const manualProfile = process.env.POLYPAGE_EDGE_PROFILE ||
  path.join(process.env.LOCALAPPDATA || '', 'PolyPage', 'edge-dev-profile');
const model = process.env.OLLAMA_MODEL || 'qwen3-14b-64k';
const baseUrl = process.env.OLLAMA_BASE || 'http://127.0.0.1:11434/v1';
const browser = await openFixtureBrowser(fileURLToPath(new URL('../dist/', import.meta.url)), {
  headless: false, manualProfile,
});
try {
  const options = await openLiveOptions(browser);
  const summary = await configureLive(options, 'load-edge-ollama', { model, baseUrl });
  await browser.page('https://en.wikipedia.org/wiki/Translation');
  await browser.send('Target.closeTarget', { targetId: options.targetId });
  console.log(`Edge launched with profile: ${manualProfile}`);
  console.log(`Extension id: ${browser.extensionId}`);
  console.log(`Provider: ${summary.providerName}  model=${model}  ${baseUrl}`);
  console.log('Open the toolbar popup and translate the Wikipedia tab. Close Edge to finish.');
  console.log('Image OCR uses tesseract-wasm (this model is text-only). ASR needs a Whisper endpoint.');
} catch (error) {
  await browser.close();
  throw error;
}
