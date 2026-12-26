/**
 * Background service worker entry point and runtime message adapter.
 * OCR uses the separate round-trip cache described in ADR-0002.
 */
import { TOP_FRAME_ID, kindedFailure, protocolVersionOk, sendTabCommand } from '../messaging/messages';
import type { RuntimeMessage } from '../messaging/messages';
import { listProviderModels } from '../providers/modelCatalog';
import { ProviderError, toProviderError } from '../providers/provider';
// Register provider factories before handling browser events.
import '../providers/openai-compatible';
import '../providers/opencode-go';
import '../providers/custom-http';
import '../providers/deepl';
import '../providers/azure-translator';
import '../providers/google-translate';
import '../providers/native-host';
import { ocrCacheClear } from '../ocr/resultCache';
import { ERROR_LOG_KEY } from '../shared/constants';
import type { FeedbackEntry, ProviderConfig, SelectionTranslateMode, SettingsSummary } from '../shared/types';
import { cacheClear, cacheStats } from '../storage/cache';
import {
  appendFeedback,
  clearFeedbackLog,
  deleteFeedbackEntry,
  loadFeedbackLog,
  sanitizeFeedbackPageUrl,
} from '../storage/feedback';
import { applyFullSettingsSave, normalizeProvider, normalizeSettings, initializeSettings, mergeSettingsDraft } from '../storage/settings';
import { effectiveLanguages, isProviderConfigured } from '../translation/context';
import { cancelAsr, cancelTabAsr, handleAsrStart } from './asrRequests';
import { registerContextMenus, setupContextMenus } from './contextMenus';
import { logError, snapshotStats } from './diagnostics';
import { activeProviderCapabilities, ensureGatewayProbed, hostStatus, matchesGateway } from './gatewayStatus';
import { cancelOcr, cancelTabOcr, downloadOcrPack, handleOcrRequest, ocrPackStatus, removeOcrPack } from './ocrRequests';
import { openCodeGoQuotaStatus, startOpenCodeGoQuotaMonitor } from './opencodeGoQuota';
import { handlePdfOpen, pdfProgressByTab, registerPdfAutoOpen } from './pdfRequests';
import { PRIVILEGED_SETTINGS_DENIED, extensionOriginOf, isExtensionPageSender } from './privilegedSender';
import { translationIdentity } from './recoverInflight';
import { broadcastSettingsChanged, buildContentSettings, getSettings, persistSettings, senderIsBlacklisted } from './settingsState';
import { handleGetFrameStates, recordFrameState, recoverInflightTasks, registerTabCleanup, viewerInflight } from './tabState';
import {
  cancelFrameTranslations,
  cancelTranslations,
  translateDraft,
  clearTranslationMemory,
  handleTestProvider,
  handleTranslate,
  handleTranslateCue,
  registerTranslationPort,
  translateSelection,
  translationMemoryStats,
} from './translationRequests';
import { GET_BODY_AUTH_ERROR, invalidGetAuth, invalidThinkingLevel, THINKING_LEVEL_ERROR } from '../shared/providerValidation';
import { INVALID_NATIVE_HOST, invalidNativeHost } from '../shared/nativeHostName';
import { computeOcrAvailable, ocrUnavailableReason, tesseractRuntimeAvailable } from '../shared/tesseractRuntime';

// Keep credentials and history in trusted extension contexts. Firefox versions
// without this API keep credentials in extension-origin IndexedDB.
if (typeof chrome.storage.local.setAccessLevel === 'function') {
  void chrome.storage.local.setAccessLevel({ accessLevel: 'TRUSTED_CONTEXTS' })
    .catch(() => console.warn('无法限制本机存储访问，请检查浏览器版本'));
}

function cancelTabWork(tabId: number): void {
  cancelTranslations(tabId);
  cancelTabAsr(tabId);
  cancelTabOcr(tabId);
}

async function refreshGatewaySurfaces(hostName: string, backend: string): Promise<void> {
  const settings = await getSettings();
  if (!matchesGateway(settings, hostName, backend)) return;
  await setupContextMenus(settings);
  await broadcastSettingsChanged(cancelTabWork);
}

registerTabCleanup(cancelTabWork);
registerTranslationPort();
registerContextMenus();
registerPdfAutoOpen();
startOpenCodeGoQuotaMonitor();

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
              cancelFrameTranslations(sender.tab.id, sender.frameId);
            }
            sendResponse({ ok: true });
            break;
          case 'translate-draft':
            if (await senderIsBlacklisted(sender)) {
              sendResponse(kindedFailure('config', '当前网站已列入黑名单，翻译已停用'));
              break;
            }
            sendResponse(await translateDraft(message.texts, message.domain, sender.tab?.id, sender.frameId));
            break;
          case 'translate-selection':
            if (await senderIsBlacklisted(sender)) {
              sendResponse(kindedFailure('config', '当前网站已列入黑名单，翻译已停用'));
              break;
            }
            sendResponse(await translateSelection(message.text, message.domain, sender.tab?.id, sender.frameId));
            break;
          case 'translate-cue': {
            const res = await handleTranslateCue(message.text, message.domain, sender.tab?.id, sender);
            if (res.translated !== undefined) sendResponse({ ok: true, translated: res.translated });
            else sendResponse(kindedFailure(res.kind ?? 'unknown', res.error ?? '翻译失败'));
            break;
          }
          case 'get-content-settings': {
            await ensureGatewayProbed(await getSettings(), refreshGatewaySurfaces);
            const s = await getSettings();
            sendResponse(buildContentSettings(s, sender.tab?.url));
            break;
          }
          case 'get-settings-summary': {
            await ensureGatewayProbed(await getSettings(), refreshGatewaySurfaces);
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
            const next = await persistSettings(current => {
              const candidate = base ? mergeSettingsDraft(incoming, base, current) : incoming;
              if (candidate.providers.some(invalidGetAuth)) throw new ProviderError('config', GET_BODY_AUTH_ERROR);
              for (const provider of candidate.providers.filter(invalidThinkingLevel)) {
                // Keep pre-existing settings editable while refusing new incompatible combinations.
                const old = current.providers.find(p => p.id === provider.id);
                if (!old || old.type !== provider.type || old.model !== provider.model ||
                    old.baseUrl !== provider.baseUrl || old.thinkingLevel !== provider.thinkingLevel) {
                  throw new ProviderError('config', provider.name + '：' + THINKING_LEVEL_ERROR);
                }
              }
              return applyFullSettingsSave(candidate, current, message.replaceAll ? 'replace' : 'merge-packs');
            });
            await setupContextMenus(next);
            void ensureGatewayProbed(next, refreshGatewaySurfaces);
            sendResponse({ ok: true, settings: next });
            void broadcastSettingsChanged(cancelTabWork);
            break;
          }
          case 'set-selection-translate': {
            if (!isExtensionPageSender(sender, extensionOrigin)) {
              sendResponse({ ok: false, error: PRIVILEGED_SETTINGS_DENIED });
              break;
            }
            const selectionTranslate: SelectionTranslateMode = message.enabled ? 'always' : 'off';
            const next = await persistSettings(current => ({ ...current, selectionTranslate }));
            await setupContextMenus(next);
            sendResponse({ ok: true });
            void broadcastSettingsChanged(cancelTabWork);
            break;
          }
          case 'get-viewer-settings': {
            if (!isExtensionPageSender(sender, extensionOrigin)) {
              sendResponse({ ok: false, error: PRIVILEGED_SETTINGS_DENIED });
              break;
            }
            let s = await getSettings();
            let caps = activeProviderCapabilities(s);
            // Let the reader paint immediately. A follow-up request joins the
            // current probe and reads the active route again after it settles.
            if (message.waitForGateway && caps.gatewayProbe === 'unprobed') {
              await ensureGatewayProbed(s, refreshGatewaySurfaces);
              s = await getSettings();
              caps = activeProviderCapabilities(s);
            }
            const ocrProbing = s.pdfViewer.scannedPageOcr && s.imageTranslate.enabled &&
              s.imageTranslate.engine === 'llm-vision' && caps.gatewayProbe === 'unprobed';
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
                ocrProbing,
                ocrAvailable: computeOcrAvailable(
                  s.imageTranslate.enabled,
                  s.imageTranslate.engine,
                  caps.vision,
                  tessRuntime,
                ),
                ocrUnavailableReason: ocrProbing ? null : ocrUnavailableReason(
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
          case 'host-status':
            sendResponse(await hostStatus(message.hostName, await getSettings(), refreshGatewaySurfaces));
            break;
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
            cancelOcr(message.requestId);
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
                sender.frameId,
              ),
            );
            break;
          case 'tm-clear':
            await clearTranslationMemory();
            sendResponse({ ok: true });
            break;
          case 'tm-stats':
            sendResponse(await translationMemoryStats());
            break;
          case 'ocr-pack-download': {
            const result = await downloadOcrPack(message.lang);
            if (result.ok) void broadcastSettingsChanged(cancelTabWork);
            sendResponse(result);
            break;
          }
          case 'ocr-pack-progress':
            sendResponse({ packs: await ocrPackStatus() });
            break;
          case 'ocr-pack-remove':
            await removeOcrPack(message.lang);
            sendResponse({ ok: true });
            void broadcastSettingsChanged(cancelTabWork);
            break;
          case 'asr-cancel': {
            cancelAsr(message.requestId);
            sendResponse({ ok: true });
            break;
          }
          case 'ack-inflight':
          case 'get-inflight':
            sendResponse(await viewerInflight(message, sender, extensionOrigin));
            break;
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

chrome.runtime.onInstalled.addListener(async (details) => {
  if (details.reason === 'install') await initializeSettings();
  await setupContextMenus(await getSettings(true).catch(() => undefined));
});

// Service workers can restart; make sure context menus exist.
void getSettings(true)
  .then((s) => setupContextMenus(s))
  .catch(() => setupContextMenus());

// 3.0 resume: recover persisted in-flight tasks on every SW start.
void recoverInflightTasks();
void getSettings().then(s => ensureGatewayProbed(s, refreshGatewaySurfaces));

chrome.commands.onCommand.addListener(async (command) => {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (!tab?.id) return;
  try {
    if (command === 'toggle-translate') {
      await sendTabCommand(tab.id, { type: 'wt:toggle' });
    } else if (command === 'repeat-selection') {
      // 3.0 (spec §8.3 item 2): Alt+Q repeats the last selection translate.
      await sendTabCommand(tab.id, { type: 'wt:repeat-selection', focusedOnly: true });
    }
  } catch {
    // content script not present (e.g. chrome:// pages) — ignore
  }
});
