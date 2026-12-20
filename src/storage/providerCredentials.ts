import { openIndexedDb, type IdbOpenCache } from '../shared/idbOpen';
import type { ProviderConfig, Settings } from '../shared/types';
import { SETTINGS_STORAGE_KEY } from '../shared/constants';

// Firefox does not implement StorageArea.setAccessLevel. IndexedDB opened by
// the extension background belongs to its own origin, unlike storage.local
// which is also available to content scripts.
const cache: IdbOpenCache = { promise: null };
const storeName = 'providers';
type StoredSettings = Settings & { providerRef?: string };

async function transact<T>(mode: IDBTransactionMode, task: (store: IDBObjectStore) => IDBRequest<T>): Promise<T> {
  const db = await openIndexedDb(cache, 'polypage-provider-settings', 1, db => db.createObjectStore(storeName));
  return new Promise((resolve, reject) => {
    const tx = db.transaction(storeName, mode);
    const request = task(tx.objectStore(storeName));
    tx.onabort = () => reject(tx.error ?? new Error('服务配置存储中止'));
    tx.oncomplete = () => resolve(request.result);
  });
}

export function needsPrivateStorage(): boolean {
  return typeof chrome.storage.local.setAccessLevel !== 'function' &&
    ['moz-extension:', 'chrome-extension:'].includes(globalThis.location?.protocol);
}

function hasCredentials(provider: ProviderConfig): boolean {
  return !!provider.apiKey || Object.keys(provider.headers ?? {}).length > 0;
}

// All background reads, migrations and writes share this queue so a reader
// cannot lose its snapshot between reading a reference and opening IndexedDB.
let pending: Promise<void> = Promise.resolve();
export function settingsOperation<T>(op: () => Promise<T>): Promise<T> {
  const result = pending.then(op);
  pending = result.then(() => undefined, () => undefined);
  return result;
}

export async function readStoredSettings(normalize: (input: unknown) => Settings): Promise<Settings> {
  const data = await chrome.storage.local.get(SETTINGS_STORAGE_KEY);
  const raw: StoredSettings | undefined = data[SETTINGS_STORAGE_KEY];
  if (raw?.providerRef) {
    const providers = await transact<ProviderConfig[] | undefined>('readonly', store => store.get(raw.providerRef!));
    if (!providers) throw new Error('无法读取本机服务凭据，请检查扩展存储');
    return normalize({ ...raw, providers });
  }
  const settings = normalize(raw);
  if (needsPrivateStorage() && settings.providers.some(hasCredentials)) await writeStoredSettings(settings);
  return settings;
}

export async function writeStoredSettings(settings: Settings): Promise<void> {
  const isolated = needsPrivateStorage();
  let next: StoredSettings = settings;
  if (isolated && settings.providers.some(hasCredentials)) {
    const providerRef = crypto.randomUUID();
    // Commit the private data first. A failed storage.local write leaves the
    // previous reference readable. Never mix credentials with edited endpoints.
    await transact('readwrite', store => store.put(settings.providers, providerRef));
    next = { ...settings, providerRef,
      providers: settings.providers.map(p => ({ ...p, apiKey: '', headers: {} })) };
  }
  try {
    await chrome.storage.local.set({ [SETTINGS_STORAGE_KEY]: next });
  } catch (error) {
    if (next.providerRef) await transact('readwrite', store => store.delete(next.providerRef!));
    throw error;
  }
  if (isolated) {
    try {
      await transact('readwrite', store => {
        const keys = store.getAllKeys();
        keys.onsuccess = () => {
          for (const key of keys.result) if (key !== next.providerRef) store.delete(key);
        };
        return keys;
      });
    } catch {
      // Already committed. The next save retries removal of unused snapshots.
      console.warn('旧服务配置未清理，将在下次保存时重试');
    }
  }
}
