import type { ProviderConfig } from './types';

export const GET_BODY_AUTH_ERROR = 'GET 请求不能使用 Body 认证，请改用请求头认证或选择 POST。';

export function invalidGetAuth(p: ProviderConfig): boolean {
  return p.type === 'custom-http' && p.method === 'GET' && p.apiKeyPlacement === 'body';
}
