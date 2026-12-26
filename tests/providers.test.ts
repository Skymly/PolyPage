/**
 * New provider request-construction / response-parsing tests against fixed
 * payloads (spec 2.0 §12.1): DeepL, Azure Translator, Google Translate.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import '../src/providers/deepl';
import '../src/providers/azure-translator';
import '../src/providers/google-translate';
import '../src/providers/openai-compatible';
import {
  createProvider,
  parseRetryAfterMs,
  assertHttpBaseUrl,
  ProviderError,
  RETRYABLE_HTTP,
  classifyHttpStatus,
} from '../src/providers/provider';
import { toAzureLanguage, toDeepLLanguage, toGoogleLanguage } from '../src/providers/langCodes';
import { findPreset, presetToProvider } from '../src/providers/presets';
import { providerTestContext } from '../src/shared/providerTest';
import { normalizeSettings } from '../src/storage/settings';
import type { ProviderConfig } from '../src/shared/types';

interface CapturedRequest {
  url: string;
  method: string | undefined;
  headers: Record<string, string>;
  body: unknown;
}

function mockFetchOnce(responseJson: unknown, capture: CapturedRequest[]): void {
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input.toString();
      expect(init?.method).toBe('POST');
      capture.push({
        url,
        method: init?.method,
        headers: (init?.headers ?? {}) as Record<string, string>,
        body: init?.body ? JSON.parse(init.body as string) : undefined,
      });
      return new Response(JSON.stringify(responseJson), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }),
  );
}

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

function baseConfig(type: ProviderConfig['type'], extra: Partial<ProviderConfig> = {}): ProviderConfig {
  return {
    id: 't',
    name: 'test',
    type,
    baseUrl: '',
    apiKey: 'test-key',
    model: '',
    sourceLanguage: '',
    targetLanguage: '',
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

it.each([401, 403])('never exposes echoed credentials on HTTP %i', async status => {
  vi.stubGlobal('fetch', vi.fn(async () => Response.json({
    error: { message: `Bearer sampleSecret1?token=sampleSecret2 ${'a'.repeat(290)} sampleSecret3` },
  }, { status })));
  const provider = createProvider(baseConfig('deepl', { baseUrl: 'https://api.deepl.com/' }));
  const failure = await provider.translateTexts(['word'], ctx, new AbortController().signal).catch(e => e);
  expect(failure).toMatchObject({ kind: 'auth', message: expect.stringContaining(`HTTP ${status}`) });
  expect(failure.message).toMatch(/认证/);
  expect(failure.message).not.toMatch(/sample|Bearer|token=|aaaaa/);
});

describe('DeepL provider', () => {
  it.each([
    ['preset-deepl', 'https://api-free.deepl.com'],
    ['preset-deepl-pro', 'https://api.deepl.com'],
  ])('preserves the displayed %s destination for testing, saving and translation', async (id, origin) => {
    const preset = findPreset(id)!;
    expect(preset.description).toContain(new URL(origin).hostname);
    const draft = { ...presetToProvider(preset, 'deepl'), apiKey: 'fixture' };
    const captured: CapturedRequest[] = [];
    mockFetchOnce({ translations: [{ text: '你好' }] }, captured);
    const { signal } = new AbortController();
    await createProvider(draft).translateTexts(['Hello, world!'], providerTestContext(draft), signal);
    const saved = normalizeSettings({ providers: [draft] }).providers[0];
    await createProvider(saved).translateTexts(['Article'], ctx, signal);
    const custom = normalizeSettings({ providers: [{ ...saved, baseUrl: 'https://example.org/proxy/' }] }).providers[0];
    await createProvider(custom).translateTexts(['Third'], ctx, signal);
    expect(captured.map(r => r.url)).toEqual([
      `${origin}/v2/translate`, `${origin}/v2/translate`, 'https://example.org/proxy/v2/translate',
    ]);
    for (const req of captured) expect(req.headers.Authorization).toBe('DeepL-Auth-Key fixture');
  });

  it('builds the documented request and parses translations', async () => {
    const captured: CapturedRequest[] = [];
    mockFetchOnce(
      {
        translations: [
          { detected_source_language: 'EN', text: '你好，世界' },
          { detected_source_language: 'EN', text: '第二条' },
        ],
      },
      captured,
    );
    const provider = createProvider(
      baseConfig('deepl', { baseUrl: 'https://api-free.deepl.com', formality: 'more' }),
    );
    const out = await provider.translateTexts(['Hello, world', 'Second'], {
      ...ctx, documentContext: { title: 'Manual', section: 'Greetings' }, glossary: 'Hello = 您好',
    }, new AbortController().signal);
    expect(out).toEqual(['你好，世界', '第二条']);

    const req = captured[0];
    expect(req.url).toBe('https://api-free.deepl.com/v2/translate');
    expect(req.headers.Authorization).toBe('DeepL-Auth-Key test-key');
    expect(req.body).toMatchObject({
      text: ['Hello, world', 'Second'],
      target_lang: 'ZH',
      source_lang: 'EN',
      formality: 'more',
      context: 'Manual\nGreetings\nHello = 您好',
    });
  });

  it('throws invalid_response on count mismatch', async () => {
    mockFetchOnce({ translations: [{ text: 'only one' }] }, []);
    const provider = createProvider(baseConfig('deepl', { baseUrl: 'https://api-free.deepl.com' }));
    await expect(
      provider.translateTexts(['a', 'b'], ctx, new AbortController().signal),
    ).rejects.toMatchObject({ kind: 'invalid_response' });
  });

  it('maps HTTP 403 to auth error', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(JSON.stringify({ message: 'Forbidden' }), { status: 403 })),
    );
    const provider = createProvider(baseConfig('deepl', { baseUrl: 'https://api-free.deepl.com' }));
    await expect(
      provider.translateTexts(['a'], ctx, new AbortController().signal),
    ).rejects.toMatchObject({ kind: 'auth' });
  });

  it('classifies quota-style 403 as retryable while preserving permission 403 as auth', () => {
    expect(classifyHttpStatus(403, 'User Rate Limit Exceeded')).toBe('rate_limit');
    expect(classifyHttpStatus(403, 'Daily Limit Exceeded')).toBe('rate_limit');
    expect(classifyHttpStatus(403, 'PERMISSION_DENIED')).toBe('auth');
    expect(classifyHttpStatus(403, 'The caller does not have permission')).toBe('auth');
    expect(classifyHttpStatus(429, 'quota')).toBe('rate_limit');
  });

  it('retries a quota-style Google 403 and does not retry a permission 403', async () => {
    vi.useFakeTimers();
    const quotaFetch = vi.fn(async () =>
      new Response(JSON.stringify({ error: { message: 'User Rate Limit Exceeded' } }), { status: 403 }),
    );
    vi.stubGlobal('fetch', quotaFetch);
    const quota = createProvider(baseConfig('google-translate'));
    const quotaPending = quota.translateTexts(['a'], ctx, new AbortController().signal);
    const quotaRejected = expect(quotaPending).rejects.toMatchObject({ kind: 'rate_limit' });
    await vi.runAllTimersAsync();
    await quotaRejected;
    expect(quotaFetch).toHaveBeenCalledTimes(3);

    vi.useRealTimers();
    const permissionFetch = vi.fn(async () =>
      new Response(JSON.stringify({ error: { message: 'PERMISSION_DENIED' } }), { status: 403 }),
    );
    vi.stubGlobal('fetch', permissionFetch);
    const permission = createProvider(baseConfig('google-translate'));
    await expect(permission.translateTexts(['a'], ctx, new AbortController().signal))
      .rejects.toMatchObject({ kind: 'auth' });
    expect(permissionFetch).toHaveBeenCalledTimes(1);
  });
});

describe('Azure Translator provider', () => {
  it('builds the documented request and parses the array response', async () => {
    const captured: CapturedRequest[] = [];
    mockFetchOnce(
      [
        { translations: [{ text: '你好', to: 'zh-Hans' }] },
        { translations: [{ text: '世界', to: 'zh-Hans' }] },
      ],
      captured,
    );
    const provider = createProvider(
      baseConfig('azure-translator', {
        baseUrl: 'https://api.cognitive.microsofttranslator.com',
        region: 'eastasia',
      }),
    );
    const out = await provider.translateTexts(['Hello', 'World'], ctx, new AbortController().signal);
    expect(out).toEqual(['你好', '世界']);

    const req = captured[0];
    expect(req.url).toContain('/translate?');
    expect(req.url).toContain('api-version=3.0');
    expect(req.url).toContain('to=zh-Hans');
    expect(req.url).toContain('from=en');
    expect(req.headers['Ocp-Apim-Subscription-Key']).toBe('test-key');
    expect(req.headers['Ocp-Apim-Subscription-Region']).toBe('eastasia');
    expect(req.body).toEqual([{ Text: 'Hello' }, { Text: 'World' }]);
  });

  it('requires an API key (config error)', async () => {
    const provider = createProvider(baseConfig('azure-translator', { apiKey: '' }));
    await expect(
      provider.translateTexts(['a'], ctx, new AbortController().signal),
    ).rejects.toMatchObject({ kind: 'config' });
  });
});

describe('Google Translate provider', () => {
  it('builds the v2 request with key in query and decodes entities', async () => {
    const captured: CapturedRequest[] = [];
    mockFetchOnce(
      {
        data: {
          translations: [{ translatedText: '你好 &amp; 世界' }, { translatedText: '&#39;引号&#39;' }],
        },
      },
      captured,
    );
    const provider = createProvider(
      baseConfig('google-translate', {
        baseUrl: 'https://translation.googleapis.com/language/translate/v2',
      }),
    );
    const out = await provider.translateTexts(['a & b', "'q'"], ctx, new AbortController().signal);
    expect(out).toEqual(['你好 & 世界', "'引号'"]);

    const req = captured[0];
    expect(req.url).toContain('https://translation.googleapis.com/language/translate/v2?key=test-key');
    expect(req.body).toMatchObject({ q: ['a & b', "'q'"], target: 'zh-CN', format: 'text' });
  });

  it('maps HTTP 429 to rate_limit', async () => {
    vi.useFakeTimers();
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(JSON.stringify({ error: { message: 'quota' } }), { status: 429 })),
    );
    const provider = createProvider(baseConfig('google-translate'));
    const pending = provider.translateTexts(['a'], ctx, new AbortController().signal);
    const rejected = expect(pending).rejects.toMatchObject({ kind: 'rate_limit' });
    await vi.runAllTimersAsync();
    await rejected;
  });

  it('decodes numeric entities and apos (M-77)', async () => {
    mockFetchOnce(
      {
        data: {
          translations: [{ translatedText: '&#x27;hex&#x27; &#65; &apos;q&apos;' }],
        },
      },
      [],
    );
    const provider = createProvider(baseConfig('google-translate'));
    const out = await provider.translateTexts(['x'], ctx, new AbortController().signal);
    expect(out).toEqual(["'hex' A 'q'"]);
  });
});

describe('language code mapping', () => {
  it('maps Chinese labels per provider dialect', () => {
    expect(toDeepLLanguage('简体中文')).toBe('ZH');
    expect(toDeepLLanguage('English')).toBe('EN');
    expect(toDeepLLanguage('auto')).toBeUndefined();
    expect(toAzureLanguage('简体中文')).toBe('zh-Hans');
    expect(toAzureLanguage('ja')).toBe('ja');
    expect(toGoogleLanguage('简体中文')).toBe('zh-CN');
    expect(toGoogleLanguage('繁体中文')).toBe('zh-TW');
    expect(toGoogleLanguage('')).toBeUndefined();
  });
  it('passes through raw codes unchanged', () => {
    expect(toDeepLLanguage('DE')).toBe('DE');
    expect(toAzureLanguage('fr')).toBe('fr');
    expect(toGoogleLanguage('ko')).toBe('ko');
  });
});

describe('DeepL source and target variants', () => {
  it('uses base ZH for a traditional-Chinese source and keeps the target variant', async () => {
    const captured: CapturedRequest[] = [];
    mockFetchOnce({ translations: [{ text: '译文' }] }, captured);
    const provider = createProvider(baseConfig('deepl', { baseUrl: 'https://api.deepl.com' }));
    await provider.translateTexts(['繁體'], {
      sourceLanguage: '繁体中文',
      targetLanguage: '繁体中文',
    }, new AbortController().signal);
    expect(captured[0].body).toMatchObject({ source_lang: 'ZH', target_lang: 'ZH-HANT' });
  });

  it('omits DeepL source_lang when source is auto', async () => {
    const captured: CapturedRequest[] = [];
    mockFetchOnce({ translations: [{ text: '译文' }] }, captured);
    const provider = createProvider(baseConfig('deepl', { baseUrl: 'https://api.deepl.com' }));
    await provider.translateTexts(['text'], {
      sourceLanguage: 'auto',
      targetLanguage: '简体中文',
    }, new AbortController().signal);
    expect(captured[0].body).not.toHaveProperty('source_lang');
  });
});

describe('OpenAI-compatible local Ollama errors', () => {
  it('maps local HTTP 403 to a config hint about OLLAMA_ORIGINS', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response('forbidden', { status: 403 })),
    );
    const provider = createProvider(
      baseConfig('openai-compatible', {
        baseUrl: 'http://localhost:11434/v1',
        apiKey: '',
        model: 'qwen3.8:27b',
      }),
    );
    await expect(
      provider.translateTexts(['Hello, world!'], ctx, new AbortController().signal),
    ).rejects.toMatchObject({
      kind: 'config',
      message: expect.stringContaining('OLLAMA_ORIGINS'),
    });
  });
});

describe('OpenAI-compatible transcribe', () => {
  it('posts multipart verbose_json and parses segments', async () => {
    const captured: { url: string; auth?: string; form: FormData }[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        captured.push({
          url: typeof input === 'string' ? input : input.toString(),
          auth: (init?.headers as Record<string, string> | undefined)?.Authorization,
          form: init?.body as FormData,
        });
        return new Response(
          JSON.stringify({
            text: 'Hello there',
            segments: [{ start: 0, end: 1.5, text: 'Hello there' }],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }),
    );
    const provider = createProvider(
      baseConfig('openai-compatible', {
        baseUrl: 'http://127.0.0.1:9/v1',
        model: 'whisper-1',
        supportsAsr: true,
      }),
    );
    const result = await provider.transcribe!(
      { mime: 'audio/webm', bytes: new Uint8Array([1, 2, 3]) },
      { ...ctx, languageHint: 'en' },
      new AbortController().signal,
    );
    expect(captured[0].url).toBe('http://127.0.0.1:9/v1/audio/transcriptions');
    expect(captured[0].auth).toBe('Bearer test-key');
    expect(captured[0].form.get('model')).toBe('whisper-1');
    expect(captured[0].form.get('response_format')).toBe('verbose_json');
    expect(result.text).toBe('Hello there');
    expect(result.segments?.[0].text).toBe('Hello there');
  });

  it('falls back to plain text when the body is not JSON', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response('just the words', { status: 200 })),
    );
    const provider = createProvider(
      baseConfig('openai-compatible', { baseUrl: 'http://127.0.0.1:9/v1', supportsAsr: true }),
    );
    const result = await provider.transcribe!(
      { mime: 'audio/webm', bytes: new Uint8Array([1]) },
      ctx,
      new AbortController().signal,
    );
    expect(result.text).toBe('just the words');
  });

  it.each([
    '{}',
    '{"text":""}',
    '{"error":{"message":"audio decode failed"}}',
    '{"segments":[]}',
    '{"error":{"message":"truncated"',
    '{"segments":[{"text":"missing timestamp"}]}',
    '{"segments":[{"start":2,"end":1,"text":"invalid range"}]}',
    'not valid JSON',
  ])('rejects structured transcription response without usable content: %s', async (raw) => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(raw, { status: 200, headers: { 'Content-Type': 'application/json' } })),
    );
    const provider = createProvider(
      baseConfig('openai-compatible', {
        baseUrl: 'http://127.0.0.1:9/v1',
        transcriptionModel: 'whisper-1',
        supportsAsr: true,
      }),
    );
    await expect(
      provider.transcribe!(
        { mime: 'audio/webm', bytes: new Uint8Array([1]) },
        ctx,
        new AbortController().signal,
      ),
    ).rejects.toMatchObject({ kind: 'invalid_response' });
  });

  it.each(['{"error":', '[{"text":'])('rejects truncated JSON even without a JSON header: %s', async body => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(body)));
    const provider = createProvider(baseConfig('openai-compatible', { baseUrl: 'http://127.0.0.1:9/v1', supportsAsr: true }));
    await expect(provider.transcribe!({ mime: 'audio/webm', bytes: new Uint8Array([1]) }, ctx, new AbortController().signal))
      .rejects.toMatchObject({ kind: 'invalid_response' });
  });

  it('keeps only usable timed segments when a response mixes valid and malformed rows', async () => {
    const valid = { start: 0, end: 1.5, text: 'Valid text' };
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({
      segments: [null, { text: 'untimed' }, valid, { start: 3, end: 1, text: 'bad' }],
    })));
    const provider = createProvider(baseConfig('openai-compatible', { baseUrl: 'http://127.0.0.1:9/v1', supportsAsr: true }));
    await expect(provider.transcribe!({ mime: 'audio/webm', bytes: new Uint8Array([1]) }, ctx, new AbortController().signal))
      .resolves.toEqual({ text: 'Valid text', segments: [valid] });
  });

  it.each(['[Music] is playing', 'a line of plain text'])('keeps compatible text responses: %s', async text => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(text, { headers: { 'Content-Type': 'text/plain' } })));
    const provider = createProvider(baseConfig('openai-compatible', { baseUrl: 'http://127.0.0.1:9/v1', supportsAsr: true }));
    await expect(provider.transcribe!({ mime: 'audio/webm', bytes: new Uint8Array([1]) }, ctx, new AbortController().signal))
      .resolves.toEqual({ text });
  });
});

describe('provider HTTP odds (M-77)', () => {
  it('RETRYABLE_HTTP drives ProviderError.retryable', () => {
    expect(RETRYABLE_HTTP.has('rate_limit')).toBe(true);
    expect(new ProviderError('rate_limit', 'quota').retryable).toBe(true);
    expect(new ProviderError('server', 'oops').retryable).toBe(true);
    expect(new ProviderError('auth', 'no').retryable).toBe(false);
  });

  it('parseRetryAfterMs reads delta-seconds and HTTP-date, capped at 30s', () => {
    // HTTP dates have second precision. Pin the clock between constructing
    // the header and reading it, even if the worker is descheduled.
    vi.useFakeTimers({ now: Date.UTC(2026, 0, 1), toFake: ['Date'] });
    expect(parseRetryAfterMs(new Response('', { headers: { 'Retry-After': '2' } }))).toBe(2000);
    expect(parseRetryAfterMs(new Response('', { headers: { 'Retry-After': '120' } }))).toBe(30_000);
    const future = new Date(Date.now() + 5_000).toUTCString();
    const response = new Response('', { headers: { 'Retry-After': future } });
    const fromDate = parseRetryAfterMs(response);
    expect(fromDate).toBeGreaterThan(0);
    expect(fromDate).toBeLessThanOrEqual(30_000);
    expect(fromDate).toBe(5_000);
    vi.setSystemTime(Date.now() + 7_990);
    expect(parseRetryAfterMs(response)).toBe(0);
    expect(parseRetryAfterMs(new Response('', { headers: { 'Retry-After': 'nope' } }))).toBeUndefined();
  });

  it('assertHttpBaseUrl rejects javascript: and empty', () => {
    expect(() => assertHttpBaseUrl('javascript:alert(1)')).toThrow(ProviderError);
    try {
      assertHttpBaseUrl('javascript:alert(1)');
    } catch (e) {
      expect((e as ProviderError).kind).toBe('config');
    }
    expect(() => assertHttpBaseUrl('')).toThrow(ProviderError);
    expect(assertHttpBaseUrl('https://api.example.com/v1').protocol).toBe('https:');
  });

  it('honors Retry-After on 429 then succeeds', async () => {
    vi.useFakeTimers();
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ error: { message: 'quota' } }), {
          status: 429,
          headers: { 'Retry-After': '2' },
        }),
      )
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ data: { translations: [{ translatedText: 'ok' }] } }), {
          status: 200,
        }),
      );
    vi.stubGlobal('fetch', fetchMock);
    const provider = createProvider(baseConfig('google-translate'));
    const pending = provider.translateTexts(['a'], ctx, new AbortController().signal);
    await vi.advanceTimersByTimeAsync(1999);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    await expect(pending).resolves.toEqual(['ok']);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });
});
