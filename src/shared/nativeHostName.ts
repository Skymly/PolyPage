/**
 * Native Messaging host names the extension is allowed to open (M-55).
 * Smoke uses `com.skymly.polypage.gateway.smoke`; production uses `.gateway`.
 */

const ALLOWED = /^com\.skymly\.polypage\.[a-z][a-z0-9_]*(?:\.[a-z0-9_]+)*$/;

export const INVALID_NATIVE_HOST = '本地网关名称无效，请填写允许的 com.skymly.polypage.* 主机名，只能包含小写字母、数字、下划线及分隔用的点。';

/** Validate explicit input before the legacy settings reader applies defaults. */
export function invalidNativeHost(provider: unknown): boolean {
  if (!provider || typeof provider !== 'object') return false;
  const { type, hostName } = provider as { type?: unknown; hostName?: unknown };
  return type === 'native-host' && hostName !== undefined &&
    (typeof hostName !== 'string' || (hostName.trim() !== '' && !isAllowedNativeHostName(hostName)));
}

export function isAllowedNativeHostName(name: string): boolean {
  return ALLOWED.test(name.trim());
}

export function deniedNativeHostMessage(name: string): string {
  return `本地网关名称不在允许列表：${name}`;
}
