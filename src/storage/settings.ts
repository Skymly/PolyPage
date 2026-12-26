/**
 * Settings persistence (chrome.storage.local) with normalization/migration.
 * Runs in background, popup and options pages (never in content scripts).
 *
 * 2.0: schema v2. Migration v1 -> v2 only adds defaults and never clears
 * existing fields (spec 2.0 §9.3).
 * 3.0: schema v3. Migration v2 -> v3 only adds defaults (spec 3.0 §9.3);
 * v3 settings remain readable by 2.0 code because unknown fields are ignored
 * during 2.0 normalization (regression-tested in tests/migration3.test.ts).
 * 4.0: schema v4. Migration v3 -> v4 only adds defaults (spec 4.0 §9.3);
 * v4 settings remain readable by 3.0 code (regression-tested in
 * tests/migration4.test.ts).
 * 4.1: schema v5. Migration v4 -> v5 only adds defaults (spec 4.1 §9.3);
 * v5 settings remain readable by 4.0 code (regression-tested in
 * tests/migration5.test.ts).
 * 4.2: schema v6. Migration v5 -> v6 only adds defaults (spec 4.2 §9.3).
 * tests/migration6.test.ts checks field preservation. Testing a downgrade
 * requires the separate 4.1 source tree (scripts/check-settings-41.mjs).
 */
import {
  BUILTIN_SITE_RULES,
  DEFAULT_ASR_MAX_SECONDS,
  DEFAULT_ASR_MAX_UPLOAD_MB,
  DEFAULT_BASE_URLS,
  DEFAULT_IMAGE_MAX_EDGE_PX,
  DEFAULT_INLINE_BUDGET,
  DEFAULT_NATIVE_HOST_NAME,
  DEFAULT_SUBTITLE_BACKGROUND,
  DEFAULT_SUBTITLE_FONT_PCT,
  DEFAULT_TESS_LANGS,
  DEFAULT_TM_MAX_ENTRIES,
  DEFAULT_VIEWPORT_BUDGET,
  SCHEMA_VERSION,
  SETTINGS_STORAGE_KEY,
  defaultSettings,
  defaultProvider,
} from '../shared/constants';
import { parseThinkingLevel } from '../shared/modelThinking';
import { parseDisplayMode, supportsProviderModelList } from '../shared/types';
import type {
  AsrSettings,
  DisplayMode,
  GlossaryEntry,
  ImageOverlaySettings,
  ImageTranslateSettings,
  LanguageDetectionMode,
  OcrPacksSettings,
  OutputSanitizeSettings,
  PdfLayoutPreset,
  PdfViewerSettings,
  ProviderConfig,
  ProviderType,
  SelectionTranslateMode,
  Settings,
  SiteRule,
  SubtitleSettings,
  TranslationMemorySettings,
} from '../shared/types';
import { normalizeSiteRule } from '../shared/siteRules';
import { invalidGetAuth } from '../shared/providerValidation';
import { invalidNativeHost, isAllowedNativeHostName } from '../shared/nativeHostName';
import { clamp } from '../shared/utils';
import { readStoredSettings, settingsOperation, writeStoredSettings } from './providerCredentials';

export async function loadSettings(): Promise<Settings> {
  return settingsOperation(() => readStoredSettings(normalizeSettings));
}

export async function saveSettings(settings: Settings): Promise<void> {
  await settingsOperation(() => writeStoredSettings(settings));
}

/** Options can save before onInstalled finishes. Check and seed in the same queue slot. */
export function initializeSettings(): Promise<void> {
  return settingsOperation(async () => {
    const existing = await chrome.storage.local.get(SETTINGS_STORAGE_KEY);
    if (existing[SETTINGS_STORAGE_KEY] === undefined) await writeStoredSettings(defaultSettings());
  });
}

/** Queue the entire read/modify/write, including competing Options and popup edits. */
export function updateSettings(change: (current: Settings) => Settings): Promise<Settings> {
  return settingsOperation(async () => {
    const next = change(await readStoredSettings(normalizeSettings));
    await writeStoredSettings(next);
    return next;
  });
}

export function settingsWithOcrPack(current: Settings, id: string, enabled: boolean): Settings {
  const update = (list: string[]) => enabled ? [...new Set([...list, id])] : list.filter(lang => lang !== id);
  return {
    ...current,
    ocrPacks: { extraLangs: update(current.ocrPacks.extraLangs) },
    imageTranslate: { ...current.imageTranslate, tessLangs: update(current.imageTranslate.tessLangs) },
  };
}

/**
 * Apply an Options/import document onto the stored settings (M-40).
 * `merge-packs` keeps `ocrPacks.extraLangs` owned by download/remove RPCs so a
 * stale Options draft cannot orphan an IDB language pack. `replace` is import.
 */
export type SettingsSaveMode = 'merge-packs' | 'replace';

export function applyFullSettingsSave(
  incoming: Settings,
  current: Settings,
  mode: SettingsSaveMode,
): Settings {
  const glossaryChanged = JSON.stringify(incoming.glossary) !== JSON.stringify(current.glossary);
  const glossaryVersion = glossaryChanged
    ? Math.max(current.glossaryVersion + 1, incoming.glossaryVersion)
    : Math.max(current.glossaryVersion, incoming.glossaryVersion);
  if (mode === 'replace') {
    return { ...incoming, glossaryVersion };
  }
  const extraLangs = [...current.ocrPacks.extraLangs];
  return {
    ...incoming,
    glossaryVersion,
    ocrPacks: { extraLangs },
    imageTranslate: {
      ...incoming.imageTranslate,
      tessLangs: [...new Set([
        ...incoming.imageTranslate.tessLangs.filter(id => !incoming.ocrPacks.extraLangs.includes(id)),
        ...extraLangs,
      ])],
    },
  };
}

function sameValue(a: unknown, b: unknown): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

export const CONNECTION_CONFLICT = '服务连接配置与另一页面的更改冲突，未保存';
const connectionKeys: readonly (keyof ProviderConfig)[] = [
  'type', 'baseUrl', 'apiKey', 'headers', 'method', 'bodyTemplate', 'apiKeyPlacement', 'apiKeyParamName',
  'hostName', 'backend', 'region',
];

function sameConnection(a: ProviderConfig, b: ProviderConfig): boolean {
  return connectionKeys.every(key => sameValue(a[key], b[key]));
}

/**
 * Merge a stale Options draft by applying only fields changed since its load.
 * Popup/background writes made while the page was open remain intact.
 */
export function mergeSettingsDraft(
  incoming: Settings,
  base: Settings,
  current: Settings,
  confirmConflict?: (provider: ProviderConfig) => boolean,
): Settings {
  const next: Settings = { ...current };
  const incomingIds = new Set(incoming.providers.map(provider => provider.id));
  const keys = Object.keys(incoming) as Array<keyof Settings>;
  for (const key of keys) {
    if (key === 'providers' || key === 'ocrPacks' || key === 'schemaVersion') continue;
    // Removing a provider also removes it from the draft chain. Prune the
    // latest chain below unless the user actually edited its order/membership.
    if (key === 'failoverChain' && sameValue(incoming.failoverChain, base.failoverChain.filter(id => incomingIds.has(id)))) continue;
    if (!sameValue(incoming[key], base[key])) {
      if (key === 'imageTranslate') {
        next.imageTranslate = { ...incoming.imageTranslate,
          tessLangs: incoming.imageTranslate.tessLangs.filter(id =>
            !base.ocrPacks.extraLangs.includes(id) || current.ocrPacks.extraLangs.includes(id)),
        };
      } else Object.assign(next, { [key]: incoming[key] });
    }
  }

  const byId = new Map(current.providers.map(provider => [provider.id, provider]));
  const baseById = new Map(base.providers.map(provider => [provider.id, provider]));
  for (const id of baseById.keys()) {
    if (!incomingIds.has(id)) byId.delete(id);
  }
  for (const incomingProvider of incoming.providers) {
    const { id } = incomingProvider;
    const baseProvider = baseById.get(id);
    const currentProvider = byId.get(id);
    if (sameValue(incomingProvider, baseProvider)) continue;
    if (!baseProvider) {
      if (currentProvider) throw new Error('服务 ID 已存在，请刷新后重试');
      byId.set(id, incomingProvider);
      continue;
    }
    if (!currentProvider) throw new Error('该服务已被另一页面删除，请刷新后重试');
    const merged = { ...currentProvider };
    if (!sameConnection(incomingProvider, baseProvider)) {
      if (!sameConnection(currentProvider, baseProvider) && !sameConnection(incomingProvider, currentProvider) &&
          !confirmConflict?.(incomingProvider)) throw new Error(CONNECTION_CONFLICT);
      // Take the entire connection, including values the user left untouched.
      for (const key of connectionKeys) merged[key] = incomingProvider[key] as never;
    }
    const fields = Object.keys({ ...baseProvider, ...incomingProvider }) as Array<keyof ProviderConfig>;
    for (const key of fields) {
      if (connectionKeys.includes(key) || sameValue(incomingProvider[key], baseProvider[key])) continue;
      if (key in incomingProvider) merged[key] = incomingProvider[key] as never;
      else delete merged[key];
    }
    // Type changes must discard fields that belonged to the previous connection.
    byId.set(id, normalizeProvider(merged) ?? incomingProvider);
  }
  if (!byId.size) throw new Error('服务列表已变更，请刷新后重试');
  next.providers = Array.from(byId.values(), provider =>
    provider.fallbackProviderId && !byId.has(provider.fallbackProviderId)
      ? { ...provider, fallbackProviderId: '' }
      : provider);
  if (!byId.has(next.activeProviderId)) {
    next.activeProviderId = byId.has(current.activeProviderId) ? current.activeProviderId : next.providers[0].id;
  }
  next.failoverChain = next.failoverChain.filter(id => byId.has(id));
  return next;
}

const PROVIDER_TYPES: ProviderType[] = [
  'openai-compatible',
  'opencode-go',
  'custom-http',
  'deepl',
  'azure-translator',
  'google-translate',
  'native-host',
];

export function isKnownProviderType(type: string): type is ProviderType {
  return (PROVIDER_TYPES as string[]).includes(type);
}

/** Coerce arbitrary stored data (schema v1–v5) into a valid v6 Settings. */
export function normalizeSettings(raw: unknown): Settings {
  const defaults = defaultSettings();
  if (raw === null || typeof raw !== 'object') return defaults;
  const r = raw as Partial<Settings>;

  const providers = Array.isArray(r.providers)
    ? r.providers.map(normalizeProvider).filter((p): p is ProviderConfig => p !== null)
    : [];
  if (providers.length === 0) providers.push(defaults.providers[0]);

  const activeProviderId =
    typeof r.activeProviderId === 'string' && providers.some((p) => p.id === r.activeProviderId)
      ? r.activeProviderId
      : providers[0].id;

  // Glossary normalization (2.0).
  const glossary: GlossaryEntry[] = Array.isArray(r.glossary)
    ? r.glossary
        .filter((e): e is GlossaryEntry => e !== null && typeof e === 'object')
        .map((e) => ({
          source: typeof e.source === 'string' ? e.source.trim() : '',
          target: typeof e.target === 'string' ? e.target.trim() : '',
          ...(typeof e.note === 'string' && e.note.trim() !== '' ? { note: e.note.trim() } : {}),
        }))
        .filter((e) => e.source !== '' && e.target !== '')
    : [];

  // Site rules: keep valid user rules; re-add any missing built-ins so a
  // version update can ship new default rules without clobbering the user.
  const userRules: SiteRule[] = Array.isArray(r.siteRules)
    ? r.siteRules
        .map((rule, i) => normalizeSiteRule(rule, `rule-${i + 1}`))
        .filter((rule): rule is SiteRule => rule !== null)
    : [];
  const siteRules = [...userRules];
  for (const builtin of BUILTIN_SITE_RULES) {
    const saved = siteRules.find(rule => rule.id === builtin.id);
    if (!saved) {
      siteRules.push({ ...builtin });
    } else if (saved.id === 'builtin-youtube' && saved.match.length === 1 && saved.match[0] === '*.youtube.com') {
      // Upgrade the old default host list while keeping disabled rules and custom selectors.
      saved.match = [...builtin.match];
    }
  }

  // Failover chain: only keep ids that exist among providers; deduplicated.
  const failoverSeen = new Set<string>();
  const failoverChain = Array.isArray(r.failoverChain)
    ? r.failoverChain.filter((id): id is string => {
        if (typeof id !== 'string' || failoverSeen.has(id)) return false;
        if (!providers.some((p) => p.id === id)) return false;
        failoverSeen.add(id);
        return true;
      })
    : [];

  const selectionTranslate: SelectionTranslateMode =
    r.selectionTranslate === 'always' || r.selectionTranslate === 'alt' || r.selectionTranslate === 'off'
      ? r.selectionTranslate
      : defaults.selectionTranslate;

  return {
    schemaVersion: SCHEMA_VERSION,
    activeProviderId,
    providers,
    defaultDisplayMode: normalizeMode(r.defaultDisplayMode),
    autoTranslate: r.autoTranslate === true,
    blacklist: Array.isArray(r.blacklist)
      ? r.blacklist.filter((h): h is string => typeof h === 'string' && h.trim() !== '')
      : [],
    defaultSourceLanguage:
      typeof r.defaultSourceLanguage === 'string' && r.defaultSourceLanguage.trim() !== ''
        ? r.defaultSourceLanguage
        : defaults.defaultSourceLanguage,
    defaultTargetLanguage:
      typeof r.defaultTargetLanguage === 'string' && r.defaultTargetLanguage.trim() !== ''
        ? r.defaultTargetLanguage
        : defaults.defaultTargetLanguage,
    draftTargetLanguage:
      typeof r.draftTargetLanguage === 'string' && r.draftTargetLanguage.trim()
        ? r.draftTargetLanguage.trim()
        : defaults.draftTargetLanguage,
    cacheEnabled: r.cacheEnabled !== false,
    minTextLength:
      typeof r.minTextLength === 'number' && Number.isFinite(r.minTextLength)
        ? clamp(Math.round(r.minTextLength), 1, 200)
        : defaults.minTextLength,
    glossary,
    glossaryVersion:
      typeof r.glossaryVersion === 'number' && Number.isFinite(r.glossaryVersion)
        ? Math.max(0, Math.round(r.glossaryVersion))
        : 0,
    siteRules,
    failoverChain,
    selectionTranslate,
    inlineBudget:
      typeof r.inlineBudget === 'number' && Number.isFinite(r.inlineBudget)
        ? clamp(Math.round(r.inlineBudget), 10, 5000)
        : DEFAULT_INLINE_BUDGET,
    viewportBudget:
      typeof r.viewportBudget === 'number' && Number.isFinite(r.viewportBudget)
        ? clamp(Math.round(r.viewportBudget), 50, 10000)
        : DEFAULT_VIEWPORT_BUDGET,
    /* ------------------------- 3.0 additions ------------------------- */
    pdfViewer: normalizePdfViewer(r.pdfViewer),
    imageTranslate: normalizeImageTranslate(r.imageTranslate),
    subtitles: normalizeSubtitles(r.subtitles),
    languageDetection:
      r.languageDetection === 'off' ? 'off' : ('auto' as LanguageDetectionMode),
    selectionSpeak: r.selectionSpeak !== false,
    /* ------------------------- 4.0 additions ------------------------- */
    asr: normalizeAsr(r.asr),
    translationMemory: normalizeTranslationMemory(r.translationMemory),
    /* ------------------------- 4.1 additions ------------------------- */
    ocrPacks: normalizeOcrPacks(r.ocrPacks),
    imageOverlay: normalizeImageOverlay(r.imageOverlay),
    /* ------------------------- 4.2 additions ------------------------- */
    outputSanitize: normalizeOutputSanitize(r.outputSanitize),
  };
}

function normalizeMode(value: unknown): DisplayMode {
  return parseDisplayMode(value) ?? 'bilingual';
}

/* --------------------------- 3.0 sub-normalizers ----------------------------- */

export function normalizePdfViewer(raw: unknown): PdfViewerSettings {
  const d = defaultSettings().pdfViewer;
  if (raw === null || typeof raw !== 'object') return d;
  const r = raw as Partial<PdfViewerSettings>;
  return {
    enabled: r.enabled !== false,
    defaultMode:
      r.defaultMode === 'translated_hover_original' ? 'translated_hover_original' : 'bilingual',
    skipHeadersFooters: r.skipHeadersFooters !== false,
    maxConcurrentPages:
      typeof r.maxConcurrentPages === 'number' && Number.isFinite(r.maxConcurrentPages)
        ? clamp(Math.round(r.maxConcurrentPages), 1, 8)
        : d.maxConcurrentPages,
    autoOpen: r.autoOpen === true,
    scannedPageOcr: r.scannedPageOcr !== false,
    layoutPreset: normalizeLayoutPreset(r.layoutPreset),
  };
}

export function normalizeImageTranslate(raw: unknown): ImageTranslateSettings {
  const d = defaultSettings().imageTranslate;
  if (raw === null || typeof raw !== 'object') return d;
  const r = raw as Partial<ImageTranslateSettings>;
  return {
    enabled: r.enabled !== false,
    trigger:
      r.trigger === 'contextMenu' || r.trigger === 'hoverButton' ? r.trigger : 'both',
    engine: r.engine === 'tesseract-wasm' ? 'tesseract-wasm' : 'llm-vision',
    maxEdgePx:
      typeof r.maxEdgePx === 'number' && Number.isFinite(r.maxEdgePx)
        ? clamp(Math.round(r.maxEdgePx), 512, 8192)
        : DEFAULT_IMAGE_MAX_EDGE_PX,
    tessLangs: normalizeTessLangs(r.tessLangs),
  };
}

export function normalizeSubtitles(raw: unknown): SubtitleSettings {
  if (raw === null || typeof raw !== 'object') return defaultSettings().subtitles;
  const r = raw as Partial<SubtitleSettings>;
  return {
    enabled: r.enabled !== false,
    bilingual: r.bilingual === 'src' || r.bilingual === 'dst' ? r.bilingual : 'both',
    fontSizePct:
      typeof r.fontSizePct === 'number' && Number.isFinite(r.fontSizePct)
        ? clamp(Math.round(r.fontSizePct), 50, 250)
        : DEFAULT_SUBTITLE_FONT_PCT,
    swapSrcDst: r.swapSrcDst === true,
    background:
      typeof r.background === 'string' && r.background.trim() !== ''
        ? r.background.trim()
        : DEFAULT_SUBTITLE_BACKGROUND,
    position: r.position === 'top' ? 'top' : 'bottom',
  };
}

function normalizeTessLangs(raw: unknown): string[] {
  const fallback = [...DEFAULT_TESS_LANGS];
  if (!Array.isArray(raw)) return fallback;
  const langs = raw
    .filter((x): x is string => typeof x === 'string')
    .map((s) => s.trim())
    .filter((s) => s !== '');
  return langs.length > 0 ? langs : fallback;
}

export function normalizeAsr(raw: unknown): AsrSettings {
  if (raw === null || typeof raw !== 'object') return defaultSettings().asr;
  const r = raw as Partial<AsrSettings>;
  return {
    enabled: r.enabled !== false,
    maxSeconds:
      typeof r.maxSeconds === 'number' && Number.isFinite(r.maxSeconds)
        ? clamp(Math.round(r.maxSeconds), 10, 600)
        : DEFAULT_ASR_MAX_SECONDS,
    maxUploadMb:
      typeof r.maxUploadMb === 'number' && Number.isFinite(r.maxUploadMb)
        ? clamp(Math.round(r.maxUploadMb), 1, 100)
        : DEFAULT_ASR_MAX_UPLOAD_MB,
    confirmFull: r.confirmFull !== false,
    streaming: r.streaming === true,
  };
}

function normalizeLayoutPreset(raw: unknown): PdfLayoutPreset {
  return raw === 'single' || raw === 'columns' || raw === 'table' ? raw : 'auto';
}

export function normalizeOcrPacks(raw: unknown): OcrPacksSettings {
  if (raw === null || typeof raw !== 'object') return defaultSettings().ocrPacks;
  const r = raw as Partial<OcrPacksSettings>;
  const extras = Array.isArray(r.extraLangs)
    ? r.extraLangs.filter((x): x is string => typeof x === 'string').map((s) => s.trim()).filter((s) => s !== '')
    : [];
  return { extraLangs: [...new Set(extras)] };
}

export function normalizeImageOverlay(raw: unknown): ImageOverlaySettings {
  if (raw === null || typeof raw !== 'object') return defaultSettings().imageOverlay;
  const r = raw as Partial<ImageOverlaySettings>;
  return { enabled: r.enabled === true };
}

export function normalizeOutputSanitize(raw: unknown): OutputSanitizeSettings {
  if (raw === null || typeof raw !== 'object') return defaultSettings().outputSanitize;
  const r = raw as Partial<OutputSanitizeSettings>;
  return {
    enabled: r.enabled !== false,
    stripThink: r.stripThink !== false,
    stripCodeFences: r.stripCodeFences === true,
  };
}

export function normalizeTranslationMemory(raw: unknown): TranslationMemorySettings {
  if (raw === null || typeof raw !== 'object') return defaultSettings().translationMemory;
  const r = raw as Partial<TranslationMemorySettings>;
  return {
    enabled: r.enabled === true,
    maxEntries:
      typeof r.maxEntries === 'number' && Number.isFinite(r.maxEntries)
        ? clamp(Math.round(r.maxEntries), 100, 20000)
        : DEFAULT_TM_MAX_ENTRIES,
  };
}

export function normalizeProvider(raw: unknown): ProviderConfig | null {
  if (raw === null || typeof raw !== 'object') return null;
  const r = raw as Partial<ProviderConfig>;
  if (typeof r.id !== 'string' || r.id.trim() === '') return null;
  if (typeof r.type !== 'string' || r.type.trim() === '') return null;
  const num = (v: unknown, fallback: number, min: number, max: number) =>
    typeof v === 'number' && Number.isFinite(v) ? clamp(v, min, max) : fallback;
  const str = (v: unknown, fallback = '') => (typeof v === 'string' ? v : fallback);

  const headers: Record<string, string> = {};
  if (r.headers && typeof r.headers === 'object') {
    for (const [k, v] of Object.entries(r.headers)) {
      if (typeof k === 'string' && typeof v === 'string') headers[k] = v;
    }
  }

  if (!isKnownProviderType(r.type)) {
    return {
      ...defaultProvider(),
      id: r.id,
      name: str(r.name, r.id),
      type: r.type as ProviderType,
      apiKey: str(r.apiKey),
      baseUrl: str(r.baseUrl),
      model: str(r.model),
      headers,
      enabled: r.enabled !== false,
    };
  }
  const type = r.type;

  const provider: ProviderConfig = {
    id: r.id,
    name: str(r.name, r.id),
    type,
    baseUrl: str(r.baseUrl),
    apiKey: str(r.apiKey),
    model: str(r.model),
    sourceLanguage: str(r.sourceLanguage),
    targetLanguage: str(r.targetLanguage),
    timeoutMs: num(r.timeoutMs, 60000, 1000, 600000),
    maxBatchItems: num(r.maxBatchItems, 10, 1, 100),
    maxBatchChars: num(r.maxBatchChars, 6000, 100, 100000),
    systemPrompt: str(r.systemPrompt),
    userPromptTemplate: str(r.userPromptTemplate),
    temperature: num(r.temperature, 0.2, 0, 2),
    maxTokens: num(r.maxTokens, 4096, 1, 200000),
    headers,
    enabled: r.enabled !== false,
  };

  const thinkingLevel = parseThinkingLevel(r.thinkingLevel);
  if (thinkingLevel && supportsProviderModelList(type)) provider.thinkingLevel = thinkingLevel;

  if (type === 'custom-http') {
    provider.method =
      r.method === 'GET' || r.method === 'PUT' || r.method === 'PATCH' ? r.method : 'POST';
    provider.bodyTemplate = str(r.bodyTemplate);
    provider.responsePath = str(r.responsePath);
    provider.apiKeyPlacement =
      r.apiKeyPlacement === 'query' || r.apiKeyPlacement === 'body' ? r.apiKeyPlacement : 'header';
    provider.apiKeyParamName = str(r.apiKeyParamName, 'Authorization');
  }
  if (type === 'deepl') {
    provider.formality =
      r.formality === 'more' || r.formality === 'less' ? r.formality : 'default';
  }
  if (type === 'azure-translator') {
    provider.region = str(r.region);
  }
  if (type === 'native-host') {
    provider.baseUrl = '';
    provider.headers = {};
    provider.apiKey = '';
    const host = str(r.hostName, DEFAULT_NATIVE_HOST_NAME).trim() || DEFAULT_NATIVE_HOST_NAME;
    provider.hostName = isAllowedNativeHostName(host) ? host : DEFAULT_NATIVE_HOST_NAME;
    provider.backend = str(r.backend);
    provider.fallbackProviderId = str(r.fallbackProviderId);
  }
  if (type === 'openai-compatible') {
    provider.transcriptionModel = str(r.transcriptionModel);
    provider.supportsVision = r.supportsVision === true;
    provider.supportsAsr = r.supportsAsr === true;
    provider.supportsStreaming = r.supportsStreaming !== false;
  }
  if (type === 'opencode-go') {
    provider.baseUrl = DEFAULT_BASE_URLS['opencode-go'];
    provider.apiKey = provider.apiKey.trim();
    provider.model = provider.model.trim().replace(/^opencode-go\//, '');
    provider.headers = {};
    provider.supportsStreaming = r.supportsStreaming !== false;
    provider.autoRefreshQuota = r.autoRefreshQuota !== false;
  }
  return provider;
}

/** Basic validation for settings imported from a JSON file. */
export function validateImportedSettings(raw: unknown): Settings | null {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const wrapper = raw as { app?: unknown; settings?: unknown };
  const candidate = Object.prototype.hasOwnProperty.call(wrapper, 'settings') ? wrapper.settings : raw;
  if (Object.prototype.hasOwnProperty.call(wrapper, 'settings') &&
      wrapper.app !== 'polypage-web-translator') return null;
  if (candidate === null || typeof candidate !== 'object' || Array.isArray(candidate)) return null;
  const rawSettings = candidate as { providers?: unknown };
  if (!Array.isArray(rawSettings.providers) || rawSettings.providers.length === 0) return null;
  if (rawSettings.providers.some(invalidNativeHost)) return null;
  if (!rawSettings.providers.every((provider) => normalizeProvider(provider) !== null)) return null;
  const normalized = normalizeSettings(candidate);
  if (normalized.providers.some(invalidGetAuth)) return null;
  // Require at least one usable provider: a base URL for HTTP types, or a
  // configured native-host provider.
  const usable = normalized.providers.some(
    (p) => p.type === 'native-host' || p.baseUrl.trim() !== '',
  );
  if (!usable) return null;
  return normalized;
}

/** Drop secrets from a settings snapshot for JSON export (M-53). */
export function redactSettings(settings: Settings): Settings {
  return {
    ...settings,
    providers: settings.providers.map((p) => ({
      ...p,
      apiKey: '',
      headers: {},
    })),
  };
}
