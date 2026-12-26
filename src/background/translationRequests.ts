import { probeNativeBackend } from './gatewayStatus';
import { DEFAULT_NATIVE_HOST_NAME } from '../shared/constants';
import { kindedFailure, type RuntimeResponseFor } from '../messaging/messages';
import { bindStreamPort } from './streamPort';
import { createProvider, toProviderError } from '../providers/provider';
import { providerTestContext } from '../shared/providerTest';
import type { ErrorKind, ProviderConfig, TranslateResults, TranslationItem } from '../shared/types';
import { ChromeTranslationCache } from '../storage/cache';
import { IdbTmStore, TranslationMemory } from '../storage/tm';
import { effectiveLanguages } from '../translation/context';
import { TranslationPipeline, type TranslateOptions } from '../translation/pipeline';
import { logError, recordStat } from './diagnostics';
import { getSettings, senderIsBlacklisted } from './settingsState';
import { completeTasks, recordInflight } from './tabState';

const translationMemory = new TranslationMemory(new IdbTmStore());
let tmSessionHits = 0;

const pipeline = new TranslationPipeline({
  getSettings,
  cache: new ChromeTranslationCache(),
  tm: translationMemory,
  createProvider,
  recordStat,
  logError,
  onTmHit: () => {
    tmSessionHits += 1;
  },
  recordInflight,
  completeTasks,
});

export async function handleTranslate(
  items: TranslationItem[],
  domain?: string,
  tabId?: number,
  frameId?: number,
  pageLanguage?: string | null,
  sender?: chrome.runtime.MessageSender,
): Promise<TranslateResults> {
  if (sender && await senderIsBlacklisted(sender)) {
    return {
      results: {},
      errors: Object.fromEntries(items.map((item) => [
        item.key, { kind: 'config' as const, message: '当前网站已列入黑名单，翻译已停用' },
      ])),
    };
  }
  return pipeline.translate(
    items.map((item) => ({
      text: item.text,
      cacheScope: item.cacheScope,
      documentContext: item.documentContext,
      key: item.key,
      domain,
      tabId,
      frameId,
      pageLanguage,
    })),
  );
}

export async function handleTranslateCue(
  text: string,
  domain?: string,
  tabId?: number,
  sender?: chrome.runtime.MessageSender,
): Promise<{ translated?: string; error?: string; kind?: ErrorKind }> {
  if (sender && await senderIsBlacklisted(sender)) {
    return { error: '当前网站已列入黑名单，翻译已停用', kind: 'config' };
  }
  const settings = await getSettings();
  if (!settings.subtitles.enabled) {
    return { error: '字幕翻译已关闭', kind: 'config' };
  }
  const res = await pipeline.translate([{ text, domain, tabId, frameId: sender?.frameId }], { immediate: true });
  const translated = Object.values(res.results)[0];
  if (translated !== undefined) return { translated };
  const err = Object.values(res.errors)[0];
  return { error: err?.message ?? '翻译失败', kind: err?.kind ?? 'unknown' };
}

export async function translateDraft(texts: string[], domain?: string, tabId?: number, frameId?: number) {
  return pipeline.translate(texts.map((text, index) => ({
    text, key: String(index), draft: true, domain, tabId, frameId,
  })), { immediate: texts.length === 1 });
}

export async function translateSelection(text: string, domain?: string, tabId?: number, frameId?: number) {
  const settings = await getSettings();
  const outcome = await pipeline.translate([{ text, domain, tabId, frameId, key: 'selection' }]);
  const translated = outcome.results.selection;
  if (translated === undefined) {
    return kindedFailure(
      outcome.errors.selection?.kind ?? 'unknown',
      outcome.errors.selection?.message ?? '翻译失败',
    );
  }
  const provider = settings.providers.find((p) => p.id === (outcome.actualProviderId ?? settings.activeProviderId));
  const language = provider ? effectiveLanguages(settings, provider).target : settings.defaultTargetLanguage;
  return { ok: true, translated, language };
}

export function cancelTranslations(tabId: number): void {
  pipeline.cancelTab(tabId);
}

export function cancelFrameTranslations(tabId: number, frameId?: number): void {
  pipeline.cancelFrame(tabId, frameId);
}

function pipelineTextTranslationResult(
  prefix: string,
  texts: string[],
  result: TranslateResults,
): {
  translations: string[];
  errors: Array<{ index: number; kind: ErrorKind; message: string }>;
  actualProviderId?: string;
} {
  const errors: Array<{ index: number; kind: ErrorKind; message: string }> = [];
  const translations = texts.map((_, index) => {
    const key = `${prefix}-${index}`;
    const error = result.errors[key];
    const value = result.results[key] ?? '';
    if (error) {
      errors.push({ index, kind: error.kind, message: error.message });
    } else if (value.trim() === '') {
      errors.push({ index, kind: 'invalid_response', message: '翻译返回空结果' });
    }
    return value;
  });
  return {
    translations,
    errors,
    actualProviderId: result.actualProviderId,
  };
}

export async function translateMediaTexts(
  texts: string[], prefix: 'ocr' | 'asr', signal?: AbortSignal, acceptSettings?: TranslateOptions['acceptSettings'],
) {
  const items = texts.map((text, i) => ({ text, key: prefix + '-' + i }));
  const result = await pipeline.translate(items, { immediate: true, signal, acceptSettings });
  return pipelineTextTranslationResult(prefix, texts, result);
}

export async function clearTranslationMemory(): Promise<void> {
  await translationMemory.clear();
  tmSessionHits = 0;
}

export async function translationMemoryStats() {
  const stats = await translationMemory.stats();
  const settings = await getSettings();
  return {
    entries: stats.entries,
    hits: stats.hits,
    sessionHits: tmSessionHits,
    enabled: settings.translationMemory.enabled,
  };
}

export async function handleTestProvider(provider: ProviderConfig): Promise<RuntimeResponseFor<{ type: 'test-provider'; provider: ProviderConfig }>> {
  const started = Date.now();
  try {
    if (provider.type === 'native-host') {
      const { ping, caps } = await probeNativeBackend(
        provider.hostName?.trim() || DEFAULT_NATIVE_HOST_NAME, provider.backend?.trim() || '',
      );
      if (!ping.ok) return { ok: false, error: ping.error ?? '网关不可达' };
      if (!caps) return { ok: false, error: '网关已连接，但后端能力查询失败，请检查后端配置。' };
      if (caps.supportsText === false) {
        if ((caps.protocol ?? 1) < 2) return { ok: false, error: '网关协议过旧，无法转写。' };
        if (!caps.supportsAsr) return { ok: false, error: '网关已连接，后端不支持文本翻译或转写。' };
        return {
          ok: true, probeOnly: true, latencyMs: Date.now() - started,
          result: '网关已连接，后端声明支持转写，不支持文本翻译。未上传音频，未实测转写。',
        };
      }
    }
    const instance = createProvider(provider);
    const controller = new AbortController();
    const translated = await instance.translateTexts(
      ['Hello, world!'],
      providerTestContext(provider),
      controller.signal,
    );
    return { ok: true, result: translated[0], latencyMs: Date.now() - started };
  } catch (e) {
    const err = toProviderError(e);
    await logError('test-provider', err.kind, err.message, provider.id);
    return { ok: false, error: `${err.kind}: ${err.message}` };
  }
}

export function registerTranslationPort(): void {
  chrome.runtime.onConnect.addListener((port) => {
    bindStreamPort(port, pipeline, senderIsBlacklisted);
  });
}
