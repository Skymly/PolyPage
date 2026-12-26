import { asrTextError } from '../asr/preflight';
import { withProtocol } from '../messaging/messages';
import { hostBlacklisted, hostnameFromUrl } from '../shared/siteRules';
import { computeOcrAvailable, tesseractRuntimeAvailable } from '../shared/tesseractRuntime';
import type { ContentSettings, Settings } from '../shared/types';
import { loadSettings, updateSettings } from '../storage/settings';
import { buildFailoverChain, effectiveLanguages, isProviderConfigured } from '../translation/context';
import { activeProviderCapabilities } from './gatewayStatus';

let settingsCache: Settings | null = null;

export async function senderIsBlacklisted(sender: chrome.runtime.MessageSender): Promise<boolean> {
  const settings = await getSettings();
  return hostBlacklisted(hostnameFromUrl(sender.tab?.url ?? sender.url), settings.blacklist);
}

export async function getSettings(force = false): Promise<Settings> {
  if (!settingsCache || force) settingsCache = await loadSettings();
  return settingsCache;
}

export async function persistSettings(change: (settings: Settings) => Settings): Promise<Settings> {
  settingsCache = await updateSettings(change);
  return settingsCache;
}

export function imageRoute(settings: Settings): string {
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

// Keep the provider configuration private. Only an opaque revision crosses
// the extension boundary, and unrelated settings broadcasts reuse it.
let lastSubtitleSettings: string | undefined;
let revision = '';
function subtitleRevision(s: Settings): string {
  const key = JSON.stringify([s.activeProviderId, s.providers, s.failoverChain,
    s.defaultSourceLanguage, s.defaultTargetLanguage, s.glossaryVersion, s.glossary, s.outputSanitize]);
  if (key !== lastSubtitleSettings) {
    lastSubtitleSettings = key;
    revision = crypto.randomUUID();
  }
  return revision;
}

export function buildContentSettings(s: Settings, tabUrl?: string): ContentSettings {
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
    asrInputFormats: caps.asrInputFormats,
    asrTextError: asrTextError(s, caps.supportsText),
    subtitleRevision: subtitleRevision(s),
    asrMaxSeconds: s.asr.maxSeconds,
    asrConfirmFull: s.asr.confirmFull,
    asrMaxUploadMb: s.asr.maxUploadMb,
    imageOverlayEnabled: s.imageOverlay.enabled,
    asrStreaming: s.asr.streaming,
    streamingSupported: caps.streaming,
    tabHostname: hostnameFromUrl(tabUrl),
  };
}

export async function broadcastSettingsChanged(cancelTabWork: (tabId: number) => void): Promise<void> {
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
