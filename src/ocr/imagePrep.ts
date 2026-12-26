/**
 * Image fetch / data-URL decode / downsample for OCR 往返.
 * Production uses OffscreenCanvas; tests inject stubs and never enter here.
 */
import { IMAGE_FETCH_TIMEOUT_MS, IMAGE_MAX_BYTES } from '../shared/constants';
import { computeDownsample, needsDownsample } from '../shared/imageUtils';

function mergeAbortTimeout(signal: AbortSignal, ms: number): AbortSignal {
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), ms);
  const onAbort = (): void => {
    clearTimeout(timer);
    ac.abort();
  };
  if (signal.aborted) {
    clearTimeout(timer);
    ac.abort();
    return ac.signal;
  }
  signal.addEventListener('abort', onAbort, { once: true });
  ac.signal.addEventListener(
    'abort',
    () => {
      clearTimeout(timer);
      signal.removeEventListener('abort', onAbort);
    },
    { once: true },
  );
  return ac.signal;
}

export function bytesToDataUrl(bytes: Uint8Array, mime: string): string {
  let binary = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return `data:${mime};base64,${btoa(binary)}`;
}

export function decodeDataUrl(url: string): { buffer: ArrayBuffer; mime: string } {
  const match = /^data:([^,]*),(.*)$/is.exec(url);
  if (!match) throw new Error('图片 Data URL 格式无效');
  const metadata = match[1].split(';');
  const mime = metadata[0].trim().toLowerCase() || 'image/png';
  const base64 = metadata.at(-1)?.trim().toLowerCase() === 'base64';
  const oversized = `图片超过大小上限（${IMAGE_MAX_BYTES} 字节）`;
  if (/%(?![0-9a-f]{2})/i.test(match[2])) throw new Error('图片 Data URL 百分号编码无效');
  // Decode percent escapes as individual bytes: a PNG is not UTF-8 text.
  const payload = match[2].replace(/[^\x00-\x7f]+/g, s => encodeURIComponent(s))
    .replace(/%([0-9a-f]{2})/gi, (_, hex: string) => String.fromCharCode(Number.parseInt(hex, 16)));
  let binary = payload;
  if (base64) {
    const encoded = payload.replace(/[\t\n\f\r ]/g, '');
    if (encoded.length > 4 * Math.ceil(IMAGE_MAX_BYTES / 3)) throw new Error(oversized);
    try { binary = atob(encoded); } catch { throw new Error('图片 Data URL Base64 编码无效'); }
  }
  if (!binary.length) throw new Error('图片内容为空');
  if (binary.length > IMAGE_MAX_BYTES) throw new Error(oversized);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return { buffer: bytes.buffer, mime };
}

export async function sha256Hex(bytes: ArrayBuffer): Promise<string | null> {
  try {
    const digest = await crypto.subtle.digest('SHA-256', bytes);
    return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
  } catch {
    return null;
  }
}

export async function defaultFetchImage(
  url: string,
  signal: AbortSignal,
): Promise<{ buffer: ArrayBuffer; mime: string }> {
  if (/^data:/i.test(url)) return decodeDataUrl(url);
  const res = await fetch(url, { signal: mergeAbortTimeout(signal, IMAGE_FETCH_TIMEOUT_MS), credentials: 'omit' });
  if (!res.ok) throw new Error(`图片下载失败（HTTP ${res.status}）`);
  const declared = Number(res.headers.get('content-length'));
  if (Number.isFinite(declared) && declared > IMAGE_MAX_BYTES) {
    throw new Error(`图片超过大小上限（${IMAGE_MAX_BYTES} 字节）`);
  }
  const buffer = await res.arrayBuffer();
  if (buffer.byteLength === 0) throw new Error('图片内容为空');
  if (buffer.byteLength > IMAGE_MAX_BYTES) {
    throw new Error(`图片超过大小上限（${IMAGE_MAX_BYTES} 字节）`);
  }
  return { buffer, mime: res.headers.get('content-type')?.split(';')[0]?.trim() || 'image/png' };
}

export interface PreparedImage {
  dataUrl: string;
  /** Scale OCR coordinates from the prepared image back to the source image. */
  scaleX: number;
  scaleY: number;
}

function canPassThroughToTesseract(mime: string): boolean {
  const normalized = mime.toLowerCase().split(';')[0].trim();
  return normalized === 'image/png' || normalized === 'image/jpeg' || normalized === 'image/jpg';
}

export async function defaultPrepareImage(
  buffer: ArrayBuffer,
  mime: string,
  maxEdgePx: number,
): Promise<PreparedImage> {
  const bytes = new Uint8Array(buffer);
  let bitmap: ImageBitmap;
  try {
    bitmap = await createImageBitmap(new Blob([buffer], { type: mime }));
  } catch {
    // Keep the original bytes so the OCR engine can report a useful decode
    // error. The fallback is also needed in non-browser test environments.
    return { dataUrl: bytesToDataUrl(bytes, mime), scaleX: 1, scaleY: 1 };
  }
  const needsResize = needsDownsample(
    bitmap.width,
    bitmap.height,
    buffer.byteLength,
    maxEdgePx,
    IMAGE_MAX_BYTES,
  );
  if (!needsResize && canPassThroughToTesseract(mime)) {
    bitmap.close();
    return { dataUrl: bytesToDataUrl(bytes, mime), scaleX: 1, scaleY: 1 };
  }
  const target = needsResize
    ? computeDownsample(bitmap.width, bitmap.height, maxEdgePx)
    : { width: bitmap.width, height: bitmap.height, scale: 1 };
  const sourceWidth = bitmap.width;
  const sourceHeight = bitmap.height;
  const canvas = new OffscreenCanvas(target.width, target.height);
  const ctx = canvas.getContext('2d');
  if (!ctx) {
    bitmap.close();
    return { dataUrl: bytesToDataUrl(bytes, mime), scaleX: 1, scaleY: 1 };
  }
  ctx.drawImage(bitmap, 0, 0, target.width, target.height);
  bitmap.close();
  const blob = await canvas.convertToBlob(
    needsResize || !canPassThroughToTesseract(mime)
      ? { type: 'image/jpeg', quality: 0.9 }
      : { type: 'image/png' },
  );
  const out = new Uint8Array(await blob.arrayBuffer());
  if (out.byteLength === 0) throw new Error('图片转换结果为空');
  if (out.byteLength > IMAGE_MAX_BYTES) {
    throw new Error(`图片转换后超过大小上限（${IMAGE_MAX_BYTES} 字节）`);
  }
  return {
    dataUrl: bytesToDataUrl(out, 'image/jpeg'),
    scaleX: sourceWidth / target.width,
    scaleY: sourceHeight / target.height,
  };
}

export async function defaultPrepareDataUrl(
  buffer: ArrayBuffer,
  mime: string,
  maxEdgePx: number,
): Promise<string> {
  return (await defaultPrepareImage(buffer, mime, maxEdgePx)).dataUrl;
}
