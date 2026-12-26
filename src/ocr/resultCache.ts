/**
 * OCR 往返 result cache. Not the translation-pipeline cache: stored values
 * are segment lists, not 译文 strings.
 */
import { DEFAULT_IMAGE_MAX_EDGE_PX, OCR_CACHE_INDEX_KEY, OCR_CACHE_KEY_PREFIX, OCR_CACHE_MAX_ENTRIES } from '../shared/constants';
import { hashText } from '../shared/utils';
import type { OcrSegment } from '../shared/types';
import { LocalLru } from '../storage/localLru';

export interface OcrCacheKeyParts {
  providerId: string;
  engineId: string;
  sourceLanguage: string;
  targetLanguage: string;
  glossaryVersion: number;
  identity: string;
  maxEdgePx?: number;
  providerFingerprint?: string;
  fallbackFingerprints?: [string, string][];
  glossaryFingerprint?: string;
  sanitize?: { stripThink?: boolean; stripCodeFences?: boolean };
  /** Distinguishes local recognition from OCR followed by translation. */
  translationMode?: 'ocr-only' | 'translated';
  /** Provider model or an empty value for local OCR. */
  model?: string;
  /** Effective Tesseract language set after unavailable packs are removed. */
  recognitionLanguages?: string[];
}

export function buildOcrCacheKey(parts: OcrCacheKeyParts): string {
  return hashText(
    JSON.stringify({
      providerId: parts.providerId,
      engineId: parts.engineId,
      sourceLanguage: parts.sourceLanguage,
      targetLanguage: parts.targetLanguage,
      glossaryVersion: parts.glossaryVersion,
      identity: parts.identity,
      maxEdgePx: parts.maxEdgePx ?? DEFAULT_IMAGE_MAX_EDGE_PX,
      providerFingerprint: parts.providerFingerprint ?? '',
      fallbackFingerprints: parts.fallbackFingerprints ?? [],
      glossaryFingerprint: parts.glossaryFingerprint ?? '',
      stripThink: parts.sanitize?.stripThink !== false,
      stripCodeFences: parts.sanitize?.stripCodeFences === true,
      translationMode: parts.translationMode ?? 'translated',
      model: parts.model ?? '',
      recognitionLanguages: [...new Set(parts.recognitionLanguages ?? [])].sort(),
    }),
  );
}

export interface OcrResultCache {
  get(key: string): Promise<OcrSegment[] | undefined>;
  put(key: string, segments: OcrSegment[]): Promise<void>;
}

export class MemoryOcrCache implements OcrResultCache {
  readonly map = new Map<string, OcrSegment[]>();

  async get(key: string): Promise<OcrSegment[] | undefined> {
    const hit = this.map.get(key);
    return hit ? hit.map((s) => ({ ...s })) : undefined;
  }

  async put(key: string, segments: OcrSegment[]): Promise<void> {
    this.map.set(key, segments.map((s) => ({ ...s })));
  }
}

interface Stored {
  segments: OcrSegment[];
  ts: number;
}

const store = new LocalLru<Stored>(OCR_CACHE_INDEX_KEY, OCR_CACHE_KEY_PREFIX, OCR_CACHE_MAX_ENTRIES);

export async function ocrCacheClear(): Promise<void> {
  await store.clear();
}

export class ChromeOcrCache implements OcrResultCache {
  async get(key: string): Promise<OcrSegment[] | undefined> {
    const entry = (await store.get([key])).get(key);
    if (!entry || !Array.isArray(entry.segments)) return undefined;
    return entry.segments;
  }

  async put(key: string, segments: OcrSegment[]): Promise<void> {
    await store.put(new Map([[key, { segments, ts: Date.now() }]]));
  }
}
