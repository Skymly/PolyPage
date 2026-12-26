/**
 * Message protocol between content script, popup, options and background.
 *
 * Two channels:
 *  - RuntimeMessage: chrome.runtime.sendMessage (content/popup/options -> background)
 *  - TabCommand:     chrome.tabs.sendMessage   (background/popup -> content script)
 *  - Viewer resume:  chrome.runtime.sendMessage type viewer:resume-inflight
 *    (background -> PDF reader extension page; tabs.sendMessage cannot reach it)

 *
 * 2.0 (protocol v2, spec 2.0 §9.2):
 *  - every message carries v: 2 (absent means v1, handled compatibly);
 *  - new: report-frame-state / get-frame-states (frame aggregation),
 *    host-status (gateway probe), get-provider-stats (P1 ops),
 *    wt:translate-selection (context menu / shortcut);
 *  - streaming deltas use a runtime Port ("wt-stream"), not one-shot messages.
 *
 * 3.0 (protocol v3, spec 3.0 §9.2):
 *  - every message carries v: 3; messages without v are treated as an older
 *    protocol version and stay fully compatible (spec 3.0 §0 item 1);
 *  - new: ocr-request / ocr-cancel (image OCR), translate-cue (subtitle
 *    low-latency path), mark-feedback / feedback log access, pdf-open /
 *    pdf-progress (PDF reader);
 *  - new TabCommands: wt:open-pdf-viewer, wt:translate-image,
 *    wt:toggle-subtitles, wt:repeat-selection, wt:resume-inflight.
 *
 * 4.0 (protocol v4, spec 4.0 §9.2):
 *  - every message carries v: 4; messages without v stay compatible;
 *  - new: asr-start / asr-cancel; TabCommand wt:transcribe-media.
 *
 * 4.1 (protocol v5, spec 4.1 §9.2):
 *  - every message carries v: 5; messages without v stay compatible;
 *  - new: tm-clear / tm-stats; ocr-pack-download / ocr-pack-progress /
 *    ocr-pack-remove; TabCommand wt:asr-partial.
 *
 * 4.2 (protocol v6, spec 4.2 §9.2):
 *  - every message carries v: 6; messages without v stay compatible;
 *  - no new bypass-queue translate API; ASR increments reuse wt:asr-partial.
 */
import type {
  ContentSettings,
  DisplayMode,
  ErrorKind,
  ErrorLogEntry,
  FeedbackEntry,
  FrameStateEntry,
  OcrSegment,
  PageState,
  ProviderConfig,
  ProviderModel,
  ProviderStats,
  ResumeReply,
  ResumeTask,
  Settings,
  SettingsSummary,
  TranslateResults,
  TranslationStageStatus,
  TranslationItem,
  ViewerSettings,
} from '../shared/types';
import type { OpenCodeGoQuotaStatus } from '../providers/opencode-go';

export const PROTOCOL_VERSION = 6;

/** Stamp v last so a caller-supplied v cannot override the current protocol. */
export function withProtocol<T extends object>(message: T): T & { v: number } {
  return { ...message, v: PROTOCOL_VERSION };
}

/** Absent v and the previous extension protocol stay compatible. */
export function protocolVersionOk(raw: unknown): boolean {
  if (raw === null || typeof raw !== 'object') return true;
  const v = (raw as { v?: unknown }).v;
  if (v === undefined) return true;
  return v === PROTOCOL_VERSION || v === PROTOCOL_VERSION - 1;
}

export function kindedFailure(kind: ErrorKind, error: string): { ok: false; kind: ErrorKind; error: string } {
  return { ok: false, kind, error };
}

/* --------------------------- content -> background --------------------------- */

export type RuntimeMessage =
  | { type: 'translate'; v?: number; items: TranslationItem[]; domain?: string; pageLanguage?: string | null; tabId?: number }
  | { type: 'translate-selection'; v?: number; text: string; domain?: string }
  | { type: 'translate-draft'; v?: number; texts: string[]; domain?: string }
  /** 3.0: low-latency single-text path for subtitle cues (no batch window). */
  | { type: 'translate-cue'; v?: number; text: string; domain?: string }
  | { type: 'get-content-settings'; v?: number }
  | { type: 'get-settings-summary'; v?: number }
  | { type: 'get-full-settings'; v?: number }
  | { type: 'save-settings'; v?: number; settings: unknown; baseSettings?: unknown; replaceAll?: boolean }
  | { type: 'set-selection-translate'; v?: number; enabled: boolean }
  | { type: 'get-viewer-settings'; v?: number; waitForGateway?: boolean }
  | { type: 'test-provider'; v?: number; provider: ProviderConfig }
  | { type: 'list-provider-models'; v?: number; provider: ProviderConfig }
  | { type: 'opencode-go-quota'; v?: number; providerId: string; apiKey: string; refresh?: boolean }
  | { type: 'get-cache-stats'; v?: number }
  | { type: 'clear-cache'; v?: number }
  | { type: 'get-error-log'; v?: number }
  | { type: 'clear-error-log'; v?: number }
  /** 2.0: content script reports its frame's page state. */
  | { type: 'report-frame-state'; v?: number; state: PageState }
  /** 2.0 (spec §5.3 item 5): abort in-flight translations for this tab. */
  | { type: 'cancel-translations'; v?: number }
  /** 2.0: popup asks for aggregated per-frame states of a tab. */
  | { type: 'get-frame-states'; v?: number; tabId?: number }
  /** 2.0: gateway installation/health probe. */
  | { type: 'host-status'; v?: number; hostName?: string }
  /** 2.0 (P1): per-provider sliding window stats. */
  | { type: 'get-provider-stats'; v?: number }
  /** 2.0 (P1): bilingual export payload for the active tab. */
  | { type: 'get-export-payload'; v?: number; tabId?: number }
  /* ------------------------------ 3.0 additions ----------------------------- */
  /** 3.0 (pillar F): translate an image through the vision pipeline. */
  | { type: 'ocr-request'; v?: number; requestId: string; url: string; naturalWidth?: number; naturalHeight?: number; cacheIdentity?: string; userGesture?: boolean }
  /** 3.0 (pillar F): abort an in-flight OCR request. */
  | { type: 'ocr-cancel'; v?: number; requestId: string }
  /** 3.0 (pillar H): mark a bad translation into the feedback log. */
  | { type: 'mark-feedback'; v?: number; source: string; translation: string; pageUrl: string; where: FeedbackEntry['where']; providerName?: string }
  | { type: 'get-feedback-log'; v?: number }
  | { type: 'delete-feedback-entry'; v?: number; ts: number }
  | { type: 'clear-feedback-log'; v?: number }
  /** 3.0 (pillar E): open the PDF bilingual reader for a URL. */
  | { type: 'pdf-open'; v?: number; url: string }
  /** 3.0 (pillar E): viewer progress report (popup hint). */
  | { type: 'pdf-progress'; v?: number; url: string; done: number; total: number; failed: number }
  | {
      type: 'asr-start';
      v?: number;
      requestId: string;
      mime: string;
      base64: string;
      windowStart: number;
      windowDuration: number;
      languageHint?: string;
    }
  | { type: 'asr-cancel'; v?: number; requestId: string }
  | { type: 'tm-clear'; v?: number }
  | { type: 'tm-stats'; v?: number }
  | { type: 'ocr-pack-download'; v?: number; lang: string }
  | { type: 'ocr-pack-progress'; v?: number }
  | { type: 'ocr-pack-remove'; v?: number; lang: string }
  /** 3.0 H / M-03: PDF viewer pulls persisted inflight after it has pages. */
  | { type: 'get-inflight'; v?: number; tabId?: number }
  | { type: 'ack-inflight'; v?: number; tabId?: number; acceptedTasks: ResumeTask[] };

export type OcrResponse =
  | {
      ok: true;
      segments: OcrSegment[];
      cached: boolean;
      engine: string;
      recognitionOnly?: boolean;
      /** Local recognition time, excluding text translation. Omitted for cache hits. */
      recognitionMs?: number;
      translationStatus?: TranslationStageStatus;
      translationError?: string;
    }
  | { ok: false; kind: ErrorKind; error: string };

export type RuntimeResponseFor<M extends RuntimeMessage> =
  M extends { type: 'translate' } ? TranslateResults :
  M extends { type: 'translate-draft' } ? TranslateResults :
  M extends { type: 'translate-selection' } ? { ok: boolean; translated?: string; language?: string; error?: string; kind?: ErrorKind } :
  M extends { type: 'translate-cue' } ? { ok: boolean; translated?: string; error?: string; kind?: ErrorKind } :
  M extends { type: 'get-content-settings' } ? ContentSettings :
  M extends { type: 'get-settings-summary' } ? SettingsSummary :
  M extends { type: 'get-full-settings' } ? { settings: unknown } :
  M extends { type: 'save-settings' } ? { ok: boolean; error?: string; settings?: Settings } :
  M extends { type: 'set-selection-translate' } ? { ok: boolean; error?: string } :
  M extends { type: 'get-viewer-settings' } ? ViewerSettings :
  M extends { type: 'test-provider' } ? { ok: boolean; result?: string; latencyMs?: number; error?: string; probeOnly?: boolean } :
  M extends { type: 'list-provider-models' } ? { ok: true; models: ProviderModel[] } | { ok: false; error: string } :
  M extends { type: 'opencode-go-quota' } ? { ok: true; status: OpenCodeGoQuotaStatus | null } | { ok: false; error: string } :
  M extends { type: 'get-cache-stats' } ? { entries: number } :
  M extends { type: 'clear-cache' } ? { ok: true } :
  M extends { type: 'get-error-log' } ? { entries: ErrorLogEntry[] } :
  M extends { type: 'clear-error-log' } ? { ok: true } :
  M extends { type: 'report-frame-state' } ? { ok: true } :
  M extends { type: 'cancel-translations' } ? { ok: true } :
  M extends { type: 'get-frame-states' } ? { frames: FrameStateEntry[] } :
  M extends { type: 'host-status' } ? { installed: boolean; version?: string; protocol?: number; error?: string; browser?: 'firefox' | 'chromium'; reason?: string; probe?: 'unprobed' | 'missing' | 'backend-error' | 'stale-protocol' | 'ok' } :
  M extends { type: 'get-provider-stats' } ? { stats: Record<string, ProviderStats> } :
  M extends { type: 'get-export-payload' } ? { ok: boolean; entries?: ExportEntry[]; title?: string; url?: string; error?: string } :
  M extends { type: 'ocr-request' } ? OcrResponse :
  M extends { type: 'ocr-cancel' } ? { ok: true } :
  M extends { type: 'mark-feedback' } ? { ok: boolean; error?: string } :
  M extends { type: 'get-feedback-log' } ? { entries: FeedbackEntry[] } :
  M extends { type: 'delete-feedback-entry' } ? { ok: true } :
  M extends { type: 'clear-feedback-log' } ? { ok: true } :
  M extends { type: 'pdf-open' } ? { ok: boolean; tabId?: number; error?: string } :
  M extends { type: 'pdf-progress' } ? { ok: true } :
  M extends { type: 'asr-start' } ? AsrResponse :
  M extends { type: 'asr-cancel' } ? { ok: true } :
  M extends { type: 'tm-clear' } ? { ok: true } :
  M extends { type: 'tm-stats' } ? { entries: number; hits: number; sessionHits: number; enabled: boolean } :
  M extends { type: 'ocr-pack-download' } ? { ok: boolean; error?: string } :
  M extends { type: 'ocr-pack-progress' } ? { packs: Array<{ id: string; name: string; bytes: number; status: string; received?: number; error?: string; bundled?: boolean }> } :
  M extends { type: 'ocr-pack-remove' } ? { ok: boolean; error?: string } :
  M extends { type: 'get-inflight' } ? { tasks: ResumeTask[] } :
  M extends { type: 'ack-inflight' } ? { ok: boolean } :
  never;

export type AsrResponse =
  | {
      ok: true;
      cues: Array<{ start: number; end: number; text: string; translation?: string; translationError?: string }>;
      translationStatus?: TranslationStageStatus;
      translationError?: string;
    }
  | { ok: false; kind: ErrorKind; error: string };

export interface ExportEntry {
  original: string;
  translated: string | null;
  status: 'done' | 'pending' | 'error' | 'idle';
  tag: string;
}

export function sendRuntime<M extends RuntimeMessage>(
  message: M,
): Promise<RuntimeResponseFor<M>> {
  return new Promise((resolve, reject) => {
    try {
      chrome.runtime.sendMessage(withProtocol(message), (response) => {
        const err = chrome.runtime.lastError;
        if (err) reject(new Error(err.message ?? 'runtime message failed'));
        else resolve(response as RuntimeResponseFor<M>);
      });
    } catch (e) {
      reject(e instanceof Error ? e : new Error(String(e)));
    }
  });
}

/* ------------------------------ streaming port ------------------------------- */

export const STREAM_PORT_NAME = 'wt-stream';

/**
 * Stream callers send page context only. The service worker derives tabId and
 * frameId from Port.sender so a page cannot choose another frame's scope.
 */
export type StreamPortInit = { items: TranslationItem[]; domain?: string; pageLanguage?: string | null };
export type StreamPortMessage =
  | { type: 'delta'; key: string; delta: string }
  | { type: 'done'; key: string; text: string; actualProviderId?: string; actualProviderName?: string }
  | { type: 'error'; key: string; kind: string; message: string }
  | { type: 'finished' };

/* ------------------------------ -> content script ---------------------------- */

export type TabCommand =
  | { type: 'wt:translate'; v?: number; mode?: DisplayMode }
  | { type: 'wt:restore'; v?: number }
  | { type: 'wt:toggle'; v?: number }
  | { type: 'wt:set-mode'; v?: number; mode: DisplayMode }
  | { type: 'wt:retry-failed'; v?: number }
  | { type: 'wt:rescan'; v?: number }
  | { type: 'wt:get-state'; v?: number }
  /** 2.0: context menu / command — translate the current selection. */
  | { type: 'wt:translate-selection'; v?: number }
  /** 2.0 (P1): collect bilingual export payload. */
  | { type: 'wt:collect-export'; v?: number }
  /* ------------------------------ 3.0 additions ----------------------------- */
  /** 3.0 (pillar E): answer with the tab's URL so the background can open
   *  the PDF reader (context menu page entry). */
  | { type: 'wt:open-pdf-viewer'; v?: number }
  /** 3.0 (pillar F): open the image OCR panel for an image URL. */
  | { type: 'wt:translate-image'; v?: number; url: string }
  /** 3.0 (pillar G): toggle the subtitle layer on the active video. */
  | { type: 'wt:toggle-subtitles'; v?: number }
  | { type: 'wt:export-srt'; v?: number }
  /** 3.0 (pillar H): repeat the last selection translation (Alt+Q). */
  | { type: 'wt:repeat-selection'; v?: number; focusedOnly?: boolean }
  /** 3.0 (pillar H): re-submit persisted in-flight tasks after SW restart. */
  | { type: 'wt:resume-inflight'; v?: number; tasks: ResumeTask[] }
  | { type: 'wt:transcribe-media'; v?: number; force?: boolean; contextSrc?: string }
  | { type: 'wt:replay-asr'; v?: number }
  | { type: 'wt:asr-partial'; v?: number; requestId?: string; cues: Array<{ start: number; end: number; text: string }> }
  /** M-43: SW broadcasts projected content settings after a settings write. */
  | { type: 'wt:settings-changed'; v?: number; settings: ContentSettings };

export type TabCommandResponse<C extends TabCommand> =
  C extends { type: 'wt:get-state' } ? PageState :
  C extends { type: 'wt:collect-export' } ? { entries: ExportEntry[]; title: string } :
  C extends { type: 'wt:export-srt' } ? { srt: string; title: string; source?: string } :
  C extends { type: 'wt:open-pdf-viewer' } ? { ok: true; url: string } :
  C extends { type: 'wt:resume-inflight' } ? ResumeReply :
  C extends { type: 'wt:transcribe-media' | 'wt:replay-asr' } ? { ok: boolean; cancelled?: boolean; skipped?: string; error?: string } :
  { ok: true };

/** SW → PDF viewer extension page (not a content script). */
export const VIEWER_RESUME_TYPE = 'viewer:resume-inflight' as const;

export function sendViewerResume(
  tabId: number,
  tasks: ResumeTask[],
): Promise<ResumeReply> {
  return new Promise((resolve, reject) => {
    try {
      chrome.runtime.sendMessage(
        withProtocol({ type: VIEWER_RESUME_TYPE, tabId, tasks }),
        (response: ResumeReply | undefined) => {
          const err = chrome.runtime.lastError;
          if (err) reject(new Error(err.message ?? 'viewer resume failed'));
          else if (response?.ok !== true) reject(new Error('viewer resume not accepted'));
          else resolve(response);
        },
      );
    } catch (e) {
      reject(e instanceof Error ? e : new Error(String(e)));
    }
  });
}

/** Top frame only — commands must not fan out under all_frames (M-51). */
export const TOP_FRAME_ID = 0;
/** Default for the top frame when no other media frame is selected. */
export const MEDIA_COMMAND_FRAME_ID = TOP_FRAME_ID;

export function sendTabCommand<C extends TabCommand>(
  tabId: number,
  command: C,
  options?: { frameId?: number },
): Promise<TabCommandResponse<C>> {
  return new Promise((resolve, reject) => {
    try {
      const payload = withProtocol(command);
      const reply = (response: TabCommandResponse<C>): void => {
        const err = chrome.runtime.lastError;
        if (err) reject(new Error(err.message ?? 'tab message failed'));
        else resolve(response);
      };
      if (options?.frameId !== undefined) {
        chrome.tabs.sendMessage(tabId, payload, { frameId: options.frameId }, reply);
      } else {
        chrome.tabs.sendMessage(tabId, payload, reply);
      }
    } catch (e) {
      reject(e instanceof Error ? e : new Error(String(e)));
    }
  });
}
