import { afterEach, expect, it, vi } from 'vitest';
import { defaultProvider, defaultSettings, DEFAULT_NATIVE_HOST_NAME } from '../src/shared/constants';
import { hostStatus, activeProviderCapabilities } from '../src/background/gatewayStatus';
import { handleTestProvider } from '../src/background/translationRequests';
import { disconnectHost } from '../src/background/nativePort';
import '../src/providers/native-host';

const host = DEFAULT_NATIVE_HOST_NAME;
const provider = { ...defaultProvider(), type: 'native-host' as const, hostName: host, backend: 'whisper' };
const settings = { ...defaultSettings(), activeProviderId: provider.id, providers: [provider] };
afterEach(() => {
  disconnectHost(host);
  vi.unstubAllGlobals();
});

function fixture(capabilities: unknown, protocol = 2) {
  const calls: string[] = [];
  let deliver: (message: unknown) => void;
  const connectNative = vi.fn(() => ({
    disconnect() {},
    onMessage: { addListener(fn: typeof deliver) { deliver = fn; } },
    onDisconnect: { addListener: vi.fn() },
    postMessage({ id, method, params }: { id: number; method: string; params: { backend?: string } }) {
      calls.push(method + ':' + (params.backend || ''));
      const result = method === 'ping' ? { protocol } :
        method === 'capabilities' ? capabilities : { translations: ['你好'] };
      deliver({ jsonrpc: '2.0', id, ...(result === undefined
        ? { error: { code: -32007, message: 'unknown backend' } } : { result }) });
    },
  }));
  vi.stubGlobal('chrome', { runtime: { connectNative }, storage: { local: { get: async () => ({}), set: vi.fn() } } });
  return calls;
}

it('reports declared ASR-only support without sending audio or pretending it translated', async () => {
  const calls = fixture({ protocol: 2, backend: 'whisper', supportsAsr: true, supportsText: false });
  const reply = await handleTestProvider(provider);
  expect(reply).toMatchObject({ ok: true, probeOnly: true, result: expect.stringMatching(/支持转写.*未实测/) });
  expect(calls).toEqual(['ping:', 'capabilities:whisper']);
});

it.each([undefined, null, {}, { protocol: 2, backend: 'other' }, { protocol: 2, supportsAsr: 'yes' }])(
  'keeps the reachable host separate from a failed capability request %j', async caps => {
    const calls = fixture(caps);
    const status = await hostStatus(host, settings, vi.fn());
    expect(status).toMatchObject({ installed: true, probe: 'backend-error', protocol: 2 });
    expect(status.reason).toMatch(/后端/);
    expect(activeProviderCapabilities(settings)).toMatchObject({ asr: false, vision: false, gatewayProbe: 'backend-error' });
    expect(calls).toEqual(['ping:', 'capabilities:whisper']);
  });

it('preserves protocol 1 diagnostics and a positive text check', async () => {
  fixture({ protocol: 1, supportsStreaming: true }, 1);
  expect((await hostStatus(host, settings, vi.fn())).probe).toBe('stale-protocol');
  expect(await handleTestProvider(provider)).toMatchObject({ ok: true, result: '你好' });
});

it('keeps ASR disabled if the backend advertises it on protocol 1', async () => {
  fixture({ protocol: 1, supportsText: false, supportsAsr: true }, 1);
  expect(await handleTestProvider(provider)).toMatchObject({ ok: false, error: expect.stringContaining('协议') });
});
