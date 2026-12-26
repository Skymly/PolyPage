/**
 * Popup UI (spec §10.3), evolved for 2.0:
 *  - six display modes (adds inline, spec 2.0 §7.2);
 *  - multi-frame aggregated state (spec 2.0 §6.2);
 *  - failover actual-provider hint (spec 2.0 §5.6);
 *  - selection-translate toggle (spec 2.0 §7.1);
 *  - bilingual export HTML/Markdown (spec 2.0 §7.5).
 */
import { MEDIA_COMMAND_FRAME_ID, sendRuntime, sendTabCommand } from '../messaging/messages';
import type { ExportEntry } from '../messaging/messages';
import type { DisplayMode, FrameStateEntry, PageState, SettingsSummary } from '../shared/types';
import { renderModeItem } from './modeDom';
import { looksLikePdf, pdfEntryVisible } from './pdfEntry';

const MODE_META: Record<DisplayMode, { name: string; desc: string }> = {
  original: { name: '原文', desc: '显示原始内容' },
  translated: { name: '译文', desc: '正文替换为译文' },
  translated_hover_original: { name: '译文 + 悬停原文', desc: '悬停段落查看原文' },
  original_hover_translated: { name: '原文 + 悬停译文', desc: '悬停段落查看译文' },
  bilingual: { name: '双语对照', desc: '原文下方插入译文' },
  inline: { name: '段内对照', desc: '句内内联显示译文' },
};

const $ = <T extends HTMLElement>(id: string): T => {
  const el = document.getElementById(id);
  if (!el) throw new Error(`missing element #${id}`);
  return el as T;
};

let activeTabId: number | null = null;
let subtitleFrameId: number | null = null;
let srtFrameId = MEDIA_COMMAND_FRAME_ID;
let asrFrameId = MEDIA_COMMAND_FRAME_ID;

async function resolveActiveTab(): Promise<void> {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  activeTabId = tab?.id ?? null;
}

interface Aggregated {
  state: PageState | null;
  frames: FrameStateEntry[];
  reachable: boolean;
}

/** Merge per-frame states; top frame drives mode/blacklist. */
function aggregate(frames: FrameStateEntry[]): PageState | null {
  if (frames.length === 0) return null;
  const top = frames.find((f) => f.state.isTopFrame) ?? frames[0];
  const merged: PageState = { ...top.state, frameUrl: undefined };
  if (frames.length > 1) {
    merged.total = 0;
    merged.translated = 0;
    merged.pending = 0;
    merged.failed = 0;
    for (const f of frames) {
      merged.total += f.state.total;
      merged.translated += f.state.translated;
      merged.pending += f.state.pending;
      merged.failed += f.state.failed;
      merged.active = merged.active || f.state.active;
      merged.mode = merged.mode ?? f.state.mode;
      merged.lastError = merged.lastError ?? f.state.lastError;
      merged.actualProvider = merged.actualProvider ?? f.state.actualProvider;
      merged.inlineDowngraded = merged.inlineDowngraded || f.state.inlineDowngraded;
      merged.viewportOnly = merged.viewportOnly || f.state.viewportOnly;
    }
  }
  return merged;
}

async function fetchAggregated(): Promise<Aggregated> {
  const tabId = activeTabId;
  if (tabId === null) return { state: null, frames: [], reachable: false };
  // Reports discover frame IDs. Only live replies can describe a dynamic player.
  const reports = await sendRuntime({ type: 'get-frame-states', tabId }).catch(() => null);
  const ids = new Set([MEDIA_COMMAND_FRAME_ID, ...(reports?.frames ?? []).map(f => f.frameId)]);
  const live = await Promise.all([...ids].map(async frameId => {
    const state = await sendTabCommand(tabId, { type: 'wt:get-state' }, { frameId }).catch(() => null);
    return state && typeof state.active === 'boolean' ? { frameId, state } : null;
  }));
  const frames = live.filter((entry): entry is FrameStateEntry => entry !== null);
  return { state: aggregate(frames), frames, reachable: frames.length > 0 };
}

const notices = new Map<string, string>();
function notice(key: string, text?: string): void {
  if (text) notices.set(key, text);
  else notices.delete(key);
  const box = $('info-error');
  box.textContent = [...new Set(notices.values())].join('；');
  box.classList.toggle('hidden', notices.size === 0);
  $('dismiss-notice').classList.toggle('hidden', ![...notices.keys()].some(k => k !== 'page'));
}

function renderAggregated(agg: Aggregated): void {
  const pill = $<HTMLSpanElement>('status-pill');
  const unsupported = $<HTMLDivElement>('unsupported');
  const blacklisted = $<HTMLDivElement>('blacklisted');
  const main = $<HTMLElement>('main');
  const state = agg.state;

  unsupported.classList.toggle('hidden', agg.reachable);
  blacklisted.classList.toggle('hidden', !(state?.blacklisted ?? false));
  main.style.opacity = agg.reachable && !state?.blacklisted ? '1' : '0.45';

  if (!state) {
    pill.textContent = '不可用';
    pill.className = 'pill';
  } else if (state.blacklisted) {
    pill.textContent = '黑名单';
    pill.className = 'pill';
  } else if (!state.active) {
    pill.textContent = '未翻译';
    pill.className = 'pill pill-idle';
  } else if (state.pending > 0) {
    pill.textContent = '翻译中…';
    pill.className = 'pill pill-working';
  } else if (state.failed > 0) {
    pill.textContent = state.translated > 0 ? '部分失败' : '翻译失败';
    pill.className = 'pill pill-error';
  } else {
    pill.textContent = '已翻译';
    pill.className = 'pill pill-active';
  }

  renderMediaRow(state, agg.frames);
  notice('page', state?.lastError ? `最近错误：${state.lastError}` : undefined);
  if (!state) return;

  $<HTMLElement>('info-progress').textContent = state.active
    ? `${state.translated}/${state.total}${state.pending > 0 ? `（进行中 ${state.pending}）` : ''}${state.failed > 0 ? `，失败 ${state.failed}` : ''}`
    : `共识别 ${state.total} 个段落`;

  const framesRow = $<HTMLDivElement>('row-frames');
  if (agg.frames.length > 1) {
    framesRow.classList.remove('hidden');
    $<HTMLElement>('info-frames').textContent = `${agg.frames.length} 个 frame`;
  } else {
    framesRow.classList.add('hidden');
  }

  const actualRow = $<HTMLDivElement>('row-actual');
  if (state.actualProvider) {
    actualRow.classList.remove('hidden');
    $<HTMLElement>('info-actual').textContent = state.actualProvider;
  } else {
    actualRow.classList.add('hidden');
  }

  const hints: string[] = [];
  if (state.viewportOnly) hints.push('已降级为仅视口翻译（页面条目过多）');
  if (state.inlineDowngraded) hints.push('部分段落超出段内对照预算，已降级为段落双语');
  if (state.autoSkipped) hints.push('页面语言与目标语言相同，已跳过自动翻译');
  const hintBox = $<HTMLDivElement>('info-hints');
  if (hints.length > 0) {
    hintBox.textContent = hints.join('；');
    hintBox.classList.remove('hidden');
  } else {
    hintBox.classList.add('hidden');
  }

  // Sync mode selection.
  document.querySelectorAll<HTMLInputElement>('input[name="mode"]').forEach((input) => {
    input.checked = input.value === (state.mode ?? 'original');
    input.closest('.mode-item')?.classList.toggle('selected', input.checked);
  });
}

function buildModeList(): void {
  const list = $<HTMLDivElement>('mode-list');
  const order: DisplayMode[] = [
    'bilingual',
    'inline',
    'translated',
    'translated_hover_original',
    'original_hover_translated',
    'original',
  ];
  for (const mode of order) {
    const label = renderModeItem(mode, MODE_META[mode]);
    label.querySelector('input')!.addEventListener('change', () => {
      void applyMode(mode);
    });
    list.appendChild(label);
  }
}

async function applyMode(mode: DisplayMode): Promise<void> {
  if (activeTabId === null) return;
  try {
    await sendTabCommand(activeTabId, { type: 'wt:set-mode', mode });
  } catch {
    /* content unreachable; refresh() will reflect it */
  }
  await refresh();
}

async function command(type: 'wt:translate' | 'wt:restore' | 'wt:retry-failed' | 'wt:rescan'): Promise<void> {
  if (activeTabId === null) return;
  try {
    await sendTabCommand(activeTabId, { type });
  } catch {
    /* content unreachable; refresh() will reflect it */
  }
  // Give the content script a moment to start before polling state.
  setTimeout(() => void refresh(), 250);
}

let refreshId = 0;
async function refresh(): Promise<void> {
  const id = ++refreshId;
  const agg = await fetchAggregated();
  if (id === refreshId) renderAggregated(agg);
}

async function loadSummary(): Promise<void> {
  try {
    const summary = await sendRuntime({ type: 'get-settings-summary' });
    lastSummary = {
      asrEnabled: summary.asrEnabled,
      asrSupported: summary.asrSupported,
      subtitlesEnabled: summary.subtitlesEnabled,
      pdfViewerEnabled: summary.pdfViewerEnabled,
    };
    $<HTMLElement>('info-provider').textContent = summary.providerConfigured
      ? summary.providerName
      : `${summary.providerName}（未配置）`;
    $<HTMLElement>('info-target').textContent = summary.targetLanguage;
    const toggle = $<HTMLInputElement>('toggle-selection');
    toggle.checked = summary.selectionTranslate !== 'off';
    notice('settings', summary.providerConfigured ? undefined : '尚未配置翻译服务，请先打开设置填写 API。');
  } catch {
    // background not ready yet; state polling will still work
  }
}

async function toggleSelectionTranslate(enabled: boolean): Promise<void> {
  try {
    await sendRuntime({ type: 'set-selection-translate', enabled });
  } catch {
    /* background unavailable */
  }
}

/* --------------------------------- export ----------------------------------- */

function buildHtmlExport(title: string, entries: ExportEntry[]): string {
  const rows = entries
    .map((e) => {
      const tag = ['h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'p', 'li', 'blockquote'].includes(e.tag)
        ? e.tag
        : 'p';
      const translation = e.translated ?? '（未翻译）';
      const escapedOriginal = escapeHtml(e.original);
      const escapedTranslation = escapeHtml(translation);
      return `<${tag}>${escapedOriginal}</${tag}>\n<div class="wt-export-dst">${escapedTranslation}</div>`;
    })
    .join('\n');
  return `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><title>${escapeHtml(title)} — 双语导出</title>
<style>
body{font-family:system-ui,sans-serif;max-width:820px;margin:32px auto;padding:0 16px;line-height:1.7;}
.wt-export-dst{margin:-0.4em 0 1.2em;padding:0.15em 0.6em;border-left:3px solid #4f46e5;color:#3b3f51;background:#eef0ff;font-size:0.95em;white-space:pre-wrap;}
</style></head><body>
<h1>${escapeHtml(title)}</h1>
${rows}
</body></html>`;
}

function buildMarkdownExport(title: string, entries: ExportEntry[]): string {
  const lines = [`# ${title}`, ''];
  for (const e of entries) {
    lines.push(e.original);
    const translation = e.translated ?? '（未翻译）';
    for (const part of translation.split('\n')) lines.push(`> ${part}`);
    lines.push('');
  }
  return lines.join('\n');
}

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function download(filename: string, content: string, mime: string): void {
  const blob = new Blob([content], { type: mime });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  a.click();
  URL.revokeObjectURL(url);
}

async function exportAs(format: 'html' | 'md'): Promise<void> {
  try {
    const res = await sendRuntime({ type: 'get-export-payload' });
    if (!res?.ok || !res.entries) {
      throw new Error(res?.error ?? '无法导出：页面未翻译或内容脚本不可用');
    }
    const title = res.title ?? 'page';
    const safeTitle = title.replace(/[\\/:*?"<>|]/g, '_').slice(0, 60) || 'page';
    if (format === 'html') {
      download(`${safeTitle}.bilingual.html`, buildHtmlExport(title, res.entries), 'text/html;charset=utf-8');
    } else {
      download(`${safeTitle}.bilingual.md`, buildMarkdownExport(title, res.entries), 'text/markdown;charset=utf-8');
    }
    notice('export');
  } catch (e) {
    notice('export', e instanceof Error ? e.message : String(e));
  }
}

/* ------------------------------ 3.0 media entries ----------------------------- */

let activeTabUrl = '';

/** Show PDF reader / subtitle entries based on the current tab + page state. */
let lastSummary: Pick<SettingsSummary, 'asrEnabled' | 'asrSupported' | 'subtitlesEnabled' | 'pdfViewerEnabled'> | null = null;

function canTranslateSubtitles(state: PageState): boolean {
  return !!lastSummary?.subtitlesEnabled && !state.blacklisted &&
    (state.subtitles === 'on' || state.subtitles === 'off' ||
    (state.subtitleVideos ?? 0) > 0);
}

function frameLabel(frameId: number): string {
  return frameId === MEDIA_COMMAND_FRAME_ID ? '主页面' : '子帧 ' + frameId;
}

function renderMediaRow(state: PageState | null, frames: FrameStateEntry[]): void {
  const pdfBtn = $<HTMLButtonElement>('btn-open-pdf');
  const subBtn = $<HTMLButtonElement>('btn-toggle-subtitles');
  const asrBtn = $<HTMLButtonElement>('btn-transcribe');
  const hint = $<HTMLDivElement>('media-hint');

  const readerEnabled = lastSummary?.pdfViewerEnabled ?? false;
  const pdfVisible = pdfEntryVisible(activeTabUrl, readerEnabled);
  pdfBtn.classList.toggle('hidden', !pdfVisible);
  const localPdf = $<HTMLAnchorElement>('open-local-pdf');
  localPdf.classList.toggle('hidden', !readerEnabled);

  const recent = frames.filter(f => !f.state.blacklisted).sort((a,b) =>
    (b.state.mediaInteraction ?? 0) - (a.state.mediaInteraction ?? 0) || a.frameId - b.frameId);
  const candidates = recent.filter(f => canTranslateSubtitles(f.state));
  const subtitleFrame = candidates.find(f => f.state.subtitles === 'on') ?? candidates[0];
  subtitleFrameId = subtitleFrame?.frameId ?? null;
  const subtitleVideos = subtitleFrame?.state.subtitleVideos ?? 0;
  const subtitlesOn = subtitleFrame?.state.subtitles === 'on';
  const exportFrame = recent.find(f => f.state.exportSource || f.state.subtitles === 'on' || f.state.asrWindow);
  srtFrameId = exportFrame?.frameId ?? MEDIA_COMMAND_FRAME_ID;
  $('btn-export-srt').classList.toggle('hidden', !exportFrame);
  subBtn.classList.toggle('hidden', !subtitleFrame);
  if (subtitleFrame) {
    subBtn.textContent = subtitlesOn ? '关闭字幕翻译' : '字幕翻译';
  }
  const asrFrame = recent.find(f => f.state.asrActive) ?? recent.find(f => f.state.captionlessMedia);
  asrFrameId = asrFrame?.frameId ?? MEDIA_COMMAND_FRAME_ID;
  const media = asrFrame?.state;
  const captionless = media?.captionlessMedia ?? 0;
  const showAsr = !!media?.asrActive || ((lastSummary?.asrEnabled ?? true) && captionless > 0);
  asrBtn.classList.toggle('hidden', !showAsr);
  asrBtn.disabled = !media?.asrActive && !(lastSummary?.asrSupported ?? false);
  asrBtn.title = lastSummary?.asrSupported ? '从当前播放位置转写并翻译' : '当前翻译服务不支持转写';
  asrBtn.textContent = media?.asrActive ? '关闭转写字幕' : '转写并翻译';
  const replay = $('btn-replay-asr');
  replay.classList.toggle('hidden', !media?.asrWindow);
  if (media?.asrWindow) {
    replay.textContent = `回放转写字幕（${Math.floor(media.asrWindow.start)}–${Math.ceil(media.asrWindow.end)} 秒）`;
  }

  if (state?.pageLanguage) {
    const row = $<HTMLDivElement>('row-language');
    row.classList.remove('hidden');
    $<HTMLElement>('info-language').textContent = state.pageLanguage;
  }

  const hints: string[] = [];
  if (!looksLikePdf(activeTabUrl) && !subtitleFrame && !showAsr) {
    hint.classList.add('hidden');
  } else {
    if (looksLikePdf(activeTabUrl) && pdfVisible) hints.push('检测到 PDF：可用双语阅读器逐页翻译');
    else if (looksLikePdf(activeTabUrl)) hints.push('PDF 双语阅读器已在设置中关闭');
    if (subtitleFrame) hints.push(`字幕 · ${frameLabel(subtitleFrame.frameId)}（${subtitleVideos} 个带字幕的视频）`);
    if (showAsr) {
      hints.push(`转写 · ${frameLabel(asrFrameId)}（${captionless} 个无字幕媒体）`);
      const stage = media?.asrTranslationStatus;
      if (stage === 'pending') hints.push('转写或翻译中…');
      if (stage === 'partial' || stage === 'failed' || stage === 'recognition-only') {
        hints.push((stage === 'partial' ? '部分字幕翻译失败' : '字幕翻译失败') + '，已保留原文');
        if (media?.asrTranslationError) hints.push(media.asrTranslationError);
      }
    }
    if (exportFrame) hints.push(`导出 · ${frameLabel(srtFrameId)} ${exportFrame.state.exportSource ?? ''}`);
    hint.textContent = hints.join('；');
    hint.classList.toggle('hidden', hints.length === 0);
  }
}

async function detectPdfTab(): Promise<void> {
  try {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    activeTabUrl = tab?.url ?? '';
  } catch {
    activeTabUrl = '';
  }
}

/* ---------------------------------- main ------------------------------------- */

async function main(): Promise<void> {
  $('version').textContent = `v${chrome.runtime.getManifest().version}`;
  await loadSummary();
  buildModeList();
  await resolveActiveTab();
  await detectPdfTab();
  await refresh();

  $('dismiss-notice').addEventListener('click', () => {
    for (const key of notices.keys()) if (key !== 'page') notice(key);
  });
  $<HTMLButtonElement>('btn-open-pdf').addEventListener('click', () => {
    void sendRuntime({ type: 'pdf-open', url: activeTabUrl }).then((res) => {
      notice('pdf', res.ok ? undefined : res.error ?? '无法打开 PDF 阅读器');
    }).catch(() => {
      notice('pdf', '无法打开 PDF 阅读器，请稍后重试。');
    });
  });
  $<HTMLButtonElement>('btn-toggle-subtitles').addEventListener('click', () => {
    if (activeTabId === null || subtitleFrameId === null) return;
    void sendTabCommand(activeTabId, { type: 'wt:toggle-subtitles' }, { frameId: subtitleFrameId })
      .then(() => setTimeout(() => void refresh(), 250))
      .catch(() => undefined);
  });
  $('btn-export-srt').addEventListener('click', async () => {
    if (activeTabId === null) return;
    const status = $('srt-status');
    try {
      const frameId = srtFrameId;
      const { srt, title, source } = await sendTabCommand(activeTabId, { type: 'wt:export-srt' }, { frameId });
      if (!srt) {
        status.textContent = '请先播放一条字幕并等待译文，再导出。';
        return;
      }
      const filename = (title || 'video').replace(/[\\/:*?"<>|]/g, '_').slice(0, 60);
      download(`${filename}.bilingual.srt`, srt, 'application/x-subrip;charset=utf-8');
      status.textContent = `已导出当前媒体已译字幕（${frameLabel(frameId)} ${source ?? ''}）`;
    } catch {
      status.textContent = '无法读取当前字幕，请重新打开播放器后重试。';
    }
  });
  let mediaCommandId = 0;
  async function mediaCommand(type: 'wt:transcribe-media' | 'wt:replay-asr'): Promise<void> {
    if (activeTabId === null) return;
    const id = ++mediaCommandId;
    try {
      const result = await sendTabCommand(activeTabId, { type }, { frameId: asrFrameId });
      if (id !== mediaCommandId) return;
      notice('media', !result?.ok ? result?.error ?? '无法开始转写，请重试'
        : result.skipped ? '选中的媒体已有字幕，请使用字幕翻译或点击其他播放器' : undefined);
    } catch (error) {
      if (id === mediaCommandId) notice('media', error instanceof Error ? error.message : String(error));
    }
    void refresh();
  }
  $('btn-transcribe').addEventListener('click', () => void mediaCommand('wt:transcribe-media'));
  $('btn-replay-asr').addEventListener('click', () => void mediaCommand('wt:replay-asr'));

  $<HTMLButtonElement>('btn-translate').addEventListener('click', () => void command('wt:translate'));
  $<HTMLButtonElement>('btn-restore').addEventListener('click', () => void command('wt:restore'));
  $<HTMLButtonElement>('btn-retry').addEventListener('click', () => void command('wt:retry-failed'));
  $<HTMLButtonElement>('btn-rescan').addEventListener('click', () => void command('wt:rescan'));
  $<HTMLButtonElement>('btn-export-html').addEventListener('click', () => void exportAs('html'));
  $<HTMLButtonElement>('btn-export-md').addEventListener('click', () => void exportAs('md'));
  $<HTMLInputElement>('toggle-selection').addEventListener('change', (e) => {
    void toggleSelectionTranslate((e.target as HTMLInputElement).checked);
  });
  $<HTMLAnchorElement>('open-options').addEventListener('click', (e) => {
    e.preventDefault();
    chrome.runtime.openOptionsPage();
  });

  setInterval(() => void refresh(), 1200);
}

void main();
