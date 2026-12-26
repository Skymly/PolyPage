import { describe, expect, it, vi } from 'vitest';
import { AsrRoundTrip } from '../src/asr/roundtrip';
import { OcrRoundTrip } from '../src/ocr/roundtrip';
import { MemoryOcrCache } from '../src/ocr/resultCache';
import { defaultProvider, defaultSettings } from '../src/shared/constants';
import { MemoryTranslationCache } from '../src/storage/cache';
import { MemoryTmStore, TranslationMemory } from '../src/storage/tm';
import { TranslationPipeline } from '../src/translation/pipeline';

function gate() {
  let release!: () => void;
  const wait = new Promise<void>(resolve => { release=resolve; });
  return { wait, release };
}

describe.each(['ocr','asr'])('%s two-step pipeline',media=>{
  it.each(['settings','recognition','queued','provider','success'])('settles after %s',async phase=>{
    const controller=new AbortController();
    const provider={...defaultProvider(),id:'local',baseUrl:'https://example.test',supportsAsr:true};
    const settings=defaultSettings();
    settings.activeProviderId=provider.id;
    settings.providers=[provider];
    settings.imageTranslate.engine='tesseract-wasm';
    settings.imageTranslate.enabled=settings.asr.enabled=settings.translationMemory.enabled=settings.cacheEnabled=true;
    const cache=new MemoryTranslationCache(), ocr=new MemoryOcrCache(), tm=new TranslationMemory(new MemoryTmStore());
    const writing=vi.spyOn(cache,'put'), saving=vi.spyOn(tm,'remember'), savingOcr=vi.spyOn(ocr,'put');
    const entered=gate(), blocked=gate(), busy=gate();
    const pause=async (step:string)=>{ if(step===phase) {entered.release();await blocked.wait;} };
    const source='A long recognized sentence.';
    const stats=vi.fn(), recording=vi.fn(), translate=vi.fn();
    const pipeline=new TranslationPipeline({
      cache,tm,getSettings:async()=>settings,recordStat:stats,
      createProvider:config=>({config,translateTexts:async (texts,_ctx,signal)=>{
        if(texts[0].startsWith('busy')) { await busy.wait; return texts; }
        translate(signal);
        await pause('provider');
        return ['译文'];
      }}),
    });
    const occupied=phase==='queued' ? [1,2].map(tabId=>pipeline.translate([{key:'busy',text:`busy${tabId}`,tabId}],{immediate:true})) : [];
    const recognize=async()=>{recording();await pause('recognition');return {text:source}};
    const deps={
      getSettings:async()=>{await pause('settings');return settings},
      createProvider:()=>({config:provider,translateTexts:async()=>[],transcribe:recognize}),
      translateTexts:async (texts:string[],signal:AbortSignal)=>{
        expect(signal).toBe(controller.signal);
        const r=pipeline.translate(texts.map((text,i)=>({text,key:String(i)})),{signal,immediate:true});
        if(phase==='queued') entered.release();
        return [(await r).results[0]];
      },
    };
    const result=media==='asr'
      ? new AsrRoundTrip(deps).transcribeAndTranslate({signal:controller.signal,bytes:new Uint8Array([1]),mime:'audio/webm',windowDuration:5,windowStart:0})
      : new OcrRoundTrip({...deps,cache:ocr,recordStat:stats,
        fetchImage:async()=>({buffer:new ArrayBuffer(1),mime:'image/png'}),prepareDataUrl:async()=>'data:image/png;base64,AA==',
        createEngine:id=>({id,recognize:async()=>({engine:id,segments:[{...await recognize(),translation:''}]})}),
      }).recognize({signal:controller.signal,url:'https://example.test/fixture',cacheIdentity:'fixture'});
    if(phase==='success') {
      expect((await result).ok).toBe(true);
      await vi.waitFor(()=>expect(saving).toHaveBeenCalledOnce());
      expect(writing).toHaveBeenCalledOnce();
      expect(stats).toHaveBeenCalledOnce();
      expect(stats.mock.calls[0].slice(0,2)).toEqual(['local',true]);
      expect(savingOcr).toHaveBeenCalledTimes(media==='ocr'?1:0);
      return;
    }
    await entered.wait;
    if(phase==='queued') await new Promise(resolve=>setTimeout(resolve,0));
    controller.abort();
    if(phase==='provider') expect(translate.mock.calls[0][0].aborted).toBe(true);
    blocked.release();
    busy.release();
    await Promise.all(occupied);
    expect(await result).toMatchObject({ok:false,kind:'aborted'});
    expect(recording).toHaveBeenCalledTimes(phase==='settings'?0:1);
    expect(translate).toHaveBeenCalledTimes(phase==='provider'?1:0);
    expect(savingOcr).not.toHaveBeenCalled();
    expect(writing.mock.calls.flatMap(([rows])=>rows).some(row=>row.text===source)).toBe(false);
    expect(saving.mock.calls.flatMap(([rows])=>rows).some(row=>row.source===source)).toBe(false);
    expect(stats).toHaveBeenCalledTimes(occupied.length);
  });
});
