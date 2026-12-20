/**
 * Manual integration check (spec 2.0 §12.3 item 1):
 * real local Ollama model translating through the real .NET gateway.
 * Recorded into docs/history/VALIDATION-2.0.md.
 */
import { spawn } from 'node:child_process';
import { gatewayEnv, ownChild } from './test-isolation.mjs';
import { validStream } from './gateway-checks.mjs';
import { encodeFrame, FrameDecoder } from '../src/shared/nativeFrames.ts';
import { DEFAULT_GATEWAY_EXE as EXE } from './ensure-gateway-publish.mjs';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
const MODEL = process.argv[2] ?? 'qwen3-14b-64k:latest';

const tempDir = await mkdtemp(path.join(tmpdir(), 'polypage-ollama-'));
const configPath = path.join(tempDir, 'gateway.json');
await writeFile(
  configPath,
  JSON.stringify({
    defaultBackend: 'ollama',
    ollama: [
      {
        id: 'ollama',
        name: 'Ollama (local)',
        baseUrl: 'http://localhost:11434',
        model: MODEL,
        apiKey: '',
        timeoutMs: 240000,
      },
    ],
    http: [],
  }),
);

const gateway = spawn(EXE, [], {
  stdio: ['pipe', 'pipe', 'pipe'],
  env: gatewayEnv(tempDir),
});
const decoder = new FrameDecoder();
const owned = ownChild(gateway);
const pending = new Map();
const frames = [];
gateway.stdout.on('data', (chunk) => {
  for (const msg of decoder.push(chunk)) {
    frames.push(msg);
    const waiter = pending.get(msg.id);
    if (waiter) {
      pending.delete(msg.id);
      waiter(msg);
    }
  }
});
let seq = 0;
function rpc(method, params, timeoutMs = 300000) {
  const id = ++seq;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`rpc timeout: ${method}`)), timeoutMs);
    pending.set(id, (msg) => {
      clearTimeout(timer);
      resolve(msg);
    });
    gateway.stdin.write(encodeFrame({ jsonrpc: '2.0', id, method, params }));
  });
}

try {
  console.log(`Model: ${MODEL}`);
  const health = await rpc('health', {});
  console.log('health:', JSON.stringify(health.result));

  const started = Date.now();
  const res = await rpc('translate', {
    texts: ['Open source software has changed the world.', 'Please translate this sentence.'],
    source: 'English',
    target: 'Chinese',
    backend: 'ollama',
  });
  const elapsed = Date.now() - started;
  const translations = res.result?.translations;
  if (res.error || res.jsonrpc !== '2.0' || !Array.isArray(translations) || translations.length !== 2 ||
      translations.some(t=>typeof t!=='string'||!t.trim())) {
    console.log('FAIL translate:', res.error?.code ?? 'invalid translations');
    process.exitCode = 1;
  } else {
    console.log(`translate ok in ${elapsed}ms:`);
    for (const t of res.result.translations) console.log('  -', t);
  }

  // Streaming single text.
  const started2 = Date.now();
  frames.length = 0;
  const stream = await rpc(
    'translate.stream',
    { text: 'Good morning, my friend.', source: 'English', target: 'Chinese', backend: 'ollama' },
  );
  await owned.close(() => gateway.stdin.end());
  if (!validStream(frames, seq)) {
    console.log('FAIL translate.stream:', stream.error?.code ?? 'invalid deltas or translation');
    process.exitCode = 1;
  } else {
    console.log(
      `translate.stream ok in ${Date.now() - started2}ms, ${frames.length - 1} deltas:`,
      JSON.stringify(stream.result?.translation),
    );
  }
} catch (e) {
  console.log('FAIL:', e.message);
  process.exitCode = 1;
} finally {
  await owned.close(() => gateway.stdin.end());
  await rm(tempDir, { recursive: true, force: true });
}
