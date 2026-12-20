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
