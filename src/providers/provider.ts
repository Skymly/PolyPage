/**
 * Provider abstraction (spec §8). Concrete API logic lives only in provider
 * implementations — never in UI or content scripts.
 *
 * New provider types (DeepL, Ollama, native-host, enterprise gateway...) plug
 * in via registerProviderFactory() without touching the rest of the code.
 *
 * 2.0: providers may implement the optional streaming interface
 * translateStream() (spec 2.0 §7.3); non-streaming providers fall back to a
 * single-shot translateTexts() result.
 */
import { MAX_RETRIES } from '../shared/constants';
import type { DocumentContext, ErrorKind, ProviderConfig, ProviderType } from '../shared/types';

export class ProviderError extends Error {
  constructor(
    public readonly kind: ErrorKind,
    message: string,
    public readonly retryAfterMs?: number,
  ) {
    super(message);
    this.name = 'ProviderError';
  }

  get retryable(): boolean {
    return this.kind === 'network' || this.kind === 'timeout' || RETRYABLE_HTTP.has(this.kind);
  }
}

export interface TranslationContext {
  sourceLanguage: string;
  targetLanguage: string;
  /** Current page domain, available as {{domain}} in prompt templates. */
  domain?: string;
  /** Optional glossary text, available as {{glossary}} in prompt templates. */
  glossary?: string;
  documentContext?: DocumentContext;
}

/** `separatedReasoning` indicates the response uses a distinct reasoning channel. */
export type StreamDeltaHandler = (delta: string, separatedReasoning?: boolean) => void;

export interface TranslationProvider {
  readonly config: ProviderConfig;
  /**
   * Translate a batch of texts and return translations in the same order.
   * Throws ProviderError on failure.
   */
  translateTexts(texts: string[], ctx: TranslationContext, signal: AbortSignal): Promise<string[]>;
  /**
   * Optional streaming translation of a single text (spec 2.0 §7.3).
   * Implementations push deltas through onDelta and resolve with the full
   * text. Absence means the provider does not support streaming.
   */
  translateStream?(
    text: string,
    ctx: TranslationContext,
    onDelta: StreamDeltaHandler,
    signal: AbortSignal,
  ): Promise<string>;
  /**
   * Optional vision translation of one image (spec 3.0 §6.2, pillar F).
   * Implementations send the data URL plus a structured prompt to a
   * multimodal model and return the raw assistant content. Absence means
   * the provider does not support vision (entries grey out, spec §6.2.3).
   */
  translateImage?(dataUrl: string, ctx: TranslationContext, signal: AbortSignal): Promise<string>;
  /**
   * Optional ASR (spec 4.0 §5.4). Absence means the provider does not
   * support transcription (entries grey out).
   */
  transcribe?(
    input: { mime: string; bytes: Uint8Array },
    ctx: TranslationContext & { languageHint?: string },
    signal: AbortSignal,
  ): Promise<{ text: string; segments?: Array<{ start: number; end: number; text: string }> }>;
  /**
   * Optional incremental ASR (spec 4.2 §7.1). Implementations push partial
   * transcripts through onPartial. Absence means the backend has no stream
   * and the 4.1 one-shot path is used.
   */
  transcribeStream?(
    input: { mime: string; bytes: Uint8Array },
    ctx: TranslationContext & { languageHint?: string },
    onPartial: (partial: { text: string; segments?: Array<{ start: number; end: number; text: string }> }) => void,
    signal: AbortSignal,
  ): Promise<{ text: string; segments?: Array<{ start: number; end: number; text: string }> }>;
}

/** True when the provider instance supports streaming. */
export function providerSupportsStreaming(provider: TranslationProvider): boolean {
  if (typeof provider.translateStream !== 'function') return false;
  if (provider.config.type === 'openai-compatible') {
    return provider.config.supportsStreaming !== false;
  }
  return true;
}

/** True when the provider instance implements the vision capability (3.0). */
export function providerSupportsVision(provider: TranslationProvider): boolean {
  if (typeof provider.translateImage !== 'function') return false;
  if (provider.config.type === 'openai-compatible') {
    return provider.config.supportsVision === true;
  }
  return true;
}

/** True when the provider instance implements ASR (4.0). */
export function providerSupportsAsr(provider: TranslationProvider): boolean {
  if (typeof provider.transcribe !== 'function') return false;
  if (provider.config.type === 'openai-compatible') {
    return provider.config.supportsAsr === true;
  }
  return true;
}

/** True when the provider can emit incremental ASR partials (4.2). */
export function providerSupportsAsrStreaming(provider: TranslationProvider): boolean {
  if (typeof provider.transcribeStream !== 'function') return false;
  return providerSupportsAsr(provider);
}

/* ------------------------------ factory registry ----------------------------- */

type ProviderFactory = (config: ProviderConfig) => TranslationProvider;

const factories = new Map<ProviderType, ProviderFactory>();

/** Extension point for future provider types (e.g. a native-host provider). */
export function registerProviderFactory(type: ProviderType, factory: ProviderFactory): void {
  factories.set(type, factory);
}

export function createProvider(config: ProviderConfig): TranslationProvider {
  const factory = factories.get(config.type);
  if (!factory) {
    throw new ProviderError('config', `不支持的 Provider 类型: ${config.type}`);
  }
  return factory(config);
}

/* ------------------------------ shared http helpers -------------------------- */

export function classifyHttpStatus(status: number, detail = ''): ErrorKind {
  if (status === 403 && isQuotaOrRateLimitMessage(detail)) return 'rate_limit';
  if (status === 401 || status === 403) return 'auth';
  if (status === 456) return 'quota';
  if (status === 429) return 'rate_limit';
  if (status >= 500) return 'server';
  return 'config'; // 4xx (bad request, bad model name, context too long...)
}

function isQuotaOrRateLimitMessage(detail: string): boolean {
  return /\b(?:rate[\s_-]*limit(?:ed|exceeded)?|quota(?:[\s_-]*(?:exceeded|exhausted|limit))?|user[\s_-]*rate[\s_-]*limit|resource[\s_-]*exhausted|daily[\s_-]*limit(?:ed|exceeded)?)\b/i.test(
    detail,
  );
}

export const RETRYABLE_HTTP: ReadonlySet<ErrorKind> = new Set<ErrorKind>([
  'rate_limit',
  'server',
]);

/** Parse Retry-After (delta-seconds or HTTP-date). Caps at 30s. */
export function parseRetryAfterMs(res?: Response): number | undefined {
  if (!res) return undefined;
  const raw = res.headers.get('Retry-After');
  if (raw == null || raw.trim() === '') return undefined;
  const seconds = Number(raw);
  if (Number.isFinite(seconds) && seconds >= 0) return Math.min(seconds * 1000, 30_000);
  const at = Date.parse(raw);
  if (!Number.isNaN(at)) return Math.min(Math.max(0, at - Date.now()), 30_000);
  return undefined;
}

export function assertHttpBaseUrl(raw: string): URL {
  const trimmed = raw.trim();
  if (trimmed === '') throw new ProviderError('config', '未配置 Base URL');
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new ProviderError('config', 'Base URL 不是合法 URL');
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new ProviderError('config', 'Base URL 只支持 http/https');
  }
  return parsed;
}

export function apiEndpoint(base: string, path: string): URL {
  const url = assertHttpBaseUrl(base);
  url.pathname = url.pathname.replace(/\/+$/, '') + '/' + path;
  url.hash = '';
  return url;
}

/** A custom authorization header takes precedence regardless of its casing. */
export function compatibleHeaders(config: ProviderConfig, defaults?: HeadersInit): Headers {
  try {
    const headers = new Headers(defaults);
    for (const [name, value] of Object.entries(config.headers)) headers.set(name, value);
    const key = config.apiKey.trim();
    if (key && !headers.has('Authorization')) headers.set('Authorization', 'Bearer ' + key);
    return headers;
  } catch {
    throw new ProviderError('config', '请检查 API Key 和自定义请求头格式');
  }
}

export function httpApiBase(raw: string): string {
  return assertHttpBaseUrl(raw).toString().replace(/\/+$/, '');
}

export function providerHttpError(res: Response, label: string, detail = ''): ProviderError {
  const kind = classifyHttpStatus(res.status, detail);
  const suffix = `：${httpFailureHint(kind)}`;
  return new ProviderError(
    kind,
    `${label} (HTTP ${res.status})${suffix}`,
    parseRetryAfterMs(res),
  );
}

/**
 * Run an async operation with timeout, external cancellation and basic retry
 * (spec §8: timeout control, cancellation, basic retry).
 */
export async function withTimeoutAndRetry<T>(
  operation: (signal: AbortSignal) => Promise<T>,
  options: { timeoutMs: number; signal?: AbortSignal; retries?: number; label?: string },
): Promise<T> {
  const retries = options.retries ?? MAX_RETRIES;
  let lastError: unknown = null;
  for (let attempt = 0; attempt <= retries; attempt++) {
    if (options.signal?.aborted) {
      throw new ProviderError('aborted', '请求已取消');
    }
    try {
      return await runOnce(operation, options.timeoutMs, options.signal);
    } catch (e) {
      lastError = e;
      const err = toProviderError(e);
      const canRetry = attempt < retries && err.retryable && err.kind !== 'aborted';
      if (!canRetry) throw err;
      const delay = Math.min(err.retryAfterMs ?? 400 * (attempt + 1), 30_000);
      await sleep(delay, options.signal);
    }
  }
  throw toProviderError(lastError);
}

async function runOnce<T>(
  operation: (signal: AbortSignal) => Promise<T>,
  timeoutMs: number,
  external?: AbortSignal,
): Promise<T> {
  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);
  const onExternalAbort = () => controller.abort();
  external?.addEventListener('abort', onExternalAbort);
  try {
    return await operation(controller.signal);
  } catch (e) {
    if (controller.signal.aborted) {
      if (external?.aborted) throw new ProviderError('aborted', '请求已取消');
      if (timedOut) throw new ProviderError('timeout', `请求超时（${timeoutMs}ms）`);
      throw new ProviderError('aborted', '请求已取消');
    }
    throw e;
  } finally {
    clearTimeout(timer);
    external?.removeEventListener('abort', onExternalAbort);
  }
}

/** Normalize any thrown value into a ProviderError. */
export function toProviderError(e: unknown): ProviderError {
  if (e instanceof ProviderError) return e;
  if (e instanceof TypeError) return new ProviderError('network', '网络错误，请检查服务地址、连接及跨域设置');
  const message = e instanceof Error ? e.message : String(e);
  return new ProviderError('unknown', message);
}

function httpFailureHint(kind: ErrorKind): string {
  switch (kind) {
    case 'auth': return '请检查认证信息与访问权限';
    case 'quota': return '已达到用量上限，请检查账户或密钥额度，额度恢复后再试';
    case 'rate_limit': return '请求受限，请检查额度或稍后重试';
    case 'server': return '服务暂不可用，请稍后重试';
    default: return '请检查请求参数、模型与接口地址';
  }
}

/** Only use server text to classify a 403. Never include echoed credentials,
 * URLs, request headers or truncated fragments in an error sent to the UI. */
export async function readApiErrorMessage(res: Response): Promise<string> {
  if (res.status === 403) {
    const body = await res.text().catch(() => '');
    if (isQuotaOrRateLimitMessage(body)) return 'quota: ' + httpFailureHint('rate_limit');
  } else {
    await res.body?.cancel().catch(() => undefined);
  }
  return httpFailureHint(classifyHttpStatus(res.status));
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const abort = () => {
      clearTimeout(timer);
      reject(new ProviderError('aborted', '请求已取消'));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', abort);
      resolve();
    }, ms);
    if (signal?.aborted) abort();
    else signal?.addEventListener('abort', abort, { once: true });
  });
}
