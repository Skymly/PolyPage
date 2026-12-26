/**
 * Page translation orchestrator (spec §9, §10.2), evolved for 2.0.
 *
 * Maintains the original<->translated mapping for every scanned node, talks
 * to the background service worker for translations (never calls APIs
 * directly, never sees API keys), and drives rendering + tooltips.
 *
 * 2.0 additions:
 *  - inline display mode (spec 2.0 §7.2) with budget/degrade;
 *  - viewport-only translation for virtual lists (spec 2.0 §6.3);
 *  - site-rule aware scanning (spec 2.0 §6.4);
 *  - shadow-DOM aware scanning (spec 2.0 §6.1);
 *  - streaming on-demand single entry translation (spec 2.0 §7.3);
 *  - recycled-node re-translation for virtual scrolling;
 *  - frame state reporting + bilingual export collection.
 */
import { sendRuntime } from '../messaging/messages';
import { BILINGUAL_CLASS, DATA_ATTR } from '../shared/constants';
import type {
  DisplayMode,
  EffectiveRule,
  NodeStatus,
  PageState,
  ResumeTask,
  TranslationItem,
} from '../shared/types';
import { hashText } from '../shared/utils';
import type { ExportEntry } from '../messaging/messages';
import { allocateInlineBudget, collectInlineSegments, renderInlineSegment } from './inline';
import type { InlineSegmentState, NodeEntry } from './nodeEntry';
import {
  ensureStylesFor,
  renderEntry,
  removeBilingualBlock,
  removeInjectedShadowStyles,
  restoreOriginal,
} from './renderer';
import { defaultRuntimeTranslateItems } from './runtimeTranslate';
import type { TranslateItemsFn } from './runtimeTranslate';
import { isMenuChrome, isReadableRegion, scanTranslatableNodesWithRule, sourceTextOf } from './scanner';
import { Tooltip } from './tooltip';
import { pageContextReader } from './documentContext';

/** Items per runtime message: small enough for progressive updates. */
const CHUNK_SIZE = 8;

interface ResumeTarget {
  entry: NodeEntry;
  segment?: InlineSegmentState;
  key: string;
  textHash: string;
}

export interface TranslatorConfig {
  minTextLength: number;
  rule: EffectiveRule | null;
  inlineBudget: number;
  viewportBudget: number;
  streamingAvailable: boolean;
  /** 3.0: detected page language, forwarded to the background so providers
   *  with sourceLanguage=auto can receive it (spec 3.0 §8.1 item 2). */
  pageLanguage: string | null;
}

export interface PageTranslatorDeps {
  translateItems?: TranslateItemsFn;
}

export class PageTranslator {
  private readonly translateItems: TranslateItemsFn;
  private entries = new Map<string, NodeEntry>();
  private counter = 0;
  private _mode: DisplayMode | null = null;
  private _active = false;
  private tooltip = new Tooltip();
  private io: IntersectionObserver | null = null;
  private readonly elIndex = new WeakMap<Element, NodeEntry>();
  private readonly changedOriginals = new WeakSet<NodeEntry>();
  private _viewportActive = false;
  private _ioGeneration = 0;
  private _inlineDowngraded = false;
  /** Bumped on translate / setMode / restore so in-flight chunk loops stop. */
  private _modeEpoch = 0;
  private _detectingRecycle = false;
  private config: TranslatorConfig = {
    minTextLength: 6,
    rule: null,
    inlineBudget: 300,
    viewportBudget: 500,
    streamingAvailable: false,
    pageLanguage: null,
  };

  /** Set by the bootstrap when the host is on the blacklist. */
  blacklisted = false;
  lastError: string | null = null;
  /** Provider name that actually served translations after failover. */
  actualProvider: string | null = null;
  /** Called whenever the page state changed (frame reporting). */
  onStateChange: ((state: PageState) => void) | null = null;

  constructor(deps: PageTranslatorDeps = {}) {
    this.translateItems = deps.translateItems ?? defaultRuntimeTranslateItems;
  }

  get active(): boolean {
    return this._active;
  }

  get mode(): DisplayMode | null {
    return this._mode;
  }

  get minTextLength(): number {
    return this.config.minTextLength;
  }

  set minTextLength(value: number) {
    this.config.minTextLength = value;
  }

  configure(partial: Partial<TranslatorConfig>): void {
    this.config = { ...this.config, ...partial };
  }

  /* --------------------------------- scanning -------------------------------- */

  /** Scan the page and register new candidate nodes. Returns #added. */
  scan(): number {
    if (this.blacklisted) return 0;
    if (!document.body) return 0;
    const excludeSelectors = this.config.rule?.excludeSelectors ?? [];
    const elements = scanTranslatableNodesWithRule(document.body, {
      minTextLength: this.config.minTextLength,
      rule: this.config.rule,
    });
    const candidates = new Set(elements);
    for (const existing of this.entries.values()) {
      if (!existing.el.isConnected) {
        this.removeEntry(existing);
        continue;
      }
      if (
        !candidates.has(existing.el) &&
        existing.status === 'idle' &&
        existing.translated === null &&
        existing.originalNodes === null &&
        existing.inlineSegments === null
      ) {
        this.removeEntry(existing);
      }
    }
    let added = 0;
    for (const el of elements) {
      const existingId = el.getAttribute(DATA_ATTR);
      const existing = existingId ? this.entries.get(existingId) : undefined;
      if (existing && existing.el === el) {
        const currentText = sourceTextOf(el, excludeSelectors);
        if (
          currentText !== existing.originalText &&
          existing.status === 'idle' &&
          existing.translated === null &&
          existing.originalNodes === null &&
          existing.inlineSegments === null
        ) {
          existing.originalText = currentText;
          existing.textHash = hashText(currentText);
          existing.revision += 1;
          existing.error = null;
        }
        continue;
      }
      const id = `wt-${++this.counter}`;
      el.setAttribute(DATA_ATTR, id);
      const text = sourceTextOf(el, excludeSelectors);
      this.entries.set(id, {
        id,
        el,
        originalText: text,
        textHash: hashText(text),
        revision: 0,
        originalNodes: null,
        originalWatcher: null,
        translated: null,
        status: 'idle',
        error: null,
        bilingualEl: null,
        inlineSegments: null,
        inlineDegraded: false,
        visible: !this._viewportActive,
      });
      this.elIndex.set(el, this.entries.get(id)!);
      added++;
    }
    this.syncHoverRoots();
    if (this._viewportActive) this.observeNewEntries();
    this.applyViewportBudget();
    return added;
  }

  private removeEntry(entry: NodeEntry): void {
    restoreOriginal(entry);
    this.io?.unobserve(entry.el);
    removeBilingualBlock(entry);
    entry.el.removeAttribute(DATA_ATTR);
    this.elIndex.delete(entry.el);
    this.entries.delete(entry.id);
  }

  /** Auto-degrade to viewport-only when pending items exceed the budget. */
  private applyViewportBudget(): void {
    if (this._viewportActive) return;
    const pendingCount = [...this.entries.values()].filter(
      (e) => e.status === 'idle' || e.status === 'pending',
    ).length;
    if (pendingCount > this.config.viewportBudget) {
      this._viewportActive = true;
      for (const entry of this.entries.values()) entry.visible = false;
      this.observeNewEntries();
    }
  }

  private observeNewEntries(): void {
    if (!this._viewportActive) return;
    if (!this.io) {
      const generation = this._ioGeneration;
      this.io = new IntersectionObserver(
        (records) => {
          if (!this._viewportActive || generation !== this._ioGeneration) return;
          const newlyVisible: NodeEntry[] = [];
          for (const rec of records) {
            const entry = this.findEntryByEl(rec.target);
            if (!entry) continue;
            if (rec.isIntersecting && !entry.visible) {
              entry.visible = true;
              this.io?.unobserve(rec.target);
              newlyVisible.push(entry);
            }
          }
          if (newlyVisible.length > 0 && this._active) {
            if (this._mode === 'inline') {
              void this.fetchVisibleInlineTranslations(newlyVisible);
            } else {
              const work = newlyVisible.filter((e) => e.status === 'idle' || e.status === 'error');
              if (work.length > 0) void this.fetchTranslations(work);
            }
          }
        },
        { rootMargin: '300px' },
      );
    }
    for (const entry of this.entries.values()) {
      if (!entry.visible && entry.el.isConnected) this.io.observe(entry.el);
    }
  }

  private findEntryByEl(el: Element): NodeEntry | null {
    return this.elIndex.get(el) ?? null;
  }

  private readPageContext() {
    return pageContextReader(
      this.config.rule,
      heading => {
        const entry = this.elIndex.get(heading);
        const rendered = entry?.renderedText;
        return entry && rendered?.node.parentNode === heading && rendered.node.textContent === rendered.value
          ? entry.originalText
          : sourceTextOf(heading, this.config.rule?.excludeSelectors ?? []);
      },
    );
  }

  /* ------------------------------ public actions ----------------------------- */

  async translate(mode: DisplayMode): Promise<void> {
    if (this.blacklisted) return;
    if (mode === 'original') {
      this.restore();
      return;
    }
    if (this._active) {
      this.cancelInflight();
      this.resetPendingWork();
    }
    if (mode !== 'inline' && this._mode === 'inline') this.leaveInlineMode();
    this._active = true;
    this._mode = mode;
    this._modeEpoch += 1;
    // Site rule can force viewport-only translation (virtual lists).
    if (this.config.rule?.viewportOnly && !this._viewportActive) {
      this._viewportActive = true;
      for (const entry of this.entries.values()) entry.visible = false;
    }
    this.scan();
    if (mode === 'inline') {
      await this.translateInline();
      return;
    }
    this.renderAll();
    const missing = this.gateViewport(this.entriesWithStatus(['idle', 'error']));
    if (missing.length > 0) await this.fetchTranslations(missing);
    this.report();
  }

  async setMode(mode: DisplayMode): Promise<void> {
    if (!this._active) {
      await this.translate(mode);
      return;
    }
    if (mode === 'original') {
      this.restore();
      return;
    }
    this._modeEpoch += 1;
    const previous = this._mode;
    // Mode switches abort unfinished batches (spec 2.0 §5.3 item 5); pending
    // entries become idle again and are re-fetched below.
    this.cancelInflight();
    this.resetPendingWork();
    this._mode = mode;
    if (mode === 'inline') {
      await this.translateInline();
      return;
    }
    // Leaving inline mode: restore entry bodies first.
    if (previous === 'inline') {
      this.leaveInlineMode();
      this._inlineDowngraded = false;
    }
    this.renderAll();
    const missing = this.gateViewport(this.entriesWithStatus(['idle']));
    if (missing.length > 0) await this.fetchTranslations(missing);
    this.report();
  }

  restore(): void {
    this.cancelInflight();
    this._modeEpoch += 1;
    this.tooltip.hideNow();
    this._ioGeneration += 1;
    this.io?.disconnect();
    this.io = null;
    this._viewportActive = false;
    // Compare the displayed text before resetting the mode.
    for (const entry of this.entries.values()) this.removeEntry(entry);
    this.syncHoverRoots();
    this._active = false;
    this._mode = null;
    this._inlineDowngraded = false;
    removeInjectedShadowStyles(document);
    this.counter = 0;
    this.report();
  }

  /**
   * Ask the background to abort this tab's unfinished translation batches
   * (spec 2.0 §5.3 item 5). The native-host provider turns the abort into a
   * gateway `cancel`; HTTP providers abort the fetch.
   */
  private cancelInflight(): void {
    const hasPending = [...this.entries.values()].some(
      (e) =>
        e.status === 'pending' ||
        (e.inlineSegments ?? []).some((s) => s.status === 'pending'),
    );
    if (!hasPending) return;
    sendRuntime({ type: 'cancel-translations' }).catch(() => {
      /* background may be restarting; requests time out on their own */
    });
  }

  private resetPendingWork(): void {
    for (const entry of this.entries.values()) {
      if (entry.status === 'pending') {
        entry.status = 'idle';
        entry.error = null;
      }
      if (entry.inlineSegments) {
        for (const seg of entry.inlineSegments) {
          if (seg.status === 'pending') {
            seg.status = 'idle';
            seg.error = null;
          }
        }
        this.syncInlineState(entry);
      }
    }
  }

  async retryFailed(): Promise<void> {
    if (this._mode === 'inline') {
      await this.fetchVisibleInlineTranslations([...this.entries.values()], false);
      this.report();
      return;
    }
    const failed = this.entriesWithStatus(['error']);
    if (failed.length > 0) {
      this.lastError = null;
      await this.fetchTranslations(failed);
      this.report();
    }
  }

  /**
   * 3.0 resume (spec 3.0 §8.4): the background persisted these task keys as
   * in-flight before a service-worker restart. Re-submit them; completed
   * items are skipped by the cache (idempotent).
   */
  private prepareResume(tasks: Array<{ key: string; textHash: string }>): ResumeTarget[] {
    const wanted = new Set(tasks.map(t => `${t.key}\0${t.textHash}`));
    const targets: ResumeTarget[] = [];
    const contextFor = this.readPageContext();
    for (const entry of this.entries.values()) {
      // The page may have changed between persistence and the next scan.
      // Do not acknowledge a row that dispatch would immediately reject.
      if (!this.matchesSource(entry, entry.revision, contextFor)) continue;
      if (!entry.inlineSegments && wanted.has(`${entry.id}\0${entry.textHash}`)) {
        if (entry.status === 'done') continue;
        entry.status = 'idle';
        entry.error = null;
        targets.push({ entry, key: entry.id, textHash: entry.textHash });
      }
      for (const segment of entry.inlineSegments ?? []) {
        const segmentHash = hashText(segment.text);
        if (!wanted.has(`${segment.key}\0${segmentHash}`) || segment.status === 'done') continue;
        segment.status = 'idle';
        segment.error = null;
        targets.push({ entry, segment, key: segment.key, textHash: segmentHash });
      }
    }
    if (targets.length > 0 && !this._active) {
      this._active = true;
      this._mode = this._mode ?? (targets.some((target) => target.segment) ? 'inline' : 'bilingual');
    }
    return targets;
  }

  private acceptedResumeTasks(targets: ResumeTarget[], tasks: ResumeTask[]): ResumeTask[] {
    const accepted = new Set(targets.map(t => JSON.stringify([t.key, t.textHash])));
    // Several rows may refer to one paragraph. Fetch it once, and echo only
    // the matched row identities to the requesting worker.
    return tasks.filter(t => accepted.has(JSON.stringify([t.key, t.textHash])));
  }

  private async fetchResumeTargets(targets: ResumeTarget[]): Promise<void> {
    const paragraphs = targets.filter((target): target is ResumeTarget & { segment: undefined } => !target.segment);
    const segments = targets.filter(
      (target): target is ResumeTarget & { segment: InlineSegmentState } => !!target.segment,
    );
    for (const target of segments) target.segment.status = 'pending';
    this.renderEntries([...new Set(targets.map((target) => target.entry))]);
    await Promise.all([
      paragraphs.length > 0 ? this.fetchTranslations(paragraphs.map((target) => target.entry)) : Promise.resolve(),
      segments.length > 0
        ? this.fetchSegmentTranslations(segments.map((target) => ({ entry: target.entry, segment: target.segment })))
        : Promise.resolve(),
    ]);
  }

  /**
   * Start a recovery without waiting for the provider. The returned snapshot
   * is safe for the service worker to acknowledge immediately.
   */
  startResumeInflight(tasks: ResumeTask[]): ResumeTask[] {
    const targets = this.prepareResume(tasks);
    const accepted = this.acceptedResumeTasks(targets, tasks);
    if (targets.length === 0) return accepted;
    void this.fetchResumeTargets(targets)
      .then(() => this.report())
      .catch(() => this.report());
    return accepted;
  }

  async resumeInflight(tasks: ResumeTask[]): Promise<ResumeTask[]> {
    const targets = this.prepareResume(tasks);
    const accepted = this.acceptedResumeTasks(targets, tasks);
    if (targets.length === 0) return accepted;
    await this.fetchResumeTargets(targets);
    this.report();
    return accepted;
  }

  rescan(): void {
    if (this._active) this.detectRecycledNodes(false);
    this.scan();
    if (this._active) {
      if (this._mode === 'inline') {
        void this.translateInline();
        return;
      }
      this.renderAll();
      const idle = this.gateViewport(this.entriesWithStatus(['idle']));
      if (idle.length > 0) void this.fetchTranslations(idle);
      this.report();
    }
  }

  state(): PageState {
    let translated = 0;
    let pending = 0;
    let failed = 0;
    for (const entry of this.entries.values()) {
      const status = this.effectiveStatus(entry);
      if (status === 'done') translated++;
      else if (status === 'pending') pending++;
      else if (status === 'error') failed++;
    }
    return {
      injected: true,
      blacklisted: this.blacklisted,
      active: this._active,
      mode: this._mode,
      total: this.entries.size,
      translated,
      pending,
      failed,
      lastError: this.lastError,
      isTopFrame: window.self === window.top,
      frameUrl: location.href,
      actualProvider: this.actualProvider,
      inlineDowngraded: this._inlineDowngraded,
      viewportOnly: this._viewportActive,
    };
  }

  /** Bilingual export payload (spec 2.0 §7.5). */
  collectExport(): { entries: ExportEntry[]; title: string } {
    const entries: ExportEntry[] = [];
    for (const entry of this.entries.values()) {
      if (entry.inlineSegments) this.syncInlineState(entry);
      entries.push({
        original: entry.originalText,
        translated: entry.status === 'done' ? entry.translated : null,
        status: entry.status,
        tag: entry.el.tagName.toLowerCase(),
      });
    }
    return { entries, title: document.title };
  }

  private leaveInlineMode(): void {
    for (const entry of this.entries.values()) {
      if (!entry.inlineSegments) continue;
      this.syncInlineState(entry);
      restoreOriginal(entry);
      entry.inlineSegments = null;
      entry.inlineDegraded = false;
    }
  }

  /* ------------------------------- inline mode -------------------------------- */

  private async translateInline(): Promise<void> {
    this._mode = 'inline';

    // Leave bilingual/translated chrome before collecting segments; otherwise
    // afterend blocks stay, and INSERT_INSIDE tags re-translate the block.
    for (const entry of this.entries.values()) {
      if (entry.inlineSegments) continue;
      renderEntry(entry, null);
    }

    // Phase 1: compute segments for entries not yet segmented.
    const pendingEntries: { entry: NodeEntry; segments: ReturnType<typeof collectInlineSegments> }[] = [];
    for (const entry of this.entries.values()) {
      if (entry.inlineSegments) continue;
      if (isMenuChrome(entry.el)) {
        entry.inlineDegraded = true;
        continue;
      }
      entry.inlineDegraded = false;
      pendingEntries.push({
        entry,
        segments: collectInlineSegments(
          entry.el,
          entry.id,
          this.config.rule?.excludeSelectors ?? [],
        ),
      });
    }

    // Phase 2: allocate the page inline budget (spec 2.0 §7.2 item 3).
    const existingInlineSegments = [...this.entries.values()].reduce(
      (total, entry) => total + (entry.inlineSegments?.length ?? 0),
      0,
    );
    const plan = allocateInlineBudget(
      pendingEntries.map((p) => p.segments.length),
      this.config.inlineBudget,
      existingInlineSegments,
    );
    if (plan.downgraded) this._inlineDowngraded = true;

    pendingEntries.forEach(({ entry, segments }, index) => {
      if (!plan.accepted[index]) {
        entry.inlineDegraded = true;
        return;
      }
      entry.inlineDegraded = false;
      entry.translated = null;
      entry.status = 'idle';
      entry.error = null;
      entry.inlineSegments = segments.map((s) => ({
        key: s.key,
        text: s.text,
        dstEl: null,
        status: 'idle' as NodeStatus,
        translated: null,
        error: null,
      }));
      // Render the segment structure now (original markup preserved).
      ensureStylesFor(entry.el);
      segments.forEach((segment, i) => {
        const rendered = renderInlineSegment(segment);
        entry.inlineSegments![i].dstEl = rendered.dstEl;
        entry.inlineSegments![i].srcEls = rendered.srcEls;
      });
    });

    this.renderAll();

    await this.fetchVisibleInlineTranslations([...this.entries.values()]);
  }

  private async fetchVisibleInlineTranslations(
    entries: NodeEntry[],
    includeIdle = true,
  ): Promise<void> {
    const epoch = this._modeEpoch;
    // Tasks: idle segments + degraded entries (paragraph-level). Viewport
    // mode gates both kinds of work on the same entry visibility bit.
    const segmentTasks: { entry: NodeEntry; segment: InlineSegmentState }[] = [];
    const degraded: NodeEntry[] = [];
    for (const entry of entries) {
      if (this._viewportActive && !entry.visible) continue;
      if (entry.inlineSegments) {
        for (const seg of entry.inlineSegments) {
          if (seg.status === 'error' || (includeIdle && seg.status === 'idle')) {
            segmentTasks.push({ entry, segment: seg });
          }
        }
      } else if (
        entry.inlineDegraded &&
        (entry.status === 'error' || (includeIdle && entry.status === 'idle'))
      ) {
        degraded.push(entry);
      }
    }

    for (const entry of degraded) {
      entry.status = 'pending';
      entry.error = null;
    }
    for (const task of segmentTasks) task.segment.status = 'pending';
    this.renderAll();

    if (degraded.length > 0) await this.fetchTranslations(degraded);
    if (!this._active || epoch !== this._modeEpoch) return;
    if (segmentTasks.length > 0) await this.fetchSegmentTranslations(segmentTasks);
    this.report();
  }

  private async fetchSegmentTranslations(
    tasks: { entry: NodeEntry; segment: InlineSegmentState }[],
  ): Promise<void> {
    const epoch = this._modeEpoch;
    if (!this._active || tasks.length === 0) return;
    const revisions = new Map(tasks.map((task) => [task.entry, task.entry.revision]));
    for (let i = 0; i < tasks.length; i += CHUNK_SIZE) {
      let contextFor = this.readPageContext();
      const chunk = tasks.slice(i, i + CHUNK_SIZE)
        .filter(({ entry, segment }) => entry.inlineSegments?.includes(segment) &&
          this.matchesSource(entry, revisions.get(entry), contextFor));
      if (!chunk.length) continue;
      const items: TranslationItem[] = chunk.map(({ entry, segment }) => ({
        key: segment.key, text: segment.text, documentContext: this.requestContext(entry, contextFor),
      }));
      try {
        const response = await this.translateItems(items, {
          domain: typeof location !== 'undefined' ? location.hostname : undefined,
          pageLanguage: this.config.pageLanguage,
        });
        if (!this._active || epoch !== this._modeEpoch) return;
        contextFor = this.readPageContext();
        if (response.actualProviderName) this.actualProvider = response.actualProviderName;
        for (const task of chunk) {
          if (!this.matchesSource(task.entry, revisions.get(task.entry), contextFor)) continue;
          const text = response.results[task.segment.key];
          if (text !== undefined) {
            task.segment.translated = text;
            task.segment.status = 'done';
          } else {
            const err = response.errors[task.segment.key];
            task.segment.status = 'error';
            task.segment.error = err?.message ?? '翻译失败';
            this.lastError = task.segment.error;
          }
        }
      } catch (e) {
        if (!this._active || epoch !== this._modeEpoch) return;
        contextFor = this.readPageContext();
        const message = e instanceof Error ? e.message : String(e);
        for (const task of chunk) {
          if (!this.matchesSource(task.entry, revisions.get(task.entry), contextFor)) continue;
          task.segment.status = 'error';
          task.segment.error = message;
        }
        this.lastError = message;
      }
      if (!this._active || epoch !== this._modeEpoch) return;
      const unique: NodeEntry[] = [];
      const seen = new Set<NodeEntry>();
      for (const task of chunk) {
        if (seen.has(task.entry)) continue;
        if (!this.matchesSource(task.entry, revisions.get(task.entry), contextFor)) continue;
        seen.add(task.entry);
        unique.push(task.entry);
      }
      this.renderEntries(unique);
    }
  }

  /* ------------------------------- translation -------------------------------- */

  private entriesWithStatus(statuses: NodeStatus[]): NodeEntry[] {
    const wanted = new Set(statuses);
    return [...this.entries.values()].filter((e) => wanted.has(this.effectiveStatus(e)));
  }

  /** Entry status aggregated from inline segments when present. */
  private effectiveStatus(entry: NodeEntry): NodeStatus {
    if (!entry.inlineSegments) return entry.status;
    let pending = 0;
    let error = 0;
    let done = 0;
    for (const seg of entry.inlineSegments) {
      if (seg.status === 'pending' || seg.status === 'idle') pending++;
      else if (seg.status === 'error') error++;
      else done++;
    }
    if (pending > 0) return entry.inlineSegments.every((s) => s.status === 'idle') ? 'idle' : 'pending';
    if (error > 0) return 'error';
    return done > 0 ? 'done' : 'idle';
  }

  private inlineAggregate(entry: NodeEntry): string | null {
    if (!entry.inlineSegments || entry.inlineSegments.length === 0) return null;
    if (!entry.inlineSegments.every((segment) => segment.status === 'done' && segment.translated !== null)) {
      return null;
    }
    return entry.inlineSegments
      .map((segment) => segment.translated ?? '')
      .join(' ')
      .trim();
  }

  private syncInlineState(entry: NodeEntry): NodeStatus {
    const status = this.effectiveStatus(entry);
    entry.status = status;
    if (status === 'done') {
      entry.translated = this.inlineAggregate(entry);
      entry.error = null;
    } else if (status === 'error') {
      entry.translated = null;
      entry.error =
        entry.inlineSegments?.find((segment) => segment.status === 'error')?.error ??
        entry.error ??
        '翻译失败';
    } else {
      entry.translated = null;
    }
    return status;
  }

  private gateViewport(entries: NodeEntry[]): NodeEntry[] {
    if (!this._viewportActive) return entries;
    return entries.filter((e) => e.visible);
  }

  /** The DOM can change before the debounced scan bumps the revision.
   * Compare the filtered source while the request is still pending. */
  private matchesSource(entry: NodeEntry, revision: number | undefined, contextFor = this.readPageContext()): boolean {
    return revision === entry.revision && entry.el.isConnected && this.entries.get(entry.id) === entry &&
      isReadableRegion(entry.el, this.config.rule) &&
      sourceTextOf(entry.el, this.config.rule?.excludeSelectors ?? []) === entry.originalText &&
      (!entry.contextStamp || entry.contextStamp === JSON.stringify(contextFor(entry.el) ?? null));
  }

  private requestContext(entry: NodeEntry, read = this.readPageContext()) {
    const context = read(entry.el);
    entry.contextStamp = JSON.stringify(context ?? null);
    return context;
  }

  private async fetchTranslations(targets: NodeEntry[]): Promise<void> {
    const epoch = this._modeEpoch;
    if (!this._active || targets.length === 0) return;
    const revisions = new Map(targets.map((entry) => [entry, entry.revision]));
    for (const entry of targets) {
      entry.status = 'pending';
      entry.error = null;
    }
    this.renderEntries(targets);

    for (let i = 0; i < targets.length; i += CHUNK_SIZE) {
      let contextFor = this.readPageContext();
      const chunk = targets.slice(i, i + CHUNK_SIZE).filter(entry => this.matchesSource(entry, revisions.get(entry), contextFor));
      if (!chunk.length) continue;
      const items: TranslationItem[] = chunk.map((entry) => ({
        key: entry.id, text: entry.originalText, documentContext: this.requestContext(entry, contextFor),
      }));
      try {
        const response = await this.translateItems(items, {
          domain: typeof location !== 'undefined' ? location.hostname : undefined,
          pageLanguage: this.config.pageLanguage,
        });
        if (!this._active || epoch !== this._modeEpoch) return;
        contextFor = this.readPageContext();
        if (response.actualProviderName) this.actualProvider = response.actualProviderName;
        for (const entry of chunk) {
          if (!this.matchesSource(entry, revisions.get(entry), contextFor)) continue;
          const text = response.results[entry.id];
          if (text !== undefined) {
            entry.translated = text;
            entry.status = 'done';
          } else {
            const err = response.errors[entry.id];
            entry.status = 'error';
            entry.error = err?.message ?? '翻译失败';
            this.lastError = entry.error;
          }
        }
      } catch (e) {
        if (!this._active || epoch !== this._modeEpoch) return;
        contextFor = this.readPageContext();
        const message = e instanceof Error ? e.message : String(e);
        for (const entry of chunk) {
          if (!this.matchesSource(entry, revisions.get(entry), contextFor)) continue;
          entry.status = 'error';
          entry.error = message;
        }
        this.lastError = message;
      }
      // The page may have been restored or the display mode switched while
      // awaiting; never apply stale results to a newer epoch.
      if (!this._active || epoch !== this._modeEpoch) return;
      const currentChunk = chunk.filter((entry) => revisions.get(entry) === entry.revision && entry.status !== 'pending');
      this.renderEntries(currentChunk);
      this.refreshTooltipForChunk(currentChunk);
      this.report();
    }
  }

  /** Streaming single-entry translation (spec 2.0 §7.3, on-demand hover). */
  private translateEntryStreaming(entry: NodeEntry): void {
    if (!this.matchesSource(entry, entry.revision)) return;
    const epoch = this._modeEpoch;
    const revision = entry.revision;
    entry.status = 'pending';
    entry.error = null;
    this.renderEntries([entry]);
    this.report();
    let accumulated = '';
    void this.translateItems([{ key: entry.id, text: entry.originalText, documentContext: this.requestContext(entry) }], {
      domain: typeof location !== 'undefined' ? location.hostname : undefined,
      pageLanguage: this.config.pageLanguage,
      onDelta: (_key, delta) => {
        if (!this._active || epoch !== this._modeEpoch || !this.matchesSource(entry, revision)) return;
        accumulated += delta;
        if (this.tooltip.currentTarget === entry.el) {
          if (this._mode === 'original_hover_translated') {
            this.tooltip.show(entry.el, accumulated, 'loading');
          } else if (this._mode === 'translated_hover_original') {
            this.tooltip.show(entry.el, entry.originalText, 'ready');
          }
        }
      },
    })
      .then((response) => {
        if (!this._active || epoch !== this._modeEpoch || !this.matchesSource(entry, revision)) return;
        this.actualProvider = response.actualProviderName ?? null;
        const text = response.results[entry.id];
        if (text !== undefined) {
          entry.translated = text;
          entry.status = 'done';
        } else {
          const err = response.errors[entry.id];
          entry.status = 'error';
          entry.error = err?.message ?? '流式连接中断';
          this.lastError = entry.error;
        }
        this.renderEntries([entry]);
        this.refreshTooltipForChunk([entry]);
        this.report();
      })
      .catch((e: unknown) => {
        if (!this._active || epoch !== this._modeEpoch || !this.matchesSource(entry, revision)) return;
        entry.status = 'error';
        entry.error = e instanceof Error ? e.message : String(e);
        this.lastError = entry.error;
        this.renderEntries([entry]);
        this.report();
      });
  }

  private refreshTooltipForChunk(chunk: NodeEntry[]): void {
    const current = this.tooltip.currentTarget;
    if (!current) return;
    const entry = chunk.find((e) => e.el === current);
    if (!entry) return;
    if (!this.hoverModeActive()) {
      this.tooltip.hideNow();
      return;
    }
    if (this._mode === 'translated_hover_original') {
      this.tooltip.show(entry.el, entry.originalText, 'ready');
      return;
    }
    if (entry.status === 'done' && entry.translated !== null) {
      this.tooltip.show(entry.el, entry.translated, 'ready');
    } else if (entry.status === 'pending') {
      this.tooltip.show(entry.el, '', 'loading');
    } else if (entry.status === 'error') {
      this.tooltip.show(entry.el, entry.error ?? '翻译失败', 'error');
    }
  }

  /* ------------------------- recycled nodes (virtual lists) ------------------- */

  /**
   * Detect entries whose element text changed under us (virtual scroll
   * recycling) and reset them for re-translation (spec 2.0 §6.3).
   * Returns true when anything changed.
   *
   * Restore only owned wrappers and replacement nodes before taking a
   * fresh snapshot. Detached originals may also be edited by a framework.
   */
  detectRecycledNodes(dispatch = true): boolean {
    if (this._detectingRecycle) return false;
    this._detectingRecycle = true;
    let changed = false;
    try {
      const contextFor = this.readPageContext();
      const exclude = this.config.rule?.excludeSelectors ?? [];
      for (const entry of this.entries.values()) {
        if (!entry.el.isConnected) continue;
        if (!isReadableRegion(entry.el, this.config.rule)) {
          this.removeEntry(entry);
          changed = true;
          continue;
        }
        const originalsChanged = this.changedOriginals.delete(entry) || !!entry.originalWatcher?.takeRecords().length;
        const sameLabel = !entry.contextStamp || entry.contextStamp === JSON.stringify(contextFor(entry.el) ?? null);
        if (sameLabel && sourceTextOf(entry.el, exclude) === this.expectedText(entry) &&
            !(originalsChanged && entry.originalNodes)) continue;
        restoreOriginal(entry);
        const current = sourceTextOf(entry.el, exclude);
        if (!current) {
          this.removeEntry(entry);
          changed = true;
          continue;
        }
        if (sameLabel && current === entry.originalText && !entry.inlineSegments) {
          this.renderEntries([entry]);
          continue;
        }
        entry.contextStamp = undefined;
        entry.inlineSegments = null;
        entry.inlineDegraded = false;
        removeBilingualBlock(entry);
        entry.translated = null;
        entry.error = null;
        entry.status = 'idle';
        entry.revision += 1;
        entry.originalText = current;
        entry.textHash = hashText(current);
        changed = true;
      }
      if (changed && this._active && dispatch) {
        this.scan();
        if (this._mode === 'inline') {
          void this.translateInline();
        } else {
          const idle = this.gateViewport(this.entriesWithStatus(['idle']));
          if (idle.length > 0) void this.fetchTranslations(idle);
          this.renderAll();
        }
        this.report();
      }
    } finally {
      this._detectingRecycle = false;
    }
    return changed;
  }

  private expectedText(entry: NodeEntry): string {
    if (isMenuChrome(entry.el)) return entry.originalText;
    if (!this._active || this._mode === null || this._mode === 'original') {
      return entry.originalText;
    }
    if (this._mode === 'translated' || this._mode === 'translated_hover_original') {
      return entry.status === 'done' && entry.translated !== null
        ? entry.translated
        : entry.originalText;
    }
    // bilingual / hover / inline keep the original visible.
    return entry.originalText;
  }

  /* --------------------------------- rendering -------------------------------- */

  private renderEntries(list: Iterable<NodeEntry>): void {
    for (const entry of list) {
      if (!entry.el.isConnected) {
        // Keep detached entries until restore or re-mount. Their detached
        // originals let recycle detection distinguish a host rewrite from
        // stale translated text.
        removeBilingualBlock(entry);
        continue;
      }
      if (this._mode === 'inline' && entry.inlineSegments) {
        this.renderInlineEntry(entry);
      } else {
        renderEntry(entry, this._mode);
      }
      this.watchDetachedOriginal(entry);
    }
  }

  private renderAll(): void {
    this.renderEntries([...this.entries.values()]);
  }

  private watchDetachedOriginal(entry: NodeEntry): void {
    if (entry.originalWatcher || entry.inlineSegments || !entry.originalNodes?.length) return;
    if (entry.originalNodes.some(node => node.isConnected)) return;
    if (typeof MutationObserver === 'undefined') return;
    const mo = new MutationObserver(() => {
      if (entry.originalWatcher !== mo) return;
      this.changedOriginals.add(entry);
      this.detectRecycledNodes();
    });
    for (const node of entry.originalNodes!) {
      mo.observe(node, { characterData: true, subtree: true, childList: true });
    }
    entry.originalWatcher = mo;
  }

  private renderInlineEntry(entry: NodeEntry): void {
    if (!entry.inlineSegments) return;
    this.syncInlineState(entry);
    ensureStylesFor(entry.el);
    for (const seg of entry.inlineSegments) {
      if (!seg.dstEl) continue;
      seg.dstEl.classList.remove('wt-inline-error', 'wt-inline-pending');
      if (seg.status === 'done' && seg.translated !== null) {
        seg.dstEl.textContent = seg.translated;
      } else if (seg.status === 'error') {
        seg.dstEl.textContent = `〔翻译失败〕`;
        seg.dstEl.classList.add('wt-inline-error');
      } else if (seg.status === 'pending') {
        seg.dstEl.textContent = '…';
        seg.dstEl.classList.add('wt-inline-pending');
      } else {
        seg.dstEl.textContent = '…';
      }
    }
  }

  private report(): void {
    this.onStateChange?.(this.state());
  }

  /* ------------------------------ hover & clicks ------------------------------ */

  // Mouse transitions within one shadow tree are not dispatched to the
  // document when both related targets would be retargeted to the host.
  private hoverRoots = new Set<ShadowRoot>();

  private syncHoverRoots(): void {
    const roots = new Set<ShadowRoot>();
    for (const { el } of this.entries.values()) {
      const root = el.getRootNode();
      if (root instanceof ShadowRoot) roots.add(root);
    }
    for (const root of this.hoverRoots) {
      if (roots.has(root)) continue;
      root.removeEventListener('mouseover', this.onMouseOver);
      root.removeEventListener('mouseout', this.onMouseOut);
    }
    for (const root of roots) {
      if (this.hoverRoots.has(root)) continue;
      root.addEventListener('mouseover', this.onMouseOver);
      root.addEventListener('mouseout', this.onMouseOut);
    }
    this.hoverRoots = roots;
  }

  init(): void {
    document.addEventListener('mouseover', this.onMouseOver);
    document.addEventListener('mouseout', this.onMouseOut);
    document.addEventListener('click', this.onClick);
  }

  private hoverModeActive(): boolean {
    return (
      this._active &&
      (this._mode === 'translated_hover_original' || this._mode === 'original_hover_translated')
    );
  }

  private findEntry(target: EventTarget | null): NodeEntry | null {
    if (!(target instanceof Element)) return null;
    const el = target.closest(`[${DATA_ATTR}]`);
    if (!el || el.classList.contains(BILINGUAL_CLASS)) return null;
    const id = el.getAttribute(DATA_ATTR);
    const entry = id ? this.entries.get(id) : undefined;
    return entry?.el === el ? entry : null;
  }

  private onMouseOver = (e: Event): void => {
    if (!(e instanceof MouseEvent) || !this.hoverModeActive()) return;
    const origin = e.composedPath()[0] ?? e.target;
    if (!(origin instanceof Element) || origin.getRootNode() !== e.currentTarget) return;
    const entry = this.findEntry(origin);
    if (!entry || !isReadableRegion(entry.el, this.config.rule)) return;

    if (this._mode === 'translated_hover_original') {
      this.tooltip.show(entry.el, entry.originalText, 'ready');
      return;
    }
    // original_hover_translated
    if (entry.status === 'done' && entry.translated !== null) {
      this.tooltip.show(entry.el, entry.translated, 'ready');
    } else if (entry.status === 'pending') {
      this.tooltip.show(entry.el, '', 'loading');
    } else if (entry.status === 'error') {
      this.tooltip.show(entry.el, entry.error ?? '翻译失败', 'error');
    } else {
      // Not translated yet — translate on demand while showing "translating".
      this.tooltip.show(entry.el, '', 'loading');
      if (this.config.streamingAvailable) {
        this.translateEntryStreaming(entry);
      } else {
        void this.fetchTranslations([entry]);
      }
    }
  };

  private onMouseOut = (e: Event): void => {
    if (!(e instanceof MouseEvent) || !this.hoverModeActive()) return;
    const origin = e.composedPath()[0] ?? e.target;
    if (!(origin instanceof Element) || origin.getRootNode() !== e.currentTarget) return;
    const from = this.findEntry(origin);
    const to = this.findEntry(e.relatedTarget);
    if (from && from === to) return; // still inside the same entry
    this.tooltip.hide();
  };

  /** Click-to-retry on failed bilingual blocks. */
  private onClick = (e: MouseEvent): void => {
    const hit = e.composedPath()[0] ?? e.target;
    const target = hit instanceof Element ? hit.closest('.wt-bilingual-error') : null;
    if (!target) return;
    const id = target.getAttribute(DATA_ATTR);
    const entry = id ? this.entries.get(id) : null;
    if (entry?.bilingualEl === target && this.matchesSource(entry, entry.revision)) void this.fetchTranslations([entry]);
  };
}
