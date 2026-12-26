import { afterAll, expect, it } from 'vitest';
import { createServer } from 'node:http';
import { activeSmokeHost, asrPath, autoTranslationComplete, cueComplete, fixtureReady, hoverComplete, hoverSentence, recoveredPdf,
  replyToAsr, smokeHosts, syntheticVideo, tmComplete, tmHit, tmSentence } from '../scripts/smoke-checks.mjs';
import { normalizeSettings } from '../src/storage/settings';

it('targets only the two random test hosts after the actual settings normalization', () => {
  const { installed, missing } = smokeHosts();
  expect(installed).not.toBe(missing);
  expect(missing).not.toBe(smokeHosts().missing);
  const config = hostName => normalizeSettings({activeProviderId:'native',
    providers:[{id:'native',type:'native-host',name:'Fixture',hostName,enabled:true}]});
  for (const host of [installed, missing]) expect(activeSmokeHost(config(host), host)).toBe(true);
  expect(activeSmokeHost(config(installed),missing)).toBe(false);
  const fallback = config('com.example.not-installed');
  expect(fallback.providers[0].hostName).toBe('com.skymly.polypage.gateway');
  expect(activeSmokeHost(fallback, missing)).toBe(false);
  expect(activeSmokeHost(fallback, fallback.providers[0].hostName)).toBe(false);
});

it('stops before browser startup if the synthetic WebM cannot be generated', () => {
  expect(() => syntheticVideo('polypage-missing-ffmpeg-fixture')).toThrow(/Set FFMPEG_PATH/);
});

it('requires the automatic page translation to use the provider target in the actual request', () => {
  const state = { pageLanguage:'en', active:true, autoSkipped:false, translated:4, pending:0, failed:0 };
  const hits = ['Heading','First','Second','Third'].map(text => ({ text, target:'Chinese' }));
  expect(autoTranslationComplete(state,hits,'First')).toBe(true);
  for (const change of [{active:false},{autoSkipped:true},{translated:3},{failed:1},{pending:1}]) {
    expect(autoTranslationComplete({...state,...change},hits,'First')).toBe(false);
  }
  for (const wrong of [[],hits.slice(1),[...hits,hits[0]],hits.map(h => ({...h,target:'English'}))]) {
    expect(autoTranslationComplete(state,wrong,'First')).toBe(false);
  }
  expect(autoTranslationComplete(state,hits,'Other')).toBe(false);
});

it('waits for the new fixture tab to report its own initial scan before translating', () => {
  const url = 'http://127.0.0.1:8123/tm-b.html';
  const state = { injected:true, isTopFrame:true, frameUrl:url, blacklisted:false, total:1 };
  expect(fixtureReady(null, url)).toBe(false);
  for (const change of [{injected:false}, {isTopFrame:false}, {frameUrl:url+'#old'},
    {frameUrl:url.replace('tm-b', 'tm-a')}, {blacklisted:true}, {total:0}]) {
    expect(fixtureReady({...state,...change}, url)).toBe(false);
  }
  expect(fixtureReady(state, url)).toBe(true);
});

it('requires the exact completed TM entry, a hit and no further traffic', () => {
  const state = { translated:1, pending:0, failed:0 };
  const text = `[译] ${tmSentence}`;
  for (const wrong of ['翻译中…','翻译失败','[译] different']) expect(tmComplete(wrong,state,0)).toBe(false);
  expect(tmComplete(text,state,1)).toBe(false);
  expect(tmComplete(text,{...state,pending:1},0)).toBe(false);
  expect(tmComplete(text,state,0)).toBe(true);
  const before = {entries:1,hits:0,sessionHits:0,calls:1};
  const after = {...before,hits:1,sessionHits:1};
  expect(tmHit(before,after)).toBe(true);
  expect(tmHit(before,before)).toBe(false);
  expect(tmHit(before,{...after,calls:2})).toBe(false);
});

it('rejects a final hover tooltip produced by batch only or a stream without a preview',()=>{
  const final=`[译] ${hoverSentence}`, prefix=final.slice(0,12);
  const stream={text:hoverSentence,stream:true};
  expect(hoverComplete([stream],prefix,final)).toBe(true);
  for (const requests of [[],[{...stream,stream:false}],[stream,stream]]) {
    expect(hoverComplete(requests,prefix,final)).toBe(false);
  }
  for (const preview of [final,'','翻译中…']) expect(hoverComplete([stream],preview,final)).toBe(false);
});

it('requires separate, matching source and translated rows for each cue', () => {
  for (const src of ['Hello from the smoke fixture','Second cue line here','Hello from ASR']) {
    const dst=`[译] ${src}`;
    expect(cueComplete({src,dst},src)).toBe(true);
    for (const wrong of ['', '…','翻译失败','[译] previous']) expect(cueComplete({src,dst:wrong},src)).toBe(false);
    expect(cueComplete({src:'previous',dst},src)).toBe(false);
  }
});

it('cannot pass a natural PDF completion or a different recovery task', () => {
  const saved={key:'p1-0',textHash:'hash',text:'source'};
  const ok={oldId:'before',newId:'after',oldGone:true,interrupted:true,replayed:1,saved,resumed:[saved],final:'[slow] source'};
  expect(recoveredPdf(ok)).toBe(true);
  for(const wrong of [{oldId:undefined},{newId:'before'},{newId:''},{oldGone:false},{interrupted:false},
    {replayed:0},{replayed:2},{resumed:[]},{resumed:[{...saved,textHash:'other'}]},{final:'[slow] different'}]) {
    expect(recoveredPdf({...ok,...wrong})).toBe(false);
  }
});

const accepted=[];
const server=createServer((req,res)=>replyToAsr(req,res,bytes=>accepted.push(bytes)));
afterAll(()=>{server.closeAllConnections();server.close();});
it('rejects malformed requests at the actual ASR loopback handler', async () => {
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  const url=`http://127.0.0.1:${server.address().port}${asrPath}`;
  const fields={model:'whisper-1', response_format:'verbose_json','timestamp_granularities[]':'segment'};
  const data=Buffer.concat([Buffer.from('1a45dfa3','hex'),Buffer.alloc(48),Buffer.from('A_OPUS')]);
  const form=(changes={})=>{
    const f=new FormData();
    for(const [key,value] of Object.entries({...fields,file:new File([data],'a.webm',{type:'audio/webm'}),...changes})) {
      if(value!==undefined) f.append(key,value);
    }
    return f;
  };
  const post=body=>({method:'POST',body});
  for (const [addr,options] of [[url,{}],[url,post()],[url,post('{}')],[url+'/wrong',post(form())],
    [url+'?x=1',post(form())], ...[{file:undefined},{file:'fake'},{file:new File([],'a.webm',{type:'audio/webm'})},
      {model:undefined},{model:'wrong'},{response_format:'json'},{'timestamp_granularities[]':'word'}]
      .map(changes=>[url,post(form(changes))])]) {
    const r=await fetch(addr,options);
    expect(r.status).toBeGreaterThanOrEqual(400);
    expect(await r.text()).not.toContain('Hello from ASR');
  }
  expect(accepted).toEqual([]);
  const r=await fetch(url,post(form()));
  expect((await r.json()).text).toBe('Hello from ASR');
  expect(accepted).toEqual([data]);
});
