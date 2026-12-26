/**
 * M-62: failed IndexedDB opens must be retryable; versionchange drops the cache.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { clearTesseractLangCache, seedTesseractLangCache } from '../src/ocr/packs';
import { attachIdbLifecycle, rememberOpen, type IdbOpenCache } from '../src/shared/idbOpen';

function fakeDb(): IDBDatabase {
  return {
    close: vi.fn(),
    onversionchange: null,
  } as unknown as IDBDatabase;
}

describe('rememberOpen (M-62)', () => {
  it.each([true,false])('shares a pending open, including failure (reject=%s)', async fail => {
    const cache:IdbOpenCache={promise:null};
    let resolve!:(db:IDBDatabase)=>void, reject!:(e:Error)=>void;
    const start=vi.fn(()=>new Promise<IDBDatabase>((ok,no)=>{resolve=ok;reject=no}));
    const first=rememberOpen(cache,start);
    const second=rememberOpen(cache,start);
    expect(start).toHaveBeenCalledTimes(1);
    expect(second).toBe(first);
    const db=fakeDb();
    if (fail) {
      reject(new Error('fixture'));
      for(const open of [first,second]) await expect(open).rejects.toThrow('fixture');
      expect(await rememberOpen(cache,async()=>db)).toBe(db);
    } else {
      resolve(db);
      expect(await Promise.all([first,second])).toEqual([db,db]);
    }
  });

  it.each(['close','versionchange'])('reopens after %s and ignores late close',async reason=>{
    const cache:IdbOpenCache={promise:null};
    const a=fakeDb(), b=fakeDb();
    const start=vi.fn().mockResolvedValueOnce(a).mockResolvedValueOnce(b);
    await rememberOpen(cache,start);
    if(reason==='close') a.onclose?.call(a,new Event('close'));
    else a.onversionchange?.call(a,new Event('versionchange') as IDBVersionChangeEvent);
    expect(await rememberOpen(cache,start)).toBe(b);
    a.onclose?.call(a,new Event('close'));
    expect(await rememberOpen(cache,start)).toBe(b);
    expect(start).toHaveBeenCalledTimes(2);
  });
  it('clears the cache after a rejected open so the next call retries', async () => {
    const cache: IdbOpenCache = { promise: null };
    let calls = 0;
    await expect(
      rememberOpen(cache, async () => {
        calls += 1;
        throw new Error('open failed');
      }),
    ).rejects.toThrow('open failed');
    expect(cache.promise).toBeNull();
    const db = fakeDb();
    const opened = await rememberOpen(cache, async () => {
      calls += 1;
      return db;
    });
    expect(opened).toBe(db);
    expect(calls).toBe(2);
  });

  it('closes the db and forgets the cache on versionchange', async () => {
    const cache: IdbOpenCache = { promise: null };
    const db = fakeDb();
    await rememberOpen(cache, async () => db);
    expect(cache.promise).not.toBeNull();
    db.onversionchange?.call(db, new Event('versionchange') as IDBVersionChangeEvent);
    expect(db.close).toHaveBeenCalled();
    expect(cache.promise).toBeNull();
  });
});

describe('Tesseract auxiliary cache',()=>{
  afterEach(()=>{vi.unstubAllGlobals()});
  it.each(['put','delete'])('settles an abort-only %s and closes once before retry', async method=>{
    const close=vi.fn();
    let attempt=0;
    const operation=vi.fn();
    vi.stubGlobal('indexedDB',{open(){
      const tx={objectStore:()=>({[method]:operation}),onabort:null,oncomplete:null,onerror:null} as unknown as IDBTransaction;
      const req={result:{close,objectStoreNames:{contains:()=>true},transaction:()=>tx},onsuccess:undefined as (()=>void)|undefined};
      queueMicrotask(()=>{
        req.onsuccess!();
        if(++attempt===1) tx.onabort?.call(tx,new Event('abort'));
        else tx.oncomplete?.call(tx,new Event('complete'));
      });
      return req;
    }});
    const run=()=>method==='put'?seedTesseractLangCache('fra',new ArrayBuffer(2)):clearTesseractLangCache('fra');
    const first=run();
    const outcome=first.then(()=>false,()=>true);
    await Promise.resolve();
    await Promise.resolve();
    expect(close).toHaveBeenCalledOnce();
    expect(await outcome).toBe(true);
    await run();
    expect(close).toHaveBeenCalledTimes(2);
    expect(operation).toHaveBeenCalledTimes(2);
  });
});

describe('attachIdbLifecycle', () => {
  it('is idempotent with a close handler', () => {
    const cache: IdbOpenCache = { promise: Promise.resolve(fakeDb()) };
    const db = fakeDb();
    attachIdbLifecycle(db, cache);
    db.onversionchange?.call(db, new Event('versionchange') as IDBVersionChangeEvent);
    expect(cache.promise).toBeNull();
  });
});
