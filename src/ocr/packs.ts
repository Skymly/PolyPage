/**
 * OCR additional language-pack catalog / download / delete (spec 4.1 pillar N).
 *
 * Packs are data files (tesseract .traineddata), never executable code.
 * Users must see the size declaration and opt in before any download.
 * Storage is IndexedDB (never chrome.storage.local). Bundled eng + chi_sim
 * stay in vendor/tessdata and are not managed here.
 */
import { DEFAULT_TESS_LANGS } from '../shared/constants';
import { openIndexedDb, type IdbOpenCache } from '../shared/idbOpen';

export const OCR_PACK_DB_NAME = 'polypage-ocrpacks';
export const OCR_PACK_STORE_NAME = 'packs';

/** Official tessdata_fast (LSTM integer) hosted on GitHub raw. Hashes pinned. */
export const TESSDATA_FAST_BASE =
  'https://raw.githubusercontent.com/tesseract-ocr/tessdata_fast/main';

export interface OcrPackMeta {
  id: string;
  name: string;
  bytes: number;
  sha256: string;
  url: string;
}

export const OCR_PACK_CATALOG: readonly OcrPackMeta[] = [
  {
    id: 'jpn',
    name: 'Japanese',
    bytes: 2471260,
    sha256: '1f5de9236d2e85f5fdf4b3c500f2d4926f8d9449f28f5394472d9e8d83b91b4d',
    url: `${TESSDATA_FAST_BASE}/jpn.traineddata`,
  },
  {
    id: 'kor',
    name: 'Korean',
    bytes: 1677415,
    sha256: '6b85e11d9bbf07863b97b3523b1b112844c43e713df8b66418a081fd1060b3b2',
    url: `${TESSDATA_FAST_BASE}/kor.traineddata`,
  },
  {
    id: 'fra',
    name: 'French',
    bytes: 1130365,
    sha256: 'ced037562e8c80c13122dece28dd477d399af80911a28791a66a63ac1e3445ca',
    url: `${TESSDATA_FAST_BASE}/fra.traineddata`,
  },
  {
    id: 'deu',
    name: 'German',
    bytes: 1525436,
    sha256: '19d219bbb6672c869d20a9636c6816a81eb9a71796cb93ebe0cb1530e2cdb22d',
    url: `${TESSDATA_FAST_BASE}/deu.traineddata`,
  },
];

export type OcrPackStatusId = 'absent' | 'downloading' | 'ready' | 'error';

export interface OcrPackStatus {
  id: string;
  name: string;
  bytes: number;
  status: OcrPackStatusId;
  received?: number;
  error?: string;
  bundled?: boolean;
}

export interface StoredOcrPack {
  id: string;
  sha256: string;
  bytes: number;
  data: ArrayBuffer;
  ts: number;
}

export interface OcrPackStore {
  get(id: string): Promise<StoredOcrPack | undefined>;
  put(pack: StoredOcrPack): Promise<void>;
  delete(id: string): Promise<void>;
  listIds(): Promise<string[]>;
}

export type PackFetch = (
  url: string,
  init: { signal?: AbortSignal; onProgress?: (received: number, total: number) => void; maxBytes?: number },
) => Promise<ArrayBuffer>;

/** Hard cap for a single pack fetch (M-63). */
export const OCR_PACK_HARD_MAX_BYTES = 20 * 1024 * 1024;

export function packMaxBytes(catalogBytes: number): number {
  const soft = Math.max(catalogBytes * 2, 1024 * 1024);
  return Math.min(soft, OCR_PACK_HARD_MAX_BYTES);
}

export class MemoryOcrPackStore implements OcrPackStore {
  readonly map = new Map<string, StoredOcrPack>();

  async get(id: string): Promise<StoredOcrPack | undefined> {
    const row = this.map.get(id);
    return row ? { ...row, data: row.data.slice(0) } : undefined;
  }

  async put(pack: StoredOcrPack): Promise<void> {
    this.map.set(pack.id, { ...pack, data: pack.data.slice(0) });
  }

  async delete(id: string): Promise<void> {
    this.map.delete(id);
  }

  async listIds(): Promise<string[]> {
    return [...this.map.keys()];
  }
}

export class IdbOcrPackStore implements OcrPackStore {
  private readonly cache: IdbOpenCache = { promise: null };

  constructor(private readonly dbName = OCR_PACK_DB_NAME) {}

  private open(): Promise<IDBDatabase> {
    return openIndexedDb(this.cache, this.dbName, 1, (db) => {
      if (!db.objectStoreNames.contains(OCR_PACK_STORE_NAME)) {
        db.createObjectStore(OCR_PACK_STORE_NAME, { keyPath: 'id' });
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
          const tx = db.transaction(OCR_PACK_STORE_NAME, mode);
          const store = tx.objectStore(OCR_PACK_STORE_NAME);
          const request = fn(store);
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

  async get(id: string): Promise<StoredOcrPack | undefined> {
    const value = await this.withStore<StoredOcrPack | undefined>('readonly', (store) => store.get(id));
    return value ?? undefined;
  }

  async put(pack: StoredOcrPack): Promise<void> {
    await this.withStore('readwrite', (store) => {
      store.put(pack);
    });
  }

  async delete(id: string): Promise<void> {
    await this.withStore('readwrite', (store) => {
      store.delete(id);
    });
  }

  async listIds(): Promise<string[]> {
    const keys = await this.withStore<IDBValidKey[]>('readonly', (store) => store.getAllKeys());
    return (keys ?? []).map(String);
  }
}

export function catalogPack(id: string): OcrPackMeta | undefined {
  return OCR_PACK_CATALOG.find((p) => p.id === id);
}

export function formatPackMegabytes(bytes: number): string {
  return (bytes / (1024 * 1024)).toFixed(1) + ' MB';
}

export function knownPackId(id: string): boolean {
  return OCR_PACK_CATALOG.some((p) => p.id === id);
}

export async function sha256Hex(data: ArrayBuffer): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', data);
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

export async function defaultPackFetch(
  url: string,
  init: { signal?: AbortSignal; onProgress?: (received: number, total: number) => void; maxBytes?: number } = {},
): Promise<ArrayBuffer> {
  const maxBytes = init.maxBytes ?? OCR_PACK_HARD_MAX_BYTES;
  const res = await fetch(url, { signal: init.signal, credentials: 'omit' });
  if (!res.ok) {
    throw new Error('download failed HTTP ' + res.status);
  }
  const declared = Number(res.headers.get('content-length') ?? 0);
  if (declared > 0 && declared > maxBytes) {
    throw new Error('OCR pack exceeds size limit');
  }
  if (!res.body || !init.onProgress) {
    const data = await res.arrayBuffer();
    if (data.byteLength > maxBytes) throw new Error('OCR pack exceeds size limit');
    return data;
  }
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let received = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (value) {
      received += value.byteLength;
      if (received > maxBytes) {
        await reader.cancel();
        throw new Error('OCR pack exceeds size limit');
      }
      chunks.push(value);
      init.onProgress(received, declared);
    }
  }
  const out = new Uint8Array(received);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out.buffer;
}

export class OcrPackManager {
  readonly progress = new Map<string, OcrPackStatus>();
  private readonly inflight = new Map<string, Promise<StoredOcrPack>>();
  private writes = Promise.resolve();

  constructor(
    private readonly store: OcrPackStore,
    private readonly fetchImpl: PackFetch = defaultPackFetch,
    private readonly catalog: readonly OcrPackMeta[] = OCR_PACK_CATALOG,
    private readonly setEnabled?: (id: string, enabled: boolean) => Promise<void>,
  ) {}

  private meta(id: string): OcrPackMeta | undefined {
    return this.catalog.find((p) => p.id === id);
  }

  async status(): Promise<OcrPackStatus[]> {
    await this.writes;
    const ready = new Set(await this.store.listIds());
    return [
      ...DEFAULT_TESS_LANGS.map((id) => ({
        id,
        name: id === 'eng' ? 'English (bundled)' : 'Simplified Chinese (bundled)',
        bytes: 0,
        status: 'ready' as const,
        bundled: true,
      })),
      ...this.catalog.map((meta) => {
        const live = this.progress.get(meta.id);
        if (live && (live.status === 'downloading' || live.status === 'error')) return live;
        return {
          id: meta.id,
          name: meta.name,
          bytes: meta.bytes,
          status: ready.has(meta.id) ? ('ready' as const) : ('absent' as const),
        };
      }),
    ];
  }

  async download(id: string, signal?: AbortSignal): Promise<StoredOcrPack> {
    const pending = this.inflight.get(id);
    if (pending) return pending;
    const run = this.downloadOnce(id, signal).finally(() => {
      this.inflight.delete(id);
    });
    this.inflight.set(id, run);
    return run;
  }

  private async downloadOnce(id: string, signal?: AbortSignal): Promise<StoredOcrPack> {
    const meta = this.meta(id);
    if (!meta) throw new Error('unknown OCR pack: ' + id);
    this.progress.set(id, {
      id,
      name: meta.name,
      bytes: meta.bytes,
      status: 'downloading',
      received: 0,
    });
    try {
      const data = await this.fetchImpl(meta.url, {
        signal,
        maxBytes: packMaxBytes(meta.bytes),
        onProgress: (received, total) => {
          this.progress.set(id, {
            id,
            name: meta.name,
            bytes: total || meta.bytes,
            status: 'downloading',
            received,
          });
        },
      });
      if (data.byteLength > packMaxBytes(meta.bytes)) {
        throw new Error('OCR pack exceeds size limit');
      }
      const digest = await sha256Hex(data);
      if (digest !== meta.sha256) {
        throw new Error('OCR pack hash mismatch');
      }
      const pack: StoredOcrPack = {
        id,
        sha256: digest,
        bytes: data.byteLength,
        data,
        ts: Date.now(),
      };
      await this.commit(id, pack);
      this.progress.set(id, { id, name: meta.name, bytes: pack.bytes, status: 'ready' });
      return pack;
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e);
      this.progress.set(id, {
        id,
        name: meta.name,
        bytes: meta.bytes,
        status: 'error',
        error: message,
      });
      throw e instanceof Error ? e : new Error(message);
    }
  }

  async remove(id: string): Promise<void> {
    const meta = this.meta(id);
    if (!meta) throw new Error('unknown OCR pack: ' + id);
    await this.inflight.get(id)?.catch(() => undefined);
    await this.commit(id);
    this.progress.delete(id);
  }

  private serialize<T>(op: () => Promise<T>): Promise<T> {
    const work = this.writes.then(op);
    this.writes = work.then(() => undefined, () => undefined);
    return work;
  }

  /** Downloads run concurrently. Serialize publication and restore the old
   * file if the separate settings store rejects an enable/disable change. */
  private commit(id: string, pack?: StoredOcrPack): Promise<void> {
    return this.serialize(async () => {
      const previous = await this.store.get(id);
      if (pack) await this.store.put(pack);
      else await this.store.delete(id);
      try {
        if (!pack) await clearTesseractLangCache(id);
        await this.setEnabled?.(id, !!pack);
      } catch (error) {
        if (previous) await this.store.put(previous);
        else await this.store.delete(id);
        throw error;
      }
    });
  }

  getReady(id: string): Promise<StoredOcrPack | undefined> {
    return this.serialize(() => this.readVerified(id));
  }

  private async readVerified(id: string): Promise<StoredOcrPack | undefined> {
    const pack = await this.store.get(id);
    if (!pack) return undefined;
    const meta = this.meta(id);
    if (!meta || pack.sha256 !== meta.sha256 || pack.data.byteLength !== pack.bytes ||
        await sha256Hex(pack.data) !== meta.sha256) {
      await this.store.delete(id);
      this.progress.delete(id);
      await clearTesseractLangCache(id);
      return undefined;
    }
    return pack;
  }

  async readyIds(): Promise<string[]> {
    await this.writes;
    return this.store.listIds();
  }

  async prepare(requested: string[], extraLangs: string[]): Promise<{ langs: string[]; missing: string[] }> {
    const ready: string[] = [];
    for (const id of new Set([...requested, ...extraLangs])) {
      if (!this.meta(id)) continue;
      // A removal during verification must also clear this seed. Keep both
      // operations in the publication queue so stale bytes cannot reappear.
      await this.serialize(async () => {
        const pack = await this.readVerified(id);
        if (!pack) return;
        await seedTesseractLangCache(id, pack.data);
        ready.push(id);
      });
    }
    return resolveTessLangs(requested, extraLangs, ready);
  }
}

/**
 * Compose tesseract lang from bundled defaults + ready extra packs.
 * Missing extras are dropped (never throw).
 */
export async function resolveTessLangs(
  requested: string[] | undefined,
  extrasEnabled: string[],
  readyIds: string[],
): Promise<{ langs: string[]; missing: string[] }> {
  const ready = new Set(readyIds);
  const wanted = new Set<string>();
  for (const id of DEFAULT_TESS_LANGS) wanted.add(id);
  for (const id of requested ?? []) {
    if (typeof id === 'string' && id.trim() !== '') wanted.add(id.trim());
  }
  for (const id of extrasEnabled) {
    if (knownPackId(id)) wanted.add(id);
  }
  const langs: string[] = [];
  const missing: string[] = [];
  for (const id of wanted) {
    if (DEFAULT_TESS_LANGS.includes(id) || ready.has(id)) langs.push(id);
    else missing.push(id);
  }
  if (langs.length === 0) langs.push(...DEFAULT_TESS_LANGS);
  return { langs, missing };
}

/** Log-ready copy when extras were requested but not installed (M-89). */
export function ocrMissingPackMessage(missing: string[]): string | null {
  if (missing.length === 0) return null;
  return `未安装的 OCR 语言包已跳过：${missing.join('、')}`;
}

/**
 * Drop a seeded tesseract.js idb-keyval traineddata entry (M-63).
 */
export async function clearTesseractLangCache(lang: string): Promise<void> {
  return updateTesseractCache(lang);
}

/**
 * Seed tesseract.js idb-keyval cache so createWorker can load extra langs
 * without fetching them from langPath (vendor/tessdata only has eng/chi_sim).
 */
export async function seedTesseractLangCache(lang: string, data: ArrayBuffer): Promise<void> {
  return updateTesseractCache(lang, data);
}

async function updateTesseractCache(lang: string, data?: ArrayBuffer): Promise<void> {
  if (typeof indexedDB === 'undefined') return;
  await new Promise<void>((resolve, reject) => {
    const req = indexedDB.open('keyval-store', 1);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains('keyval')) db.createObjectStore('keyval');
    };
    req.onerror = () => reject(req.error ?? new Error('tesseract cache open failed'));
    req.onsuccess = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains('keyval')) {
        db.close();
        resolve();
        return;
      }
      let finished = false;
      const finish = (error?: unknown) => {
        if (finished) return;
        finished = true;
        db.close();
        if (error) reject(error);
        else resolve();
      };
      try {
        const tx = db.transaction('keyval', 'readwrite');
        tx.oncomplete = () => finish();
        tx.onerror = tx.onabort = () => finish(tx.error ?? new Error('tesseract cache transaction failed'));
        const store = tx.objectStore('keyval');
        const key = './' + lang + '.traineddata';
        if (data) store.put(new Uint8Array(data), key);
        else store.delete(key);
      } catch (error) {
        finish(error);
      }
    };
  });
}
