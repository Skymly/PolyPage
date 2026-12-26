import { supportedThinkingLevels } from './modelThinking';
import type { ProviderConfig } from './types';

/** Validate required text credentials without making a probe or sending audio. */
export function validTextConfiguration(p: ProviderConfig): boolean {
  if (!p.enabled || invalidGetAuth(p) || invalidThinkingLevel(p)) return false;
  const hasKey = !!p.apiKey.trim();
  if (p.type === 'opencode-go') return hasKey && !!p.model.trim().replace(/^opencode-go\//, '');
  let url: URL;
  try { url = new URL(p.baseUrl); } catch { return false; }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return false;
  if (p.type === 'openai-compatible') {
    const local = ['localhost', '0.0.0.0', '127.0.0.1', '[::1]'].includes(url.hostname);
    return (local || hasKey) && !!p.model.trim();
  }
  if (p.type === 'custom-http') return true;
  return p.type !== 'native-host' && hasKey;
}

export const GET_BODY_AUTH_ERROR = 'GET 请求不能使用 Body 认证，请改用请求头认证或选择 POST。';

export function invalidGetAuth(p: ProviderConfig): boolean {
  return p.type === 'custom-http' && p.method === 'GET' && p.apiKeyPlacement === 'body';
}

export const THINKING_LEVEL_ERROR = '该模型不支持当前思考级别，请选择可用档位或默认值';

export function invalidThinkingLevel(p: ProviderConfig): boolean {
  return p.type === 'openai-compatible' && !!p.thinkingLevel &&
    supportedThinkingLevels(p.baseUrl, p.model)?.includes(p.thinkingLevel) === false;
}
