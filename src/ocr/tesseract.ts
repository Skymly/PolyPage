/**
 * tesseract-wasm engine (spec 4.0 §7.1): local WASM OCR, then the existing
 * text translation pipeline (two-step). recognize() fills only `text`;
 * the background calls translateTexts afterwards.
 *
 * WASM / core scripts load through a packaged Worker (never
 * inlined into content.js). Tests inject a recognizer stub so the two-step
 * contract does not need a real WASM runtime.
 */
import { DEFAULT_TESS_LANGS } from '../shared/constants';
import { ProviderError } from '../providers/provider';
import type { TranslationContext } from '../providers/provider';
import type { ImageInput, OcrEngine } from './engine';
import type { OcrResult, OcrSegment } from '../shared/types';
import { resolveTesseractRuntime } from '../shared/tesseractRuntime';
import { decodeDataUrl } from './imagePrep';

export interface TessLineBox {
  text: string;
  bbox?: { x0: number; y0: number; x1: number; y1: number };
}

export interface TessRecognizeFn {
  (input: { dataUrl: string; langs: string[] }, signal: AbortSignal): Promise<{ text: string; lines?: TessLineBox[] }>;
}

/** Split OCR output into non-empty paragraph-like fragments. */
export function splitOcrText(text: string): string[] {
  return text
    .split(/\n+/)
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
}

interface TessPage {
  text?: string;
  lines?: Partial<TessLineBox>[];
  blocks?: Array<{ paragraphs: Array<{ lines: Partial<TessLineBox>[] }> }> | null;
}

function pageLines(page?: TessPage): TessLineBox[] | undefined {
  const nested = page?.blocks?.flatMap(block => block.paragraphs.flatMap(p => p.lines));
  const lines = nested?.length ? nested : page?.lines;
  return lines?.flatMap(line => {
    const text = line.text?.trim();
    if (!text) return [];
    const b = line.bbox;
    const valid = b && [b.x0,b.y0,b.x1,b.y1].every(Number.isFinite) &&
      b.x0 >= 0 && b.y0 >= 0 && b.x1 > b.x0 && b.y1 > b.y0;
    return [{ text, ...(valid ? { bbox: b } : {}) }];
  });
}

export interface TessJsWorker {
  recognize(dataUrl: string, options: object, output: { text: true; blocks: true }): Promise<{ data?: TessPage }>;
  terminate(): Promise<void> | Promise<unknown>;
}

const RECOGNITION_TIMEOUT = 90_000;

/** One active recognition owns the worker, including startup and language loading. */
export class TessWorkerPool {
  private current: { lang: string; worker: TessJsWorker } | null = null;
  private tail = Promise.resolve();
  private active?: AbortController;

  constructor(private readonly createWorker: (lang: string, signal: AbortSignal) => Promise<TessJsWorker>) {}

  async drop(): Promise<void> {
    this.active?.abort(new ProviderError('aborted', '已取消'));
    await this.discard();
  }

  private async discard(): Promise<void> {
    const cur = this.current;
    this.current = null;
    if (cur) await cur.worker.terminate();
  }

  async recognize(lang: string, dataUrl: string, signal: AbortSignal): Promise<{ text: string; lines?: TessLineBox[] }> {
    if (signal.aborted) throw new ProviderError('aborted', '已取消');
    const task = new AbortController();
    const abort = () => task.abort(new ProviderError('aborted', '已取消'));
    const interrupted = new Promise<never>((_, reject) => {
      task.signal.addEventListener('abort', () => reject(task.signal.reason), { once: true });
    });
    signal.addEventListener('abort', abort, { once: true });
    const job = this.tail.then(async () => {
      task.signal.throwIfAborted();
      this.active = task;
      const timer = setTimeout(() => task.abort(new ProviderError('invalid_response', 'Tesseract 识别超时')), RECOGNITION_TIMEOUT);
      try {
        return await Promise.race([this.run(lang, dataUrl, task.signal), interrupted]);
      } catch (error) {
        await this.discard();
        if (error instanceof ProviderError) throw error;
        const reason = error instanceof Error ? error.message : String(error);
        throw new ProviderError('invalid_response', `Tesseract 识别失败: ${reason}`);
      } finally {
        clearTimeout(timer);
        this.active = undefined;
      }
    });
    this.tail = job.then(() => undefined, () => undefined);
    // A waiting caller can cancel immediately without affecting the active task.
    return Promise.race([job, interrupted]).finally(() => signal.removeEventListener('abort', abort));
  }

  private async run(lang: string, dataUrl: string, signal: AbortSignal) {
    if (this.current?.lang !== lang) {
      await this.discard();
      signal.throwIfAborted();
      const worker = await this.createWorker(lang, signal);
      if (signal.aborted) {
        await worker.terminate();
        throw signal.reason;
      }
      this.current = { lang, worker };
    }
    const { data } = await this.current.worker.recognize(dataUrl, {}, { text: true, blocks: true });
    return { text: data?.text ?? '', lines: pageLines(data) };
  }
}

// Tesseract.js 7's createWorker promise can stay pending on loadLanguage
// rejection. Own the packaged worker from its first command so initialization
// errors, cancellation and timeouts can terminate it as well as settle the job.
const defaultPool = new TessWorkerPool(async (lang, signal) => {
  const vendor = (name: string) => chrome.runtime.getURL(`vendor/${name}`);
  const worker = new Worker(vendor('tesseract-worker.min.js'));
  const diagnostics = globalThis as unknown as { __ppTessLog?: unknown; __ppTessErr?: string };
  let sequence = 0;
  let rejectPending: ((error: Error) => void) | undefined;
  function command<T>(action: string, payload: object): Promise<T> {
    const jobId = `ocr-${++sequence}`;
    return new Promise<T>((resolve, reject) => {
      rejectPending = reject;
      worker.onerror = event => reject(new Error(event.message));
      worker.onmessageerror = () => reject(new Error('Tesseract 消息无法读取'));
      worker.onmessage = ({ data }) => {
        if (data?.jobId !== jobId || data.action !== action) return;
        if (data.status === 'progress') diagnostics.__ppTessLog = data.data;
        if (data.status === 'resolve') resolve(data.data);
        if (data.status === 'reject') reject(new Error(String(data.data)));
      };
      worker.postMessage({ workerId: 'ocr', jobId, action, payload });
    }).finally(() => {
      worker.onerror = worker.onmessage = worker.onmessageerror = null;
      rejectPending = undefined;
    });
  }
  const terminate = () => {
    worker.terminate();
    rejectPending?.(new ProviderError('aborted', '已取消'));
  };
  signal.addEventListener('abort', terminate, { once: true });
  try {
    await command('load', { options: { lstmOnly: true, corePath: vendor('tesseract-core-simd-lstm.wasm.js') } });
    signal.throwIfAborted();
    await command('loadLanguage', {
      langs: lang,
      // Only OcrPackManager writes the verified language bytes into IndexedDB.
      options: { langPath: vendor('tessdata'), gzip: false, cacheMethod: 'readOnly', lstmOnly: true },
    });
    signal.throwIfAborted();
    await command('initialize', { langs: lang, oem: 1, config: {} });
    signal.throwIfAborted();
    return {
      async recognize(dataUrl, options, output) {
        const image = new Uint8Array(decodeDataUrl(dataUrl).buffer);
        const data = await command<TessPage>('recognize', { image, options, output });
        return { data };
      },
      async terminate() { terminate(); },
    };
  } catch (error) {
    if (signal.aborted) throw signal.reason;
    terminate();
    diagnostics.__ppTessErr = error instanceof Error ? error.message : String(error);
    throw new ProviderError('config', 'Tesseract 语言或识别引擎加载失败，请检查语言包并重试');
  } finally {
    signal.removeEventListener('abort', terminate);
  }
});

export class TesseractEngine implements OcrEngine {
  readonly id = 'tesseract-wasm' as const;

  constructor(
    private readonly recognizeRaw?: TessRecognizeFn,
    private readonly langs: string[] = DEFAULT_TESS_LANGS,
  ) {}

  async recognize(
    input: ImageInput,
    _ctx: TranslationContext,
    signal: AbortSignal,
  ): Promise<OcrResult> {
    if (signal.aborted) throw new ProviderError('aborted', '已取消');
    let rawText: string;
    let lines: TessLineBox[] | undefined;
    try {
      const fn = this.recognizeRaw ?? loadVendoredRecognizer;
      const raw = await fn({ dataUrl: input.dataUrl, langs: this.langs }, signal);
      rawText = raw.text ?? '';
      lines = raw.lines;
    } catch (e) {
      if (e instanceof ProviderError) throw e;
      const message = e instanceof Error ? e.message : String(e);
      const kind = /wasm|load|fetch|import|network/i.test(message) ? 'config' : 'invalid_response';
      throw new ProviderError(kind, `Tesseract 识别失败: ${message}`);
    }
    if (lines && lines.length > 0) {
      const segments: OcrSegment[] = lines
        .map((line) => ({
          text: line.text.trim(),
          translation: '',
          ...(line.bbox ? { bbox: line.bbox } : {}),
        }))
        .filter((s) => s.text.length > 0);
      if (segments.length > 0) return { engine: this.id, segments };
    }
    const fragments = splitOcrText(rawText);
    const segments: OcrSegment[] = fragments.map((text) => ({ text, translation: '' }));
    return { engine: this.id, segments };
  }
}

/**
 * Production recognizer: use locally packaged worker / core / traineddata (spec 4.0 §7.1).
 *
 * Chrome service workers cannot `new Worker`. Firefox event pages can.
 * When Worker is missing, Chrome offscreen documents run recognition.
 */
async function loadVendoredRecognizer(
  input: { dataUrl: string; langs: string[] },
  signal: AbortSignal,
): Promise<{ text: string; lines?: TessLineBox[] }> {
  const mode = resolveTesseractRuntime(
    typeof Worker === 'function',
    typeof chrome !== 'undefined' && typeof chrome.offscreen?.createDocument === 'function',
  );
  if (mode === 'unavailable') {
    throw new ProviderError('config', '当前后台无法运行本地 Tesseract');
  }
  if (mode === 'offscreen') {
    return recognizeViaOffscreen(input, signal);
  }
  return runVendoredCreateWorker(input, signal);
}

async function ensureOffscreenDocument(): Promise<void> {
  if (await chrome.offscreen.hasDocument?.()) return;
  try {
    await chrome.offscreen.createDocument({
      url: 'offscreen/offscreen.html',
      reasons: [chrome.offscreen.Reason.WORKERS, chrome.offscreen.Reason.BLOBS],
      justification: 'Run tesseract.js Worker because the service worker cannot construct Worker',
    });
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    if (!/already exists|Only a single offscreen/i.test(message)) {
      throw new ProviderError('config', `无法创建 OCR 后台页: ${message}`);
    }
  }
}

async function recognizeViaOffscreen(
  input: { dataUrl: string; langs: string[] },
  signal: AbortSignal,
): Promise<{ text: string; lines?: TessLineBox[] }> {
  if (typeof chrome === 'undefined' || !chrome.runtime?.getURL) {
    throw new ProviderError('config', 'Tesseract WASM 只能在扩展后台加载');
  }
  await ensureOffscreenDocument();
  if (signal.aborted) throw new ProviderError('aborted', '已取消');
  const requestId = `tess-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
  const controller = new AbortController();
  const response = await new Promise<{ ok?: boolean; text?: string; lines?: TessLineBox[]; error?: string } | undefined>(
    (resolve, reject) => {
      const cleanup = () => {
        clearTimeout(timer);
        signal.removeEventListener('abort', onAbort);
      };
      const cancel = (reason: ProviderError) => {
        cleanup();
        controller.abort();
        reject(reason);
        void chrome.runtime.sendMessage({ type: 'tesseract-abort', requestId }).catch(() => undefined);
      };
      const onAbort = () => cancel(new ProviderError('aborted', '已取消'));
      const timer = setTimeout(() => cancel(new ProviderError('invalid_response', 'Tesseract 识别超时')), RECOGNITION_TIMEOUT);
      signal.addEventListener('abort', onAbort, { once: true });
      sendRecognizeToOffscreen(input, requestId, controller.signal).finally(cleanup).then(resolve, reject);
    },
  );
  if (!response?.ok) {
    throw new ProviderError('invalid_response', response?.error ?? 'Tesseract 识别失败');
  }
  return { text: response.text ?? '', lines: response.lines };
}

async function sendRecognizeToOffscreen(
  input: { dataUrl: string; langs: string[] },
  requestId: string,
  signal: AbortSignal,
): Promise<{ ok?: boolean; text?: string; lines?: TessLineBox[]; error?: string } | undefined> {
  let lastError: unknown;
  for (let attempt = 0; attempt < 4; attempt++) {
    if (signal.aborted) throw new ProviderError('aborted', '已取消');
    try {
      return (await chrome.runtime.sendMessage({
        type: 'tesseract-recognize',
        requestId,
        dataUrl: input.dataUrl,
        langs: input.langs,
      })) as { ok?: boolean; text?: string; lines?: TessLineBox[]; error?: string } | undefined;
    } catch (e) {
      lastError = e;
      const message = e instanceof Error ? e.message : String(e);
      if (!/Receiving end does not exist|Could not establish connection/i.test(message) || attempt === 3) {
        throw e;
      }
      await new Promise((r) => setTimeout(r, 200 * (attempt + 1)));
    }
  }
  throw lastError;
}

/**
 * Direct Tesseract.js worker path. Used by Firefox event pages and by
 * the Chrome offscreen document (both expose Worker).
 */
export async function runVendoredCreateWorker(
  input: { dataUrl: string; langs: string[] },
  signal: AbortSignal,
): Promise<{ text: string; lines?: TessLineBox[] }> {
  if (typeof chrome === 'undefined' || !chrome.runtime?.getURL) {
    throw new ProviderError('config', 'Tesseract WASM 只能在扩展后台加载');
  }
  const lang = (input.langs.length > 0 ? input.langs : DEFAULT_TESS_LANGS).join('+');
  if (signal.aborted) throw new ProviderError('aborted', '已取消');
  return defaultPool.recognize(lang, input.dataUrl, signal);
}

export async function abortVendoredTesseract(): Promise<void> {
  await defaultPool.drop();
}
