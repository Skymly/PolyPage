/**
 * 转写并翻译: transcribe then 翻译管线; partials are source-only.
 */
import { describe, expect, it, vi } from 'vitest';
import { OpenAICompatibleProvider } from '../src/providers/openai-compatible';
import { defaultProvider, defaultSettings } from '../src/shared/constants';
import type { ProviderConfig, Settings } from '../src/shared/types';
import { ProviderError } from '../src/providers/provider';
import type { TranslationProvider } from '../src/providers/provider';
import { AsrRoundTrip } from '../src/asr/roundtrip';

function provider(): ProviderConfig {
  return {
    ...defaultProvider(),
    id: 'a',
    name: 'Alpha',
    baseUrl: 'https://example.test/v1',
    apiKey: 'k',
    sourceLanguage: 'English',
    targetLanguage: '简体中文',
    supportsAsr: true,
  };
}

function settings(): Settings {
  const p = provider();
  return {
    ...defaultSettings(),
    activeProviderId: p.id,
    providers: [p],
    asr: { ...defaultSettings().asr, enabled: true, streaming: true, maxUploadMb: 8 },
  };
}

const input = {
  mime: 'audio/webm',
  bytes: new Uint8Array([1, 2, 3]),
  windowStart: 0,
  windowDuration: 10,
  signal: new AbortController().signal,
};

describe('AsrRoundTrip', () => {
  it.each([
    ['ja', 'en', 'ja'], ['日语', 'en', 'ja'], ['auto', 'en', 'en'],
    ['auto', 'und', null], ['auto', 'zz', null], ['auto', 'unknown', null],
  ])('sends the correct FormData language for %s + %s', async (configured, page, expected) => {
    const current = settings();
    current.providers[0].sourceLanguage = configured!;
    const submitted: Array<FormDataEntryValue | null> = [];
    const http = vi.spyOn(globalThis, 'fetch').mockImplementation(async (_, init) => {
      submitted.push((init?.body as FormData).get('language'));
      return Response.json({ text: 'Test.' });
    });
    try {
      const trip = new AsrRoundTrip({
        getSettings: async () => current, createProvider: cfg => new OpenAICompatibleProvider(cfg),
        translateTexts: async texts => texts,
      });
      expect((await trip.transcribeAndTranslate({ ...input, languageHint: page! })).ok).toBe(true);
      expect(submitted).toEqual([expected]);
    } finally { http.mockRestore(); }
  });

  it('does not upload after cancellation during settings or start translation after a late transcript', async () => {
    const transcribe = vi.fn(async () => ({ text: 'late transcript' }));
    const translateTexts = vi.fn(async (texts: string[]) => texts);
    const trip = new AsrRoundTrip({
      getSettings: async () => settings(),
      createProvider: config => ({ config, translateTexts, transcribe }),
      translateTexts,
    });
    const a = new AbortController();
    const first = trip.transcribeAndTranslate({ ...input, signal: a.signal });
    a.abort();
    expect(await first).toMatchObject({ ok: false, kind: 'aborted' });
    expect(transcribe).not.toHaveBeenCalled();
    const b = new AbortController();
    const second = trip.transcribeAndTranslate({ ...input, signal: b.signal });
    await Promise.resolve();
    expect(transcribe).toHaveBeenCalledOnce();
    b.abort();
    expect(await second).toMatchObject({ ok: false, kind: 'aborted' });
    expect(translateTexts).not.toHaveBeenCalled();
  });
  it('transcribes then translates cue texts', async () => {
    const translated: string[][] = [];
    const trip = new AsrRoundTrip({
      getSettings: async () => settings(),
      createProvider: (c) =>
        ({
          config: c,
          translateTexts: async (texts) => texts,
          transcribe: async () => ({ text: 'Hello world.', segments: [{ start: 0, end: 2, text: 'Hello world.' }] }),
        }) as TranslationProvider,
      translateTexts: async (texts) => {
        translated.push(texts);
        return texts.map((t) => `译:${t}`);
      },
    });
    const res = await trip.transcribeAndTranslate(input);
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.cues).toEqual([{ start: 0, end: 2, text: 'Hello world.', translation: '译:Hello world.' }]);
    }
    expect(translated).toEqual([['Hello world.']]);
  });

  it('prefers the configured audio source language over the page hint', async () => {
    let hint: string | undefined;
    const current = settings();
    current.providers = [{ ...provider(), sourceLanguage: 'ja' }];
    current.activeProviderId = 'a';
    const trip = new AsrRoundTrip({
      getSettings: async () => current,
      createProvider: (c) =>
        ({
          config: c,
          translateTexts: async (texts) => texts,
          transcribe: async (_input, ctx) => {
            hint = ctx.languageHint;
            return { text: 'こんにちは', segments: [{ start: 0, end: 1, text: 'こんにちは' }] };
          },
        }) as TranslationProvider,
      translateTexts: async (texts) => texts,
    });
    await trip.transcribeAndTranslate({ ...input, languageHint: 'en' });
    expect(hint).toBe('ja');

    current.providers = [{ ...provider(), sourceLanguage: 'auto' }];
    hint = undefined;
    await trip.transcribeAndTranslate({ ...input, languageHint: 'en' });
    expect(hint).toBe('en');
    await trip.transcribeAndTranslate({ ...input, languageHint: 'not-a-language' });
    expect(hint).toBeUndefined();
  });

  it('keeps source cues when translation throws', async () => {
    const trip = new AsrRoundTrip({
      getSettings: async () => settings(),
      createProvider: (c) =>
        ({
          config: c,
          translateTexts: async (texts) => texts,
          transcribe: async () => ({ text: 'Hi.', segments: [{ start: 0, end: 1, text: 'Hi.' }] }),
        }) as TranslationProvider,
      translateTexts: async () => {
        throw new Error('pipeline down');
      },
    });
    const res = await trip.transcribeAndTranslate(input);
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.cues[0].text).toBe('Hi.');
      expect(res.cues[0].translation).toBeUndefined();
    }
  });

  it('marks per-cue translation failures instead of treating empty text as success', async () => {
    const trip = new AsrRoundTrip({
      getSettings: async () => settings(),
      createProvider: (c) =>
        ({
          config: c,
          translateTexts: async (texts) => texts,
          transcribe: async () => ({
            text: 'One. Two.',
            segments: [
              { start: 0, end: 1, text: 'One.' },
              { start: 1, end: 2, text: 'Two.' },
            ],
          }),
        }) as TranslationProvider,
      translateTexts: async () => ({
        translations: ['一。', ''],
        errors: [{ index: 1, kind: 'server', message: '第二句失败' }],
      }),
    });
    const res = await trip.transcribeAndTranslate(input);
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.translationStatus).toBe('partial');
      expect(res.translationError).toContain('第二句失败');
      expect(res.cues).toEqual([
        { start: 0, end: 1, text: 'One.', translation: '一。' },
        { start: 1, end: 2, text: 'Two.', translationError: '第二句失败' },
      ]);
    }
  });

  it('does not failover a transcribe network error', async () => {
    const trip = new AsrRoundTrip({
      getSettings: async () => settings(),
      createProvider: (c) =>
        ({
          config: c,
          translateTexts: async (texts) => texts,
          transcribe: async () => {
            throw new ProviderError('network', 'asr down');
          },
        }) as TranslationProvider,
      translateTexts: async () => ['nope'],
    });
    const res = await trip.transcribeAndTranslate(input);
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.kind).toBe('network');
  });

  it('emits source-only partials', async () => {
    const partials: Array<{ text: string }>[] = [];
    const trip = new AsrRoundTrip({
      getSettings: async () => settings(),
      createProvider: (c) =>
        ({
          config: c,
          translateTexts: async (texts) => texts,
          transcribe: async () => ({ text: 'Final.', segments: [{ start: 0, end: 3, text: 'Final.' }] }),
          transcribeStream: async (_input, _ctx, onPartial) => {
            onPartial({ text: 'Hel', segments: [{ start: 0, end: 1, text: 'Hel' }] });
            return { text: 'Final.', segments: [{ start: 0, end: 3, text: 'Final.' }] };
          },
        }) as TranslationProvider,
      translateTexts: async (texts) => texts.map((t) => `译:${t}`),
    });
    const res = await trip.transcribeAndTranslate({
      ...input,
      emitPartials: true,
      onPartial: (cues) => {
        partials.push(cues);
      },
    });
    expect(partials[0][0]).toEqual({ start: 0, end: 1, text: 'Hel' });
    expect(res.ok && res.cues[0].translation).toBe('译:Final.');
  });

  it('rejects a Whisper-only gateway before uploading when no text fallback exists', async () => {
    const native = {
      ...defaultProvider(),
      id: 'whisper',
      name: 'Whisper gateway',
      type: 'native-host' as const,
      baseUrl: '',
      hostName: 'com.skymly.polypage.gateway',
      backend: 'whisper',
    };
    const current = { ...settings(), activeProviderId: native.id, providers: [native] };
    let transcribed = false;
    const trip = new AsrRoundTrip({
      getSettings: async () => current,
      createProvider: (config) =>
        ({
          config,
          translateTexts: async (texts) => texts,
          transcribe: async () => {
            transcribed = true;
            return { text: 'never uploaded' };
          },
          capabilities: async () => ({
            protocol: 2,
            supportsAsr: true,
            supportsText: false,
          }),
        }) as TranslationProvider,
      translateTexts: async () => ['should not run'],
    });

    const res = await trip.transcribeAndTranslate(input);
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.error).toContain('文本翻译服务');
    expect(transcribed).toBe(false);
  });

  it('uses a configured text fallback after a Whisper gateway transcription', async () => {
    const native = {
      ...defaultProvider(),
      id: 'whisper',
      name: 'Whisper gateway',
      type: 'native-host' as const,
      baseUrl: '',
      hostName: 'com.skymly.polypage.gateway',
      backend: 'whisper',
      fallbackProviderId: 'text',
    };
    const text = { ...provider(), id: 'text', name: 'Text fallback' };
    const current = {
      ...settings(),
      activeProviderId: native.id,
      providers: [native, text],
    };
    const trip = new AsrRoundTrip({
      getSettings: async () => current,
      createProvider: (config) =>
        ({
          config,
          translateTexts: async (texts) => texts,
          transcribe: async () => ({
            text: 'Hello.',
            segments: [{ start: 0, end: 1, text: 'Hello.' }],
          }),
          capabilities: async () => ({
            protocol: 2,
            supportsAsr: true,
            supportsText: false,
          }),
        }) as TranslationProvider,
      translateTexts: async (texts) => texts.map((value) => `译:${value}`),
    });

    const res = await trip.transcribeAndTranslate(input);
    expect(res.ok).toBe(true);
    if (res.ok) expect(res.cues[0].translation).toBe('译:Hello.');
  });
});
