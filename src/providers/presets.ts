/**
 * Provider presets ("preset market", spec 2.0 §8.2).
 *
 * One-click templates that pre-fill endpoint/model/prompt recommendations;
 * after creating from a preset the user normally only has to paste an API
 * key. Presets never modify providers the user already created.
 */
import {
  DEFAULT_BASE_URLS,
  DEFAULT_NATIVE_HOST_NAME,
  DEFAULT_SYSTEM_PROMPT,
  DEFAULT_USER_PROMPT,
  OPENCODE_GO_DEFAULT_MODEL,
} from '../shared/constants';
import type { ProviderConfig, ProviderType } from '../shared/types';
import { defaultProvider } from '../shared/constants';
import { hostnameOfUrl } from '../shared/sanitize';

export interface ProviderPreset {
  id: string;
  name: string;
  description: string;
  type: ProviderType;
  baseUrl: string;
  model: string;
  needsApiKey: boolean;
  systemPrompt?: string;
  userPromptTemplate?: string;
  bodyTemplate?: string;
  responsePath?: string;
  apiKeyPlacement?: 'header' | 'query' | 'body';
  apiKeyParamName?: string;
  maxBatchItems?: number;
  maxBatchChars?: number;
  /** openai-compatible only: model for /audio/transcriptions. */
  transcriptionModel?: string;
  supportsAsr?: boolean;
  /** native-host only. */
  hostName?: string;
  /** native-host only. */
  backend?: string;
}

export const PROVIDER_PRESETS: ProviderPreset[] = [
  {
    id: 'preset-openai',
    name: 'OpenAI',
    description: 'OpenAI 官方 API（gpt-4o-mini）',
    type: 'openai-compatible',
    baseUrl: DEFAULT_BASE_URLS['openai-compatible'],
    model: 'gpt-4o-mini',
    needsApiKey: true,
    transcriptionModel: 'whisper-1',
    supportsAsr: true,
  },
  {
    id: 'preset-deepseek',
    name: 'DeepSeek',
    description: 'DeepSeek 官方 API（deepseek-flash）',
    type: 'openai-compatible',
    baseUrl: 'https://api.deepseek.com/v1',
    model: 'deepseek-flash',
    needsApiKey: true,
  },
  {
    id: 'preset-opencode-go',
    name: 'OpenCode Go',
    description: '订阅 API，支持模型列表和额度查询',
    type: 'opencode-go',
    baseUrl: DEFAULT_BASE_URLS['opencode-go'],
    model: OPENCODE_GO_DEFAULT_MODEL,
    needsApiKey: true,
  },
  {
    id: 'preset-moonshot',
    name: 'Moonshot (Kimi)',
    description: 'Kimi API（kimi-k3.1-pro；K3 使用兼容的推理参数）',
    type: 'openai-compatible',
    baseUrl: 'https://api.moonshot.cn/v1',
    model: 'kimi-k3.1-pro',
    needsApiKey: true,
  },
  {
    id: 'preset-openrouter',
    name: 'OpenRouter',
    description: 'OpenRouter 聚合网关（多模型）',
    type: 'openai-compatible',
    baseUrl: 'https://openrouter.ai/api/v1',
    model: 'openai/gpt-4o-mini',
    needsApiKey: true,
  },
  {
    id: 'preset-minimax',
    name: 'MiniMax',
    description: 'MiniMax Token Plan / OpenAI 兼容（MiniMax-M3，支持视觉；国际站亦可用 api.minimax.io）',
    type: 'openai-compatible',
    baseUrl: 'https://api.minimax.chat/v1',
    model: 'MiniMax-M3',
    needsApiKey: true,
  },
  {
    id: 'preset-ollama',
    name: 'Ollama (本地)',
    description: '本地 Ollama 的 OpenAI 兼容接口，无需 API Key',
    type: 'openai-compatible',
    baseUrl: 'http://localhost:11434/v1',
    model: 'qwen2.5:7b',
    needsApiKey: false,
  },
  {
    id: 'preset-deepl',
    name: 'DeepL Free',
    description: 'DeepL Free（密钥发送到 api-free.deepl.com）',
    type: 'deepl',
    baseUrl: DEFAULT_BASE_URLS.deepl,
    model: '',
    needsApiKey: true,
  },
  {
    id: 'preset-deepl-pro',
    name: 'DeepL Pro',
    description: 'DeepL Pro（密钥发送到 api.deepl.com）',
    type: 'deepl',
    baseUrl: 'https://api.deepl.com',
    model: '',
    needsApiKey: true,
  },
  {
    id: 'preset-azure-translator',
    name: 'Azure Translator',
    description: 'Azure AI 翻译服务（订阅密钥 + 区域）',
    type: 'azure-translator',
    baseUrl: DEFAULT_BASE_URLS['azure-translator'],
    model: '',
    needsApiKey: true,
  },
  {
    id: 'preset-google-translate',
    name: 'Google Translate',
    description: 'Google Cloud Translation v2（API Key）',
    type: 'google-translate',
    baseUrl: DEFAULT_BASE_URLS['google-translate'],
    model: '',
    needsApiKey: true,
  },
  {
    id: 'preset-native-host',
    name: '本地网关 (PolyPage Gateway)',
    description: '经由本地 .NET 网关调用文本、视觉或转写后端',
    type: 'native-host',
    baseUrl: '',
    model: '',
    needsApiKey: false,
    hostName: DEFAULT_NATIVE_HOST_NAME,
  },
  {
    id: 'preset-native-whisper',
    name: '本地网关 Whisper 转写',
    description: '网关 backend=whisper；转写后还需配置文本翻译服务作为回退',
    type: 'native-host',
    baseUrl: '',
    model: '',
    needsApiKey: false,
    hostName: DEFAULT_NATIVE_HOST_NAME,
    backend: 'whisper',
  },
  {
    id: 'preset-corp-http',
    name: '企业 HTTP 网关（样例）',
    description: '内网 JSON 翻译服务示例（自行修改 Body 模板与响应路径）',
    type: 'custom-http',
    baseUrl: 'http://intranet.example.com/api/translate',
    model: '',
    needsApiKey: false,
    bodyTemplate: `{
  "texts": {{texts}},
  "from": "{{sourceLanguage}}",
  "to": "{{targetLanguage}}"
}`,
    responsePath: 'data.translations',
    apiKeyPlacement: 'header',
    apiKeyParamName: 'Authorization',
  },
];

/** Materialize a preset into a fresh ProviderConfig. */
export function presetToProvider(preset: ProviderPreset, id: string, name?: string): ProviderConfig {
  const base = defaultProvider();
  const provider: ProviderConfig = {
    ...base,
    id,
    name: name ?? preset.name,
    type: preset.type,
    baseUrl: preset.baseUrl,
    model: preset.model,
    maxBatchItems: preset.maxBatchItems ?? base.maxBatchItems,
    maxBatchChars: preset.maxBatchChars ?? base.maxBatchChars,
  };
  if (preset.type === 'openai-compatible') {
    provider.systemPrompt = preset.systemPrompt ?? DEFAULT_SYSTEM_PROMPT;
    provider.userPromptTemplate = preset.userPromptTemplate ?? DEFAULT_USER_PROMPT;
    provider.transcriptionModel = preset.transcriptionModel ?? provider.transcriptionModel ?? 'whisper-1';
    if (preset.supportsAsr !== undefined) provider.supportsAsr = preset.supportsAsr;
  }
  if (preset.type === 'opencode-go') provider.autoRefreshQuota = true;
  if (preset.type === 'custom-http') {
    provider.method = 'POST';
    provider.bodyTemplate = preset.bodyTemplate ?? '';
    provider.responsePath = preset.responsePath ?? '';
    provider.apiKeyPlacement = preset.apiKeyPlacement ?? 'header';
    provider.apiKeyParamName = preset.apiKeyParamName ?? 'Authorization';
    provider.systemPrompt = '';
    provider.userPromptTemplate = '';
  }
  if (preset.type === 'native-host') {
    provider.hostName = preset.hostName ?? DEFAULT_NATIVE_HOST_NAME;
    provider.backend = preset.backend ?? '';
    provider.systemPrompt = '';
    provider.userPromptTemplate = '';
  }
  if (preset.type === 'deepl' || preset.type === 'azure-translator' || preset.type === 'google-translate') {
    provider.systemPrompt = '';
    provider.userPromptTemplate = '';
    provider.maxBatchItems = preset.maxBatchItems ?? 50;
    provider.maxBatchChars = preset.maxBatchChars ?? 20000;
  }
  return provider;
}

export function findPreset(presetId: string): ProviderPreset | undefined {
  return PROVIDER_PRESETS.find((p) => p.id === presetId);
}
/**
 * Existing users may still have a retired official model in a saved provider.
 * Keep that model untouched so custom endpoints and user choices remain valid,
 * while giving the options page an actionable migration message.
 */
export function providerModelMigrationHint(
  provider: Pick<ProviderConfig, 'type' | 'baseUrl' | 'model'>,
): string | null {
  if (provider.type !== 'openai-compatible') return null;
  const host = hostnameOfUrl(provider.baseUrl);
  const model = provider.model.trim();
  if (host === 'api.deepseek.com' && model.toLowerCase() === 'deepseek-chat') {
    return 'DeepSeek 官方已停止 deepseek-chat；请将模型改为 deepseek-flash。当前配置会保留，保存前不会静默替换。';
  }
  if (
    (host === 'api.moonshot.cn' || host === 'platform.kimi.com') &&
    /^moonshot-v1-/i.test(model)
  ) {
    return 'Moonshot 已下线该 moonshot-v1 模型；请从模型列表选择当前 Kimi 模型或手动填写 kimi-k3.1-pro。当前配置会保留。';
  }
  return null;
}
