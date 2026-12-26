import { describe, expect, it } from 'vitest';
import { GatewayProbeRegistry } from '../src/background/gatewayProbe';

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

describe('GatewayProbeRegistry', () => {
  it('shares a same-host probe while keeping different hosts isolated', async () => {
    const registry = new GatewayProbeRegistry();
    const gate = deferred();
    let calls = 0;

    const first = registry.probe('com.skymly.polypage.gateway.old', '', async () => {
      calls += 1;
      await gate.promise;
      return {
        ping: { ok: true, protocol: 1 },
        caps: { protocol: 1, supportsStreaming: true },
      };
    });
    const shared = registry.probe('com.skymly.polypage.gateway.old', '', async () => {
      calls += 1;
      return { ping: { ok: true, protocol: 2 }, caps: { protocol: 2 } };
    });
    const current = registry.probe('com.skymly.polypage.gateway.current', '', async () => ({
      ping: { ok: true, protocol: 2 },
      caps: { protocol: 2, supportsVision: true },
    }));

    await current;
    expect(registry.kind('com.skymly.polypage.gateway.current')).toBe('ok');
    expect(registry.kind('com.skymly.polypage.gateway.old')).toBe('unprobed');

    gate.resolve();
    await Promise.all([first, shared]);
    expect(calls).toBe(1);
    expect(registry.kind('com.skymly.polypage.gateway.old')).toBe('stale-protocol');
    expect(registry.state('com.skymly.polypage.gateway.current').caps?.supportsVision).toBe(true);
  });

  it('does not let an old host response overwrite the selected host', async () => {
    const registry = new GatewayProbeRegistry();
    const oldGate = deferred();

    const old = registry.probe('com.skymly.polypage.gateway.old', '', async () => {
      await oldGate.promise;
      return {
        ping: { ok: true, protocol: 1 },
        caps: { protocol: 1, supportsAsr: true },
      };
    });
    await registry.probe('com.skymly.polypage.gateway.selected', '', async () => ({
      ping: { ok: true, protocol: 2 },
      caps: { protocol: 2, supportsAsr: false },
    }));

    expect(registry.state('com.skymly.polypage.gateway.selected').caps?.supportsAsr).toBe(false);
    oldGate.resolve();
    await old;
    expect(registry.state('com.skymly.polypage.gateway.selected').caps?.supportsAsr).toBe(false);
  });

  it('marks failures and permits a later retry', async () => {
    const registry = new GatewayProbeRegistry();
    let attempt = 0;

    await registry.probe('com.skymly.polypage.gateway.retry', '', async () => {
      attempt += 1;
      throw new Error('offline');
    });
    expect(registry.kind('com.skymly.polypage.gateway.retry')).toBe('missing');
    expect(registry.state('com.skymly.polypage.gateway.retry').ping?.error).toBe('offline');

    await registry.probe('com.skymly.polypage.gateway.retry', '', async () => {
      attempt += 1;
      return {
        ping: { ok: true, protocol: 2 },
        caps: { protocol: 2, supportsStreaming: true },
      };
    });
    expect(attempt).toBe(2);
    expect(registry.kind('com.skymly.polypage.gateway.retry')).toBe('ok');
  });
});

it('isolates backends completing in reverse order and coalesces only exact pairs', async () => {
  const registry = new GatewayProbeRegistry();
  const host = 'com.skymly.polypage.gateway';
  const gate = deferred();
  const starts: string[] = [];
  const query = (backend: string) => registry.probe(host, backend, async () => {
    starts.push(backend);
    if (backend === 'text') await gate.promise;
    return { ping: { ok: true }, caps: { protocol: 2, backend, supportsAsr: backend === 'speech' } };
  });
  const first = query('text');
  const duplicate = query('text');
  const second = query('speech');
  expect(starts).toEqual(['text','speech']);
  expect((await second).caps?.supportsAsr).toBe(true);
  expect(registry.state(host, 'text').probed).toBe(false);
  gate.resolve();
  expect(await first).toBe(await duplicate);
  expect(registry.state(host, 'text').caps?.supportsAsr).toBe(false);
  expect(registry.state(host, 'speech').caps?.supportsAsr).toBe(true);
});
