import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  applyLruTouch,
  buildCacheKey,
  cacheClear,
  cacheDelete,
  cacheStats,
  cacheFingerprint,
  cacheGet,
  cachePut,
  uniqueKeepOrder,
} from '../src/storage/cache';
import { ChromeOcrCache, ocrCacheClear } from '../src/ocr/resultCache';
import {
  CACHE_INDEX_KEY,
  CACHE_KEY_PREFIX,
  OCR_CACHE_INDEX_KEY,
  OCR_CACHE_KEY_PREFIX,
  defaultProvider,
} from '../src/shared/constants';

afterEach(() => {
  vi.unstubAllGlobals();
});

function mockLocalStore(initial: Record<string, unknown> = {}): Map<string, unknown> {
  const store = new Map<string, unknown>(Object.entries(initial));
  vi.stubGlobal('chrome', {
    storage: {
      local: {
        get: async (keys?: string | string[] | null) => {
          if (keys == null) return Object.fromEntries(store);
          const list = typeof keys === 'string' ? [keys] : keys;
          const out: Record<string, unknown> = {};
          for (const key of list) {
            if (store.has(key)) out[key] = store.get(key);
          }
          return out;
        },
        set: async (items: Record<string, unknown>) => {
          for (const [key, value] of Object.entries(items)) store.set(key, value);
        },
        remove: async (keys: string | string[]) => {
          for (const key of Array.isArray(keys) ? keys : [keys]) store.delete(key);
        },
      },
    },
  });
  return store;
}

describe('cacheFingerprint (M-24)', () => {
  it('changes the cache key when the model changes', () => {
    const a = defaultProvider();
    const b = { ...a, model: 'other-model' };
    expect(cacheFingerprint(a)).not.toBe(cacheFingerprint(b));
    expect(buildCacheKey('p', 'English', '简体中文', 'Hello', 0, cacheFingerprint(a))).not.toBe(
      buildCacheKey('p', 'English', '简体中文', 'Hello', 0, cacheFingerprint(b)),
    );
  });

  it('keeps the same key when only the provider id is unchanged', () => {
    const a = defaultProvider();
    expect(buildCacheKey('p', 'English', '简体中文', 'Hello', 0, cacheFingerprint(a))).toBe(
      buildCacheKey('p', 'English', '简体中文', 'Hello', 0, cacheFingerprint({ ...a })),
    );
  });

  it('changes when gateway backend or DeepL formality changes', () => {
    const base = defaultProvider();
    expect(cacheFingerprint(base)).not.toBe(cacheFingerprint({ ...base, type: 'native-host', backend: 'one' }));
    expect(cacheFingerprint({ ...base, type: 'native-host', backend: 'one' })).not.toBe(
      cacheFingerprint({ ...base, type: 'native-host', backend: 'two' }),
    );
    expect(cacheFingerprint({ ...base, type: 'deepl', formality: 'more' })).not.toBe(
      cacheFingerprint({ ...base, type: 'deepl', formality: 'less' }),
    );
  });
});

describe('cache LRU (M-80)', () => {
  it('uniqueKeepOrder drops later duplicates', () => {
    expect(uniqueKeepOrder(['a', 'b', 'a', 'c', 'b'])).toEqual(['a', 'b', 'c']);
  });

  it('applyLruTouch does not enqueue the same hash twice', () => {
    const touched = applyLruTouch(['old'], ['dup', 'dup'], 3);
    expect(touched.order).toEqual(['old', 'dup']);
    expect(touched.evict).toEqual([]);
  });

  it('applyLruTouch evicts a ghost duplicate without leaving a dangling slot', () => {
    const touched = applyLruTouch(['z', 'z'], ['w'], 2);
    expect(touched.order).toEqual(['z', 'w']);
    expect(touched.evict).toEqual([]);
  });

  it('cachePut of duplicate texts keeps a single LRU slot', async () => {
    const store = mockLocalStore();
    await cachePut(
      [
        { text: 'Hello', translated: '你好' },
        { text: 'Hello', translated: '你好二' },
      ],
      'p',
      'English',
      '简体中文',
    );
    const hash = buildCacheKey('p', 'English', '简体中文', 'Hello');
    const index = store.get(CACHE_INDEX_KEY) as { order: string[] };
    expect(index.order).toEqual([hash]);
    expect(store.get(CACHE_KEY_PREFIX + hash)).toEqual({ t: '你好二', ts: expect.any(Number) });
    const hits = await cacheGet([{ key: 'k', text: 'Hello' }], 'p', 'English', '简体中文');
    expect(hits.get('k')).toBe('你好二');
  });

  it('cacheClear removes orphan trcache keys even if they are missing from the index', async () => {
    mockLocalStore({
      [CACHE_INDEX_KEY]: { order: [] },
      [`${CACHE_KEY_PREFIX}orphan`]: { t: 'stale', ts: 1 },
      settings: { schemaVersion: 6 },
    });
    await cacheClear();
    const all = await chrome.storage.local.get(null);
    expect(all[`${CACHE_KEY_PREFIX}orphan`]).toBeUndefined();
    expect(all[CACHE_INDEX_KEY]).toBeUndefined();
    expect(all.settings).toEqual({ schemaVersion: 6 });
  });
});

describe('ocrCacheClear (M-80)', () => {
  it('removes OCR cache keys and leaves translation cache alone', async () => {
    mockLocalStore({
      [OCR_CACHE_INDEX_KEY]: { order: ['abc'] },
      [`${OCR_CACHE_KEY_PREFIX}abc`]: { segments: [], ts: 1 },
      [`${CACHE_KEY_PREFIX}keep`]: { t: 'x', ts: 1 },
    });
    await ocrCacheClear();
    const all = await chrome.storage.local.get(null);
    expect(all[OCR_CACHE_INDEX_KEY]).toBeUndefined();
    expect(all[`${OCR_CACHE_KEY_PREFIX}abc`]).toBeUndefined();
    expect(all[`${CACHE_KEY_PREFIX}keep`]).toEqual({ t: 'x', ts: 1 });
  });
});


describe('production cache persistence', () => {
  it.each([{systemPrompt:'different'}, {userPromptTemplate:'{{texts}} !'}, {temperature:0.789}])(
    'partitions by a single changed field %j', change => {
      const base = defaultProvider();
      expect(cacheFingerprint({...base,...change})).not.toBe(cacheFingerprint(base));
    });
  const args = ['p','en','zh'] as const;
  const fill = Array.from({length:3000},(_,i)=>({text:`k${i}`,translated:`t${i}`}));
  const query = (text: string) => ({key:text,text});
  const add = () => cachePut([{text:'new',translated:'fresh'}],...args);

  it('persists read recency across a full cache eviction and restart', async () => {
    const store = mockLocalStore();
    await cachePut(fill,...args);
    expect(await cacheStats()).toEqual({entries:3000});
    await cacheGet([query('k0')],...args);
    await add();
    vi.resetModules();
    const reopened=await import('../src/storage/cache');
    expect(await reopened.cacheGet(['k0','k1','new'].map(query),...args)).toEqual(new Map([['k0','t0'],['new','fresh']]));
    expect(await reopened.cacheStats()).toEqual({entries:3000});
    expect(store.size).toBe(3001);
    expect(store.has(CACHE_KEY_PREFIX+buildCacheKey(...args,'k1'))).toBe(false);
  });

  it.each(['set','remove','delete'] as const)('recovers from a failed %s at capacity', async op => {
    const store = mockLocalStore();
    await cachePut(fill,...args);
    const local = chrome.storage.local;
    vi.spyOn(local,op === 'delete' ? 'set' : op).mockRejectedValueOnce(new Error('injected failure'));
    await expect(op === 'delete' ? cacheDelete(['k1'],...args) : add()).rejects.toThrow('injected failure');
    vi.resetModules();
    const reopened=await import('../src/storage/cache');
    const stats=await reopened.cacheStats();
    const keys=fill.map(row=>query(row.text)).concat(query('new'));
    expect((await reopened.cacheGet(keys,...args)).size).toBe(stats.entries);
    expect(stats.entries).toBe(3000);
    expect(store.size).toBe(3001);
    await reopened.cachePut([{text:'more',translated:'ok'}],...args);
    expect((await reopened.cacheGet([query('more')],...args)).get('more')).toBe('ok');
    expect(store.size).toBe(3001);
    await reopened.cacheClear();
    expect(store.size).toBe(0);
  });

  it('serializes OCR entity, index, cleanup and clear across adapters', async () => {
    const store=mockLocalStore();
    const cache=new ChromeOcrCache();
    const local=chrome.storage.local;
    const original=local.set.bind(local);
    let fail=true;
    local.set=async (data: Record<string,unknown>)=>{
      if (fail && OCR_CACHE_INDEX_KEY in data) { fail=false; throw Error('failed index'); }
      await original(data);
    };
    await expect(cache.put('bad',[])).rejects.toThrow('failed index');
    expect(await new ChromeOcrCache().get('bad')).toBeUndefined();
    await Promise.all(Array.from({length:501},(_,i)=>cache.put(`ocr${i}`,[])));
    expect(store.size).toBe(501);
    expect(await cache.get('ocr0')).toBeUndefined();
    expect(await cache.get('ocr500')).toEqual([]);
    let release!:()=>void;
    const pending=new Promise<void>(resolve=>{release=resolve});
    let started!:()=>void;
    const entered=new Promise<void>(resolve=>{started=resolve});
    local.set=async (data:Record<string,unknown>)=>{
      if (OCR_CACHE_KEY_PREFIX+'late' in data) { started(); await pending; }
      await original(data);
    };
    const writing=new ChromeOcrCache().put('late',[]);
    await entered;
    const clearing=ocrCacheClear();
    await Promise.resolve();
    release();
    await Promise.all([writing,clearing]);
    expect(store.size).toBe(0);
    expect(await cache.get('late')).toBeUndefined();
    await cache.put('again',[]);
    expect(store.size).toBe(2);
  });
});
