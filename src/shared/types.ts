/**
 * Shared type definitions used across background, content, popup and options.
 * 2.0: schema v2 types (glossary, site rules, failover, selection translate,
 * inline mode, native-host provider). See docs/history/PolyPage-2.0.md.
 * 3.0: schema v3 types (PDF viewer, image translate, subtitles, language
 * detection, selection speak, feedback log, resume task table). See
 * docs/history/PolyPage-3.0.md.
 * 4.0: schema v4 types (ASR, translation memory, subtitle style,
 * scanned-page OCR, tesseract langs). See docs/history/PolyPage-4.0.md.
 * 4.1: schema v5 types (ocrPacks, imageOverlay, asr.streaming,
 * pdf layoutPreset). See docs/history/PolyPage-4.1.md.
 * 4.2: schema v6 types (outputSanitize). See PolyPage-4.2.md.
 */
import type { ReasoningEffort, ThinkingLevel } from './modelThinking';

/** Display modes. 2.0 adds `inline` (sixth mode, spec 2.0 §7.2). */
export type DisplayMode =
  | 'original'
  | 'translated'
  | 'translated_hover_original'
  | 'original_hover_translated'
  | 'bilingual'
  | 'inline';

export const DISPLAY_MODES: DisplayMode[] = [
  'original',
  'translated',
  'translated_hover_original',
  'original_hover_translated',
  'bilingual',
  'inline',
];

export function parseDisplayMode(value: unknown): DisplayMode | null {
  return DISPLAY_MODES.includes(value as DisplayMode) ? (value as DisplayMode) : null;
}

/**
 * Provider types. 1.0: openai-compatible, custom-http.
 * 2.0 adds: deepl, azure-translator, google-translate, native-host.
 */
export type ProviderType =
  | 'openai-compatible'
  | 'opencode-go'
  | 'custom-http'
  | 'deepl'
  | 'azure-translator'
  | 'google-translate'
  | 'native-host';

export type ApiKeyPlacement = 'header' | 'query' | 'body';

/** Selection-translate trigger strategy (spec 2.0 §7.1). */
export type SelectionTranslateMode = 'always' | 'alt' | 'off';

/* ----------------------------- 3.0 schema v3 types ---------------------------- */

/** PDF bilingual reader display modes (subset of DisplayMode, spec 3.0 §5.4). */
export type PdfViewerMode = 'bilingual' | 'translated_hover_original';

/** 4.1 P2: PDF clustering preset. */
export type PdfLayoutPreset = 'auto' | 'single' | 'columns' | 'table';

/** Settings for the PDF bilingual reader (spec 3.0 §9.3, pillar E; 4.0 adds scannedPageOcr). */
export interface PdfViewerSettings {
  enabled: boolean;
  defaultMode: PdfViewerMode;
  /** Filter repeating header/footer lines and lone page numbers. */
  skipHeadersFooters: boolean;
  /** Max pages translated concurrently (provider rate-limit guard). */
  maxConcurrentPages: number;
  /** P1: auto-open the reader for PDF navigations (needs webNavigation). */
  autoOpen: boolean;
  /** 4.0: show “识别本页” on scanned pages (spec 4.0 §9.3). */
  scannedPageOcr: boolean;
  /** 4.1 P2: clustering preset (spec 4.1 §8.3 / §9.3). */
  layoutPreset?: PdfLayoutPreset;
}

/** OCR engine ids (spec 3.0 §6.1). tesseract-wasm is a P1 engine. */
export type OcrEngineId = 'llm-vision' | 'tesseract-wasm';

/** Image translation trigger strategy (spec 3.0 §6.3). */
export type ImageTranslateTrigger = 'contextMenu' | 'hoverButton' | 'both';

/** Settings for image OCR translation (spec 3.0 §9.3, pillar F; 4.0 adds tessLangs). */
export interface ImageTranslateSettings {
  enabled: boolean;
  trigger: ImageTranslateTrigger;
  engine: OcrEngineId;
  /** Images larger than this edge are downsampled before upload. */
  maxEdgePx: number;
  /** 4.0: tesseract language packs (spec 4.0 §9.3). */
  tessLangs: string[];
}

/** Subtitle bilingual level (spec 3.0 §7.1). */
export type SubtitleBilingual = 'both' | 'src' | 'dst';

/** 4.0 subtitle overlay position (spec 4.0 §9.3). */
export type SubtitlePosition = 'bottom' | 'top';

/** Settings for video subtitle translation (spec 3.0 §9.3, pillar G; 4.0 style fields). */
export interface SubtitleSettings {
  enabled: boolean;
  bilingual: SubtitleBilingual;
  /** Subtitle font size as percentage of the default. */
  fontSizePct: number;
  /** 4.0: true places the translation above the source line. */
  swapSrcDst: boolean;
  /** 4.0: cue background CSS color. */
  background: string;
  /** 4.0: overlay position. */
  position: SubtitlePosition;
}

/* ----------------------------- 4.0 schema v4 types ---------------------------- */

/** Unsubtitled-media ASR capture settings (spec 4.0 §9.3, pillar I). */
export interface AsrSettings {
  /** Master switch: entry visible, still requires a user click. */
  enabled: boolean;
  /** Capture window in seconds (clamped 10–600). */
  maxSeconds: number;
  /** Max upload size in MiB (clamped 1–100). */
  maxUploadMb: number;
  /** Require confirmation when the media is longer than maxSeconds. */
  confirmFull: boolean;
  /** 4.1 P1: inject incremental cues when the backend streams. */
  streaming: boolean;
}

/** Sentence-level translation memory (spec 4.0 §9.3, P1). */
export interface TranslationMemorySettings {
  enabled: boolean;
  /** Ring-buffer capacity (clamped 100–20000). */
  maxEntries: number;
}

/** 4.1: extra OCR language packs the user opted into. */
export interface OcrPacksSettings {
  extraLangs: string[];
}

/** 4.1 P1: in-place image overlay. Default off. */
export interface ImageOverlaySettings {
  enabled: boolean;
}

/** 4.2 pillar P: last-gate output hygiene. Default on. */
export interface OutputSanitizeSettings {
  enabled: boolean;
  stripThink: boolean;
  stripCodeFences: boolean;
}

/** Language auto-detection mode (spec 3.0 §8.1). */
export type LanguageDetectionMode = 'auto' | 'off';

/* ---------------------------------- glossary ---------------------------------- */

/** One glossary entry; rendered into the {{glossary}} prompt variable. */
export interface GlossaryEntry {
  source: string;
  target: string;
  note?: string;
}

/** Site rule (spec 2.0 §6.4, 3.0 adds subtitleSelectors). All fields optional
 *  except id/match. */
export interface SiteRule {
  id: string;
  /** Hostname patterns: "example.com" (exact) or "*.example.com" (wildcard). */
  match: string[];
  includeSelectors?: string[];
  excludeSelectors?: string[];
  minTextLength?: number;
  defaultMode?: DisplayMode;
  /** Only translate nodes entering the viewport (virtual lists). */
  viewportOnly?: boolean;
  enabled?: boolean;
  /** 3.0 (pillar G): selectors of self-drawn subtitle DOM for in-place
   *  translate (e.g. YouTube caption containers). */
  subtitleSelectors?: string[];
}

/** Effective per-site configuration after merging matched rules. */
export interface EffectiveRule {
  includeSelectors: string[];
  excludeSelectors: string[];
  minTextLength: number | null;
  defaultMode: DisplayMode | null;
  viewportOnly: boolean;
  /** 3.0: merged subtitle selectors (most specific rule wins). */
  subtitleSelectors: string[];
}

/** Provider configuration (1.0 fields kept; 2.0 additions are optional). */
export interface ProviderConfig {
  id: string;
  name: string;
  type: ProviderType;
  baseUrl: string;
  apiKey: string;
  model: string;
  /** OpenAI-compatible and OpenCode Go only. Unset uses the existing request defaults. */
  thinkingLevel?: ThinkingLevel;
  /** OpenAI-compatible only: model sent to /audio/transcriptions. */
  transcriptionModel?: string;
  /** Empty string means "use global default language". */
  sourceLanguage: string;
  targetLanguage: string;
  timeoutMs: number;
  maxBatchItems: number;
  maxBatchChars: number;
  systemPrompt: string;
  userPromptTemplate: string;
  temperature: number;
  maxTokens: number;
  headers: Record<string, string>;
  enabled: boolean;
  /** custom-http only: HTTP method, defaults to POST. */
  method?: 'POST' | 'GET' | 'PUT' | 'PATCH';
  /** custom-http only: JSON request body template with {{placeholders}}. */
  bodyTemplate?: string;
  /** custom-http only: dot path into the JSON response. */
  responsePath?: string;
  /** custom-http only: where to place the API key. */
  apiKeyPlacement?: ApiKeyPlacement;
  /** custom-http only: header/query/body field name for the API key. */
  apiKeyParamName?: string;
  /** deepl only: formality parameter. */
  formality?: 'default' | 'more' | 'less';
  /** azure-translator only: subscription region header. */
  region?: string;
  /** native-host only: Native Messaging host name. */
  hostName?: string;
  /** native-host only: gateway backend id, empty = gateway default. */
  backend?: string;
  /** native-host only: fallback provider id when the gateway is unavailable. */
  fallbackProviderId?: string;
  /**
   * OpenAI-compatible capabilities. Streaming also applies to OpenCode Go.
   */
  supportsVision?: boolean;
  supportsAsr?: boolean;
  supportsStreaming?: boolean;
  /** OpenCode Go only. Refresh subscription usage in the background by default. */
  autoRefreshQuota?: boolean;
}

export interface ProviderModel {
  id: string;
  name: string;
  /** Missing when the catalog does not describe reasoning controls. */
  reasoningEfforts?: ReasoningEffort[];
}

export function supportsProviderModelList(type: ProviderType): boolean {
  return type === 'openai-compatible' || type === 'opencode-go';
}

/** Global settings stored in chrome.storage.local (schema v6). */
export interface Settings {
  schemaVersion: number;
  activeProviderId: string;
  providers: ProviderConfig[];
  defaultDisplayMode: DisplayMode;
  /** Automatically translate pages on load (skipping blacklisted hosts). */
  autoTranslate: boolean;
  /** Hosts that must never be translated, one entry per host. */
  blacklist: string[];
  defaultSourceLanguage: string;
  defaultTargetLanguage: string;
  /** Language for composing replies, independent of the reading Provider's pair. */
  draftTargetLanguage: string;
  cacheEnabled: boolean;
  /** Minimum trimmed text length for a node to be translated. */
  minTextLength: number;
  /* ------------------------- 2.0 additions ------------------------- */
  glossary: GlossaryEntry[];
  /** Incremented on every glossary edit; participates in the cache key. */
  glossaryVersion: number;
  siteRules: SiteRule[];
  /** Ordered provider ids tried after the active provider fails. */
  failoverChain: string[];
  selectionTranslate: SelectionTranslateMode;
  /** Max inline-mode tasks per page before degrading to bilingual. */
  inlineBudget: number;
  /** Pending-item threshold that switches a page to viewport-only mode. */
  viewportBudget: number;
  /* ------------------------- 3.0 additions ------------------------- */
  pdfViewer: PdfViewerSettings;
  imageTranslate: ImageTranslateSettings;
  subtitles: SubtitleSettings;
  languageDetection: LanguageDetectionMode;
  /** Speak translations in the selection panel via speechSynthesis. */
  selectionSpeak: boolean;
  /* ------------------------- 4.0 additions ------------------------- */
  asr: AsrSettings;
  translationMemory: TranslationMemorySettings;
  /* ------------------------- 4.1 additions ------------------------- */
  ocrPacks: OcrPacksSettings;
  imageOverlay: ImageOverlaySettings;
  /* ------------------------- 4.2 additions ------------------------- */
  outputSanitize: OutputSanitizeSettings;
}

/** Human-readable labels used to disambiguate a paragraph. */
export interface DocumentContext {
  title?: string;
  section?: string;
}

/** A single translation work item as sent from content script to background. */
export interface TranslationItem {
  /** Stable key within the page (the element's data-wt-id). */
  key: string;
  text: string;
  /** Participates in the translation cache key; never sent to a Provider or TM. */
  cacheScope?: string;
  documentContext?: DocumentContext;
}

export type ErrorKind =
  | 'network'
  | 'timeout'
  | 'auth'
  | 'rate_limit'
  | 'quota'
  | 'server'
  | 'invalid_response'
  | 'config'
  | 'aborted'
  | 'unknown';

export interface TranslateResults {
  results: Record<string, string>;
  errors: Record<string, { kind: ErrorKind; message: string }>;
  /** Set when a failover provider served the batch (spec 2.0 §5.6). */
  actualProviderId?: string;
  actualProviderName?: string;
}

/** Status of a single page node. */
export type NodeStatus = 'idle' | 'pending' | 'done' | 'error';

/** Subtitle layer state reported by the content script (3.0 pillar G). */
export type SubtitleState = 'off' | 'on' | 'unavailable';

/** Page state reported by the content script to the popup. */
export interface PageState {
  injected: true;
  blacklisted: boolean;
  active: boolean;
  mode: DisplayMode | null;
  total: number;
  translated: number;
  pending: number;
  failed: number;
  lastError: string | null;
  /** 2.0: frame awareness + failover/downgrade hints. */
  isTopFrame: boolean;
  frameUrl?: string;
  /** Provider name that actually served translations (after failover). */
  actualProvider?: string | null;
  /** inline mode degraded over-budget elements to paragraph bilingual. */
  inlineDowngraded?: boolean;
  /** Page switched to viewport-only translation (over viewportBudget). */
  viewportOnly?: boolean;
  /** 3.0: detected page language (BCP-ish code), null when unknown. */
  pageLanguage?: string | null;
  /** 3.0: subtitle layer state for this frame. */
  subtitles?: SubtitleState;
  /** 3.0: number of videos with subtitle/caption tracks in this frame. */
  subtitleVideos?: number;
  /** 4.0: captionless video/audio count (ASR entry). */
  captionlessMedia?: number;
  /** 4.0: memory-cue ASR overlay is active. */
  asrActive?: boolean;
  asrTranslationStatus?: TranslationStageStatus | 'pending';
  asrTranslationError?: string;
  mediaInteraction?: number;
  exportSource?: string;
  /** Available only for the same media resource after transcription completes. */
  asrWindow?: { start: number; end: number };
  /** 3.0: auto-translate skipped because page language == target language. */
  autoSkipped?: boolean;
  /** Closed-shadow OCR panel text, readable only via the content script (M-06). */
  ocrPanelText?: string;
}

/** Aggregated per-frame state served to the popup (spec 2.0 §6.2). */
export interface FrameStateEntry {
  frameId: number;
  state: PageState;
}

/** One entry in the persisted error log. */
export interface ErrorLogEntry {
  ts: number;
  where: string;
  kind: ErrorKind;
  message: string;
  /** 2.0: provider attribution for filtering (P1). */
  providerId?: string;
}

/** One entry in the 3.0 quality-feedback log (spec 3.0 §8.2). */
export interface FeedbackEntry {
  ts: number;
  /** Original text that was badly translated. */
  source: string;
  /** The translation the user flagged. */
  translation: string;
  /** Provider that produced the translation (name, never the key). */
  providerName?: string;
  providerId?: string;
  /** Page URL where the bad translation was shown. */
  pageUrl: string;
  /** UI surface where the user marked it. */
  where: 'page' | 'selection' | 'subtitle' | 'pdf' | 'image';
}

/** Summary used by the popup (never exposes API keys). */
export interface SettingsSummary {
  providerName: string;
  providerType: ProviderType;
  targetLanguage: string;
  sourceLanguage: string;
  defaultDisplayMode: DisplayMode;
  autoTranslate: boolean;
  providerConfigured: boolean;
  selectionTranslate: SelectionTranslateMode;
  /** 3.0: active provider implements translateImage (vision). */
  visionSupported: boolean;
  /** 3.0: image translation master switch. */
  imageTranslateEnabled: boolean;
  /** 3.0: subtitle translation master switch. */
  subtitlesEnabled: boolean;
  /** 3.0: PDF reader master switch. */
  pdfViewerEnabled: boolean;
  /** 3.0: speak translations in the selection panel. */
  selectionSpeak: boolean;
  /** 4.0: current provider implements transcribe. */
  asrSupported: boolean;
  asrEnabled: boolean;
}

/** PDF reader projection — no API keys (M-53). */
export interface ViewerSettings {
  pdfViewer: {
    defaultMode: PdfViewerMode;
    skipHeadersFooters: boolean;
    maxConcurrentPages: number;
    scannedPageOcr: boolean;
    layoutPreset?: PdfLayoutPreset;
  };
  imageTranslate: {
    maxEdgePx: number;
    engine: OcrEngineId;
    ocrProbing?: boolean;
    ocrAvailable: boolean;
    ocrUnavailableReason?: string | null;
  };
}

/** Subset of settings the content script is allowed to see (no API keys). */
export interface ContentSettings {
  defaultDisplayMode: DisplayMode;
  autoTranslate: boolean;
  blacklist: string[];
  minTextLength: number;
  selectionTranslate: SelectionTranslateMode;
  siteRules: SiteRule[];
  inlineBudget: number;
  viewportBudget: number;
  /* ------------------------- 3.0 additions ------------------------- */
  defaultTargetLanguage: string;
  draftTargetLanguage?: string;
  languageDetection: LanguageDetectionMode;
  selectionSpeak: boolean;
  selectionTargetLanguage: string;
  imageTranslateEnabled: boolean;
  imageTranslateTrigger: ImageTranslateTrigger;
  imageRoute?: string;
  /** Active provider supports vision; image entries grey out otherwise. */
  visionSupported: boolean;
  subtitlesEnabled: boolean;
  subtitleBilingual: SubtitleBilingual;
  subtitleFontSizePct: number;
  subtitleSwapSrcDst: boolean;
  subtitleBackground: string;
  subtitlePosition: SubtitlePosition;
  /** 4.0: image OCR can run without vision when tesseract-wasm is selected. */
  ocrAvailable: boolean;
  ocrEngine: OcrEngineId;
  asrEnabled: boolean;
  asrSupported: boolean;
  asrMaxSeconds: number;
  asrInputFormats?: string[];
  asrTextError?: string;
  subtitleRevision?: string;
  asrConfirmFull: boolean;
  asrMaxUploadMb: number;
  /** 4.1: overlay translations on the source image. */
  imageOverlayEnabled: boolean;
  /** 4.1: stream ASR cues when the backend supports it. */
  asrStreaming: boolean;
  /** Active provider can stream text translation. */
  streamingSupported: boolean;
  /** Top-level tab hostname from sender.tab.url (M-51 cross-origin blacklist). */
  tabHostname?: string;
}

/** Per-provider sliding-window stats (in-memory only, spec 2.0 §8.3). */
export interface ProviderStats {
  calls: number;
  ok: number;
  avgMs: number;
  lastError: string | null;
}

/* ------------------------------ 3.0 OCR types -------------------------------- */

/** One OCR'd text fragment with its translation (spec 3.0 §6.1). */
export type TranslationStageStatus = 'recognition-only' | 'failed' | 'partial' | 'complete';

export interface OcrSegment {
  text: string;
  translation: string;
  /** Per-segment explanation when the second translation step failed. */
  translationError?: string;
  /** Optional natural-image-pixel box for the 4.1 overlay. */
  bbox?: { x0: number; y0: number; x1: number; y1: number };
}

export interface OcrResult {
  engine: OcrEngineId;
  segments: OcrSegment[];
}

export interface ResumeTask {
  key: string;
  textHash: string;
  /** A viewer pulling work must identify the exact row it accepted. */
  recordId?: string;
}

export interface ResumeReply {
  ok: boolean;
  acceptedTasks?: ResumeTask[];
  error?: string;
}

/** Persisted resume task record (spec 3.0 §8.4). */
export interface TaskRecord {
  /** IndexedDB auto-increment key, also present on pre-recordId rows. */
  id?: number;
  /** Stable identity used to remove only the snapshot accepted by a frame. */
  recordId?: string;
  tabId: number;
  frameId: number;
  taskKey: string;
  textHash: string;
  /** Page URL when the task was recorded; used to drop stale resume after navigation. */
  pageUrl?: string;
  state: 'inflight' | 'done';
  ts: number;
}
