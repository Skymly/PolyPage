/**
 * Request budgets for providers whose translation endpoints impose limits
 * beyond the user-configured item and character caps.
 *
 * The body builders mirror the concrete providers' JSON payloads. Keeping the
 * calculation here makes the pipeline split on the bytes actually serialized
 * by fetch, including JSON escaping and UTF-8 expansion.
 */
import type { ProviderConfig } from '../shared/types';
import { toDeepLLanguage, toGoogleLanguage } from './langCodes';
import type { TranslationContext } from './provider';

export const DEEPL_MAX_REQUEST_BYTES = 128 * 1024;
export const GOOGLE_MAX_REQUEST_BYTES = 100_000;
export const AZURE_MAX_REQUEST_CHARS = 50_000;

function jsonBytes(value: unknown): number {
  return new TextEncoder().encode(JSON.stringify(value)).byteLength;
}

export function deepLBody(texts: string[], ctx: TranslationContext, provider: ProviderConfig): Record<string, unknown> {
  const target = toDeepLLanguage(ctx.targetLanguage);
  const source = toDeepLLanguage(ctx.sourceLanguage);
  const body: Record<string, unknown> = {
    text: texts,
    target_lang: target ?? ctx.targetLanguage,
  };
  // ZH-HANT is a target-only variant.
  const sourceLanguage = source === 'ZH-HANT' ? 'ZH' : source;
  if (sourceLanguage) body.source_lang = sourceLanguage;
  const reference = [ctx.documentContext?.title, ctx.documentContext?.section, ctx.glossary].filter(Boolean);
  if (reference.length) body.context = reference.join('\n');
  const formality = provider.formality ?? 'default';
  if (formality !== 'default') body.formality = 'prefer_' + formality;
  return body;
}

function googleBody(texts: string[], ctx: TranslationContext): Record<string, unknown> {
  const target = toGoogleLanguage(ctx.targetLanguage);
  const source = toGoogleLanguage(ctx.sourceLanguage);
  const body: Record<string, unknown> = {
    q: texts,
    target: target ?? ctx.targetLanguage,
    format: 'text',
  };
  if (source) body.source = source;
  return body;
}

function azureBody(texts: string[]): Array<{ Text: string }> {
  return texts.map((text) => ({ Text: text }));
}

function codePointLength(text: string): number {
  return Array.from(text).length;
}

function totalCodePointLength(texts: string[]): number {
  return texts.reduce((sum, text) => sum + codePointLength(text), 0);
}

export interface ProviderBatchBudget {
  ok: boolean;
  reason?: string;
  serializedBytes?: number;
  characterCount?: number;
}

/**
 * Check limits that apply to one concrete request. `maxBatchItems` and
 * `maxBatchChars` are checked here as well so a single item cannot bypass
 * either limit merely because it starts an empty batch.
 */
export function providerBatchBudget(
  provider: ProviderConfig,
  texts: string[],
  ctx: TranslationContext,
): ProviderBatchBudget {
  if (texts.length > provider.maxBatchItems) {
    return { ok: false, reason: `条目数 ${texts.length} 超过上限 ${provider.maxBatchItems}` };
  }
  const characterCount = totalCodePointLength(texts);
  if (characterCount > provider.maxBatchChars) {
    return {
      ok: false,
      reason: `字符数 ${characterCount} 超过配置上限 ${provider.maxBatchChars}`,
      characterCount,
    };
  }

  if (provider.type === 'deepl') {
    const serializedBytes = jsonBytes(deepLBody(texts, ctx, provider));
    if (serializedBytes > DEEPL_MAX_REQUEST_BYTES) {
      return {
        ok: false,
        reason: `DeepL 请求体 ${serializedBytes} B 超过 ${DEEPL_MAX_REQUEST_BYTES} B`,
        serializedBytes,
        characterCount,
      };
    }
    return { ok: true, serializedBytes, characterCount };
  }
  if (provider.type === 'google-translate') {
    const serializedBytes = jsonBytes(googleBody(texts, ctx));
    if (serializedBytes > GOOGLE_MAX_REQUEST_BYTES) {
      return {
        ok: false,
        reason: `Google Translate 请求体 ${serializedBytes} B 超过 ${GOOGLE_MAX_REQUEST_BYTES} B`,
        serializedBytes,
        characterCount,
      };
    }
    return { ok: true, serializedBytes, characterCount };
  }
  if (provider.type === 'azure-translator') {
    const serializedBytes = jsonBytes(azureBody(texts));
    if (characterCount > AZURE_MAX_REQUEST_CHARS) {
      return {
        ok: false,
        reason: `Azure Translator 字符数 ${characterCount} 超过 ${AZURE_MAX_REQUEST_CHARS}`,
        characterCount,
        serializedBytes,
      };
    }
    return { ok: true, characterCount, serializedBytes };
  }
  return { ok: true, characterCount };
}
