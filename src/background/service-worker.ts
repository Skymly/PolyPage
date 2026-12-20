/**
 * Background service worker (spec §10.1, evolved for 2.0 §9 and 3.0 §9).
 *
 * chrome.runtime adapter: settings, OCR/ASR/PDF, menus, frame state.
 * Text translation goes through the in-process 翻译管线 module
 * (`src/translation/pipeline.ts`). Never touches page DOM.
 *
 * 2.0 additions:
 *  - failover chain execution (spec 2.0 §5.6);
 *  - per-frame page state aggregation (spec 2.0 §6.2);
 *  - native-host gateway probing (host-status, spec 2.0 §5.5);
 *  - per-provider sliding-window stats (spec 2.0 §8.3, P1);
 *  - context menu commands (spec 2.0 P1);
 *  - streaming translation over a runtime Port (spec 2.0 §7.3), with
 *    page language and trusted sender frame identity;
 *  - glossary + domain injected into the translation context.
 *
 * 3.0 additions:
 *  - OCR request routing: image fetch -> downsample -> OCR 往返,
 *    which keeps its own cache (ADR-0002; not 翻译管线 cache) (pillar F);
 *  - translate-cue low-latency path for subtitles (pillar G);
 *  - quality feedback log handlers (pillar H);
 *  - PDF reader open/progress messages (pillar E);
 *  - language detection helper + auto source-language fill-in (pillar H);
 *  - resume task table (IndexedDB) + SW-restart recovery (pillar H).
 */
import {
  MEDIA_COMMAND_FRAME_ID,
  TOP_FRAME_ID,
  kindedFailure,
  protocolVersionOk,
  sendTabCommand,
  sendViewerResume,
  withProtocol,
} from '../messaging/messages';
import { hostBlacklisted, hostnameFromUrl } from '../shared/siteRules';
import { ocrRequestAllowed } from '../shared/imageAccess';
import {
  isExtensionViewerUrl,
  tabIdForTranslate,
  translationIdentity,
} from './recoverInflight';
import { PRIVILEGED_SETTINGS_DENIED, extensionOriginOf, isExtensionPageSender } from './privilegedSender';
import { INVALID_NATIVE_HOST, invalidNativeHost } from '../shared/nativeHostName';
import {
  computeOcrAvailable,
  imageContextMenuState,
  ocrUnavailableReason,
  tesseractRuntimeAvailable,
} from '../shared/tesseractRuntime';
import type { AsrResponse, OcrResponse, RuntimeMessage } from '../messaging/messages';
import { bindStreamPort } from './streamPort';
import { createProvider, ProviderError, toProviderError } from '../providers/provider';
import { listProviderModels } from '../providers/modelCatalog';
import { openCodeGoQuotaStatus, startOpenCodeGoQuotaMonitor } from './opencodeGoQuota';
import { base64ToBytes } from '../shared/binaryChunk';
import { nativeRequest } from './nativePort';
import type { GatewayCapabilities } from '../shared/nativeRpc';
// Side-effect imports: register provider factories.
import '../providers/openai-compatible';
import '../providers/custom-http';
import '../providers/deepl';
import '../providers/azure-translator';
import '../providers/google-translate';
import '../providers/native-host';
import { pingNativeHost } from './nativePort';
import { GatewayProbeRegistry } from './gatewayProbe';
import { contextMenuFrameId } from './contextMenuRouting';
import { cacheClear, cacheStats, ChromeTranslationCache } from '../storage/cache';
import {
  applyFullSettingsSave,
  initializeSettings,
  loadSettings,
  mergeSettingsDraft,
  normalizeProvider,
  normalizeSettings,
  updateSettings,
  settingsWithOcrPack,
} from '../storage/settings';
import { IdbTmStore, TranslationMemory } from '../storage/tm';
import {
  IdbOcrPackStore,
  OcrPackManager,
  knownPackId,
  ocrMissingPackMessage,
} from '../ocr/packs';
import {
  appendFeedback,
  clearFeedbackLog,
  deleteFeedbackEntry,
  loadFeedbackLog,
  sanitizeFeedbackPageUrl,
} from '../storage/feedback';
import {
  IdbTaskStore,
  resumePayloadForTab,
  resumeRecordsByFrame,
  TaskTable,
} from '../storage/taskTable';
import {
  DEFAULT_NATIVE_HOST_NAME,
  ERROR_LOG_KEY,
  ERROR_LOG_MAX,
} from '../shared/constants';
import { OcrRoundTrip } from '../ocr/roundtrip';
import { AsrRoundTrip } from '../asr/roundtrip';
import { ChromeOcrCache, ocrCacheClear } from '../ocr/resultCache';
import { TranslationPipeline } from '../translation/pipeline';
import { buildFailoverChain, effectiveLanguages, isProviderConfigured } from '../translation/context';
import { providerCapabilities } from '../providers/capabilities';
import { providerTestContext } from '../shared/providerTest';
import { GET_BODY_AUTH_ERROR, invalidGetAuth } from '../shared/providerValidation';
import type {
  ContentSettings,
  ErrorKind,
  ErrorLogEntry,
  FeedbackEntry,
  FrameStateEntry,
  PageState,
  ProviderConfig,
  ProviderStats,
  SelectionTranslateMode,
  Settings,
  SettingsSummary,
  TranslateResults,
  TranslationItem,
} from '../shared/types';

/* --------------------------------- settings --------------------------------- */

// Keep credentials and history in trusted extension contexts. Firefox versions
// without this API keep credentials in extension-origin IndexedDB.
if (typeof chrome.storage.local.setAccessLevel === 'function') {
  void chrome.storage.local.setAccessLevel({ accessLevel: 'TRUSTED_CONTEXTS' })
    .catch(() => console.warn('无法限制本机存储访问，请检查浏览器版本'));
}

let settingsCache: Settings | null = null;
const translationMemory = new TranslationMemory(new IdbTmStore());
const ocrPacks = new OcrPackManager(new IdbOcrPackStore(), undefined, undefined, async (id, enabled) => {
  settingsCache = await updateSettings(current => settingsWithOcrPack(current, id, enabled));
});
let tmSessionHits = 0;

function detectBrowser(): 'firefox' | 'chromium' {
  return typeof navigator !== 'undefined' && /firefox/i.test(navigator.userAgent) ? 'firefox' : 'chromium';
}

function nativeFailureReason(error?: string): string {
  const browser = detectBrowser();
  if (browser === 'firefox') {
    return (
      (error ? error + '。' : '') +
      'Firefox 需安装器写入 HKCU\\Software\\Mozilla\\NativeMessagingHosts，且 allowed_extensions 包含 polypage@skymly.com（与 dist-firefox gecko.id 一致）。'
    );
  }
  return error ?? '本地网关未安装或不可达';
}

async function senderIsBlacklisted(sender: chrome.runtime.MessageSender): Promise<boolean> {
  const settings = await getSettings();
  return hostBlacklisted(hostnameFromUrl(sender.tab?.url ?? sender.url), settings.blacklist);
}

async function getSettings(force = false): Promise<Settings> {
  if (!settingsCache || force) settingsCache = await loadSettings();
  return settingsCache;
}

/** Native gateway state is keyed by host so an old host cannot answer for a new one. */
const gatewayProbes = new GatewayProbeRegistry();

function activeGatewayHost(settings: Settings): string {
  const provider = settings.providers.find((p) => p.id === settings.activeProviderId);
  return provider?.type === 'native-host'
    ? provider.hostName?.trim() || DEFAULT_NATIVE_HOST_NAME
    : DEFAULT_NATIVE_HOST_NAME;
}

function activeGatewayBackend(settings: Settings): string {
  const provider = settings.providers.find((p) => p.id === settings.activeProviderId);
  return provider?.type === 'native-host' ? provider.backend?.trim() ?? '' : '';
}

async function refreshGatewaySurfaces(hostName: string, backend: string): Promise<void> {
  const settings = await getSettings();
  if (
    activeGatewayHost(settings) !== hostName ||
    activeGatewayBackend(settings) !== backend
  ) return;
  await setupContextMenus(settings);
  await broadcastSettingsChanged();
}

async function probeGatewayOnce(
  hostName = DEFAULT_NATIVE_HOST_NAME,
  backend = '',
): Promise<void> {
  await gatewayProbes.probe(hostName, backend, async () => {
    const ping = await pingNativeHost(hostName);
    if (!ping.ok) return { ping, caps: null };
    try {
      return {
        ping,
        caps: await nativeRequest<GatewayCapabilities>(
          hostName,
          'capabilities',
          backend ? { backend } : {},
          { timeoutMs: 8000 },
        ),
      };
    } catch {
      return {
        ping,
        caps: { protocol: typeof ping.protocol === 'number' ? ping.protocol : 1 },
      };
    }
  });
  await refreshGatewaySurfaces(hostName, backend);
}

async function ensureGatewayProbed(settings?: Settings): Promise<void> {
  const current = settings ?? (await getSettings());
  // Reading a direct provider's summary must not contact a native host or
  // rebuild menus and broadcast settings to every page.
  if (!current.providers.some(p => p.id === current.activeProviderId && p.type === 'native-host')) return;
  await probeGatewayOnce(activeGatewayHost(current), activeGatewayBackend(current));
}

function activeProviderCapabilities(settings: Settings) {
  const provider = settings.providers.find((p) => p.id === settings.activeProviderId);
  let instance = null;
  try {
    if (provider && isProviderConfigured(provider)) instance = createProvider(provider);
  } catch {
    instance = null;
  }
  const gateway = provider?.type === 'native-host'
    ? gatewayProbes.state(activeGatewayHost(settings), activeGatewayBackend(settings))
    : null;
  return providerCapabilities(provider, instance, gateway?.caps, gateway?.probed ?? true);
}

function imageRoute(settings: Settings): string {
  const provider = settings.providers.find(p => p.id === settings.activeProviderId);
  const ready = provider && isProviderConfigured(provider);
  if (settings.imageTranslate.engine === 'llm-vision') {
    return ready ? `图片发送至 ${provider.name} 识别并翻译` : '请先配置视觉翻译服务';
  }
  if (!ready) return '本机识别，仅提取文字';
  const backups = buildFailoverChain(settings, provider.id)
    .map(id => settings.providers.find(p => p.id === id)?.name).filter(Boolean);
  return `本机识别，文字发给 ${provider.name}${backups.length ? `（备用：${backups.join('、')}）` : ''}`;
}

function buildContentSettings(s: Settings, tabUrl?: string): ContentSettings {
  const caps = activeProviderCapabilities(s);
  const vision = caps.vision;
  const provider = s.providers.find((p) => p.id === s.activeProviderId);
  return {
    defaultDisplayMode: s.defaultDisplayMode,
    autoTranslate: s.autoTranslate,
    blacklist: s.blacklist,
    minTextLength: s.minTextLength,
    selectionTranslate: s.selectionTranslate,
    siteRules: s.siteRules,
    inlineBudget: s.inlineBudget,
    viewportBudget: s.viewportBudget,
    defaultTargetLanguage: provider
      ? effectiveLanguages(s, provider).target
      : s.defaultTargetLanguage,
    draftTargetLanguage: s.draftTargetLanguage,
    languageDetection: s.languageDetection,
    selectionSpeak: s.selectionSpeak,
    selectionTargetLanguage: provider ? effectiveLanguages(s, provider).target : s.defaultTargetLanguage,
    imageTranslateEnabled: s.imageTranslate.enabled,
    imageTranslateTrigger: s.imageTranslate.trigger,
    imageRoute: imageRoute(s),
    visionSupported: vision,
    subtitlesEnabled: s.subtitles.enabled,
    subtitleBilingual: s.subtitles.bilingual,
    subtitleFontSizePct: s.subtitles.fontSizePct,
    subtitleSwapSrcDst: s.subtitles.swapSrcDst,
    subtitleBackground: s.subtitles.background,
    subtitlePosition: s.subtitles.position,
    ocrEngine: s.imageTranslate.engine,
    ocrAvailable: computeOcrAvailable(
      s.imageTranslate.enabled,
      s.imageTranslate.engine,
      vision,
      tesseractRuntimeAvailable(),
    ),
    asrEnabled: s.asr.enabled,
    asrSupported: caps.asr,
    asrMaxSeconds: s.asr.maxSeconds,
    asrConfirmFull: s.asr.confirmFull,
    asrMaxUploadMb: s.asr.maxUploadMb,
    imageOverlayEnabled: s.imageOverlay.enabled,
    asrStreaming: s.asr.streaming,
    streamingSupported: caps.streaming,
    tabHostname: hostnameFromUrl(tabUrl),
  };
}

async function broadcastSettingsChanged(): Promise<void> {
  const s = await getSettings();
  let tabs: chrome.tabs.Tab[] = [];
  try {
    tabs = await chrome.tabs.query({});
  } catch {
    return;
  }
  for (const tab of tabs) {
    if (tab.id == null) continue;
    // Cue, selection and media work can outlive the page translator or run
    // while it is idle. Revoke them even if there is no content listener.
    if (hostBlacklisted(hostnameFromUrl(tab.url), s.blacklist)) cancelTabWork(tab.id);
    const cs = buildContentSettings(s, tab.url);
    try {
      chrome.tabs.sendMessage(tab.id, withProtocol({
        type: 'wt:settings-changed',
        settings: cs,
      }), () => {
        void chrome.runtime.lastError;
      });
    } catch {
      /* tab cannot receive messages */
    }
  }
}

/* ------------------------------- provider stats ------------------------------ */

const STATS_WINDOW = 50;
const providerStats = new Map<string, { results: boolean[]; latencies: number[]; lastError: string | null }>();

function recordStat(providerId: string, ok: boolean, latencyMs: number, error?: string): void {
  let entry = providerStats.get(providerId);
  if (!entry) {
    entry = { results: [], latencies: [], lastError: null };
    providerStats.set(providerId, entry);
  }
  entry.results.push(ok);
  entry.latencies.push(latencyMs);
  if (entry.results.length > STATS_WINDOW) {
    entry.results.shift();
    entry.latencies.shift();
  }
  if (!ok && error) entry.lastError = error;
  if (ok) entry.lastError = entry.lastError; // keep last error visible
}

function snapshotStats(): Record<string, ProviderStats> {
  const out: Record<string, ProviderStats> = {};
  for (const [id, entry] of providerStats) {
    const calls = entry.results.length;
    const ok = entry.results.filter(Boolean).length;
    const avgMs = calls > 0 ? Math.round(entry.latencies.reduce((a, b) => a + b, 0) / calls) : 0;
    out[id] = { calls, ok, avgMs, lastError: entry.lastError };
  }
  return out;
}

/* -------------------------------- error log ---------------------------------- */

async function logError(
  where: string,
  kind: ErrorKind,
  message: string,
  providerId?: string,
): Promise<void> {
  try {
    const data = await chrome.storage.local.get(ERROR_LOG_KEY);
    const entries = Array.isArray(data[ERROR_LOG_KEY]) ? (data[ERROR_LOG_KEY] as ErrorLogEntry[]) : [];
    entries.unshift({ ts: Date.now(), where, kind, message, ...(providerId ? { providerId } : {}) });
    await chrome.storage.local.set({ [ERROR_LOG_KEY]: entries.slice(0, ERROR_LOG_MAX) });
  } catch {
    /* logging must never break translation */
  }
}

/* -------------------------------- task table --------------------------------- */

/** Resume task persistence is best-effort and never blocks translation on failure. */
const taskTable = new TaskTable(new IdbTaskStore());

async function completeTasks(
  tabId: number | undefined,
  keys: string[],
  frameId: number | undefined,
  recordIds: string[],
): Promise<void> {
  if (tabId === undefined || !recordIds.length) return;
  try {
    await taskTable.markDone(tabId, keys, frameId ?? 0, recordIds);
  } catch {
    /* persistence is best-effort */
  }
}

/* ------------------------------ translation pipeline ------------------------- */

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
  recordInflight: async (tabId, frameId, items) => {
    if (tabId === undefined || items.length === 0) return;
    try {
      let pageUrl: string | undefined;
      try {
        pageUrl = (await chrome.tabs.get(tabId)).url;
      } catch {
        /* tab gone */
      }
      return await taskTable.markInflight(tabId, frameId ?? 0, items, pageUrl);
    } catch {
      /* persistence is best-effort */
    }
  },
  completeTasks,
});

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

const ocrRoundTrip = new OcrRoundTrip({
  getSettings,
  cache: new ChromeOcrCache(),
  createProvider,
  translateTexts: async (texts, signal) => {
    const res = await pipeline.translate(
      texts.map((text, i) => ({ text, key: `ocr-${i}` })),
      { immediate: true, signal },
    );
    return pipelineTextTranslationResult('ocr', texts, res);
  },
  prepareTesseractLangs: async (tessLangs, extraLangs) => {
    const resolved = await ocrPacks.prepare(tessLangs, extraLangs);
    const skipped = ocrMissingPackMessage(resolved.missing);
    if (skipped) await logError('ocr', 'config', skipped);
    return resolved.langs;
  },
  recordStat,
  logError,
});

const asrRoundTrip = new AsrRoundTrip({
  getSettings,
  createProvider,
  translateTexts: async (texts, signal) => {
    const res = await pipeline.translate(
      texts.map((text, i) => ({ text, key: `asr-${i}` })),
      { immediate: true, signal },
    );
    return pipelineTextTranslationResult('asr', texts, res);
  },
  recordStat,
});

async function handleTranslate(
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

async function handleTranslateCue(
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

async function handleAsrStart(
  requestId: string,
  mime: string,
  base64: string,
  windowStart: number,
  windowDuration: number,
  languageHint?: string,
  tabId?: number,
): Promise<AsrResponse> {
  const controller = new AbortController();
  asrControllers.set(requestId, { controller, tabId });
  try {
    const settings = await getSettings(true);
    if (tabId !== undefined) {
      try {
        const tab = await chrome.tabs.get(tabId);
        if (hostBlacklisted(hostnameFromUrl(tab.url), settings.blacklist)) {
          return { ok: false, kind: 'config', error: '当前网站已列入黑名单，转写已停用' };
        }
      } catch {
        return { ok: false, kind: 'config', error: '无法确认当前页面的授权状态' };
      }
    }
    if (controller.signal.aborted) return { ok: false, kind: 'aborted', error: '请求已取消' };
    const bytes = base64ToBytes(base64);
    return await asrRoundTrip.transcribeAndTranslate({
      mime,
      bytes,
      windowStart,
      windowDuration,
      languageHint,
      signal: controller.signal,
      emitPartials: settings.asr.streaming === true && tabId !== undefined,
      onPartial:
        tabId !== undefined
          ? async (cues) => {
              if (controller.signal.aborted) return;
              try {
                await sendTabCommand(
                  tabId,
                  { type: 'wt:asr-partial', requestId, cues },
                  { frameId: MEDIA_COMMAND_FRAME_ID },
                );
              } catch {
                /* tab gone or no receiver */
              }
            }
          : undefined,
    });
  } finally {
    if (asrControllers.get(requestId)?.controller === controller) asrControllers.delete(requestId);
  }
}

async function handleTestProvider(provider: ProviderConfig): Promise<{ ok: boolean; result?: string; latencyMs?: number; error?: string }> {
  const started = Date.now();
  try {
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

/* ------------------------------ frame state map ------------------------------ */

const frameStates = new Map<number, Map<number, PageState>>();

function recordFrameState(tabId: number | undefined, frameId: number | undefined, state: PageState): void {
  if (tabId === undefined) return;
  let frames = frameStates.get(tabId);
  if (!frames) {
    frames = new Map();
    frameStates.set(tabId, frames);
  }
  frames.set(frameId ?? 0, state);
}

function cancelTabWork(tabId: number): void {
  pipeline.cancelTab(tabId);
  for (const requests of [ocrControllers, asrControllers]) {
    for (const request of requests.values()) {
      if (request.tabId === tabId) request.controller.abort();
    }
  }
}

chrome.tabs.onRemoved.addListener((tabId) => {
  frameStates.delete(tabId);
  cancelTabWork(tabId);
  void taskTable.removeTab(tabId).catch(() => undefined);
});

chrome.tabs.onUpdated.addListener((tabId, changeInfo) => {
  if (changeInfo.status !== 'loading') return;
  frameStates.delete(tabId);
  cancelTabWork(tabId);
  void taskTable.removeTab(tabId).catch(() => undefined);
});

async function handleGetFrameStates(tabId?: number): Promise<{ frames: FrameStateEntry[] }> {
  let target = tabId;
  if (target === undefined) {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    target = tab?.id;
  }
  if (target === undefined) return { frames: [] };
  const frames = frameStates.get(target);
  if (!frames) return { frames: [] };
  return {
    frames: [...frames.entries()]
      .sort((a, b) => a[0] - b[0])
      .map(([frameId, state]) => ({ frameId, state })),
  };
}

chrome.runtime.onConnect.addListener((port) => {
  bindStreamPort(port, pipeline, senderIsBlacklisted);
});

/* ------------------------------ OCR pipeline (3.0 F) ------------------------- */

interface MediaRequest {
  tabId?: number;
  controller: AbortController;
}
const ocrControllers = new Map<string, MediaRequest>();
const asrControllers = new Map<string, MediaRequest>();

async function handleOcrRequest(
  requestId: string,
  url: string,
  naturalWidth: number | undefined,
  naturalHeight: number | undefined,
  cacheIdentity: string | undefined,
  sender: chrome.runtime.MessageSender,
  userGesture: boolean,
): Promise<OcrResponse> {
  if (
    !ocrRequestAllowed({
      imageUrl: url,
      tabUrl: sender.tab?.url,
      senderUrl: sender.url,
      userGesture,
    })
  ) {
    return { ok: false, kind: 'config', error: '图片地址与当前页面不同源，已拒绝抓取' };
  }
  const controller = new AbortController();
  ocrControllers.set(requestId, { controller, tabId: sender.tab?.id });
  try {
    const settings = await getSettings(true);
    if (controller.signal.aborted) return { ok: false, kind: 'aborted', error: '请求已取消' };
    if (hostBlacklisted(hostnameFromUrl(sender.tab?.url ?? sender.url), settings.blacklist)) {
      return { ok: false, kind: 'config', error: '当前网站已列入黑名单，OCR 已停用' };
    }
    return await ocrRoundTrip.recognize({
      url,
      naturalWidth,
      naturalHeight,
      cacheIdentity,
      signal: controller.signal,
    });
  } finally {
    if (ocrControllers.get(requestId)?.controller === controller) ocrControllers.delete(requestId);
  }
}

/* ------------------------------ PDF reader (3.0 E) --------------------------- */

function looksLikePdfUrl(url: string): boolean {
  try {
    const u = new URL(url);
    return u.pathname.toLowerCase().endsWith('.pdf');
  } catch {
    return url.toLowerCase().split('?')[0].endsWith('.pdf');
  }
}

function viewerUrlFor(src: string): string {
  return chrome.runtime.getURL(`viewer/pdf-viewer.html?src=${encodeURIComponent(src)}`);
}

const pdfProgressByTab = new Map<number, { url: string; done: number; total: number; failed: number }>();

async function handlePdfOpen(url: string): Promise<{ ok: boolean; tabId?: number; error?: string }> {
  const settings = await getSettings();
  if (hostBlacklisted(hostnameFromUrl(url), settings.blacklist)) {
    return { ok: false, error: '当前网站已列入黑名单，PDF 阅读器已停用' };
  }
  if (!settings.pdfViewer.enabled) {
    return { ok: false, error: 'PDF 双语阅读器已在设置中关闭' };
  }
  let normalized: string;
  try {
    normalized = new URL(url).toString();
  } catch {
    return { ok: false, error: '无效的 URL' };
  }
  if (normalized.startsWith('chrome') || normalized.startsWith('about:')) {
    return { ok: false, error: '无法打开内部页面' };
  }
  const tab = await chrome.tabs.create({ url: viewerUrlFor(normalized) });
  return { ok: true, ...(tab.id !== undefined ? { tabId: tab.id } : {}) };
}

/* ------------------------------- resume (3.0 H) ------------------------------ */

/**
 * SW startup recovery (spec 3.0 §8.4 item 2): scan persisted in-flight
 * records whose tabs are still alive and ask the content scripts to
 * re-submit them. Cache idempotency skips anything already done.
 */
async function recoverInflightTasks(): Promise<void> {
  try {
    const inflight = await taskTable.listRecoverable();
    if (inflight.length === 0) return;
    const byTab = new Map<number, typeof inflight>();
    for (const rec of inflight) {
      if (rec.tabId < 0) continue;
      const list = byTab.get(rec.tabId) ?? [];
      list.push(rec);
      byTab.set(rec.tabId, list);
    }
    for (const [tabId, records] of byTab) {
      let tabExists = false;
      try {
        const tab = await chrome.tabs.get(tabId); // throws when the tab is gone
        tabExists = true;
        const currentRecords = records.filter(
          (record) => !record.pageUrl || !tab.url || record.pageUrl === tab.url,
        );
        const staleRecords = records.filter((record) => !currentRecords.includes(record));
        await taskTable.removeRecords(staleRecords);
        if (isExtensionViewerUrl(tab.url)) {
          const tasks = resumePayloadForTab(currentRecords, tab.url);
          if (tasks.length > 0) {
            const reply = await sendViewerResume(tabId, tasks);
            await taskTable.acknowledge(currentRecords, reply);
          }
        } else {
          const recordsByFrame = resumeRecordsByFrame(currentRecords, tab.url);
          for (const [frameId, frameRecords] of recordsByFrame) {
            const tasks = frameRecords.map((record) => ({
              key: record.taskKey,
              textHash: record.textHash,
            }));
            try {
              const response = await sendTabCommand(
                tabId,
                { type: 'wt:resume-inflight', tasks },
                { frameId },
              );
              await taskTable.acknowledge(frameRecords, response);
            } catch {
              /* Keep this frame's snapshot for a later recovery attempt. */
            }
          }
        }
      } catch {
        // Tab closed or receiver absent — keep records when the tab still exists.
      }
      if (!tabExists) await taskTable.removeTab(tabId);
    }
  } catch {
    /* IndexedDB unavailable; resume is best-effort */
  }
}

/* ------------------------------ context menus -------------------------------- */

const MENU_TRANSLATE_PAGE = 'wt-translate-page';
const MENU_TRANSLATE_SELECTION = 'wt-translate-selection';
const MENU_OPEN_PDF = 'wt-open-pdf';
const MENU_TRANSLATE_IMAGE = 'wt-translate-image';
const MENU_TRANSCRIBE_MEDIA = 'wt-transcribe-media';

let contextMenuUpdate: Promise<void> = Promise.resolve();

function setupContextMenus(settings?: Settings): Promise<void> {
  contextMenuUpdate = contextMenuUpdate
    .then(
      () =>
        new Promise<void>((resolve) => {
          chrome.contextMenus.removeAll(() => {
            try {
              chrome.contextMenus.create({
                id: MENU_TRANSLATE_PAGE,
                title: '翻译此页 (PolyPage)',
                contexts: ['page'],
              });
              chrome.contextMenus.create({
                id: MENU_TRANSLATE_SELECTION,
                title: '翻译选中文字 (PolyPage)',
                contexts: ['selection'],
              });
              const pdfEnabled = settings?.pdfViewer.enabled ?? true;
              if (pdfEnabled) {
                chrome.contextMenus.create({
                  id: MENU_OPEN_PDF,
                  title: '用 PolyPage 打开双语阅读器',
                  contexts: ['page', 'link'],
                });
              }
              const imageEnabled = (settings?.imageTranslate.enabled ?? true) &&
                settings?.imageTranslate.trigger !== 'hoverButton';
              if (imageEnabled) {
                if (!settings) {
                  chrome.contextMenus.create({
                    id: MENU_TRANSLATE_IMAGE,
                    title: '翻译图片文字 (PolyPage)',
                    contexts: ['image'],
                    enabled: true,
                  });
                } else {
                  const vision = activeProviderCapabilities(settings).vision;
                  const menu = imageContextMenuState(
                    true,
                    settings.imageTranslate.engine,
                    vision,
                    tesseractRuntimeAvailable(),
                  );
                  if (menu.create) {
                    chrome.contextMenus.create({
                      id: MENU_TRANSLATE_IMAGE,
                      title: menu.enabled ? `翻译图片文字 · ${imageRoute(settings)}` : menu.title,
                      contexts: ['image'],
                      enabled: menu.enabled,
                    });
                  }
                }
              }
              const asrEnabled = settings?.asr.enabled ?? true;
              const asr = settings ? activeProviderCapabilities(settings).asr : false;
              if (asrEnabled) {
                chrome.contextMenus.create({
                  id: MENU_TRANSCRIBE_MEDIA,
                  title: asr ? '转写并翻译 (PolyPage)' : '转写并翻译（当前服务不支持）',
                  contexts: ['video', 'audio'],
                  enabled: asr,
                });
              }
            } finally {
              resolve();
            }
          });
        }),
    )
    .catch(() => undefined);
  return contextMenuUpdate;
}

chrome.contextMenus.onClicked.addListener(async (info, tab) => {
  if (tab?.id === undefined) return;
  try {
    if (info.menuItemId === MENU_TRANSLATE_PAGE) {
      await sendTabCommand(tab.id, { type: 'wt:translate' });
    } else if (info.menuItemId === MENU_TRANSLATE_SELECTION) {
      await sendTabCommand(tab.id, { type: 'wt:translate-selection' });
    } else if (info.menuItemId === MENU_TRANSLATE_IMAGE) {
      const { imageTranslate } = await getSettings();
      if (!imageTranslate.enabled || imageTranslate.trigger === 'hoverButton') return;
      if (typeof info.srcUrl === 'string' && info.srcUrl !== '') {
        await sendTabCommand(
          tab.id,
          { type: 'wt:translate-image', url: info.srcUrl },
          { frameId: contextMenuFrameId(info.frameId) },
        );
      }
    } else if (info.menuItemId === MENU_TRANSCRIBE_MEDIA) {
      await sendTabCommand(tab.id, { type: 'wt:transcribe-media' }, { frameId: MEDIA_COMMAND_FRAME_ID });
    } else if (info.menuItemId === MENU_OPEN_PDF) {
      const url =
        typeof info.linkUrl === 'string' && info.linkUrl !== ''
          ? info.linkUrl
          : info.pageUrl ?? tab.url ?? '';
      if (url === '') return;
      // Content script may confirm/normalize the URL (page context).
      let target = url;
      if (!looksLikePdfUrl(url) && typeof info.linkUrl !== 'string') {
        try {
          const res = await sendTabCommand(tab.id, { type: 'wt:open-pdf-viewer' });
          if (res?.url) target = res.url;
        } catch {
          /* no content script — use the raw URL */
        }
      }
      void handlePdfOpen(target).then((res) => {
        if (!res.ok) void logError('pdf-open', 'config', res.error ?? '无法打开阅读器');
      });
    }
  } catch {
    // content script not present (e.g. chrome:// pages) — ignore
  }
});
/* ---------------------------------- router ----------------------------------- */

chrome.runtime.onMessage.addListener(
  (message: RuntimeMessage, sender: chrome.runtime.MessageSender, sendResponse) => {
    void (async () => {
      try {
        if (!protocolVersionOk(message)) {
          sendResponse(kindedFailure('config', `unsupported protocol v`));
          return;
        }
        const extensionOrigin = extensionOriginOf(chrome.runtime.getURL('/'));
        switch (message.type) {
          case 'translate': {
            const identity = translationIdentity(message.tabId, sender.tab?.id, sender.frameId);
            sendResponse(
              await handleTranslate(
                message.items,
                message.domain,
                identity.tabId,
                identity.frameId,
                message.pageLanguage,
                sender,
              ),
            );
            break;
          }
          case 'cancel-translations':
            if (sender.tab?.id !== undefined) {
              pipeline.cancelFrame(sender.tab.id, sender.frameId);
            }
            sendResponse({ ok: true });
            break;
          case 'translate-draft':
            if (await senderIsBlacklisted(sender)) {
              sendResponse(kindedFailure('config', '当前网站已列入黑名单，翻译已停用'));
              break;
            }
            sendResponse(await pipeline.translate(message.texts.map((text, index) => ({
              text, key: String(index), draft: true, domain: message.domain,
              tabId: sender.tab?.id, frameId: sender.frameId,
            })), { immediate: message.texts.length === 1 }));
            break;
          case 'translate-selection': {
            if (await senderIsBlacklisted(sender)) {
              sendResponse(kindedFailure('config', '当前网站已列入黑名单，翻译已停用'));
              break;
            }
            const settings = await getSettings();
            const outcome = await pipeline.translate(
              [
                {
                  text: message.text,
                  domain: message.domain,
                  tabId: sender.tab?.id,
                  frameId: sender.frameId,
                  key: 'selection',
                },
              ],
            );
            if (outcome.results.selection !== undefined) {
              const provider = settings.providers.find(
                (p) => p.id === (outcome.actualProviderId ?? settings.activeProviderId),
              );
              const target = provider
                ? effectiveLanguages(settings, provider).target
                : settings.defaultTargetLanguage;
              sendResponse({ ok: true, translated: outcome.results.selection, language: target });
            } else {
              sendResponse(kindedFailure(
                outcome.errors.selection?.kind ?? 'unknown',
                outcome.errors.selection?.message ?? '翻译失败',
              ));
            }
            break;
          }
          case 'translate-cue': {
            const res = await handleTranslateCue(message.text, message.domain, sender.tab?.id, sender);
            if (res.translated !== undefined) sendResponse({ ok: true, translated: res.translated });
            else sendResponse(kindedFailure(res.kind ?? 'unknown', res.error ?? '翻译失败'));
            break;
          }
          case 'get-content-settings': {
            await ensureGatewayProbed();
            const s = await getSettings();
            sendResponse(buildContentSettings(s, sender.tab?.url));
            break;
          }
          case 'get-settings-summary': {
            await ensureGatewayProbed();
            const s = await getSettings();
            const provider = s.providers.find((p) => p.id === s.activeProviderId);
            const summary: SettingsSummary = {
              providerName: provider?.name ?? '(未配置)',
              providerType: provider?.type ?? 'openai-compatible',
              targetLanguage: provider
                ? effectiveLanguages(s, provider).target
                : s.defaultTargetLanguage,
              sourceLanguage: provider
                ? effectiveLanguages(s, provider).source
                : s.defaultSourceLanguage,
              defaultDisplayMode: s.defaultDisplayMode,
              autoTranslate: s.autoTranslate,
              providerConfigured: !!provider && isProviderConfigured(provider),
              selectionTranslate: s.selectionTranslate,
              visionSupported: activeProviderCapabilities(s).vision,
              imageTranslateEnabled: s.imageTranslate.enabled,
              subtitlesEnabled: s.subtitles.enabled,
              pdfViewerEnabled: s.pdfViewer.enabled,
              selectionSpeak: s.selectionSpeak,
              asrSupported: activeProviderCapabilities(s).asr,
              asrEnabled: s.asr.enabled,
            };
            sendResponse(summary);
            break;
          }
          case 'get-full-settings':
            if (!isExtensionPageSender(sender, extensionOrigin)) {
              sendResponse({ settings: null, error: PRIVILEGED_SETTINGS_DENIED });
              break;
            }
            sendResponse({ settings: await getSettings(true) });
            break;
          case 'save-settings': {
            if (!isExtensionPageSender(sender, extensionOrigin)) {
              sendResponse({ ok: false, error: PRIVILEGED_SETTINGS_DENIED });
              break;
            }
            const providers = (message.settings as { providers?: unknown } | null)?.providers;
            if (Array.isArray(providers) && providers.some(invalidNativeHost)) {
              sendResponse(kindedFailure('config', INVALID_NATIVE_HOST));
              break;
            }
            const incoming = normalizeSettings(message.settings);
            const base =
              !message.replaceAll && message.baseSettings !== undefined
                ? normalizeSettings(message.baseSettings)
                : null;
            const next = await updateSettings(current => {
              const candidate = base ? mergeSettingsDraft(incoming, base, current) : incoming;
              if (candidate.providers.some(invalidGetAuth)) throw new ProviderError('config', GET_BODY_AUTH_ERROR);
              return applyFullSettingsSave(candidate, current, message.replaceAll ? 'replace' : 'merge-packs');
            });
            settingsCache = next;
            await setupContextMenus(next);
            void ensureGatewayProbed(next);
            sendResponse({ ok: true, settings: next });
            void broadcastSettingsChanged();
            break;
          }
          case 'set-selection-translate': {
            if (!isExtensionPageSender(sender, extensionOrigin)) {
              sendResponse({ ok: false, error: PRIVILEGED_SETTINGS_DENIED });
              break;
            }
            const selectionTranslate: SelectionTranslateMode = message.enabled ? 'always' : 'off';
            const next = await updateSettings(current => ({ ...current, selectionTranslate }));
            settingsCache = next;
            await setupContextMenus(next);
            sendResponse({ ok: true });
            void broadcastSettingsChanged();
            break;
          }
          case 'get-viewer-settings': {
            if (!isExtensionPageSender(sender, extensionOrigin)) {
              sendResponse({ ok: false, error: PRIVILEGED_SETTINGS_DENIED });
              break;
            }
            const s = await getSettings();
            const caps = activeProviderCapabilities(s);
            const tessRuntime = tesseractRuntimeAvailable();
            sendResponse({
              pdfViewer: {
                defaultMode: s.pdfViewer.defaultMode,
                skipHeadersFooters: s.pdfViewer.skipHeadersFooters,
                maxConcurrentPages: s.pdfViewer.maxConcurrentPages,
                scannedPageOcr: s.pdfViewer.scannedPageOcr,
                layoutPreset: s.pdfViewer.layoutPreset,
              },
              imageTranslate: {
                maxEdgePx: s.imageTranslate.maxEdgePx,
                engine: s.imageTranslate.engine,
                ocrAvailable: computeOcrAvailable(
                  s.imageTranslate.enabled,
                  s.imageTranslate.engine,
                  caps.vision,
                  tessRuntime,
                ),
                ocrUnavailableReason: ocrUnavailableReason(
                  s.imageTranslate.enabled,
                  s.imageTranslate.engine,
                  caps.vision,
                  tessRuntime,
                ),
              },
            });
            break;
          }
          case 'test-provider':
            if (!isExtensionPageSender(sender, extensionOrigin)) {
              sendResponse({ ok: false, error: PRIVILEGED_SETTINGS_DENIED });
              break;
            }
            if (invalidNativeHost(message.provider)) {
              sendResponse(kindedFailure('config', INVALID_NATIVE_HOST));
              break;
            }
            sendResponse(await handleTestProvider(normalizeProviderSafe(message.provider)));
            break;
          case 'list-provider-models': {
            if (!isExtensionPageSender(sender, extensionOrigin)) {
              sendResponse({ ok: false, error: PRIVILEGED_SETTINGS_DENIED });
              break;
            }
            const provider = normalizeProvider(message.provider);
            if (!provider) {
              sendResponse(kindedFailure('config', '翻译服务配置无效'));
              break;
            }
            sendResponse({ ok: true, models: await listProviderModels(provider) });
            break;
          }
          case 'opencode-go-quota':
            if (!isExtensionPageSender(sender, extensionOrigin)) {
              sendResponse({ ok: false, error: PRIVILEGED_SETTINGS_DENIED });
              break;
            }
            sendResponse({ ok: true, status: await openCodeGoQuotaStatus(message.providerId, message.apiKey, message.refresh === true) });
            break;
          case 'get-cache-stats':
            sendResponse(await cacheStats());
            break;
          case 'clear-cache':
            await cacheClear();
            await ocrCacheClear();
            sendResponse({ ok: true });
            break;
          case 'get-error-log': {
            const data = await chrome.storage.local.get(ERROR_LOG_KEY);
            sendResponse({ entries: Array.isArray(data[ERROR_LOG_KEY]) ? data[ERROR_LOG_KEY] : [] });
            break;
          }
          case 'clear-error-log':
            await chrome.storage.local.remove(ERROR_LOG_KEY);
            sendResponse({ ok: true });
            break;
          case 'report-frame-state':
            recordFrameState(sender.tab?.id, sender.frameId, message.state);
            sendResponse({ ok: true });
            break;
          case 'get-frame-states':
            sendResponse(await handleGetFrameStates(message.tabId));
            break;
          case 'host-status': {
            if (invalidNativeHost({ type: 'native-host', hostName: message.hostName })) {
              sendResponse({
                installed: false,
                error: INVALID_NATIVE_HOST,
                browser: detectBrowser(),
                reason: INVALID_NATIVE_HOST,
                probe: 'missing',
              });
              break;
            }
            const currentSettings = await getSettings();
            const selectedHost = activeGatewayHost(currentSettings);
            const hostName = message.hostName?.trim() || selectedHost;
            const backend = selectedHost === hostName
              ? activeGatewayBackend(currentSettings)
              : '';
            await probeGatewayOnce(hostName, backend);
            const state = gatewayProbes.state(hostName, backend);
            const ping = state.ping ?? { ok: false };
            const probe = gatewayProbes.kind(hostName, backend);
            sendResponse({
              installed: ping.ok,
              version: ping.version,
              protocol: state.caps?.protocol ?? ping.protocol,
              error: ping.error,
              browser: detectBrowser(),
              reason: ping.ok
                ? probe === 'stale-protocol'
                  ? '网关协议过旧，视觉/转写不可用'
                  : undefined
                : nativeFailureReason(ping.error),
              probe,
            });
            break;
          }
          case 'get-provider-stats':
            sendResponse({ stats: snapshotStats() });
            break;
          case 'get-export-payload': {
            let tabId = message.tabId;
            if (tabId === undefined) {
              const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
              tabId = tab?.id;
            }
            if (tabId === undefined) {
              sendResponse({ ok: false, error: '找不到活动标签页' });
              break;
            }
            try {
              // Export is defined for the main document. Target frame 0 so an
              // iframe cannot win the browser's first-response race.
              const payload = await sendTabCommand(
                tabId,
                { type: 'wt:collect-export' },
                { frameId: TOP_FRAME_ID },
              );
              sendResponse({ ok: true, ...payload });
            } catch (e) {
              sendResponse({ ok: false, error: e instanceof Error ? e.message : String(e) });
            }
            break;
          }
          /* ---------------------------- 3.0 additions --------------------------- */
          case 'ocr-request':
            if (!sender.url) {
              sendResponse({ ok: false, kind: 'config', error: '缺少调用方 URL' });
              break;
            }
            sendResponse(
              await handleOcrRequest(
                message.requestId,
                message.url,
                message.naturalWidth,
                message.naturalHeight,
                message.cacheIdentity,
                sender,
                message.userGesture === true,
              ),
            );
            break;
          case 'ocr-cancel': {
            ocrControllers.get(message.requestId)?.controller.abort();
            sendResponse({ ok: true });
            break;
          }
          case 'mark-feedback': {
            const s = await getSettings();
            const provider = s.providers.find((p) => p.id === s.activeProviderId);
            const entry: FeedbackEntry = {
              ts: Date.now(),
              source: message.source,
              translation: message.translation,
              pageUrl: sanitizeFeedbackPageUrl(message.pageUrl),
              where: message.where,
              ...(message.providerName ? { providerName: message.providerName } : {}),
              ...(provider ? { providerId: provider.id } : {}),
            };
            if (!entry.providerName && provider) entry.providerName = provider.name;
            await appendFeedback(entry);
            sendResponse({ ok: true });
            break;
          }
          case 'get-feedback-log':
            sendResponse({ entries: await loadFeedbackLog() });
            break;
          case 'delete-feedback-entry':
            await deleteFeedbackEntry(message.ts);
            sendResponse({ ok: true });
            break;
          case 'clear-feedback-log':
            await clearFeedbackLog();
            sendResponse({ ok: true });
            break;
          case 'pdf-open':
            sendResponse(await handlePdfOpen(message.url));
            break;
          case 'pdf-progress':
            if (sender.tab?.id !== undefined) {
              pdfProgressByTab.set(sender.tab.id, {
                url: message.url,
                done: message.done,
                total: message.total,
                failed: message.failed,
              });
            }
            sendResponse({ ok: true });
            break;
          case 'asr-start':
            sendResponse(
              await handleAsrStart(
                message.requestId,
                message.mime,
                message.base64,
                message.windowStart,
                message.windowDuration,
                message.languageHint,
                sender.tab?.id,
              ),
            );
            break;
          case 'tm-clear':
            await translationMemory.clear();
            tmSessionHits = 0;
            sendResponse({ ok: true });
            break;
          case 'tm-stats': {
            const stats = await translationMemory.stats();
            const s = await getSettings();
            sendResponse({
              entries: stats.entries,
              hits: stats.hits,
              sessionHits: tmSessionHits,
              enabled: s.translationMemory.enabled,
            });
            break;
          }
          case 'ocr-pack-download': {
            try {
              if (!knownPackId(message.lang)) {
                sendResponse({ ok: false, error: '未列出的语言包' });
                break;
              }
              await ocrPacks.download(message.lang);
              void broadcastSettingsChanged();
              sendResponse({ ok: true });
            } catch (e) {
              sendResponse({ ok: false, error: e instanceof Error ? e.message : String(e) });
            }
            break;
          }
          case 'ocr-pack-progress':
            sendResponse({ packs: await ocrPacks.status() });
            break;
          case 'ocr-pack-remove': {
            try {
              await ocrPacks.remove(message.lang);
              sendResponse({ ok: true });
              void broadcastSettingsChanged();
            } catch (e) {
              sendResponse({ ok: false, error: e instanceof Error ? e.message : String(e) });
            }
            break;
          }
          case 'asr-cancel': {
            asrControllers.get(message.requestId)?.controller.abort();
            sendResponse({ ok: true });
            break;
          }
          case 'ack-inflight':
          case 'get-inflight': {
            const tabId = tabIdForTranslate(message.tabId, sender.tab?.id);
            const viewer = isExtensionPageSender(sender, extensionOrigin) &&
              new URL(sender.url!).pathname === '/viewer/pdf-viewer.html';
            if (tabId === undefined || !viewer) {
              sendResponse(message.type === 'get-inflight' ? { tasks: [] } : { ok: false });
              break;
            }
            let url: string | undefined;
            try {
              url = (await chrome.tabs.get(tabId)).url;
            } catch {
              sendResponse(message.type === 'get-inflight' ? { tasks: [] } : { ok: false });
              break;
            }
            const mine = (await taskTable.listRecoverable()).filter(r =>
              r.tabId === tabId && r.frameId === 0 && (!r.pageUrl || r.pageUrl === url));
            if (message.type === 'ack-inflight') {
              await taskTable.acknowledge(mine, { ok: true, acceptedTasks: message.acceptedTasks }, true);
              sendResponse({ ok: true });
            } else {
              sendResponse({ tasks: resumePayloadForTab(mine, url, true) });
            }
            break;
          }
          default:
            sendResponse(kindedFailure('config', 'unknown message'));
        }
      } catch (e) {
        const err = toProviderError(e);
        await logError('message-handler', err.kind, err.message);
        sendResponse(kindedFailure(err.kind, err.message));
      }
    })();
    return true; // async response
  },
);

function normalizeProviderSafe(raw: ProviderConfig): ProviderConfig {
  // Reuse settings normalization to coerce the provider shape.
  const normalized = normalizeSettings({ providers: [raw], activeProviderId: raw.id });
  return normalized.providers[0];
}

/* --------------------- webNavigation auto-open (3.0 E, P1) ------------------- */

async function maybeAutoOpenPdf(details: { tabId: number; frameId: number; url: string }): Promise<void> {
  if (details.frameId !== 0) return;
  if (!looksLikePdfUrl(details.url)) return;
  if (details.url.startsWith('chrome-extension://')) return;
  try {
    const settings = await getSettings();
    if (hostBlacklisted(hostnameFromUrl(details.url), settings.blacklist)) return;
    if (!settings.pdfViewer.enabled || !settings.pdfViewer.autoOpen) return;
    const granted = await chrome.permissions.contains({ permissions: ['webNavigation'] });
    if (!granted) return;
    await chrome.tabs.update(details.tabId, { url: viewerUrlFor(details.url) });
  } catch {
    /* permission missing or tab gone */
  }
}

if (chrome.webNavigation?.onCompleted) {
  chrome.webNavigation.onCompleted.addListener((details) => {
    void maybeAutoOpenPdf(details);
  });
}

/* ------------------------------ install & commands --------------------------- */

chrome.runtime.onInstalled.addListener(async (details) => {
  if (details.reason === 'install') await initializeSettings();
  await setupContextMenus(await getSettings(true).catch(() => undefined));
});

// Service workers can restart; make sure context menus exist.
void getSettings(true)
  .then((s) => setupContextMenus(s))
  .catch(() => setupContextMenus());
startOpenCodeGoQuotaMonitor();

// 3.0 resume: recover persisted in-flight tasks on every SW start.
void recoverInflightTasks();
void ensureGatewayProbed();

chrome.commands.onCommand.addListener(async (command) => {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (!tab?.id) return;
  try {
    if (command === 'toggle-translate') {
      await sendTabCommand(tab.id, { type: 'wt:toggle' });
    } else if (command === 'repeat-selection') {
      // 3.0 (spec §8.3 item 2): Alt+Q repeats the last selection translate.
      await sendTabCommand(tab.id, { type: 'wt:repeat-selection' });
    }
  } catch {
    // content script not present (e.g. chrome:// pages) — ignore
  }
});
