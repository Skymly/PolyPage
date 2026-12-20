import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createServer } from 'vite';
import { encodeFrame, FrameDecoder } from '../src/shared/nativeFrames.ts';
import { ownChild } from './test-isolation.mjs';

// Only the browser's Port transport is adapted. The extension provider,
// cancellation bookkeeping, gateway process and loopback HTTP are real.
export async function checkGatewayCancellation(exe, env, images) {
  const vite = await createServer({ configFile:false, logLevel:'silent',
    server:{ middlewareMode:true, hmr:false }, appType:'custom' });
  const child = spawn(exe, [], { env, stdio:['pipe','pipe','ignore'] });
  const owner = ownChild(child);
  const hostName='com.skymly.polypage.gateway.contract';
  const decoder=new FrameDecoder();
  let deliver, pause, acknowledge;
  const sent=[];
  const previous=globalThis.chrome;
  globalThis.chrome={runtime:{connectNative:name=>{
    assert.equal(name,hostName);
    return {
      onMessage:{addListener(fn){ deliver=fn; }},
      onDisconnect:{addListener(){}},
      postMessage(msg){ sent.push(msg); child.stdin.write(encodeFrame(msg)); },
      disconnect(){ child.stdin.end(); },
    };
  }}};
  child.stdout.on('data',data=>{
    for(const msg of decoder.push(data)){
      acknowledge?.(msg);
      if(pause && msg.result?.supportsVision) pause(msg);
      else deliver(msg);
    }
  });
  let disconnectHost;
  try {
    const {NativeHostProvider}=await vite.ssrLoadModule('/src/providers/native-host.ts');
    const port=await vite.ssrLoadModule('/src/background/nativePort.ts');
    disconnectHost=port.disconnectHost;
    const provider=new NativeHostProvider({hostName,backend:'vision',timeoutMs:4000});
    for(const phase of ['discovery','posted']) {
      for(let round=0;round<5;round++) {
        const before=images.calls();
        const offset=sent.length;
        const controller=new AbortController();
        let timer;
        const ready=new Promise((resolve,reject)=>{
          timer=setTimeout(()=>reject(Error('did not reach '+phase)),3500);
          if(phase==='discovery') pause=resolve;
          else images.next(resolve);
        });
        const work=provider.translateImage('data:image/png;base64,AQID',
          {sourceLanguage:'en',targetLanguage:'zh'},controller.signal).then(()=>null,e=>e.kind);
        const held=await ready.finally(()=>clearTimeout(timer));
        const id=sent.at(-1).id;
        const cancelled=phase==='posted' ? new Promise((resolve,reject)=>{
          const timer=setTimeout(()=>reject(Error('no gateway cancellation reply')),2000);
          acknowledge=msg=>{
            if(msg.id!==id) return;
            clearTimeout(timer);
            if(msg.error?.code===-32008) resolve();
            else reject(Error('unexpected reply after cancellation'));
          };
        }) : null;
        controller.abort();
        pause=null;
        if(held) deliver(held);
        assert.equal(await work,'aborted');
        const out=sent.slice(offset);
        assert.deepEqual(out.map(m=>m.method),phase==='discovery'
          ? ['capabilities','cancel'] : ['capabilities','translate.image','cancel']);
        assert.equal(out.at(-1).params.id,out.at(-2).id);
        await cancelled;
        acknowledge=null;
        assert.equal((await port.pingNativeHost(hostName)).protocol,2);
        assert.equal(images.calls()-before,phase==='posted'?1:0);
      }
    }
  } finally {
    disconnectHost?.(hostName);
    await owner.close(()=>child.stdin.end());
    await vite.close();
    if(previous===undefined) delete globalThis.chrome;
    else globalThis.chrome=previous;
  }
}
