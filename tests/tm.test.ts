/**
 * Sentence TM (spec 4.1 pillar M / 12.1): normalize hit / miss / ring eviction
 * / disabled does not write.
 */
import { describe, expect, it } from 'vitest';
import { hashText } from '../src/shared/utils';
import {
  MemoryTmStore,
  TranslationMemory,
  isTmEligible,
  normalizeTmSource,
  tmEntryHash,
  tmLangPair,
} from '../src/storage/tm';

const PAIR = tmLangPair('English', 'Chinese');

describe('normalizeTmSource', () => {
  it('folds NFKC + whitespace and strips edge punctuation', () => {
    expect(normalizeTmSource('  Hello,   world!  ')).toBe('Hello, world');
    expect(normalizeTmSource('Hello, world')).toBe('Hello, world');
    expect(normalizeTmSource('Hello, world!')).toBe('Hello, world');
    expect(normalizeTmSource('「你好，世界。」')).toBe('你好,世界');
  });

  it('treats Hello, world! and Hello, world as the same hash', () => {
    const a = tmEntryHash(normalizeTmSource('Hello, world!'), PAIR);
    const b = tmEntryHash(normalizeTmSource('Hello, world'), PAIR);
    expect(a).toBe(b);
  });

  it('keeps currency and programming symbols that carry meaning', () => {
    expect(normalizeTmSource('Price is $10')).toBe('Price is $10');
    expect(normalizeTmSource('Price is €10')).toBe('Price is €10');
    expect(tmEntryHash(normalizeTmSource('Price is $10'), PAIR)).not.toBe(
      tmEntryHash(normalizeTmSource('Price is €10'), PAIR),
    );
    expect(normalizeTmSource('Compile using C')).not.toBe(normalizeTmSource('Compile using C++'));
  });
});

describe('isTmEligible', () => {
  it('accepts 8-240 trimmed chars only', () => {
    expect(isTmEligible('1234567')).toBe(false);
    expect(isTmEligible('12345678')).toBe(true);
    expect(isTmEligible('x'.repeat(240))).toBe(true);
    expect(isTmEligible('x'.repeat(241))).toBe(false);
    expect(isTmEligible('   12345678   ')).toBe(true);
  });
});

describe('TranslationMemory', () => {
  it('counts all three normalized hits and evicts the newer cold entry first', async () => {
    const store = new MemoryTmStore();
    const tm = new TranslationMemory(store, 2);
    await tm.remember([{source:'Hot sentence',target:'热'}, {source:'Cold sentence',target:'冷'}],PAIR);
    const hits=await tm.lookup(['Hot sentence',' Hot   sentence.','Hot sentence!'].map((text,i)=>({text,key:String(i)})),PAIR);
    expect([...hits.values()]).toEqual(['热','热','热']);
    expect(await new TranslationMemory(store,2).stats()).toEqual({entries:2,hits:3});
    await tm.remember([{source:'New sentence',target:'新'}],PAIR);
    expect((await store.getAll()).map(e=>[e.target,e.hits])).toEqual([['热',3],['新',0]]);
  });
  it('preserves programming-language symbols and ignores ambiguous legacy normalized rows', async () => {
    const store = new MemoryTmStore();
    const tm = new TranslationMemory(store, 10);
    await store.put({
      hash: hashText(PAIR + '\u0000g0\u0000Compile using C'), source: 'Compile using C',
      target: '使用 C++ 编译', langPair: PAIR, hits: 0, ts: 0,
    });
    const variants = ['C', 'C#', 'C++'].map(language => ({ key: language, text: 'Compile using ' + language }));
    expect((await tm.lookup(variants, PAIR)).size).toBe(0);
    await tm.remember(variants.map(item => ({ source: item.text, target: item.key })), PAIR);
    expect([...await tm.lookup(variants, PAIR)]).toEqual(variants.map(item => [item.key, item.key]));
  });
  it('hits after a remember on the normalized sentence', async () => {
    const tm = new TranslationMemory(new MemoryTmStore(), 10);
    await tm.remember([{ source: 'Hello, world!', target: '你好，世界' }], PAIR);
    const hits = await tm.lookup(
      [
        { key: 'a', text: 'Hello, world' },
        { key: 'b', text: 'Something else entirely.' },
      ],
      PAIR,
    );
    expect(hits.get('a')).toBe('你好，世界');
    expect(hits.has('b')).toBe(false);
  });

  it('does not hit a different language pair', async () => {
    const tm = new TranslationMemory(new MemoryTmStore(), 10);
    await tm.remember([{ source: 'Hello, world!', target: '你好，世界' }], PAIR);
    const hits = await tm.lookup([{ key: 'a', text: 'Hello, world!' }], tmLangPair('English', 'Japanese'));
    expect(hits.size).toBe(0);
  });

  it('does not write ineligible short/long sentences', async () => {
    const store = new MemoryTmStore();
    const tm = new TranslationMemory(store, 10);
    await tm.remember(
      [
        { source: 'short', target: '短' },
        { source: 'x'.repeat(241), target: '长' },
      ],
      PAIR,
    );
    expect((await store.getAll()).length).toBe(0);
  });

  it('evicts lowest hits then oldest ts when over maxEntries', async () => {
    const store = new MemoryTmStore();
    const tm = new TranslationMemory(store, 2);
    await tm.remember([{ source: 'AAAAAAAA', target: '甲' }], PAIR);
    await tm.remember([{ source: 'BBBBBBBB', target: '乙' }], PAIR);
    await tm.lookup([{ key: 'a', text: 'BBBBBBBB' }], PAIR);
    await tm.remember([{ source: 'CCCCCCCC', target: '丙' }], PAIR);
    const left = (await store.getAll()).map((e) => e.source).sort();
    expect(left).toEqual(['BBBBBBBB', 'CCCCCCCC']);
  });

  it('clear empties the table', async () => {
    const tm = new TranslationMemory(new MemoryTmStore(), 10);
    await tm.remember([{ source: 'Hello, world!', target: '你好，世界' }], PAIR);
    await tm.clear();
    expect((await tm.stats()).entries).toBe(0);
  });

  it('does not miss a new sentence when the table is full of hit entries (M-81)', async () => {
    const store = new MemoryTmStore();
    const tm = new TranslationMemory(store, 2);
    await tm.remember([{ source: 'AAAAAAAA', target: '甲' }], PAIR);
    await tm.remember([{ source: 'BBBBBBBB', target: '乙' }], PAIR);
    await tm.lookup(
      [
        { key: 'a', text: 'AAAAAAAA' },
        { key: 'b', text: 'BBBBBBBB' },
      ],
      PAIR,
    );
    await tm.remember([{ source: 'CCCCCCCC', target: '丙' }], PAIR);
    const left = (await store.getAll()).map((e) => e.source).sort();
    expect(left).toContain('CCCCCCCC');
    expect(left).toHaveLength(2);
  });

  it('namespaces entries by glossaryVersion (M-81)', async () => {
    const tm = new TranslationMemory(new MemoryTmStore(), 10);
    await tm.remember([{ source: 'Hello, world!', target: '旧术语' }], PAIR, 10, 1);
    const stale = await tm.lookup([{ key: 'a', text: 'Hello, world!' }], PAIR, 0);
    const fresh = await tm.lookup([{ key: 'a', text: 'Hello, world!' }], PAIR, 1);
    expect(stale.size).toBe(0);
    expect(fresh.get('a')).toBe('旧术语');
  });

  it('lookup uses getMany rather than getAll (M-81)', async () => {
    const store = new MemoryTmStore();
    const tm = new TranslationMemory(store, 10);
    await tm.remember([{ source: 'Hello, world!', target: '你好，世界' }], PAIR);
    let getAllCalls = 0;
    const original = store.getAll.bind(store);
    store.getAll = async () => {
      getAllCalls += 1;
      return original();
    };
    await tm.lookup([{ key: 'a', text: 'Hello, world!' }], PAIR);
    expect(getAllCalls).toBe(0);
  });

  it('remember of an existing entry does not bump hits (M-81)', async () => {
    const store = new MemoryTmStore();
    const tm = new TranslationMemory(store, 10);
    await tm.remember([{ source: 'Hello, world!', target: '一' }], PAIR);
    await tm.remember([{ source: 'Hello, world!', target: '二' }], PAIR);
    const entry = (await store.getAll())[0];
    expect(entry.target).toBe('二');
    expect(entry.hits).toBe(0);
  });
});
