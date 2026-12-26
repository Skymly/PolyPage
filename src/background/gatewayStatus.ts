import type { RuntimeResponseFor } from '../messaging/messages';
import { providerCapabilities } from '../providers/capabilities';
import { createProvider } from '../providers/provider';
import { DEFAULT_NATIVE_HOST_NAME } from '../shared/constants';
import { invalidNativeHost, INVALID_NATIVE_HOST } from '../shared/nativeHostName';
import type { GatewayCapabilities } from '../shared/nativeRpc';
import type { Settings } from '../shared/types';
import { isProviderConfigured } from '../translation/context';
import { nativeRequest, pingNativeHost } from './nativePort';
import { GatewayProbeRegistry, type GatewayProbeResult } from './gatewayProbe';

function detectBrowser(): 'firefox' | 'chromium' {
  return typeof navigator !== 'undefined' && /firefox/i.test(navigator.userAgent) ? 'firefox' : 'chromium';
}

function nativeFailureReason(error?: string): string {
  const browser = detectBrowser();
  if (browser === 'firefox') {
    return (
      (error ? error + '。' : '') +
      'Firefox 需安装器写入 HKCU\\Software\\Mozilla\\NativeMessagingHosts，且 allowed_extensions 包含 polypage@skymly.com（与 dist-firefox gecko.id 一致）。'
    );
  }
  return error ?? '本地网关未安装或不可达';
}

/** Native gateway state is keyed by host so an old host cannot answer for a new one. */
const gatewayProbes = new GatewayProbeRegistry();

function activeGatewayHost(settings: Settings): string {
  const provider = settings.providers.find((p) => p.id === settings.activeProviderId);
  return provider?.type === 'native-host'
    ? provider.hostName?.trim() || DEFAULT_NATIVE_HOST_NAME
    : DEFAULT_NATIVE_HOST_NAME;
}

function activeGatewayBackend(settings: Settings): string {
  const provider = settings.providers.find((p) => p.id === settings.activeProviderId);
  return provider?.type === 'native-host' ? provider.backend?.trim() ?? '' : '';
}

type RefreshGateway = (hostName: string, backend: string) => Promise<void>;

const BACKEND_FAILURE = '网关已连接，但后端能力查询失败，请检查后端名称和网关配置。';

/** A successful ping says nothing about the selected backend. */
export async function probeNativeBackend(hostName: string, backend: string): Promise<GatewayProbeResult> {
  const ping = await pingNativeHost(hostName);
  if (!ping.ok) return { ping, caps: null };
  try {
    const caps = await nativeRequest<GatewayCapabilities>(
      hostName, 'capabilities', backend ? { backend } : {}, { timeoutMs: 8000 },
    );
    const flags = [caps?.supportsAsr, caps?.supportsText, caps?.supportsVision, caps?.supportsStreaming];
    if (!caps || typeof caps !== 'object' || Array.isArray(caps) ||
        (!caps.protocol && flags.every(flag => flag === undefined)) ||
        (caps.protocol !== undefined && (!Number.isSafeInteger(caps.protocol) || caps.protocol < 1)) ||
        (ping.protocol && caps.protocol && ping.protocol !== caps.protocol) ||
        (backend && caps.backend !== undefined && caps.backend !== backend) ||
        flags.some(flag => flag !== undefined && typeof flag !== 'boolean')) {
      return { ping, caps: null };
    }
    return { ping, caps: { ...caps, protocol: caps.protocol ?? ping.protocol ?? 1 } };
  } catch {
    // Protocol 1 predates backend capabilities. Never grant v2 media from ping alone.
    if (ping.protocol === 1) return { ping, caps: { protocol: 1 } };
    return { ping, caps: null };
  }
}

async function probeGatewayOnce(
  hostName: string,
  backend: string,
  refresh: RefreshGateway,
): Promise<void> {
  await gatewayProbes.probe(hostName, backend, () => probeNativeBackend(hostName, backend));
  await refresh(hostName, backend);
}

export async function ensureGatewayProbed(current: Settings, refresh: RefreshGateway): Promise<void> {
  // Reading a direct provider's summary must not contact a native host or
  // rebuild menus and broadcast settings to every page.
  if (!current.providers.some(p => p.id === current.activeProviderId && p.type === 'native-host')) return;
  await probeGatewayOnce(activeGatewayHost(current), activeGatewayBackend(current), refresh);
}

export function activeProviderCapabilities(settings: Settings) {
  const provider = settings.providers.find((p) => p.id === settings.activeProviderId);
  let instance = null;
  try {
    if (provider && isProviderConfigured(provider)) instance = createProvider(provider);
  } catch {
    instance = null;
  }
  const gateway = provider?.type === 'native-host'
    ? gatewayProbes.state(activeGatewayHost(settings), activeGatewayBackend(settings))
    : null;
  const caps = providerCapabilities(provider, instance, gateway?.caps, gateway?.probed ?? true);
  if (gateway?.ping?.ok && !gateway.caps) caps.gatewayProbe = 'backend-error';
  return caps;
}

export function matchesGateway(settings: Settings, hostName: string, backend: string): boolean {
  return activeGatewayHost(settings) === hostName && activeGatewayBackend(settings) === backend;
}

export async function hostStatus(
  requestedHost: string | undefined,
  currentSettings: Settings,
  refresh: RefreshGateway,
): Promise<RuntimeResponseFor<{ type: 'host-status' }>> {
  if (invalidNativeHost({ type: 'native-host', hostName: requestedHost })) {
    return {
      installed: false,
      error: INVALID_NATIVE_HOST,
      browser: detectBrowser(),
      reason: INVALID_NATIVE_HOST,
      probe: 'missing',
    };
  }
  const selectedHost = activeGatewayHost(currentSettings);
  const hostName = requestedHost?.trim() || selectedHost;
  const backend = selectedHost === hostName
    ? activeGatewayBackend(currentSettings)
    : '';
  await probeGatewayOnce(hostName, backend, refresh);
  const state = gatewayProbes.state(hostName, backend);
  const ping = state.ping ?? { ok: false };
  const probe = gatewayProbes.kind(hostName, backend);
  return {
    installed: ping.ok,
    version: ping.version,
    protocol: state.caps?.protocol ?? ping.protocol,
    error: probe === 'backend-error' ? BACKEND_FAILURE : ping.error,
    browser: detectBrowser(),
    reason: !ping.ok ? nativeFailureReason(ping.error)
      : probe === 'backend-error' ? BACKEND_FAILURE
      : probe === 'stale-protocol' ? '网关协议过旧，视觉/转写不可用' : undefined,
    probe,
  };
}
