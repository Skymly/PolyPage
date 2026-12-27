/**
 * OpenAI-compatible chat-completions provider (spec §8.2).
 * Works with OpenAI, DeepSeek, Moonshot, OpenRouter, Ollama (/v1), etc.
 *
 * 2.0 additions (spec 2.0 §7.3):
 *  - SSE streaming via translateStream() (stream: true);
 *  - system prompt templates are rendered with {{sourceLanguage}},
 *    {{targetLanguage}}, {{domain}}, {{glossary}} before sending.
 */
import type { ProviderConfig } from '../shared/types';
import { asrRequestTimeoutMs } from '../shared/constants';
import { THINKING_LEVEL_ERROR } from '../shared/providerValidation';
import { isKimiK3, supportedThinkingLevels } from '../shared/modelThinking';
import { minimaxHostHint, hostnameOfUrl } from '../shared/sanitize';
import { parseBatchTranslation, renderTemplate } from '../shared/utils';
import { buildVisionRequest, buildVisionUserPrompt } from '../shared/visionRequest';
import {
  ProviderError,
  classifyHttpStatus,
  apiEndpoint,
  compatibleHeaders,
  parseRetryAfterMs,
  readApiErrorMessage,
  registerProviderFactory,
  toProviderError,
  withTimeoutAndRetry,
} from './provider';
import type { StreamDeltaHandler, TranslationContext, TranslationProvider } from './provider';

/** Batches at most this size retry item-by-item on unparseable output. */
const FANOUT_LIMIT = 6;

const LOCAL_ORIGIN_403_HINT =
  'Ollama 拒绝了扩展来源。请设置环境变量 OLLAMA_ORIGINS=*（或 chrome-extension://*）后从托盘退出并重启 Ollama';

function timestampModel(config: ProviderConfig): string {
  const official = hostnameOfUrl(config.baseUrl) === 'api.openai.com';
  const chatOnly = /^gpt-4o(?:-mini)?(?:-\d{4}-\d{2}-\d{2})?$/i;
  const model = config.transcriptionModel?.trim();
  if (!model) {
    // Older compatible services shared one model name across both endpoints.
    const legacy = config.model.trim();
    return official || !legacy || chatOnly.test(legacy) ? 'whisper-1' : legacy;
  }
  if (chatOnly.test(model)) {
    throw new ProviderError('config', '所选聊天模型不支持音频转写；请将转写模型设为 whisper-1 或其他兼容模型');
  }
  // The official endpoint requires verbose_json for timestamp_granularities.
  // OpenAI-compatible servers can supply their own timestamp-capable models.
  if (official && model !== 'whisper-1') {
    throw new ProviderError('config', 'OpenAI 分段时间戳需要 verbose_json；请将转写模型设为 whisper-1');
  }
  return model;
}

function throwHttpFailure(res: Response, detail: string, local: boolean, label: string): never {
  const kind = local && res.status === 403 ? 'config' : classifyHttpStatus(res.status, detail);
  const suffix =
    local && res.status === 403 ? `：${LOCAL_ORIGIN_403_HINT}` : detail ? `: ${detail}` : '';
  throw new ProviderError(kind, `${label} (HTTP ${res.status})${suffix}`, parseRetryAfterMs(res));
}

export class OpenAICompatibleProvider implements TranslationProvider {
  constructor(
    public readonly config: ProviderConfig,
    private readonly streamApi: 'chat/completions' | 'responses' = 'chat/completions',
  ) {}

  async translateTexts(
    texts: string[],
    ctx: TranslationContext,
    signal: AbortSignal,
  ): Promise<string[]> {
    if (texts.length === 0) return [];
    if (texts.length === 1) {
      return [await this.translateSingle(texts[0], ctx, signal)];
    }
    try {
      return await this.translateBatch(texts, ctx, signal);
    } catch (e) {
      const err = toProviderError(e);
      // Structured output mismatch: retry item-by-item for small batches.
      if (err.kind === 'invalid_response' && texts.length <= FANOUT_LIMIT) {
        return this.translateSequentially(texts, ctx, signal);
      }
      throw err;
    }
  }

  /** SSE streaming for a single text (spec 2.0 §7.3). */
  async translateStream(
    text: string,
    ctx: TranslationContext,
    onDelta: StreamDeltaHandler,
    signal: AbortSignal,
  ): Promise<string> {
    const { config } = this;
    if (config.supportsStreaming === false) {
      throw new ProviderError('config', '当前翻译服务未开启流式翻译');
    }
    if (config.apiKey.trim() === '' && !this.isLocalEndpoint()) {
      throw new ProviderError('config', '未配置 API Key，请先在设置页填写');
    }
    const template =
      config.userPromptTemplate.trim() !== ''
        ? config.userPromptTemplate
        : 'Translate the following text from {{sourceLanguage}} to {{targetLanguage}}:\n\n{{text}}';
    const userContent = renderTemplate(template, this.templateVars(ctx, { text, texts: text }));
    const url = apiEndpoint(config.baseUrl, this.streamApi).href;
    const headers = compatibleHeaders(config, { 'Content-Type': 'application/json' });
    const messages = [
      ...(config.systemPrompt.trim() !== ''
        ? [{ role: 'system', content: this.renderSystemPrompt(ctx) }]
        : []),
      { role: 'user', content: this.withReferences(userContent, ctx) },
    ];
    const body = JSON.stringify({
      model: config.model,
      stream: true,
      ...(this.streamApi === 'responses'
        ? {
            input: messages,
            store: false,
            max_output_tokens: config.maxTokens,
            temperature: config.temperature,
            reasoning: config.thinkingLevel ? { effort: config.thinkingLevel } : undefined,
          }
        : { ...this.generationOptions(), messages }),
    });

    let full = '';
    await withTimeoutAndRetry(
      async (innerSignal) => {
        full = '';
        let res: Response;
        try {
          res = await fetch(url, { method: 'POST', headers, body, signal: innerSignal });
        } catch (e) {
          throw toProviderError(e);
        }
        if (!res.ok) {
          throwHttpFailure(
            res,
            this.maybeMinimaxHint(res.status, await readApiErrorMessage(res)),
            this.isLocalEndpoint(),
            'API 请求失败',
          );
        }
        if (!res.body) {
          throw new ProviderError('invalid_response', 'API 未返回流式响应体');
        }
        const streamed = await this.consumeSse(res.body, onDelta, innerSignal);
        this.assertStreamComplete(streamed);
        if (streamed.text.trim() === '') {
          throw new ProviderError('invalid_response', '流式响应未包含任何内容');
        }
        full = streamed.text;
      },
      { timeoutMs: config.timeoutMs, signal, retries: 0 },
    );
    return full.trim();
  }

  private assertStreamComplete(streamed: {
    finishReason: string | undefined;
    sawDone: boolean;
  }): void {
    if (this.streamApi === 'responses' && streamed.finishReason !== 'stop') {
      throw new ProviderError('invalid_response', '流式响应在 response.completed 之前结束');
    }
    if (streamed.finishReason && streamed.finishReason !== 'stop') {
      throw new ProviderError(
        'invalid_response',
        `流式响应未完整结束（finish_reason=${safeFinishReason(streamed.finishReason)}）`,
      );
    }
    if (!streamed.sawDone && streamed.finishReason !== 'stop') {
      throw new ProviderError('invalid_response', '流式响应在 [DONE] 之前结束');
    }
  }

  /** Parse an SSE body stream, pushing content deltas; returns text plus completion flags. */
  private async consumeSse(
    body: ReadableStream<Uint8Array>,
    onDelta: StreamDeltaHandler,
    signal: AbortSignal,
  ): Promise<{ text: string; finishReason: string | undefined; sawDone: boolean }> {
    const reader = body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    let previousCR = false;
    let full = '';
    let finishReason: string | undefined;
    let sawDone = false;
    let separatedReasoning = false;

    const consumeEvent = (rawEvent: string): boolean => {
      const dataLines = rawEvent
        .split('\n')
        .filter((l) => l.startsWith('data:'))
        .map((l) => l.slice(5).trimStart());
      if (dataLines.length === 0) return false;
      const data = dataLines.join('\n');
      if (data === '[DONE]') {
        sawDone = true;
        return true;
      }
      let json: unknown;
      try {
        json = JSON.parse(data);
      } catch {
        throw new ProviderError('invalid_response', '流式响应包含损坏的 SSE JSON');
      }
      if (json && typeof json === 'object' && 'error' in json) {
        const error = (json as { error?: unknown }).error;
        const detail =
          typeof error === 'string'
            ? error
            : error && typeof error === 'object' && 'message' in error &&
                typeof (error as { message?: unknown }).message === 'string'
              ? (error as { message: string }).message
              : '';
        const status =
          error && typeof error === 'object' && 'status' in error &&
          typeof (error as { status?: unknown }).status === 'number'
            ? (error as { status: number }).status
            : json && 'status' in json && typeof (json as { status?: unknown }).status === 'number'
              ? (json as { status: number }).status
              : undefined;
        const kind =
          status !== undefined
            ? classifyHttpStatus(status, detail)
            : /(?:rate[\s_-]*limit|quota|resource[\s_-]*exhausted)/i.test(detail)
              ? 'rate_limit'
              : 'invalid_response';
        throw new ProviderError(
          kind,
          `流式 API 返回错误（${kind}）`,
        );
      }
      if (this.streamApi === 'responses') {
        const event = json as { type?: unknown; delta?: unknown; response?: { status?: unknown } } | null;
        switch (event?.type) {
          case 'response.output_text.delta':
            if (typeof event.delta !== 'string') {
              throw new ProviderError('invalid_response', '流式响应包含无效的正文增量');
            }
            if (event.delta) {
              full += event.delta;
              onDelta(event.delta, true);
            }
            break;
          case 'response.completed':
            if (event.response?.status !== 'completed') {
              throw new ProviderError('invalid_response', '流式响应未完整结束');
            }
            finishReason = 'stop';
            return true;
          case 'response.failed':
          case 'response.incomplete':
          case 'error':
            throw new ProviderError('invalid_response', '流式 API 未能完成响应');
        }
        // Reasoning, summaries and final snapshots never contribute translation text.
        return false;
      }
      const choice = (
        json as {
        choices?: {
          delta?: { content?: unknown; reasoning_content?: unknown; reasoning?: unknown };
          finish_reason?: unknown;
        }[];
        }
      )?.choices?.[0];
      const reason = choice?.finish_reason;
      if (typeof reason === 'string' && reason !== '') finishReason = reason;
      if (full === '') {
        separatedReasoning ||= typeof choice?.delta?.reasoning_content === 'string' ||
          typeof choice?.delta?.reasoning === 'string';
      }
      const delta = choice?.delta?.content;
      if (typeof delta === 'string' && delta !== '') {
        full += delta;
        onDelta(delta, separatedReasoning);
      }
      return false;
    };

    try {
      for (;;) {
        if (signal.aborted) throw new ProviderError('aborted', '请求已取消');
        const { done, value } = await reader.read();
        if (done) break;
        let chunk = decoder.decode(value, { stream: true });
        if (!chunk) continue;
        // CR is already a line ending. Swallow only its matching LF, even
        // when the network split the pair between reads.
        if (previousCR && chunk.startsWith('\n')) chunk = chunk.slice(1);
        previousCR = chunk.endsWith('\r');
        buffer += chunk.replace(/\r\n?/g, '\n');
        // SSE events are separated by blank lines; process complete ones only.
        let sep: number;
        while ((sep = buffer.indexOf('\n\n')) !== -1) {
          const rawEvent = buffer.slice(0, sep);
          buffer = buffer.slice(sep + 2);
          if (consumeEvent(rawEvent)) {
            return { text: full, finishReason, sawDone };
          }
        }
      }
      if ((buffer + decoder.decode()).trim() !== '') {
        throw new ProviderError('invalid_response', '流式响应在空行终止前结束');
      }
    } finally {
      try {
        reader.releaseLock();
      } catch {
        /* ignore */
      }
    }
    return { text: full, finishReason, sawDone };
  }

  /**
   * Vision capability (spec 3.0 §6.2): one chat/completions round trip whose
   * user message carries the image data URL. Returns the raw content string;
   * structured parsing lives in the OCR engine layer (src/ocr/llm-vision.ts).
   */
  async translateImage(
    dataUrl: string,
    ctx: TranslationContext,
    signal: AbortSignal,
  ): Promise<string> {
    const { config } = this;
    if (config.supportsVision !== true) {
      throw new ProviderError('config', '当前翻译服务未开启视觉翻译');
    }
    if (config.apiKey.trim() === '' && !this.isLocalEndpoint()) {
      throw new ProviderError('config', '未配置 API Key，请先在设置页填写');
    }
    const prompt = buildVisionUserPrompt(ctx);
    const url = apiEndpoint(config.baseUrl, 'chat/completions').href;
    const headers = compatibleHeaders(config, { 'Content-Type': 'application/json' });
    const body = JSON.stringify({
      ...buildVisionRequest(config.model, config.temperature, config.maxTokens, prompt, dataUrl),
      ...this.generationOptions(),
    });
    return withTimeoutAndRetry(
      async (innerSignal) => {
        let res: Response;
        try {
          res = await fetch(url, { method: 'POST', headers, body, signal: innerSignal });
        } catch (e) {
          throw toProviderError(e);
        }
        if (!res.ok) {
          throwHttpFailure(
            res,
            this.maybeMinimaxHint(res.status, await readApiErrorMessage(res)),
            this.isLocalEndpoint(),
            '视觉翻译请求失败',
          );
        }
        let json: unknown;
        try {
          json = await res.json();
        } catch {
          throw new ProviderError('invalid_response', 'API 返回了非 JSON 内容');
        }
        return this.extractAssistantContent(json, '视觉 API 响应');
      },
      { timeoutMs: config.timeoutMs, signal, retries: 1 },
    );
  }

  /**
   * ASR capability (spec 4.0 §5.4): multipart POST to /audio/transcriptions.
   * Prefers verbose_json for timestamps; falls back to plain text.
   */
  async transcribe(
    input: { mime: string; bytes: Uint8Array },
    ctx: TranslationContext & { languageHint?: string },
    signal: AbortSignal,
  ): Promise<{ text: string; segments?: Array<{ start: number; end: number; text: string }> }> {
    const { config } = this;
    if (config.supportsAsr !== true) {
      throw new ProviderError('config', '当前翻译服务未开启转写');
    }
    if (config.apiKey.trim() === '' && !this.isLocalEndpoint()) {
      throw new ProviderError('config', '未配置 API Key，请先在设置页填写');
    }
    const transcriptionModel = timestampModel(config);
    const url = apiEndpoint(config.baseUrl, 'audio/transcriptions').href;
    const headers = compatibleHeaders(config);
    headers.delete('Content-Type'); // fetch supplies the multipart boundary.
    const ext = input.mime.includes('mp4') ? 'mp4' : input.mime.includes('mpeg') ? 'mp3' : 'webm';
    const copy = new Uint8Array(input.bytes.byteLength);
    copy.set(input.bytes);
    const file = new File([copy], `audio.${ext}`, { type: input.mime || 'audio/webm' });
    return withTimeoutAndRetry(
      async (innerSignal) => {
        const body = new FormData();
        body.append('file', file);
        body.append('model', transcriptionModel);
        body.append('response_format', 'verbose_json');
        body.append('timestamp_granularities[]', 'segment');
        if (ctx.languageHint && ctx.languageHint !== 'auto') {
          body.append('language', ctx.languageHint);
        }
        let res: Response;
        try {
          res = await fetch(url, { method: 'POST', headers, body, signal: innerSignal });
        } catch (e) {
          throw toProviderError(e);
        }
        if (!res.ok) {
          throwHttpFailure(
            res,
            this.maybeMinimaxHint(res.status, await readApiErrorMessage(res)),
            this.isLocalEndpoint(),
            '转写请求失败',
          );
        }
        const raw = await res.text();
        return parseTranscriptionResponse(raw, res.headers.get('content-type'));
      },
      { timeoutMs: asrRequestTimeoutMs(config.timeoutMs), signal, retries: 0 },
    );
  }

  private isLocalEndpoint(): boolean {
    const host = hostnameOfUrl(this.config.baseUrl);
    return host === 'localhost' || host === '127.0.0.1' || host === '0.0.0.0' || host === '[::1]';
  }

  private generationOptions(): Record<string, unknown> {
    if (isKimiK3(this.config.baseUrl, this.config.model)) {
      return {
        temperature: undefined,
        max_tokens: undefined,
        max_completion_tokens: this.config.maxTokens,
        ...this.extraModelOptions(),
      };
    }
    return {
      temperature: this.config.temperature,
      max_tokens: this.config.maxTokens,
      ...this.extraModelOptions(),
    };
  }

  private extraModelOptions(): Record<string, unknown> {
    const { baseUrl, model, thinkingLevel, maxTokens, temperature } = this.config;
    const levels = supportedThinkingLevels(baseUrl, model);
    if (thinkingLevel && levels && !levels.includes(thinkingLevel)) {
      throw new ProviderError('config', THINKING_LEVEL_ERROR);
    }
    if (levels?.includes('enabled')) {
      return thinkingLevel && thinkingLevel !== 'none'
        ? { thinking: { type: 'adaptive' }, reasoning_split: true }
        : { thinking: { type: 'disabled' } };
    }
    if (thinkingLevel === 'enabled') return { thinking: { type: 'adaptive' } };
    if (thinkingLevel) {
      if (hostnameOfUrl(baseUrl) === 'api.openai.com') {
        return {
          reasoning_effort: thinkingLevel,
          max_completion_tokens: maxTokens,
          max_tokens: undefined,
          temperature: thinkingLevel === 'none' ? temperature : undefined,
        };
      }
      return { reasoning_effort: thinkingLevel };
    }
    return this.isLocalEndpoint() ? { think: false } : {};
  }

  /** Prefer message.content; never treat reasoning_content as the translation. */
  private extractAssistantContent(json: unknown, label: string): string {
    const choice = (
      json as {
        choices?: {
          finish_reason?: unknown;
          message?: { content?: unknown; reasoning_content?: unknown };
        }[];
      }
    )?.choices?.[0];
    const finishReason = choice?.finish_reason;
    if (typeof finishReason === 'string' && finishReason !== '' && finishReason !== 'stop') {
      throw new ProviderError(
        'invalid_response',
        `${label}未完整结束（finish_reason=${safeFinishReason(finishReason)}）`,
      );
    }
    const content = choice?.message?.content;
    if (typeof content === 'string' && content.trim() !== '') return content;
    throw new ProviderError('invalid_response', `${label}缺少 choices[0].message.content`);
  }

  private maybeMinimaxHint(status: number, detail: string): string {
    if (status !== 401 && status !== 403) return detail;
    const hint = minimaxHostHint(this.config.baseUrl, this.config.apiKey);
    if (!hint) return detail;
    return detail ? `${detail}。${hint}` : hint;
  }

  private async translateSequentially(
    texts: string[],
    ctx: TranslationContext,
    signal: AbortSignal,
  ): Promise<string[]> {
    const out: string[] = [];
    for (const text of texts) {
      out.push(await this.translateSingle(text, ctx, signal));
    }
    return out;
  }

  private templateVars(ctx: TranslationContext, extra: Record<string, string>) {
    return {
      sourceLanguage: ctx.sourceLanguage,
      targetLanguage: ctx.targetLanguage,
      domain: ctx.domain ?? '',
      documentTitle: ctx.documentContext?.title ?? '',
      section: ctx.documentContext?.section ?? '',
      glossary: ctx.glossary ?? '',
      ...extra,
    };
  }

  /** Render the system prompt template (2.0: {{glossary}}/{{domain}} become real data). */
  private renderSystemPrompt(ctx: TranslationContext): string {
    return renderTemplate(this.config.systemPrompt, this.templateVars(ctx, { text: '', texts: '' }));
  }

  private withReferences(content: string, ctx: TranslationContext): string {
    const notes: string[] = [];
    if (ctx.documentContext) {
      notes.push('Reference labels (for word sense only): ' + JSON.stringify(ctx.documentContext));
    }
    if (ctx.glossary && !/\{\{\s*glossary\s*\}\}/.test(this.config.systemPrompt) && !content.includes(ctx.glossary)) {
      notes.push(ctx.glossary);
    }
    return notes.length ? notes.join('\n') + '\n\n' + content : content;
  }

  private async translateSingle(
    text: string,
    ctx: TranslationContext,
    signal: AbortSignal,
  ): Promise<string> {
    const template =
      this.config.userPromptTemplate.trim() !== ''
        ? this.config.userPromptTemplate
        : 'Translate the following text from {{sourceLanguage}} to {{targetLanguage}}:\n\n{{text}}';
    const userContent = renderTemplate(template, this.templateVars(ctx, { text, texts: text }));
    const content = await this.chat(userContent, ctx, signal);
    const trimmed = content.trim();
    if (trimmed === '') {
      throw new ProviderError('invalid_response', '模型返回了空内容');
    }
    return trimmed;
  }

  private async translateBatch(
    texts: string[],
    ctx: TranslationContext,
    signal: AbortSignal,
  ): Promise<string[]> {
    const numbered = texts.map((t, i) => `${i + 1}) ${t}`).join('\n');
    const vars = this.templateVars(ctx, { text: texts[0] ?? '', texts: numbered });
    const userContent = /\{\{\s*texts\s*\}\}/.test(this.config.userPromptTemplate)
      ? renderTemplate(this.config.userPromptTemplate, vars)
      : renderTemplate(`Translate the following ${texts.length} texts from {{sourceLanguage}} to {{targetLanguage}}.
Return ONLY a JSON array of exactly ${texts.length} translated strings, in the same order. Do not output anything else.

{{texts}}`, vars);

    const content = await this.chat(userContent, ctx, signal);
    const parsed = parseBatchTranslation(content, texts.length);
    if (!parsed) {
      throw new ProviderError(
        'invalid_response',
        `批量翻译结果无法解析（期望 ${texts.length} 条）`,
      );
    }
    return parsed;
  }

  /** One chat-completions round trip, returns the assistant message content. */
  private async chat(userContent: string, ctx: TranslationContext, signal: AbortSignal): Promise<string> {
    const { config } = this;
    if (config.apiKey.trim() === '' && !this.isLocalEndpoint()) {
      throw new ProviderError('config', '未配置 API Key，请先在设置页填写');
    }
    const url = apiEndpoint(config.baseUrl, 'chat/completions').href;
    const headers = compatibleHeaders(config, { 'Content-Type': 'application/json' });
    const body = JSON.stringify({
      model: config.model,
      stream: false,
      ...this.generationOptions(),
      messages: [
        ...(config.systemPrompt.trim() !== ''
          ? [{ role: 'system', content: this.renderSystemPrompt(ctx) }]
          : []),
        { role: 'user', content: this.withReferences(userContent, ctx) },
      ],
    });

    return withTimeoutAndRetry(
      async (innerSignal) => {
        let res: Response;
        try {
          res = await fetch(url, { method: 'POST', headers, body, signal: innerSignal });
        } catch (e) {
          throw toProviderError(e);
        }
        if (!res.ok) {
          throwHttpFailure(
            res,
            this.maybeMinimaxHint(res.status, await readApiErrorMessage(res)),
            this.isLocalEndpoint(),
            'API 请求失败',
          );
        }
        let json: unknown;
        try {
          json = await res.json();
        } catch {
          throw new ProviderError('invalid_response', 'API 返回了非 JSON 内容');
        }
        return this.extractAssistantContent(json, 'API 响应');
      },
      { timeoutMs: config.timeoutMs, signal },
    );
  }
}

function safeFinishReason(reason: string): string {
  return ['length', 'content_filter', 'tool_calls', 'function_call'].includes(reason) ? reason : 'unknown';
}

export function parseTranscriptionResponse(raw: string, contentType: string | null = null): {
  text: string;
  segments?: Array<{ start: number; end: number; text: string }>;
} {
  const trimmed = raw.trim();
  if (trimmed === '') throw new ProviderError('invalid_response', '转写接口返回了空内容');
  const mime = contentType?.split(';')[0].trim().toLowerCase();
  const jsonType = mime === 'application/json' || mime?.endsWith('+json');
  if ((mime && !jsonType && mime !== 'text/plain') ||
      /^(?:<!doctype\s+html|<html\b|<head\b|<body\b|<form\b)/i.test(trimmed)) {
    throw new ProviderError('invalid_response', '转写接口返回的内容类型无效，请检查服务地址');
  }
  if (!jsonType && !/^(?:\{|\[\s*["{[])/.test(trimmed)) return { text: trimmed };
  try {
    const json: unknown = JSON.parse(trimmed);
    if (json && typeof json === 'object') {
      const rec = json as { error?: unknown; text?: unknown; segments?: unknown };
      if (rec.error !== undefined) {
        throw new ProviderError('invalid_response', '转写接口返回错误，请检查模型和音频格式');
      }
      const text = typeof rec.text === 'string' ? rec.text.trim() : '';
      const segments = Array.isArray(rec.segments)
        ? rec.segments
            .map((s) => {
              if (!s || typeof s !== 'object') return null;
              const row = s as { start?: unknown; end?: unknown; text?: unknown };
              if (typeof row.text !== 'string' || row.text.trim() === '') return null;
              if (typeof row.start !== 'number' || !Number.isFinite(row.start) || row.start < 0 ||
                  typeof row.end !== 'number' || !Number.isFinite(row.end) || row.end <= row.start) return null;
              return { start: row.start, end: row.end, text: row.text.trim() };
            })
            .filter((s): s is { start: number; end: number; text: string } => s !== null)
        : undefined;
      if (text !== '' || (segments && segments.length > 0)) {
        return {
          text: text || segments!.map((s) => s.text).join(' '),
          ...(segments ? { segments } : {}),
        };
      }
      throw new ProviderError('invalid_response', '转写接口返回了空内容');
    }
    throw new ProviderError('invalid_response', '转写接口返回的 JSON 缺少有效内容');
  } catch (e) {
    if (e instanceof ProviderError) throw e;
    throw new ProviderError('invalid_response', '转写接口返回的 JSON 损坏');
  }
}

registerProviderFactory('openai-compatible', (config) => new OpenAICompatibleProvider(config));
