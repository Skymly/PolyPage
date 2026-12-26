/** Headless Edge + dist/ + local Ollama live translation check. */
import { runLiveCheck } from './live-settings.mjs';

const { text } = await runLiveCheck('ollama-live-check', {
  model: process.env.OLLAMA_MODEL || 'qwen3-14b-64k',
  baseUrl: process.env.OLLAMA_BASE || 'http://127.0.0.1:11434/v1',
});
console.log('LIVE_TEXT=' + JSON.stringify(text).slice(0, 800));
console.log('OLLAMA LIVE CHECK PASSED');
