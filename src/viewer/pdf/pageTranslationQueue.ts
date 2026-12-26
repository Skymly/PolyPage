/**
 * Page-level translation limiter for the PDF viewer.
 *
 * Translation requests can originate from visibility scheduling, mode changes,
 * retry buttons, resume broadcasts and per-paragraph retry links. Keeping the
 * limiter independent from the DOM makes every entry point share one bound.
 */
export interface PageTranslationJob<TPage, TItem> {
  page: TPage;
  includeOffscreen: boolean;
  subset?: TItem[];
}

export class PageTranslationQueue<TPage, TItem> {
  private readonly queued: PageTranslationJob<TPage, TItem>[] = [];
  private readonly active = new Set<TPage>();

  constructor(
    private readonly limit: () => number,
    private readonly run: (job: PageTranslationJob<TPage, TItem>) => Promise<void>,
    private readonly onFinished?: () => void,
  ) {}

  get activeCount(): number {
    return this.active.size;
  }

  isActive(page: TPage): boolean {
    return this.active.has(page);
  }

  enqueue(page: TPage, includeOffscreen = false, subset?: TItem[]): void {
    const existing = this.queued.find((job) => job.page === page);
    if (existing) {
      existing.includeOffscreen ||= includeOffscreen;
      if (!subset) existing.subset = undefined;
      else if (existing.subset !== undefined) {
        existing.subset = [...new Set([...existing.subset, ...subset])];
      }
      return;
    }
    this.queued.push({ page, includeOffscreen, subset });
  }

  drain(): void {
    while (this.active.size < Math.max(1, Math.floor(this.limit())) && this.queued.length > 0) {
      // A retry can arrive while a later batch is still in flight. Merge
      // those requests, but let other pages use the remaining slots.
      const next = this.queued.findIndex(job => !this.active.has(job.page));
      if (next === -1) return;
      const [job] = this.queued.splice(next, 1);
      this.active.add(job.page);
      void this.run(job).finally(() => {
        this.active.delete(job.page);
        this.onFinished?.();
        this.drain();
      });
    }
  }
}
