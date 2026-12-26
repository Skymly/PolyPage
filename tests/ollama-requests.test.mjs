import { spawnSync } from 'node:child_process';
import { expect, it } from 'vitest';

it('rejects missing, reordered and misrouted inputs in the Ollama RPC fixture', () => {
  const run = spawnSync(process.execPath, ['--import', new URL('./fixtures/ollama-rpc.mjs', import.meta.url).href,
    '--input-type=module', '-e', `
      import { spawn } from 'node:child_process';
      import { encodeFrame, FrameDecoder } from './scripts/shared-source.mjs';
      const child = spawn('fixture');
      const decoder = new FrameDecoder();
      const replies = [];
      child.stdout.on('data', chunk => replies.push(...decoder.push(chunk)));
      const params = { backend: 'ollama', source: 'English', target: 'Chinese' };
      const texts = ['Open source software has changed the world.', 'Please translate this sentence.'];
      const text = 'Good morning, my friend.';
      const cases = [
        ['translate', {}], ['translate.stream', {}],
        ['translate', { ...params, texts: [...texts].reverse() }],
        ['translate.stream', { ...params, text, backend: 'other' }],
        ['other', { ...params, text }],
        ['translate', { ...params, texts }],
        ['translate.stream', { ...params, text }],
      ];
      cases.forEach(([method, params], id) =>
        child.stdin.write(encodeFrame({ jsonrpc: '2.0', id, method, params })));
      console.log(JSON.stringify(replies));
    `], { env: { ...process.env, OLLAMA_FIXTURE: 'valid' }, encoding: 'utf8', timeout: 5000 });
  expect(run.status, run.stderr).toBe(0);
  const replies = JSON.parse(run.stdout);
  expect(replies.slice(0, 5).map(r => [r.id, r.error?.code])).toEqual([
    [0, -32602], [1, -32602], [2, -32602], [3, -32007], [4, -32601],
  ]);
  expect(replies.slice(5)).toEqual([
    { jsonrpc: '2.0', id: 5, result: { translations: ['a', 'b'] } },
    { jsonrpc: '2.0', method: 'translate.delta', params: { id: 6, delta: 'final' } },
    { jsonrpc: '2.0', id: 6, result: { translation: 'final' } },
  ]);
});

it('fails a translation response that contains an error member alongside the result', () => {
  const run = spawnSync(process.execPath, ['--import', new URL('./fixtures/ollama-rpc.mjs', import.meta.url).href,
    'scripts/gateway-ollama-check.mjs'], { env: { ...process.env, OLLAMA_FIXTURE: 'translate-both' },
    encoding: 'utf8', timeout: 5000 });
  expect(run.status, run.stderr).toBe(1);
  expect(run.stdout).toContain('FAIL translate:');
});
