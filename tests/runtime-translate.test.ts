import { afterEach, describe, expect, it, vi } from 'vitest';
import { defaultRuntimeTranslateItems } from '../src/content/runtimeTranslate';
import type { StreamPortMessage } from '../src/messaging/messages';
import { bindStreamPort } from '../src/background/streamPort';
import { defaultProvider, defaultSettings } from '../src/shared/constants';
import { ProviderError } from '../src/providers/provider';
import { TranslationPipeline } from '../src/translation/pipeline';
import { MemoryTranslationCache } from '../src/storage/cache';
import { MemoryTmStore, TranslationMemory } from '../src/storage/tm';

function mockPort() {
  let receive: (message: StreamPortMessage) => void = () => {};
  let disconnect: () => void = () => {};
  return {
    onMessage: { addListener: (listener: typeof receive) => { receive = listener; } },
    onDisconnect: { addListener: (listener: typeof disconnect) => { disconnect = listener; } },
    postMessage: vi.fn(),
    disconnect: vi.fn(),
    receive: (message: StreamPortMessage) => receive(message),
    drop: () => disconnect(),
  };
}

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

function ports(pipeline: TranslationPipeline, blocked: () => Promise<boolean>) {
  const frames: StreamPortMessage[] = [];
  const channels: Set<(value:unknown)=>void>[] = [];
  const event = () => {
    const listeners = new Set<(value:unknown)=>void>();
    channels.push(listeners);
    return {
      addListener: (fn:(v:unknown)=>void)=>listeners.add(fn),
      removeListener: (fn:(v:unknown)=>void)=>listeners.delete(fn),
      send: (value?:unknown)=>listeners.forEach(fn=>fn(value)),
    };
  };
  vi.stubGlobal('chrome',{runtime:{connect:()=>{
    const input=event(), output=event(), closed=event();
    bindStreamPort({
      name:'wt-stream',sender:{tab:{id:3},frameId:7}, onMessage:input, onDisconnect:closed,
      disconnect:closed.send, postMessage:(message:StreamPortMessage)=>{frames.push(message);output.send(message)},
    } as unknown as chrome.runtime.Port, pipeline, blocked);
    return {onMessage:output,onDisconnect:closed,postMessage:input.send,disconnect:closed.send};
  }}});
  return {frames, active:()=>channels.reduce((n,ch)=>n+ch.size,0)};
}

it.each(['settings','context','read','fallback','direct'])('delivers one terminal path through both port adapters: %s',async phase=>{
  vi.useFakeTimers();
  const providers=['primary','backup'].map(id=>({...defaultProvider(),id,name:id+' provider',baseUrl:'https://example.test'}));
  const settings={...defaultSettings(),activeProviderId:'primary',providers,cacheEnabled:false,failoverChain:['backup']};
  const pipeline=new TranslationPipeline({
    getSettings:async force=>{
      if (phase==='context' && force) return {...settings,glossary:[null]} as unknown as typeof settings;
      return settings;
    },
    tm:new TranslationMemory(new MemoryTmStore()),cache:new MemoryTranslationCache(),
    createProvider:config=>({
      config,translateTexts:async ()=>{throw Error('expected stream')},
      translateStream:async (_text,_ctx,emit)=>{
        if (phase==='read') throw new ProviderError('invalid_response','no end');
        if (phase==='fallback' && config.id==='primary') throw new ProviderError('network','offline');
        emit('piece');
        return 'translation';
      },
    }),
  });
  const pair=ports(pipeline,async()=>{if(phase==='settings') throw Error('unavailable');return false});
  const run=()=>defaultRuntimeTranslateItems([{text:'source',key:'key'}],{onDelta:vi.fn()});
  const result=run();
  await vi.advanceTimersByTimeAsync(0);
  const failed=['settings','context','read'].includes(phase);
  expect(pair.frames.filter(f=>f.type!=='delta').map(f=>f.type)).toEqual([failed?'error':'done','finished']);
  expect(pair.active()).toBe(0);
  expect(vi.getTimerCount()).toBe(0);
  const value=await result;
  if(failed) expect(value.errors.key).toBeDefined();
  else expect(value.results.key).toBe('translation');
  if(phase==='fallback') {
    expect(pair.frames.find(f=>f.type==='done')).toMatchObject({actualProviderId:'backup',actualProviderName:'backup provider'});
    expect(value).toMatchObject({actualProviderId:'backup',actualProviderName:'backup provider'});
  } else expect(value.actualProviderName).toBeUndefined();
  phase='direct';
  expect((await run()).results.key).toBe('translation');
  expect(pair.active()).toBe(0);
});

it.each([[0],[1],[0,1]].map(closed=>({closed})))('keeps live ports subscribed when closing $closed',async ({closed})=>{
  vi.useFakeTimers();
  let finish!:()=>void, emit!:(s:string)=>void, signal!:AbortSignal;
  const work=vi.fn();
  const config={...defaultProvider(),baseUrl:'https://example.test'};
  const pipeline=new TranslationPipeline({
    getSettings:async()=>({...defaultSettings(),activeProviderId:config.id,providers:[config]}),
    tm:new TranslationMemory(new MemoryTmStore()),cache:new MemoryTranslationCache(),
    createProvider:()=>({config,translateTexts:async()=>[],translateStream:async (_t,_c,delta,token)=>{
      work();emit=delta;signal=token;await new Promise<void>(resolve=>{finish=resolve});return 'answer';
    }}),
  });
  const endpoints=ports(pipeline,async()=>false);
  const controllers=[new AbortController(),new AbortController()];
  const deltas=[vi.fn(),vi.fn()];
  const done=Promise.allSettled(controllers.map((c,i)=>defaultRuntimeTranslateItems([{key:'one',text:'text'}],
    {onDelta:deltas[i],signal:c.signal})));
  await vi.advanceTimersByTimeAsync(0);
  expect(work).toHaveBeenCalledOnce();
  for(const i of closed) controllers[i].abort();
  expect(signal.aborted).toBe(closed.length===2);
  emit('private draft');
  emit('</thi');
  expect(deltas.every(delta => delta.mock.calls.length === 0)).toBe(true);
  emit('nk>preview');
  for (const [i, delta] of deltas.entries()) {
    expect(delta.mock.calls).toEqual(closed.includes(i) ? [] : [['one', 'preview']]);
  }
  finish();
  const results=await done;
  for(const [i,result] of results.entries()){
    expect(result.status).toBe(closed.includes(i)?'rejected':'fulfilled');
    if(result.status==='fulfilled') expect(result.value.results.one).toBe('answer');
    expect(deltas[i]).toHaveBeenCalledTimes(closed.includes(i)?0:1);
  }
  expect(endpoints.active()).toBe(0);
});

describe('runtime translation adapter', () => {
  it('carries pageLanguage through both one-shot and streaming initialization', async () => {
    const port = mockPort();
    const connect = vi.fn(() => port);
    const sendMessage = vi.fn(
      (_message: unknown, callback: (response: unknown) => void) => {
        callback({ results: { one: '译文' }, errors: {} });
      },
    );
    vi.stubGlobal('chrome', { runtime: { connect, sendMessage } });

    const streaming = defaultRuntimeTranslateItems(
      [{ key: 'stream', text: 'Hello' }],
      { domain: 'example.test', pageLanguage: 'English', onDelta: vi.fn() },
    );
    expect(port.postMessage).toHaveBeenCalledWith({
      items: [{ key: 'stream', text: 'Hello' }],
      domain: 'example.test',
      pageLanguage: 'English',
    });
    port.receive({ type: 'done', key: 'stream', text: '流式译文' });
    port.receive({ type: 'finished' });
    await expect(streaming).resolves.toEqual({
      results: { stream: '流式译文' },
      errors: {},
    });

    await defaultRuntimeTranslateItems(
      [{ key: 'one', text: 'Hello' }],
      { domain: 'example.test', pageLanguage: 'English' },
    );
    expect(sendMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'translate',
        domain: 'example.test',
        pageLanguage: 'English',
      }),
      expect.any(Function),
    );
  });
});
