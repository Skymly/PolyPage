import { describe, expect, it } from 'vitest';
import { PageTranslationQueue } from '../src/viewer/pdf/pageTranslationQueue';

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void;
  return { promise: new Promise<void>((r) => { resolve = r; }), resolve };
}

describe('PageTranslationQueue', () => {
  it('keeps mode changes, retry and resume jobs under one page-level limit', async () => {
    let running = 0;
    let peak = 0;
    const gates = new Map<number, { resolve: () => void }>();
    const finished: number[] = [];
    const queue = new PageTranslationQueue<number, string>(
      () => 1,
      async ({ page }) => {
        running++;
        peak = Math.max(peak, running);
        const gate = deferred();
        gates.set(page, gate);
        await gate.promise;
        running--;
        finished.push(page);
      },
    );

    queue.enqueue(1);
    queue.enqueue(2, true);
    queue.enqueue(3, true);
    queue.drain();
    expect(queue.activeCount).toBe(1);
    expect(peak).toBe(1);

    gates.get(1)!.resolve();
    await Promise.resolve();
    await Promise.resolve();
    expect(queue.activeCount).toBe(1);
    expect(peak).toBe(1);

    gates.get(2)!.resolve();
    await Promise.resolve();
    await Promise.resolve();
    gates.get(3)!.resolve();
    await Promise.resolve();
    await Promise.resolve();
    expect(finished).toEqual([1, 2, 3]);
    expect(peak).toBe(1);
  });

  it('defers one broad retry until the active page finishes without blocking other pages', async () => {
    const gate = deferred();
    const jobs: Array<{ page: number; includeOffscreen: boolean; subset?: string[] }> = [];
    const queue = new PageTranslationQueue<number, string>(() => 2, async job => {
      jobs.push(job);
      if (jobs.length === 1) await gate.promise;
    });
    queue.enqueue(1, false, ['p0']);
    queue.drain();
    queue.enqueue(1, true);
    queue.enqueue(1, true);
    queue.enqueue(1, false, ['p1']);
    queue.enqueue(2);
    queue.drain();
    expect(jobs.map(job => job.page)).toEqual([1, 2]);
    expect(queue.activeCount).toBe(2);
    gate.resolve();
    await gate.promise;
    await Promise.resolve();
    expect(jobs).toHaveLength(3);
    expect(jobs[2]).toEqual({ page: 1, includeOffscreen: true, subset: undefined });
    await Promise.resolve();
    expect(queue.activeCount).toBe(0);
  });

  it('merges repeated jobs for a page without losing a broader retry', () => {
    const jobs: Array<{ page: number; includeOffscreen: boolean; subset?: string[] }> = [];
    const queue = new PageTranslationQueue<number, string>(
      () => 1,
      async (job) => { jobs.push(job); },
    );
    queue.enqueue(4, false, ['p1']);
    queue.enqueue(4, true, ['p2']);
    queue.enqueue(4, true);
    queue.drain();
    expect(jobs).toEqual([{ page: 4, includeOffscreen: true, subset: undefined }]);
  });

  it('keeps a broad queued job broad when a later resume names a subset', () => {
    const jobs: Array<{ subset?: string[] }> = [];
    const queue = new PageTranslationQueue<number, string>(
      () => 1,
      async (job) => { jobs.push(job); },
    );
    queue.enqueue(5);
    queue.enqueue(5, true, ['p9']);
    queue.drain();
    expect(jobs).toEqual([{ page: 5, includeOffscreen: true, subset: undefined }]);
  });
});
