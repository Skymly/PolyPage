/**
 * Translation cache on chrome.storage.local.
 *
 * Layout:
 *  - one key per translation:  "trcache:<hash>" -> { t: translatedText, ts: epochMs }
 *  - one index key:            "cacheIndex"     -> { order: ["<hash>", ...] } (LRU order)
 *
 * Runs only in the background service worker (content scripts never touch it).
 *
 * 2.0: the glossary version participates in the cache key so glossary edits
 * never serve stale cached translations (spec 2.0 §7.4).
 * 4.2: model / prompt / temperature fingerprint is also in the key (M-24).
 */
import { CACHE_INDEX_KEY, CACHE_KEY_PREFIX, CACHE_MAX_ENTRIES } from '../shared/constants';
import type { ThinkingLevel } from '../shared/modelThinking';
import { hashText } from '../shared/utils';
import { LocalLru } from './localLru';
export { applyLruTouch, uniqueKeepOrder } from './localLru';

interface CacheEntry {
  t: string;
  ts: number;
}

const store = new LocalLru<CacheEntry>(CACHE_INDEX_KEY, CACHE_KEY_PREFIX, CACHE_MAX_ENTRIES);

/** Fingerprint of model settings and prompts (M-24). */
export function cacheFingerprint(provider: {
  type?: string;
  model: string;
  systemPrompt: string;
  userPromptTemplate: string;
  temperature: number;
  thinkingLevel?: ThinkingLevel;
  backend?: string;
  formality?: string;
}): string {
  const thinking = provider.thinkingLevel ? `|${provider.thinkingLevel}` : '';
  return hashText(
    [
      provider.type ?? '',
      provider.model,
      provider.systemPrompt,
      provider.userPromptTemplate,
      provider.temperature,
      provider.backend ?? '',
      provider.formality ?? '',
      thinking,
    ].join('|'),
  );
}

/** Cache key independent of element ids: provider + languages + glossary + fingerprint + text. */
export function buildCacheKey(
  providerId: string,
  sourceLanguage: string,
  targetLanguage: string,
  text: string,
  glossaryVersion = 0,
  fingerprint = '',
): string {
  return hashText(
    `${providerId}|${sourceLanguage}|${targetLanguage}|g${glossaryVersion}|f${fingerprint}|${text}`,
  );
}

export async function cacheGet(
  texts: { key: string; text: string }[],
  providerId: string,
  sourceLanguage: string,
  targetLanguage: string,
  glossaryVersion = 0,
  fingerprint = '',
): Promise<Map<string, string>> {
  const hits = new Map<string, string>();
  if (texts.length === 0) return hits;
  const storageKeys = texts.map(({ key, text }) => ({
    storageKey: buildCacheKey(providerId, sourceLanguage, targetLanguage, text, glossaryVersion, fingerprint),
    key,
  }));
  const data = await store.get(storageKeys.map((k) => k.storageKey));
  for (const { storageKey, key } of storageKeys) {
    const entry = data.get(storageKey);
    if (entry && typeof entry.t === 'string') hits.set(key, entry.t);
  }
  return hits;
}

export async function cachePut(
  items: { text: string; translated: string }[],
  providerId: string,
  sourceLanguage: string,
  targetLanguage: string,
  glossaryVersion = 0,
  fingerprint = '',
): Promise<void> {
  if (items.length === 0) return;
  const now = Date.now();
  const writes = new Map<string, CacheEntry>();
  for (const { text, translated } of items) {
    const hash = buildCacheKey(
      providerId,
      sourceLanguage,
      targetLanguage,
      text,
      glossaryVersion,
      fingerprint,
    );
    writes.set(hash, { t: translated, ts: now });
  }
  await store.put(writes);
}

export async function cacheDelete(
  texts: string[],
  providerId: string,
  sourceLanguage: string,
  targetLanguage: string,
  glossaryVersion = 0,
  fingerprint = '',
): Promise<void> {
  if (texts.length === 0) return;
  const hashes = texts.map((text) =>
    buildCacheKey(providerId, sourceLanguage, targetLanguage, text, glossaryVersion, fingerprint),
  );
  await store.delete(hashes);
}

export async function cacheStats(): Promise<{ entries: number }> {
  return { entries: await store.size() };
}

export async function cacheClear(): Promise<void> {
  await store.clear();
}

/** Seam for the translation pipeline. Two adapters: chrome.storage and memory. */
export interface TranslationCache {
  get(
    texts: { key: string; text: string }[],
    providerId: string,
    sourceLanguage: string,
    targetLanguage: string,
    glossaryVersion?: number,
    fingerprint?: string,
  ): Promise<Map<string, string>>;
  put(
    items: { text: string; translated: string }[],
    providerId: string,
    sourceLanguage: string,
    targetLanguage: string,
    glossaryVersion?: number,
    fingerprint?: string,
  ): Promise<void>;
  delete?(
    texts: string[],
    providerId: string,
    sourceLanguage: string,
    targetLanguage: string,
    glossaryVersion?: number,
    fingerprint?: string,
  ): Promise<void>;
}

/** Production adapter: chrome.storage.local LRU cache. */
export class ChromeTranslationCache implements TranslationCache {
  get(
    texts: { key: string; text: string }[],
    providerId: string,
    sourceLanguage: string,
    targetLanguage: string,
    glossaryVersion = 0,
    fingerprint = '',
  ): Promise<Map<string, string>> {
    return cacheGet(texts, providerId, sourceLanguage, targetLanguage, glossaryVersion, fingerprint);
  }

  put(
    items: { text: string; translated: string }[],
    providerId: string,
    sourceLanguage: string,
    targetLanguage: string,
    glossaryVersion = 0,
    fingerprint = '',
  ): Promise<void> {
    return cachePut(items, providerId, sourceLanguage, targetLanguage, glossaryVersion, fingerprint);
  }

  delete(
    texts: string[],
    providerId: string,
    sourceLanguage: string,
    targetLanguage: string,
    glossaryVersion = 0,
    fingerprint = '',
  ): Promise<void> {
    return cacheDelete(texts, providerId, sourceLanguage, targetLanguage, glossaryVersion, fingerprint);
  }
}

/** Test adapter: in-memory map keyed like the production cache. */
export class MemoryTranslationCache implements TranslationCache {
  private readonly map = new Map<string, string>();

  async get(
    texts: { key: string; text: string }[],
    providerId: string,
    sourceLanguage: string,
    targetLanguage: string,
    glossaryVersion = 0,
    fingerprint = '',
  ): Promise<Map<string, string>> {
    const hits = new Map<string, string>();
    for (const { key, text } of texts) {
      const hashed = buildCacheKey(
        providerId,
        sourceLanguage,
        targetLanguage,
        text,
        glossaryVersion,
        fingerprint,
      );
      const hit = this.map.get(hashed);
      if (hit !== undefined) hits.set(key, hit);
    }
    return hits;
  }

  async put(
    items: { text: string; translated: string }[],
    providerId: string,
    sourceLanguage: string,
    targetLanguage: string,
    glossaryVersion = 0,
    fingerprint = '',
  ): Promise<void> {
    for (const { text, translated } of items) {
      const hashed = buildCacheKey(
        providerId,
        sourceLanguage,
        targetLanguage,
        text,
        glossaryVersion,
        fingerprint,
      );
      this.map.set(hashed, translated);
    }
  }

  async delete(
    texts: string[],
    providerId: string,
    sourceLanguage: string,
    targetLanguage: string,
    glossaryVersion = 0,
    fingerprint = '',
  ): Promise<void> {
    for (const text of texts) {
      const hashed = buildCacheKey(
        providerId,
        sourceLanguage,
        targetLanguage,
        text,
        glossaryVersion,
        fingerprint,
      );
      this.map.delete(hashed);
    }
  }
}
