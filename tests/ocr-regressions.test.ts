import { expect, it, vi } from 'vitest';
import { defaultSettings, defaultProvider, IMAGE_MAX_BYTES, MAX_CONCURRENT_REQUESTS } from '../src/shared/constants';
import { ProviderError } from '../src/providers/provider';
import { MemoryTranslationCache } from '../src/storage/cache';
import { MemoryTmStore, TranslationMemory } from '../src/storage/tm';
import { TranslationPipeline } from '../src/translation/pipeline';
import { AsrRoundTrip } from '../src/asr/roundtrip';
import { OcrRoundTrip } from '../src/ocr/roundtrip';
import { MemoryOcrCache } from '../src/ocr/resultCache';
import { decodeDataUrl } from '../src/ocr/imagePrep';
import { parseVisionResponse } from '../src/ocr/llm-vision';
import type { ProviderConfig, Settings } from '../src/shared/types';

const signal = new AbortController().signal;
const input = { signal, url:'data:image/png;base64,AA==' };
const settings = () => {
  const s = defaultSettings();
  s.activeProviderId = 'a';
  s.providers = ['a','b'].map(id=>({...defaultProvider(),id,enabled:true,
    baseUrl:`https://${id}.test`,supportsAsr:true,supportsVision:true}));
  s.asr.enabled=s.imageTranslate.enabled=s.cacheEnabled=true;
  s.imageTranslate.engine='tesseract-wasm';
  return s;
};

it('decodes binary percent escapes and parameterized base64 into the same PNG bytes',()=>{
  const bytes=[0x89,80,78,71,13,10,26,10,0,255];
  for (const url of ['data:image/png;charset=UTF-8;base64,iVBORw0KGgoA/w==',
    'data:image/png;charset=utf-8,%89PNG%0D%0A%1a%0A%00%FF','data:image/png;base64,iVBORw0KGgoA%2Fw%3D%3D']) {
    const decoded=decodeDataUrl(url);
    expect(decoded.mime).toBe('image/png');
    expect([...new Uint8Array(decoded.buffer)]).toEqual(bytes);
  }
});

it('rejects malformed and oversized data URLs before recognizing',async()=>{
  const createEngine=vi.fn();
  const trip=new OcrRoundTrip({cache:new MemoryOcrCache(),getSettings:async()=>settings(),
    prepareDataUrl:async()=>input.url,createProvider:c=>({config:c,translateTexts:async()=>[]}),
    translateTexts:async()=>[],createEngine});
  for(const payload of [',%zz',',%2',',',';base64,_!',','+'A'.repeat(IMAGE_MAX_BYTES+1)]){
    const url='data:image/png'+payload;
    expect(()=>decodeDataUrl(url)).toThrow();
    expect(await trip.recognize({signal,url})).toMatchObject({ok:false});
  }
  expect(createEngine).not.toHaveBeenCalled();
});

it('keeps literal labels and escaped JSON in the recognized source',()=>{
  const text = 'He said "a\\b" <think>literal [1]</think>\n<think>open';
  const rows = [{text,translation:'正确'}];
  expect(parseVisionResponse('<think>ignore [1]</think>\n```json\n'+JSON.stringify(rows)+'\n```')).toEqual(rows);
});

it('preserves each OCR source, box, translation and error across the production round trip', async()=>{
  const source=['Alpha','Bravo','Charlie'].map((text,i)=>({text,translation:'',bbox:{x0:10,y0:20*i,x1:80,y1:20*i+16}}));
  const trip=new OcrRoundTrip({cache:new MemoryOcrCache(),getSettings:async()=>settings(),
    prepareImage:async()=>({dataUrl:input.url,scaleX:2,scaleY:3}),
    createProvider:config=>({config,translateTexts:async()=>[]}),
    createEngine:id=>({id,recognize:async()=>({engine:id,segments:source})}),
    translateTexts:async texts=>{
      expect(texts).toEqual(['Alpha','Bravo','Charlie']);
      return {translations:['甲','','丙'],errors:[{index:1,message:'middle failed'}]};
    }});
  const response=await trip.recognize(input);
  expect(response.ok && response.segments).toEqual([
    {text:'Alpha',translation:'甲',bbox:{x0:20,x1:160,y0:0,y1:48}},
    {text:'Bravo',translation:'',translationError:'middle failed',bbox:{x0:20,x1:160,y0:60,y1:108}},
    {text:'Charlie',translation:'丙',bbox:{x0:20,x1:160,y0:120,y1:168}},
  ]);
  expect(response).toMatchObject({translationStatus:'partial'});
});

it('never sends a recognized line to a newly selected service or poisons the original image cache', async () => {
  const s = settings();
  s.providers[0].targetLanguage = '中文';
  s.providers[1].targetLanguage = 'Français';
  let active = 'a';
  let change = true;
  const requests: string[] = [];
  const deps = {
    getSettings: async () => ({ ...s, activeProviderId: active }),
    createProvider: (config: ProviderConfig) => ({
      config,
      translateTexts: async () => {
        requests.push(config.id);
        return [config.id === 'a' ? '你好' : 'Bonjour'];
      },
    }),
  };
  const pipeline = new TranslationPipeline({ ...deps, cache: new MemoryTranslationCache(), tm: new TranslationMemory(new MemoryTmStore()) });
  const trip = new OcrRoundTrip({
    ...deps, cache: new MemoryOcrCache(), prepareDataUrl: async () => input.url,
    createEngine: id => ({ id, recognize: async () => {
      if (change) active = 'b';
      return { engine: id, segments: [{ text: 'Hello', translation: '' }] };
    } }),
    translateTexts: async ([text], signal, acceptSettings) => {
      const result = await pipeline.translate([{ key: 'ocr', text }], { immediate: true, signal, acceptSettings });
      return [result.results.ocr ?? ''];
    },
  });
  const switched = await trip.recognize(input);
  active = 'a';
  change = false;
  const again = await trip.recognize(input);
  expect({ switched, again, requests }).toMatchObject({
    switched: { ok: false, kind: 'config', error: expect.stringContaining('重试') },
    again: { ok: true, cached: false, segments: [{ translation: '你好' }] },
    requests: ['a'],
  });
});

it('keeps guarded OCR requests independent of identical text with a different or absent guard', async () => {
  const s = settings();
  s.cacheEnabled = false;
  const translateTexts = vi.fn(async () => ['translated']);
  const pipeline = new TranslationPipeline({
    getSettings: async force => force ? { ...s, defaultTargetLanguage: 'changed' } : s,
    createProvider: config => ({ config, translateTexts }),
    cache: new MemoryTranslationCache(), tm: new TranslationMemory(new MemoryTmStore()),
  });
  const items = [{ key: 'same', text: 'common line' }];
  const results = await Promise.all([
    pipeline.translate(items),
    pipeline.translate(items, { acceptSettings: (c: Settings) => c.defaultTargetLanguage === s.defaultTargetLanguage }),
    pipeline.translate(items, { acceptSettings: (c: Settings) => c.activeProviderId === 'a' }),
  ]);
  expect(results).toMatchObject([
    { results: { same: 'translated' } },
    { errors: { same: { kind: 'config', message: expect.stringContaining('重试') } } },
    { results: { same: 'translated' } },
  ]);
  expect(translateTexts).toHaveBeenCalledTimes(2);
});

it('checks the OCR destination again when a queued job finally gets a free request slot', async () => {
  let current = settings();
  current.cacheEnabled = false;
  const sent: string[] = [];
  let release!: () => void;
  const barrier = new Promise<void>(resolve => { release = resolve; });
  const pipeline = new TranslationPipeline({
    getSettings: async () => current,
    createProvider: config => ({ config, translateTexts: async texts => {
      sent.push(...texts);
      await barrier;
      return texts.map(() => 'translated');
    } }),
    cache: new MemoryTranslationCache(), tm: new TranslationMemory(new MemoryTmStore()),
  });
  const pending = Array.from({ length: MAX_CONCURRENT_REQUESTS }, (_, index) =>
    pipeline.translate([{ text: 'busy ' + index }], { immediate: true }));
  await vi.waitFor(() => expect(sent.length).toBe(MAX_CONCURRENT_REQUESTS));
  const queued = pipeline.translate([{ text: 'private OCR', key: 'ocr' }], {
    immediate: true, acceptSettings: (s: Settings) => s.activeProviderId === 'a',
  });
  await new Promise(resolve => setTimeout(resolve, 0));
  current = { ...current, activeProviderId: 'b' };
  release();
  await Promise.all(pending);
  expect(await queued).toMatchObject({ errors: { ocr: { kind: 'config' } } });
  expect(sent).not.toContain('private OCR');
});

it('isolates ASR and vision failures while a capable second provider takes over text',async()=>{
  const s=settings();
  s.imageTranslate.engine='llm-vision';
  s.failoverChain=['b'];
  const calls:string[]=[];
  const createProvider=(config:ProviderConfig)=>{
    const hit=(method:string)=>{
      calls.push(`${config.id}-${method}`);
      if(config.id==='a') throw new ProviderError('network','fixture');
    };
    return {config,translateTexts:async()=>{hit('text');return ['备用译文']},
      transcribe:async()=>{hit('audio');return {text:'backup transcript'}},
      translateImage:async()=>{hit('image');return '[{"text":"backup","translation":"图"}]'}};
  };
  const deps={getSettings:async()=>s,createProvider,translateTexts:vi.fn()};
  const trip=new OcrRoundTrip({...deps,cache:new MemoryOcrCache(),prepareDataUrl:async()=>input.url});
  expect(await trip.recognize(input)).toMatchObject({ok:false,kind:'network'});
  expect(await new AsrRoundTrip(deps).transcribeAndTranslate({signal,bytes:new Uint8Array([5]),mime:'audio/webm',
    windowStart:0,windowDuration:1})).toMatchObject({ok:false,kind:'network'});
  expect(calls).toEqual(['a-image','a-audio']);
  expect(deps.translateTexts).not.toHaveBeenCalled();
  const pipeline=new TranslationPipeline({...deps,cache:new MemoryTranslationCache(),tm:new TranslationMemory(new MemoryTmStore())});
  expect(await pipeline.translate([{key:'k',text:'some text'}],{immediate:true}))
    .toMatchObject({results:{k:'备用译文'},actualProviderId:'b'});
  expect(calls.filter(k=>k.startsWith('b-'))).toEqual(['b-text']);
});

it.each(['local','disabled','success','failure'])('counts only provider calls: %s',async mode=>{
  const s=settings();
  if(mode==='local') s.providers=[];
  if(mode==='disabled') s.providers[0].enabled=false;
  const recordStat=vi.fn();
  const text=vi.fn(async()=>{
    if(mode==='failure') throw new ProviderError('auth','fixture');
    return ['译文'];
  });
  const deps={recordStat,getSettings:async()=>s,createProvider:(config:ProviderConfig)=>({config,translateTexts:text})};
  const pipeline=new TranslationPipeline({...deps,cache:new MemoryTranslationCache(),tm:new TranslationMemory(new MemoryTmStore())});
  const trip=new OcrRoundTrip({...deps,cache:new MemoryOcrCache(),prepareDataUrl:async()=>input.url,
    createEngine:id=>({id,recognize:async()=>({engine:id,segments:[{text:'local sample',translation:''}]})}),
    translateTexts:async ([source])=>{
      const r=await pipeline.translate([{key:'a',text:source}],{immediate:true});
      return [r.results.a??''];
    }});
  const result=await trip.recognize(input);
  expect(result).toMatchObject({ok:true,cached:false,recognitionMs:expect.any(Number)});
  if(mode!=='failure') expect(await trip.recognize(input)).toMatchObject({ok:true,cached:true});
  const count=mode==='local'||mode==='disabled'?0:1;
  expect(text).toHaveBeenCalledTimes(count);
  expect(recordStat).toHaveBeenCalledTimes(count);
  if(count) expect(recordStat.mock.calls[0].slice(0,2)).toEqual(['a',mode==='success']);
});
