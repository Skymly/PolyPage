import { createServer } from 'node:http';
import { afterEach, expect, it, vi } from 'vitest';
import { defaultProvider } from '../src/shared/constants';
import { OpenAICompatibleProvider, parseTranscriptionResponse } from '../src/providers/openai-compatible';
import { listProviderModels } from '../src/providers/modelCatalog';
import { providerBatchBudget } from '../src/providers/batch-limits';
import { DeepLProvider } from '../src/providers/deepl';

const ctx = { sourceLanguage: 'English', targetLanguage: 'French', documentContext: { title: 'Guide', section: 'A' } };
const signal = new AbortController().signal;
const config = { ...defaultProvider(), apiKey: 'fixture', systemPrompt: '{{documentTitle}}/{{section}}', userPromptTemplate: '' };
afterEach(() => vi.unstubAllGlobals());

it('keeps the route, query, auth and literal template variables across all compatible operations', async () => {
  const calls = [];
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = Buffer.concat(chunks).toString();
    calls.push({ url: req.url, method: req.method, auth: req.headers.authorization, body });
    res.setHeader('Content-Type', 'application/json');
    if (req.method === 'GET') return res.end(JSON.stringify({ data: [{ id: 'model' }] }));
    if (req.headers['content-type']?.startsWith('multipart/')) return res.end('{"text":"sample"}');
    if (JSON.parse(body).stream) {
      res.setHeader('Content-Type', 'text/event-stream');
      return res.end('data: {"choices":[{"delta":{"content":"ok"}}]}\n\ndata: [DONE]\n\n');
    }
    res.end(JSON.stringify({ choices: [{ message: { content: '["un","deux"]' } }] }));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  try {
    const settings = { ...config, baseUrl: 'http://127.0.0.1:' + server.address().port + '/api/v1/?v=1#frag',
      headers: { authorization: 'Token custom' }, supportsStreaming: true, supportsAsr: true, supportsVision: true };
    const p = new OpenAICompatibleProvider(settings);
    await listProviderModels(settings);
    const src = ['{{targetLanguage}}', '{{texts}}'];
    expect(await p.translateTexts(src, ctx, signal)).toEqual(['un', 'deux']);
    await p.translateStream('item', ctx, () => {}, signal);
    await p.translateImage('data:image/png;base64,AA==', ctx, signal);
    await p.transcribe({ mime: 'audio/webm', bytes: new Uint8Array([1]) }, ctx, signal);
    expect.soft(calls.map(c => c.url)).toEqual(['models', 'chat/completions', 'chat/completions',
      'chat/completions', 'audio/transcriptions'].map(path => '/api/v1/' + path + '?v=1'));
    expect(calls.map(c => c.method)).toEqual(['GET', 'POST', 'POST', 'POST', 'POST']);
    expect.soft(calls.map(c => c.auth)).toEqual(Array(5).fill('Token custom'));
    const { messages } = JSON.parse(calls[1].body);
    expect.soft(messages[0].content).toBe('Guide/A');
    expect.soft(messages[1].content).toContain('1) {{targetLanguage}}\n2) {{texts}}');
    expect(messages[1].content.match(/1\) /g)).toHaveLength(1);
  } finally {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  }
});

it('pages on the same model endpoint with opaque cursors, deduplicates and rejects loops', async () => {
  const page = { data: [{ id: 'a' }], has_more: true, last_id: 'a/b ?' };
  const mock = vi.fn().mockResolvedValueOnce(Response.json(page))
    .mockResolvedValueOnce(Response.json({ data: [{ id: 'b' }, { id: 'a' }], has_more: false }))
    .mockImplementation(async () => Response.json(page));
  vi.stubGlobal('fetch', mock);
  const cfg = { ...config, baseUrl: 'https://fixture.invalid/v1?v=1' };
  expect((await listProviderModels(cfg)).map(m => m.id)).toEqual(['a', 'b']);
  expect(mock.mock.calls[1][0]).toBe('https://fixture.invalid/v1/models?v=1&after=a%2Fb+%3F');
  await expect(listProviderModels(cfg)).rejects.toMatchObject({kind:'invalid_response'});
  expect(mock).toHaveBeenCalledTimes(4);
});

it.each([['12','text/plain'], ['[Music] hi','text/plain; charset=utf-8'], ['42',null]])(
  'preserves plain transcription %s', (text, type) => expect(parseTranscriptionResponse(text,type)).toEqual({text}));
it.each([['<html>login</html>', 'text/html'], ['<html>login</html>', null], ['12', 'application/json'],
  ['{"text":"broken"', null], ['hello','application/octet-stream']])(
  'rejects non-transcription %s %s', (text, type) => expect(() => parseTranscriptionResponse(text,type))
    .toThrow(expect.objectContaining({kind:'invalid_response'})));

it.each([
  ['api.minimax.io','MiniMax-M4',undefined], ['api-us.minimax.io','MiniMax-M4-Highspeed','xhigh'],
  ['api.minimax.chat','MiniMax-M4','medium'], ['api.moonshot.cn','kimi-k3.1-pro','high'],
  ['platform.kimi.com','kimi-k3.1-pro','max'],
])('uses a supported model level for %s %s %s', async (host,model,thinkingLevel) => {
  const mock = vi.fn().mockResolvedValue(Response.json({choices:[{message:{content:'bonjour'}}]}));
  vi.stubGlobal('fetch',mock);
  const p = new OpenAICompatibleProvider({...config,model,baseUrl:'https://'+host+'/v1',thinkingLevel});
  await p.translateTexts(['hello'],ctx,signal);
  const body = JSON.parse(mock.mock.calls[0][1].body);
  expect(body.thinking).toBeUndefined();
  expect(body.reasoning_effort).toBe(thinkingLevel);
});

it.each([['api.minimax.io','MiniMax-M4','none'],['api.moonshot.cn','kimi-k3.1-pro','medium'],
  ['platform.kimi.com','kimi-k3.1-pro','none']])('rejects invalid controls before sending %s %s %s',async (host,model,thinkingLevel)=>{
  const mock = vi.fn();
  vi.stubGlobal('fetch', mock);
  const p = new OpenAICompatibleProvider({...config, model, baseUrl:'https://'+host+'/v1', thinkingLevel});
  await expect(p.translateTexts(['hello'],ctx,signal)).rejects.toMatchObject({ kind:'config' });
  expect(mock).not.toHaveBeenCalled();
});

it('stops after a DeepL 456 and explains the quota', async () => {
  const mock = vi.fn(async () => new Response('quota', {status:456}));
  vi.stubGlobal('fetch',mock);
  await expect(new DeepLProvider(config).translateTexts(['hello'],ctx,signal))
    .rejects.toMatchObject({kind:'quota', retryable:false, message:expect.stringContaining('额度')});
  expect(mock).toHaveBeenCalledTimes(1);
});

it.each([['EN-US','more'],['ZH','less'],['DE','more']])('only requests preferred formality in %s', async (target,formality) => {
  const mock = vi.fn(async (_, init) => {
    const body = JSON.parse(init.body);
    expect(providerBatchBudget({ ...config, type: 'deepl', formality }, ['hello'], { ...ctx, targetLanguage: target })
      .serializedBytes).toBe(Buffer.byteLength(init.body));
    if (body.target_lang !== target || body.formality !== 'prefer_' + formality) return new Response('invalid', {status:400});
    return Response.json({translations:[{text:'ok'}]});
  });
  vi.stubGlobal('fetch',mock);
  await expect(new DeepLProvider({...config,formality}).translateTexts(['hello'],{...ctx,targetLanguage:target},signal))
    .resolves.toEqual(['ok']);
});

it('surfaces rejected DeepL requests without treating errors as translations', async () => {
  const mock = vi.fn(async () => new Response('invalid formality', { status: 400 }));
  vi.stubGlobal('fetch', mock);
  await expect(new DeepLProvider({ ...config, formality: 'more' }).translateTexts(['hello'], ctx, signal))
    .rejects.toMatchObject({ kind: 'config', retryable: false });
  expect(mock).toHaveBeenCalledOnce();
});
