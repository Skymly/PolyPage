/**
 * Gateway contract test (spec 2.0 §12.3):
 * launches the REAL published .NET gateway as a child process and talks to
 * it over genuine Native Messaging stdio frames (32-bit LE length prefix +
 * JSON-RPC 2.0), with an HttpBackend pointing at a local stub API.
 *
 * Usage: node scripts/gateway-contract-test.mjs [path-to-exe]
 */
import { spawn, spawnSync } from 'node:child_process';
import { createServer } from 'node:http';
import { isDeepStrictEqual } from 'node:util';
import { mkdtemp, mkdir, readFile, readdir, writeFile, utimes, rm } from 'node:fs/promises';
import { gatewayEnv, ownChild } from './test-isolation.mjs';
import { fileURLToPath } from 'node:url';
import { encodeFrame, FrameDecoder } from './shared-source.mjs';
import { uploadChecked, validStream } from './gateway-checks.mjs';
import { checkGatewayCancellation } from './gateway-cancellation.mjs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  assertGatewayCommit,
  DEFAULT_GATEWAY_EXE,
  ensurePublishedGateway,
  gitHead,
} from './ensure-gateway-publish.mjs';

const useEdge = process.argv.includes('--edge-audio');
const customExe = process.argv.slice(2).find(a => a !== '--edge-audio');
const EXE = customExe ?? DEFAULT_GATEWAY_EXE;
try {
  if (customExe) {
    assertGatewayCommit(EXE, gitHead());
  } else {
    ensurePublishedGateway(EXE);
  }
} catch (e) {
  console.error(e instanceof Error ? e.message : e);
  process.exit(1);
}

let failures = 0;
function check(name, cond, detail = '') {
  if (cond) console.log(`  PASS  ${name}`);
  else {
    failures++;
    console.log(`  FAIL  ${name}${detail ? ` — ${detail}` : ''}`);
  }
}

/* ------------------------------ frame helpers -------------------------------- */

function malformed(label, input, reason) {
  const r = spawnSync(EXE, [], { env:testEnv, input, timeout:5000 });
  const replies = new FrameDecoder().push(r.stdout);
  check(label, r.status===0 && replies.length===1 && replies[0].id===null &&
    replies[0].error?.code===-32700 && replies[0].error.message.includes(reason));
}

/* ------------------------------- stub backend -------------------------------- */

const recording = useEdge ? await (await import('./edge-recording.mjs')).recordFixture()
  : { bytes: Buffer.from([0x1a, 0x45, 0xdf, 0xa3, 0, 0xff]), mime: 'audio/webm;codecs=opus' };
const postBody = { q: ['Hello gateway', 'Second text'], from: 'English', to: 'Chinese' };
const postAttempts = [];
const tagAttempts = [];
const chatAttempts = [];
const getAttempts = [];
let visionContent;
const uploads = [];
const markers = ['fixtureAuth93','fixtureCustom47','fixtureQuery82'];
const leaked = value => markers.some(token=>value.includes(token.slice(0,-2)));
let echoReceived = false;
let imageCalls = 0;
let onImage;
let streamCalls = 0;
let chatCalls = 0;
let chatReply;
const stub = createServer((req, res) => {
  if (req.url?.startsWith('/echo?')) {
    const echo = [req.headers.authorization, req.headers['x-custom'], req.url].join(' ');
    echoReceived = markers.every(marker=>echo.includes(marker));
    req.resume();
    return res.writeHead(401).end(echo);
  }
  if (['/api/tags', '/denied/api/tags', '/empty/api/tags'].includes(req.url)) {
    const signed = req.headers.authorization === `Bearer ${markers[0]}`;
    tagAttempts.push({ path: req.url, signed });
    if (req.method !== 'GET') return res.writeHead(405).end();
    if (!signed || req.url === '/denied/api/tags') return res.writeHead(401).end();
    if (req.url === '/empty/api/tags') return res.end('{"models":[]}');
    return res.end('{"models":[{"name":"fixture"}]}');
  }
  if (req.url === '/v1/chat/completions') {
    const signed = req.headers.authorization === `Bearer ${markers[0]}`;
    chatAttempts.push(signed);
    if (!signed || req.method !== 'POST') return res.writeHead(401).end();
    let body='';
    req.on('data',chunk=>body+=chunk);
    req.on('end',()=>{
      const data=JSON.parse(body);
      if (data.model !== 'fixture') return res.writeHead(400).end();
      if (data.stream) {
        streamCalls++;
        const scenario = data.messages.at(-1).content.split('\n').at(-1);
        const partial = 'data: {"choices":[{"delta":{"content":"part"}}]}\n\n';
        if (scenario === 'read') {
          return res.writeHead(200, {
            'content-type': 'text/event-stream', 'content-length': Buffer.byteLength(partial) + 100, connection: 'close',
          }).end(partial);
        }
        res.writeHead(200,{'content-type':'text/event-stream'});
        if (scenario === 'error') return res.end(partial + 'data: {"error":{"message":"failed"}}\n\ndata: [DONE]\n\n');
        if (scenario === 'eof') return res.end(partial);
        if (scenario === 'unclosed') return res.end(partial + 'data: [DONE]\r\n');
        for(const content of ['first',' second']) {
          res.write(`data: ${JSON.stringify({choices:[{delta:{content}}]})}\n\n`);
        }
        return res.end('data: [DONE]\n\n');
      }
      if (chatReply !== undefined && typeof data.messages.at(-1).content === 'string') {
        chatCalls++;
        return res.writeHead(200, { 'content-type': 'application/json' }).end(
          JSON.stringify({ choices: [{ message: { content: chatReply }, finish_reason: 'stop' }] }));
      }
      if(!data.messages[0].content?.[1]?.image_url) return res.writeHead(400).end();
      if (visionContent !== undefined) {
        return res.end(JSON.stringify({ choices: [{ message: { content: visionContent } }] }));
      }
      imageCalls++;
      onImage?.();
      // Hold the response until the client cancels.
    });
    return;
  }
  if (req.url === '/v1/audio/transcriptions') {
    const parts = [];
    req.on('data', c => parts.push(c));
    req.on('end', async () => {
      const body = Buffer.concat(parts);
      const form = await new Response(body, { headers: req.headers }).formData().catch(() => null);
      const file = form?.get('file');
      uploads.push({
        valid: req.method === 'POST' && file?.name === 'audio.webm' &&
          !body.toString('latin1').includes('filename*=') &&
          form.get('model') === 'whisper-1' && form.get('response_format') === 'verbose_json' &&
          form.get('language') === 'fr' && recording.bytes.equals(Buffer.from(await file.arrayBuffer())),
        mime: body.toString('latin1').match(/Content-Type: (audio\/[^\r\n]+)/i)?.[1].replaceAll(' ', ''),
      });
      res.writeHead(200, { 'content-type': 'application/json' }).end('{"text":"hello"}');
    });
    return;
  }
  let body = '';
  req.on('data', (c) => (body += c));
  req.on('end', () => {
    if (req.url?.startsWith('/batch-get?')) {
      const valid = req.method === 'GET' && body === '' &&
        req.url === '/batch-get?fixed=1&q=one&q=two%20%26%20three&source=en&target=zh' &&
        req.headers.authorization === `Bearer ${markers[0]}`;
      getAttempts.push(valid);
      if (!valid) return res.writeHead(400).end();
      return res.end(JSON.stringify({ translations: ['一', '二'] }));
    }
    let data;
    try { data = JSON.parse(body); } catch { /* rejected below */ }
    postAttempts.push({ method: req.method, path: req.url, data });
    if (req.url !== '/translate') return res.writeHead(404).end();
    if (req.method !== 'POST') return res.writeHead(405).end();
    if (!/^application\/json(?:;\s*charset=utf-8)?$/i.test(req.headers['content-type'] ?? '') ||
        !isDeepStrictEqual(data, postBody)) return res.writeHead(400).end();
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ data: { translations: data.q.map(t => `[gw] ${t}`) } }));
  });
});
await new Promise((resolve) => stub.listen(0, '127.0.0.1', resolve));
const PORT = stub.address().port;

/* ----------------------------- gateway process ------------------------------- */

const tempDir = await mkdtemp(path.join(tmpdir(), 'polypage-gw-'));
const configPath = path.join(tempDir, 'gateway.json');
const expectedAudio = path.join(tempDir, 'recording.webm');
await writeFile(expectedAudio, recording.bytes);
const cli = fileURLToPath(new URL('./fixtures/whisper-cli.mjs', import.meta.url));
const cliCases = {
  plain: 'plain local transcript', timed: 'First line next line', json: 'compatible transcript',
  empty: -32006, damaged: -32006, unrelated: -32006, diagnostic: -32006, failure: -32005,
};
await writeFile(
  configPath,
  JSON.stringify({
    defaultBackend: 'stub-http',
    ollama: ['vision', 'auto', 'denied', 'empty-list'].map(id => ({
      id, supportsVision: id === 'vision', model: id === 'vision' ? 'fixture' : '', apiKey: markers[0],
      baseUrl: `http://127.0.0.1:${PORT}` + (id === 'denied' ? '/denied' : id === 'empty-list' ? '/empty' : ''),
    })),
    whisper: [
      { id: 'voice', url: `http://127.0.0.1:${PORT}` },
      { id: 'stock', command: `"${path.join(tempDir, 'whisper-cli.exe')}" -f "{input}"` },
      ...Object.keys(cliCases).map(id => ({
        id, model: 'fixture model', commandInputFormats: id === 'plain' ? ['webm', 'mp4'] : undefined,
        command: `"${process.execPath}" "${cli}" "{model}" -f "{input}" "${expectedAudio}" ${id}`,
      })),
    ],
    http: [
      {
        id: 'batch-get', url: `http://127.0.0.1:${PORT}/batch-get?fixed=1`,
        method: 'GET', apiKey: markers[0], responsePath: 'translations',
      },
      {
        id: 'echo', url: `http://127.0.0.1:${PORT}/echo?key=${markers[2]}`,
        apiKey: markers[0], headers: { 'X-Custom':markers[1] }, bodyTemplate:'{"q":{{texts}}}',
      },
      {
        id: 'stub-http',
        name: 'Stub HTTP backend',
        url: `http://127.0.0.1:${PORT}/translate`,
        method: 'POST',
        bodyTemplate: '{ "q": {{texts}}, "from": "{{sourceLanguage}}", "to": "{{targetLanguage}}" }',
        responsePath: 'data.translations',
        apiKey: '',
        headers: {},
        timeoutMs: 5000,
      },
    ],
  }),
);

const userDir = path.join(tempDir, 'fake-user');
const userEnv = gatewayEnv(userDir);
const testEnv = gatewayEnv(tempDir, userEnv);
for (const env of [userEnv, testEnv]) {
  await mkdir(env.POLYPAGE_GATEWAY_LOG_DIR, { recursive: true });
  const old = path.join(env.POLYPAGE_GATEWAY_LOG_DIR, 'gateway-old.log');
  await writeFile(old, 'old');
  await utimes(old, new Date(0), new Date(Date.now() - 8 * 86400000));
}
await writeFile(userEnv.POLYPAGE_GATEWAY_CONFIG, 'untouched');
const configBefore = await readFile(configPath, 'utf8');
const gateway = spawn(EXE, [], {
  stdio: ['pipe', 'pipe', 'pipe'],
  env: testEnv,
});
const ownedGateway = ownChild(gateway);
gateway.stdin.on('error', (err) => {
  stderrTail = `${stderrTail}\nstdin: ${err.message}`;
});

const decoder = new FrameDecoder();
const pending = new Map();
const frames = [];
gateway.stdout.on('data', (chunk) => {
  for (const msg of decoder.push(chunk)) {
    frames.push(msg);
    if (msg.method) {
      continue;
    }
    const waiter = pending.get(msg.id);
    if (waiter) {
      pending.delete(msg.id);
      waiter(msg);
    }
  }
});
let stderrTail = '';
gateway.stderr.on('data', (chunk) => {
  stderrTail = (stderrTail + chunk.toString()).slice(-2000);
});

let seq = 0;
function rpc(method, params, timeoutMs = 15000) {
  const id = ++seq;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      pending.delete(id);
      reject(new Error(`rpc timeout: ${method}`));
    }, timeoutMs);
    pending.set(id, (msg) => {
      clearTimeout(timer);
      resolve(msg);
    });
    try {
      const frame = encodeFrame({ jsonrpc: '2.0', id, method, params });
      gateway.stdin.write(frame);
    } catch (e) {
      clearTimeout(timer);
      pending.delete(id);
      reject(e);
    }
  });
}

try {
  const protection = gatewayEnv(path.join(tempDir, 'bad-config'));
  await mkdir(protection.POLYPAGE_GATEWAY_LOG_DIR, { recursive: true });
  for (const entry of [{ apiKey: '$enc:bad!' }, { apiKey: 'fixture', headers: { Token: '$enc:AAAA' } }]) {
    const raw = JSON.stringify({ http: [entry] });
    await writeFile(protection.POLYPAGE_GATEWAY_CONFIG, raw);
    const result = spawnSync(EXE, ['--protect-config'], { env: protection, timeout: 5000 });
    check('protect rejects unreadable ' + (entry.headers ? 'header' : 'key') + ' without rewriting',
      result.status === 1 && !result.stderr.includes('fixture') &&
      await readFile(protection.POLYPAGE_GATEWAY_CONFIG, 'utf8') === raw);
  }

  // 1. ping
  const ping = await rpc('ping', {});
  check('ping returns protocol version', ping.result?.protocol === 2, JSON.stringify(ping));
  check('ping reports gateway version', typeof ping.result?.version === 'string', JSON.stringify(ping));
  const runtime = ping.result?.runtime;
  check(`published .NET runtime ${runtime}`, /^10\.0\.\d+$/.test(runtime) && Number(runtime.split('.')[2]) >= 16);
  for (const size of [1048575,1048576]) {
    const empty = {jsonrpc:'2.0', id:seq+1,method:'ping',params:{pad:''}};
    const reply=await rpc('ping',{pad:'x'.repeat(size-Buffer.byteLength(JSON.stringify(empty)))});
    check(`accepts ${size} payload bytes plus prefix`,reply.result?.protocol===2);
  }
  const oversized = Buffer.alloc(1048577 + 4,0x20);
  oversized.writeUInt32LE(1048577);
  malformed('complete oversized frame',oversized,'帧长度');
  malformed('incomplete prefix',Buffer.from([3,0,0]),'帧头');
  malformed('incomplete payload',Buffer.from([3,0,0,0,123]),'正文');
  malformed('bad JSON',Buffer.from([1,0,0,0,123]),'JSON');

  const invalidParams = spawnSync(EXE, [], {
    env: testEnv, timeout: 5000, input: encodeFrame({ jsonrpc: '2.0', id: 1, method: 'ping', params: 1 }),
  });
  const invalidReplies = new FrameDecoder().push(invalidParams.stdout);
  check('scalar params rejected before dispatch', invalidParams.status === 0 && invalidReplies.length === 1 &&
    invalidReplies[0].id === null && invalidReplies[0].error?.code === -32600 && !('result' in invalidReplies[0]));
  check('params may be omitted for ping', (await rpc('ping')).result?.protocol === 2);

  // 2. capabilities
  const caps = await rpc('capabilities', {});
  check(
    'capabilities lists stub backend',
    Array.isArray(caps.result?.backends) && caps.result.backends.includes('stub-http'),
    JSON.stringify(caps.result),
  );

  // 3. translate via HttpBackend -> stub API
  const translate = await rpc('translate', {
    texts: ['Hello gateway', 'Second text'],
    source: 'English',
    target: 'Chinese',
    backend: 'stub-http',
  });
  check(
    'translate routes through backend',
    JSON.stringify(translate.result?.translations) === JSON.stringify(['[gw] Hello gateway', '[gw] Second text']),
    JSON.stringify(translate),
  );
  check('stub received exactly one POST /translate with both texts and correct direction',
    isDeepStrictEqual(postAttempts, [{ method: 'POST', path: '/translate', data: postBody }]));
  for (const [label, method, route, payload, status] of [
    ['wrong path', 'POST', '/wrong', postBody, 404],
    ['wrong method', 'PATCH', '/translate', postBody, 405],
    ['reversed direction', 'POST', '/translate', { ...postBody, from: 'Chinese', to: 'English' }, 400],
    ['repeated text', 'POST', '/translate', { ...postBody, q: Array(2).fill('Hello gateway') }, 400],
    ['missing source', 'POST', '/translate', { q: postBody.q, to: 'Chinese' }, 400],
  ]) {
    const response = await fetch(`http://127.0.0.1:${PORT}${route}`, {
      method, headers: { 'content-type': 'application/json' }, body: JSON.stringify(payload),
    });
    check(`stub rejects ${label}`, response.status === status);
    await response.body?.cancel();
  }
  const batchGet = await rpc('translate', { backend: 'batch-get', texts: ['one', 'two & three'], source: 'en', target: 'zh' });
  check('GET without a body template preserves query, repeated q, direction and authorization',
    isDeepStrictEqual(getAttempts, [true]) && isDeepStrictEqual(batchGet.result?.translations, ['一', '二']));

  // 4. backends.list + health
  const list = await rpc('backends.list', {});
  check('backends.list returns metadata', list.result?.backends?.some(b=>b.id==='stub-http' && b.kind==='http'), JSON.stringify(list.result));
  const health = await rpc('health', {});
  const healthRows=health.result?.backends ?? [];
  check('health distinguishes verified and configured', healthRows.find(b=>b.id==='vision')?.ok===true &&
    ['stub-http','echo','voice','plain'].every(id=>healthRows.some(b=>b.id===id && b.ok===false && b.detail.includes('未探测'))));
  check('health authenticates model discovery and distinguishes denied vs empty',
    isDeepStrictEqual(tagAttempts.map(a => a.path), ['/api/tags', '/api/tags', '/denied/api/tags', '/empty/api/tags']) &&
    tagAttempts.every(a => a.signed) && healthRows.some(b => b.id === 'auto' && b.ok === true) &&
    healthRows.some(b => b.id === 'denied' && b.ok === false && b.detail.includes('HTTP 401')) &&
    healthRows.some(b => b.id === 'empty-list' && b.ok === false && b.detail.includes('模型列表为空')));
  chatReply = '["yes"]';
  for (const [backend, error] of [['auto', null], ['vision', null], ['denied', -32003], ['empty-list', -32007]]) {
    const before = chatAttempts.length;
    const tags = tagAttempts.length;
    const reply = await rpc('translate', { backend, texts: ['test'] });
    check(`model selection and authentication: ${backend}`,
      tagAttempts.length === tags + (backend === 'vision' ? 0 : 1) && tagAttempts.every(a => a.signed) &&
      chatAttempts.length === before + (error ? 0 : 1) && chatAttempts.every(Boolean) &&
      (error ? reply.error?.code === error : reply.result?.translations?.[0] === 'yes'));
  }
  for (const count of [1, 2]) {
    chatReply = JSON.stringify(Array(count).fill('x'.repeat(1048576 / count)));
    const reply = await rpc('translate', { backend: 'vision', texts: Array(count).fill('tiny') });
    const diagnostic = reply.error?.data;
    check(`oversize response for ${count} item(s) gives split guidance`,
      reply.error?.code === -32007 && diagnostic?.kind === 'response_too_large' &&
      diagnostic.maxBytes === 1048576 && diagnostic.actualBytes > 1048576 && diagnostic.canSplit === (count > 1));
  }
  chatReply = undefined;
  visionContent = 'not JSON';
  const badVision = await rpc('translate.image', { backend: 'vision', dataUrl: 'data:image/png;base64,AQID' });
  check('vision maps malformed inner content to invalid_response', badVision.error?.code === -32006);
  visionContent = undefined;
  const denied=await rpc('translate',{texts:['test'],backend:'echo'});
  check('auth error retains HTTP status and redacts reflected credentials',echoReceived &&
    denied.error?.code===-32003 && denied.error.message.includes('HTTP 401') && !leaked(JSON.stringify([denied,health])));
  const start=frames.length;
  const stream=await rpc('translate.stream',{text:'hello',backend:'vision'});
  await rpc('ping',{});
  check('ordered stream deltas and unique terminal frame',streamCalls===1 && validStream(frames.slice(start,-1),stream.id,['first',' second']));
  for (const scenario of ['error', 'eof', 'unclosed', 'read']) {
    const offset = frames.length;
    const calls = streamCalls;
    const terminal = await rpc('translate.stream', { text: scenario, backend: 'vision' });
    const next = await rpc('ping', {});
    const [delta, end] = frames.slice(offset);
    check(`Ollama stream ${scenario}: one delta, one error, no replay`,
      streamCalls === calls + 1 && frames.length === offset + 3 && next.result?.protocol === 2 &&
      delta?.jsonrpc === '2.0' && delta.method === 'translate.delta' && !('id' in delta) &&
      delta.params?.id === terminal.id && delta.params?.delta === 'part' && end === terminal &&
      end.jsonrpc === '2.0' && !('result' in end) && end.error?.code === (scenario === 'read' ? -32001 : -32006),
      `code=${terminal.error?.code}, calls=${streamCalls - calls}, frames=${frames.length - offset - 1}`);
  }
  const draft = '<think>\n```json\n["draft one","draft two"]\n```\n</think>';
  const seven = ['一', '二', '保留 ```js\nexample()\n``` 代码', '四', '五', '六', '七'];
  for (const [label, count, content, expected, calls] of [
    ['single array', 1, '["正式"]', ['正式'], 1],
    ['plain', 1, 'plain translation', ['plain translation'], 1],
    ['wrong count', 1, '["一","二"]', null, 2],
    ['draft and answer', 2, draft + '\n["正式一","正式二"]', ['正式一', '正式二'], 1],
    ['draft only', 2, draft, null, 2],
    ['unclosed draft', 1, '<think>["unfinished draft"]', null, 2],
    ['inner fences', 7, JSON.stringify(seven), seven, 1],
    ['outer and inner fences', 7, '```json\n' + JSON.stringify(seven) + '\n```', seven, 1],
    ['damaged array', 7, JSON.stringify(seven).slice(0, -1), null, 1],
  ]) {
    chatReply = content;
    const before = chatCalls;
    const texts = Array.from({ length: count }, (_, i) => `Source sentence ${i + 1}`);
    const reply = await rpc('translate', { texts, backend: 'vision' });
    check(`Ollama ${label}`, chatCalls === before + calls && (expected
      ? !reply.error && JSON.stringify(reply.result?.translations) === JSON.stringify(expected)
      : !reply.result && reply.error?.code === -32006),
      `code=${reply.error?.code}, calls=${chatCalls - before}`);
  }
  chatReply = undefined;
  await checkGatewayCancellation(EXE,testEnv,{
    calls:()=>imageCalls, next:fn=>{onImage=fn;},
  });
  check('cancel before and after image dispatch, five rounds each',imageCalls===5);

  // 5. batch limit error (config error asking extension to pre-split)
  const big = await rpc('translate', {
    texts: Array.from({ length: 60 }, (_, i) => `t${i}`),
    source: 'en',
    target: 'zh',
    backend: 'stub-http',
  });
  check('oversized batch rejected with config error', big.error?.code === -32007, JSON.stringify(big.error));

  // 6. unknown method
  const unknown = await rpc('no.such', {});
  check('unknown method -> -32601', unknown.error?.code === -32601, JSON.stringify(unknown.error));

  const dataUrl = 'data:image/png;base64,AQID';
  const image = await rpc('translate.image', { dataUrl, source: 'en', target: 'zh', backend: 'stub-http' });
  check(
    'translate.image on HttpBackend is config (unsupported)',
    image.error?.code === -32007,
    JSON.stringify(image),
  );

  const crypto = await import('node:crypto');
  const blob = Buffer.alloc(1024 * 1024 + 64, 7);
  const sendChunk = async chunk => ({id:seq+1,reply:await rpc('binary.chunk',chunk)});
  for (const [index, total] of [[4294967296, 1], [0, 4294967297], [0, 1.5], [0, 1e40], [-1, 1], [1, 1]]) {
    const reply = await rpc('binary.chunk', { transferId: 'contract-big', index, total, data: 'AQID' });
    check(`invalid chunk ${index}/${total} leaves transfer available`, reply.error?.code === -32602);
  }
  await uploadChecked(blob,'application/octet-stream','contract-big',sendChunk);
  check('each of three chunks acknowledged with matching id, progress, size and sha256',true);
  async function transcribe(backend, mime) {
    const transferId = crypto.randomUUID();
    await uploadChecked(recording.bytes,mime,transferId,sendChunk);
    return rpc('transcribe', { transferId, backend, languageHint: 'fr' });
  }
  for (const mime of [recording.mime, 'audio/webm', 'audio/webm\r\nbad', 'text/plain']) {
    const before = uploads.length;
    const reply = await transcribe('voice', mime);
    const valid = mime === recording.mime || mime === 'audio/webm';
    check(`Whisper HTTP ${JSON.stringify(mime)}`, valid
      ? reply.result?.text === 'hello' && uploads.length === before + 1 && uploads.at(-1).valid && uploads.at(-1).mime === mime
      : reply.error?.code === -32007 && /MIME/.test(reply.error.message) && uploads.length === before,
      `code=${reply.error?.code}, calls=${uploads.length - before}`);
  }
  for (const [backend, expected] of [
    ['stock', ['flac', 'mp3', 'ogg', 'wav']], ['plain', ['webm', 'mp4']], ['timed', undefined], ['voice', undefined],
  ]) {
    const reply = await rpc('capabilities', { backend });
    check(`Whisper input format declaration: ${backend}`, reply.result?.supportsAsr === true &&
      reply.result.supportsText === false && isDeepStrictEqual(reply.result.asrInputFormats, expected));
  }
  for (const mime of ['audio/webm;codecs=opus', 'audio/mp4']) {
    const reply = await transcribe('stock', mime);
    check(`stock Whisper rejects ${mime} before child launch`,
      reply.error?.code === -32007 && reply.error.message.includes('commandInputFormats'));
  }
  for (const [mode, expected] of Object.entries(cliCases)) {
    const reply = await transcribe(mode, recording.mime);
    check(`Whisper CLI ${mode}`, typeof expected === 'number'
      ? reply.error?.code === expected && !reply.error.message.includes('fixture diagnostic')
      : reply.result?.text === expected && (mode !== 'timed' ||
        (reply.result.segments?.length === 2 && reply.result.segments[1].start === 1.12 && reply.result.segments[1].end === 2)),
      `code=${reply.error?.code}`);
  }
  check('all terminal replies have exactly one result or error member', frames.filter(f => !f.method).every(f =>
    f.jsonrpc === '2.0' && Object.hasOwn(f, 'id') && Object.hasOwn(f, 'result') !== Object.hasOwn(f, 'error') &&
    (!Object.hasOwn(f, 'error') || Number.isInteger(f.error?.code))));
} catch (e) {
  failures++;
  console.log(`  FAIL  contract test crashed — ${e.message}`);
  if (stderrTail) console.log(stderrTail);
} finally {
  await ownedGateway.close(() => gateway.stdin.end());
  stub.closeAllConnections();
  stub.close();
  const logs = await readdir(testEnv.POLYPAGE_GATEWAY_LOG_DIR);
  const records=(await Promise.all(logs.map(name=>readFile(path.join(testEnv.POLYPAGE_GATEWAY_LOG_DIR,name),'utf8')))).join('');
  check('gateway logs and stderr contain no reflected credentials',records.includes('HTTP 401') &&
    records.includes('-32003') && !leaked(records+stderrTail));
  check('isolated rolling log', !logs.includes('gateway-old.log') && logs.some(name => /^gateway-\d{8}\.log$/.test(name)));
  check('existing configs and user log intact',
    (await readFile(configPath, 'utf8')) === configBefore &&
    (await readFile(userEnv.POLYPAGE_GATEWAY_CONFIG, 'utf8')) === 'untouched' &&
    (await readFile(path.join(userEnv.POLYPAGE_GATEWAY_LOG_DIR, 'gateway-old.log'), 'utf8')) === 'old');
  await rm(tempDir, { recursive: true, force: true });
}

console.log(failures === 0 ? 'GATEWAY CONTRACT: ALL PASSED' : `GATEWAY CONTRACT: ${failures} FAILURE(S)`);
process.exit(failures === 0 ? 0 : 1);
