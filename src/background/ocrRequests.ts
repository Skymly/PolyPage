import type { OcrResponse } from '../messaging/messages';
import {
  IdbOcrPackStore,
  OcrPackManager,
  knownPackId,
  ocrMissingPackMessage,
} from '../ocr/packs';
import { ChromeOcrCache } from '../ocr/resultCache';
import { OcrRoundTrip } from '../ocr/roundtrip';
import { createProvider } from '../providers/provider';
import { ocrRequestAllowed } from '../shared/imageAccess';
import { logError, recordStat } from './diagnostics';
import { getSettings, persistSettings } from './settingsState';
import { translateMediaTexts } from './translationRequests';
import { hostBlacklisted, hostnameFromUrl } from '../shared/siteRules';
import { settingsWithOcrPack } from '../storage/settings';

const ocrPacks = new OcrPackManager(new IdbOcrPackStore(), undefined, undefined, async (id, enabled) => {
  await persistSettings(current => settingsWithOcrPack(current, id, enabled));
});

const ocrControllers = new Map<string, { tabId?: number; controller: AbortController }>();

const ocrRoundTrip = new OcrRoundTrip({
  getSettings,
  cache: new ChromeOcrCache(),
  createProvider,
  translateTexts: (texts, signal, acceptSettings) => translateMediaTexts(texts, 'ocr', signal, acceptSettings),
  prepareTesseractLangs: async (tessLangs, extraLangs) => {
    const resolved = await ocrPacks.prepare(tessLangs, extraLangs);
    const skipped = ocrMissingPackMessage(resolved.missing);
    if (skipped) await logError('ocr', 'config', skipped);
    return resolved.langs;
  },
  recordStat,
  logError,
});

export async function handleOcrRequest(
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

export function cancelOcr(requestId: string): void {
  ocrControllers.get(requestId)?.controller.abort();
}

export function cancelTabOcr(tabId: number): void {
  for (const request of ocrControllers.values()) {
    if (request.tabId === tabId) request.controller.abort();
  }
}

export async function downloadOcrPack(lang: string) {
  if (!knownPackId(lang)) return { ok: false, error: '未列出的语言包' };
  await ocrPacks.download(lang);
  return { ok: true };
}

export function removeOcrPack(lang: string) {
  return ocrPacks.remove(lang);
}

export function ocrPackStatus() {
  return ocrPacks.status();
}
