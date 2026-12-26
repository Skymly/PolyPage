/**
 * OCR extra language packs (spec 4.1 pillar N / 12.1): catalog, hash check,
 * failure retry.
 */
import { describe, expect, it } from 'vitest';
import { defaultSettings } from '../src/shared/constants';
import { applyFullSettingsSave, settingsWithOcrPack } from '../src/storage/settings';
import {
  MemoryOcrPackStore,
  OCR_PACK_CATALOG,
  OcrPackManager,
  catalogPack,
  defaultPackFetch,
  formatPackMegabytes,
  knownPackId,
  packMaxBytes,
  resolveTessLangs,
  sha256Hex,
  ocrMissingPackMessage,
} from '../src/ocr/packs';

function bytesOf(text: string): ArrayBuffer {
  return new TextEncoder().encode(text).buffer;
}

describe('OCR pack catalog', () => {
  it('lists the documented extra languages with size + hash + https url', () => {
    const ids = OCR_PACK_CATALOG.map((p) => p.id);
    expect(ids).toEqual(['jpn', 'kor', 'fra', 'deu']);
    for (const pack of OCR_PACK_CATALOG) {
      expect(pack.bytes).toBeGreaterThan(1000);
      expect(pack.sha256).toMatch(/^[0-9a-f]{64}$/);
      expect(pack.url.startsWith('https://')).toBe(true);
      expect(pack.url.endsWith(pack.id + '.traineddata')).toBe(true);
      expect(knownPackId(pack.id)).toBe(true);
    }
    expect(knownPackId('eng')).toBe(false);
    expect(catalogPack('nope')).toBeUndefined();
    expect(formatPackMegabytes(2_471_260)).toMatch(/MB/);
  });
});

function stubCatalog(id: string, sha256: string, bytes = 16) {
  return [{ id, name: id, bytes, sha256, url: 'https://example.test/' + id + '.traineddata' }];
}

describe('OcrPackManager', () => {
  it('rejects both obsolete metadata and damaged data before the first worker is started', async () => {
    const good=bytesOf('good');
    const digest=await sha256Hex(good);
    const store=new MemoryOcrPackStore();
    const manager=new OcrPackManager(store,async()=>good,stubCatalog('jpn',digest));
    for(const [data,sha256] of [[good,'old'],[bytesOf('oops'),digest]] as const) {
      await store.put({id:'jpn',sha256,data,ts:0,bytes:4});
      for(let i=0;i<2;i++){
        const resolved=await manager.prepare(['eng','jpn'],['jpn']);
        expect(resolved).toEqual({langs:['eng','chi_sim'],missing:['jpn']});
        expect((await manager.status()).find(p=>p.id==='jpn')?.status).toBe('absent');
        expect(await store.listIds()).toEqual([]);
      }
    }
  });

  it('publishes two concurrent additions, rolls back failed writes and prevents stale re-enable',async()=>{
    const data=bytesOf('valid');
    const digest=await sha256Hex(data);
    const store=new MemoryOcrPackStore();
    const catalog=['jpn','fra','kor'].flatMap(id=>stubCatalog(id,digest));
    let current=defaultSettings(), fail=false;
    const manager=new OcrPackManager(store,async()=>data,catalog,async(id,on)=>{
      const next=settingsWithOcrPack(current,id,on);
      await Promise.resolve();
      if(fail) throw Error('settings failed');
      current=next;
    });
    async function check(ids:string[]){
      const reopened=new OcrPackManager(store,async()=>data,catalog);
      expect((await store.listIds()).sort()).toEqual(ids);
      expect((await reopened.status()).filter(s=>!s.bundled && s.status==='ready').map(s=>s.id).sort()).toEqual(ids);
      expect([...current.ocrPacks.extraLangs].sort()).toEqual(ids);
      expect(current.imageTranslate.tessLangs.filter(l=>!['eng','chi_sim'].includes(l)).sort()).toEqual(ids);
    }
    await Promise.all([manager.download('jpn'),manager.download('fra')]);
    await check(['fra','jpn']);
    fail=true;
    await expect(manager.download('kor')).rejects.toThrow('settings failed');
    await expect(manager.remove('jpn')).rejects.toThrow('settings failed');
    await check(['fra','jpn']);
    fail=false;
    await manager.download('kor');
    const draft=structuredClone(current);
    await manager.remove('jpn');
    current=applyFullSettingsSave(draft,current,'merge-packs');
    await check(['fra','kor']);
  });
  it('downloads a stub pack when the hash matches and keeps it ready', async () => {
    const payload = bytesOf('stub-jpn-traineddata');
    const digest = await sha256Hex(payload);
    const store = new MemoryOcrPackStore();
    const mgr = new OcrPackManager(store, async () => payload, stubCatalog('jpn', digest, payload.byteLength));
    const pack = await mgr.download('jpn');
    expect(pack.bytes).toBe(payload.byteLength);
    expect((await mgr.status()).find((s) => s.id === 'jpn')?.status).toBe('ready');
    await mgr.remove('jpn');
    expect((await mgr.status()).find((s) => s.id === 'jpn')?.status).toBe('absent');
  });

  it('records an error on hash mismatch and succeeds after retry', async () => {
    const good = bytesOf('good-pack');
    const digest = await sha256Hex(good);
    let calls = 0;
    const store = new MemoryOcrPackStore();
    const mgr = new OcrPackManager(store, async () => {
      calls += 1;
      if (calls === 1) return bytesOf('bad-pack');
      return good;
    }, stubCatalog('fra', digest));
    await expect(mgr.download('fra')).rejects.toThrow(/hash/i);
    expect((await mgr.status()).find((s) => s.id === 'fra')?.status).toBe('error');
    const pack = await mgr.download('fra');
    expect(pack.sha256).toBe(digest);
    expect(calls).toBe(2);
  });

  it('rejects unknown pack ids', async () => {
    const mgr = new OcrPackManager(new MemoryOcrPackStore(), async () => bytesOf('x'));
    await expect(mgr.download('spa')).rejects.toThrow(/unknown/i);
  });

  it('shares one in-flight download per pack id (M-63)', async () => {
    const payload = bytesOf('stub-jpn-traineddata');
    const digest = await sha256Hex(payload);
    let started = 0;
    let finish!: (value: ArrayBuffer) => void;
    const mgr = new OcrPackManager(
      new MemoryOcrPackStore(),
      () => {
        started += 1;
        return new Promise((resolve) => {
          finish = resolve;
        });
      },
      stubCatalog('jpn', digest, payload.byteLength),
    );
    const a = mgr.download('jpn');
    const b = mgr.download('jpn');
    expect(started).toBe(1);
    finish(payload);
    const [pa, pb] = await Promise.all([a, b]);
    expect(pa.sha256).toBe(digest);
    expect(pb.sha256).toBe(digest);
    expect(started).toBe(1);
  });

  it('getReady drops stored packs whose hash no longer matches the catalog (M-63)', async () => {
    const payload = bytesOf('stale-pack');
    const store = new MemoryOcrPackStore();
    await store.put({
      id: 'jpn',
      sha256: '0'.repeat(64),
      bytes: payload.byteLength,
      data: payload,
      ts: Date.now(),
    });
    const mgr = new OcrPackManager(store, async () => payload, stubCatalog('jpn', 'a'.repeat(64)));
    expect(await mgr.getReady('jpn')).toBeUndefined();
    expect(await store.listIds()).not.toContain('jpn');
  });
});

describe('resolveTessLangs', () => {
  it('always keeps bundled langs and drops missing extras', async () => {
    const resolved = await resolveTessLangs(['eng', 'chi_sim', 'jpn'], ['jpn', 'kor'], ['jpn']);
    expect(resolved.langs).toContain('eng');
    expect(resolved.langs).toContain('chi_sim');
    expect(resolved.langs).toContain('jpn');
    expect(resolved.langs).not.toContain('kor');
    expect(resolved.missing).toContain('kor');
  });

  it('formats a skip message for missing extras (M-89)', () => {
    expect(ocrMissingPackMessage([])).toBeNull();
    expect(ocrMissingPackMessage(['jpn', 'kor'])).toBe('未安装的 OCR 语言包已跳过：jpn、kor');
  });
});

describe('defaultPackFetch size cap (M-63)', () => {
  it('caps catalog packs below the 20MB hard max', () => {
    expect(packMaxBytes(2_471_260)).toBeLessThanOrEqual(20 * 1024 * 1024);
    expect(packMaxBytes(100)).toBe(1024 * 1024);
  });

  it('rejects a response whose content-length exceeds maxBytes', async () => {
    const original = globalThis.fetch;
    globalThis.fetch = (async () =>
      new Response(new Uint8Array(32), {
        status: 200,
        headers: { 'content-length': '32' },
      })) as typeof fetch;
    try {
      await expect(defaultPackFetch('https://example.test/x', { maxBytes: 8 })).rejects.toThrow(/size limit/i);
    } finally {
      globalThis.fetch = original;
    }
  });
});
