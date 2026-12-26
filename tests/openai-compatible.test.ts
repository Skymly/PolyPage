/**
 * M-18: openai-compatible translateTexts / translateStream against a mock HTTP API.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import '../src/providers/openai-compatible';
import { createProvider } from '../src/providers/provider';
import { findPreset, presetToProvider, providerModelMigrationHint } from '../src/providers/presets';
import { normalizeSettings } from '../src/storage/settings';
import type { ProviderConfig } from '../src/shared/types';

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

function config(extra: Partial<ProviderConfig> = {}): ProviderConfig {
  return {
    id: 'oa',
    name: 'OpenAI',
    type: 'openai-compatible',
    baseUrl: 'http://127.0.0.1:9/v1',
    apiKey: 'test-key',
    model: 'mock-model',
    sourceLanguage: 'English',
    targetLanguage: '简体中文',
    timeoutMs: 5000,
    maxBatchItems: 50,
    maxBatchChars: 20000,
    systemPrompt: '',
    userPromptTemplate: '',
    temperature: 0.2,
    maxTokens: 4096,
    headers: {},
    enabled: true,
    ...extra,
  };
}

const ctx = { sourceLanguage: 'English', targetLanguage: '简体中文' };

function chatJson(content: string): Response {
  return new Response(
    JSON.stringify({ choices: [{ message: { content } }] }),
    { status: 200, headers: { 'Content-Type': 'application/json' } },
  );
}

function sseBody(parts: string[]): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder();
  return new ReadableStream({
    start(controller) {
      for (const part of parts) controller.enqueue(encoder.encode(part));
      controller.close();
    },
  });
}

describe('openai-compatible translateTexts', () => {
  it.each(['inner', 'outer', 'broken'])('handles a seven-item batch with %s JSON fences in one request', async shape => {
    const texts = Array.from({ length: 7 }, (_, i) => `Input number ${i}`);
    const translations = ['一', '二', '保留 ```js\nexample()\n``` 代码', '四', '五', '六', '七'];
    const json = JSON.stringify(translations);
    const reply = shape === 'outer' ? '```json\n' + json + '\n```' : shape === 'broken' ? json.slice(0,-1) : json;
    const fetchMock = vi.fn(async () => chatJson(reply));
    vi.stubGlobal('fetch', fetchMock);
    const result = createProvider(config()).translateTexts(texts, ctx, new AbortController().signal);
    if (shape === 'broken') await expect(result).rejects.toMatchObject({ kind: 'invalid_response' });
    else await expect(result).resolves.toEqual(translations);
    expect(fetchMock).toHaveBeenCalledOnce();
  });

  it.each([
    ['preset-deepseek', 'api.deepseek.com', 'deepseek-flash', 'deepseek-chat'],
    ['preset-moonshot', 'api.moonshot.cn', 'kimi-k3.1-pro', 'moonshot-v1-8k'],
  ])('sends a batch and a stream from a fresh %s and preserves existing choices', async (id, host, model, retired) => {
    const fresh = presetToProvider(findPreset(id)!, 'fresh');
    const request = vi.fn(async (_url: string, init: RequestInit) => {
      if (JSON.parse(String(init.body)).stream) {
        return new Response(sseBody(['data: {"choices":[{"delta":{"content":"三"}}]}\n\ndata: [DONE]\n\n']),
          { headers: { 'Content-Type': 'text/event-stream' } });
      }
      return chatJson('["一","二"]');
    });
    vi.stubGlobal('fetch', request);
    const provider = createProvider({ ...fresh, apiKey: 'fixture' });
    const { signal } = new AbortController();
    expect(await provider.translateTexts(['first', 'second'], ctx, signal)).toEqual(['一', '二']);
    expect(await provider.translateStream!('third', ctx, () => undefined, signal)).toBe('三');
    expect(request).toHaveBeenCalledTimes(2);
    for (const [index, [url, init]] of request.mock.calls.entries()) {
      expect(url).toBe(`https://${host}/v1/chat/completions`);
      expect(init.method).toBe('POST');
      const body = JSON.parse(String(init.body));
      expect(body).toMatchObject({ model, stream: index === 1 });
      expect(body.messages.at(-1).content).toContain(index ? 'third' : '1) first\n2) second');
      if (id === 'preset-moonshot') {
        expect(body.max_completion_tokens).toBe(4096);
        for (const field of ['max_tokens', 'temperature', 'thinking']) expect(body).not.toHaveProperty(field);
      } else {
        expect(body.max_tokens).toBe(4096);
        expect(body).not.toHaveProperty('think');
      }
    }
    const saved = normalizeSettings({ providers: [{ ...fresh, model: retired }] }).providers[0];
    expect(providerModelMigrationHint(saved)).toContain(model);
    expect(saved.model).toBe(retired);
    expect(providerModelMigrationHint({ ...saved, baseUrl: 'https://custom.example/v1' })).toBeNull();
    expect(providerModelMigrationHint({ ...saved, model: 'custom' })).toBeNull();
  });

  it('posts chat/completions and returns the assistant content', async () => {
    const captured: { url: string; body: Record<string, unknown> }[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        expect(init?.method).toBe('POST');
        captured.push({
          url: typeof input === 'string' ? input : input.toString(),
          body: JSON.parse(String(init?.body)),
        });
        return chatJson('你好，世界');
      }),
    );
    const provider = createProvider(config());
    const out = await provider.translateTexts(['Hello, world!'], ctx, new AbortController().signal);
    expect(captured[0].url).toBe('http://127.0.0.1:9/v1/chat/completions');
    expect(captured[0].body.model).toBe('mock-model');
    expect(captured[0].body.stream).toBe(false);
    expect(captured[0].body.reasoning_effort).toBeUndefined();
    expect(captured[0].body.think).toBe(false);
    expect(out).toEqual(['你好，世界']);
  });

  it('binds both text template variables for single, batch, streaming, and retry paths', async () => {
    const captured: Record<string, unknown>[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
        expect(String(_input)).toBe('http://127.0.0.1:9/v1/chat/completions');
        expect(init?.method).toBe('POST');
        if (init?.body instanceof FormData) throw new Error('unexpected multipart request');
        const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
        expect(body).toMatchObject({ model: 'mock-model', stream: captured.length === 2 });
        captured.push(body);
        if (body.stream === true) {
          return new Response(
            sseBody([
              'data: {"choices":[{"delta":{"content":"流"}}]}\n\n',
              'data: [DONE]\n\n',
            ]),
            { status: 200, headers: { 'Content-Type': 'text/event-stream' } },
          );
        }
        const user = (body.messages as { content: string }[]).at(-1)?.content ?? '';
        return chatJson(user.includes('1) first') ? '["一","二"]' : user);
      }),
    );
    const provider = createProvider(config({
      userPromptTemplate: 'text={{text}}; all={{texts}}; from={{sourceLanguage}}; to={{targetLanguage}}; domain={{domain}}',
    }));

    await provider.translateTexts(['first'], { ...ctx, domain: 'docs.test' }, new AbortController().signal);
    await provider.translateTexts(['first', 'second'], { ...ctx, domain: 'docs.test' }, new AbortController().signal);
    await provider.translateStream!(
      'stream source',
      { ...ctx, domain: 'docs.test' },
      () => undefined,
      new AbortController().signal,
    );

    const single = (captured[0].messages as { content: string }[]).at(-1)!.content;
    const batch = (captured[1].messages as { content: string }[]).at(-1)!.content;
    const stream = (captured[2].messages as { content: string }[]).at(-1)!.content;
    expect(single).toContain('text=first; all=first');
    expect(batch).toContain('text=first; all=1) first\n2) second');
    expect(stream).toContain('text=stream source; all=stream source');
    for (const content of [single, batch, stream]) {
      expect(content).not.toMatch(/\{\{\s*(?:text|texts|sourceLanguage|targetLanguage|domain)\s*\}\}/);
    }
  });

  it('keeps chat and transcription models independent and requests segment timestamps', async () => {
    const captured: { body: unknown; form?: FormData }[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
        expect(init?.method).toBe('POST');
        expect(String(_input)).toBe('http://127.0.0.1:9/v1/' + (captured.length ? 'audio/transcriptions' : 'chat/completions'));
        if (init?.body instanceof FormData) {
          const file = init.body.get('file');
          expect(file).toBeInstanceOf(File);
          expect(file).toMatchObject({ type: 'audio/webm', name: 'audio.webm' });
          expect(new Uint8Array(await (file as File).arrayBuffer())).toEqual(new Uint8Array([1, 2]));
          expect(init.body.get('language')).toBe('en');
          captured.push({ body: init.body, form: init.body });
          return Response.json({ text: 'audio', segments: [{ start: 0.25, end: 1.75, text: 'audio' }] });
        }
        captured.push({ body: JSON.parse(String(init?.body)) });
        return chatJson('chat');
      }),
    );
    const provider = createProvider(config({
      model: 'gpt-4o-mini',
      transcriptionModel: 'whisper-1',
      supportsAsr: true,
    }));
    await provider.translateTexts(['hello'], ctx, new AbortController().signal);
    const transcript = await provider.transcribe!(
      { mime: 'audio/webm', bytes: new Uint8Array([1, 2]) },
      { ...ctx, languageHint: 'en' },
      new AbortController().signal,
    );

    expect((captured[0].body as Record<string, unknown>).model).toBe('gpt-4o-mini');
    expect(captured[1].form?.get('model')).toBe('whisper-1');
    expect(captured[1].form?.get('response_format')).toBe('verbose_json');
    expect(captured[1].form?.get('timestamp_granularities[]')).toBe('segment');
    expect(transcript).toEqual({ text: 'audio', segments: [{ start: 0.25, end: 1.75, text: 'audio' }] });
  });

  it('binds both template variables on each individual retry after an invalid batch', async () => {
    const prompts: string[] = [];
    vi.stubGlobal('fetch', vi.fn(async (_url: string, init: RequestInit) => {
      prompts.push(JSON.parse(String(init.body)).messages.at(-1).content);
      return chatJson(['bad batch', '一', '二'][prompts.length - 1]);
    }));
    const provider = createProvider(config({ userPromptTemplate: '{{text}} / {{texts}}' }));
    expect(await provider.translateTexts(['first', 'second'], ctx, new AbortController().signal)).toEqual(['一', '二']);
    expect(prompts).toEqual(['first / 1) first\n2) second', 'first / first', 'second / second']);
  });

  it.each(['gpt-transcribe', 'gpt-4o-transcribe', 'gpt-4o-mini-transcribe', 'gpt-4o-transcribe-diarize'])(
    'rejects incompatible segment timestamp format on OpenAI before sending audio to %s', async transcriptionModel => {
      const fetch = vi.fn(async () => Response.json({ text: 'unexpected' }));
      vi.stubGlobal('fetch', fetch);
      const fresh = presetToProvider(findPreset('preset-openai')!, 'asr');
      const provider = createProvider({ ...fresh, apiKey: 'fixture', transcriptionModel });
      await expect(provider.transcribe!({ mime: 'audio/webm', bytes: new Uint8Array([1]) }, ctx, new AbortController().signal))
        .rejects.toMatchObject({ kind: 'config', message: expect.stringMatching(/时间戳.*whisper-1/) });
      expect(fetch).not.toHaveBeenCalled();
    },
  );

  it.each(['fresh', 'legacy'])('uses separate timestamp and text models on the %s OpenAI preset', async version => {
    const preset = presetToProvider(findPreset('preset-openai')!, 'asr');
    const raw = { ...preset, apiKey: 'fixture', supportsAsr: true };
    if (version === 'legacy') delete raw.transcriptionModel;
    const provider = createProvider(normalizeSettings({ providers: [raw] }).providers[0]);
    const request = vi.fn(async (_url: string, init: RequestInit) => init.body instanceof FormData
      ? Response.json({ text: 'hello', segments: [{ start: 0, end: 1, text: 'hello' }] })
      : chatJson('你好'));
    vi.stubGlobal('fetch', request);
    const { signal } = new AbortController();
    const transcript = await provider.transcribe!({ mime: 'audio/webm', bytes: new Uint8Array([1]) }, ctx, signal);
    expect(await provider.translateTexts([transcript.text], ctx, signal)).toEqual(['你好']);
    expect(request.mock.calls.map(([url]) => url)).toEqual([
      'https://api.openai.com/v1/audio/transcriptions', 'https://api.openai.com/v1/chat/completions',
    ]);
    const form = request.mock.calls[0][1].body as FormData;
    expect(form.get('model')).toBe('whisper-1');
    expect(form.get('response_format')).toBe('verbose_json');
    expect(form.get('timestamp_granularities[]')).toBe('segment');
    expect(JSON.parse(String(request.mock.calls[1][1].body)).model).toBe('gpt-4o-mini');
  });

  it.each(['localhost','127.0.0.1','[::1]'])('accepts keyless loopback %s', async host => {
    const fetch = vi.fn(async () => chatJson('成功'));
    vi.stubGlobal('fetch', fetch);
    const p = createProvider(config({ apiKey: '', baseUrl: `http://${host}:9933/v1/` }));
    await expect(p.translateTexts(['hi'], ctx, new AbortController().signal)).resolves.toEqual(['成功']);
    expect(fetch).toHaveBeenCalledWith(`http://${host}:9933/v1/chat/completions`, expect.objectContaining({method:'POST'}));
  });
  it.each(['localhost.example.com', '127.0.0.1.example.com', '[::2]'])('requires credentials at %s', async host => {
    const fetch = vi.fn();
    vi.stubGlobal('fetch', fetch);
    const p = createProvider(config({ apiKey: '', baseUrl: `https://${host}/v1` }));
    await expect(p.translateTexts(['hi'], ctx, new AbortController().signal)).rejects.toMatchObject({kind:'config'});
    expect(fetch).not.toHaveBeenCalled();
  });

  it('rejects an explicitly incompatible chat-only transcription model before upload', async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    const provider = createProvider(config({
      model: 'gpt-4o-mini',
      transcriptionModel: 'gpt-4o-mini',
      supportsAsr: true,
    }));
    await expect(
      provider.transcribe!(
        { mime: 'audio/webm', bytes: new Uint8Array([1]) },
        ctx,
        new AbortController().signal,
      ),
    ).rejects.toMatchObject({ kind: 'config', message: expect.stringContaining('不支持音频转写') });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('does not treat localhost as a URL substring (M-78)', async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    const provider = createProvider(config({ baseUrl: 'https://example.com/v1?next=localhost', apiKey: '' }));
    await expect(
      provider.translateTexts(['Hello'], ctx, new AbortController().signal),
    ).rejects.toMatchObject({ kind: 'config', message: expect.stringContaining('API Key') });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('injects MiniMax thinking only on official MiniMax hosts (M-78)', async () => {
    const captured: Record<string, unknown>[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
        captured.push(JSON.parse(String(init?.body)));
        return chatJson('ok');
      }),
    );
    const openrouter = createProvider(
      config({ baseUrl: 'https://openrouter.ai/api/v1', model: 'minimax/minimax-m2' }),
    );
    await openrouter.translateTexts(['Hello'], ctx, new AbortController().signal);
    expect(captured[0].thinking).toBeUndefined();
    expect(captured[0].think).toBeUndefined();

    const minimax = createProvider(
      config({ baseUrl: 'https://api.minimax.chat/v1', model: 'MiniMax-M2' }),
    );
    await minimax.translateTexts(['Hello'], ctx, new AbortController().signal);
    expect(captured[1].thinking).toEqual({ type: 'disabled' });
  });

  it.each([
    { model: 'MiniMax-M3', thinkingLevel: 'enabled', options: { thinking: { type: 'adaptive' }, reasoning_split: true } },
    { model: 'MiniMax-M3.1-Flash', thinkingLevel: undefined, options: {} },
    { model: 'MiniMax-M3.1-Flash', thinkingLevel: 'low', options: { reasoning_effort: 'low' } },
  ] as const)('uses the supported thinking controls for $model at $thinkingLevel', async ({ model, thinkingLevel, options }) => {
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(chatJson('你好'));
    vi.stubGlobal('fetch', fetchMock);
    const provider = createProvider(config({ baseUrl: 'https://api.minimax.io/v1', model, thinkingLevel }));
    await provider.translateTexts(['Hello'], ctx, new AbortController().signal);
    const { thinking, reasoning_effort, reasoning_split } = JSON.parse(String(fetchMock.mock.calls[0][1]?.body));
    expect({ thinking, reasoning_effort, reasoning_split }).toEqual(options);
  });

  it('sends the selected effort without the localhost default or unsupported OpenAI parameters', async () => {
    const fetchMock = vi.fn<typeof fetch>().mockImplementation(async () => chatJson('你好'));
    vi.stubGlobal('fetch', fetchMock);
    const signal = new AbortController().signal;
    const local = createProvider(config({ thinkingLevel: 'none' }));
    await local.translateTexts(['Hello'], ctx, signal);
    const localBody = JSON.parse(String(fetchMock.mock.calls[0][1]?.body));
    expect(localBody).toMatchObject({ max_tokens: 4096, reasoning_effort: 'none' });
    expect(localBody).not.toHaveProperty('think');

    const openai = createProvider(config({
      baseUrl: 'https://api.openai.com/v1', model: 'gpt-5', thinkingLevel: 'low', supportsVision: true,
    }));
    await openai.translateTexts(['Hello'], ctx, signal);
    await openai.translateImage?.('data:image/png;base64,AAA', ctx, signal);
    expect(fetchMock).toHaveBeenCalledTimes(3);
    for (const [, init] of fetchMock.mock.calls.slice(1)) {
      const body = JSON.parse(String(init?.body));
      expect(body).toMatchObject({ reasoning_effort: 'low', max_completion_tokens: 4096 });
      expect(body).not.toHaveProperty('max_tokens');
      expect(body).not.toHaveProperty('temperature');
    }
  });

  it('rejects non-stream finish_reason=length (M-20)', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        return new Response(
          JSON.stringify({
            choices: [{ message: { content: '截断的译' }, finish_reason: 'length' }],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }),
    );
    const provider = createProvider(config());
    await expect(
      provider.translateTexts(['Hello'], ctx, new AbortController().signal),
    ).rejects.toMatchObject({
      kind: 'invalid_response',
      message: expect.stringContaining('finish_reason=length'),
    });
  });
});

describe('openai-compatible translateStream', () => {
  it('marks answer deltas when reasoning arrived in a separate SSE field', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(sseBody([
      'data: {"choices":[{"delta":{"reasoning_content":"internal reasoning"}}]}\n\n',
      'data: {"choices":[{"delta":{"content":"你"}}]}\n\n',
      'data: {"choices":[{"delta":{"content":"好"}}]}\n\n',
      'data: [DONE]\n\n',
    ]), { status: 200, headers: { 'Content-Type': 'text/event-stream' } })));
    const provider = createProvider(config());
    const onDelta = vi.fn();
    const full = await provider.translateStream!('Hello', ctx, onDelta, new AbortController().signal);
    expect(onDelta.mock.calls).toEqual([['你', true], ['好', true]]);
    expect(full).toBe('你好');
  });

  it('concatenates SSE deltas until [DONE]', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        const body = sseBody([
          'data: {"choices":[{"delta":{"content":"你"}}]}\n\n',
          'data: {"choices":[{"delta":{"content":"好"}}]}\n\n',
          'data: [DONE]\n\n',
        ]);
        return new Response(body, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
      }),
    );
    const provider = createProvider(config());
    const deltas: string[] = [];
    const full = await provider.translateStream!(
      'Hello',
      ctx,
      (d) => deltas.push(d),
      new AbortController().signal,
    );
    expect(deltas.join('')).toBe('你好');
    expect(full).toBe('你好');
  });

  it('parses CRLF-delimited SSE events (M-77)', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        const body = sseBody([
          'data: {"choices":[{"delta":{"content":"你"}}]}\r\n\r\n',
          'data: {"choices":[{"delta":{"content":"好"}}]}\r\n\r\n',
          'data: [DONE]\r\n\r\n',
        ]);
        return new Response(body, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
      }),
    );
    const provider = createProvider(config());
    const deltas: string[] = [];
    const full = await provider.translateStream!(
      'Hello',
      ctx,
      (d) => deltas.push(d),
      new AbortController().signal,
    );
    expect(deltas.join('')).toBe('你好');
    expect(full).toBe('你好');
  });

  it('does not retry translateStream after emitting would be irrecoverable (M-77)', async () => {
    const fetchMock = vi.fn(async () => new Response('quota', { status: 429 }));
    vi.stubGlobal('fetch', fetchMock);
    const provider = createProvider(config());
    await expect(
      provider.translateStream!('Hello', ctx, () => undefined, new AbortController().signal),
    ).rejects.toMatchObject({ kind: 'rate_limit' });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('does not replay a stream after a delta has been emitted and reading fails', async () => {
    let fetches = 0;
    const encoder = new TextEncoder();
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        fetches++;
        let pulls = 0;
        const body = new ReadableStream<Uint8Array>({
          pull(controller) {
            pulls++;
            if (pulls === 1) {
              controller.enqueue(
                encoder.encode('data: {"choices":[{"delta":{"content":"首"}}]}\n\n'),
              );
              return;
            }
            controller.error(new Error('mid-stream read failed'));
          },
        });
        return new Response(body, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
      }),
    );
    const deltas: string[] = [];
    const provider = createProvider(config());
    await expect(
      provider.translateStream!('Hello', ctx, (delta) => deltas.push(delta), new AbortController().signal),
    ).rejects.toMatchObject({ kind: 'unknown', message: 'mid-stream read failed' });
    expect(deltas).toEqual(['首']);
    expect(fetches).toBe(1);
  });

  it('rejects a stream that ends without [DONE] or finish_reason=stop (M-20)', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        const body = sseBody(['data: {"choices":[{"delta":{"content":"你"}}]}\n\n']);
        return new Response(body, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
      }),
    );
    const provider = createProvider(config());
    await expect(
      provider.translateStream!('Hello', ctx, () => undefined, new AbortController().signal),
    ).rejects.toMatchObject({ kind: 'invalid_response', message: expect.stringContaining('[DONE]') });
  });

  it('rejects finish_reason=length even when [DONE] follows (M-20)', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        const body = sseBody([
          'data: {"choices":[{"delta":{"content":"你"}}]}\n\n',
          'data: {"choices":[{"delta":{},"finish_reason":"length"}]}\n\n',
          'data: [DONE]\n\n',
        ]);
        return new Response(body, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
      }),
    );
    const provider = createProvider(config());
    await expect(
      provider.translateStream!('Hello', ctx, () => undefined, new AbortController().signal),
    ).rejects.toMatchObject({
      kind: 'invalid_response',
      message: expect.stringContaining('finish_reason=length'),
    });
  });

  it('rejects a provider error event after partial output and never resolves the fragment', async () => {
    const fetchMock = vi.fn(async () => {
      const body = sseBody([
        'data: {"choices":[{"delta":{"content":"残"}}]}\n\n',
        'data: {"error":{"message":"upstream failed: Bearer synthetic-secret"}}\n\n',
        'data: [DONE]\n\n',
      ]);
      return new Response(body, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
    });
    vi.stubGlobal('fetch', fetchMock);
    const deltas: string[] = [];
    const provider = createProvider(config());
    await expect(
      provider.translateStream!('Hello', ctx, (delta) => deltas.push(delta), new AbortController().signal),
    ).rejects.toMatchObject({
      kind: 'invalid_response',
      message: '流式 API 返回错误（invalid_response）',
    });
    expect(deltas).toEqual(['残']);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('accepts finish_reason=stop without a [DONE] trailer (M-20)', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        const body = sseBody([
          'data: {"choices":[{"delta":{"content":"好"}}]}\n\n',
          'data: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\n',
        ]);
        return new Response(body, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
      }),
    );
    const provider = createProvider(config());
    const full = await provider.translateStream!(
      'Hello',
      ctx,
      () => undefined,
      new AbortController().signal,
    );
    expect(full).toBe('好');
  });

  it('uses Kimi K3 compatible generation parameters for normal and stream requests', async () => {
    const captured: Record<string, unknown>[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
        const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
        captured.push(body);
        if (body.stream === true) {
          return new Response(sseBody([
            'data: {"choices":[{"delta":{"content":"好"}}]}\n\n',
            'data: [DONE]\n\n',
          ]), { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
        }
        return chatJson('好');
      }),
    );
    const provider = createProvider(config({
      baseUrl: 'https://api.moonshot.cn/v1',
      model: 'kimi-k3.1-pro',
      thinkingLevel: 'low',
    }));
    await provider.translateTexts(['hello'], ctx, new AbortController().signal);
    await provider.translateStream!('hello', ctx, () => undefined, new AbortController().signal);

    for (const body of captured) {
      expect(body).toMatchObject({
        model: 'kimi-k3.1-pro',
        max_completion_tokens: 4096,
        reasoning_effort: 'low',
      });
      expect(body).not.toHaveProperty('temperature');
      expect(body).not.toHaveProperty('max_tokens');
    }
  });

  it('rejects a trailing [DONE] that lacks the blank-line separator', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        const body = sseBody([
          'data: {"choices":[{"delta":{"content":"好"}}]}\n\n',
          'data: [DONE]',
        ]);
        return new Response(body, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
      }),
    );
    const provider = createProvider(config());
    await expect(
      provider.translateStream!('Hello', ctx, () => undefined, new AbortController().signal),
    ).rejects.toMatchObject({
      kind: 'invalid_response',
      message: expect.stringContaining('空行'),
    });
  });

  it.each([
    ['LF', 'data: {"choices":[{"delta":{"content":"好"}}]}\n\ndata: [DONE]\n\n'],
    ['CRLF', 'data: {"choices":[{"delta":{"content":"好"}}]}\r\n\r\ndata: [DONE]\r\n\r\n'],
    ['CR', 'data: {"choices":[{"delta":{"content":"好"}}]}\r\rdata: [DONE]\r\r'],
  ])('accepts %s SSE line endings', async (_label, payload) => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(sseBody([payload]), {
        status: 200,
        headers: { 'Content-Type': 'text/event-stream' },
      })),
    );
    const provider = createProvider(config());
    await expect(
      provider.translateStream!('Hello', ctx, () => undefined, new AbortController().signal),
    ).resolves.toBe('好');
  });

  it('handles a CR event separator split across reads', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(sseBody([
        'data: {"choices":[{"delta":{"content":"好"}}]}\r',
        '\rdata: [DONE]\r',
        '\r',
      ]), { status: 200, headers: { 'Content-Type': 'text/event-stream' } })),
    );
    const provider = createProvider(config());
    await expect(
      provider.translateStream!('Hello', ctx, () => undefined, new AbortController().signal),
    ).resolves.toBe('好');
  });

  it('joins multi-line data when CRLF crosses read boundaries', async () => {
    const body = sseBody([
      'data: {"choices":[\r', '\ndata: {"delta":{"content":"好"}}]}\r',
      '\n\r', '\ndata: [DONE]\r', '\n\r', '\n',
    ]);
    vi.stubGlobal('fetch', vi.fn(async () => new Response(body)));
    const deltas: string[] = [];
    const full = await createProvider(config()).translateStream!('Hello', ctx, part => deltas.push(part), new AbortController().signal);
    expect(deltas).toEqual(['好']);
    expect(full).toBe('好');
  });

  it('does not treat one split CRLF as a blank line terminating [DONE]', async () => {
    const body = sseBody(['data: {"choices":[{"delta":{"content":"残"}}]}\r\n\r\ndata: [DONE]\r', '\n']);
    vi.stubGlobal('fetch', vi.fn(async () => new Response(body)));
    await expect(
      createProvider(config()).translateStream!('Hello', ctx, () => undefined, new AbortController().signal),
    ).rejects.toMatchObject({ kind: 'invalid_response' });
  });
});

describe('openai-compatible transcribe timeout (M-73)', () => {
  it('does not retry a whole-file transcribe and waits past the text timeout', async () => {
    vi.useFakeTimers();
    let fetches = 0;
    const signals: AbortSignal[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn((_input: RequestInfo | URL, init?: RequestInit) => {
        fetches += 1;
        return new Promise((_resolve, reject) => {
          const signal = init?.signal;
          if (signal) signals.push(signal);
          if (signal?.aborted) {
            reject(new DOMException('The operation was aborted.', 'AbortError'));
            return;
          }
          signal?.addEventListener('abort', () => {
            reject(new DOMException('The operation was aborted.', 'AbortError'));
          });
        });
      }),
    );
    const provider = createProvider(config({ supportsAsr: true, timeoutMs: 5_000 }));
    const pending = provider.transcribe!(
      { mime: 'audio/webm', bytes: new Uint8Array([1, 2, 3]) },
      { ...ctx, languageHint: 'en' },
      new AbortController().signal,
    );
    const settled = vi.fn();
    const result = pending.then(settled, e => { settled(e); return e; });
    await vi.advanceTimersByTimeAsync(6_000);
    expect(signals[0].aborted).toBe(false);
    expect(settled).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(173_999);
    expect(signals[0].aborted).toBe(false);
    expect(fetches).toBe(1);
    expect(settled).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(signals[0].aborted).toBe(true);
    expect(settled).toHaveBeenCalledOnce();
    expect(await result).toMatchObject({ kind: 'timeout', message: expect.stringContaining('180000ms') });
    await vi.advanceTimersByTimeAsync(30_000);
    expect(fetches).toBe(1);
  });
});
