import { MEDIA_COMMAND_FRAME_ID, sendTabCommand } from '../messaging/messages';
import type { AsrResponse } from '../messaging/messages';
import { AsrRoundTrip } from '../asr/roundtrip';
import { createProvider } from '../providers/provider';
import { base64ToBytes } from '../shared/binaryChunk';
import { recordStat } from './diagnostics';
import { getSettings } from './settingsState';
import { translateMediaTexts } from './translationRequests';
import { hostBlacklisted, hostnameFromUrl } from '../shared/siteRules';

const asrControllers = new Map<string, { tabId?: number; controller: AbortController }>();

const asrRoundTrip = new AsrRoundTrip({
  getSettings,
  createProvider,
  translateTexts: (texts, signal) => translateMediaTexts(texts, 'asr', signal),
  recordStat,
});

export async function handleAsrStart(
  requestId: string,
  mime: string,
  base64: string,
  windowStart: number,
  windowDuration: number,
  languageHint?: string,
  tabId?: number,
  frameId = MEDIA_COMMAND_FRAME_ID,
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
                  { frameId },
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

export function cancelAsr(requestId: string): void {
  asrControllers.get(requestId)?.controller.abort();
}

export function cancelTabAsr(tabId: number): void {
  for (const request of asrControllers.values()) {
    if (request.tabId === tabId) request.controller.abort();
  }
}
