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
    if (this.active.has(page)) return;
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
      const job = this.queued.shift()!;
      if (this.active.has(job.page)) continue;
      this.active.add(job.page);
      void this.run(job).finally(() => {
        this.active.delete(job.page);
        this.onFinished?.();
        this.drain();
      });
    }
  }
}
