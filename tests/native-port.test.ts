/**
 * M-73: RPC timeout must cancel the in-flight gateway request; idle
 * disconnect must reschedule while pending.size > 0 so a timed-out
 * request cannot leak the native port.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { NATIVE_PORT_IDLE_MS } from '../src/shared/constants';
import { disconnectHost, nativeRequest } from '../src/background/nativePort';
import { ProviderError } from '../src/providers/provider';
import { NativeHostProvider } from '../src/providers/native-host';
import { defaultProvider } from '../src/shared/constants';

const HOST = 'com.skymly.polypage.gateway';

function installNative(): {
  posted: unknown[];
  disconnected: () => boolean;
  drop: () => void;
  deliver: (raw: unknown) => void;
} {
  const posted: unknown[] = [];
  let disconnected = false;
  let drop = (): void => {};
  const messageListeners: Array<(raw: unknown) => void> = [];
  const port = {
    postMessage: (m: unknown) => {
      if (disconnected) throw new Error('native port already disconnected');
      posted.push(m);
    },
    disconnect: () => {
      disconnected = true;
    },
    onMessage: {
      addListener: (fn: (raw: unknown) => void) => {
        messageListeners.push(fn);
      },
    },
    onDisconnect: { addListener: (fn: () => void) => { drop = fn; } },
  };
  vi.stubGlobal('chrome', {
    runtime: {
      connectNative: () => port,
      lastError: undefined,
    },
  });
  return {
    posted,
    drop: () => { disconnected = true; drop(); },
    disconnected: () => disconnected,
    deliver: (raw: unknown) => {
      for (const fn of messageListeners) fn(raw);
    },
  };
}

afterEach(() => {
  disconnectHost(HOST);
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('nativeRequest timeout (M-73)', () => {
  it('cancels only a posted ID, before or after capability discovery',async()=>{
    const env=installNative();
    const p=new NativeHostProvider({...defaultProvider(),type:'native-host',hostName:HOST});
    const ctx={sourceLanguage:'auto',targetLanguage:'zh',glossary:''};
    for(const timing of ['before','query','image']) {
      const c=new AbortController();
      if(timing==='before') c.abort();
      const result=p.translateImage('data:image/png;base64,AQID',ctx,c.signal);
      if(timing==='image') {
        env.deliver({id:2,result:{protocol:2,supportsVision:true}});
        await vi.waitFor(()=>expect(env.posted.at(-1)).toMatchObject({method:'translate.image',id:3}));
      }
      c.abort();
      await expect(result).rejects.toMatchObject({kind:'aborted'});
      if(timing==='query') env.deliver({id:1,result:{protocol:2,supportsVision:true}});
    }
    expect(env.posted).toMatchObject([
      {method:'capabilities',id:1},{method:'cancel',params:{id:1}},
      {method:'capabilities',id:2},{method:'translate.image',id:3},{method:'cancel',params:{id:3}},
    ]);
    env.deliver({id:3,result:{segments:[]}});
    const ping=nativeRequest(HOST,'ping',{});
    env.deliver({id:4,result:{protocol:2}});
    expect(await ping).toEqual({protocol:2});
  });
  it('does not close a replacement port on an old disconnect, idle or delayed response', async () => {
    vi.useFakeTimers();
    const old=installNative();
    const first=nativeRequest(HOST,'ping',{});
    old.drop();
    await expect(first).rejects.toMatchObject({kind:'config'});
    await vi.advanceTimersByTimeAsync(100);
    const fresh=installNative();
    const pending=nativeRequest(HOST,'transcribe',{}, {timeoutMs:130000});
    await vi.advanceTimersByTimeAsync(59900);
    expect(fresh.disconnected()).toBe(false);
    old.deliver({id:1,result:'old'});
    old.drop();
    await vi.advanceTimersByTimeAsync(101);
    expect(vi.getTimerCount()).toBe(2);
    fresh.deliver({id:1,result:'fresh'});
    expect(await pending).toBe('fresh');
    await vi.advanceTimersByTimeAsync(59999);
    expect(fresh.disconnected()).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(fresh.disconnected()).toBe(true);
  });
  it('posts a cancel notification when the RPC timer fires', async () => {
    const env = installNative();
    const pending = nativeRequest(HOST, 'translate', { texts: ['a'] }, { timeoutMs: 40 });
    await expect(pending).rejects.toMatchObject({ kind: 'timeout' });
    expect(env.posted).toContainEqual({ jsonrpc: '2.0', method: 'cancel', params: { id: 1 } });
  });

  it('reschedules idle so a timeout after the first idle tick still disconnects', async () => {
    vi.useFakeTimers();
    const env = installNative();
    const pending = nativeRequest(HOST, 'transcribe', {}, { timeoutMs: 90_000 });
    const rejected = expect(pending).rejects.toBeInstanceOf(ProviderError);
    await vi.advanceTimersByTimeAsync(NATIVE_PORT_IDLE_MS);
    expect(env.disconnected()).toBe(false);
    expect(vi.getTimerCount()).toBe(2);
    await vi.advanceTimersByTimeAsync(30_000);
    await rejected;
    expect(env.disconnected()).toBe(false);
    await vi.advanceTimersByTimeAsync(5000);
    env.deliver({id:1,result:'late'});
    await vi.advanceTimersByTimeAsync(NATIVE_PORT_IDLE_MS-5001);
    expect(env.disconnected()).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(env.disconnected()).toBe(true);
  });
});
