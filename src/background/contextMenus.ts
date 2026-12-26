import { sendTabCommand } from '../messaging/messages';
import { imageContextMenuState, tesseractRuntimeAvailable } from '../shared/tesseractRuntime';
import type { Settings } from '../shared/types';
import { contextMenuFrameId } from './contextMenuRouting';
import { logError } from './diagnostics';
import { activeProviderCapabilities } from './gatewayStatus';
import { handlePdfOpen, looksLikePdfUrl } from './pdfRequests';
import { getSettings, imageRoute } from './settingsState';

const MENU_TRANSLATE_PAGE = 'wt-translate-page';
const MENU_TRANSLATE_SELECTION = 'wt-translate-selection';
const MENU_OPEN_PDF = 'wt-open-pdf';
const MENU_TRANSLATE_IMAGE = 'wt-translate-image';
const MENU_TRANSCRIBE_MEDIA = 'wt-transcribe-media';

let contextMenuUpdate: Promise<void> = Promise.resolve();

export function setupContextMenus(settings?: Settings): Promise<void> {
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

export function registerContextMenus(): void {
  chrome.contextMenus.onClicked.addListener(async (info, tab) => {
    if (tab?.id === undefined) return;
    try {
      if (info.menuItemId === MENU_TRANSLATE_PAGE) {
        await sendTabCommand(tab.id, { type: 'wt:translate' });
      } else if (info.menuItemId === MENU_TRANSLATE_SELECTION) {
        await sendTabCommand(tab.id, { type: 'wt:translate-selection' }, { frameId: contextMenuFrameId(info.frameId) });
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
        // A detached frame or changed target must not fall back to another player.
        const reply = await sendTabCommand(tab.id, {
          type: 'wt:transcribe-media', contextSrc: info.srcUrl ?? '',
        }, { frameId: contextMenuFrameId(info.frameId) }).catch(() => null);
        if (!reply?.ok) void logError('transcribe-media', 'config', reply?.error ?? '无法定位右键点击的媒体，请重试');
      } else if (info.menuItemId === MENU_OPEN_PDF) {
        const frameId = contextMenuFrameId(info.frameId);
        const url = info.linkUrl || (frameId === 0 ? info.pageUrl ?? tab.url : info.frameUrl) || '';
        if (url === '') return;
        // Content script may confirm/normalize the URL (page context).
        let target = url;
        if (!looksLikePdfUrl(url) && typeof info.linkUrl !== 'string') {
          try {
            const res = await sendTabCommand(tab.id, { type: 'wt:open-pdf-viewer' }, { frameId });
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
}
