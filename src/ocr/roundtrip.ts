/**
 * OCR 往返 — one module from image URL to ordered segments.
 *
 * Vision one-step is not 翻译管线 and does not failover. Tesseract two-step
 * sends recognized sentences through an injected translateTexts function.
 */
import { engineNeedsVisionProvider } from './engine';
import { DEFAULT_TESS_LANGS } from '../shared/constants';
import type { OcrEngine } from './engine';
import { LlmVisionEngine } from './llm-vision';
import { TesseractEngine } from './tesseract';
import { buildOcrCacheKey } from './resultCache';
import { cacheFingerprint } from '../storage/cache';
import { hashText } from '../shared/utils';
import type { OcrResultCache } from './resultCache';
import { defaultFetchImage, defaultPrepareImage, sha256Hex } from './imagePrep';
import type { PreparedImage } from './imagePrep';
import { persistSanitizedOutput, sanitizeOptionsFromSettings, sanitizeTranslation } from '../shared/sanitize';
import type {
  ErrorKind,
  OcrEngineId,
  OcrSegment,
  ProviderConfig,
  Settings,
  TranslationStageStatus,
} from '../shared/types';
import { providerSupportsVision, ProviderError, toProviderError } from '../providers/provider';
import type { TranslationContext, TranslationProvider } from '../providers/provider';
import { buildContext, buildFailoverChain, effectiveLanguages, isProviderConfigured } from '../translation/context';
import type { OcrResponse } from '../messaging/messages';

export interface OcrRecognizeInput {
  url: string;
  naturalWidth?: number;
  naturalHeight?: number;
  cacheIdentity?: string;
  signal: AbortSignal;
}

export interface OcrRoundTripDeps {
  getSettings: (force?: boolean) => Promise<Settings>;
  cache: OcrResultCache;
  createProvider: (config: ProviderConfig) => TranslationProvider;
  /** Tesseract two-step only. Production wraps 翻译管线 with immediate: true. */
  translateTexts: (texts: string[], signal: AbortSignal, acceptSettings: (settings: Settings) => boolean) => Promise<string[] | {
    translations: string[];
    errors?: Array<{ index: number; kind?: ErrorKind; message: string }>;
    actualProviderId?: string;
  }>;
  fetchImage?: (
    url: string,
    signal: AbortSignal,
  ) => Promise<{ buffer: ArrayBuffer; mime: string }>;
  prepareDataUrl?: (buffer: ArrayBuffer, mime: string, maxEdgePx: number) => Promise<string>;
  prepareImage?: (
    buffer: ArrayBuffer,
    mime: string,
    maxEdgePx: number,
  ) => Promise<PreparedImage>;
  createEngine?: (
    engineId: OcrEngineId,
    langs: string[],
    provider: TranslationProvider | undefined,
  ) => OcrEngine;
  prepareTesseractLangs?: (tessLangs: string[], extraLangs: string[]) => Promise<string[]>;
  recordStat?: (providerId: string, ok: boolean, latencyMs: number, error?: string) => void;
  logError?: (where: string, kind: ErrorKind, message: string, providerId?: string) => Promise<void> | void;
}

function sanitizeSegmentTranslation(text: string, settings: Settings): string {
  const result = sanitizeTranslation(text, sanitizeOptionsFromSettings(settings));
  return result.ok ? result.text : '';
}

function ocrSegmentsCacheable(segments: OcrSegment[], allowOcrOnly: boolean): boolean {
  if (segments.length === 0) return false;
  return segments.every(s => s.text.trim() !== '' && !s.translationError &&
    (allowOcrOnly ? !s.translation : s.translation.trim() !== ''));
}

interface TextTranslationOutcome {
  translations: string[];
  errors: Array<{ index: number; kind?: ErrorKind; message: string }>;
}

function normalizeTextTranslationOutcome(
  texts: string[],
  result: string[] | { translations: string[]; errors?: Array<{ index: number; kind?: ErrorKind; message: string }> },
): TextTranslationOutcome {
  const translations = Array.isArray(result) ? result : result.translations;
  const errors = Array.isArray(result) ? [] : [...(result.errors ?? [])];
  for (let i = 0; i < texts.length; i += 1) {
    if (typeof translations[i] !== 'string' || translations[i].trim() === '') {
      if (!errors.some((item) => item.index === i)) {
        errors.push({ index: i, kind: 'invalid_response', message: '翻译返回空结果' });
      }
    }
  }
  return {
    translations: texts.map((_, i) => translations[i] ?? ''),
    errors,
  };
}

function translationStatus(
  segments: OcrSegment[],
  recognitionOnly: boolean,
): TranslationStageStatus {
  if (recognitionOnly) return 'recognition-only';
  const missing = segments.filter((segment) => segment.translation.trim() === '').length;
  if (missing === 0) return 'complete';
  return missing === segments.length ? 'failed' : 'partial';
}

function translationErrorText(errors: Array<{ index: number; kind?: ErrorKind; message: string }>): string | undefined {
  const messages = [...new Set(errors.map((item) => item.message.trim()).filter(Boolean))];
  return messages.length > 0 ? messages.join('；') : undefined;
}

function scaleSegmentBox(
  segment: OcrSegment,
  prepared: PreparedImage,
): OcrSegment {
  if (!segment.bbox || (prepared.scaleX === 1 && prepared.scaleY === 1)) return segment;
  return {
    ...segment,
    bbox: {
      x0: segment.bbox.x0 * prepared.scaleX,
      y0: segment.bbox.y0 * prepared.scaleY,
      x1: segment.bbox.x1 * prepared.scaleX,
      y1: segment.bbox.y1 * prepared.scaleY,
    },
  };
}

/** Sentinel cache provider when tesseract runs without a configured Provider (M-89). */
export const OCR_LOCAL_CACHE_PROVIDER = 'ocr-local';

// In memory only. Compare the complete destinations (including credentials)
// so a change while recognizing cannot redirect an image or its text.
function recognitionSettings(settings: Settings): string {
  const id = settings.activeProviderId;
  const route = [id, ...buildFailoverChain(settings, id)].map(key => settings.providers.find(p => p.id === key));
  return JSON.stringify([id, route, settings.defaultSourceLanguage, settings.defaultTargetLanguage,
    settings.imageTranslate, settings.ocrPacks, settings.glossaryVersion, settings.glossary,
    settings.outputSanitize, settings.cacheEnabled, settings.translationMemory, settings.blacklist]);
}

export async function resolveOcrCacheIdentity(
  input: { cacheIdentity?: string; url: string; naturalWidth?: number; naturalHeight?: number },
  buffer: ArrayBuffer,
  hash: (data: ArrayBuffer) => Promise<string | null> = sha256Hex,
): Promise<string> {
  if (input.cacheIdentity) return input.cacheIdentity;
  const contentHash = await hash(buffer);
  return contentHash
    ? `img|${contentHash}`
    : `imgurl|${input.url}|${input.naturalWidth ?? 0}x${input.naturalHeight ?? 0}`;
}

export class OcrRoundTrip {
  constructor(private readonly deps: OcrRoundTripDeps) {}

  async recognize(input: OcrRecognizeInput): Promise<OcrResponse> {
    const settings = await this.deps.getSettings(true);
    const initial = recognitionSettings(settings);
    const acceptSettings = (current: Settings) => recognitionSettings(current) === initial;
    const verifySettings = async () => {
      const current = await this.deps.getSettings(true);
      input.signal.throwIfAborted();
      if (!acceptSettings(current)) throw new ProviderError('config', '识别期间设置已变更，请确认服务后重试');
    };
    if (input.signal.aborted) return { ok: false, kind: 'aborted', error: '已取消' };
    if (!settings.imageTranslate.enabled) {
      return { ok: false, kind: 'config', error: '图片翻译已在设置中关闭' };
    }
    const engineId = settings.imageTranslate.engine;
    const needsVision = engineNeedsVisionProvider(engineId);
    const provider = settings.providers.find((p) => p.id === settings.activeProviderId);
    const providerReady = !!provider && isProviderConfigured(provider);

    if (needsVision && !providerReady) {
      return { ok: false, kind: 'config', error: '翻译服务未配置或已禁用' };
    }

    let instance: TranslationProvider | undefined;
    if (providerReady && provider) {
      try {
        instance = this.deps.createProvider(provider);
      } catch (e) {
        const err = toProviderError(e);
        if (needsVision) return { ok: false, kind: err.kind, error: err.message };
      }
    }
    if (needsVision) {
      if (!instance) {
        return { ok: false, kind: 'config', error: '翻译服务未配置或已禁用' };
      }
      if (!providerSupportsVision(instance)) {
        return { ok: false, kind: 'config', error: '当前翻译服务不支持视觉翻译' };
      }
    }

    const started = Date.now();
    try {
      const fetchImage = this.deps.fetchImage ?? defaultFetchImage;
      const { buffer, mime } = await fetchImage(input.url, input.signal);
      input.signal.throwIfAborted();
      const cacheIdentity = await resolveOcrCacheIdentity(input, buffer);
      const recognitionOnly = engineId === 'tesseract-wasm' && !instance;
      const { source, target } = !recognitionOnly && provider
        ? effectiveLanguages(settings, provider)
        : { source: settings.defaultSourceLanguage, target: settings.defaultTargetLanguage };
      const cacheProviderId = recognitionOnly
        ? OCR_LOCAL_CACHE_PROVIDER
        : provider?.id ?? '';
      const cacheTranslationMode = recognitionOnly ? 'ocr-only' : 'translated';

      let tessLangs = settings.imageTranslate.tessLangs;
      if (engineId === 'tesseract-wasm' && this.deps.prepareTesseractLangs) {
        try {
          tessLangs = await this.deps.prepareTesseractLangs(
            settings.imageTranslate.tessLangs,
            settings.ocrPacks.extraLangs,
          );
        } catch {
          tessLangs = [...DEFAULT_TESS_LANGS];
        }
      }
      const recognitionLanguages = engineId === 'tesseract-wasm' ? [...new Set(tessLangs)].sort() : [];
      const cacheModel = recognitionOnly ? '' : provider?.model.trim() ?? '';
      const cacheKey = buildOcrCacheKey({
        providerId: cacheProviderId,
        providerFingerprint: !recognitionOnly && provider ? cacheFingerprint(provider) : '',
        fallbackFingerprints: !recognitionOnly && !needsVision
          ? buildFailoverChain(settings, cacheProviderId).map(id =>
            [id, cacheFingerprint(settings.providers.find(p => p.id === id)!)])
          : [],
        maxEdgePx: settings.imageTranslate.maxEdgePx,
        glossaryFingerprint: settings.glossary.length ? hashText(JSON.stringify(settings.glossary)) : '',
        sanitize: recognitionOnly ? undefined : sanitizeOptionsFromSettings(settings),
        engineId,
        sourceLanguage: source,
        targetLanguage: target,
        glossaryVersion: settings.glossaryVersion,
        identity: cacheIdentity,
        translationMode: cacheTranslationMode,
        model: cacheModel,
        recognitionLanguages,
      });

      const canCache = settings.cacheEnabled && cacheProviderId && (recognitionOnly || persistSanitizedOutput(settings));
      if (canCache) {
        try {
          const cached = await this.deps.cache.get(cacheKey);
          if (input.signal.aborted) return { ok: false, kind: 'aborted', error: '已取消' };
          if (cached) {
            const cachedSegments = cached.map((seg) => ({
              ...seg,
              translation: sanitizeSegmentTranslation(seg.translation || '', settings),
            }));
            if (ocrSegmentsCacheable(cachedSegments, recognitionOnly)) {
              return {
                ok: true,
                segments: cachedSegments,
                cached: true,
                recognitionOnly,
                engine: engineId,
                translationStatus: translationStatus(cachedSegments, recognitionOnly),
              };
            }
          }
        } catch {
          /* fall through */
        }
      }

      input.signal.throwIfAborted();
      const prepared = this.deps.prepareImage
        ? await this.deps.prepareImage(buffer, mime, settings.imageTranslate.maxEdgePx)
        : this.deps.prepareDataUrl
          ? {
              dataUrl: await this.deps.prepareDataUrl(buffer, mime, settings.imageTranslate.maxEdgePx),
              scaleX: 1,
              scaleY: 1,
            }
          : await defaultPrepareImage(buffer, mime, settings.imageTranslate.maxEdgePx);
      const ctx: TranslationContext = provider
        ? buildContext(settings, provider)
        : {
            sourceLanguage: settings.defaultSourceLanguage,
            targetLanguage: settings.defaultTargetLanguage,
            glossary: '',
          };

      input.signal.throwIfAborted();
      if (needsVision) await verifySettings();
      const engine = (this.deps.createEngine ?? defaultCreateEngine)(engineId, tessLangs, instance);
      const recognitionStart = performance.now();
      const result = await engine.recognize({ dataUrl: prepared.dataUrl }, ctx, input.signal);
      const recognitionMs = Math.round(performance.now() - recognitionStart);
      if (input.signal.aborted) throw new ProviderError('aborted', '已取消');
      let segments: OcrSegment[] = result.segments.map((seg) => scaleSegmentBox({
        ...seg,
        translation: sanitizeSegmentTranslation(seg.translation || '', settings),
      }, prepared));
      let translationErrors: Array<{ index: number; kind?: ErrorKind; message: string }> = [];

      if (engine.id === 'tesseract-wasm' && instance && provider) {
        const texts = segments.map((s) => s.text);
        if (texts.length > 0) {
          await verifySettings();
          try {
            const translatedResult = await this.deps.translateTexts(texts, input.signal, acceptSettings);
            if (input.signal.aborted) throw new ProviderError('aborted', '已取消');
            const outcome = normalizeTextTranslationOutcome(texts, translatedResult);
            translationErrors = outcome.errors;
            segments = segments.map((s, i) => {
              const error = outcome.errors.find((item) => item.index === i);
              return {
                ...s,
                translation: sanitizeSegmentTranslation(outcome.translations[i], settings),
                ...(error ? { translationError: error.message } : {}),
              };
            });
            // Sanitization can turn a response into an empty string (for
            // example, a reasoning-only response). It is still a translation
            // failure and must not be cached as a completed result.
            for (let i = 0; i < segments.length; i += 1) {
              if (segments[i].translation.trim() === '' && !translationErrors.some((item) => item.index === i)) {
                const error = { index: i, kind: 'invalid_response' as const, message: '翻译返回空结果' };
                translationErrors.push(error);
                segments[i] = { ...segments[i], translationError: error.message };
              }
            }
          } catch (e) {
            if (input.signal.aborted) throw e;
            const err = toProviderError(e);
            translationErrors = texts.map((_, index) => ({
              index,
              kind: err.kind,
              message: err.message,
            }));
            segments = segments.map((segment) => ({
              ...segment,
              translation: '',
              translationError: err.message,
            }));
            await this.deps.logError?.('ocr-translation', err.kind, `图片文字翻译失败: ${err.message}`, provider.id);
          }
        }
      }
      if (!recognitionOnly) {
        for (let i = 0; i < segments.length; i += 1) {
          if (segments[i].translation.trim() === '' && !translationErrors.some((item) => item.index === i)) {
            const error = { index: i, kind: 'invalid_response' as const, message: '翻译返回空结果' };
            translationErrors.push(error);
            segments[i] = { ...segments[i], translationError: error.message };
          }
        }
      }

      input.signal.throwIfAborted();
      if (provider && engineId === 'llm-vision') {
        this.deps.recordStat?.(provider.id, true, Date.now() - started);
      }

      if (canCache && ocrSegmentsCacheable(segments, recognitionOnly)) {
        if (input.signal.aborted) throw new ProviderError('aborted', '已取消');
        try {
          await this.deps.cache.put(cacheKey, segments);
        } catch {
          /* cache best-effort */
        }
      }
      input.signal.throwIfAborted();
      return {
        ok: true,
        segments,
        cached: false,
        engine: result.engine,
        ...(engineId === 'tesseract-wasm' ? { recognitionMs } : {}),
        recognitionOnly,
        translationStatus: translationStatus(segments, recognitionOnly),
        ...(translationErrorText(translationErrors) ? { translationError: translationErrorText(translationErrors) } : {}),
      };
    } catch (e) {
      const err = toProviderError(e);
      if (input.signal.aborted) return { ok: false, kind: 'aborted', error: '已取消' };
      if (provider && engineId === 'llm-vision') {
        this.deps.recordStat?.(provider.id, false, Date.now() - started, err.message);
      }
      await this.deps.logError?.('ocr', err.kind, `图片翻译失败: ${err.message}`, provider?.id);
      return { ok: false, kind: err.kind, error: err.message };
    }
  }
}

function defaultCreateEngine(
  engineId: OcrEngineId,
  langs: string[],
  provider: TranslationProvider | undefined,
): OcrEngine {
  if (engineId === 'tesseract-wasm') return new TesseractEngine(undefined, langs);
  return new LlmVisionEngine(provider!);
}
