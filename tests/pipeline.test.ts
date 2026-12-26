/**
 * Translation pipeline: cache / TM / sanitize / failover / stats / concurrency
 * sit behind one interface. Cue (immediate) and stream share them.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { BATCH_WINDOW_MS, defaultProvider, defaultSettings } from '../src/shared/constants';
import type { ProviderConfig, Settings } from '../src/shared/types';
import type { TranslationProvider } from '../src/providers/provider';
import { ProviderError, providerHttpError, withTimeoutAndRetry, type TranslationContext } from '../src/providers/provider';
import { MemoryTranslationCache, cacheFingerprint } from '../src/storage/cache';
import { MemoryTmStore, TranslationMemory } from '../src/storage/tm';
import { MemoryTaskStore, TaskTable } from '../src/storage/taskTable';
import { TranslationPipeline } from '../src/translation/pipeline';
import { buildContext, buildFailoverChain } from '../src/translation/context';
import { OpenAICompatibleProvider } from '../src/providers/openai-compatible';
import { NativeHostProvider } from '../src/providers/native-host';
import { disconnectHost } from '../src/background/nativePort';

function provider(id: string, name: string): ProviderConfig {
  return {
    ...defaultProvider(),
    id,
    name,
    baseUrl: 'https://example.test/v1',
    apiKey: 'k',
    sourceLanguage: 'English',
    targetLanguage: '简体中文',
    maxBatchItems: 8,
    maxBatchChars: 20000,
  };
}

it('tries every enabled backup once, skipping the primary regardless of its position', () => {
  const s = settings({}, [provider('a','A'), provider('b','B'), { ...provider('x','X'), enabled:false }, provider('c','C')]);
  for (const chain of [['a','b'], ['b','a'], ['x','b','b','a','x','b']]) {
    expect(buildFailoverChain({...s,failoverChain:chain},'a')).toEqual(['b']);
  }
  s.providers[0] = {...s.providers[0], type:'native-host', hostName:'com.skymly.polypage.gateway',fallbackProviderId:'a'};
  expect(buildFailoverChain({...s,failoverChain:['c','b','x','a','b','c']},'a')).toEqual(['c','b']);
});

function settings(overrides: Partial<Settings> = {}, providers?: ProviderConfig[]): Settings {
  const list = providers ?? [provider('a', 'Alpha')];
  return {
    ...defaultSettings(),
    activeProviderId: list[0].id,
    providers: list,
    cacheEnabled: true,
    translationMemory: { enabled: false, maxEntries: 100 },
    failoverChain: [],
    glossary: [],
    glossaryVersion: 0,
    ...overrides,
  };
}

function fake(
  config: ProviderConfig,
  impl: {
    translateTexts?: (
      texts: string[],
      ctx?: unknown,
      signal?: AbortSignal,
    ) => Promise<string[]>;
    translateStream?: (
      text: string,
      onDelta: (d: string) => void,
      signal: AbortSignal,
    ) => Promise<string>;
  } = {},
): TranslationProvider {
  const providerImpl: TranslationProvider = {
    config,
    translateTexts:
      impl.translateTexts ??
      (async (texts, _ctx, _signal) => texts.map((t) => `译:${t}`)),
  };
  if (impl.translateStream) {
    providerImpl.translateStream = async (text, _ctx, onDelta, signal) =>
      impl.translateStream!(text, onDelta, signal);
  }
  return providerImpl;
}

function seed(cache: MemoryTranslationCache, s: Settings, text: string, translated: string): Promise<void> {
  const p = s.providers[0];
  const ctx = buildContext(s, p);
  return cache.put(
    [{ text, translated }],
    p.id,
    ctx.sourceLanguage,
    ctx.targetLanguage,
    s.glossaryVersion,
    cacheFingerprint(p),
  );
}

function makePipeline(
  s: Settings,
  factories: Record<string, (c: ProviderConfig) => TranslationProvider>,
  extra: Partial<ConstructorParameters<typeof TranslationPipeline>[0]> = {},
): TranslationPipeline {
  const cache = extra.cache ?? new MemoryTranslationCache();
  const tm = extra.tm ?? new TranslationMemory(new MemoryTmStore(), 100);
  return new TranslationPipeline({
    getSettings: extra.getSettings ?? (async () => s),
    cache,
    tm,
    createProvider:
      extra.createProvider ??
      ((c) => {
        const f = factories[c.id];
        if (!f) throw new ProviderError('config', `no factory ${c.id}`);
        return f(c);
      }),
    recordStat: extra.recordStat,
    logError: extra.logError,
    onTmHit: extra.onTmHit,
    recordInflight: extra.recordInflight,
    completeTasks: extra.completeTasks,
  });
}

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

function outputFixture(native = false) {
  const s = settings({ translationMemory: { enabled: true, maxEntries: 100 } });
  const p = s.providers[0];
  if (native) {
    p.type = 'native-host';
    p.hostName = 'com.skymly.polypage.gateway.output';
  }
  const cache = new MemoryTranslationCache();
  const store = new MemoryTmStore();
  const tm = new TranslationMemory(store, 100);
  const stats: boolean[] = [];
  const pipeline = makePipeline(s, {
    a: c => native ? new NativeHostProvider(c) : new OpenAICompatibleProvider(c),
  }, { cache, tm, recordStat: (_id, ok) => stats.push(ok) });
  const readCache = (items: { key: string; text: string }[]) =>
    cache.get(items, p.id, p.sourceLanguage, p.targetLanguage, s.glossaryVersion, cacheFingerprint(p));
  const readTm = async () => {
    // The batch path may resolve the UI result before its queued TM write.
    await tm.stats();
    return store.getAll();
  };
  return { s, cache, tm, stats, pipeline, readCache, readTm };
}

function chatReply(content: string) {
  return Response.json({ choices: [{ message: { content }, finish_reason: 'stop' }] });
}

function streamReply(parts: string[], tail = 'data: [DONE]\n\n') {
  const events = parts.map(content => `data: ${JSON.stringify({ choices: [{ delta: { content } }] })}\n\n`);
  return new Response(events.join('') + tail, { headers: { 'Content-Type': 'text/event-stream' } });
}

describe('TranslationPipeline', () => {
  it('settles a failed settings refresh once for every dequeued item, then recovers', async () => {
    vi.useFakeTimers();
    const s = settings();
    let failing = true;
    const p = makePipeline(s, { a: fake }, { getSettings: async force => {
      if (force && failing) { failing = false; throw Error('storage read failed'); }
      return s;
    } });
    const items = ['a', 'b'].map(text => ({ text, key: text }));
    const finish = vi.fn();
    void p.translate(items, { immediate: true }).then(finish);
    await vi.advanceTimersByTimeAsync(0);
    expect(finish).toHaveBeenCalledExactlyOnceWith({
      results: {}, errors: { a: expect.objectContaining({kind:'config'}), b: expect.objectContaining({kind:'config'}) },
    });
    expect((await p.translate(items, { immediate: true })).results).toEqual({a:'译:a', b:'译:b'});
    expect(finish).toHaveBeenCalledOnce();
  });

  it.each([{}, {frameId:2}, {domain:'other.test'}, {pageLanguage:'ja'}])(
    'varies only %j inside a single dequeue', async change => {
      const calls: string[][] = [];
      const p = makePipeline(settings(), { a: c => fake(c, { translateTexts: async texts => {
        calls.push(texts); return texts;
      } }) });
      const base = { tabId:1, frameId:1, domain:'same.test', pageLanguage:'ko' };
      await p.translate([{...base, key:'a', text:'first'}, {...base, ...change, key:'b', text:'second'}], { immediate:true });
      expect(calls).toEqual(Object.keys(change).length ? [['first'], ['second']] : [['first', 'second']]);
    },
  );

  it.each([
    {maxBatchItems:2,maxBatchChars:100}, {maxBatchItems:10,maxBatchChars:4},
  ])('checks both sides of 80ms and the exact limit %j', async limits => {
    vi.useFakeTimers();
    const calls: string[][] = [];
    const s = settings({}, [{...provider('a','A'), ...limits}]);
    const p = makePipeline(s, { a: c => fake(c, { translateTexts: async texts => { calls.push(texts); return texts; } }) });
    const submit = (text:string) => p.translate([{key:text,text}]);
    const first = submit('aa');
    await vi.advanceTimersByTimeAsync(79);
    const rest = [submit('bb'),submit('c')];
    await vi.advanceTimersByTimeAsync(0);
    expect(calls).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    expect(calls).toEqual([['aa','bb'], ['c']]);
    const next = submit('dd');
    await vi.advanceTimersByTimeAsync(80);
    expect(calls).toEqual([['aa','bb'], ['c'], ['dd']]);
    await Promise.all([first,...rest,next]);
  });

  it.each([5,81].flatMap(count => ['normal','immediate','mixed'].map(mode => ({count,mode}))))(
    'bounds $count $mode items and never revives cancelled work on same-tab restart', async ({count,mode}) => {
      vi.useFakeTimers();
      const calls: string[][] = [];
      const gates: Array<() => void> = [];
      const s = settings({}, [{...provider('a','A'),maxBatchItems: count===5 ? 1 : 10}]);
      const p = makePipeline(s, {a: c=>fake(c,{ translateTexts: async (texts,_ctx,signal)=>{
        calls.push(texts);
        if (texts[0] !== 'new') await new Promise<void>(resolve => {
          gates.push(resolve);
          signal!.addEventListener('abort',()=>resolve(),{once:true});
        });
        return texts;
      } })});
      const items = Array.from({length:count},(_,i)=>({key:String(i),text:`old${i}`,tabId:1}));
      const pending = mode==='mixed'
        ? [p.translate(items.slice(0,-1)), p.translate(items.slice(-1), {immediate:true})]
        : [p.translate(items,{immediate:mode==='immediate'})];
      await vi.advanceTimersByTimeAsync(mode==='normal'?80:0);
      expect(gates).toHaveLength(2);
      p.cancelTab(1);
      const next = p.translate([{key:'0',text:'new',tabId:1}],{immediate:true});
      await vi.advanceTimersByTimeAsync(0);
      expect(calls.slice(2)).toEqual([['new']]);
      const errors = (await Promise.all(pending)).flatMap(r=>Object.values(r.errors));
      expect(errors).toHaveLength(count);
      expect(errors.every(error=>error.kind==='aborted')).toBe(true);
      expect((await next).results).toEqual({0:'new'});
    },
  );

  it('interrupts Retry-After, admits another tab and preserves the unexpired control delay', async () => {
    vi.useFakeTimers();
    const calls: string[] = [];
    const p = makePipeline(settings({}, [{...provider('a','A'),maxBatchItems:1}]), {
      a: c => fake(c,{translateTexts: async ([text],_ctx,signal)=>withTimeoutAndRetry(async ()=>{
        const first = !calls.includes(text);
        calls.push(text);
        if (text!=='new' && first) throw providerHttpError(new Response('', {status:429,headers:{'Retry-After':'1'}}),'test');
        return [text];
      }, {signal,timeoutMs:2000})}),
    });
    const submit=(tabId:number,text:string)=>p.translate([{tabId,text,key:text}],{immediate:true});
    const old=submit(1,'old'), control=submit(2,'control');
    await vi.advanceTimersByTimeAsync(10);
    expect(calls).toEqual(['old','control']);
    p.cancelTab(1);
    const next=submit(3,'new');
    await vi.advanceTimersByTimeAsync(0);
    expect(calls).toEqual(['old','control','new']);
    expect((await old).errors.old.kind).toBe('aborted');
    expect((await next).results.new).toBe('new');
    await vi.advanceTimersByTimeAsync(989);
    expect(calls).toHaveLength(3);
    await vi.advanceTimersByTimeAsync(1);
    expect((await control).results.control).toBe('control');
    expect(calls).toEqual(['old','control','new','control']);
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each([[0], [1], [0,1]].map(closed=>({closed})))('owns each stream subscription independently: $closed', async ({closed})=>{
    vi.useFakeTimers();
    const calls: Array<{signal:AbortSignal,emit:(s:string)=>void,finish:()=>void}> = [];
    const p = makePipeline(settings(), {a:c=>fake(c,{translateStream:async (_text,emit,signal)=>{
      await new Promise<void>(resolve=>{calls.push({signal,emit,finish:resolve})});
      return 'answer';
    }})});
    const controllers=[new AbortController(),new AbortController(),new AbortController()];
    const deltas=[vi.fn(),vi.fn(),vi.fn()];
    const results=controllers.map((c,i)=>p.translate([{key:'same',text:'same',tabId:7,frameId:i===2?2:1}],
      {signal:c.signal,onDelta:deltas[i],immediate:true}));
    await vi.advanceTimersByTimeAsync(0);
    expect(calls).toHaveLength(2);
    for (const i of closed) controllers[i].abort();
    expect(calls[0].signal.aborted).toBe(closed.length===2);
    expect(calls[1].signal.aborted).toBe(false);
    calls[0].emit('<think></think>progress');
    calls[1].emit('<think></think>sibling');
    for(const call of calls) call.finish();
    const settled=await Promise.all(results);
    for(let i=0;i<3;i++) {
      if(closed.includes(i)) {
        expect(deltas[i]).not.toHaveBeenCalled();
        expect(settled[i].errors.same.kind).toBe('aborted');
      } else {
        expect(deltas[i]).toHaveBeenCalledExactlyOnceWith('same', i===2?'sibling':'progress');
        expect(settled[i].results.same).toBe('answer');
      }
    }
  });
  it('isolates writing and reading language pairs in the same flush and on cache hits', async () => {
    const s = settings({ draftTargetLanguage: 'Japanese' });
    const calls: string[] = [];
    const p = makePipeline(s, {}, { createProvider: config => ({
      config, translateTexts: async (texts, ctx) => {
        calls.push(ctx.sourceLanguage + '→' + ctx.targetLanguage);
        return texts.map(() => ctx.targetLanguage);
      },
    }) });
    const read = { key: 'same', text: 'A shared draft.' };
    const reply = { ...read, draft: true };
    const pair = await Promise.all([p.translate([read]), p.translate([reply])]);
    expect(pair.map(r => r.results.same)).toEqual(['简体中文', 'Japanese']);
    expect((await p.translate([reply], { immediate: true })).results.same).toBe('Japanese');
    expect(calls.sort()).toEqual(['English→简体中文', 'auto→Japanese']);
  });
  it.each([true, false])('isolates identical sentences by section using cache=%s or sentence memory alone', async (cacheEnabled) => {
    const s = settings({ cacheEnabled, translationMemory: { enabled: !cacheEnabled, maxEntries: 50 } });
    const seen: string[] = [];
    const pipeline = makePipeline(s, {}, {
      createProvider: (config) => ({
        config,
        translateTexts: async (texts, ctx) => {
          const section = ctx.documentContext?.section ?? 'missing';
          seen.push(section);
          return texts.map(() => section);
        },
      }),
    });
    const read = async (section: string) => (await pipeline.translate([{
      key: 'p', text: 'The port is closed.', documentContext: { title: 'Manual', section },
    }], { immediate: true })).results.p;
    expect(await read('Networking')).toBe('Networking');
    expect(await read('Harbors')).toBe('Harbors');
    expect(await read('Networking')).toBe('Networking');
    expect(seen).toEqual(['Networking', 'Harbors']);
  });

  it('keeps concurrent chapters apart, batches neighboring paragraphs, and retranslates an imported glossary revision', async () => {
    const s = settings({ translationMemory: { enabled: true, maxEntries: 50 } });
    s.glossary = [{ source: 'Atlas', target: '星图引擎' }, { source: 'port', target: '端口' }];
    const seen: string[][] = [];
    const pipeline = makePipeline(s, {}, {
      createProvider: (config) => ({
        config,
        translateTexts: async (texts, ctx) => {
          seen.push(texts);
          return texts.map(() => ctx.documentContext?.section + ' ' + ctx.glossary);
        },
      }),
    });
    const work = [
      { key: 'a', text: 'Atlas is running.', documentContext: { section: 'Setup' } },
      { key: 'b', text: 'Restart Atlas for support.', documentContext: { section: 'Setup' } },
      { key: 'a', text: 'Atlas is running.', documentContext: { section: 'Appendix' } },
    ];
    const [setup, appendix] = await Promise.all([pipeline.translate(work.slice(0, 2)), pipeline.translate(work.slice(2))]);
    expect(seen).toEqual([['Atlas is running.', 'Restart Atlas for support.'], ['Atlas is running.']]);
    expect(setup.results.a).toContain('Setup');
    expect(setup.results.a).toContain('Atlas = 星图引擎');
    expect(setup.results.b).not.toContain('端口');
    expect(appendix.results.a).toContain('Appendix');
    s.glossary[0].target = '星图系统'; // import can keep the same version counter
    const revised = await pipeline.translate([work[0]], { immediate: true });
    expect(revised.results.a).toContain('Atlas = 星图系统');
    expect(seen).toHaveLength(3);
  });

  it('splits a batch when preceding paragraphs would crowd out a later user term', async () => {
    const glossary = Array.from({ length: 13 }, (_, i) => ({ source: 'term' + i, target: '译名' + i }));
    const s = settings({ glossary });
    const requests: string[][] = [];
    const pipeline = makePipeline(s, {}, { createProvider: config => ({
      config, translateTexts: async (texts, ctx) => {
        requests.push(texts);
        return texts.map(() => ctx.glossary!);
      },
    }) });
    const items = [{ key: 'a', text: glossary.slice(0, 12).map(g => g.source).join(' ') }, { key: 'b', text: 'Use term12' }];
    const first = await pipeline.translate(items, { immediate: true });
    expect(first.results.b).toContain('term12 = 译名12');
    expect(requests).toEqual([[items[0].text], [items[1].text]]);
    expect((await pipeline.translate([items[1]], { immediate: true })).results.b).toBe(first.results.b);
    expect(requests).toHaveLength(2);
  });

  it.each(['deepl', 'google-translate', 'azure-translator'] as const)(
    'rejects a single item beyond the %s request budget',
    async (type) => {
      const p = {
        ...provider('a', 'Alpha'),
        type,
        maxBatchChars: 100_000,
      };
      const calls: string[][] = [];
      const pipeline = makePipeline(settings({}, [p]), {
        a: (config) =>
          fake(config, {
            translateTexts: async (texts) => {
              calls.push(texts);
              return texts.map((text) => `译:${text}`);
            },
          }),
      });
      const result = await pipeline.translate(
        [{ key: 'oversized', text: '汉'.repeat(51_000) }],
        { immediate: true },
      );
      expect(result.results.oversized).toBeUndefined();
      expect(result.errors.oversized?.kind).toBe('config');
      expect(result.errors.oversized?.message).toContain('请求上限');
      expect(calls).toEqual([]);
    },
  );

  it.each([
    { type: 'deepl' as const, text: '汉'.repeat(40_000) },
    { type: 'google-translate' as const, text: '汉'.repeat(30_000) },
    { type: 'azure-translator' as const, text: '汉'.repeat(30_000) },
  ])('splits %s batches by the concrete request budget and preserves order', async ({ type, text }) => {
    const p = {
      ...provider('a', 'Alpha'),
      type,
      maxBatchChars: 100_000,
    };
    const calls: string[][] = [];
    const pipeline = makePipeline(settings({}, [p]), {
      a: (config) =>
        fake(config, {
          translateTexts: async (texts) => {
            calls.push(texts);
            return texts.map((value) => `译:${value.slice(-3)}`);
          },
        }),
    });
    const result = await pipeline.translate(
      [
        { key: 'first', text },
        { key: 'second', text: `${text}尾` },
      ],
      { immediate: true },
    );
    expect(calls).toEqual([[text], [`${text}尾`]]);
    expect(result.results).toEqual({ first: '译:汉汉汉', second: '译:汉汉尾' });
  });

  it('rechecks contextual results when the custom backend starts accepting glossary data', async () => {
    const s = settings({ translationMemory: { enabled: true, maxEntries: 50 } });
    const active = s.providers[0];
    active.type = 'custom-http';
    const pipeline = makePipeline(s, {}, {
      createProvider: config => ({
        config, translateTexts: async texts => texts.map(() => config.bodyTemplate?.includes('{{glossary}}') ? '星图引擎' : 'Atlas'),
      }),
    });
    const item = { key: 'x', text: 'Restart Atlas.', documentContext: { title: 'Manual' } };
    expect((await pipeline.translate([item], { immediate: true })).results.x).toBe('Atlas');
    active.bodyTemplate = '{"q": {{texts}}, "terms": "{{glossary}}"}';
    expect((await pipeline.translate([item], { immediate: true })).results.x).toBe('星图引擎');
  });

  it('returns cache hits without calling the Provider', async () => {
    const cache = new MemoryTranslationCache();
    const s = settings();
    await seed(cache, s, 'Hello', '你好');
    const calls: string[][] = [];
    const pipeline = makePipeline(s, {
      a: (c) =>
        fake(c, {
          translateTexts: async (texts) => {
            calls.push(texts);
            return texts.map((t) => `译:${t}`);
          },
        }),
    }, { cache });
    const res = await pipeline.translate([{ text: 'Hello', key: 'k1' }], { immediate: true });
    expect(res.results.k1).toBe('你好');
    expect(calls).toEqual([]);
  });

  it('TM hit skips the Provider and counts onTmHit', async () => {
    const tm = new TranslationMemory(new MemoryTmStore(), 100);
    await tm.remember([{ source: 'Hello, world!', target: '你好，世界' }], 'English|简体中文',
      100, 0, 'a:' + cacheFingerprint(settings().providers[0]));
    let hits = 0;
    const calls: string[][] = [];
    const pipeline = makePipeline(
      settings({ translationMemory: { enabled: true, maxEntries: 100 } }),
      {
        a: (c) =>
          fake(c, {
            translateTexts: async (texts) => {
              calls.push(texts);
              return texts.map((t) => `译:${t}`);
            },
          }),
      },
      { tm, onTmHit: () => hits++ },
    );
    const res = await pipeline.translate([{ text: 'Hello, world!', key: 'k1' }], { immediate: true });
    expect(res.results.k1).toBe('你好，世界');
    expect(hits).toBe(1);
    expect(calls).toEqual([]);
  });

  it('sanitize-empty is invalid_response and is not written to cache', async () => {
    const cache = new MemoryTranslationCache();
    const pipeline = makePipeline(settings(), {
      a: (c) => fake(c, { translateTexts: async () => ['<think>x</think>'] }),
    }, { cache });
    const res = await pipeline.translate([{ text: 'Hello', key: 'k1' }], { immediate: true });
    expect(res.errors.k1?.kind).toBe('invalid_response');
    const hits = await cache.get(
      [{ key: 'k1', text: 'Hello' }],
      'a',
      'English',
      '简体中文',
      0,
      cacheFingerprint(settings().providers[0]),
    );
    expect(hits.size).toBe(0);
  });

  it('does not persist cache when outputSanitize is disabled (M-79)', async () => {
    const cache = new MemoryTranslationCache();
    const s = settings({
      outputSanitize: { enabled: false, stripThink: true, stripCodeFences: false },
    });
    const pipeline = makePipeline(
      s,
      {
        a: (c) => fake(c, { translateTexts: async () => ['<think>raw</think>hello'] }),
      },
      { cache },
    );
    const res = await pipeline.translate([{ text: 'Hello', key: 'k1' }], { immediate: true });
    expect(res.results.k1).toBe('<think>raw</think>hello');
    const hits = await cache.get(
      [{ key: 'k1', text: 'Hello' }],
      'a',
      'English',
      '简体中文',
      0,
      cacheFingerprint(s.providers[0]),
    );
    expect(hits.size).toBe(0);
  });

  it('avoids new cache and TM entries while hygiene is disabled, then resumes clean writes', async () => {
    const cache = new MemoryTranslationCache();
    const tmStore = new MemoryTmStore();
    const tm = new TranslationMemory(tmStore, 100);
    const source = 'A sufficiently long sentence used to exercise the translation memory path.';
    const s = settings({
      translationMemory: { enabled: true, maxEntries: 100 },
      outputSanitize: { enabled: false, stripThink: true, stripCodeFences: false },
    });
    let calls = 0;
    const pipeline = makePipeline(
      s,
      {
        a: (c) =>
          fake(c, {
            translateTexts: async () => {
              calls++;
              return ['<think>debug reasoning</think>raw result'];
            },
          }),
      },
      { cache, tm },
    );

    const disabled = await pipeline.translate([{ text: source, key: 'disabled' }], { immediate: true });
    expect(disabled.results.disabled).toBe('<think>debug reasoning</think>raw result');
    expect(calls).toBe(1);
    expect(
      await cache.get(
        [{ key: 'disabled', text: source }],
        'a',
        'English',
        '简体中文',
        0,
        cacheFingerprint(s.providers[0]),
      ),
    ).toEqual(new Map());
    expect(await tmStore.getAll()).toEqual([]);

    s.outputSanitize = { enabled: true, stripThink: true, stripCodeFences: false };
    const enabled = await pipeline.translate([{ text: source, key: 'enabled' }], { immediate: true });
    expect(enabled.results.enabled).toBe('raw result');
    expect(calls).toBe(2);
    expect(
      await cache.get(
        [{ key: 'enabled', text: source }],
        'a',
        'English',
        '简体中文',
        0,
        cacheFingerprint(s.providers[0]),
      ),
    ).toEqual(new Map([['enabled', 'raw result']]));
    expect((await tmStore.getAll()).map((entry) => entry.target)).toEqual(['raw result']);
  });

  it.each(['batch', 'stream'])('bypasses stored cache and TM without rewriting either in debug mode: %s', async mode => {
    const { s, cache, tm, pipeline, readCache, readTm } = outputFixture();
    const cached = { key: 'cached', text: 'A sentence stored only in the translation cache.' };
    const remembered = { key: 'remembered', text: 'A different sentence stored only in translation memory.' };
    const fresh = { key: 'fresh', text: 'A new sentence to verify that clean writes resume.' };
    const items = [cached, remembered];
    await seed(cache, s, cached.text, '缓存译文');
    await tm.remember([{ source: remembered.text, target: '记忆译文' }], 'English|简体中文',
      100, 0, 'a:' + cacheFingerprint(s.providers[0]));
    const oldTm = await readTm();
    const writeCache = vi.spyOn(cache, 'put');
    const writeTm = vi.spyOn(tm, 'remember');
    const raw = '<think>debug reasoning</think>新译文';
    const requests: boolean[] = [];
    vi.stubGlobal('fetch', vi.fn(async (_url: string, init: RequestInit) => {
      const { stream, messages } = JSON.parse(String(init.body));
      requests.push(stream);
      if (stream) return streamReply(['<thi', 'nk>debug reasoning</think>新译文']);
      return chatReply(messages.at(-1).content.includes('2) ') ? JSON.stringify([raw, raw]) : raw);
    }));
    const options = { immediate: true, onDelta: mode === 'stream' ? vi.fn() : undefined };
    s.outputSanitize = { enabled: false, stripThink: true, stripCodeFences: false };
    expect((await pipeline.translate(items, options)).results).toEqual({ cached: raw, remembered: raw });
    const expectedRequests = mode === 'stream' ? [true, true] : [false];
    expect(requests).toEqual(expectedRequests);
    expect(await readCache(items)).toEqual(new Map([['cached', '缓存译文']]));
    expect(await readTm()).toEqual(oldTm);
    expect(writeCache).not.toHaveBeenCalled();
    expect(writeTm).not.toHaveBeenCalled();

    s.outputSanitize.enabled = true;
    expect((await pipeline.translate(items, options)).results).toEqual({ cached: '缓存译文', remembered: '记忆译文' });
    expect(requests).toEqual(expectedRequests);
    expect((await readTm())[0].hits).toBe(1);
    expect((await pipeline.translate([fresh], options)).results).toEqual({ fresh: '新译文' });
    expect(await readCache([fresh])).toEqual(new Map([['fresh', '新译文']]));
    expect((await readTm()).map(entry => entry.target)).toEqual(['记忆译文', '新译文']);
    expect(writeCache).toHaveBeenCalledOnce();
    expect(writeTm).toHaveBeenCalledOnce();
    expect((await pipeline.translate([fresh], options)).results).toEqual({ fresh: '新译文' });
    expect(requests).toEqual([...expectedRequests, mode === 'stream']);
  });

  it.each([false, true])('commits only answers outside a same-length draft array (has answer: %s)', async answered => {
    const { pipeline, stats, readCache, readTm } = outputFixture();
    const items = [{ key: 'a', text: 'The first source sentence.' }, { key: 'b', text: 'The second source sentence.' }];
    const draft = '<think>\n```json\n["draft one","draft two"]\n```\n</think>';
    const reply = answered ? draft + '\n["正式一","正式二"]' : draft;
    const fetch = vi.fn(async () => chatReply(reply));
    vi.stubGlobal('fetch', fetch);
    const result = await pipeline.translate(items, { immediate: true });
    const final = answered ? { a: '正式一', b: '正式二' } : {};
    expect(result.results).toEqual(final);
    expect(Object.values(result.errors).map(e => e.kind)).toEqual(answered ? [] : ['invalid_response', 'invalid_response']);
    expect(await readCache(items)).toEqual(new Map(Object.entries(final)));
    expect((await readTm()).map(entry => entry.target)).toEqual(Object.values(final));
    expect(stats).toEqual([answered]);
    // A bad two-item batch is retried one item at a time. Neither may leak a draft.
    expect(fetch).toHaveBeenCalledTimes(answered ? 1 : 3);
  });

  describe.each(['batch', 'stream'])('final output hygiene: %s', mode => {
    it.each([
      ['<think>unfinished draft', ''],
      ['<think>only draft</think>', ''],
      ['<think>only draft</think>final', 'final'],
      ['请加上 <think> 再试', '请加上  再试'],
    ])('checks the result and both stores for %s', async (raw, expected) => {
      const { pipeline, stats, readCache, readTm } = outputFixture();
      const items = [{ key: 'k', text: 'A test sentence eligible for persistent memory.' }];
      const streaming = mode === 'stream';
      vi.stubGlobal('fetch', vi.fn(async () => streaming ? streamReply([...raw]) : chatReply(raw)));
      const preview: string[] = [];
      const result = await pipeline.translate(items, {
        immediate: true,
        onDelta: streaming ? (_key, part) => preview.push(part) : undefined,
      });
      expect(result.results).toEqual(expected ? { k: expected } : {});
      expect(result.errors.k?.kind).toBe(expected ? undefined : 'invalid_response');
      expect(stats).toEqual([!!expected]);
      expect(await readCache(items)).toEqual(expected ? new Map([['k', expected]]) : new Map());
      expect((await readTm()).map(entry => entry.target)).toEqual(expected ? [expected] : []);
      if (streaming && raw.startsWith('<think>')) expect(preview.join('')).toBe(expected);
    });
  });

  it('failover on network, not on invalid_response', async () => {
    const a = provider('a', 'Alpha');
    const b = provider('b', 'Beta');
    const s = settings({ failoverChain: ['b'] }, [a, b]);
    const pipeline = makePipeline(s, {
      a: (c) =>
        fake(c, {
          translateTexts: async () => {
            throw new ProviderError('network', 'down');
          },
        }),
      b: (c) => fake(c, { translateTexts: async (texts) => texts.map((t) => `B:${t}`) }),
    });
    const ok = await pipeline.translate([{ text: 'Hello', key: 'k1' }], { immediate: true });
    expect(ok.results.k1).toBe('B:Hello');
    expect(ok.actualProviderName).toBe('Beta');

    const pipeline2 = makePipeline(s, {
      a: (c) => fake(c, { translateTexts: async () => ['<think></think>'] }),
      b: (c) => fake(c, { translateTexts: async () => ['不该走到'] }),
    });
    const bad = await pipeline2.translate([{ text: 'Hello', key: 'k2' }], { immediate: true });
    expect(bad.errors.k2?.kind).toBe('invalid_response');
    expect(bad.actualProviderName).toBeUndefined();
  });

  it('fails over after a retryable rate-limit error', async () => {
    const a = provider('a', 'Alpha');
    const b = provider('b', 'Beta');
    let betaCalls = 0;
    const s = settings({ failoverChain: ['b'] }, [a, b]);
    const pipeline = makePipeline(s, {
      a: () =>
        fake(a, {
          translateTexts: async () => {
            throw new ProviderError('rate_limit', 'quota');
          },
        }),
      b: () =>
        fake(b, {
          translateTexts: async (texts) => {
            betaCalls++;
            return texts.map((text) => `B:${text}`);
          },
        }),
    });
    const res = await pipeline.translate([{ text: 'Hello', key: 'rate-key' }], { immediate: true });
    expect(res.results['rate-key']).toBe('B:Hello');
    expect(betaCalls).toBe(1);
    expect(res.actualProviderName).toBe('Beta');
  });

  it('immediate (cue) still failovers', async () => {
    const a = provider('a', 'Alpha');
    const b = provider('b', 'Beta');
    const pipeline = makePipeline(settings({ failoverChain: ['b'] }, [a, b]), {
      a: (c) =>
        fake(c, {
          translateTexts: async () => {
            throw new ProviderError('timeout', 'slow');
          },
        }),
      b: (c) => fake(c, { translateTexts: async () => ['字幕译文'] }),
    });
    const res = await pipeline.translate([{ text: 'cue text' }], { immediate: true });
    const values = Object.values(res.results);
    expect(values).toEqual(['字幕译文']);
    expect(res.actualProviderName).toBe('Beta');
  });

  it('cancelTab does not failover even if the provider reports timeout (M-05)', async () => {
    const a = provider('a', 'Alpha');
    const b = provider('b', 'Beta');
    let pipeline!: TranslationPipeline;
    let betaCalls = 0;
    pipeline = makePipeline(settings({ failoverChain: ['b'] }, [a, b]), {
      a: (c) =>
        fake(c, {
          translateTexts: async () => {
            pipeline.cancelTab(7);
            throw new ProviderError('timeout', '请求已取消');
          },
        }),
      b: (c) =>
        fake(c, {
          translateTexts: async (texts) => {
            betaCalls += 1;
            return texts.map((t) => `B:${t}`);
          },
        }),
    });
    const res = await pipeline.translate([{ text: 'Hello from a cancelled tab', key: 'k1', tabId: 7 }], {
      immediate: true,
    });
    expect(betaCalls).toBe(0);
    expect(res.errors.k1?.kind).toBe('aborted');
    expect(res.actualProviderName).toBeUndefined();
  });

  it('stream cache-hits without calling translateStream', async () => {
    const cache = new MemoryTranslationCache();
    const s = settings();
    await seed(cache, s, 'Hello', '你好');
    let streamed = 0;
    const deltas: string[] = [];
    const pipeline = makePipeline(s, {
      a: (c) =>
        fake(c, {
          translateStream: async () => {
            streamed += 1;
            return 'nope';
          },
        }),
    }, { cache });
    const res = await pipeline.translate([{ text: 'Hello', key: 'k1' }], {
      immediate: true,
      onDelta: (_key, d) => deltas.push(d),
    });
    expect(res.results.k1).toBe('你好');
    expect(streamed).toBe(0);
    expect(deltas).toEqual([]);
  });

  it('resolves an auto source from pageLanguage on the streaming path', async () => {
    const p = { ...provider('a', 'Alpha'), sourceLanguage: 'auto' };
    const sources: string[] = [];
    const pipeline = makePipeline(
      settings({ languageDetection: 'auto' }, [p]),
      {
        a: (config) =>
          fake(config, {
            translateTexts: async (texts, ctx) => {
              sources.push((ctx as TranslationContext).sourceLanguage);
              return texts.map((text) => `译:${text}`);
            },
          }),
      },
    );
    const result = await pipeline.translate(
      [{ key: 'stream-auto', text: 'Hello', pageLanguage: 'Japanese' }],
      { immediate: true, onDelta: () => undefined },
    );
    expect(result.results['stream-auto']).toBe('译:Hello');
    expect(sources).toEqual(['Japanese']);
  });

  it('stream failover does not stitch deltas across Providers', async () => {
    const a = provider('a', 'Alpha');
    const b = provider('b', 'Beta');
    const deltas: string[] = [];
    const pipeline = makePipeline(settings({ failoverChain: ['b'] }, [a, b]), {
      a: (c) =>
        fake(c, {
          translateStream: async (_text, onDelta) => {
            onDelta('<think></think>半');
            throw new ProviderError('network', 'cut');
          },
        }),
      b: (c) =>
        fake(c, {
          translateStream: async (_text, onDelta) => {
            onDelta('<think></think>不该出现');
            return '完整译文';
          },
        }),
    });
    const res = await pipeline.translate([{ text: 'Hello', key: 'k1' }], {
      immediate: true,
      onDelta: (_key, d) => deltas.push(d),
    });
    expect(res.results.k1).toBe('完整译文');
    expect(deltas).toEqual(['半']);
    expect(res.actualProviderName).toBe('Beta');
  });

  it('does not forward think-tag residue in streaming deltas (M-60)', async () => {
    const deltas: string[] = [];
    const pipeline = makePipeline(settings(), {
      a: (c) =>
        fake(c, {
          translateStream: async (_text, onDelta) => {
            onDelta('<think>secret');
            onDelta(' plan</think>');
            onDelta('开源软件');
            return '<think>secret plan</think>开源软件';
          },
        }),
    });
    const res = await pipeline.translate([{ text: 'Hello', key: 'k1' }], {
      immediate: true,
      onDelta: (_key, d) => deltas.push(d),
    });
    expect(res.results.k1).toBe('开源软件');
    expect(deltas.join('')).toBe('开源软件');
    expect(deltas.join('')).not.toContain('secret');
  });

  it('keeps unmarked selection text off the preview until the sanitized final result', async () => {
    const deltas: string[] = [];
    const pipeline = makePipeline(settings(), {
      a: (c) => fake(c, {
        translateStream: async (_text, onDelta) => {
          onDelta('你好');
          onDelta('，世界');
          return '你好，世界';
        },
      }),
    });
    const res = await pipeline.translate([{ text: 'Hello, world', key: 'selection' }], {
      immediate: true,
      onDelta: (_key, delta) => deltas.push(delta),
    });
    expect(deltas).toEqual([]);
    expect(res.results.selection).toBe('你好，世界');
  });

  it('stream sanitize-empty does not failover', async () => {
    const a = provider('a', 'Alpha');
    const b = provider('b', 'Beta');
    const pipeline = makePipeline(settings({ failoverChain: ['b'] }, [a, b]), {
      a: (c) => fake(c, { translateStream: async () => '<think>zzz</think>' }),
      b: (c) => fake(c, { translateStream: async () => '不该走到' }),
    });
    const res = await pipeline.translate([{ text: 'Hello', key: 'k1' }], {
      immediate: true,
      onDelta: () => undefined,
    });
    expect(res.errors.k1?.kind).toBe('invalid_response');
  });

  describe.each(['direct', 'native'])('stream completion through the %s provider', route => {
    it.each(['success', 'error', 'eof', 'read'])('settles once after a delta: %s', async ending => {
      const native = route === 'native';
      const { s, pipeline, stats, readCache, readTm } = outputFixture(native);
      const items = [{ key: 'hover', text: 'A sentence that must never be stored partially.' }];
      const preview: string[] = [];
      const success = ending === 'success';
      const calls: string[] = [];
      if (native) {
        let deliver: (data: unknown) => void;
        const port = {
          onMessage: { addListener: (fn: typeof deliver) => { deliver = fn; } },
          onDisconnect: { addListener: vi.fn() },
          disconnect: vi.fn(),
          postMessage({ id, method }: { id: number; method: string }) {
            calls.push(method);
            const send = (delta: string) => deliver({ jsonrpc: '2.0', method: 'translate.delta', params: { id, delta } });
            send('<think></think>首');
            if (success) {
              send('尾');
              deliver({ jsonrpc: '2.0', id, result: { translation: '首尾' } });
            } else {
              deliver({ jsonrpc: '2.0', id, error: { code: ending === 'read' ? -32001 : -32006, message: ending } });
              // A late success frame and late preview must have no effect.
              deliver({ jsonrpc: '2.0', id, result: { translation: '首' } });
              send('late');
            }
          },
        };
        vi.stubGlobal('chrome', { runtime: { connectNative: () => port } });
      } else {
        vi.stubGlobal('fetch', vi.fn(async (_url: string, init: RequestInit) => {
          calls.push(JSON.parse(String(init.body)).stream ? 'translate.stream' : 'translate');
          if (success) return streamReply(['<think></think>首', '尾']);
          if (ending === 'eof') return streamReply(['<think></think>首'], '');
          if (ending === 'error') return streamReply(['<think></think>首'], 'data: {"error":{"message":"failed"}}\n\ndata: [DONE]\n\n');
          let first = true;
          return new Response(new ReadableStream<Uint8Array>({
            pull(controller) {
              if (!first) return controller.error(new TypeError('connection closed'));
              first = false;
              controller.enqueue(new TextEncoder().encode('data: {"choices":[{"delta":{"content":"<think></think>首"}}]}\n\n'));
            },
          }));
        }));
      }
      try {
        const result = await pipeline.translate(items, { immediate: true, onDelta: (_key, d) => preview.push(d) });
        expect(calls).toEqual(['translate.stream']);
        expect(preview).toEqual(success ? ['首', '尾'] : ['首']);
        expect(stats).toEqual([success]);
        expect(result.results).toEqual(success ? { hover: '首尾' } : {});
        expect(result.errors.hover?.kind).toBe(success ? undefined : ending === 'read' ? 'network' : 'invalid_response');
        expect(await readCache(items)).toEqual(success ? new Map([['hover', '首尾']]) : new Map());
        expect((await readTm()).map(entry => entry.target)).toEqual(success ? ['首尾'] : []);
      } finally {
        if (native) disconnectHost(s.providers[0].hostName!);
      }
    });
  });

  it('does not persist a raw streaming response while hygiene is disabled', async () => {
    const cache = new MemoryTranslationCache();
    const tmStore = new MemoryTmStore();
    const tm = new TranslationMemory(tmStore, 100);
    const s = settings({
      translationMemory: { enabled: true, maxEntries: 100 },
      outputSanitize: { enabled: false, stripThink: true, stripCodeFences: false },
    });
    const source = 'A sufficiently long streaming sentence for the TM check.';
    const pipeline = makePipeline(
      s,
      {
        a: (c) =>
          fake(c, {
            translateStream: async (_text, onDelta) => {
              onDelta('<think>debug</think>raw stream');
              return '<think>debug</think>raw stream';
            },
          }),
      },
      { cache, tm },
    );
    const result = await pipeline.translate([{ text: source, key: 'stream-raw' }], {
      immediate: true,
      onDelta: () => undefined,
    });
    expect(result.results['stream-raw']).toBe('<think>debug</think>raw stream');
    expect(await cache.get([{ key: 'stream-raw', text: source }], 'a', 'English', '简体中文', 0, cacheFingerprint(s.providers[0]))).toEqual(new Map());
    expect(await tmStore.getAll()).toEqual([]);
  });

  it('does not record inflight for stream or keyless cue', async () => {
    const inflight: Array<{ key: string; text: string }[]> = [];
    const pipeline = makePipeline(settings(), {
      a: (c) => fake(c),
    }, {
      recordInflight: (_tab, _frame, items) => {
        inflight.push(items);
      },
    });
    await pipeline.translate([{ text: 'cue only' }], { immediate: true });
    await pipeline.translate([{ text: 'stream', key: 'node-1' }], {
      immediate: true,
      onDelta: () => undefined,
    });
    await pipeline.translate([{ text: 'page', key: 'node-2', tabId: 1 }], { immediate: true });
    await pipeline.translate([{ text: 'picked', key: 'selection', tabId: 1 }], { immediate: true });
    expect(inflight).toEqual([[{ key: 'node-2', text: 'page' }]]);
  });

  it.each(['model','glossary','language','frame'])('separates an active stream after a %s change', async change => {
    const s = settings({cacheEnabled:false});
    const gates: Array<() => void> = [];
    const pipeline = makePipeline(s, { a: c => fake(c, {
      translateStream: async () => {
        const answer = `translation ${gates.length}`;
        await new Promise<void>(resolve => gates.push(resolve));
        return answer;
      },
    }) });
    const run = (frameId:number) => pipeline.translate([{text:'shared',key:'same',tabId:2,frameId}],
      {onDelta:vi.fn(),immediate:true});
    const first=run(0);
    await vi.waitFor(()=>expect(gates).toHaveLength(1));
    if (change==='model') s.providers[0].model='new model';
    if (change==='glossary') s.glossary=[{source:'shared',target:'共享'}];
    if (change==='language') s.providers[0].targetLanguage='ja';
    const second=run(change==='frame'?1:0);
    await vi.waitFor(()=>expect(gates).toHaveLength(2));
    gates.reverse().forEach(release=>release());
    expect((await first).results.same).toBe('translation 0');
    expect((await second).results.same).toBe('translation 1');
  });

  it('caps concurrent Provider calls at 2 for queued streams', async () => {
    vi.useFakeTimers();
    let current = 0;
    let max = 0;
    const gate: Array<() => void> = [];
    const pipeline = makePipeline(settings(), {
      a: (c) =>
        fake(c, {
          translateStream: async () => {
            current += 1;
            max = Math.max(max, current);
            await new Promise<void>((r) => gate.push(r));
            current -= 1;
            return 'x';
          },
        }),
    });
    const pending = pipeline.translate(
      [
        { text: 'one', key: '1' },
        { text: 'two', key: '2' },
        { text: 'three', key: '3' },
      ],
      { onDelta: () => undefined },
    );
    await vi.advanceTimersByTimeAsync(BATCH_WINDOW_MS);
    await vi.waitFor(() => expect(gate.length).toBe(2));
    expect(max).toBe(2);
    gate.splice(0).forEach((r) => r());
    await vi.waitFor(() => expect(gate.length).toBe(1));
    gate.splice(0).forEach((r) => r());
    await pending;
    expect(max).toBe(2);
  });

  it('keeps the concurrency cap when every queued item is immediate', async () => {
    let current = 0;
    let max = 0;
    const gate: Array<() => void> = [];
    const pipeline = makePipeline(settings(), {
      a: (c) =>
        fake(c, {
          translateStream: async () => {
            current += 1;
            max = Math.max(max, current);
            await new Promise<void>((r) => gate.push(r));
            current -= 1;
            return 'x';
          },
        }),
    });
    const pending = pipeline.translate(
      [
        { text: 'one', key: '1' },
        { text: 'two', key: '2' },
        { text: 'three', key: '3' },
      ],
      { immediate: true, onDelta: () => undefined },
    );
    await vi.waitFor(() => expect(gate.length).toBe(2));
    expect(max).toBe(2);
    gate.splice(0).forEach((r) => r());
    await vi.waitFor(() => expect(gate.length).toBe(1));
    gate.splice(0).forEach((r) => r());
    await pending;
    expect(max).toBe(2);
  });

  it('writes cache.put on a Provider miss with the source text (M-18)', async () => {
    const cache = new MemoryTranslationCache();
    const put = vi.spyOn(cache, 'put');
    const pipeline = makePipeline(settings(), { a: (c) => fake(c) }, { cache });
    const res = await pipeline.translate([{ text: 'Hello', key: 'k1' }], { immediate: true });
    expect(res.results.k1).toBe('译:Hello');
    expect(put).toHaveBeenCalled();
    const [items, providerId, source, target, glossaryVersion] = put.mock.calls[0];
    expect(items).toEqual([{ text: 'Hello', translated: '译:Hello' }]);
    expect(providerId).toBe('a');
    expect(source).toBe('English');
    expect(target).toBe('简体中文');
    expect(glossaryVersion).toBe(0);
  });

  it('flushes a non-immediate enqueue after the batch window (M-18)', async () => {
    vi.useFakeTimers();
    const calls: string[][] = [];
    const pipeline = makePipeline(settings(), {
      a: (c) =>
        fake(c, {
          translateTexts: async (texts) => {
            calls.push(texts);
            return texts.map((t) => `译:${t}`);
          },
        }),
    });
    const pending = pipeline.translate([{ text: 'Hello', key: 'k1' }]);
    expect(calls).toEqual([]);
    await vi.advanceTimersByTimeAsync(BATCH_WINDOW_MS);
    const res = await pending;
    expect(res.results.k1).toBe('译:Hello');
    expect(calls).toEqual([['Hello']]);
  });

  it('cancelTab drains queued items so the Provider is never called (M-21)', async () => {
    vi.useFakeTimers();
    const calls: string[][] = [];
    const pipeline = makePipeline(settings(), {
      a: (c) =>
        fake(c, {
          translateTexts: async (texts) => {
            calls.push(texts);
            return texts.map((t) => `译:${t}`);
          },
        }),
    });
    const pending = pipeline.translate([{ text: 'Hello', key: 'k1', tabId: 7 }]);
    await Promise.resolve();
    await Promise.resolve();
    pipeline.cancelTab(7);
    await vi.advanceTimersByTimeAsync(BATCH_WINDOW_MS);
    const res = await pending;
    expect(res.errors.k1?.kind).toBe('aborted');
    expect(calls).toEqual([]);
  });

  it('cancels only the requested frame while preserving work in a sibling frame', async () => {
    const pending = new Map<string, {
      signal: AbortSignal;
      resolve: () => void;
    }>();
    const pipeline = makePipeline(settings(), {}, {
      createProvider: (config) => ({
        config,
        translateTexts: async (texts, _ctx, signal) =>
          new Promise<string[]>((resolve, reject) => {
            const text = texts[0];
            const onAbort = (): void => reject(new ProviderError('aborted', '请求已取消'));
            signal.addEventListener('abort', onAbort, { once: true });
            pending.set(text, {
              signal,
              resolve: () => {
                signal.removeEventListener('abort', onAbort);
                resolve(texts.map((value) => `译:${value}`));
              },
            });
          }),
      }),
    });
    const result = pipeline.translate(
      [
        { key: 'one', text: 'frame one', tabId: 11, frameId: 1 },
        { key: 'two', text: 'frame two', tabId: 11, frameId: 2 },
      ],
      { immediate: true },
    );
    await vi.waitFor(() => expect(pending.size).toBe(2));

    pipeline.cancelFrame(11, 1);
    expect(pending.get('frame one')!.signal.aborted).toBe(true);
    expect(pending.get('frame two')!.signal.aborted).toBe(false);
    pending.get('frame two')!.resolve();

    const translated = await result;
    expect(translated.errors.one?.kind).toBe('aborted');
    expect(translated.results.two).toBe('译:frame two');
  });

  it('does not batch items that differ in domain, pageLanguage, or frameId (M-22)', async () => {
    const calls: string[][] = [];
    const pipeline = makePipeline(settings(), {
      a: (c) =>
        fake(c, {
          translateTexts: async (texts) => {
            calls.push(texts);
            return texts.map((t) => `译:${t}`);
          },
        }),
    });
    const [r1, r2, r3] = await Promise.all([
      pipeline.translate([{ text: 'A', key: 'k1', tabId: 1, frameId: 0, domain: 'a.example' }], {
        immediate: true,
      }),
      pipeline.translate([{ text: 'B', key: 'k2', tabId: 1, frameId: 0, domain: 'b.example' }], {
        immediate: true,
      }),
      pipeline.translate(
        [{ text: 'C', key: 'k3', tabId: 1, frameId: 3, pageLanguage: 'Japanese' }],
        { immediate: true },
      ),
    ]);
    expect(r1.results.k1).toBe('译:A');
    expect(r2.results.k2).toBe('译:B');
    expect(r3.results.k3).toBe('译:C');
    expect(calls).toHaveLength(3);
    expect(calls.map((c) => c.join(',')).sort()).toEqual(['A', 'B', 'C']);
  });

  it('failovers when createProvider throws a network error (M-23)', async () => {
    const a = provider('a', 'Alpha');
    const b = provider('b', 'Beta');
    const pipeline = makePipeline(
      settings({ failoverChain: ['b'] }, [a, b]),
      { b: (c) => fake(c) },
      {
        createProvider: (c) => {
          if (c.id === 'a') throw new ProviderError('network', 'factory boom');
          return fake(c);
        },
      },
    );
    const res = await pipeline.translate([{ text: 'Hello', key: 'k1' }], { immediate: true });
    expect(res.results.k1).toBe('译:Hello');
    expect(res.actualProviderName).toBe('Beta');
  });

  it('completeTasks includes invalid_response keys (M-23)', async () => {
    const done: Array<{ keys: string[]; frameId?: number }> = [];
    const pipeline = makePipeline(
      settings(),
      { a: (c) => fake(c, { translateTexts: async () => [''] }) },
      {
        completeTasks: async (_tab, keys, frameId) => {
          done.push({ keys, frameId });
        },
      },
    );
    const res = await pipeline.translate([{ text: 'Hello', key: 'k1', tabId: 1, frameId: 3 }], {
      immediate: true,
    });
    expect(res.errors.k1?.kind).toBe('invalid_response');
    expect(done).toEqual([{ keys: ['k1'], frameId: 3 }]);
  });

  it('settles only the recorded task even when the same key is submitted again before completion', async () => {
    const table = new TaskTable(new MemoryTaskStore());
    const item = { text: 'same paragraph', key: 'p1-0', tabId: 1, frameId: 0 };
    let finish!: () => void;
    const settled = new Promise<void>(resolve => { finish = resolve; });
    let second: string | undefined;
    const pipeline = makePipeline(settings(), {
      a: c => fake(c, { translateTexts: async () => {
        await table.markInflight(1, 0, [item]);
        second = (await table.listInflight())[1].recordId;
        return ['翻译'];
      } }),
    }, {
      recordInflight: (tab, frame, items) => table.markInflight(tab!, frame!, items),
      completeTasks: async (tab, keys, frame, ids) => {
        await table.markDone(tab!, keys, frame, ids);
        finish();
      },
    });
    const result = await pipeline.translate([item], { immediate: true });
    expect(result.results[item.key]).toBe('翻译');
    await settled;
    expect(second).toBeTruthy();
    expect((await table.listInflight()).map(row => row.recordId)).toEqual([second]);
  });

  it.each([{ model: 'other-model' }, { thinkingLevel: 'low' as const }])('cache misses after changing model settings to %j (M-24)', async (change) => {
    const cache = new MemoryTranslationCache();
    const s = settings();
    await seed(cache, s, 'Hello', '你好');
    const next = settings({}, [{ ...s.providers[0], ...change }]);
    const calls: string[][] = [];
    const pipeline = makePipeline(
      next,
      {
        a: (c) =>
          fake(c, {
            translateTexts: async (texts) => {
              calls.push(texts);
              return texts.map((t) => `新:${t}`);
            },
          }),
      },
      { cache },
    );
    const res = await pipeline.translate([{ text: 'Hello', key: 'k1' }], { immediate: true });
    expect(res.results.k1).toBe('新:Hello');
    expect(calls).toEqual([['Hello']]);
  });

  it('source=auto cache lookup uses the resolved pageLanguage (M-24)', async () => {
    const cache = new MemoryTranslationCache();
    const p = { ...provider('a', 'Alpha'), sourceLanguage: 'auto' };
    const s = settings({ languageDetection: 'auto' }, [p]);
    const ctx = buildContext(s, p, undefined, 'Japanese');
    await cache.put(
      [{ text: 'Hello', translated: 'こんにちは' }],
      p.id,
      ctx.sourceLanguage,
      ctx.targetLanguage,
      s.glossaryVersion,
      cacheFingerprint(p),
    );
    const calls: string[][] = [];
    const pipeline = makePipeline(
      s,
      {
        a: (c) =>
          fake(c, {
            translateTexts: async (texts) => {
              calls.push(texts);
              return texts.map((t) => `译:${t}`);
            },
          }),
      },
      { cache },
    );
    const res = await pipeline.translate(
      [{ text: 'Hello', key: 'k1', pageLanguage: 'Japanese' }],
      { immediate: true },
    );
    expect(res.results.k1).toBe('こんにちは');
    expect(calls).toEqual([]);
  });

  it('deletes a cache entry that sanitizes to empty and refetches (M-25)', async () => {
    const cache = new MemoryTranslationCache();
    const s = settings();
    await seed(cache, s, 'Hello', '<think>x</think>');
    const deleted: string[][] = [];
    const origDelete = cache.delete.bind(cache);
    cache.delete = async (texts, ...rest) => {
      deleted.push(texts);
      return origDelete(texts, ...rest);
    };
    const calls: string[][] = [];
    const pipeline = makePipeline(
      s,
      {
        a: (c) =>
          fake(c, {
            translateTexts: async (texts) => {
              calls.push(texts);
              return texts.map((t) => `译:${t}`);
            },
          }),
      },
      { cache },
    );
    const res = await pipeline.translate([{ text: 'Hello', key: 'k1' }], { immediate: true });
    expect(res.results.k1).toBe('译:Hello');
    expect(deleted).toEqual([['Hello']]);
    expect(calls).toEqual([['Hello']]);
  });

  it('failover success writes cache under the primary provider id (M-25)', async () => {
    const cache = new MemoryTranslationCache();
    const put = vi.spyOn(cache, 'put');
    const a = provider('a', 'Alpha');
    const b = provider('b', 'Beta');
    const pipeline = makePipeline(
      settings({ failoverChain: ['b'] }, [a, b]),
      {
        a: (c) =>
          fake(c, {
            translateTexts: async () => {
              throw new ProviderError('network', 'down');
            },
          }),
        b: (c) => fake(c),
      },
      { cache },
    );
    const res = await pipeline.translate([{ text: 'Hello', key: 'k1' }], { immediate: true });
    expect(res.results.k1).toBe('译:Hello');
    expect(res.actualProviderName).toBe('Beta');
    expect(put.mock.calls[0][1]).toBe('a');
  });

  it('reuses a fallback result on the next request when provider models differ', async () => {
    const cache = new MemoryTranslationCache();
    const a = { ...provider('a', 'Alpha'), model: 'primary-model' };
    const b = { ...provider('b', 'Beta'), model: 'backup-model' };
    const calls: string[] = [];
    const s = settings({ failoverChain: ['b'] }, [a, b]);
    const pipeline = makePipeline(
      s,
      {
        a: (c) => fake(c, {
          translateTexts: async () => {
            calls.push('a');
            throw new ProviderError('network', 'down');
          },
        }),
        b: (c) => fake(c, {
          translateTexts: async (texts) => {
            calls.push('b');
            return texts.map(() => '备用结果');
          },
        }),
      },
      { cache },
    );
    expect((await pipeline.translate([{ text: 'same fallback text', key: 'one' }], { immediate: true })).results.one)
      .toBe('备用结果');
    expect((await pipeline.translate([{ text: 'same fallback text', key: 'two' }], { immediate: true })).results.two)
      .toBe('备用结果');
    expect(calls).toEqual(['a', 'b']);
  });

  it('reuses a fallback result under the primary identity when models match', async () => {
    const cache = new MemoryTranslationCache();
    const a = provider('a', 'Alpha');
    const b = provider('b', 'Beta');
    const calls: string[] = [];
    const s = settings({ failoverChain: ['b'] }, [a, b]);
    const pipeline = makePipeline(
      s,
      {
        a: (c) => fake(c, {
          translateTexts: async () => {
            calls.push('a');
            throw new ProviderError('network', 'down');
          },
        }),
        b: (c) => fake(c, {
          translateTexts: async () => {
            calls.push('b');
            return ['备用结果'];
          },
        }),
      },
      { cache },
    );
    await pipeline.translate([{ text: 'same model fallback text', key: 'one' }], { immediate: true });
    const second = await pipeline.translate(
      [{ text: 'same model fallback text', key: 'two' }],
      { immediate: true },
    );
    expect(second.results.two).toBe('备用结果');
    expect(calls).toEqual(['a', 'b']);
  });

  it('reports the actual fallback provider while preserving the primary language pair', async () => {
    const a = { ...provider('a', 'Alpha'), targetLanguage: '中文' };
    const b = { ...provider('b', 'Beta'), targetLanguage: 'Français' };
    const s = settings({ failoverChain: ['b'] }, [a, b]);
    const pipeline = makePipeline(s, {
      a: (c) => fake(c, { translateTexts: async () => { throw new ProviderError('network', 'down'); } }),
      b: (c) => fake(c, { translateTexts: async (_texts, ctx) => [(ctx as TranslationContext).targetLanguage] }),
    });
    const result = await pipeline.translate([{ text: 'language fallback text', key: 'k' }], { immediate: true });
    expect(result.results.k).toBe('中文');
    expect(result.actualProviderId).toBe('b');
    expect(result.actualProviderName).toBe('Beta');
  });

  it('re-splits a failed batch for a smaller fallback provider', async () => {
    const a = { ...provider('a', 'Alpha'), maxBatchItems: 3, maxBatchChars: 500 };
    const b = { ...provider('b', 'Beta'), maxBatchItems: 1, maxBatchChars: 60 };
    const batches: string[][] = [];
    const s = settings({ failoverChain: ['b'] }, [a, b]);
    const pipeline = makePipeline(s, {
      a: (c) => fake(c, { translateTexts: async () => { throw new ProviderError('network', 'down'); } }),
      b: (c) => fake(c, {
        translateTexts: async (texts) => {
          batches.push(texts);
          return texts.map((text) => `B:${text}`);
        },
      }),
    });
    const items = ['a'.repeat(60), 'b'.repeat(60), 'c'.repeat(60)].map((text, i) => ({ text, key: String(i) }));
    const result = await pipeline.translate(items, { immediate: true });
    expect(Object.values(result.results)).toEqual(items.map((item) => `B:${item.text}`));
    expect(batches).toEqual(items.map((item) => [item.text]));
  });

  it('isolates domain-dependent prompt results in cache and TM', async () => {
    const s = settings({ translationMemory: { enabled: true, maxEntries: 50 } });
    s.providers[0].userPromptTemplate = 'Terms for {{domain}}: {{texts}}';
    const calls: string[] = [];
    const store = new MemoryTmStore();
    const tm = new TranslationMemory(store, 50);
    const pipeline = makePipeline(s, {
      a: (c) => fake(c, {
        translateTexts: async (_texts, ctx) => {
          const context = ctx as TranslationContext;
          calls.push(context.domain ?? '');
          return [context.domain === 'river.example' ? 'river' : 'finance'];
        },
      }),
    }, { tm });
    const request = (domain: string, key: string) => pipeline.translate(
      [{ text: 'domain-sensitive sentence', key, domain }],
      { immediate: true },
    );
    expect((await request('finance.example', 'a')).results.a).toBe('finance');
    expect((await request('river.example', 'b')).results.b).toBe('river');
    expect((await request('finance.example', 'c')).results.c).toBe('finance');
    expect(calls).toEqual(['finance.example', 'river.example']);
    const entries = await tm.stats();
    expect(entries.entries).toBe(2);
    expect(JSON.stringify(await store.getAll())).not.toContain('finance.example');
  });

  it('records invalid_response as a failure, not a success (M-52)', async () => {
    const stats: Array<{ ok: boolean; message?: string }> = [];
    const pipeline = makePipeline(
      settings(),
      { a: (c) => fake(c, { translateTexts: async () => ['<think>x</think>'] }) },
      {
        recordStat: (_id, ok, _ms, message) => {
          stats.push({ ok, message });
        },
      },
    );
    const res = await pipeline.translate([{ text: 'Hello', key: 'k1' }], { immediate: true });
    expect(res.errors.k1?.kind).toBe('invalid_response');
    expect(stats).toEqual([{ ok: false, message: 'invalid_response' }]);
  });

  it('does not record an aborted request as a Provider failure (M-52)', async () => {
    const stats: Array<{ ok: boolean }> = [];
    let pipeline!: TranslationPipeline;
    pipeline = makePipeline(
      settings(),
      {
        a: (c) =>
          fake(c, {
            translateTexts: async () => {
              pipeline.cancelTab(7);
              throw new ProviderError('aborted', '请求已取消');
            },
          }),
      },
      {
        recordStat: (_id, ok) => {
          stats.push({ ok });
        },
      },
    );
    const res = await pipeline.translate([{ text: 'Hello', key: 'k1', tabId: 7 }], {
      immediate: true,
    });
    expect(res.errors.k1?.kind).toBe('aborted');
    expect(stats).toEqual([]);
  });

  it('records stream hygiene-empty as invalid_response stats (M-52)', async () => {
    const stats: Array<{ ok: boolean; message?: string }> = [];
    const pipeline = makePipeline(
      settings(),
      {
        a: (c) =>
          fake(c, {
            translateStream: async () => '<think>x</think>',
          }),
      },
      {
        recordStat: (_id, ok, _ms, message) => {
          stats.push({ ok, message });
        },
      },
    );
    const res = await pipeline.translate([{ text: 'Hello', key: 'k1' }], {
      immediate: true,
      onDelta: () => undefined,
    });
    expect(res.errors.k1?.kind).toBe('invalid_response');
    expect(stats).toEqual([{ ok: false, message: 'invalid_response' }]);
  });

  it('fans out a duplicate in-queue key to one Provider call (M-82)', async () => {
    vi.useFakeTimers();
    const calls: string[][] = [];
    const pipeline = makePipeline(settings(), {
      a: (c) =>
        fake(c, {
          translateTexts: async (texts) => {
            calls.push(texts);
            return texts.map((t) => `译:${t}`);
          },
        }),
    });
    const p1 = pipeline.translate([{ text: 'Hello', key: 'k1', tabId: 1, frameId: 0 }]);
    const p2 = pipeline.translate([{ text: 'Hello', key: 'k1', tabId: 1, frameId: 0 }]);
    await vi.advanceTimersByTimeAsync(BATCH_WINDOW_MS);
    const [r1, r2] = await Promise.all([p1, p2]);
    expect(r1.results.k1).toBe('译:Hello');
    expect(r2.results.k1).toBe('译:Hello');
    expect(calls).toEqual([['Hello']]);
  });

  it('aborts the whole batch when a later item signal fires (M-82)', async () => {
    const ac1 = new AbortController();
    const ac2 = new AbortController();
    let markStarted: () => void = () => undefined;
    const started = new Promise<void>((resolve) => {
      markStarted = resolve;
    });
    const pipeline = makePipeline(settings(), {
      a: (c) =>
        fake(c, {
          translateTexts: async (_texts: string[], _ctx: unknown, signal?: AbortSignal) => {
            markStarted();
            await new Promise<void>((_resolve, reject) => {
              const fail = (): void => reject(new ProviderError('aborted', '请求已取消'));
              if (!signal || signal.aborted) {
                fail();
                return;
              }
              signal.addEventListener('abort', fail);
            });
            return [];
          },
        }),
    });
    const p1 = pipeline.translate([{ text: 'A', key: 'k1', tabId: 1 }], { signal: ac1.signal });
    const p2 = pipeline.translate([{ text: 'B', key: 'k2', tabId: 1 }], { signal: ac2.signal });
    await started;
    ac2.abort();
    const [r1, r2] = await Promise.all([p1, p2]);
    expect(r1.errors.k1?.kind).toBe('aborted');
    expect(r2.errors.k2?.kind).toBe('aborted');
  });

  it('keeps cacheScope off the Provider and TM, and in the cache key (M-07)', async () => {
    const cache = new MemoryTranslationCache();
    const tm = new TranslationMemory(new MemoryTmStore(), 100);
    const calls: string[][] = [];
    const inflight: Array<{ key: string; text: string }> = [];
    const s = settings({ translationMemory: { enabled: true, maxEntries: 100 } });
    const fp = cacheFingerprint(s.providers[0]);
    const pipeline = makePipeline(
      s,
      {
        a: (c) =>
          fake(c, {
            translateTexts: async (texts) => {
              calls.push(texts);
              return texts.map((t) => `译:${t}`);
            },
          }),
      },
      {
        cache,
        tm,
        recordInflight: async (_tab, _frame, items) => {
          inflight.push(...items);
        },
      },
    );
    const body = 'Hello, world!';
    const scopeA = 'pdf|fileid:X|p1|i0|';
    const scopeB = 'pdf|fileid:X|p1|i1|';
    const res = await pipeline.translate(
      [{ text: body, key: 'p1-0', cacheScope: scopeA, tabId: 9 }],
      { immediate: true },
    );
    expect(res.results['p1-0']).toBe(`译:${body}`);
    expect(calls).toEqual([[body]]);
    expect(inflight).toEqual([{ key: 'p1-0', text: `${scopeA}${body}` }]);

    const tmHits = await tm.lookup([{ key: 'body', text: body }], 'English|简体中文', 0, 'a:' + fp);
    expect(tmHits.get('body')).toBe(`译:${body}`);
    const tmPrefixed = await tm.lookup(
      [{ key: 'scoped', text: `${scopeA}${body}` }],
      'English|简体中文', 0, 'a:' + fp,
    );
    expect(tmPrefixed.size).toBe(0);

    const cacheHits = await cache.get(
      [{ key: 'scoped', text: `${scopeA}${body}` }],
      'a',
      'English',
      '简体中文',
      0,
      fp,
    );
    expect(cacheHits.get('scoped')).toBe(`译:${body}`);
    const cacheBody = await cache.get(
      [{ key: 'body', text: body }],
      'a',
      'English',
      '简体中文',
      0,
      fp,
    );
    expect(cacheBody.size).toBe(0);

    const cacheOther = await cache.get(
      [{ key: 'other', text: `${scopeB}${body}` }],
      'a',
      'English',
      '简体中文',
      0,
      fp,
    );
    expect(cacheOther.size).toBe(0);

    calls.length = 0;
    const hit = await pipeline.translate(
      [{ text: body, key: 'p1-0b', cacheScope: scopeA, tabId: 9 }],
      { immediate: true },
    );
    expect(hit.results['p1-0b']).toBe(`译:${body}`);
    expect(calls).toEqual([]);

    const cacheOnly = new MemoryTranslationCache();
    const cacheCalls: string[][] = [];
    const cachePipeline = makePipeline(
      settings({ cacheEnabled: true, translationMemory: { enabled: false, maxEntries: 100 } }),
      {
        a: (c) =>
          fake(c, {
            translateTexts: async (texts) => {
              cacheCalls.push(texts);
              return texts.map((t) => `译:${t}`);
            },
          }),
      },
      { cache: cacheOnly },
    );
    await cachePipeline.translate(
      [{ text: body, key: 'p1-0', cacheScope: scopeA }],
      { immediate: true },
    );
    cacheCalls.length = 0;
    const miss = await cachePipeline.translate(
      [{ text: body, key: 'p1-1', cacheScope: scopeB }],
      { immediate: true },
    );
    expect(miss.results['p1-1']).toBe(`译:${body}`);
    expect(cacheCalls).toEqual([[body]]);
    cacheCalls.length = 0;
    const scopedHit = await cachePipeline.translate(
      [{ text: body, key: 'p1-0c', cacheScope: scopeA }],
      { immediate: true },
    );
    expect(scopedHit.results['p1-0c']).toBe(`译:${body}`);
    expect(cacheCalls).toEqual([]);
  });
});


describe('translation reuse and per-item decisions', () => {
  it.each([true, false])('scopes every route, parser and document change with cache=%s', async cacheEnabled => {
    const origin = { ...provider('a','A'), type: 'custom-http' as const, responsePath: 'wrong' };
    const s = settings({ cacheEnabled, translationMemory: { enabled: !cacheEnabled, maxEntries: 50 } }, [origin]);
    const store = new MemoryTmStore();
    const tm = new TranslationMemory(store);
    const text = 'The same source sentence.';
    await tm.remember([{ source: text, target: 'legacy' }], 'English|简体中文');
    let calls = 0;
    const pipeline = makePipeline(s, { a: c => fake(c, { translateTexts: async () => [String(++calls)] }) }, { tm });
    async function lookup(config: ProviderConfig, section?: string) {
      s.providers = [config];
      return (await pipeline.translate([{ key: 'k', text, documentContext: section ? { section } : undefined }],
        { immediate: true })).results.k;
    }
    const fixed = { ...origin, responsePath: 'right' };
    const next = { ...fixed, baseUrl: origin.baseUrl + '?deployment=2' };
    const moved = { ...next, baseUrl: 'https://second.example.test/api' };
    expect(await lookup(origin)).toBe('1');
    expect(await lookup(origin)).toBe('1');
    expect(await lookup(fixed)).toBe('2');
    expect(await lookup(next)).toBe('3');
    expect(await lookup(moved)).toBe('4');
    expect(await lookup(moved, 'A')).toBe('5');
    expect(await lookup({ ...moved, responsePath: 'other' }, 'A')).toBe('6');
    expect(await lookup(moved, 'A')).toBe('5');
    expect(await lookup({ ...fixed, apiKey: 'updated-secret' })).toBe('2');
    expect(await lookup(origin)).toBe('1');
    expect(calls).toBe(6);
    const rows = await store.getAll();
    expect(rows.some(row => row.target === 'legacy')).toBe(true);
    expect(JSON.stringify(rows)).not.toMatch(/deployment|example.test|updated-secret/);
  });

  it.each([false, true])('retries only the eligible split even if order is reversed=%s', async reverse => {
    const s = settings({ failoverChain: ['b','c'] }, [provider('a','A'),
      { ...provider('b','B'), maxBatchItems: 1 }, provider('c','C')]);
    const last = vi.fn(async (texts: string[]) => texts.map(text => 'C:' + text));
    const pipeline = makePipeline(s, {
      a: c => fake(c, { translateTexts: async () => { throw new ProviderError('server','down'); } }),
      b: c => fake(c, { translateTexts: async ([text]) => {
        if (text === 'first') throw new ProviderError('network','retry');
        if (text === 'second') throw new ProviderError('invalid_response','malformed');
        if (text === 'third') throw new ProviderError('quota','no quota');
        return ['ok'];
      } }),
      c: c => fake(c, { translateTexts: last }),
    });
    const items = ['first','second','third','fourth'].map(key => ({ key, text: key }));
    const result = await pipeline.translate(reverse ? items.reverse() : items, { immediate: true });
    expect(last.mock.calls.map(([texts]) => texts)).toEqual([['first']]);
    expect(result.results).toEqual({ first: 'C:first', fourth: 'ok' });
    expect(result.errors).toEqual({
      second: { kind: 'invalid_response', message: 'malformed' }, third: { kind: 'quota', message: 'no quota' },
    });
  });

  it.each(['hover','selection'])('withholds an orphan reasoning prefix on %s', async key => {
    const preview: string[] = [];
    const pipeline = makePipeline(settings(), { a: c => fake(c, { translateStream: async (_, send) => {
      for (const part of ['private draft\n', '</th', 'ink>', '答', '案']) send(part);
      return 'private draft\n</think>答案';
    } }) });
    const answer = await pipeline.translate([{ key, text: 'source' }],
      { immediate: true, onDelta: (_, piece) => preview.push(piece) });
    expect(preview).toEqual(['答', '案']);
    expect(answer.results[key]).toBe('答案');
  });
});

describe('page cancellation ownership', () => {
  it.each(['cue', 'selection', 'draft', 'stream'])('keeps a same-frame %s request alive', async kind => {
    const pending = new Map<string, { signal: AbortSignal; finish: () => void }>();
    function hold(key: string, signal: AbortSignal) {
      return new Promise<string>((resolve, reject) => {
        signal.addEventListener('abort', () => reject(new ProviderError('aborted','cancelled')));
        pending.set(key, { signal, finish: () => resolve('ok') });
      });
    }
    const pipeline = makePipeline(settings(), {}, { createProvider: config => ({
      config,
      translateTexts: async ([text], _ctx, signal) => [await hold(text, signal)],
      translateStream: async (text, _ctx, _emit, signal) => hold(text, signal),
    }) });
    const frame = { tabId: 12, frameId: 2 };
    const page = pipeline.translate([{ ...frame, key: 'wt-1', text: 'page' }], { immediate: true });
    const other = pipeline.translate([{ ...frame, text: 'other',
      key: kind === 'cue' ? undefined : kind === 'draft' ? '0' : 'selection', draft: kind === 'draft' }],
      { immediate: true, onDelta: kind === 'stream' ? vi.fn() : undefined });
    await vi.waitFor(() => expect(pending.size).toBe(2));
    pipeline.cancelFrame(12, 2);
    expect(pending.get('page')!.signal.aborted).toBe(true);
    expect(pending.get('other')!.signal.aborted).toBe(false);
    pending.get('other')!.finish();
    expect((await page).errors['wt-1'].kind).toBe('aborted');
    expect(Object.values((await other).results)).toEqual(['ok']);
  });

  it('separates queued page, cue and selection in one flush and cancels all on tab removal', async () => {
    const sent: string[][] = [];
    const p = makePipeline(settings(), { a: c => fake(c, { translateTexts: async texts => {
      sent.push(texts);
      return texts.map(t => 'ok:' + t);
    } }) });
    const request = () => p.translate([{ key: 'page', text: 'page', tabId: 9 },
      { key: 'selection', text: 'picked', tabId: 9 }, { text: 'cue', tabId: 9 }]);
    const pending = request();
    await Promise.resolve();
    p.cancelFrame(9, 0);
    const result = await pending;
    expect(result.errors.page.kind).toBe('aborted');
    expect(result.results.selection).toBe('ok:picked');
    expect(sent).toEqual([['picked'], ['cue']]);
    const next = request();
    p.cancelTab(9);
    expect(Object.values((await next).errors).map(e => e.kind)).toEqual(['aborted','aborted','aborted']);
    expect(sent).toHaveLength(2);
  });
});
