/**
 * OCR 往返: own cache, vision not 翻译管线, tesseract two-step via injected
 * translateTexts, OCR-only when no Provider.
 */
import { describe, expect, it } from 'vitest';
import { defaultProvider, defaultSettings } from '../src/shared/constants';
import type { ProviderConfig, Settings } from '../src/shared/types';
import { MemoryOcrCache, buildOcrCacheKey } from '../src/ocr/resultCache';
import { cacheFingerprint } from '../src/storage/cache';
import { OcrRoundTrip, OCR_LOCAL_CACHE_PROVIDER, resolveOcrCacheIdentity } from '../src/ocr/roundtrip';
import type { OcrEngine } from '../src/ocr/engine';
import { ProviderError } from '../src/providers/provider';
import type { TranslationProvider } from '../src/providers/provider';

function provider(id = 'a'): ProviderConfig {
  return {
    ...defaultProvider(),
    id,
    name: 'Alpha',
    baseUrl: 'https://example.test/v1',
    apiKey: 'k',
    sourceLanguage: 'English',
    targetLanguage: '简体中文',
    supportsVision: true,
  };
}

function settings(overrides: Partial<Settings> = {}, providers?: ProviderConfig[]): Settings {
  const list = providers ?? [provider()];
  return {
    ...defaultSettings(),
    activeProviderId: list[0]?.id ?? '',
    providers: list,
    cacheEnabled: true,
    imageTranslate: {
      ...defaultSettings().imageTranslate,
      enabled: true,
      engine: 'llm-vision',
    },
    ...overrides,
  };
}

function fakeEngine(
  id: 'llm-vision' | 'tesseract-wasm',
  segments: Array<{ text: string; translation: string }>,
  calls: string[],
): OcrEngine {
  return {
    id,
    recognize: async () => {
      calls.push(id);
      return { engine: id, segments };
    },
  };
}

function make(
  s: Settings,
  extra: Partial<ConstructorParameters<typeof OcrRoundTrip>[0]> & {
    engineSegments?: Array<{ text: string; translation: string }>;
  } = {},
) {
  const cache = extra.cache ?? new MemoryOcrCache();
  const engineCalls: string[] = [];
  const translateCalls: string[][] = [];
  const trip = new OcrRoundTrip({
    getSettings: extra.getSettings ?? (async () => s),
    cache,
    createProvider:
      extra.createProvider ??
      ((c) =>
        ({
          config: c,
          translateTexts: async (texts) => texts.map((t) => `译:${t}`),
          translateImage: async () => '[]',
        }) as TranslationProvider),
    translateTexts:
      extra.translateTexts ??
      (async (texts) => {
        translateCalls.push(texts);
        return texts.map((t) => `译:${t}`);
      }),
    fetchImage:
      extra.fetchImage ??
      (async () => ({ buffer: new Uint8Array([1, 2, 3]).buffer, mime: 'image/png' })),
    prepareImage: extra.prepareImage,
    prepareDataUrl: extra.prepareDataUrl ?? (async () => 'data:image/png;base64,AA'),
    createEngine:
      extra.createEngine ??
      ((id) =>
        fakeEngine(
          id,
          extra.engineSegments ?? [{ text: 'HELLO', translation: id === 'llm-vision' ? '你好' : '' }],
          engineCalls,
        )),
  });
  return { trip, cache, engineCalls, translateCalls };
}

const input = {
  url: 'https://example.test/a.png',
  signal: new AbortController().signal,
};

describe('OcrRoundTrip', () => {
  it('returns cache hits without calling the engine', async () => {
    const cache = new MemoryOcrCache();
    const key = buildOcrCacheKey({
      providerId: 'a',
      engineId: 'llm-vision',
      sourceLanguage: 'English',
      targetLanguage: '简体中文',
      glossaryVersion: 0,
      identity: 'img|deadbeef',
    });
    await cache.put(key, [{ text: 'CACHED', translation: '缓存' }]);
    const { trip, engineCalls } = make(settings(), {
      cache,
      fetchImage: async () => {
        const bytes = new Uint8Array([9, 9, 9]);
        return { buffer: bytes.buffer, mime: 'image/png' };
      },
    });
    // sha256 of [9,9,9] won't match deadbeef — seed after first miss by putting with real hash is hard.
    // Instead: run once to populate, then again.
    const first = await trip.recognize(input);
    expect(first.ok && first.cached).toBe(false);
    expect(engineCalls.length).toBe(1);
    const second = await trip.recognize(input);
    expect(second.ok && second.cached).toBe(true);
    if (second.ok) expect(second.segments[0].text).toBe('HELLO');
    expect(engineCalls.length).toBe(1);
  });

  it('reprocesses the same image after changing only the edge limit or only the endpoint', async () => {
    const s = settings();
    const prepared: number[] = [];
    const { trip, engineCalls } = make(s, {
      prepareDataUrl: async (_buffer, _mime, edge) => {
        prepared.push(edge);
        return 'data:image/png;base64,AA';
      },
    });
    const hits: boolean[] = [];
    const run = async () => {
      const res = await trip.recognize(input);
      expect(res.ok).toBe(true);
      if (res.ok) hits.push(res.cached);
    };
    await run();
    s.imageTranslate.maxEdgePx = 8192;
    await run();
    s.providers[0].baseUrl = 'https://different.test/v1';
    await run();
    s.providers[0].apiKey = 'rotated';
    s.providers[0].headers.Authorization = 'other';
    await run();
    expect({ hits, prepared, engineCalls }).toEqual({
      hits: [false, false, false, true], prepared: [4096, 8192, 8192],
      engineCalls: ['llm-vision', 'llm-vision', 'llm-vision'],
    });
  });

  it('vision without a Provider fails; tesseract does OCR-only', async () => {
    const vision = make(
      settings({ activeProviderId: '', providers: [], imageTranslate: { ...defaultSettings().imageTranslate, engine: 'llm-vision', enabled: true } }),
    );
    const vis = await vision.trip.recognize(input);
    expect(vis.ok).toBe(false);
    if (!vis.ok) expect(vis.error).toContain('未配置');

    const tessSettings = settings(
      { imageTranslate: { ...defaultSettings().imageTranslate, engine: 'tesseract-wasm', enabled: true } },
      [],
    );
    tessSettings.activeProviderId = '';
    tessSettings.providers = [];
    const tess = make(tessSettings, {
      engineSegments: [{ text: 'ONLY', translation: '' }],
    });
    const rec = await tess.trip.recognize(input);
    expect(rec.ok).toBe(true);
    if (rec.ok) {
      expect(rec.segments[0]).toEqual({ text: 'ONLY', translation: '' });
      expect(tess.translateCalls).toEqual([]);
    }
  });

  it('strips vision think-tags per segment and still succeeds', async () => {
    const { trip, translateCalls } = make(settings(), {
      engineSegments: [
        { text: 'A', translation: '<think>x</think>' },
        { text: 'B', translation: '好' },
      ],
    });
    const res = await trip.recognize(input);
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.segments[0].translation).toBe('');
      expect(res.segments[1].translation).toBe('好');
    }
    expect(translateCalls).toEqual([]);
  });

  it('does not cache segments whose translation was stripped empty (M-33)', async () => {
    const { trip, engineCalls } = make(settings(), {
      engineSegments: [{ text: 'HELLO WORLD', translation: '<think>x</think>' }],
    });
    const first = await trip.recognize(input);
    expect(first.ok).toBe(true);
    if (first.ok) expect(first.segments[0].translation).toBe('');
    expect(engineCalls.length).toBe(1);
    const second = await trip.recognize(input);
    expect(second.ok && second.cached).toBe(false);
    expect(engineCalls.length).toBe(2);
  });

  it('re-sanitizes usable cache hits and retries when cleanup empties a translation (M-33)', async () => {
    const bytes = new Uint8Array([1, 2, 3]);
    const { sha256Hex } = await import('../src/ocr/imagePrep');
    const hash = await sha256Hex(bytes.buffer);
    const cache = new MemoryOcrCache();
    const key = buildOcrCacheKey({
      providerId: 'a',
      engineId: 'llm-vision',
      sourceLanguage: 'English',
      targetLanguage: '简体中文',
      glossaryVersion: 0,
      identity: `img|${hash}`,
      providerFingerprint: cacheFingerprint(provider()),
      translationMode: 'translated',
      model: 'gpt-4o-mini',
      recognitionLanguages: [],
    });
    await cache.put(key, [{ text: 'HELLO', translation: '<think>stale</think>可用' }]);
    const { trip, engineCalls } = make(settings(), { cache });
    const res = await trip.recognize(input);
    expect(res.ok && res.cached).toBe(true);
    if (res.ok) expect(res.segments[0].translation).toBe('可用');
    expect(engineCalls.length).toBe(0);
    await cache.put(key, [{ text: 'HELLO', translation: '<think>stale</think>' }]);
    expect(await trip.recognize(input)).toMatchObject({ ok: true, cached: false, segments: [{ translation: '你好' }] });
    expect(await trip.recognize(input)).toMatchObject({ ok: true, cached: true, segments: [{ translation: '你好' }] });
    expect(engineCalls).toHaveLength(1);
  });

  it('does not read or replace cleaned OCR translations while output cleanup is disabled', async () => {
    const s = settings();
    const { trip, engineCalls } = make(s, { engineSegments: [{ text: 'A', translation: '<think>x</think>译文' }] });
    expect(await trip.recognize(input)).toMatchObject({ cached: false, segments: [{ translation: '译文' }] });
    s.outputSanitize.enabled = false;
    expect(await trip.recognize(input)).toMatchObject({ cached: false, segments: [{ translation: '<think>x</think>译文' }] });
    s.outputSanitize.enabled = true;
    expect(await trip.recognize(input)).toMatchObject({ cached: true, segments: [{ translation: '译文' }] });
    expect(engineCalls).toHaveLength(2);
  });

  it('tesseract two-step uses translateTexts, vision does not', async () => {
    const tess = make(
      settings({ imageTranslate: { ...defaultSettings().imageTranslate, engine: 'tesseract-wasm', enabled: true } }),
      { engineSegments: [{ text: 'Hello', translation: '' }] },
    );
    const rec = await tess.trip.recognize(input);
    expect(rec.ok).toBe(true);
    expect(tess.translateCalls).toEqual([['Hello']]);
    if (rec.ok) expect(rec.segments[0].translation).toBe('译:Hello');

    const vis = make(settings(), { engineSegments: [{ text: 'X', translation: 'Y' }] });
    await vis.trip.recognize(input);
    expect(vis.translateCalls).toEqual([]);
  });

  it('keeps a fallback OCR translation under the primary language identity', async () => {
    const primary = { ...provider('a'), targetLanguage: '中文' };
    const fallback = { ...provider('b'), name: 'Beta', targetLanguage: 'Français' };
    const s = settings(
      { imageTranslate: { ...defaultSettings().imageTranslate, engine: 'tesseract-wasm', enabled: true } },
      [primary, fallback],
    );
    const cache = new MemoryOcrCache();
    const { sha256Hex } = await import('../src/ocr/imagePrep');
    const hash = await sha256Hex(new Uint8Array([1, 2, 3]).buffer);
    const result = make(s, {
      cache,
      engineSegments: [{ text: 'Hello', translation: '' }],
      translateTexts: async (texts) => ({
        translations: texts.map(() => '你好'),
        actualProviderId: 'b',
      }),
    });
    const rec = await result.trip.recognize(input);
    expect(rec.ok).toBe(true);
    const identity = `img|${hash}`;
    const primaryKey = buildOcrCacheKey({
      providerFingerprint: cacheFingerprint(primary),
      providerId: 'a',
      engineId: 'tesseract-wasm',
      sourceLanguage: 'English',
      targetLanguage: '中文',
      glossaryVersion: 0,
      identity,
      translationMode: 'translated',
      model: 'gpt-4o-mini',
      recognitionLanguages: ['eng', 'chi_sim'],
    });
    const fallbackKey = buildOcrCacheKey({
      providerFingerprint: cacheFingerprint(fallback),
      providerId: 'b',
      engineId: 'tesseract-wasm',
      sourceLanguage: 'English',
      targetLanguage: 'Français',
      glossaryVersion: 0,
      identity,
      translationMode: 'translated',
      model: 'gpt-4o-mini',
      recognitionLanguages: ['eng', 'chi_sim'],
    });
    expect(cache.map.has(primaryKey)).toBe(true);
    expect(cache.map.has(fallbackKey)).toBe(false);
  });

  it('separates OCR cache entries by translation mode, model and effective languages', () => {
    const base = {
      providerId: 'a',
      engineId: 'tesseract-wasm' as const,
      sourceLanguage: 'English',
      targetLanguage: '简体中文',
      glossaryVersion: 0,
      identity: 'img|same',
    };
    const translated = buildOcrCacheKey({
      ...base,
      translationMode: 'translated',
      model: 'vision-1',
      recognitionLanguages: ['eng', 'chi_sim'],
    });
    expect(buildOcrCacheKey({
      ...base,
      translationMode: 'ocr-only',
      model: 'vision-1',
      recognitionLanguages: ['eng', 'chi_sim'],
    })).not.toBe(translated);
    expect(buildOcrCacheKey({
      ...base,
      translationMode: 'translated',
      model: 'vision-1',
      recognitionLanguages: ['eng'],
    })).not.toBe(translated);
    expect(buildOcrCacheKey({
      ...base,
      translationMode: 'translated',
      model: 'vision-2',
      recognitionLanguages: ['eng', 'chi_sim'],
    })).not.toBe(translated);
    expect(buildOcrCacheKey({
      ...base,
      translationMode: 'translated',
      model: 'vision-1',
      recognitionLanguages: ['chi_sim', 'eng'],
    })).toBe(translated);
  });

  it('reruns recognition only for a different language set or translation mode', async () => {
    const s = settings();
    s.imageTranslate.engine = 'tesseract-wasm';
    const calls: string[] = [];
    const { trip, translateCalls } = make(s, {
      createEngine: (id, langs) => fakeEngine(id, [{ text: langs.join('+'), translation: '' }], calls),
    });
    s.imageTranslate.tessLangs = ['eng', 'chi_sim'];
    expect(await trip.recognize(input)).toMatchObject({ cached: false, segments: [{ translation: '译:eng+chi_sim' }] });
    s.imageTranslate.tessLangs = ['chi_sim', 'eng'];
    expect(await trip.recognize(input)).toMatchObject({ cached: true, segments: [{ translation: '译:eng+chi_sim' }] });
    s.imageTranslate.tessLangs = ['eng'];
    expect(await trip.recognize(input)).toMatchObject({ cached: false, segments: [{ translation: '译:eng' }] });
    s.providers[0].enabled = false;
    expect(await trip.recognize(input)).toMatchObject({ cached: false, recognitionOnly: true, segments: [{ text: 'eng', translation: '' }] });
    expect(await trip.recognize(input)).toMatchObject({ cached: true, recognitionOnly: true, segments: [{ text: 'eng', translation: '' }] });
    expect(calls).toHaveLength(3);
    expect(translateCalls).toEqual([['eng+chi_sim'], ['eng']]);
  });

  it('restores OCR boxes to the original image after downsampling', async () => {
    const result = make(settings(), {
      prepareImage: async () => ({ dataUrl: 'data:image/jpeg;base64,AA', scaleX: 2, scaleY: 3 }),
      createEngine: () => ({
        id: 'llm-vision',
        recognize: async () => ({
          engine: 'llm-vision',
          segments: [{ text: 'BOX', translation: '框', bbox: { x0: 1, y0: 2, x1: 5, y1: 6 } }],
        }),
      }),
    });
    const response = await result.trip.recognize(input);
    expect(response.ok).toBe(true);
    if (response.ok) {
      expect(response.segments[0].bbox).toEqual({ x0: 2, y0: 6, x1: 10, y1: 18 });
    }
  });

  it('keeps OCR source text and marks partial second-step translation failures', async () => {
    const result = make(
      settings({ imageTranslate: { ...defaultSettings().imageTranslate, engine: 'tesseract-wasm', enabled: true } }),
      {
        translateTexts: async () => ({
          translations: ['译:A', ''],
          errors: [{ index: 1, kind: 'server', message: '服务暂时不可用' }],
        }),
        engineSegments: [
          { text: 'A', translation: '' },
          { text: 'B', translation: '' },
        ],
      },
    );
    const response = await result.trip.recognize(input);
    expect(response.ok).toBe(true);
    if (response.ok) {
      expect(response.translationStatus).toBe('partial');
      expect(response.translationError).toContain('服务暂时不可用');
      expect(response.segments).toEqual([
        { text: 'A', translation: '译:A' },
        { text: 'B', translation: '', translationError: '服务暂时不可用' },
      ]);
    }
    expect((result.cache as MemoryOcrCache).map.size).toBe(0);
  });

  it('returns a failed translation status when the whole second step throws', async () => {
    const result = make(
      settings({ imageTranslate: { ...defaultSettings().imageTranslate, engine: 'tesseract-wasm', enabled: true } }),
      {
        translateTexts: async () => {
          throw new ProviderError('server', '翻译服务不可用');
        },
        engineSegments: [{ text: 'A', translation: '' }],
      },
    );
    const response = await result.trip.recognize(input);
    expect(response.ok).toBe(true);
    if (response.ok) {
      expect(response.translationStatus).toBe('failed');
      expect(response.translationError).toBe('翻译服务不可用');
      expect(response.segments[0]).toMatchObject({
        text: 'A',
        translation: '',
        translationError: '翻译服务不可用',
      });
    }
  });

  it('does not failover vision failures', async () => {
    const { trip } = make(settings(), {
      createEngine: () => ({
        id: 'llm-vision',
        recognize: async () => {
          throw new ProviderError('network', 'vision down');
        },
      }),
    });
    const res = await trip.recognize(input);
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.kind).toBe('network');
  });

  it('does not cache OCR results after abort (M-58)', async () => {
    const ac = new AbortController();
    let finish!: (value: { engine: 'tesseract-wasm'; segments: Array<{ text: string; translation: string }> }) => void;
    let started!: () => void;
    const startedAt = new Promise<void>((resolve) => {
      started = resolve;
    });
    const { trip, cache } = make(
      settings({ imageTranslate: { ...defaultSettings().imageTranslate, engine: 'tesseract-wasm', enabled: true } }),
      {
        createEngine: () => ({
          id: 'tesseract-wasm',
          recognize: () =>
            new Promise((resolve) => {
              finish = resolve;
              started();
            }),
        }),
        translateTexts: async (texts) => texts.map((t) => `译:${t}`),
      },
    );
    const pending = trip.recognize({ url: 'https://example.test/a.png', signal: ac.signal });
    await startedAt;
    ac.abort();
    finish({ engine: 'tesseract-wasm', segments: [{ text: 'HELLO', translation: '' }] });
    const res = await pending;
    expect(res.ok).toBe(false);
    expect((cache as MemoryOcrCache).map.size).toBe(0);
  });

  it('uses provided cacheIdentity without hashing the image (M-89)', async () => {
    let hashed = 0;
    const id = await resolveOcrCacheIdentity(
      { cacheIdentity: 'pdf|p1|s0', url: 'https://example.test/a.png' },
      new Uint8Array([1, 2, 3]).buffer,
      async () => {
        hashed += 1;
        return 'should-not-run';
      },
    );
    expect(id).toBe('pdf|p1|s0');
    expect(hashed).toBe(0);

    const cache = new MemoryOcrCache();
    const key = buildOcrCacheKey({
      providerId: 'a',
      engineId: 'llm-vision',
      sourceLanguage: 'English',
      targetLanguage: '简体中文',
      glossaryVersion: 0,
      identity: 'pdf|p1|s0',
      providerFingerprint: cacheFingerprint(provider()),
      translationMode: 'translated',
      model: 'gpt-4o-mini',
      recognitionLanguages: [],
    });
    await cache.put(key, [{ text: 'FROM-ID', translation: '来自身份' }]);
    const { trip, engineCalls } = make(settings(), { cache });
    const res = await trip.recognize({ ...input, cacheIdentity: 'pdf|p1|s0' });
    expect(res.ok && res.cached).toBe(true);
    if (res.ok) expect(res.segments[0].text).toBe('FROM-ID');
    expect(engineCalls.length).toBe(0);
  });

  it('caches tesseract OCR-only results under ocr-local when no provider (M-89)', async () => {
    const tessSettings = settings(
      { imageTranslate: { ...defaultSettings().imageTranslate, engine: 'tesseract-wasm', enabled: true } },
      [],
    );
    tessSettings.activeProviderId = '';
    tessSettings.providers = [];
    const { trip, engineCalls } = make(tessSettings, {
      engineSegments: [{ text: 'ONLY', translation: '' }],
    });
    const first = await trip.recognize(input);
    expect(first.ok && first.cached).toBe(false);
    if (first.ok) expect(first.segments[0].translation).toBe('');
    expect(engineCalls.length).toBe(1);
    const second = await trip.recognize(input);
    expect(second.ok && second.cached).toBe(true);
    if (second.ok) expect(second.segments[0].text).toBe('ONLY');
    expect(engineCalls.length).toBe(1);

    const { sha256Hex } = await import('../src/ocr/imagePrep');
    const hash = await sha256Hex(new Uint8Array([1, 2, 3]).buffer);
    const key = buildOcrCacheKey({
      providerId: OCR_LOCAL_CACHE_PROVIDER,
      engineId: 'tesseract-wasm',
      sourceLanguage: tessSettings.defaultSourceLanguage,
      targetLanguage: tessSettings.defaultTargetLanguage,
      glossaryVersion: tessSettings.glossaryVersion,
      identity: `img|${hash}`,
      translationMode: 'ocr-only',
      model: '',
      recognitionLanguages: ['eng', 'chi_sim'],
    });
    const seeded = make(tessSettings, {
      cache: new MemoryOcrCache(),
      engineSegments: [{ text: 'ONLY', translation: '' }],
    });
    await seeded.cache.put(key, [{ text: 'ONLY', translation: '' }]);
    const hit = await seeded.trip.recognize(input);
    expect(hit.ok && hit.cached).toBe(true);
  });
});
