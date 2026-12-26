/** Missing capabilities are compatible with older gateways. An explicitly
 * empty or malformed list must not grant access to an arbitrary container. */
export function asrInputFormats(raw: unknown): string[] | undefined {
  if (raw == null) return undefined;
  if (!Array.isArray(raw)) return [];
  return [...new Set(raw.filter((s): s is string =>
    typeof s === 'string' && ['flac', 'mp3', 'ogg', 'wav', 'webm', 'mp4'].includes(s)))];
}

const containers = new Map([
  ['audio/webm', 'webm'], ['audio/mp4', 'mp4'], ['audio/mpeg', 'mp3'],
  ['audio/ogg', 'ogg'], ['audio/wav', 'wav'], ['audio/x-wav', 'wav'], ['audio/flac', 'flac'],
]);

export const ASR_FORMAT_ERROR = '当前网关不支持此录音格式，请配置支持 WebM 或 MP4 的转写后端。';

export function acceptsAudio(mime: string, raw: unknown): boolean {
  const formats = asrInputFormats(raw);
  const format = containers.get(mime.split(';', 1)[0].trim().toLowerCase());
  return !formats || (!!format && formats.includes(format));
}
