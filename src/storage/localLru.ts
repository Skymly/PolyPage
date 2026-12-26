/** One queue per storage namespace, shared by all background adapters. Entity
 * writes and the new index use one storage.set; physical removals follow it.
 * A restarted worker (or the first operation after a failed removal) reconciles
 * the keys before serving reads. Only committed entries can be returned. */
export class LocalLru<T> {
  private queue = Promise.resolve();
  private reconciled = false;

  constructor(
    private readonly indexKey: string,
    private readonly prefix: string,
    private readonly capacity: number,
  ) {}

  private run<R>(fn: () => Promise<R>): Promise<R> {
    const result = this.queue.then(fn);
    this.queue = result.then(() => undefined, () => { this.reconciled = false; });
    return result;
  }

  private async keys(): Promise<string[]> {
    const storage = chrome.storage.local;
    const keys = typeof storage.getKeys === 'function'
      ? await storage.getKeys() : Object.keys(await storage.get(null));
    return keys.filter(key => key.startsWith(this.prefix));
  }

  private async order(): Promise<string[]> {
    const index = (await chrome.storage.local.get(this.indexKey))[this.indexKey];
    const previous = Array.isArray(index?.order) ? index.order as string[] : [];
    if (this.reconciled) return previous;
    const keys = new Set(await this.keys());
    const order = uniqueKeepOrder(previous.filter(h => typeof h === 'string' && keys.has(this.prefix + h)))
      .slice(-this.capacity);
    for (const h of order) keys.delete(this.prefix + h);
    if (previous.length !== order.length) await chrome.storage.local.set({ [this.indexKey]: { order } });
    if (keys.size) await chrome.storage.local.remove([...keys]);
    this.reconciled = true;
    return order;
  }

  get(hashes: string[]): Promise<Map<string, T>> {
    return this.run(async () => {
      const order = await this.order();
      const indexed = new Set(order);
      const wanted = uniqueKeepOrder(hashes.filter(h => indexed.has(h)));
      const hits = new Map<string, T>();
      if (!wanted.length) return hits;
      const values = await chrome.storage.local.get(wanted.map(h => this.prefix + h));
      for (const h of wanted) {
        const entry = values[this.prefix + h];
        if (entry != null) hits.set(h, entry as T);
      }
      const next = order.filter(h => !hits.has(h));
      next.push(...hits.keys());
      if (next.some((h, i) => order[i] !== h)) await chrome.storage.local.set({ [this.indexKey]: { order: next } });
      return hits;
    });
  }

  put(entries: Map<string, T>): Promise<void> {
    return this.run(async () => {
      const { order, evict } = applyLruTouch(await this.order(), [...entries.keys()], this.capacity);
      const values: Record<string, unknown> = { [this.indexKey]: { order } };
      for (const h of order) if (entries.has(h)) values[this.prefix + h] = entries.get(h);
      await chrome.storage.local.set(values);
      if (evict.length) await chrome.storage.local.remove(evict.map(h => this.prefix + h));
    });
  }

  delete(hashes: string[]): Promise<void> {
    return this.run(async () => {
      const deleted = new Set(hashes);
      const order = (await this.order()).filter(h => !deleted.has(h));
      await chrome.storage.local.set({ [this.indexKey]: { order } });
      await chrome.storage.local.remove(hashes.map(h => this.prefix + h));
    });
  }

  size(): Promise<number> {
    return this.run(async () => (await this.order()).length);
  }

  clear(): Promise<void> {
    return this.run(async () => {
      await chrome.storage.local.remove([this.indexKey, ...await this.keys()]);
      this.reconciled = true;
    });
  }
}

export function uniqueKeepOrder(items: string[]): string[] {
  return [...new Set(items)];
}

export function applyLruTouch(order: string[], hashes: string[], maxEntries: number) {
  const touched = new Set(hashes);
  const next = uniqueKeepOrder(order).filter(h => !touched.has(h));
  next.push(...touched);
  const evict = next.splice(0, Math.max(0, next.length - maxEntries));
  return { order: next, evict };
}
