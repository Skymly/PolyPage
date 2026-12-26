/**
 * Translation pipeline — the one module that turns source text into 译文.
 *
 * Callers (webpage, PDF, selection, cue, stream, OCR two-step) share cache,
 * sentence TM, output hygiene, Provider failover, stats, and the concurrency
 * cap. `immediate` only skips the 80ms merge window. Streaming deltas are
 * progress, not 译文.
 */
import { BATCH_WINDOW_MS, MAX_CONCURRENT_REQUESTS } from '../shared/constants';
import { createThinkDeltaFilter, persistSanitizedOutput, sanitizeOptionsFromSettings, sanitizeTranslation } from '../shared/sanitize';
import type { DocumentContext, ErrorKind, GlossaryEntry, ProviderConfig, Settings, TranslateResults } from '../shared/types';
import { boundedDocumentContext, glossaryFits, matchedTerms } from '../shared/documentContext';
import { hashText } from '../shared/utils';
import {
  ProviderError,
  providerSupportsStreaming,
  toProviderError,
} from '../providers/provider';
import type { TranslationProvider } from '../providers/provider';
import { cacheFingerprint, type TranslationCache } from '../storage/cache';
import { TranslationMemory, tmLangPair } from '../storage/tm';
import {
  buildContext,
  buildFailoverChain,
  failoverEligible,
  isProviderConfigured,
} from './context';
import { providerBatchBudget } from '../providers/batch-limits';
import type { TranslationContext } from '../providers/provider';

export interface PipelineItem {
  text: string;
  /** A reply uses automatic source detection and the user's writing language. */
  draft?: boolean;
  /** Participates in the translation cache key; never sent to a Provider or TM. */
  cacheScope?: string;
  key?: string;
  domain?: string;
  pageLanguage?: string | null;
  documentContext?: DocumentContext;
  tabId?: number;
  frameId?: number;
}

/** Cache identity = optional scope prefix + body. Provider / TM see `text` only. */
export function cacheLookupText(item: { text: string; cacheScope?: string }): string {
  return item.cacheScope ? `${item.cacheScope}${item.text}` : item.text;
}

export interface TranslateOptions {
  /** A prior operation (e.g. local OCR) already established the destinations. */
  acceptSettings?: (settings: Settings) => boolean;
  /** Skip the 80ms merge window. Does not skip cache / TM / sanitize / failover / stats. */
  immediate?: boolean;
  /** Progress only. Not 译文; not written to cache or TM. */
  onDelta?: (key: string, delta: string) => void;
  /** Extra abort (stream port disconnect). Does not join the tab cancel set. */
  signal?: AbortSignal;
}

export interface PipelineDeps {
  getSettings: (force?: boolean) => Promise<Settings>;
  cache: TranslationCache;
  tm: TranslationMemory;
  createProvider: (config: ProviderConfig) => TranslationProvider;
  recordStat?: (providerId: string, ok: boolean, latencyMs: number, error?: string) => void;
  logError?: (where: string, kind: ErrorKind, message: string, providerId?: string) => Promise<void> | void;
  onTmHit?: () => void;
  recordInflight?: (
    tabId: number | undefined,
    frameId: number | undefined,
    items: Array<{ key: string; text: string }>,
  ) => Promise<string[] | void> | void;
  completeTasks?: (
    tabId: number | undefined,
    keys: string[],
    frameId: number | undefined,
    recordIds: string[],
  ) => Promise<void> | void;
}

function applyOutputSanitize(
  text: string,
  settings: Settings,
): { ok: true; text: string } | { ok: false } {
  const result = sanitizeTranslation(text, sanitizeOptionsFromSettings(settings));
  return result.ok ? { ok: true, text: result.text } : { ok: false };
}

interface ItemResult {
  translated?: string;
  error?: { kind: ErrorKind; message: string };
  actualProviderId?: string;
  actualProviderName?: string;
}

// Only for the lifetime of an in-flight stream. Never include provider
// configuration in cache or TM keys, diagnostics, or extension messages.
function streamSettingsKey(settings: Settings): string {
  return JSON.stringify([settings.providers, settings.failoverChain, settings.defaultSourceLanguage,
    settings.defaultTargetLanguage, settings.draftTargetLanguage, settings.languageDetection,
    settings.glossary, settings.glossaryVersion, sanitizeOptionsFromSettings(settings)]);
}

interface QueueItem {
  owner: WorkOwner;
  acceptSettings?: TranslateOptions['acceptSettings'];
  draft?: boolean;
  recordId?: string;
  requestId: number;
  resultKey: string;
  providerId: string;
  text: string;
  cacheScope?: string;
  key: string;
  domain?: string;
  pageLanguage?: string | null;
  documentContext?: DocumentContext;
  /** Hash of the document labels, site and glossary. Used only for local reuse. */
  contextKey: string;
  streamSettings?: string;
  tabId?: number;
  frameId?: number;
  frame?: FrameWork;
  stream: boolean;
  subscribers?: StreamSubscribers;
  signal?: AbortSignal;
  onDelta?: (delta: string) => void;
  resolve: (r: ItemResult) => void;
}

interface FrameWork {
  tabId: number;
  cancelled: boolean;
  refs: number;
}

const aborted = (): ItemResult => ({ error: { kind: 'aborted', message: '请求已取消' } });
const settingsChanged = (): ItemResult => ({ error: { kind: 'config', message: '翻译设置已变更，请确认服务后重试' } });
const cancelled = (item: QueueItem): boolean => !!(item.frame?.cancelled || item.signal?.aborted);

/** Each port owns its own result and disconnect listener. Only the shared
 * controller reaches the provider, so one disconnect cannot cancel siblings. */
class StreamSubscribers {
  readonly controller = new AbortController();
  private readonly listeners = new Set<{ delta: (piece: string) => void; finish: (result: ItemResult) => void }>();

  add(delta: (piece: string) => void, resolve: (result: ItemResult) => void, signal?: AbortSignal): void {
    const listener = { delta, finish: (result: ItemResult) => {
      signal?.removeEventListener('abort', leave);
      this.listeners.delete(listener);
      resolve(result);
    } };
    const leave = () => {
      listener.finish(aborted());
      if (!this.listeners.size) this.controller.abort();
    };
    this.listeners.add(listener);
    signal?.addEventListener('abort', leave, { once: true });
  }

  emit(piece: string): void {
    for (const listener of this.listeners) listener.delta(piece);
  }

  finish(result: ItemResult): void {
    for (const listener of this.listeners) listener.finish(result);
  }
}

interface InflightRequest {
  controller: AbortController;
  frameId?: number;
  owner: WorkOwner;
}

type WorkOwner = 'page' | 'selection' | 'cue' | 'draft';

// These identifiers are assigned by the page, viewer, selection and cue
// adapters. Draft indices can overlap with document keys.
function workOwner(item: PipelineItem): WorkOwner {
  if (item.draft) return 'draft';
  if (item.key === 'selection') return 'selection';
  return item.key ? 'page' : 'cue';
}

function frameCancellationKey(tabId: number, frameId?: number, owner: WorkOwner = 'page'): string {
  return `${owner}:${tabId}:${frameId ?? 0}`;
}

/** Split a pending batch according to the provider that will actually receive it. */
interface BatchPlan {
  batches: QueueItem[][];
  rejected: Array<{ item: QueueItem; reason: string }>;
}

function splitBatchForProvider(
  settings: Settings,
  provider: ProviderConfig,
  items: QueueItem[],
  requestLanguages?: Pick<TranslationContext, 'sourceLanguage' | 'targetLanguage'>,
): BatchPlan {
  const batches: QueueItem[][] = [];
  const rejected: Array<{ item: QueueItem; reason: string }> = [];
  let batch: QueueItem[] = [];
  let batchTerms = new Set<GlossaryEntry>();
  const fits = (
    candidate: QueueItem[],
    terms: Iterable<GlossaryEntry>,
  ): { ok: true } | { ok: false; reason: string } => {
    if (!glossaryFits([...terms])) {
      return { ok: false, reason: '匹配的术语表超过单次请求上限' };
    }
    const context = itemContext(
      settings,
      provider,
      candidate[0],
      candidate.map((item) => item.text),
      requestLanguages,
    );
    const budget = providerBatchBudget(provider, candidate.map((item) => item.text), context);
    return budget.ok ? { ok: true } : { ok: false, reason: budget.reason ?? '请求超过服务上限' };
  };
  for (const item of items) {
    const terms = matchedTerms(settings.glossary, [item.text]);
    const combined = new Set([...batchTerms, ...terms]);
    const solo = fits([item], terms);
    if (!solo.ok) {
      if (batch.length > 0) batches.push(batch);
      batch = [];
      batchTerms = new Set();
      rejected.push({ item, reason: solo.reason });
      continue;
    }
    const candidate = [...batch, item];
    const combinedFit = fits(candidate, combined);
    if (batch.length > 0 && !combinedFit.ok) {
      batches.push(batch);
      batch = [item];
      batchTerms = new Set(terms);
    } else {
      batch = candidate;
      batchTerms = combined;
    }
  }
  if (batch.length > 0) batches.push(batch);
  return { batches, rejected };
}

function reuseIdentity(settings: Settings, provider: ProviderConfig, item: QueueItem) {
  // Successful backups are cached under the primary. Invalidate that entry if
  // the configured backup route changes, including for context-free subtitles.
  const backups = buildFailoverChain(settings, provider.id).map(id => {
    const config = settings.providers.find(p => p.id === id)!;
    return [id, cacheFingerprint(config)];
  });
  let fingerprint = cacheFingerprint(provider);
  if (backups.length) fingerprint += ':' + hashText(JSON.stringify(backups));
  if (item.contextKey) fingerprint += ':' + item.contextKey;
  return { fingerprint, tmScope: provider.id + ':' + fingerprint };
}

function itemContext(
  settings: Settings,
  provider: ProviderConfig,
  item: QueueItem,
  texts: string[],
  requestLanguages?: Pick<TranslationContext, 'sourceLanguage' | 'targetLanguage'>,
): TranslationContext {
  const ctx = buildContext(settings, provider, item.domain, item.pageLanguage, item.documentContext, texts);
  const draftContext = item.draft
    ? { ...ctx, sourceLanguage: 'auto', targetLanguage: settings.draftTargetLanguage }
    : ctx;
  return requestLanguages
    ? {
        ...draftContext,
        sourceLanguage: requestLanguages.sourceLanguage,
        targetLanguage: requestLanguages.targetLanguage,
      }
    : draftContext;
}

export class TranslationPipeline {
  private readonly queue: QueueItem[] = [];
  private flushTimer: ReturnType<typeof setTimeout> | null = null;
  private readonly jobs: Array<() => Promise<void>> = [];
  private running = 0;
  private readonly streams = new Set<QueueItem>();
  private requestSeq = 0;
  private readonly inflightByTab = new Map<number, Set<InflightRequest>>();
  private readonly frames = new Map<string, FrameWork>();

  constructor(private readonly deps: PipelineDeps) {}

  cancelTab(tabId: number): void {
    for (const [key, frame] of this.frames) {
      if (frame.tabId !== tabId) continue;
      frame.cancelled = true;
      this.frames.delete(key);
    }
    const set = this.inflightByTab.get(tabId);
    if (set) {
      this.inflightByTab.delete(tabId);
      for (const request of set) {
        try {
          request.controller.abort();
        } catch {
          /* ignore */
        }
      }
    }
    const kept: QueueItem[] = [];
    for (const item of this.queue) {
      if (item.tabId === tabId) {
        item.resolve({ error: { kind: 'aborted', message: '请求已取消' } });
      } else {
        kept.push(item);
      }
    }
    this.queue.length = 0;
    this.queue.push(...kept);
  }

  /** A document mode change cancels only page work. Navigation uses cancelTab. */
  cancelFrame(tabId: number, frameId?: number): void {
    const key = frameCancellationKey(tabId, frameId);
    const frame = this.frames.get(key);
    if (frame) frame.cancelled = true;
    this.frames.delete(key);
    const set = this.inflightByTab.get(tabId);
    if (set) {
      for (const request of set) {
        if (request.owner !== 'page' || (request.frameId ?? 0) !== (frameId ?? 0)) continue;
        try {
          request.controller.abort();
        } catch {
          /* ignore */
        }
      }
    }
    const kept: QueueItem[] = [];
    for (const item of this.queue) {
      if (
        item.owner === 'page' && item.tabId === tabId &&
        (item.frameId ?? 0) === (frameId ?? 0)
      ) {
        item.resolve({ error: { kind: 'aborted', message: '请求已取消' } });
      } else {
        kept.push(item);
      }
    }
    this.queue.length = 0;
    this.queue.push(...kept);
  }

  async translate(items: PipelineItem[], options: TranslateOptions = {}): Promise<TranslateResults> {
    // Capture ownership before the first await. A restart allocates fresh work;
    // old dequeued jobs still see their own cancelled frame.
    const frames = new Map<string, FrameWork>();
    for (const item of items) {
      if (item.tabId === undefined) continue;
      const key = frameCancellationKey(item.tabId, item.frameId, workOwner(item));
      if (frames.has(key)) continue;
      const frame = this.frames.get(key) ?? { tabId: item.tabId, cancelled: false, refs: 0 };
      frame.refs++;
      this.frames.set(key, frame);
      frames.set(key, frame);
    }
    try {
      return await this.enqueue(items, options, frames);
    } finally {
      for (const [key, frame] of frames) {
        if (--frame.refs === 0 && this.frames.get(key) === frame) this.frames.delete(key);
      }
    }
  }

  private async enqueue(items: PipelineItem[], options: TranslateOptions, frames: Map<string, FrameWork>): Promise<TranslateResults> {
    const settings = await this.deps.getSettings();
    const accepted = options.acceptSettings?.(settings) ?? true;
    const providerId = settings.activeProviderId;
    const requestId = ++this.requestSeq;
    const streamSettings = options.onDelta ? streamSettingsKey(settings) : undefined;
    const pending = items.map((item, index) => {
      const frame = item.tabId === undefined ? undefined : frames.get(frameCancellationKey(item.tabId, item.frameId, workOwner(item)));
      const documentContext = boundedDocumentContext(item.documentContext);
      const contextKey = documentContext || item.domain
        ? hashText(JSON.stringify([item.domain, documentContext]))
        : '';
      const resultKey = item.key && item.key !== '' ? item.key : `anon-${requestId}-${index}`;
      return new Promise<{ resultKey: string; outcome: ItemResult }>((resolve) => {
        const finish = (outcome: ItemResult) => resolve({ resultKey, outcome });
        if (options.signal?.aborted || frame?.cancelled) {
          finish(aborted());
          return;
        }
        if (!accepted) {
          finish(settingsChanged());
          return;
        }
        const onDelta = options.onDelta;
        const delta = (piece: string) => onDelta?.(resultKey, piece);
        const dup =
          item.key &&
          item.key !== '' &&
          item.key !== 'selection' &&
          (onDelta ? [...this.streams] : this.queue).find(
            (q) =>
              !cancelled(q) &&
              q.owner === workOwner(item) &&
              q.acceptSettings === options.acceptSettings &&
              q.stream === !!onDelta &&
              (q.stream || q.signal === options.signal) &&
              q.tabId === item.tabId &&
              q.frameId === item.frameId &&
              q.key === item.key &&
              q.providerId === providerId &&
              q.pageLanguage === item.pageLanguage &&
              q.domain === item.domain &&
              JSON.stringify(q.documentContext) === JSON.stringify(documentContext) &&
              q.streamSettings === streamSettings &&
              q.draft === item.draft &&
              q.text === item.text &&
              (q.cacheScope ?? '') === (item.cacheScope ?? ''),
          );
        if (dup) {
          if (dup.subscribers) {
            dup.subscribers.add(delta, finish, options.signal);
            return;
          }
          const inner = dup.resolve;
          dup.resolve = (outcome) => {
            inner(outcome);
            resolve({ resultKey, outcome });
          };
          return;
        }
        const subscribers = onDelta ? new StreamSubscribers() : undefined;
        subscribers?.add(delta, finish, options.signal);
        const queued: QueueItem = {
          owner: workOwner(item),
          acceptSettings: options.acceptSettings,
          requestId,
          resultKey,
          providerId,
          text: item.text,
          cacheScope: item.cacheScope,
          // Draft work has a result key for this RPC, but no resumable page node.
          key: item.draft ? '' : (item.key ?? ''),
          draft: item.draft,
          domain: item.domain,
          pageLanguage: item.pageLanguage,
          documentContext,
          contextKey,
          streamSettings,
          tabId: item.tabId,
          frameId: item.frameId,
          frame,
          stream: !!subscribers,
          subscribers,
          signal: subscribers?.controller.signal ?? options.signal,
          onDelta: subscribers ? piece => subscribers.emit(piece) : undefined,
          resolve: outcome => {
            const result = cancelled(queued) ? aborted() : outcome;
            if (subscribers) {
              this.streams.delete(queued);
              subscribers.finish(result);
            } else finish(result);
          },
        };
        if (subscribers) this.streams.add(queued);
        this.queue.push(queued);
      });
    });
    if (pending.length > 0) this.schedule(options.immediate === true);
    const settled = await Promise.all(pending);

    const results: TranslateResults = { results: {}, errors: {} };
    let actualProviderName: string | undefined;
    let actualProviderId: string | undefined;
    for (const { resultKey, outcome } of settled) {
      if (outcome.translated !== undefined) results.results[resultKey] = outcome.translated;
      else if (outcome.error) results.errors[resultKey] = outcome.error;
      else results.errors[resultKey] = { kind: 'unknown', message: '未知错误' };
      if (outcome.actualProviderName) actualProviderName = outcome.actualProviderName;
      if (outcome.actualProviderId) actualProviderId = outcome.actualProviderId;
    }
    if (actualProviderId) results.actualProviderId = actualProviderId;
    if (actualProviderName) results.actualProviderName = actualProviderName;
    return results;
  }

  private schedule(immediate: boolean): void {
    const kick = (): void => {
      void this.flushQueue();
    };
    if (immediate) {
      if (this.flushTimer) {
        clearTimeout(this.flushTimer);
        this.flushTimer = null;
      }
      kick();
      return;
    }
    if (!this.flushTimer) {
      this.flushTimer = setTimeout(() => {
        this.flushTimer = null;
        kick();
      }, BATCH_WINDOW_MS);
    }
  }

  private pump(): void {
    while (this.running < MAX_CONCURRENT_REQUESTS && this.jobs.length) {
      const job = this.jobs.shift()!;
      this.running++;
      void job().finally(() => {
        this.running--;
        this.pump();
      });
    }
  }

  private async flushQueue(): Promise<void> {
    const items = this.queue.splice(0, this.queue.length);
    if (items.length === 0) return;
    try {
      const settings = await this.deps.getSettings(true);
      await this.planJobs(items, settings);
    } catch {
      for (const item of items) item.resolve({ error: { kind: 'config', message: '无法读取翻译设置或准备请求，请重试' } });
    }
  }

  private async planJobs(items: QueueItem[], settings: Settings): Promise<void> {
    const groups = new Map<string, QueueItem[]>();
    const glossaryKey = settings.glossary.length ? hashText(JSON.stringify(settings.glossary)) : '';
    const streamSettings = items.some(item => item.stream) ? streamSettingsKey(settings) : undefined;
    for (const item of items) {
      if (cancelled(item)) {
        item.resolve(aborted());
        continue;
      }
      if (glossaryKey) item.contextKey += ':' + glossaryKey;
      if (item.stream) item.streamSettings = streamSettings;
      const isolated = item.acceptSettings || (item.signal && (item.stream || item.tabId === undefined));
      const key = JSON.stringify([item.providerId, item.tabId, item.frameId, item.pageLanguage,
        item.contextKey, item.owner, isolated ? item.requestId : null]);
      const list = groups.get(key) ?? [];
      list.push(item);
      groups.set(key, list);
    }

    for (const group of groups.values()) {
      try {
        const guard = group[0].acceptSettings;
        if (guard && !guard(settings)) {
          for (const item of group) item.resolve(settingsChanged());
          continue;
        }
        this.jobs.push(...await this.jobsForGroup(settings, group));
      } catch {
        for (const item of group) item.resolve({ error: { kind: 'config', message: '无法准备翻译请求，请检查设置' } });
      }
    }
    this.pump();
  }

  private async jobsForGroup(settings: Settings, group: QueueItem[]): Promise<Array<() => Promise<void>>> {
    const providerId = group[0].providerId;
    const groupTabId = group[0].tabId;
    const groupFrameId = group[0].frameId;
    if (cancelled(group[0])) {
      this.resolveBatchAborted(group, groupTabId);
      return [];
    }
    const provider = settings.providers.find((p) => p.id === providerId);
    if (!provider || !isProviderConfigured(provider)) {
      const message = !provider
        ? '翻译服务未配置'
        : !provider.enabled
          ? '翻译服务已禁用'
          : provider.type === 'native-host'
            ? '本地网关未配置 Host 名称'
            : '未配置 Base URL，请在设置页填写';
      for (const item of group) item.resolve({ error: { kind: 'config', message } });
      await this.deps.logError?.('background', 'config', `Provider "${provider?.name ?? providerId}": ${message}`, providerId);
      return [];
    }
    const ctx = itemContext(settings, provider, group[0], []);
    const source = ctx.sourceLanguage;
    const target = ctx.targetLanguage;
    const requestLanguages = { sourceLanguage: source, targetLanguage: target };
    const { fingerprint, tmScope } = reuseIdentity(settings, provider, group[0]);

    let hits = new Map<string, string>();
    if (settings.cacheEnabled && persistSanitizedOutput(settings)) {
      try {
        hits = await this.deps.cache.get(
          group.map((g, i) => ({ key: String(i), text: cacheLookupText(g) })),
          providerId,
          source,
          target,
          settings.glossaryVersion,
          fingerprint,
        );
      } catch {
        hits = new Map();
      }
    }
    const misses: QueueItem[] = [];
    const stale: string[] = [];
    for (let i = 0; i < group.length; i++) {
      const item = group[i];
      const cached = hits.get(String(i));
      if (cached !== undefined) {
        const cleaned = applyOutputSanitize(cached, settings);
        if (cleaned.ok) item.resolve({ translated: cleaned.text });
        else {
          stale.push(cacheLookupText(item));
          misses.push(item);
        }
      } else misses.push(item);
    }
    if (stale.length > 0) {
      try {
        await this.deps.cache.delete?.(
          stale,
          providerId,
          source,
          target,
          settings.glossaryVersion,
          fingerprint,
        );
      } catch {
        /* best-effort */
      }
    }
    if (
      settings.translationMemory.enabled &&
      persistSanitizedOutput(settings) &&
      misses.length > 0
    ) {
      try {
        const pair = tmLangPair(source, target);
        const tmHits = await this.deps.tm.lookup(
          misses.map((m, i) => ({ key: String(i), text: m.text })),
          pair,
          settings.glossaryVersion,
          tmScope,
        );
        const still: QueueItem[] = [];
        misses.forEach((item, i) => {
          const hit = tmHits.get(String(i));
          if (hit !== undefined) {
            const cleaned = applyOutputSanitize(hit, settings);
            if (cleaned.ok) {
              this.deps.onTmHit?.();
              item.resolve({ translated: cleaned.text });
            } else still.push(item);
          } else still.push(item);
        });
        misses.length = 0;
        misses.push(...still);
      } catch {
        /* TM is best-effort */
      }
    }
    if (misses.length === 0) return [];

    const resumeItems = misses.filter((m) => m.key !== '' && m.key !== 'selection' && !m.stream);
    if (resumeItems.length > 0) {
      try {
        const ids = await this.deps.recordInflight?.(
          groupTabId,
          groupFrameId,
          resumeItems.map((m) => ({ key: m.key, text: cacheLookupText(m) })),
        );
        if (ids) resumeItems.forEach((item, i) => { item.recordId = ids[i]; });
      } catch {
        /* best-effort */
      }
    }

    const jobs: Array<() => Promise<void>> = [];
    const schedule = (items: QueueItem[], run: () => Promise<void>) => {
      jobs.push(async () => {
        try {
          const guard = items[0].acceptSettings;
          if (guard && !guard(await this.deps.getSettings(true))) {
            for (const item of items) item.resolve(settingsChanged());
            await this.completeBatch(items, groupTabId, groupFrameId);
            return;
          }
          await run();
        } catch {
          for (const item of items) item.resolve({ error: { kind: 'unknown', message: '翻译请求异常结束，请重试' } });
        }
      });
    };
    const streamItems = misses.filter((m) => m.stream);
    const batchItems = misses.filter((m) => !m.stream);

    for (const item of streamItems) {
      schedule([item], () => this.runStreamWithFailover(settings, provider, item, requestLanguages));
    }

    const plan = splitBatchForProvider(settings, provider, batchItems, requestLanguages);
    if (plan.rejected.length > 0) {
      await this.resolveBatchRejected(plan.rejected, groupTabId, groupFrameId);
    }
    for (const b of plan.batches) {
      schedule(b, () => this.runBatchWithFailover(
        settings,
        provider,
        b,
        groupTabId,
        groupFrameId,
        requestLanguages,
      ));
    }
    return jobs;
  }

  private async runBatchWithFailover(
    settings: Settings,
    primary: ProviderConfig,
    batch: QueueItem[],
    tabId?: number,
    frameId?: number,
    requestLanguages?: Pick<TranslationContext, 'sourceLanguage' | 'targetLanguage'>,
  ): Promise<void> {
    const chain = buildFailoverChain(settings, primary.id);
    const attempts: ProviderConfig[] = [primary];
    for (const id of chain) {
      const next = settings.providers.find((p) => p.id === id);
      if (next) attempts.push(next);
    }

    let remaining = [...batch];
    for (let i = 0; i < attempts.length && remaining.length > 0; i++) {
      if (cancelled(remaining[0])) {
        this.resolveBatchAborted(remaining, tabId);
        return;
      }
      const provider = attempts[i];
      const failed: QueueItem[] = [];
      let succeeded = 0;
      const plan = splitBatchForProvider(settings, provider, remaining, requestLanguages);
      if (plan.rejected.length > 0) {
        await this.resolveBatchRejected(plan.rejected, tabId, frameId);
      }
      for (const subBatch of plan.batches) {
        if (cancelled(subBatch[0])) {
          this.resolveBatchAborted(subBatch, tabId);
          continue;
        }
        const error = await this.runBatch(
          settings,
          provider,
          subBatch,
          tabId,
          frameId,
          primary.id,
          i > 0 ? provider.id : undefined,
          i > 0 ? provider.name : undefined,
          requestLanguages,
        );
        if (!error) {
          succeeded += subBatch.length;
          continue;
        }
        if (cancelled(subBatch[0])) {
          this.resolveBatchAborted(subBatch, tabId);
          continue;
        }
        if (i + 1 < attempts.length && failoverEligible(error.kind, provider.type)) {
          failed.push(...subBatch);
          await this.deps.logError?.(
            'failover',
            error.kind,
            'Provider "' + provider.name + '" 失败（' + error.kind + '），尝试链条下一个服务',
            provider.id,
          );
          continue;
        }
        for (const item of subBatch) item.resolve({ error });
        await this.completeBatch(subBatch, tabId, frameId);
        await this.deps.logError?.('background', error.kind, 'Provider "' + provider.name + '": ' + error.message, provider.id);
      }
      if (i > 0 && succeeded > 0) {
        await this.deps.logError?.('failover', 'unknown', '故障转移成功：' + primary.name + ' → ' + provider.name, provider.id);
      }
      remaining = failed;
    }
  }

  /**
   * Run one provider for a batch. Returns null on success (items already
   * resolved); otherwise the whole-batch failure (items left unresolved).
   */
  private async runBatch(
    settings: Settings,
    providerConfig: ProviderConfig,
    batch: QueueItem[],
    tabId?: number,
    frameId?: number,
    cacheOwnerId?: string,
    actualProviderId?: string,
    actualProviderName?: string,
    requestLanguages?: Pick<TranslationContext, 'sourceLanguage' | 'targetLanguage'>,
  ): Promise<{ kind: ErrorKind; message: string } | null> {
    let instance: TranslationProvider;
    try {
      instance = this.deps.createProvider(providerConfig);
    } catch (e) {
      const err = toProviderError(e);
      return { kind: err.kind, message: err.message };
    }
    const started = Date.now();
    const controller = new AbortController();
    this.registerInflight(tabId, frameId, controller, batch[0].owner);
    const onExternal = (): void => controller.abort();
    const extras = [...new Set(batch.map((b) => b.signal).filter((s): s is AbortSignal => !!s))];
    for (const extra of extras) extra.addEventListener('abort', onExternal);
    try {
      if (controller.signal.aborted || extras.some((s) => s.aborted)) {
        throw new ProviderError('aborted', '请求已取消');
      }
      const texts = batch.map((b) => b.text);
      const ctx = itemContext(settings, providerConfig, batch[0], texts, requestLanguages);
      const budget = providerBatchBudget(providerConfig, texts, ctx);
      if (!budget.ok) {
        return { kind: 'config', message: budget.reason ?? '请求超过服务上限' };
      }
      const cacheId = cacheOwnerId ?? providerConfig.id;
      const cacheOwner = settings.providers.find((p) => p.id === cacheId) ?? providerConfig;
      const { fingerprint, tmScope } = reuseIdentity(settings, cacheOwner, batch[0]);
      const translated = await instance.translateTexts(texts, ctx, controller.signal);
      if (controller.signal.aborted) throw new ProviderError('aborted', '请求已取消');
      const successes: { body: string; cacheText: string; translated: string }[] = [];
      batch.forEach((item, i) => {
        const t = translated[i];
        if (typeof t === 'string' && t.trim() !== '') {
          const cleaned = applyOutputSanitize(t, settings);
          if (!cleaned.ok) {
            item.resolve({ error: { kind: 'invalid_response', message: '译文卫生层剥离后为空' } });
            return;
          }
          item.resolve({
            translated: cleaned.text,
            ...(actualProviderId ? { actualProviderId } : {}),
            ...(actualProviderName ? { actualProviderName } : {}),
          });
          successes.push({
            body: item.text,
            cacheText: cacheLookupText(item),
            translated: cleaned.text,
          });
        } else {
          item.resolve({ error: { kind: 'invalid_response', message: '该条目缺少翻译结果' } });
        }
      });
      if (successes.length > 0) {
        this.deps.recordStat?.(providerConfig.id, true, Date.now() - started);
      } else {
        this.deps.recordStat?.(providerConfig.id, false, Date.now() - started, 'invalid_response');
      }
      if (settings.cacheEnabled && persistSanitizedOutput(settings) && successes.length > 0) {
        try {
          await this.deps.cache.put(
            successes.map((s) => ({ text: s.cacheText, translated: s.translated })),
            cacheId,
            ctx.sourceLanguage,
            ctx.targetLanguage,
            settings.glossaryVersion,
            fingerprint,
          );
        } catch {
          /* cache failures never break translation results */
        }
      }
      if (settings.translationMemory.enabled && persistSanitizedOutput(settings) && successes.length > 0) {
        try {
          await this.deps.tm.remember(
            successes.map((s) => ({ source: s.body, target: s.translated })),
            tmLangPair(ctx.sourceLanguage, ctx.targetLanguage),
            settings.translationMemory.maxEntries,
            settings.glossaryVersion,
            tmScope,
          );
        } catch {
          /* TM write is best-effort */
        }
      }
      await this.completeBatch(batch, tabId, frameId);
      return null;
    } catch (e) {
      const err = toProviderError(e);
      if (err.kind !== 'aborted') {
        this.deps.recordStat?.(providerConfig.id, false, Date.now() - started, err.message);
      }
      return { kind: err.kind, message: err.message };
    } finally {
      for (const extra of extras) extra.removeEventListener('abort', onExternal);
      this.unregisterInflight(tabId, frameId, controller);
    }
  }

  private async runStreamWithFailover(
    settings: Settings,
    primary: ProviderConfig,
    item: QueueItem,
    requestLanguages: Pick<TranslationContext, 'sourceLanguage' | 'targetLanguage'>,
  ): Promise<void> {
    const chain = buildFailoverChain(settings, primary.id);
    const attempts: ProviderConfig[] = [primary];
    for (const id of chain) {
      const next = settings.providers.find((p) => p.id === id);
      if (next) attempts.push(next);
    }

    for (let i = 0; i < attempts.length; i++) {
      if (cancelled(item)) {
        item.resolve({ error: { kind: 'aborted', message: '请求已取消' } });
        return;
      }
      const provider = attempts[i];
      const emitDeltas = i === 0;
      const error = await this.runStreamAttempt(
        settings,
        provider,
        item,
        emitDeltas,
        primary.id,
        i > 0 ? provider.id : undefined,
        i > 0 ? provider.name : undefined,
        requestLanguages,
      );
      if (!error) {
        if (i > 0) {
          await this.deps.logError?.(
            'failover',
            'unknown',
            `故障转移成功：${primary.name} → ${provider.name}`,
            provider.id,
          );
        }
        return;
      }
      if (cancelled(item)) {
        item.resolve({ error: { kind: 'aborted', message: '请求已取消' } });
        return;
      }
      const eligible = failoverEligible(error.kind, provider.type);
      if (!eligible || i === attempts.length - 1) {
        item.resolve({ error: { kind: error.kind, message: error.message } });
        await this.deps.logError?.(
          'background',
          error.kind,
          `Provider "${provider.name}": ${error.message}`,
          provider.id,
        );
        return;
      }
      await this.deps.logError?.(
        'failover',
        error.kind,
        `Provider "${provider.name}" 失败（${error.kind}），尝试链条下一个服务`,
        provider.id,
      );
    }
  }

  private async runStreamAttempt(
    settings: Settings,
    providerConfig: ProviderConfig,
    item: QueueItem,
    emitDeltas: boolean,
    cacheOwnerId: string,
    actualProviderId?: string,
    actualProviderName?: string,
    requestLanguages?: Pick<TranslationContext, 'sourceLanguage' | 'targetLanguage'>,
  ): Promise<{ kind: ErrorKind; message: string } | null> {
    let instance: TranslationProvider;
    try {
      instance = this.deps.createProvider(providerConfig);
    } catch (e) {
      const err = toProviderError(e);
      return { kind: err.kind, message: err.message };
    }
    const started = Date.now();
    const controller = new AbortController();
    this.registerInflight(item.tabId, item.frameId, controller, item.owner);
    const onExternal = (): void => controller.abort();
    item.signal?.addEventListener('abort', onExternal);
    try {
      if (item.signal?.aborted) {
        return { kind: 'aborted', message: '请求已取消' };
      }
      const ctx = itemContext(settings, providerConfig, item, [item.text], requestLanguages);
      const budget = providerBatchBudget(providerConfig, [item.text], ctx);
      if (!budget.ok) {
        return { kind: 'config', message: budget.reason ?? '请求超过服务上限' };
      }
      const cacheOwner = settings.providers.find((p) => p.id === cacheOwnerId) ?? providerConfig;
      const { fingerprint, tmScope } = reuseIdentity(settings, cacheOwner, item);
      let full: string;
      const streaming = providerSupportsStreaming(instance);
      // Both previews are append-only. An unmarked draft cannot be retracted
      // when an orphan </think> arrives, so wait for a boundary or final result.
      const deltaFilter = emitDeltas ? createThinkDeltaFilter(false) : null;
      const pushDelta = (delta: string, separatedReasoning?: boolean): void => {
        if (!deltaFilter || controller.signal.aborted) return;
        const piece = deltaFilter(delta, separatedReasoning);
        if (piece) item.onDelta?.(piece);
      };
      if (streaming && typeof instance.translateStream === 'function') {
        full = await instance.translateStream(
          item.text,
          ctx,
          pushDelta,
          controller.signal,
        );
      } else {
        const translated = await instance.translateTexts([item.text], ctx, controller.signal);
        full = translated[0] ?? '';
        if (full !== '') pushDelta(full);
      }
      if (controller.signal.aborted) throw new ProviderError('aborted', '请求已取消');
      if (typeof full !== 'string' || full.trim() === '') {
        this.deps.recordStat?.(providerConfig.id, false, Date.now() - started, 'invalid_response');
        return { kind: 'invalid_response', message: '缺少翻译结果' };
      }
      const cleaned = applyOutputSanitize(full, settings);
      if (!cleaned.ok) {
        this.deps.recordStat?.(providerConfig.id, false, Date.now() - started, 'invalid_response');
        return { kind: 'invalid_response', message: '译文卫生层剥离后为空' };
      }
      this.deps.recordStat?.(providerConfig.id, true, Date.now() - started);
      if (settings.cacheEnabled && persistSanitizedOutput(settings)) {
        try {
          await this.deps.cache.put(
            [{ text: cacheLookupText(item), translated: cleaned.text }],
            cacheOwnerId,
            ctx.sourceLanguage,
            ctx.targetLanguage,
            settings.glossaryVersion,
            fingerprint,
          );
        } catch {
          /* best-effort */
        }
      }
      if (settings.translationMemory.enabled && persistSanitizedOutput(settings)) {
        try {
          await this.deps.tm.remember(
            [{ source: item.text, target: cleaned.text }],
            tmLangPair(ctx.sourceLanguage, ctx.targetLanguage),
            settings.translationMemory.maxEntries,
            settings.glossaryVersion,
            tmScope,
          );
        } catch {
          /* best-effort */
        }
      }
      item.resolve({
        translated: cleaned.text,
        ...(actualProviderId ? { actualProviderId } : {}),
        ...(actualProviderName ? { actualProviderName } : {}),
      });
      return null;
    } catch (e) {
      const err = toProviderError(e);
      if (err.kind !== 'aborted') {
        this.deps.recordStat?.(providerConfig.id, false, Date.now() - started, err.message);
      }
      return { kind: err.kind, message: err.message };
    } finally {
      item.signal?.removeEventListener('abort', onExternal);
      this.unregisterInflight(item.tabId, item.frameId, controller);
    }
  }

  private completeBatch(batch: QueueItem[], tabId?: number, frameId?: number): Promise<void> | void {
    const tasks = batch.filter(item => item.key !== '' && item.key !== 'selection' && !item.stream);
    if (!tasks.length) return;
    return this.deps.completeTasks?.(
      tabId, tasks.map(t => t.key), frameId, tasks.flatMap(t => t.recordId ? [t.recordId] : []),
    );
  }

  private resolveBatchAborted(batch: QueueItem[], tabId?: number): void {
    for (const item of batch) item.resolve({ error: { kind: 'aborted', message: '请求已取消' } });
    void this.completeBatch(batch, tabId, batch[0]?.frameId);
  }

  private async resolveBatchRejected(
    rejected: Array<{ item: QueueItem; reason: string }>,
    tabId?: number,
    frameId?: number,
  ): Promise<void> {
    for (const { item, reason } of rejected) {
      item.resolve({ error: { kind: 'config', message: `单条请求无法发送（超过服务请求上限）：${reason}` } });
    }
    await this.completeBatch(rejected.map(r => r.item), tabId, frameId);
    if (rejected.length > 0) {
      await this.deps.logError?.(
        'background',
        'config',
        `有 ${rejected.length} 条文本超过当前 Provider 的请求上限`,
      );
    }
  }

  private registerInflight(
    tabId: number | undefined,
    frameId: number | undefined,
    controller: AbortController,
    owner: WorkOwner,
  ): void {
    if (tabId === undefined) return;
    let set = this.inflightByTab.get(tabId);
    if (!set) {
      set = new Set();
      this.inflightByTab.set(tabId, set);
    }
    set.add({ controller, frameId, owner });
  }

  private unregisterInflight(
    tabId: number | undefined,
    frameId: number | undefined,
    controller: AbortController,
  ): void {
    if (tabId === undefined) return;
    const set = this.inflightByTab.get(tabId);
    if (!set) return;
    for (const request of set) {
      if (request.controller === controller && (request.frameId ?? 0) === (frameId ?? 0)) {
        set.delete(request);
        break;
      }
    }
    if (set.size === 0) this.inflightByTab.delete(tabId);
  }
}
