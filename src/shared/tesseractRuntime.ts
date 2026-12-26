/**
 * Whether this global can run tesseract.js createWorker (M-02).
 *
 * Chrome MV3 service workers have no Worker. Firefox event pages do.
 * Chrome can fall back to an offscreen document.
 */

export type TesseractRuntimeMode = 'worker' | 'offscreen' | 'unavailable';

export function resolveTesseractRuntime(hasWorker: boolean, hasOffscreen: boolean): TesseractRuntimeMode {
  if (hasWorker) return 'worker';
  if (hasOffscreen) return 'offscreen';
  return 'unavailable';
}

export function tesseractRuntimeAvailable(): boolean {
  return resolveTesseractRuntime(
    typeof Worker === 'function',
    typeof chrome !== 'undefined' && typeof chrome.offscreen?.createDocument === 'function',
  ) !== 'unavailable';
}

export function computeOcrAvailable(
  enabled: boolean,
  engine: 'tesseract-wasm' | 'llm-vision',
  vision: boolean,
  tessRuntime: boolean,
): boolean {
  if (!enabled) return false;
  if (engine === 'tesseract-wasm') return tessRuntime;
  return vision;
}

export function ocrUnavailableReason(
  enabled: boolean,
  engine: 'tesseract-wasm' | 'llm-vision',
  vision: boolean,
  tessRuntime: boolean,
): string | null {
  if (!enabled) return '图片识别已在设置中关闭。';
  if (engine === 'tesseract-wasm') {
    return tessRuntime ? null : '当前环境无法运行本地识别。';
  }
  return vision ? null : '当前翻译服务不支持视觉识别。';
}

/** Context-menu projection (M-36). Must match hover `ocrAvailable`, not vision-only. */
export function imageContextMenuState(
  imageEnabled: boolean,
  engine: 'tesseract-wasm' | 'llm-vision',
  vision: boolean,
  tessRuntime: boolean,
): { create: false } | { create: true; enabled: boolean; title: string } {
  if (!imageEnabled) return { create: false };
  const enabled = computeOcrAvailable(true, engine, vision, tessRuntime);
  const title = enabled
    ? '翻译图片文字 (PolyPage)'
    : engine === 'tesseract-wasm'
      ? '翻译图片文字（当前环境无法运行本地识别）'
      : '翻译图片文字（当前服务不支持视觉）';
  return { create: true, enabled, title };
}

/** Vendored tesseract.esm.min.js is a CJS wrap that only `export default`. */
export function resolveCreateWorker(mod: unknown): (typeof import('tesseract.js'))['createWorker'] {
  const rec = mod && typeof mod === 'object' ? (mod as Record<string, unknown>) : {};
  const nested =
    rec.default && typeof rec.default === 'object' ? (rec.default as Record<string, unknown>) : rec;
  const createWorker = nested.createWorker ?? rec.createWorker;
  if (typeof createWorker !== 'function') {
    throw new Error('Tesseract WASM 模块缺少 createWorker');
  }
  return createWorker as (typeof import('tesseract.js'))['createWorker'];
}
