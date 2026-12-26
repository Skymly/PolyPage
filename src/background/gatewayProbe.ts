import type { GatewayCapabilities } from '../shared/nativeRpc';

export interface GatewayPing {
  ok: boolean;
  version?: string;
  protocol?: number;
  error?: string;
}

export interface GatewayProbeEntry {
  caps: GatewayCapabilities | null;
  ping: GatewayPing | null;
  probed: boolean;
  inflight: Promise<void> | null;
}

export type GatewayProbeKind = 'unprobed' | 'missing' | 'backend-error' | 'stale-protocol' | 'ok';

export interface GatewayProbeResult {
  ping: GatewayPing;
  caps: GatewayCapabilities | null;
}

/**
 * Keep native-host probe state per host name. A probe for one configured host
 * must never populate the capability projection for another host.
 */
export class GatewayProbeRegistry {
  private readonly entries = new Map<string, GatewayProbeEntry>();

  private key(hostName: string, backend = ''): string {
    return `${hostName}\u0000${backend}`;
  }

  state(hostName: string, backend = ''): GatewayProbeEntry {
    const key = this.key(hostName, backend);
    let entry = this.entries.get(key);
    if (!entry) {
      entry = { caps: null, ping: null, probed: false, inflight: null };
      this.entries.set(key, entry);
    }
    return entry;
  }

  kind(hostName: string, backend = ''): GatewayProbeKind {
    const entry = this.state(hostName, backend);
    if (!entry.probed) return 'unprobed';
    if (!entry.ping?.ok) return 'missing';
    if (!entry.caps) return 'backend-error';
    return (entry.caps.protocol ?? entry.ping.protocol ?? 1) < 2
      ? 'stale-protocol'
      : 'ok';
  }

  async probe(
    hostName: string,
    backend: string,
    run: () => Promise<GatewayProbeResult>,
  ): Promise<GatewayProbeEntry> {
    const entry = this.state(hostName, backend);
    if (entry.inflight) {
      await entry.inflight;
      return entry;
    }

    const inflight = (async () => {
      try {
        const result = await run();
        entry.ping = result.ping;
        entry.caps = result.caps;
      } catch (error) {
        entry.ping = {
          ok: false,
          error: error instanceof Error ? error.message : String(error),
        };
        entry.caps = null;
      } finally {
        entry.probed = true;
      }
    })();
    entry.inflight = inflight;
    try {
      await inflight;
    } finally {
      if (entry.inflight === inflight) entry.inflight = null;
    }
    return entry;
  }
}
