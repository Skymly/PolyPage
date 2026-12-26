/**
 * Content script bootstrap (2.0, spec 2.0 §9; evolved for 3.0 pillars F/G/H).
 * Wires the PageTranslator, DOM observer, selection translator, site rules,
 * subtitle manager, image translate entries, feedback marker and the
 * popup/background commands. Runs in every frame (all_frames).
 */
import { protocolVersionOk, sendRuntime } from '../messaging/messages';
import type { TabCommand } from '../messaging/messages';
import {
  BILINGUAL_CLASS,
  INLINE_DST_CLASS,
  INLINE_SRC_CLASS,
  LANGUAGE_DETECT_MAX_SAMPLES,
  LANGUAGE_DETECT_SAMPLE_CHARS,
  NAV_TRANSLATION_CLASS,
  SHADOW_STYLE_ATTR,
} from '../shared/constants';
import { detectLanguage, pageLanguageBlocksAutoTranslate } from '../shared/languageDetect';
import { shouldStartAutoTranslate } from '../shared/settingsSync';
import { resolveLanguageCode } from '../shared/langCodes';
import type { ContentSettings, EffectiveRule, PageState } from '../shared/types';
import { DomObserver } from './observer';
import { effectiveRuleForHost, hostBlacklisted, resolveBlacklistHost, topLevelHostname } from './rules';
import { isInsertedOwnElement } from './scanner';
import { SelectionTranslator } from './selection';
import { DraftTranslator } from './draftTranslator';
import { PageTranslator } from './translator';
import {
  AsrSession,
  SubtitleManager,
  captureMediaWindow,
  fullCapturePrompt,
  isAbortError,
  rejectWholeFileFallback,
  resolveCaptureDuration,
  settleTabResponse,
} from './media';
import { bytesToBase64 } from '../shared/binaryChunk';
import { ImageTranslateController } from './imageButton';
import { OCR_OVERLAY_HOST_CLASS, removeImageOverlay } from '../ocr/overlay';
import { restorePage } from './restorePage';
import { FeedbackMarker } from './feedback';

const translator = new PageTranslator();
translator.init();

const selectionTranslator = new SelectionTranslator();
const draftTranslator = new DraftTranslator();
const subtitleManager = new SubtitleManager(cancelAsr);
const asrSession = new AsrSession();
const imageController = new ImageTranslateController();
const feedbackMarker = new FeedbackMarker();

let contentSettings: ContentSettings | null = null;
let effectiveRule: EffectiveRule | null = null;
/** 3.0: detected page language (spec 3.0 §8.1). */
let pageLanguage: string | null = null;
let pageLanguageConfident = false;
/** 3.0: auto-translate skipped because page language == target language. */
let autoSkipped = false;

function isOwnNode(node: Node): boolean {
  if (!(node instanceof Element)) {
    // Text nodes: owned when their parent is one of our elements.
    const parent = node.parentElement;
    if (!parent) return false;
    return isOwnNode(parent);
  }
  if (node.hasAttribute?.(SHADOW_STYLE_ATTR)) return true;
  if (isInsertedOwnElement(node)) return true;
  if (
    node.classList.contains('wt-tooltip-host') ||
    node.classList.contains('wt-selection-host') ||
    node.classList.contains('wt-draft-host') ||
    node.classList.contains('wt-ocr-host') ||
    node.classList.contains(OCR_OVERLAY_HOST_CLASS) ||
    node.classList.contains('wt-img-btn') ||
    node.classList.contains('wt-feedback-btn') ||
    node.classList.contains('wt-subtitle-host')
  ) {
    return true;
  }
  return (
    node.closest(
      `.${BILINGUAL_CLASS}, .${NAV_TRANSLATION_CLASS}, .wt-tooltip-host, .${INLINE_SRC_CLASS}, .${INLINE_DST_CLASS}`,
    ) !== null
  );
}

const observer = new DomObserver(
  () => {
    if (translator.active) translator.rescan();
  },
  isOwnNode,
);

/* ---------------------------- frame state reporting --------------------------- */

/** PageState augmented with the 3.0 frame-level fields. */
function extendedState(): PageState {
  const state = translator.state();
  state.pageLanguage = pageLanguage;
  state.autoSkipped = autoSkipped;
  state.subtitles = subtitleManager.state();
  state.subtitleVideos = subtitleManager.subtitleVideoCount();
  state.captionlessMedia = subtitleManager.captionlessMediaCount();
  state.asrActive = subtitleManager.asrActive() || asrSession.active;
  state.asrWindow = subtitleManager.asrWindow;
  state.asrTranslationStatus = subtitleManager.translationStatus;
  state.asrTranslationError = subtitleManager.translationError;
  state.mediaInteraction = subtitleManager.interaction;
  state.exportSource = subtitleManager.exportSource;
  state.ocrPanelText = imageController.panelText();
  return state;
}

let reportTimer: number | null = null;
translator.onStateChange = () => {
  scheduleReport();
};

function scheduleReport(): void {
  if (reportTimer !== null) return;
  reportTimer = window.setTimeout(() => {
    reportTimer = null;
    sendRuntime({ type: 'report-frame-state', state: extendedState() }).catch(() => {
      /* background may be restarting; popup polls again later */
    });
  }, 300);
}

/* ------------------------------- language detect ------------------------------ */

function detectPageLanguage(): void {
  if (contentSettings?.languageDetection === 'off') {
    pageLanguage = null;
    pageLanguageConfident = false;
    translator.configure({ pageLanguage: null });
    return;
  }
  const nodes = document.querySelectorAll('p, h1, h2, h3, h4, li, blockquote, td');
  const samples: string[] = [];
  for (const node of Array.from(nodes)) {
    if (isOwnNode(node)) continue;
    const text = (node.textContent ?? '').trim();
    if (text.length < 8) continue;
    samples.push(text.slice(0, LANGUAGE_DETECT_SAMPLE_CHARS));
    if (samples.length >= LANGUAGE_DETECT_MAX_SAMPLES) break;
  }
  const result = detectLanguage(samples);
  pageLanguage = result.language;
  pageLanguageConfident = result.confident;
  translator.configure({ pageLanguage: result.confident ? result.language : null });
}

/** True when a confident detection matches the configured target. */
function pageMatchesTargetLanguage(): boolean {
  if (!contentSettings) return false;
  const target = resolveLanguageCode(contentSettings.defaultTargetLanguage);
  if (!target) return false;
  const base = target.split('-')[0].toLowerCase();
  return pageLanguageBlocksAutoTranslate(pageLanguage, pageLanguageConfident, base);
}

function cancelAsr(): void {
  const requestId = asrSession.abort();
  if (requestId) void sendRuntime({ type: 'asr-cancel', requestId }).catch(() => undefined);
  subtitleManager.closeAsr();
  scheduleReport();
}

async function handleTranscribeMedia(force: boolean, contextSrc?: string): Promise<{ ok: boolean; skipped?: string; cancelled?: boolean; error?: string }> {
  const context = contextSrc === undefined ? undefined : subtitleManager.takeContextTarget(contextSrc);
  if (context === null) return { ok:false, error:'无法定位右键点击的媒体，请重试' };
  if (asrSession.inFlight || subtitleManager.asrActive()) {
    if (context && context !== subtitleManager.asrTargetMedia()) {
      return { ok:false, error:'请先关闭另一播放器的转写' };
    }
    cancelAsr();
    return { ok: true, cancelled: true };
  }
  if (!contentSettings?.asrEnabled) return { ok: false, error: '语音转写已关闭' };
  if (!contentSettings.asrSupported) return { ok: false, error: '当前翻译服务不支持转写' };
  if (contentSettings.asrTextError) return { ok:false, error:contentSettings.asrTextError };
  const media = subtitleManager.pickCaptionlessMedia(context);
  if (!media) {
    if ((context || subtitleManager.mediaForTranscription()) && !force) {
      return { ok: true, skipped: 'has-tracks' };
    }
    return { ok: false, error: '无法确定要转写的无字幕媒体，请先点击目标播放器' };
  }
  const maxSeconds = contentSettings.asrMaxSeconds ?? 90;
  const resolved = resolveCaptureDuration({
    mediaDuration: media.duration,
    currentTime: media.currentTime || 0,
    maxSeconds,
    confirmFull: contentSettings.asrConfirmFull ?? true,
    confirmFullNow: (remaining) =>
      window.confirm(fullCapturePrompt(maxSeconds, remaining)),
  });
  if (resolved.ended || resolved.duration <= 0) return { ok: false, error: '媒体已播放完毕' };
  const duration = resolved.duration;
  subtitleManager.pinAsrTarget(media);
  const { requestId, signal } = asrSession.start();
  scheduleReport();
  try {
    let captured: Awaited<ReturnType<typeof captureMediaWindow>>;
    try {
      captured = await captureMediaWindow(media, duration, signal, contentSettings.asrInputFormats);
    } catch (e) {
      if (isAbortError(e) || signal.aborted) return { ok: true, cancelled: true };
      return rejectWholeFileFallback(e);
    }
    if (signal.aborted) return { ok: true, cancelled: true };
    if (subtitleManager.asrTargetMedia() !== media) return { ok: false, error: '媒体已切换，请重新转写' };
    subtitleManager.setAsrClock(captured.start, captured.rate);
    const res = await sendRuntime({
      type: 'asr-start',
      requestId,
      mime: captured.mime,
      base64: bytesToBase64(captured.bytes),
      windowStart: captured.start,
      windowDuration: captured.duration / captured.rate,
      languageHint: pageLanguageConfident ? pageLanguage ?? undefined : undefined,
    });
    if (signal.aborted) return { ok: true, cancelled: true };
    if (subtitleManager.asrTargetMedia() !== media) return { ok: false, error: '媒体已切换，请重新转写' };
    if (!res?.ok) return { ok: false, error: res && 'error' in res ? res.error : '转写失败' };
    if (!res.cues.length) return { ok: false, error: '没有识别到语音，请检查播放位置后重试' };
    subtitleManager.translationStatus = res.translationStatus ?? 'complete';
    subtitleManager.translationError = res.translationError;
    subtitleManager.applyAsrPartial(
      res.cues.map((c) => ({
        startTime: c.start,
        endTime: c.end,
        text: c.text,
        translation: c.translation,
        translationError: c.translationError ?? (c.translation?.trim() ? undefined : res.translationError ?? '未返回译文'),
      })),
    );
    subtitleManager.setReplayWindow(captured.start, captured.duration);
    scheduleReport();
    return { ok: true };
  } catch (error) {
    if (signal.aborted) return { ok: true, cancelled: true };
    throw error;
  } finally {
    if (asrSession.requestId === requestId && !subtitleManager.asrWindow) subtitleManager.closeAsr();
    asrSession.finish(requestId);
    scheduleReport();
  }
}

/* --------------------------------- commands ---------------------------------- */

function defaultMode(): ContentSettings['defaultDisplayMode'] {
  return effectiveRule?.defaultMode ?? contentSettings?.defaultDisplayMode ?? 'bilingual';
}

function restorePageLayers(): void {
  const asrRequestId = restorePage({
    abortAsr: () => asrSession.abort(),
    cancelImage: () => imageController.restore(),
    restoreTranslator: () => translator.restore(),
    restoreSubtitles: () => subtitleManager.restoreAll(),
    removeOverlay: removeImageOverlay,
    stopObserver: () => observer.stop(),
    scheduleReport,
  });
  if (asrRequestId) void sendRuntime({ type: 'asr-cancel', requestId: asrRequestId }).catch(() => undefined);
  if (!translator.blacklisted && contentSettings?.asrEnabled) subtitleManager.wireInteraction();
}

function rejectWhenBlacklisted(): { ok: false; error: string } | null {
  return translator.blacklisted ? { ok: false, error: '当前网站已列入黑名单，入口已停用' } : null;
}

function selectionFrameFocused(): boolean {
  if (!document.hasFocus()) return false;
  let focused = document.activeElement;
  while (focused?.shadowRoot?.activeElement) focused = focused.shadowRoot.activeElement;
  return !(focused instanceof HTMLIFrameElement || focused instanceof HTMLFrameElement);
}

async function handleCommand(cmd: TabCommand): Promise<unknown> {
  switch (cmd.type) {
    case 'wt:get-state':
      return extendedState();
    case 'wt:translate': {
      const blocked = rejectWhenBlacklisted();
      if (blocked) return blocked;
      observer.start();
      const mode = cmd.mode ?? defaultMode();
      void translator.translate(mode);
      return { ok: true };
    }
    case 'wt:restore': {
      restorePageLayers();
      return { ok: true };
    }
    case 'wt:toggle': {
      const blocked = rejectWhenBlacklisted();
      if (blocked) return blocked;
      if (translator.active) {
        restorePageLayers();
      } else {
        observer.start();
        void translator.translate(defaultMode());
      }
      return { ok: true };
    }
    case 'wt:set-mode':
      if (translator.blacklisted) return rejectWhenBlacklisted();
      if (!translator.active && cmd.mode !== 'original') observer.start();
      void translator.setMode(cmd.mode);
      return { ok: true };
    case 'wt:retry-failed':
      if (translator.blacklisted) return rejectWhenBlacklisted();
      void translator.retryFailed();
      return { ok: true };
    case 'wt:rescan':
      if (translator.blacklisted) return rejectWhenBlacklisted();
      observer.start();
      translator.rescan();
      return { ok: true };
    case 'wt:translate-selection':
      if (translator.blacklisted) return rejectWhenBlacklisted();
      return { ok: selectionTranslator.translateCurrentSelection() };
    case 'wt:collect-export':
      return translator.collectExport();
    case 'wt:export-srt':
      return { srt: subtitleManager.exportSrt(), title: document.title, source: subtitleManager.exportSource };
    /* ------------------------------ 3.0 additions ----------------------------- */
    case 'wt:open-pdf-viewer':
      return { ok: true, url: location.href };
    case 'wt:translate-image':
      if (translator.blacklisted) return rejectWhenBlacklisted();
      imageController.translateImage(cmd.url, undefined, true);
      return { ok: true };
    case 'wt:toggle-subtitles': {
      if (translator.blacklisted) return rejectWhenBlacklisted();
      if (!contentSettings?.subtitlesEnabled) return { ok: false, error: '字幕翻译已关闭' };
      subtitleManager.configure({
        bilingual: contentSettings?.subtitleBilingual ?? 'both',
        fontSizePct: contentSettings?.subtitleFontSizePct ?? 100,
        swapSrcDst: contentSettings?.subtitleSwapSrcDst ?? false,
        background: contentSettings?.subtitleBackground ?? 'rgba(0,0,0,.62)',
        position: contentSettings?.subtitlePosition ?? 'bottom',
      });
      subtitleManager.toggle();
      scheduleReport();
      return { ok: true };
    }
    case 'wt:repeat-selection':
      // Commands lack a frame id. Only the focused leaf may replay a selection.
      if (cmd.focusedOnly && !selectionFrameFocused()) {
        return { ok: false };
      }
      if (translator.blacklisted) return rejectWhenBlacklisted();
      return { ok: selectionTranslator.repeatLast() };
    case 'wt:resume-inflight':
      if (translator.blacklisted) return rejectWhenBlacklisted();
      return { ok: true, acceptedTasks: translator.startResumeInflight(cmd.tasks) };
    case 'wt:transcribe-media':
      if (translator.blacklisted) return rejectWhenBlacklisted();
      return handleTranscribeMedia(cmd.force === true, cmd.contextSrc);
    case 'wt:replay-asr':
      if (translator.blacklisted) return rejectWhenBlacklisted();
      await subtitleManager.replayAsr();
      return { ok: true };
    case 'wt:asr-partial':
      if (translator.blacklisted) return rejectWhenBlacklisted();
      if (!asrSession.active || cmd.requestId !== asrSession.requestId) return { ok: false };
      subtitleManager.applyAsrPartial(
        cmd.cues.map((c) => ({ startTime: c.start, endTime: c.end, text: c.text })),
      );
      return { ok: true };
    case 'wt:settings-changed':
      applyLiveSettings(cmd.settings);
      return { ok: true };
    default:
      return { ok: false };
  }
}

chrome.runtime.onMessage.addListener((message: TabCommand, _sender, sendResponse) => {
  if (typeof message?.type !== 'string' || !message.type.startsWith('wt:')) return false;
  if (!protocolVersionOk(message)) {
    sendResponse({ ok: false });
    return true;
  }
  settleTabResponse(handleCommand(message), sendResponse);
  return true; // async response
});

/* ----------------------------------- init ------------------------------------ */

async function init(): Promise<void> {
  subtitleManager.wireInteraction();
  try {
    contentSettings = await sendRuntime({ type: 'get-content-settings' });
  } catch {
    return; // background unavailable; popup actions will still work when it wakes up
  }

  const blacklisted = applyLoadedSettings(contentSettings);

  if (!blacklisted) {
    selectionTranslator.start();
    imageController.init();
    feedbackMarker.init();
  }

  if (document.body) {
    detectPageLanguage();
  } else {
    window.addEventListener(
      'DOMContentLoaded',
      () => {
        detectPageLanguage();
      },
      { once: true },
    );
  }

  if (!blacklisted) observer.start();
  window.addEventListener('pagehide', () => {
    observer.stop();
    cancelAsr();
    imageController.restore();
    subtitleManager.restoreAll();
    removeImageOverlay();
  });
  if (!blacklisted) translator.rescan();

  if (
    shouldStartAutoTranslate(
      'init',
      contentSettings.autoTranslate,
      blacklisted,
      pageMatchesTargetLanguage(),
    )
  ) {
    void translator.translate(defaultMode());
  } else if (contentSettings.autoTranslate && !blacklisted && pageMatchesTargetLanguage()) {
    autoSkipped = true;
  }
  scheduleReport();
}

/** Reconfigure from a projected snapshot. Does not start listeners (M-43 live). */
function applyLoadedSettings(cs: ContentSettings): boolean {
  contentSettings = cs;
  effectiveRule = effectiveRuleForHost(location.hostname, cs.siteRules);
  translator.configure({
    minTextLength: effectiveRule.minTextLength ?? cs.minTextLength,
    rule: effectiveRule,
    inlineBudget: cs.inlineBudget,
    viewportBudget: cs.viewportBudget,
    streamingAvailable: cs.streamingSupported === true,
  });
  const topHost = resolveBlacklistHost(topLevelHostname(), cs.tabHostname ?? '');
  const blacklisted = hostBlacklisted(topHost, cs.blacklist);
  translator.blacklisted = blacklisted;
  draftTranslator.configure(!blacklisted, cs.draftTargetLanguage ?? '英语');
  selectionTranslator.setMode(blacklisted ? 'off' : cs.selectionTranslate);
  selectionTranslator.setSpeak(cs.selectionSpeak);
  selectionTranslator.setStreamingTarget(cs.streamingSupported ? cs.selectionTargetLanguage : null);
  if (blacklisted || !cs.asrEnabled || !cs.asrSupported) cancelAsr();
  if (blacklisted) {
    translator.restore();
    selectionTranslator.destroy();
    imageController.destroy();
    feedbackMarker.destroy();
    subtitleManager.disable();
    observer.stop();
    removeImageOverlay();
  } else {
    observer.start();
    selectionTranslator.start();
    imageController.init();
    feedbackMarker.init();
    const ocrAvailable = cs.ocrAvailable ?? cs.visionSupported;
    imageController.configure({
      enabled: cs.imageTranslateEnabled,
      trigger: cs.imageTranslateTrigger,
      route: cs.imageRoute,
      visionSupported: cs.visionSupported,
      overlayEnabled: cs.imageOverlayEnabled === true,
      ocrAvailable,
      disabledReason: ocrAvailable
        ? null
        : (cs.ocrEngine === 'tesseract-wasm'
            ? '本地 OCR 不可用'
            : '当前翻译服务不支持视觉翻译，请切换到 OpenAI-compatible 多模态服务或改用 tesseract-wasm'),
    });
    if (cs.subtitlesEnabled) {
      subtitleManager.configure({
        bilingual: cs.subtitleBilingual ?? 'both',
        fontSizePct: cs.subtitleFontSizePct ?? 100,
        swapSrcDst: cs.subtitleSwapSrcDst ?? false,
        background: cs.subtitleBackground ?? 'rgba(0,0,0,.62)',
        position: cs.subtitlePosition ?? 'bottom',
      });
      // Site-caption rules describe where captions can be found. They do not
      // authorize a network request until the user explicitly starts subtitles.
      subtitleManager.applySelectors(effectiveRule.subtitleSelectors);
      subtitleManager.setTranslationRevision(cs.subtitleRevision);
    } else if (cs.asrEnabled) {
      subtitleManager.disableSubtitles();
    } else {
      subtitleManager.disable();
    }
    if (cs.asrEnabled || cs.subtitlesEnabled) subtitleManager.wireInteraction();
  }
  return blacklisted;
}

function applyLiveSettings(cs: ContentSettings): void {
  applyLoadedSettings(cs);
  if (document.body) {
    detectPageLanguage();
  }
  scheduleReport();
}

void init();
