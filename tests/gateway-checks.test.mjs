import { spawnSync } from 'node:child_process';
import { expect, it } from 'vitest';
import { uploadChecked, validStream } from '../scripts/gateway-checks.mjs';

it.each(['valid','translate-blank','translate-count','translate-type','translate-rpc',
  'stream-blank','stream-type','stream-missing','stream-mismatch','stream-late','translate.stream-rpc'])(
  'Ollama integration script exit status: %s', scenario=>{
    const result=spawnSync(process.execPath,['--import',new URL('./fixtures/ollama-rpc.mjs',import.meta.url).href,
      'scripts/gateway-ollama-check.mjs'],{env:{...process.env,OLLAMA_FIXTURE:scenario},encoding:'utf8',timeout:3000});
    expect(result.status,result.stderr).toBe(scenario==='valid'?0:1);
    expect(result.stdout).toContain(scenario==='valid'?'translate.stream ok':'FAIL translate');
  });

it('rejects lost, reordered, trailing or early stream frames',()=>{
  const [a,b]=['one','two'].map(delta=>({jsonrpc:'2.0',method:'translate.delta',params:{id:1,delta}}));
  const end={jsonrpc:'2.0',id:1,result:{translation:'onetwo'}};
  expect(validStream([a,b,end],1,['one','two'])).toBe(true);
  for(const frames of [[b,a,end],[b,end],[end,a,b],[a,b,end,a],[a,b,end,end],[a,{...b,params:{id:2,delta:'two'}},end]]){
    expect(validStream(frames,1,['one','two'])).toBe(false);
  }
});

it.each([null, false, 0, ''])('rejects a stream with an error member set to %j', error => {
  const delta = { jsonrpc: '2.0', method: 'translate.delta', params: { id: 1, delta: 'one' } };
  const result = { jsonrpc: '2.0', id: 1, result: { translation: 'one' } };
  expect(validStream([delta, { ...result, error }], 1)).toBe(false);
  expect(validStream([{ ...delta, error }, result], 1)).toBe(false);
  expect(validStream([{ ...delta, result: null }, result], 1)).toBe(false);
});

it.each([0,1,2,'null-error','id','progress','total','complete','bytes','sha','valid'])('checks every chunk: %s',async issue=>{
  const bytes=new Uint8Array(1048640);
  const work=uploadChecked(bytes,'audio/webm','transfer',async chunk=>{
    const {transferId,mime,total,index,sha256}=chunk;
    const result={transferId,mime,total,received:index+1,complete:index===2,bytes:bytes.length,sha256};
    const reply={jsonrpc:'2.0',id:index+1,result};
    if(index===issue) reply.error={code:-32007};
    if(issue==='null-error') reply.error=null;
    if(issue==='id') reply.id++;
    if(issue==='progress') result.received--;
    if(issue==='total') result.total++;
    if(issue==='complete') result.complete=true;
    if(issue==='bytes') result.bytes--;
    if(issue==='sha') result.sha256='wrong';
    return {id:index+1,reply};
  });
  if(issue==='valid') await expect(work).resolves.toBeUndefined();
  else await expect(work).rejects.toThrow('binary.chunk');
});
