/**
 * Options page (spec §10.4), evolved for 2.0:
 *  - provider presets + six provider types with per-type fields;
 *  - failover chain editor (spec 2.0 §5.6);
 *  - glossary editor with paste import (spec 2.0 §7.4);
 *  - site rules editor with JSON preview + import/export (spec 2.0 §6.4);
 *  - native host (gateway) status probe (spec 2.0 §5.5);
 *  - per-provider stats + error log filtering (spec 2.0 §8.3).
 */
import { sendRuntime } from '../messaging/messages';
import {
  DEFAULT_BASE_URLS,
  DEFAULT_CUSTOM_HTTP_BODY,
  DEFAULT_NATIVE_HOST_NAME,
  OPENCODE_GO_DEFAULT_MODEL,
  defaultProvider,
} from '../shared/constants';
import { formatPackMegabytes } from '../ocr/packs';
import { parseThinkingLevel } from '../shared/modelThinking';
import { supportsProviderModelList, type PdfLayoutPreset } from '../shared/types';
import { disableOrRemoveSiteRule, normalizeSiteRule } from '../shared/siteRules';
import type {
  DisplayMode,
  GlossaryEntry,
  ProviderConfig,
  ProviderStats,
  ProviderType,
  SelectionTranslateMode,
  Settings,
  SiteRule,
} from '../shared/types';
import {
  PROVIDER_PRESETS,
  findPreset,
  presetToProvider,
  providerModelMigrationHint,
} from '../providers/presets';
import { CONNECTION_CONFLICT, mergeSettingsDraft, normalizeSettings, redactSettings, validateImportedSettings } from '../storage/settings';
import { ensureSelectOption } from './providerTypeSelect';
import { setupOpenCodeGoQuota } from './opencodeGoQuotaDom';
import { setupProviderModelEditor } from './providerModelEditor';
import { feedbackToCsv, feedbackToJson } from '../storage/feedback';
import { hostnameOfUrl, minimaxHostHint } from '../shared/sanitize';
import { GET_BODY_AUTH_ERROR, invalidGetAuth } from '../shared/providerValidation';
import { INVALID_NATIVE_HOST, invalidNativeHost } from '../shared/nativeHostName';
import { renderErrorLogEntry, renderFeedbackLogHead } from './logDom';
import { renderShortcutRow } from './shortcutDom';

const $ = <T extends HTMLElement>(id: string): T => {
  const el = document.getElementById(id);
  if (!el) throw new Error(`missing element #${id}`);
  return el as T;
};

let draft: Settings | null = null;
let loadedSettings: Settings | null = null;
let selectedId: string | null = null;
let savedActiveProviderId: string | null = null;
let settingsSaving = false;
let editRevision = 0;
let editingRuleId: string | null = null;
let logFilterProvider = '';
let renderProviderModels = () => {};
let renderOpenCodeGoQuota = () => {};
let providerTestRevision = 0;

/* --------------------------------- helpers ---------------------------------- */

let toastTimer: number | null = null;
function toast(message: string, isError = false): void {
  const el = $<HTMLDivElement>('toast');
  el.textContent = message;
  el.classList.toggle('toast-error', isError);
  el.classList.remove('hidden');
  if (toastTimer !== null) clearTimeout(toastTimer);
  toastTimer = window.setTimeout(() => el.classList.add('hidden'), 2600);
}

function markDirty(): void {
  editRevision++;
  $<HTMLElement>('save-hint').textContent = '有未保存的更改';
}
function clearDirty(): void {
  $<HTMLElement>('save-hint').textContent = '';
}

function cloneSettings(settings: Settings): Settings {
  return JSON.parse(JSON.stringify(settings)) as Settings;
}

function blockSettingsEditing(message: string): void {
  for (const id of ['save', 'save-provider', 'import']) {
    $<HTMLButtonElement>(id).disabled = true;
  }
  $<HTMLElement>('save-hint').textContent = message;
  const retry = $<HTMLButtonElement>('retry-load');
  retry.classList.remove('hidden');
  retry.onclick = () => window.location.reload();
  toast(message, true);
}

function num(value: string, fallback: number): number {
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
}

function newProviderId(): string {
  return `provider-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
}

function selectedProvider(): ProviderConfig | null {
  return draft?.providers.find((p) => p.id === selectedId) ?? null;
}

/* ------------------------------- general form -------------------------------- */

function renderGeneral(): void {
  if (!draft) return;
  $<HTMLSelectElement>('default-mode').value = draft.defaultDisplayMode;
  $<HTMLInputElement>('auto-translate').checked = draft.autoTranslate;
  $<HTMLInputElement>('cache-enabled').checked = draft.cacheEnabled;
  $<HTMLSelectElement>('selection-translate').value = draft.selectionTranslate;
  $<HTMLSelectElement>('language-detect').value = draft.languageDetection;
  $<HTMLInputElement>('selection-speak').checked = draft.selectionSpeak;
  $<HTMLInputElement>('default-source').value = draft.defaultSourceLanguage;
  $<HTMLInputElement>('default-target').value = draft.defaultTargetLanguage;
  $<HTMLInputElement>('draft-target').value = draft.draftTargetLanguage;
  $<HTMLInputElement>('min-text-length').value = String(draft.minTextLength);
  $<HTMLInputElement>('inline-budget').value = String(draft.inlineBudget);
  $<HTMLInputElement>('viewport-budget').value = String(draft.viewportBudget);
  $<HTMLTextAreaElement>('blacklist-input').value = draft.blacklist.join('\n');
  const sanitize = draft.outputSanitize;
  $<HTMLInputElement>('sanitize-enabled').checked = sanitize.enabled;
  $<HTMLInputElement>('sanitize-think').checked = sanitize.stripThink;
  $<HTMLInputElement>('sanitize-fences').checked = sanitize.stripCodeFences;
}

function collectGeneral(): void {
  if (!draft) return;
  draft.defaultDisplayMode = $<HTMLSelectElement>('default-mode').value as DisplayMode;
  draft.autoTranslate = $<HTMLInputElement>('auto-translate').checked;
  draft.cacheEnabled = $<HTMLInputElement>('cache-enabled').checked;
  draft.selectionTranslate = $<HTMLSelectElement>('selection-translate')
    .value as SelectionTranslateMode;
  draft.languageDetection = $<HTMLSelectElement>('language-detect').value === 'off' ? 'off' : 'auto';
  draft.selectionSpeak = $<HTMLInputElement>('selection-speak').checked;
  draft.defaultSourceLanguage = $<HTMLInputElement>('default-source').value.trim() || 'auto';
  draft.defaultTargetLanguage = $<HTMLInputElement>('default-target').value.trim() || '简体中文';
  draft.draftTargetLanguage = $<HTMLInputElement>('draft-target').value.trim() || '英语';
  draft.minTextLength = Math.round(num($<HTMLInputElement>('min-text-length').value, draft.minTextLength));
  draft.inlineBudget = Math.round(num($<HTMLInputElement>('inline-budget').value, draft.inlineBudget));
  draft.viewportBudget = Math.round(num($<HTMLInputElement>('viewport-budget').value, draft.viewportBudget));
  draft.blacklist = $<HTMLTextAreaElement>('blacklist-input')
    .value.split('\n')
    .map((s) => s.trim())
    .filter((s) => s !== '');
  draft.outputSanitize = {
    enabled: $<HTMLInputElement>('sanitize-enabled').checked,
    stripThink: $<HTMLInputElement>('sanitize-think').checked,
    stripCodeFences: $<HTMLInputElement>('sanitize-fences').checked,
  };
}

/* --------------------------- 3.0 media sections ------------------------------ */

function renderOcrDisclosure(): void {
  $('img-route').textContent = $<HTMLSelectElement>('img-engine').value === 'tesseract-wasm'
    ? 'Tesseract 在本机识别图片，图片不会发送给翻译服务。当前翻译服务未配置或已停用时，仅识别文字。启用并配置服务后，识别出的文字会发送给当前翻译服务。若翻译失败，文字还可能发送给故障转移链或本机网关配置的回退服务。'
    : '图片会发送给当前支持视觉的翻译服务，一次完成识别和翻译。超过最大边长的图片会先在本机缩小。图片不会发送给文字回退服务。';
}

function renderMediaSections(): void {
  if (!draft) return;
  $<HTMLInputElement>('pdf-enabled').checked = draft.pdfViewer.enabled;
  $<HTMLSelectElement>('pdf-mode').value = draft.pdfViewer.defaultMode;
  $<HTMLInputElement>('pdf-skip-hf').checked = draft.pdfViewer.skipHeadersFooters;
  $<HTMLInputElement>('pdf-concurrency').value = String(draft.pdfViewer.maxConcurrentPages);
  $<HTMLInputElement>('pdf-autoopen').checked = draft.pdfViewer.autoOpen;
  $<HTMLInputElement>('pdf-scanned-ocr').checked = draft.pdfViewer.scannedPageOcr;
  $<HTMLSelectElement>('pdf-layout').value = draft.pdfViewer.layoutPreset ?? 'auto';
  $<HTMLInputElement>('img-enabled').checked = draft.imageTranslate.enabled;
  $<HTMLSelectElement>('img-trigger').value = draft.imageTranslate.trigger;
  $<HTMLSelectElement>('img-engine').value = draft.imageTranslate.engine;
  renderOcrDisclosure();
  $<HTMLInputElement>('img-maxedge').value = String(draft.imageTranslate.maxEdgePx);
  $<HTMLInputElement>('img-overlay').checked = draft.imageOverlay.enabled;
  $<HTMLInputElement>('sub-enabled').checked = draft.subtitles.enabled;
  $<HTMLSelectElement>('sub-bilingual').value = draft.subtitles.bilingual;
  $<HTMLInputElement>('sub-font').value = String(draft.subtitles.fontSizePct);
  $<HTMLInputElement>('sub-swap').checked = draft.subtitles.swapSrcDst;
  $<HTMLSelectElement>('sub-position').value = draft.subtitles.position;
  const bgPresets = ['rgba(0,0,0,.62)', 'rgba(0,0,0,.85)', 'rgba(0,0,0,.35)', 'transparent'];
  if (bgPresets.includes(draft.subtitles.background)) {
    $<HTMLSelectElement>('sub-bg').value = draft.subtitles.background;
    $<HTMLInputElement>('sub-bg-custom').value = '';
  } else {
    $<HTMLSelectElement>('sub-bg').value = 'custom';
    $<HTMLInputElement>('sub-bg-custom').value = draft.subtitles.background;
  }
  $<HTMLInputElement>('asr-enabled').checked = draft.asr.enabled;
  $<HTMLInputElement>('asr-maxsec').value = String(draft.asr.maxSeconds);
  $<HTMLInputElement>('asr-confirm-full').checked = draft.asr.confirmFull;
  $<HTMLInputElement>('tm-enabled').checked = draft.translationMemory.enabled;
  $<HTMLInputElement>('tm-max').value = String(draft.translationMemory.maxEntries);
  void refreshPdfPermStatus();
}

function collectMediaSections(): void {
  if (!draft) return;
  draft.pdfViewer = {
    ...draft.pdfViewer,
    enabled: $<HTMLInputElement>('pdf-enabled').checked,
    defaultMode:
      $<HTMLSelectElement>('pdf-mode').value === 'translated_hover_original'
        ? 'translated_hover_original'
        : 'bilingual',
    skipHeadersFooters: $<HTMLInputElement>('pdf-skip-hf').checked,
    maxConcurrentPages: Math.round(num($<HTMLInputElement>('pdf-concurrency').value, draft.pdfViewer.maxConcurrentPages)),
    autoOpen: $<HTMLInputElement>('pdf-autoopen').checked,
    scannedPageOcr: $<HTMLInputElement>('pdf-scanned-ocr').checked,
    layoutPreset: ((): PdfLayoutPreset => {
      const v = $<HTMLSelectElement>('pdf-layout').value;
      return v === 'single' || v === 'columns' || v === 'table' ? v : 'auto';
    })(),
  };
  draft.imageTranslate = {
    ...draft.imageTranslate,
    enabled: $<HTMLInputElement>('img-enabled').checked,
    trigger: (() => {
      const v = $<HTMLSelectElement>('img-trigger').value;
      return v === 'contextMenu' || v === 'hoverButton' ? v : 'both';
    })(),
    engine: $<HTMLSelectElement>('img-engine').value === 'tesseract-wasm' ? 'tesseract-wasm' : 'llm-vision',
    maxEdgePx: Math.round(num($<HTMLInputElement>('img-maxedge').value, draft.imageTranslate.maxEdgePx)),
  };
  draft.imageOverlay = { enabled: $<HTMLInputElement>('img-overlay').checked };
  draft.subtitles = {
    ...draft.subtitles,
    enabled: $<HTMLInputElement>('sub-enabled').checked,
    bilingual: (() => {
      const v = $<HTMLSelectElement>('sub-bilingual').value;
      return v === 'src' || v === 'dst' ? v : 'both';
    })(),
    fontSizePct: Math.round(num($<HTMLInputElement>('sub-font').value, draft.subtitles.fontSizePct)),
    swapSrcDst: $<HTMLInputElement>('sub-swap').checked,
    position: $<HTMLSelectElement>('sub-position').value === 'top' ? 'top' : 'bottom',
    background: (() => {
      const preset = $<HTMLSelectElement>('sub-bg').value;
      if (preset === 'custom') {
        const custom = $<HTMLInputElement>('sub-bg-custom').value.trim();
        return custom !== '' ? custom : draft.subtitles.background;
      }
      return preset;
    })(),
  };
  draft.asr = {
    ...draft.asr,
    enabled: $<HTMLInputElement>('asr-enabled').checked,
    maxSeconds: Math.round(num($<HTMLInputElement>('asr-maxsec').value, draft.asr.maxSeconds)),
    confirmFull: $<HTMLInputElement>('asr-confirm-full').checked,
    streaming: false,
  };
  draft.translationMemory = {
    enabled: $<HTMLInputElement>('tm-enabled').checked,
    maxEntries: Math.round(num($<HTMLInputElement>('tm-max').value, draft.translationMemory.maxEntries)),
  };
}

async function refreshPdfPermStatus(): Promise<void> {
  const el = $<HTMLElement>('pdf-perm-status');
  try {
    const granted = await chrome.permissions.contains({ permissions: ['webNavigation'] });
    el.textContent = granted ? '（webNavigation 权限已授予）' : '（尚未授予 webNavigation 权限）';
  } catch {
    el.textContent = '';
  }
}

async function onAutoOpenChange(enabled: boolean): Promise<void> {
  if (!enabled) return;
  try {
    const granted = await chrome.permissions.request({ permissions: ['webNavigation'] });
    if (!granted) {
      $<HTMLInputElement>('pdf-autoopen').checked = false;
      toast('未授予 webNavigation 权限，自动打开保持关闭', true);
    } else {
      toast('已授予 webNavigation 权限');
    }
    void refreshPdfPermStatus();
  } catch {
    $<HTMLInputElement>('pdf-autoopen').checked = false;
  }
}

/* ------------------------------ feedback log (3.0) --------------------------- */

async function renderFeedbackLog(): Promise<void> {
  const box = $<HTMLDivElement>('feedback-list');
  box.textContent = '';
  try {
    const res = await sendRuntime({ type: 'get-feedback-log' });
    const entries = res.entries ?? [];
    if (entries.length === 0) {
      box.textContent = '暂无反馈记录。在双语块 / 字幕 / PDF 块 / 划词面板悬停可「标记坏句」。';
      return;
    }
    for (const entry of entries) {
      const row = document.createElement('div');
      row.className = 'log-row';
      const time = new Date(entry.ts).toLocaleString();
      const del = document.createElement('button');
      del.className = 'btn btn-small';
      del.textContent = '删除';
      del.addEventListener('click', async () => {
        await sendRuntime({ type: 'delete-feedback-entry', ts: entry.ts });
        void renderFeedbackLog();
      });
      const head = renderFeedbackLogHead({
        time,
        providerName: entry.providerName,
        where: entry.where,
      });
      head.appendChild(del);
      const body = document.createElement('div');
      body.textContent = `原文：${entry.source}\n译文：${entry.translation}\n页面：${entry.pageUrl}`;
      body.style.whiteSpace = 'pre-wrap';
      row.append(head, body);
      box.appendChild(row);
    }
  } catch {
    box.textContent = '无法读取反馈日志';
  }
}

function downloadText(filename: string, content: string, mime: string): void {
  const blob = new Blob([content], { type: mime });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  a.click();
  URL.revokeObjectURL(url);
}

async function exportFeedback(format: 'csv' | 'json'): Promise<void> {
  try {
    const res = await sendRuntime({ type: 'get-feedback-log' });
    const entries = res.entries ?? [];
    if (entries.length === 0) {
      toast('反馈日志为空', true);
      return;
    }
    const ok = window.confirm(
      '导出含标记的原文、译文和页面路径（查询串已去掉）。确定导出到文件？',
    );
    if (!ok) return;
    if (format === 'json') {
      downloadText('polypage-feedback.json', feedbackToJson(entries), 'application/json');
      return;
    }
    downloadText('polypage-feedback.csv', feedbackToCsv(entries), 'text/csv;charset=utf-8');
  } catch (e) {
    toast(`导出失败：${e instanceof Error ? e.message : String(e)}`, true);
  }
}

/* ------------------------------ provider list -------------------------------- */

let statsCache: Record<string, ProviderStats> = {};

async function refreshStats(): Promise<void> {
  try {
    const res = await sendRuntime({ type: 'get-provider-stats' });
    statsCache = res.stats ?? {};
  } catch {
    statsCache = {};
  }
}

function renderProviderList(): void {
  if (!draft) return;
  const active = draft.providers.find((provider) => provider.id === draft!.activeProviderId);
  if (active) $('glossary-service').textContent = active.name + '（本页配置）' + glossaryUsage(active);
  const list = $<HTMLDivElement>('provider-list');
  list.textContent = '';
  for (const provider of draft.providers) {
    const row = document.createElement('div');
    row.className = `provider-row${provider.id === selectedId ? ' selected' : ''}`;

    const radio = document.createElement('input');
    radio.type = 'radio';
    radio.name = 'active-provider';
    radio.checked = provider.id === draft.activeProviderId;
    radio.title = '下次保存时使用此服务';
    radio.setAttribute('aria-label', `下次保存时使用 ${provider.name}`);
    radio.addEventListener('click', (e) => e.stopPropagation());
    radio.addEventListener('change', () => {
      if (!draft) return;
      draft.activeProviderId = provider.id;
      markDirty();
      renderProviderList();
      renderProviderActions();
      list.querySelector<HTMLInputElement>('input:checked')?.focus({ preventScroll: true });
    });

    const name = document.createElement('button');
    name.type = 'button';
    name.className = 'name';
    name.setAttribute('aria-pressed', String(provider.id === selectedId));
    name.setAttribute('aria-controls', 'editor');
    name.textContent = `${provider.name}${provider.enabled ? '' : '（已禁用）'}`;

    row.append(radio, name);
    const typeLabel = provider.type === 'opencode-go' ? 'OpenCode Go' : provider.type;
    if (!provider.name.toLowerCase().includes(typeLabel.toLowerCase())) {
      const badge = document.createElement('span');
      badge.className = 'type-badge';
      badge.textContent = typeLabel;
      row.append(badge);
    }

    if (provider.id === savedActiveProviderId || provider.id === draft.activeProviderId) {
      const saved = provider.id === savedActiveProviderId;
      const active = document.createElement('span');
      active.className = saved ? 'active-badge' : 'active-badge pending-badge';
      active.textContent = saved ? '当前服务' : '保存后使用';
      row.appendChild(active);
    }

    // Sliding-window stats (session only, spec 2.0 §8.3).
    const stats = statsCache[provider.id];
    if (stats && stats.calls > 0) {
      const stat = document.createElement('span');
      stat.className = 'stats-badge';
      const rate = Math.round((stats.ok / stats.calls) * 100);
      stat.textContent = `${stats.ok}/${stats.calls} · ${stats.avgMs}ms`;
      stat.title = `近 ${stats.calls} 次请求成功率 ${rate}%${stats.lastError ? `；最近错误：${stats.lastError}` : ''}`;
      row.appendChild(stat);
    }

    const del = document.createElement('button');
    del.type = 'button';
    del.className = 'icon-btn';
    del.title = `删除 ${provider.name}`;
    del.setAttribute('aria-label', del.title);
    del.textContent = '✕';
    del.addEventListener('click', (e) => {
      e.stopPropagation();
      removeProvider(provider.id);
    });
    row.appendChild(del);

    row.addEventListener('click', () => {
      if (selectedId === provider.id || !collectEditor()) return;
      selectedId = provider.id;
      $<HTMLDetailsElement>('provider-advanced').open = false;
      renderProviderList();
      renderEditor();
      $('editor-title').focus({ preventScroll: true });
    });
    list.appendChild(row);
  }
}

function removeProvider(id: string): void {
  if (!draft) return;
  if (selectedId !== id && !collectEditor()) return;
  draft.providers = draft.providers.filter((p) => p.id !== id);
  draft.failoverChain = draft.failoverChain.filter((fid) => fid !== id);
  for (const p of draft.providers) {
    if (p.fallbackProviderId === id) p.fallbackProviderId = '';
  }
  if (draft.providers.length === 0) {
    const fresh = makeProvider('openai-compatible');
    draft.providers.push(fresh);
  }
  if (draft.activeProviderId === id) draft.activeProviderId = draft.providers[0].id;
  if (selectedId === id) selectedId = draft.providers[0].id;
  markDirty();
  renderProviderList();
  renderEditor();
  renderFailover();
}
function makeProvider(type: ProviderType): ProviderConfig {
  const base = defaultProvider();
  const provider: ProviderConfig = {
    ...base,
    id: newProviderId(),
    name:
      type === 'openai-compatible'
        ? 'OpenAI-compatible'
        : type === 'custom-http'
          ? '自定义 HTTP API'
          : type,
    type,
  };
  if (type === 'custom-http') {
    provider.baseUrl = '';
    provider.model = '';
    provider.method = 'POST';
    provider.bodyTemplate = DEFAULT_CUSTOM_HTTP_BODY;
    provider.responsePath = '';
    provider.apiKeyPlacement = 'header';
    provider.apiKeyParamName = 'Authorization';
    provider.systemPrompt = '';
    provider.userPromptTemplate = '';
  }
  if (type === 'native-host') {
    provider.baseUrl = '';
    provider.model = '';
    provider.hostName = DEFAULT_NATIVE_HOST_NAME;
    provider.backend = '';
    provider.fallbackProviderId = '';
    provider.systemPrompt = '';
    provider.userPromptTemplate = '';
  }
  if (type === 'deepl' || type === 'azure-translator' || type === 'google-translate') {
    provider.systemPrompt = '';
    provider.userPromptTemplate = '';
    provider.maxBatchItems = 50;
    provider.maxBatchChars = 20000;
    provider.baseUrl = DEFAULT_BASE_URLS[type];
  }
  return provider;
}

function addProvider(type: ProviderType): void {
  if (!draft || !collectEditor()) return;
  const provider = makeProvider(type);
  if (type === 'openai-compatible') {
    provider.baseUrl = '';
    provider.model = '';
    provider.name = '自定义 OpenAI 兼容接口';
  }
  appendProviderDraft(draft, provider, 'f-baseurl');
}

function addProviderFromPreset(presetId: string): void {
  if (!draft || !collectEditor()) return;
  const preset = findPreset(presetId);
  if (!preset) return;
  appendProviderDraft(draft, presetToProvider(preset, newProviderId()), preset.needsApiKey ? 'f-apikey' : 'editor-title');
}

function setProviderPickerOpen(open: boolean): void {
  $('add-provider').setAttribute('aria-expanded', String(open));
  $('provider-presets').classList.toggle('hidden', !open);
  if (open) $('provider-preset-list').querySelector('button')?.focus();
}

function appendProviderDraft(settings: Settings, provider: ProviderConfig, focusTarget: string): void {
  settings.providers.push(provider);
  selectedId = provider.id;
  setProviderPickerOpen(false);
  $<HTMLDetailsElement>('provider-advanced').open = false;
  markDirty();
  renderProviderList();
  renderEditor();
  renderFailover();
  $(focusTarget).focus();
}

/* ------------------------------ provider editor ------------------------------ */

function renderEditor(): void {
  const editor = $<HTMLDivElement>('editor');
  const provider = selectedProvider();
  if (!provider) {
    editor.classList.add('hidden');
    return;
  }
  editor.classList.remove('hidden');
  $<HTMLElement>('editor-title').textContent = `编辑：${provider.name}`;

  $<HTMLInputElement>('f-name').value = provider.name;
  const typeSelect = $<HTMLSelectElement>('f-type');
  ensureSelectOption(typeSelect, provider.type, `${provider.type}（未知，保留）`);
  typeSelect.value = provider.type;
  $<HTMLInputElement>('f-baseurl').value = provider.baseUrl;
  $<HTMLInputElement>('f-apikey').value = provider.apiKey;
  $<HTMLInputElement>('f-model').value = provider.model;
  $<HTMLInputElement>('f-transcription-model').value =
    provider.transcriptionModel ?? 'whisper-1';
  $<HTMLInputElement>('f-source').value = provider.sourceLanguage;
  $<HTMLInputElement>('f-target').value = provider.targetLanguage;
  $<HTMLInputElement>('f-timeout').value = String(provider.timeoutMs);
  $<HTMLInputElement>('f-batch-items').value = String(provider.maxBatchItems);
  $<HTMLInputElement>('f-batch-chars').value = String(provider.maxBatchChars);
  $<HTMLInputElement>('f-temperature').value = String(provider.temperature);
  $<HTMLInputElement>('f-maxtokens').value = String(provider.maxTokens);
  $<HTMLTextAreaElement>('f-system-prompt').value = provider.systemPrompt;
  $<HTMLTextAreaElement>('f-user-prompt').value = provider.userPromptTemplate;
  $<HTMLTextAreaElement>('f-headers').value =
    JSON.stringify(provider.headers, null, 2) === '{}'
      ? ''
      : JSON.stringify(provider.headers, null, 2);
  $<HTMLInputElement>('f-enabled').checked = provider.enabled;
  $<HTMLInputElement>('f-supports-streaming').checked = provider.supportsStreaming !== false;
  $<HTMLInputElement>('f-supports-vision').checked = provider.supportsVision === true;
  $<HTMLInputElement>('f-supports-asr').checked = provider.supportsAsr === true;
  $<HTMLInputElement>('f-auto-refresh-quota').checked = provider.autoRefreshQuota !== false;

  $<HTMLSelectElement>('f-method').value = provider.method ?? 'POST';
  $<HTMLSelectElement>('f-key-placement').value = provider.apiKeyPlacement ?? 'header';
  $<HTMLInputElement>('f-key-name').value = provider.apiKeyParamName ?? 'Authorization';
  $<HTMLInputElement>('f-response-path').value = provider.responsePath ?? '';
  $<HTMLTextAreaElement>('f-body-template').value = provider.bodyTemplate ?? DEFAULT_CUSTOM_HTTP_BODY;

  $<HTMLSelectElement>('f-formality').value = provider.formality ?? 'default';
  $<HTMLInputElement>('f-region').value = provider.region ?? '';
  $<HTMLInputElement>('f-hostname').value = provider.hostName ?? DEFAULT_NATIVE_HOST_NAME;
  $<HTMLInputElement>('f-backend').value = provider.backend ?? '';
  refreshModelMigrationHint(provider);

  // Fallback provider select (native-host only).
  const fallback = $<HTMLSelectElement>('f-fallback');
  fallback.textContent = '';
  const none = document.createElement('option');
  none.value = '';
  none.textContent = '（无回退）';
  fallback.appendChild(none);
  for (const p of draft?.providers ?? []) {
    if (p.id === provider.id) continue;
    const opt = document.createElement('option');
    opt.value = p.id;
    opt.textContent = p.name;
    fallback.appendChild(opt);
  }
  fallback.value = provider.fallbackProviderId ?? '';
  if (fallback.value !== (provider.fallbackProviderId ?? '')) fallback.value = '';

  applyTypeVisibility(provider.type);
  $<HTMLDivElement>('headers-error').classList.add('hidden');
  resetProviderTest();
  refreshEndpointHints();
  renderProviderModels();
  renderOpenCodeGoQuota();
  renderProviderActions();
}

function refreshEndpointHints(): void {
  const el = $('minimax-host-hint');
  const baseUrl = $<HTMLInputElement>('f-baseurl').value;
  const apiKey = $<HTMLInputElement>('f-apikey').value;
  const hint = minimaxHostHint(baseUrl, apiKey);
  el.hidden = !hint;
  el.textContent = hint ?? '';
  const host = hostnameOfUrl(baseUrl);
  $('ollama-origin-hint').hidden = !host ||
    !['localhost', '127.0.0.1', '0.0.0.0', '[::1]'].includes(host) ||
    new URL(baseUrl.trim()).port !== '11434';
  refreshModelMigrationHint();
}

function refreshModelMigrationHint(provider = selectedProvider()): void {
  const hintEl = $('provider-model-migration-hint');
  if (!provider) {
    hintEl.hidden = true;
    hintEl.textContent = '';
    return;
  }
  const hint = providerModelMigrationHint({
    ...provider,
    model: $<HTMLInputElement>('f-model').value.trim(),
  });
  hintEl.hidden = !hint;
  hintEl.textContent = hint ?? '';
}

function applyTypeVisibility(type: ProviderType): void {
  const isOpenCodeGo = type === 'opencode-go';
  const isOpenAI = type === 'openai-compatible';
  const isLLM = isOpenAI || isOpenCodeGo;
  const isHttpApi = type === 'deepl' || type === 'azure-translator' || type === 'google-translate';
  const isNative = type === 'native-host';
  for (const id of ['field-system-prompt', 'field-user-prompt', 'field-temperature', 'field-maxtokens']) {
    $<HTMLElement>(id).classList.toggle('hidden', !isLLM);
  }
  $<HTMLElement>('field-baseurl').classList.toggle('hidden', isNative);
  $<HTMLElement>('field-transcription-model').classList.toggle('hidden', !isOpenAI);
  $<HTMLInputElement>('f-baseurl').readOnly = isOpenCodeGo;
  $<HTMLElement>('field-headers').classList.toggle('hidden', isOpenCodeGo || isNative);
  $<HTMLElement>('field-apikey').classList.toggle('hidden', isNative);
  $<HTMLElement>('field-model').classList.toggle('hidden', isHttpApi || isNative);
  $<HTMLElement>('custom-http-fields').classList.toggle('hidden', type !== 'custom-http');
  $<HTMLElement>('deepl-fields').classList.toggle('hidden', type !== 'deepl');
  $<HTMLElement>('azure-fields').classList.toggle('hidden', type !== 'azure-translator');
  $<HTMLElement>('native-host-fields').classList.toggle('hidden', !isNative);
  $<HTMLElement>('openai-capability-fields').classList.toggle('hidden', !isLLM);
  for (const id of ['openai-capability-hint', 'field-supports-vision', 'field-supports-asr']) {
    $<HTMLElement>(id).classList.toggle('hidden', !isOpenAI);
  }
  $('opencode-go-quota').classList.toggle('hidden', !isOpenCodeGo);
}

function collectEditor(): boolean {
  const provider = selectedProvider();
  if (!provider) return true;

  provider.name = $<HTMLInputElement>('f-name').value.trim() || provider.id;
  provider.type = $<HTMLSelectElement>('f-type').value as ProviderType;
  provider.baseUrl = $<HTMLInputElement>('f-baseurl').value.trim();
  provider.apiKey = $<HTMLInputElement>('f-apikey').value.trim();
  provider.model = $<HTMLInputElement>('f-model').value.trim();
  provider.transcriptionModel = $<HTMLInputElement>('f-transcription-model').value.trim();
  const thinking = $<HTMLSelectElement>('f-thinking-level');
  if (supportsProviderModelList(provider.type) && !thinking.checkValidity()) {
    thinking.reportValidity();
    return false;
  }
  const thinkingLevel = parseThinkingLevel(thinking.value);
  if (thinkingLevel && supportsProviderModelList(provider.type)) provider.thinkingLevel = thinkingLevel;
  else delete provider.thinkingLevel;
  provider.sourceLanguage = $<HTMLInputElement>('f-source').value.trim();
  provider.targetLanguage = $<HTMLInputElement>('f-target').value.trim();
  provider.timeoutMs = num($<HTMLInputElement>('f-timeout').value, provider.timeoutMs);
  provider.maxBatchItems = Math.round(num($<HTMLInputElement>('f-batch-items').value, provider.maxBatchItems));
  provider.maxBatchChars = Math.round(num($<HTMLInputElement>('f-batch-chars').value, provider.maxBatchChars));
  provider.temperature = num($<HTMLInputElement>('f-temperature').value, provider.temperature);
  provider.maxTokens = Math.round(num($<HTMLInputElement>('f-maxtokens').value, provider.maxTokens));
  provider.systemPrompt = $<HTMLTextAreaElement>('f-system-prompt').value;
  provider.userPromptTemplate = $<HTMLTextAreaElement>('f-user-prompt').value;
  provider.enabled = $<HTMLInputElement>('f-enabled').checked;
  if (provider.type === 'openai-compatible') {
    provider.supportsStreaming = $<HTMLInputElement>('f-supports-streaming').checked;
    provider.supportsVision = $<HTMLInputElement>('f-supports-vision').checked;
    provider.supportsAsr = $<HTMLInputElement>('f-supports-asr').checked;
  }
  if (provider.type === 'opencode-go') {
    provider.supportsStreaming = $<HTMLInputElement>('f-supports-streaming').checked;
    provider.autoRefreshQuota = $<HTMLInputElement>('f-auto-refresh-quota').checked;
  }

  const headersError = $<HTMLDivElement>('headers-error');
  const headersRaw = $<HTMLTextAreaElement>('f-headers').value.trim();
  if (provider.type === 'opencode-go' || provider.type === 'native-host' || headersRaw === '') {
    provider.headers = {};
    headersError.classList.add('hidden');
  } else {
    try {
      const parsed: unknown = JSON.parse(headersRaw);
      if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw new Error('必须是 JSON 对象');
      }
      const headers: Record<string, string> = {};
      for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
        headers[k] = String(v);
      }
      provider.headers = headers;
      headersError.classList.add('hidden');
    } catch (e) {
      headersError.textContent = `请求头 JSON 无效：${e instanceof Error ? e.message : String(e)}`;
      headersError.classList.remove('hidden');
      $<HTMLDetailsElement>('provider-advanced').open = true;
      return false;
    }
  }

  provider.method = $<HTMLSelectElement>('f-method').value as ProviderConfig['method'];
  provider.apiKeyPlacement = $<HTMLSelectElement>('f-key-placement')
    .value as ProviderConfig['apiKeyPlacement'];
  provider.apiKeyParamName = $<HTMLInputElement>('f-key-name').value.trim();
  provider.responsePath = $<HTMLInputElement>('f-response-path').value.trim();
  provider.bodyTemplate = $<HTMLTextAreaElement>('f-body-template').value;

  provider.formality = $<HTMLSelectElement>('f-formality').value as ProviderConfig['formality'];
  provider.region = $<HTMLInputElement>('f-region').value.trim();
  provider.hostName = $<HTMLInputElement>('f-hostname').value.trim() || DEFAULT_NATIVE_HOST_NAME;
  provider.backend = $<HTMLInputElement>('f-backend').value.trim();
  provider.fallbackProviderId = $<HTMLSelectElement>('f-fallback').value;

  if (invalidNativeHost(provider)) {
    toast(INVALID_NATIVE_HOST, true);
    $('f-hostname').focus();
    return false;
  }
  if (invalidGetAuth(provider)) {
    toast(GET_BODY_AUTH_ERROR, true);
    $('f-key-placement').focus();
    return false;
  }
  applyTypeVisibility(provider.type);
  return true;
}

function changeProviderType(): void {
  const provider = selectedProvider();
  if (!provider) return;
  const previousType = provider.type;
  const previousUrl = $<HTMLInputElement>('f-baseurl').value.trim();
  const type = $<HTMLSelectElement>('f-type');
  if (type.value === 'native-host' && previousType !== 'native-host' &&
      (previousUrl || $<HTMLInputElement>('f-apikey').value || $<HTMLTextAreaElement>('f-headers').value) &&
      !window.confirm('切换到本机网关会从草稿中移除直连地址、API Key 和自定义请求头。保存后才会替换原配置。继续吗？')) {
    type.value = previousType;
    return;
  }
  if (!collectEditor()) {
    provider.type = previousType;
    $<HTMLSelectElement>('f-type').value = previousType;
    return;
  }
  if (provider.type === 'native-host') {
    provider.baseUrl = '';
    provider.apiKey = '';
    provider.headers = {};
    delete provider.bodyTemplate;
  } else if (provider.type === 'opencode-go' && previousType !== 'opencode-go') {
    const existingGoEndpoint = previousType === 'openai-compatible' &&
      /^https:\/\/opencode\.ai\/(?:inference|zen)\/go(?:\/(?:openai\/)?v1)?\/?$/.test(previousUrl);
    provider.baseUrl = DEFAULT_BASE_URLS['opencode-go'];
    if (!existingGoEndpoint) {
      provider.apiKey = '';
      provider.model = OPENCODE_GO_DEFAULT_MODEL;
      delete provider.thinkingLevel;
    }
    if (!provider.model) provider.model = OPENCODE_GO_DEFAULT_MODEL;
    if (provider.name === defaultProvider().name || provider.name === 'OpenAI-compatible') provider.name = 'OpenCode Go';
  } else if (previousType === 'opencode-go' && provider.type !== 'opencode-go') {
    provider.baseUrl = DEFAULT_BASE_URLS[provider.type] ?? '';
    provider.apiKey = '';
    provider.model = provider.type === 'openai-compatible' ? defaultProvider().model : '';
    delete provider.thinkingLevel;
  }
  renderProviderList();
  renderEditor();
  markDirty();
}
/* -------------------------------- failover ----------------------------------- */

function renderFailover(): void {
  if (!draft) return;
  const list = $<HTMLDivElement>('failover-list');
  list.textContent = '';
  if (draft.failoverChain.length === 0) {
    const empty = document.createElement('div');
    empty.className = 'hint';
    empty.textContent = '链条为空：活动服务失败时不进行故障转移（native-host 的专属回退仍生效）。';
    list.appendChild(empty);
  }
  draft.failoverChain.forEach((id, index) => {
    const provider = draft!.providers.find((p) => p.id === id);
    const row = document.createElement('div');
    row.className = 'failover-row';
    const label = document.createElement('span');
    label.textContent = `${index + 1}. ${provider?.name ?? id}`;
    row.appendChild(label);
    const up = document.createElement('button');
    up.className = 'icon-btn';
    up.textContent = '↑';
    up.disabled = index === 0;
    up.addEventListener('click', () => {
      const chain = draft!.failoverChain;
      [chain[index - 1], chain[index]] = [chain[index], chain[index - 1]];
      markDirty();
      renderFailover();
    });
    const down = document.createElement('button');
    down.className = 'icon-btn';
    down.textContent = '↓';
    down.disabled = index === draft!.failoverChain.length - 1;
    down.addEventListener('click', () => {
      const chain = draft!.failoverChain;
      [chain[index + 1], chain[index]] = [chain[index], chain[index + 1]];
      markDirty();
      renderFailover();
    });
    const del = document.createElement('button');
    del.className = 'icon-btn';
    del.textContent = '✕';
    del.addEventListener('click', () => {
      draft!.failoverChain.splice(index, 1);
      markDirty();
      renderFailover();
    });
    row.append(up, down, del);
    list.appendChild(row);
  });

  const select = $<HTMLSelectElement>('failover-select');
  const previous = select.value;
  select.textContent = '';
  for (const p of draft.providers) {
    const opt = document.createElement('option');
    opt.value = p.id;
    opt.textContent = p.name;
    select.appendChild(opt);
  }
  if (draft.providers.some(p => p.id === previous)) select.value = previous;
}

function addToFailover(): void {
  if (!draft) return;
  const id = $<HTMLSelectElement>('failover-select').value;
  if (!id || draft.failoverChain.includes(id)) return;
  draft.failoverChain.push(id);
  markDirty();
  renderFailover();
}

/* -------------------------------- glossary ----------------------------------- */

function bumpGlossaryVersion(): void {
  if (!draft) return;
  draft.glossaryVersion += 1;
  renderGlossary();
}

function glossaryUsage(provider: ProviderConfig): string {
  switch (provider.type) {
    case 'openai-compatible':
    case 'opencode-go':
      return '会将文档标题、章节和本批原文命中的术语交给模型。标题和章节各最多 96 字，术语最多 12 条、共 1024 个字符。';
    case 'deepl':
      return '会将标题、章节和命中术语作为 context 参数提供给 DeepL，具体用词由 DeepL 决定。';
    case 'custom-http':
      if (provider.method === 'GET') return '使用 GET 请求，仅发送原文和语言；术语表未启用。';
      return /\{\{\s*glossary\s*\}\}/.test(provider.bodyTemplate ?? '')
        ? '会通过 Body 模板的 {{glossary}} 发送命中术语，译名由接口处理。'
        : '的 Body 模板未引用术语。在接口支持的字段中加入 {{glossary}} 即可传入命中术语。';
    case 'native-host':
      return '将标题、章节和命中术语交给本地网关。更新网关后，Ollama 会将它们用于提示词，HTTP 后端按网关 Body 模板取用。';
    default:
      return '的当前适配器仅发送原文和语言。要应用术语，可在服务设置中选用 OpenAI 兼容接口、OpenCode Go 或支持上下文的接口。';
  }
}

function renderGlossary(): void {
  if (!draft) return;
  const list = $<HTMLDivElement>('glossary-list');
  list.textContent = '';
  if (draft.glossary.length === 0) {
    const empty = document.createElement('div');
    empty.className = 'hint';
    empty.textContent = '暂无术语。添加原词和希望使用的译名即可。';
    list.appendChild(empty);
  }
  draft.glossary.forEach((entry, index) => {
    const row = document.createElement('div');
    row.className = 'glossary-row';
    const source = document.createElement('input');
    source.type = 'text';
    source.value = entry.source;
    source.placeholder = '原文';
    source.addEventListener('input', () => {
      draft!.glossary[index].source = source.value;
      markDirty();
    });
    source.addEventListener('change', bumpGlossaryVersion);
    const eq = document.createElement('span');
    eq.textContent = '=';
    const target = document.createElement('input');
    target.type = 'text';
    target.value = entry.target;
    target.placeholder = '译文';
    target.addEventListener('input', () => {
      draft!.glossary[index].target = target.value;
      markDirty();
    });
    target.addEventListener('change', bumpGlossaryVersion);
    const note = document.createElement('input');
    note.type = 'text';
    note.value = entry.note ?? '';
    note.placeholder = '备注（可选）';
    note.addEventListener('input', () => {
      const value = note.value.trim();
      if (value === '') delete draft!.glossary[index].note;
      else draft!.glossary[index].note = value;
      markDirty();
    });
    note.addEventListener('change', bumpGlossaryVersion);
    const del = document.createElement('button');
    del.className = 'icon-btn';
    del.textContent = '✕';
    del.addEventListener('click', () => {
      draft!.glossary.splice(index, 1);
      markDirty();
      bumpGlossaryVersion();
    });
    row.append(source, eq, target, note, del);
    list.appendChild(row);
  });
  $<HTMLElement>('glossary-version').textContent = `术语表版本：v${draft.glossaryVersion}`;
}

function addGlossaryEntry(): void {
  if (!draft) return;
  draft.glossary.push({ source: '', target: '' });
  markDirty();
  renderGlossary();
}

function importPastedGlossary(): void {
  if (!draft) return;
  const raw = $<HTMLTextAreaElement>('glossary-paste').value;
  let added = 0;
  for (const line of raw.split('\n')) {
    const trimmed = line.trim();
    if (trimmed === '' || !trimmed.includes('=')) continue;
    const [sourcePart, ...rest] = trimmed.split('=');
    let targetPart = rest.join('=').trim();
    const source = sourcePart.trim();
    let note: string | undefined;
    const noteMatch = targetPart.match(/^(.*?)\s*[（(](.*)[)）]\s*$/);
    if (noteMatch) {
      targetPart = noteMatch[1].trim();
      note = noteMatch[2].trim();
    }
    if (source === '' || targetPart === '') continue;
    const entry: GlossaryEntry = { source, target: targetPart };
    if (note) entry.note = note;
    draft.glossary.push(entry);
    added++;
  }
  $<HTMLTextAreaElement>('glossary-paste').value = '';
  if (added > 0) {
    markDirty();
    bumpGlossaryVersion();
    toast(`已导入 ${added} 条术语（保存后生效）`);
  } else {
    toast('未解析到任何「原文 = 译文」行', true);
  }
}

/* -------------------------------- site rules --------------------------------- */

function renderRules(): void {
  if (!draft) return;
  const list = $<HTMLDivElement>('rule-list');
  list.textContent = '';
  if (draft.siteRules.length === 0) {
    const empty = document.createElement('div');
    empty.className = 'hint';
    empty.textContent = '暂无站点规则。';
    list.appendChild(empty);
  }
  for (const rule of draft.siteRules) {
    const row = document.createElement('div');
    row.className = 'rule-row';

    const enabled = document.createElement('input');
    enabled.type = 'checkbox';
    enabled.checked = rule.enabled !== false;
    enabled.title = '启用/停用';
    enabled.addEventListener('change', () => {
      rule.enabled = enabled.checked;
      markDirty();
    });

    const summary = document.createElement('span');
    summary.className = 'rule-summary';
    const bits: string[] = [];
    if (rule.defaultMode) bits.push(`模式:${rule.defaultMode}`);
    if (typeof rule.minTextLength === 'number') bits.push(`长度≥${rule.minTextLength}`);
    if (rule.viewportOnly !== undefined) bits.push(rule.viewportOnly ? '仅视口' : '整页');
    if ((rule.includeSelectors ?? []).length > 0) bits.push(`include:${rule.includeSelectors!.length}`);
    if ((rule.excludeSelectors ?? []).length > 0) bits.push(`exclude:${rule.excludeSelectors!.length}`);
    const builtin = rule.id.startsWith('builtin-') ? '（内置）' : '';
    summary.textContent = `${rule.match.join(', ')}${builtin}${bits.length > 0 ? ` — ${bits.join('，')}` : ''}`;

    const edit = document.createElement('button');
    edit.className = 'icon-btn';
    edit.textContent = '编辑';
    edit.addEventListener('click', () => openRuleEditor(rule.id));
    const del = document.createElement('button');
    del.className = 'icon-btn';
    del.textContent = '✕';
    del.addEventListener('click', () => {
      if (!draft) return;
      draft.siteRules = disableOrRemoveSiteRule(draft.siteRules, rule.id);
      markDirty();
      renderRules();
    });

    row.append(enabled, summary, edit, del);
    list.appendChild(row);
  }
}

function openRuleEditor(ruleId: string | null): void {
  if (!draft) return;
  editingRuleId = ruleId;
  const rule = ruleId ? draft.siteRules.find((r) => r.id === ruleId) : null;
  $<HTMLElement>('rule-editor-title').textContent = rule ? '编辑规则' : '新增规则';
  $<HTMLInputElement>('r-match').value = rule?.match.join(', ') ?? '';
  $<HTMLTextAreaElement>('r-include').value = (rule?.includeSelectors ?? []).join('\n');
  $<HTMLTextAreaElement>('r-exclude').value = (rule?.excludeSelectors ?? []).join('\n');
  $<HTMLInputElement>('r-minlen').value = rule?.minTextLength !== undefined ? String(rule.minTextLength) : '';
  $<HTMLSelectElement>('r-mode').value = rule?.defaultMode ?? '';
  $<HTMLSelectElement>('r-viewport').value = rule?.viewportOnly === undefined ? '' : String(rule.viewportOnly);
  $<HTMLInputElement>('r-enabled').checked = rule?.enabled !== false;
  updateRulePreview();
  $<HTMLDivElement>('rule-editor').classList.remove('hidden');
}

function buildRuleFromEditor(): SiteRule | string {
  const match = $<HTMLInputElement>('r-match')
    .value.split(',')
    .map((s) => s.trim())
    .filter((s) => s !== '');
  const previous = editingRuleId ? draft?.siteRules.find((rule) => rule.id === editingRuleId) : null;
  const raw: Partial<SiteRule> = previous
    ? { ...previous, match, enabled: $<HTMLInputElement>('r-enabled').checked }
    : {
        id: `rule-${Date.now().toString(36)}`,
        match,
        enabled: $<HTMLInputElement>('r-enabled').checked,
      };
  for (const [id, key, label] of [
    ['r-include', 'includeSelectors', '包含'],
    ['r-exclude', 'excludeSelectors', '排除'],
  ] as const) {
    const field = $<HTMLTextAreaElement>(id);
    // Preserve original array boundaries (including multiline selectors) when untouched.
    if (field.value === (previous?.[key] ?? []).join('\n').replace(/\r\n?/g, '\n')) continue;
    const selectors = field.value.split('\n').map(line => line.trim()).filter(Boolean);
    try {
      for (const selector of selectors) field.matches(selector);
    } catch {
      return `${label}选择器无效，请检查 CSS 语法`;
    }
    if (selectors.length) raw[key] = selectors;
    else delete raw[key];
  }
  const minLen = $<HTMLInputElement>('r-minlen').value;
  if (minLen.trim() !== '') raw.minTextLength = num(minLen, 6);
  else delete raw.minTextLength;
  const mode = $<HTMLSelectElement>('r-mode').value;
  if (mode !== '') raw.defaultMode = mode as DisplayMode;
  else delete raw.defaultMode;
  const viewport = $<HTMLSelectElement>('r-viewport').value;
  if (viewport !== '') raw.viewportOnly = viewport === 'true';
  else delete raw.viewportOnly;
  return normalizeSiteRule(raw, raw.id as string) ?? '匹配域名不能为空';
}

function updateRulePreview(): void {
  const rule = buildRuleFromEditor();
  $<HTMLPreElement>('rule-json').textContent = typeof rule === 'string'
    ? `（无效：${rule}）`
    : JSON.stringify(rule, null, 2);
}

function saveRuleFromEditor(): void {
  if (!draft) return;
  const rule = buildRuleFromEditor();
  if (typeof rule === 'string') {
    toast(`规则无效：${rule}`, true);
    return;
  }
  const index = draft.siteRules.findIndex((r) => r.id === rule.id);
  if (index >= 0) draft.siteRules[index] = rule;
  else draft.siteRules.push(rule);
  markDirty();
  renderRules();
  $<HTMLDivElement>('rule-editor').classList.add('hidden');
  editingRuleId = null;
  toast('规则已应用到草稿，保存全部设置后生效');
}

function exportRules(): void {
  if (!draft) return;
  const payload = {
    app: 'polypage-site-rules',
    version: 2,
    exportedAt: new Date().toISOString(),
    rules: draft.siteRules,
  };
  const blob = new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = 'polypage-site-rules.json';
  a.click();
  URL.revokeObjectURL(url);
}

async function importRules(file: File): Promise<void> {
  if (!draft) return;
  try {
    const parsed: unknown = JSON.parse(await file.text());
    const rawRules = Array.isArray(parsed)
      ? parsed
      : (parsed as { rules?: unknown[] })?.rules;
    if (!Array.isArray(rawRules)) throw new Error('缺少 rules 数组');
    let added = 0;
    for (const raw of rawRules) {
      const rule = normalizeSiteRule(raw, `rule-import-${Date.now().toString(36)}-${added}`);
      if (!rule) continue;
      if (draft.siteRules.some((r) => r.id === rule.id)) continue;
      draft.siteRules.push(rule);
      added++;
    }
    markDirty();
    renderRules();
    toast(`已导入 ${added} 条规则（保存后生效）`);
  } catch (e) {
    toast(`规则导入失败：${e instanceof Error ? e.message : String(e)}`, true);
  }
}

/* -------------------------------- gateway UI --------------------------------- */

async function checkHostStatus(): Promise<void> {
  const statusEl = $<HTMLElement>('host-status');
  const backendsEl = $<HTMLElement>('host-backends');
  statusEl.className = 'test-result';
  statusEl.textContent = '检测中…';
  backendsEl.textContent = '';
  try {
    const active = draft?.providers.find(p => p.id === draft?.activeProviderId);
    const hostName = active?.type === 'native-host' ? active.hostName : undefined;
    const res = await sendRuntime({ type: 'host-status', hostName });
    const compat = document.getElementById('compat-status');
    if (res.installed) {
      const proto = typeof res.protocol === 'number' ? ` protocol ${res.protocol}` : '';
      if (res.probe === 'backend-error') {
        statusEl.textContent = res.reason ?? '网关已连接，后端能力查询失败';
        statusEl.classList.add('bad');
        if (compat) compat.textContent = statusEl.textContent;
        return;
      }
      if (res.probe === 'stale-protocol') {
        statusEl.textContent = `✓ 网关已连接${res.version ? `（版本 ${res.version}${proto}）` : proto}，协议过旧：视觉/转写不可用`;
        statusEl.classList.add('bad');
      } else {
        statusEl.textContent = `✓ 网关已连接${res.version ? `（版本 ${res.version}${proto}）` : proto}`;
        statusEl.classList.add('ok');
      }
      if (compat) {
        if (res.probe === 'stale-protocol') {
          compat.textContent = '网关协议过旧（需要 protocol ≥ 2），视觉/转写不可用。未探测与协议过旧不是同一件事。';
        } else {
          compat.textContent = res.browser === 'firefox' ? 'Firefox：connectNative ping 成功。' : 'Chromium：connectNative ping 成功。';
        }
      }
    } else {
      statusEl.textContent = `✗ 未检测到网关：${res.reason ?? res.error ?? '未知错误'}`;
      statusEl.classList.add('bad');
      backendsEl.textContent =
        '安装方法：运行 native-host 发布的 PolyPage.Gateway.exe --install（无需管理员），' +
        '开发态的 --allow 会替换已有 Chromium 允许来源；可重复写多个 --allow 保留多个来源。' +
        'Firefox 需 allowed_extensions 含 polypage@skymly.com。';
      if (compat) compat.textContent = res.reason ?? '本地网关未连接，将走 failover。';
    }
  } catch (e) {
    statusEl.textContent = `✗ ${e instanceof Error ? e.message : String(e)}`;
    statusEl.classList.add('bad');
  }
}

async function refreshTmStats(): Promise<void> {
  const el = document.getElementById('tm-stats');
  if (!el) return;
  try {
    const stats = await sendRuntime({ type: 'tm-stats' });
    el.textContent = `当前 ${stats.entries} 条，累计命中 ${stats.hits}，本会话 ${stats.sessionHits}`;
  } catch {
    el.textContent = '无法读取句子记忆统计';
  }
}

async function renderOcrPacks(): Promise<void> {
  const box = document.getElementById('ocr-pack-list');
  if (!box) return;
  let packs: Array<{ id: string; name: string; bytes: number; status: string; received?: number; error?: string; bundled?: boolean }> = [];
  try {
    const res = await sendRuntime({ type: 'ocr-pack-progress' });
    packs = res.packs ?? [];
  } catch {
    box.textContent = '无法读取语言包状态';
    return;
  }
  box.textContent = '';
  for (const pack of packs) {
    const row = document.createElement('div');
    row.className = 'ocr-pack-row';
    const label = document.createElement('div');
    const size = pack.bundled ? '内置' : formatPackMegabytes(pack.bytes);
    label.textContent = `${pack.name} (${pack.id}) · ${size} · ${pack.status}`;
    if (pack.error) label.textContent += ` — ${pack.error}`;
    if (pack.status === 'downloading' && pack.received != null) {
      label.textContent += ` ${pack.received}/${pack.bytes}`;
    }
    row.append(label);
    if (!pack.bundled) {
      const btn = document.createElement('button');
      btn.className = 'btn';
      btn.type = 'button';
      if (pack.status === 'ready') {
        btn.textContent = '删除';
        btn.addEventListener('click', () => {
          btn.disabled = true;
          void sendRuntime({ type: 'ocr-pack-remove', lang: pack.id }).then(res => {
            if (!res.ok) toast(res.error ?? '移除失败', true);
            void renderOcrPacks();
          });
        });
      } else {
        btn.textContent = pack.status === 'error' ? '重试下载' : '下载';
        btn.addEventListener('click', () => {
          const ok = window.confirm(`将下载第三方 OCR 数据（${pack.name}），约 ${formatPackMegabytes(pack.bytes)}。继续？`);
          if (!ok) return;
          btn.disabled = true;
          void sendRuntime({ type: 'ocr-pack-download', lang: pack.id }).then((res) => {
            if (!res.ok) toast(res.error ?? '下载失败', true);
            void renderOcrPacks();
          });
        });
      }
      row.append(btn);
    }
    box.append(row);
  }
}

/* --------------------------------- actions ----------------------------------- */

function shouldUseSelectedProvider(provider: ProviderConfig): boolean {
  return provider.id !== savedActiveProviderId || provider.id !== draft?.activeProviderId;
}

function renderProviderActions(): void {
  const provider = selectedProvider();
  const button = $<HTMLButtonElement>('save-provider');
  const activate = provider && shouldUseSelectedProvider(provider);
  button.disabled = settingsSaving;
  button.textContent = activate ? '保存设置并使用' : '保存设置';
  button.title = activate ? '保存全部设置，并使用所选翻译服务' : '保存全部设置';
}

function validateProviderConnection(provider: ProviderConfig): boolean {
  if (!supportsProviderModelList(provider.type)) return true;
  let message: string;
  if (provider.type === 'opencode-go' && !provider.apiKey) {
    message = '请填写 API Key';
    $('f-apikey').focus();
  } else if (!provider.model.replace(/^opencode-go\//, '').trim()) {
    message = '请选择模型或手动填写模型 ID';
    const picker = $<HTMLSelectElement>('provider-model-select');
    const model = $('f-model');
    if (!model.classList.contains('hidden')) model.focus();
    else if (!picker.disabled) picker.focus();
    else $('provider-model-mode').click();
  } else {
    return true;
  }
  const result = $('test-result');
  result.className = 'test-result provider-result bad';
  result.textContent = message;
  return false;
}

function collectSettings(): Settings | null {
  if (!draft || settingsSaving) return null;
  collectGeneral();
  collectMediaSections();
  if (!collectEditor()) {
    if (!draft.providers.some(invalidGetAuth) && !draft.providers.some(invalidNativeHost)) {
      toast('请修正表单中的错误', true);
    }
    return null;
  }
  if (draft.providers.some(invalidGetAuth)) {
    toast(GET_BODY_AUTH_ERROR, true);
    return null;
  }
  return normalizeSettings({
    ...draft,
    glossary: draft.glossary.filter(g => g.source.trim() !== '' && g.target.trim() !== ''),
  });
}

async function persist(useSelected = false): Promise<boolean> {
  const normalized = collectSettings();
  if (!draft || !normalized) return false;
  const provider = useSelected ? selectedProvider() : null;
  const activate = !!provider && shouldUseSelectedProvider(provider);
  if (provider && (activate || provider.enabled) && !validateProviderConnection(provider)) return false;
  const submittedRevision = editRevision;
  const submittedForm = activate ? cloneSettings(normalized) : normalized;
  if (provider && activate) {
    normalized.activeProviderId = provider.id;
    const current = normalized.providers.find((item) => item.id === provider.id);
    if (current) current.enabled = true;
  }
  settingsSaving = true;
  $<HTMLButtonElement>('save').disabled = true;
  renderProviderActions();
  try {
    let res = await sendRuntime({
      type: 'save-settings',
      settings: normalized,
      ...(loadedSettings ? { baseSettings: loadedSettings } : {}),
    });
    if (res?.error === CONNECTION_CONFLICT && loadedSettings) {
      const latest = await sendRuntime({ type: 'get-full-settings' });
      if (!latest?.settings) throw new Error(CONNECTION_CONFLICT);
      const current = normalizeSettings(latest.settings);
      const confirmed = mergeSettingsDraft(normalized, loadedSettings, current, item =>
        window.confirm(`另一页面也修改了「${item.name}」的连接配置。\n确定要使用本页的整组服务类型、地址、API Key、认证方式和请求头覆盖它吗？取消将保留另一页面的设置，本页草稿不变。`));
      // The background checks this new base again in its storage queue.
      res = await sendRuntime({ type: 'save-settings', settings: confirmed, baseSettings: current });
    }
    if (!res?.ok) {
      toast(`保存失败：${res?.error ?? '未知错误'}`, true);
      return false;
    }
    const saved = res.settings ? normalizeSettings(res.settings) : normalized;
    if (editRevision !== submittedRevision) {
      // Keep even incomplete edits (e.g. half-written JSON) in their controls.
      // The next save compares against the form the user actually submitted,
      // so unseen changes merged by the background do not look like edits.
      loadedSettings = submittedForm;
      savedActiveProviderId = saved.activeProviderId;
      toast('已保存提交时的设置，后续更改尚未保存');
      return true;
    }
    draft = saved;
    loadedSettings = cloneSettings(draft);
  } catch (e) {
    toast(`保存失败：${e instanceof Error ? e.message : String(e)}`, true);
    return false;
  } finally {
    settingsSaving = false;
    $<HTMLButtonElement>('save').disabled = false;
    renderProviderActions();
  }
  savedActiveProviderId = draft.activeProviderId;
  selectedId = draft.providers.some((p) => p.id === selectedId)
    ? selectedId
    : draft.activeProviderId;
  clearDirty();
  renderAll();
  toast(activate && provider ? `已保存并使用 ${provider.name}` : '设置已保存');
  return true;
}

function resetProviderTest(): void {
  providerTestRevision++;
  $<HTMLElement>('test-result').textContent = '';
  $<HTMLButtonElement>('test-provider').disabled = false;
}

async function testProvider(): Promise<void> {
  if (!collectEditor()) return;
  const provider = selectedProvider();
  if (!provider || !validateProviderConnection(provider)) return;
  const revision = ++providerTestRevision;
  const button = $<HTMLButtonElement>('test-provider');
  const resultEl = $<HTMLElement>('test-result');
  button.disabled = true;
  resultEl.className = 'test-result provider-result';
  resultEl.textContent = '测试中…';
  try {
    const res = await sendRuntime({ type: 'test-provider', provider });
    if (revision !== providerTestRevision) return;
    if (res?.ok) {
      const latency = typeof res.latencyMs === 'number' ? `（${res.latencyMs}ms）` : '';
      resultEl.textContent = res.probeOnly ? (res.result ?? '仅检测网关能力') : `✓ 连接成功${latency}，示例译文：${res.result}`;
      resultEl.classList.add('ok');
      await refreshStats();
      renderProviderList();
    } else {
      resultEl.textContent = `✗ ${res?.error ?? '测试失败'}`;
      resultEl.classList.add('bad');
    }
  } catch (e) {
    if (revision !== providerTestRevision) return;
    resultEl.textContent = `✗ ${e instanceof Error ? e.message : String(e)}`;
    resultEl.classList.add('bad');
  } finally {
    if (revision === providerTestRevision) button.disabled = false;
  }
}

async function refreshCacheStats(): Promise<void> {
  try {
    const stats = await sendRuntime({ type: 'get-cache-stats' });
    $<HTMLElement>('cache-count').textContent = `当前缓存 ${stats.entries} 条`;
  } catch {
    $<HTMLElement>('cache-count').textContent = '无法读取缓存统计';
  }
}

let logEntriesCache: { providerId?: string }[] = [];

function renderLogFilter(): void {
  const select = $<HTMLSelectElement>('log-filter');
  select.textContent = '';
  const all = document.createElement('option');
  all.value = '';
  all.textContent = '全部 Provider';
  select.appendChild(all);
  const ids = new Set<string>();
  for (const entry of logEntriesCache) {
    if (entry.providerId) ids.add(entry.providerId);
  }
  for (const id of ids) {
    const provider = draft?.providers.find((p) => p.id === id);
    const opt = document.createElement('option');
    opt.value = id;
    opt.textContent = provider?.name ?? id;
    select.appendChild(opt);
  }
  select.value = logFilterProvider;
  if (select.value !== logFilterProvider) {
    logFilterProvider = '';
    select.value = '';
  }
}

async function refreshErrorLog(): Promise<void> {
  const box = $<HTMLDivElement>('error-log');
  box.textContent = '';
  try {
    const { entries } = await sendRuntime({ type: 'get-error-log' });
    logEntriesCache = entries;
    renderLogFilter();
    const filtered = logFilterProvider
      ? entries.filter((e) => e.providerId === logFilterProvider)
      : entries;
    if (filtered.length === 0) {
      const empty = document.createElement('div');
      empty.className = 'log-empty';
      empty.textContent = logFilterProvider ? '该 Provider 暂无错误记录' : '暂无错误记录';
      box.appendChild(empty);
      return;
    }
    for (const entry of filtered) {
      const time = new Date(entry.ts).toLocaleString();
      const provider = entry.providerId
        ? (draft?.providers.find((p) => p.id === entry.providerId)?.name ?? entry.providerId)
        : '';
      box.appendChild(
        renderErrorLogEntry({
          time,
          kind: entry.kind,
          provider: provider || undefined,
          message: entry.message,
        }),
      );
    }
  } catch {
    box.textContent = '无法读取错误日志';
  }
}

function exportSettings(): void {
  const snapshot = collectSettings();
  if (!snapshot) return;
  const payload = {
    app: 'polypage-web-translator',
    version: snapshot.schemaVersion,
    exportedAt: new Date().toISOString(),
    settings: redactSettings(snapshot),
  };
  const blob = new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = 'polypage-settings.json';
  a.click();
  URL.revokeObjectURL(url);
}

async function importSettings(file: File): Promise<void> {
  try {
    const text = await file.text();
    const parsed: unknown = JSON.parse(text);
    const normalized = validateImportedSettings(parsed);
    if (!normalized) {
      const entries = (parsed as Settings | null)?.providers ?? (parsed as { settings?: Settings } | null)?.settings?.providers;
      let reason = '文件格式无效或缺少必要配置';
      if (Array.isArray(entries) && entries.some(invalidNativeHost)) reason = INVALID_NATIVE_HOST;
      else if (Array.isArray(entries) && entries.some(p => p && invalidGetAuth(p))) reason = GET_BODY_AUTH_ERROR;
      toast('导入失败：' + reason, true);
      return;
    }
    if (!window.confirm('导入将覆盖当前全部设置（不包含句子记忆）；导出备份中的 API Key 和请求头为空时，现有认证信息也会被清除。继续吗？')) {
      return;
    }
    const res = await sendRuntime({ type: 'save-settings', settings: normalized, replaceAll: true });
    if (!res?.ok) {
      toast(`导入失败：${res?.error ?? '无法保存设置'}`, true);
      return;
    }
    draft = res.settings ? normalizeSettings(res.settings) : normalized;
    loadedSettings = cloneSettings(draft);
    savedActiveProviderId = draft.activeProviderId;
    selectedId = draft.activeProviderId;
    clearDirty();
    renderAll();
    toast('配置已导入（旧版本配置会自动迁移；不含 TM 表）');
  } catch {
    toast('导入失败：无法解析 JSON 文件', true);
  }
}

async function renderShortcuts(): Promise<void> {
  const box = $<HTMLDivElement>('shortcut-list');
  box.textContent = '';
  try {
    const commands = await chrome.commands.getAll();
    for (const cmd of commands) {
      box.appendChild(renderShortcutRow(cmd));
    }
  } catch {
    box.textContent = '无法读取快捷键信息';
  }
}

function renderPresets(): void {
  const list = $('provider-preset-list');
  for (const preset of PROVIDER_PRESETS) {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'btn';
    button.textContent = preset.name;
    button.title = preset.description;
    button.addEventListener('click', () => addProviderFromPreset(preset.id));
    list.append(button);
  }
}

/* ---------------------------------- wiring ----------------------------------- */

function renderAll(): void {
  renderGeneral();
  renderMediaSections();
  renderProviderList();
  renderEditor();
  renderFailover();
  renderGlossary();
  renderRules();
  void refreshTmStats();
  void renderOcrPacks();
}

async function init(): Promise<void> {
  try {
    const response = await sendRuntime({ type: 'get-full-settings' }) as { settings?: unknown; error?: string };
    if (
      response?.settings === null ||
      response?.settings === undefined ||
      typeof response.settings !== 'object' ||
      Array.isArray(response.settings)
    ) {
      throw new Error(response?.error ?? '后台未返回设置');
    }
    draft = normalizeSettings(response.settings);
    loadedSettings = cloneSettings(draft);
  } catch (e) {
    blockSettingsEditing(`无法加载设置：${e instanceof Error ? e.message : String(e)}。请重试`);
    return;
  }
  $<HTMLButtonElement>('retry-load').classList.add('hidden');
  savedActiveProviderId = draft.activeProviderId;
  selectedId = draft.activeProviderId;
  renderPresets();
  renderProviderModels = setupProviderModelEditor($, selectedProvider, collectEditor);
  renderOpenCodeGoQuota = setupOpenCodeGoQuota($, selectedProvider);
  await refreshStats();
  renderAll();
  void refreshCacheStats();
  void refreshErrorLog();
  void renderShortcuts();

  $<HTMLButtonElement>('save').addEventListener('click', () => void persist());
  $<HTMLButtonElement>('save-provider').addEventListener('click', () => void persist(true));
  $('add-provider').addEventListener('click', () =>
    setProviderPickerOpen($('provider-presets').classList.contains('hidden')),
  );
  $('provider-presets').addEventListener('keydown', (event) => {
    if (event.key !== 'Escape') return;
    setProviderPickerOpen(false);
    $('add-provider').focus();
  });
  $<HTMLButtonElement>('add-openai').addEventListener('click', () => addProvider('openai-compatible'));
  $<HTMLButtonElement>('add-custom').addEventListener('click', () => addProvider('custom-http'));
  $<HTMLButtonElement>('test-provider').addEventListener('click', () => void testProvider());
  $<HTMLSelectElement>('f-type').addEventListener('change', changeProviderType);
  $<HTMLButtonElement>('failover-add').addEventListener('click', addToFailover);
  $<HTMLButtonElement>('glossary-add').addEventListener('click', addGlossaryEntry);
  $<HTMLButtonElement>('glossary-import').addEventListener('click', importPastedGlossary);
  $<HTMLButtonElement>('rule-add').addEventListener('click', () => openRuleEditor(null));
  $<HTMLButtonElement>('rule-save').addEventListener('click', saveRuleFromEditor);
  $<HTMLButtonElement>('rule-cancel').addEventListener('click', () => {
    $<HTMLDivElement>('rule-editor').classList.add('hidden');
    editingRuleId = null;
  });
  $<HTMLButtonElement>('rule-export').addEventListener('click', exportRules);
  $<HTMLButtonElement>('rule-import').addEventListener('click', () =>
    $<HTMLInputElement>('rule-import-file').click(),
  );
  $<HTMLInputElement>('rule-import-file').addEventListener('change', (e) => {
    const file = (e.target as HTMLInputElement).files?.[0];
    if (file) void importRules(file);
    (e.target as HTMLInputElement).value = '';
  });
  for (const id of ['r-match', 'r-include', 'r-exclude', 'r-minlen', 'r-mode', 'r-viewport', 'r-enabled']) {
    document.getElementById(id)?.addEventListener('input', updateRulePreview);
  }
  $<HTMLButtonElement>('host-check').addEventListener('click', () => void checkHostStatus());
  $<HTMLButtonElement>('tm-clear').addEventListener('click', async () => {
    if (!window.confirm('确定清空句子记忆？此操作不可恢复，且不影响翻译缓存。')) return;
    try {
      const res = await sendRuntime({ type: 'tm-clear' });
      if (!res?.ok) {
        toast('句子记忆清空失败，请重试', true);
        return;
      }
      void refreshTmStats();
      toast('句子记忆已清空');
    } catch (e) {
      toast(`句子记忆清空失败：${e instanceof Error ? e.message : String(e)}`, true);
    }
  });
  $<HTMLButtonElement>('clear-cache').addEventListener('click', async () => {
    try {
      const res = await sendRuntime({ type: 'clear-cache' });
      if (!res?.ok) {
        toast('缓存清空失败，请重试', true);
        return;
      }
      toast('缓存已清空');
      void refreshCacheStats();
    } catch (e) {
      toast(`缓存清空失败：${e instanceof Error ? e.message : String(e)}`, true);
    }
  });
  $<HTMLButtonElement>('refresh-log').addEventListener('click', () => void refreshErrorLog());
  $<HTMLSelectElement>('log-filter').addEventListener('change', (e) => {
    logFilterProvider = (e.target as HTMLSelectElement).value;
    void refreshErrorLog();
  });
  $<HTMLButtonElement>('clear-log').addEventListener('click', async () => {
    try {
      const res = await sendRuntime({ type: 'clear-error-log' });
      if (!res?.ok) {
        toast('错误日志清空失败，请重试', true);
        return;
      }
      void refreshErrorLog();
    } catch (e) {
      toast(`错误日志清空失败：${e instanceof Error ? e.message : String(e)}`, true);
    }
  });
  $<HTMLButtonElement>('export').addEventListener('click', exportSettings);
  $<HTMLButtonElement>('import').addEventListener('click', () => $<HTMLInputElement>('import-file').click());
  $<HTMLInputElement>('import-file').addEventListener('change', (e) => {
    const file = (e.target as HTMLInputElement).files?.[0];
    if (file) void importSettings(file);
    (e.target as HTMLInputElement).value = '';
  });

  /* 3.0 wiring: media sections + feedback log. */
  $<HTMLSelectElement>('img-engine').addEventListener('change', renderOcrDisclosure);
  $<HTMLInputElement>('pdf-autoopen').addEventListener('change', (e) => {
    void onAutoOpenChange((e.target as HTMLInputElement).checked);
  });
  $<HTMLButtonElement>('feedback-refresh').addEventListener('click', () => void renderFeedbackLog());
  $<HTMLButtonElement>('feedback-export-csv').addEventListener('click', () => void exportFeedback('csv'));
  $<HTMLButtonElement>('feedback-export-json').addEventListener('click', () => void exportFeedback('json'));
  $<HTMLButtonElement>('feedback-clear').addEventListener('click', async () => {
    try {
      const res = await sendRuntime({ type: 'clear-feedback-log' });
      if (!res?.ok) {
        toast('反馈日志清空失败，请重试', true);
        return;
      }
      void renderFeedbackLog();
      toast('反馈日志已清空');
    } catch (e) {
      toast(`反馈日志清空失败：${e instanceof Error ? e.message : String(e)}`, true);
    }
  });
  void renderFeedbackLog();

  // Any field edit marks the draft dirty.
  document.querySelector('.content')?.addEventListener('input', markDirty);
  document.querySelector('.content')?.addEventListener('change', markDirty);
  $('f-baseurl').addEventListener('input', refreshEndpointHints);
  $('f-apikey').addEventListener('input', refreshEndpointHints);
  $('f-model').addEventListener('input', () => refreshModelMigrationHint());
  for (const id of ['f-baseurl', 'f-apikey', 'f-model', 'f-thinking-level']) {
    $(id).addEventListener('input', resetProviderTest);
  }
}

void init();
