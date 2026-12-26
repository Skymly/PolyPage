/** Run only with an explicitly configured MiniMax account; tests supply a loopback fixture. */
import { runLiveCheck } from './live-settings.mjs';

const key = process.env.MiniMax || process.env.MINIMAX;
if (!key) {
  console.error('MiniMax env var is empty.');
  process.exitCode = 2;
} else {
  const { text, segments } = await runLiveCheck('minimax-live-check', {
    model: process.env.MINIMAX_MODEL || 'MiniMax-M3',
    baseUrl: process.env.MINIMAX_BASE || 'https://api.minimax.chat/v1', key,
  });
  console.log('LIVE_TEXT=' + JSON.stringify(text).slice(0, 400));
  console.log('LIVE_OCR=' + JSON.stringify(segments).slice(0, 600));
  console.log('MINIMAX LIVE CHECK PASSED');
}
