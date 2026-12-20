/**
 * M-18: custom-http provider against a mock JSON API.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import '../src/providers/custom-http';
import { createProvider } from '../src/providers/provider';
import { validateImportedSettings } from '../src/storage/settings';
import type { ProviderConfig } from '../src/shared/types';

afterEach(() => {
  vi.unstubAllGlobals();
});

function config(extra: Partial<ProviderConfig> = {}): ProviderConfig {
  return {
    id: 'ch',
    name: 'Custom',
    type: 'custom-http',
    baseUrl: 'http://127.0.0.1:9/translate',
    apiKey: 'test-key',
    model: '',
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
    method: 'POST',
    bodyTemplate: '{ "q": {{texts}}, "from": "{{sourceLanguage}}", "to": "{{targetLanguage}}" }',
    responsePath: 'data.translations',
    ...extra,
  };
}

const ctx = { sourceLanguage: 'English', targetLanguage: '简体中文' };

describe('custom-http translateTexts', () => {
  it('rejects body credentials with GET before import and before any request', async () => {
    const invalid = config({ method: 'GET', apiKeyPlacement: 'body' });
    const stub = vi.fn();
    vi.stubGlobal('fetch', stub);
    expect(validateImportedSettings({ providers: [config(), { ...invalid, id: 'two' }] })).toBeNull();
    await expect(createProvider(invalid).translateTexts(['a'], ctx, new AbortController().signal))
      .rejects.toMatchObject({ kind: 'config', message: expect.stringMatching(/GET.*Body/) });
    expect(stub).not.toHaveBeenCalled();
  });

  it.each(['GET', 'POST'] as const)('preserves endpoint slashes and %s credentials', async method => {
    const url = 'http://127.0.0.1:9/custom/?path=foo/';
    const stub = vi.fn<typeof fetch>().mockResolvedValue(Response.json({ data: { translations: ['ok'] } }));
    vi.stubGlobal('fetch', stub);
    const provider = createProvider(config({ method, baseUrl: url, apiKeyPlacement: method === 'GET' ? 'header' : 'body' }));
    expect(await provider.translateTexts(['a'], ctx, new AbortController().signal)).toEqual(['ok']);
    const [input, init] = stub.mock.calls[0];
    expect(init?.method).toBe(method);
    expect(String(input).startsWith(url)).toBe(true);
    if (method === 'GET') {
      expect(new Headers(init?.headers).get('Authorization')).toBe('Bearer test-key');
      expect(init?.body).toBeUndefined();
    } else {
      expect(JSON.parse(String(init?.body))).toMatchObject({ api_key: 'test-key', q: ['a'] });
    }
  });

  it('posts the rendered body and reads responsePath', async () => {
    const captured: { url: string; body: Record<string, unknown> }[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        expect(init?.method).toBe('POST');
        captured.push({
          url: typeof input === 'string' ? input : input.toString(),
          body: JSON.parse(String(init?.body)),
        });
        return new Response(
          JSON.stringify({ data: { translations: ['[gw] Hello', '[gw] Second'] } }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }),
    );
    const provider = createProvider(config());
    const out = await provider.translateTexts(
      ['Hello', 'Second'],
      ctx,
      new AbortController().signal,
    );
    expect(captured[0].url).toBe('http://127.0.0.1:9/translate');
    expect(captured[0].body).toEqual({ q: ['Hello', 'Second'], from: 'English', to: '简体中文' });
    expect(out).toEqual(['[gw] Hello', '[gw] Second']);
  });

  it('passes labels and matched terms as escaped template data', async () => {
    const stub = vi.fn<typeof fetch>().mockResolvedValue(Response.json({ data: { translations: ['译文'] } }));
    vi.stubGlobal('fetch', stub);
    const provider = createProvider(config({
      bodyTemplate: '{"q":{{texts}},"title":"{{documentTitle}}","section":"{{section}}","terms":"{{glossary}}"}',
    }));
    await provider.translateTexts(['Use {{section}}.'], {
      ...ctx, documentContext: { title: '"Atlas"', section: 'Setup' }, glossary: 'Atlas = 星图',
    }, new AbortController().signal);
    expect(JSON.parse(String(stub.mock.calls[0][1]?.body))).toEqual({
      q: ['Use {{section}}.'], title: '"Atlas"', section: 'Setup', terms: 'Atlas = 星图',
    });
  });

  it('keeps dollar signs, quotes, newlines, and literal placeholders in source text', async () => {
    const stub = vi.fn<typeof fetch>().mockResolvedValue(
      Response.json({ data: { translations: ['译文'] } }),
    );
    vi.stubGlobal('fetch', stub);
    const provider = createProvider(config({
      bodyTemplate: '{"q":{{texts}},"note":"{{domain}}","target":"{{targetLanguage}}"}',
    }));
    const source = 'Pay $$ today\n"quote" {{domain}} {{targetLanguage}} {{text}}';
    await provider.translateTexts([source], { ...ctx, domain: 'literal {{domain}}' }, new AbortController().signal);
    expect(JSON.parse(String(stub.mock.calls[0][1]?.body))).toEqual({
      q: [source],
      note: 'literal {{domain}}',
      target: '简体中文',
    });
  });

  it('puts text/q/source/target on the query string for GET (M-77)', async () => {
    const captured: { url: string; method: string | undefined; body: unknown }[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        captured.push({
          url: typeof input === 'string' ? input : input.toString(),
          method: init?.method,
          body: init?.body,
        });
        return new Response(JSON.stringify({ data: { translations: ['hi'] } }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }),
    );
    const provider = createProvider(config({ method: 'GET', bodyTemplate: '' }));
    const out = await provider.translateTexts(['Hello'], ctx, new AbortController().signal);
    expect(out).toEqual(['hi']);
    expect(captured[0].method).toBe('GET');
    expect(captured[0].body).toBeUndefined();
    const parsed = new URL(captured[0].url);
    expect(parsed.searchParams.get('text')).toBe('Hello');
    expect(parsed.searchParams.get('q')).toBe('Hello');
    expect(parsed.searchParams.get('source')).toBe('English');
    expect(parsed.searchParams.get('target')).toBe('简体中文');
  });

  it('rejects javascript: baseUrl (M-77)', async () => {
    const provider = createProvider(config({ baseUrl: 'javascript:alert(1)' }));
    await expect(
      provider.translateTexts(['Hello'], ctx, new AbortController().signal),
    ).rejects.toMatchObject({ kind: 'config' });
  });
});
