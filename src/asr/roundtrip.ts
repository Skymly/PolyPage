/**
 * 转写并翻译 — captured audio window to timed cues with optional 译文.
 * Capture stays in the page. Transcription is not 翻译管线; cue text is.
 */
import { normalizeTranscript } from './engine';
import { toProviderError } from '../providers/provider';
import type { TranslationProvider } from '../providers/provider';
import type { ErrorKind, ProviderConfig, Settings, TranslationStageStatus } from '../shared/types';
import { buildContext, buildFailoverChain, isProviderConfigured } from '../translation/context';
import { resolveLanguageCode } from '../shared/langCodes';
import type { AsrResponse } from '../messaging/messages';
import { providerSupportsAsr } from '../providers/provider';
import type { GatewayCapabilities } from '../shared/nativeRpc';

export interface AsrRoundTripInput {
  mime: string;
  bytes: Uint8Array;
  windowStart: number;
  windowDuration: number;
  languageHint?: string;
  signal: AbortSignal;
  emitPartials?: boolean;
  onPartial?: (cues: Array<{ start: number; end: number; text: string }>) => void | Promise<void>;
}

export interface AsrRoundTripDeps {
  getSettings: (force?: boolean) => Promise<Settings>;
  createProvider: (config: ProviderConfig) => TranslationProvider;
  translateTexts: (texts: string[], signal: AbortSignal) => Promise<string[] | {
    translations: string[];
    errors?: Array<{ index: number; kind?: ErrorKind; message: string }>;
  }>;
  recordStat?: (providerId: string, ok: boolean, latencyMs: number, error?: string) => void;
}

function audioLanguage(source: string, page?: string): string | undefined {
  const candidate = resolveLanguageCode(source) ?? page;
  const code = candidate?.trim().toLowerCase().match(/^([a-z]{2})(?:[-_][a-z]{2,4})?$/)?.[1];
  if (!code) return undefined;
  // Language names and BCP 47 variants are accepted in settings; Whisper takes ISO 639-1.
  return new Intl.DisplayNames('en', { type: 'language', fallback: 'none' }).of(code) ? code : undefined;
}

const cancelled = { ok: false, kind: 'aborted', error: '请求已取消' } as const;

export class AsrRoundTrip {
  constructor(private readonly deps: AsrRoundTripDeps) {}

  async transcribeAndTranslate(input: AsrRoundTripInput): Promise<AsrResponse> {
    const settings = await this.deps.getSettings(true);
    if (input.signal.aborted) return cancelled;
    if (!settings.asr.enabled) {
      return { ok: false, kind: 'config', error: '语音转写已在设置中关闭' };
    }
    const provider = settings.providers.find((p) => p.id === settings.activeProviderId);
    if (!provider || !isProviderConfigured(provider)) {
      return { ok: false, kind: 'config', error: '翻译服务未配置或已禁用' };
    }
    let instance: TranslationProvider;
    try {
      instance = this.deps.createProvider(provider);
    } catch (e) {
      return { ok: false, kind: 'config', error: toProviderError(e).message };
    }
    if (!providerSupportsAsr(instance) || typeof instance.transcribe !== 'function') {
      return { ok: false, kind: 'config', error: '当前翻译服务不支持转写' };
    }
    if (provider.type === 'native-host') {
      const capabilityProbe = instance as TranslationProvider & {
        capabilities?: (signal?: AbortSignal) => Promise<GatewayCapabilities>;
      };
      if (typeof capabilityProbe.capabilities === 'function') {
        let capabilities: GatewayCapabilities;
        try {
          capabilities = await capabilityProbe.capabilities(input.signal);
          if (input.signal.aborted) return cancelled;
        } catch (e) {
          if (input.signal.aborted) return cancelled;
          return { ok: false, kind: 'config', error: toProviderError(e).message };
        }
        if ((capabilities.protocol ?? 1) < 2 || capabilities.supportsAsr !== true) {
          return { ok: false, kind: 'config', error: '当前网关后端不支持转写，音频尚未上传' };
        }
        const hasTextFallback = buildFailoverChain(settings, provider.id).some((id) => {
          const candidate = settings.providers.find((item) => item.id === id);
          return candidate && candidate.type !== 'native-host' && isProviderConfigured(candidate);
        });
        if (capabilities.supportsText === false && !hasTextFallback) {
          return {
            ok: false,
            kind: 'config',
            error: '当前网关后端只支持转写；请配置一个文本翻译服务作为回退后再开始',
          };
        }
      }
    }
    const maxBytes = settings.asr.maxUploadMb * 1024 * 1024;
    if (input.bytes.byteLength > maxBytes) {
      return { ok: false, kind: 'config', error: `音频超过上传上限（${settings.asr.maxUploadMb} MB）` };
    }
    const started = Date.now();
    try {
      const base = buildContext(settings, provider);
      const ctx = { ...base, languageHint: audioLanguage(base.sourceLanguage,
        settings.languageDetection === 'off' ? undefined : input.languageHint) };
      const streamingFn = instance.transcribeStream;
      let raw: { text: string; segments?: Array<{ start: number; end: number; text: string }> };
      if (input.emitPartials && typeof streamingFn === 'function') {
        let lastPartial: Promise<void> = Promise.resolve();
        raw = await streamingFn.call(
          instance,
          { mime: input.mime, bytes: input.bytes },
          ctx,
          (partial) => {
            if (input.signal.aborted) return;
            const cues = normalizeTranscript(partial, input.windowStart, input.windowDuration);
            lastPartial = Promise.resolve(
              input.onPartial?.(cues.map((c) => ({ start: c.start, end: c.end, text: c.text }))),
            );
          },
          input.signal,
        );
        await lastPartial;
      } else {
        raw = await instance.transcribe({ mime: input.mime, bytes: input.bytes }, ctx, input.signal);
      }
      if (input.signal.aborted) return cancelled;
      const segments = normalizeTranscript(raw, input.windowStart, input.windowDuration);
      this.deps.recordStat?.(provider.id, true, Date.now() - started);
      const translation = await this.translateCueTexts(segments.map((s) => s.text), input.signal);
      if (input.signal.aborted) return cancelled;
      return {
        ok: true,
        cues: segments.map((c, i) => ({
          start: c.start,
          end: c.end,
          text: c.text,
          ...(translation.translations[i]?.trim()
            ? { translation: translation.translations[i] }
            : {}),
          ...(translation.errors.find((item) => item.index === i)
            ? { translationError: translation.errors.find((item) => item.index === i)!.message }
            : {}),
        })),
        translationStatus: translation.status,
        ...(translation.error ? { translationError: translation.error } : {}),
      };
    } catch (e) {
      if (input.signal.aborted) return cancelled;
      const err = toProviderError(e);
      this.deps.recordStat?.(provider.id, false, Date.now() - started, err.message);
      return { ok: false, kind: err.kind, error: err.message };
    }
  }

  private async translateCueTexts(texts: string[], signal: AbortSignal): Promise<{
    translations: string[];
    errors: Array<{ index: number; kind?: ErrorKind; message: string }>;
    status: TranslationStageStatus;
    error?: string;
  }> {
    if (texts.length === 0) return { translations: [], errors: [], status: 'complete' };
    try {
      const out = await this.deps.translateTexts(texts, signal);
      const translations = Array.isArray(out) ? out : out.translations;
      const errors = Array.isArray(out) ? [] : [...(out.errors ?? [])];
      for (let i = 0; i < texts.length; i += 1) {
        if (typeof translations[i] !== 'string' || translations[i].trim() === '') {
          if (!errors.some((item) => item.index === i)) {
            errors.push({ index: i, kind: 'invalid_response', message: '翻译返回空结果' });
          }
        }
      }
      const translated = texts.map((_, i) => translations[i] ?? '');
      const missing = translated.filter((value) => value.trim() === '').length;
      const status: TranslationStageStatus =
        missing === 0 ? 'complete' : missing === texts.length ? 'failed' : 'partial';
      return {
        translations: translated,
        errors,
        status,
        ...(errors.length > 0
          ? { error: [...new Set(errors.map((item) => item.message.trim()).filter(Boolean))].join('；') }
          : {}),
      };
    } catch (e) {
      const err = toProviderError(e);
      const errors = texts.map((_, index) => ({ index, kind: err.kind, message: err.message }));
      return {
        translations: texts.map(() => ''),
        errors,
        status: 'failed',
        error: err.message,
      };
    }
  }
}
