/**
 * Resume task table (spec 3.0 §8.4): persists in-flight translation tasks so
 * the background can rebuild the queue after a service-worker restart.
 *
 * Storage: IndexedDB (service worker context). The store backend is
 * injectable so unit tests run against an in-memory implementation.
 *
 * Semantics:
 *  - tasks are recorded `inflight` when submitted to the queue;
 *  - records are deleted on completion (cache idempotency covers re-runs);
 *  - `tabs.onRemoved` clears a tab's records;
 *  - total ring size capped at TASK_TABLE_MAX (oldest evicted).
 */
import { TASK_TABLE_MAX } from '../shared/constants';
import { openIndexedDb, type IdbOpenCache } from '../shared/idbOpen';
import type { ResumeReply, ResumeTask, TaskRecord } from '../shared/types';
import { hashText } from '../shared/utils';

export interface TaskStore {
  /** All rows in one transaction. Legacy injected stores can implement add alone. */
  addMany?(records: TaskRecord[]): Promise<void>;
  add(record: TaskRecord): Promise<void>;
  deleteMany(match: (rec: TaskRecord) => boolean): Promise<void>;
  getAll(): Promise<TaskRecord[]>;
}

let taskRecordSequence = 0;

function newTaskRecordId(): string {
  if (typeof globalThis.crypto?.randomUUID === 'function') {
    return globalThis.crypto.randomUUID();
  }
  taskRecordSequence += 1;
  return `${Date.now()}-${taskRecordSequence}-${Math.random().toString(36).slice(2)}`;
}

function identity(record: TaskRecord): string | undefined {
  return record.recordId ?? (record.id === undefined ? undefined : `legacy:${record.id}`);
}

/** In-memory store for unit tests and environments without IndexedDB. */
export class MemoryTaskStore implements TaskStore {
  records: TaskRecord[] = [];

  async add(record: TaskRecord): Promise<void> {
    this.records.push({ ...record });
  }

  async deleteMany(match: (rec: TaskRecord) => boolean): Promise<void> {
    this.records = this.records.filter((r) => !match(r));
  }

  async getAll(): Promise<TaskRecord[]> {
    return this.records.map((r) => ({ ...r }));
  }
}

/** IndexedDB-backed store used by the service worker. */
export class IdbTaskStore implements TaskStore {
  private readonly cache: IdbOpenCache = { promise: null };

  constructor(private readonly dbName = 'polypage-tasktable') {}

  private open(): Promise<IDBDatabase> {
    return openIndexedDb(this.cache, this.dbName, 1, (db) => {
      if (!db.objectStoreNames.contains('tasks')) {
        const store = db.createObjectStore('tasks', { keyPath: 'id', autoIncrement: true });
        store.createIndex('by-tab', 'tabId', { unique: false });
      }
    });
  }

  private withStore<T>(
    mode: IDBTransactionMode,
    fn: (store: IDBObjectStore) => IDBRequest<T> | void,
  ): Promise<T> {
    return this.open().then(
      (db) =>
        new Promise<T>((resolve, reject) => {
          const tx = db.transaction('tasks', mode);
          const store = tx.objectStore('tasks');
          let request: IDBRequest<T> | void;
          try {
            request = fn(store);
          } catch (error) {
            // Synchronous failures (e.g. DataCloneError) do not abort an IDB
            // transaction automatically. Roll back earlier queued writes too.
            tx.abort();
            reject(error);
            return;
          }
          let result: T;
          if (request) {
            request.onsuccess = () => {
              result = request.result;
            };
          }
          tx.oncomplete = () => resolve(result);
          tx.onerror = () => reject(tx.error ?? new Error('IndexedDB transaction failed'));
          tx.onabort = () => reject(tx.error ?? new Error('IndexedDB transaction aborted'));
        }),
    );
  }

  async add(record: TaskRecord): Promise<void> {
    await this.addMany([record]);
  }

  async addMany(records: TaskRecord[]): Promise<void> {
    await this.withStore('readwrite', store => {
      for (const record of records) store.add({ ...record });
    });
  }

  async deleteMany(match: (rec: TaskRecord) => boolean): Promise<void> {
    await this.withStore('readwrite', (store) => {
      const cursorReq = store.openCursor();
      cursorReq.onsuccess = () => {
        const cursor = cursorReq.result;
        if (!cursor) return;
        const value = cursor.value as TaskRecord;
        if (match(value)) cursor.delete();
        cursor.continue();
      };
    });
  }

  async getAll(): Promise<TaskRecord[]> {
    return this.withStore('readonly', (store) => store.getAll() as IDBRequest<TaskRecord[]>);
  }
}

/** High-level task table with ring eviction and resume queries. */
export class TaskTable {
  // Tag at insertion, before a concurrent viewer pull can see the first row.
  // The next service-worker instance can recover every previous generation.
  private readonly generation = `${newTaskRecordId()}:`;
  private sequence = 0;

  constructor(
    private readonly store: TaskStore,
    private readonly maxRecords: number = TASK_TABLE_MAX,
  ) {}

  /** Record tasks that are about to be sent to a provider. */
  async markInflight(
    tabId: number,
    frameId: number,
    items: { key: string; text: string }[],
    pageUrl?: string,
  ): Promise<string[]> {
    const ts = Date.now();
    const records = items.map(item => ({
      recordId: this.generation + ++this.sequence,
      tabId,
      frameId,
      taskKey: item.key,
      textHash: hashText(item.text),
      ...(pageUrl ? { pageUrl } : {}),
      state: 'inflight' as const,
      ts,
    }));
    if (this.store.addMany) {
      await this.store.addMany(records);
    } else {
      try {
        for (const row of records) await this.store.add(row);
      } catch (error) {
        await this.removeRecords(records);
        throw error;
      }
    }
    // Eviction is independent of assigning completion tokens to committed rows.
    await this.prune().catch(() => undefined);
    return records.map(row => row.recordId);
  }

  /** Delete completed tasks (idempotent: absent records are fine). */
  async markDone(tabId: number, keys: string[], frameId?: number, recordIds?: string[]): Promise<void> {
    if (keys.length === 0 || recordIds?.length === 0) return;
    const keySet = new Set(keys);
    const ids = recordIds && new Set(recordIds);
    await this.store.deleteMany(
      (r) =>
        r.tabId === tabId &&
        (!ids || (!!r.recordId && ids.has(r.recordId))) &&
        keySet.has(r.taskKey) &&
        (frameId === undefined || r.frameId === frameId),
    );
  }

  /** All in-flight records, oldest first. */
  async listInflight(): Promise<TaskRecord[]> {
    const all = await this.store.getAll();
    return all
      .filter((r) => r.state === 'inflight')
      .sort((a, b) => a.ts - b.ts);
  }

  async listRecoverable(): Promise<TaskRecord[]> {
    return (await this.listInflight()).filter(record => !record.recordId?.startsWith(this.generation));
  }

  /** Clear every record of a closed tab. */
  async removeTab(tabId: number): Promise<void> {
    await this.store.deleteMany((r) => r.tabId === tabId);
  }

  async count(): Promise<number> {
    return (await this.store.getAll()).length;
  }

  /** Pushes are matched against a captured snapshot. Pulls cross two messages
   * and must echo row identities to exclude writes between read and reply. */
  async acknowledge(snapshot: TaskRecord[], reply?: ResumeReply, requireId = false): Promise<void> {
    if (reply?.ok !== true || !Array.isArray(reply.acceptedTasks)) return;
    const signature = (key: string, hash: string, id?: string) => JSON.stringify([key, hash, requireId ? id : null]);
    const accepted = new Set(reply.acceptedTasks
      .filter(t => typeof t?.key === 'string' && typeof t.textHash === 'string' &&
        (!requireId || typeof t.recordId === 'string'))
      .map(t => signature(t.key, t.textHash, t.recordId)));
    await this.removeRecords(snapshot.filter(r =>
      r.state === 'inflight' && accepted.has(signature(r.taskKey, r.textHash, identity(r)))));
  }

  /** Remove only records from a previously read resume snapshot. */
  async removeRecords(records: TaskRecord[]): Promise<void> {
    if (records.length === 0) return;
    const ids = new Set(records.map(identity).filter((id): id is string => !!id));
    const legacy = records.filter((record) => !identity(record));
    await this.store.deleteMany((record) => {
      const id = identity(record);
      if (id) return ids.has(id);
      return legacy.some(
        (candidate) =>
          candidate.tabId === record.tabId &&
          candidate.frameId === record.frameId &&
          candidate.taskKey === record.taskKey &&
          candidate.textHash === record.textHash &&
          candidate.pageUrl === record.pageUrl &&
          candidate.ts === record.ts,
      );
    });
  }

  /** Ring eviction: keep only the newest maxRecords entries. */
  private async prune(): Promise<void> {
    const all = await this.store.getAll();
    if (all.length <= this.maxRecords) return;
    const sorted = [...all].sort((a, b) => a.ts - b.ts);
    await this.removeRecords(sorted.slice(0, all.length - this.maxRecords));
  }
}

/** Drop inflight records that belong to a previous page of the same tab. */
export function resumePayloadForTab(
  records: TaskRecord[],
  pageUrl: string | undefined,
  includeIds = false,
): ResumeTask[] {
  return records
    .filter((r) => r.state === 'inflight')
    .filter((r) => !r.pageUrl || !pageUrl || r.pageUrl === pageUrl)
    .map((r) => ({ key: r.taskKey, textHash: r.textHash, ...(includeIds ? { recordId: identity(r) } : {}) }));
}

/** Build independent resume payloads so equal keys in different frames stay isolated. */
export function resumePayloadsByFrame(
  records: TaskRecord[],
  pageUrl: string | undefined,
): Map<number, Array<{ key: string; textHash: string }>> {
  const byFrame = new Map<number, Array<{ key: string; textHash: string }>>();
  for (const frameRecords of resumeRecordsByFrame(records, pageUrl).values()) {
    for (const record of frameRecords) {
      const tasks = byFrame.get(record.frameId) ?? [];
      tasks.push({ key: record.taskKey, textHash: record.textHash });
      byFrame.set(record.frameId, tasks);
    }
  }
  return byFrame;
}

export function resumeRecordsByFrame(
  records: TaskRecord[],
  pageUrl: string | undefined,
): Map<number, TaskRecord[]> {
  const byFrame = new Map<number, TaskRecord[]>();
  for (const record of records) {
    if (record.state !== 'inflight') continue;
    if (record.pageUrl && pageUrl && record.pageUrl !== pageUrl) continue;
    const tasks = byFrame.get(record.frameId) ?? [];
    tasks.push(record);
    byFrame.set(record.frameId, tasks);
  }
  return byFrame;
}
