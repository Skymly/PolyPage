import { afterEach, describe, expect, it, vi } from 'vitest';
import { defaultPrepareImage, decodeDataUrl } from '../src/ocr/imagePrep';

const sourceBytes = new Uint8Array([1, 2, 3, 4]).buffer;

function installBitmap(width: number, height: number) {
  const canvases: Array<{ width: number; height: number }> = [];
  const bitmap = { width, height, close: vi.fn() };
  const drawImage = vi.fn();
  const encode = vi.fn(async (_options: ImageEncodeOptions) =>
    new Blob([new Uint8Array([9, 8, 7])], { type: 'image/jpeg' }));
  vi.stubGlobal('createImageBitmap', vi.fn(async () => bitmap));
  vi.stubGlobal(
    'OffscreenCanvas',
    class {
      width: number;
      height: number;
      constructor(w: number, h: number) {
        this.width = w;
        this.height = h;
        canvases.push(this);
      }
      getContext() {
        return { drawImage };
      }
      convertToBlob(options: ImageEncodeOptions) {
        return encode(options);
      }
    },
  );
  return { canvases, bitmap, drawImage, encode };
}

function expectJpeg(fixture: ReturnType<typeof installBitmap>, dataUrl: string, width: number, height: number) {
  const { bitmap, drawImage, encode } = fixture;
  expect(drawImage).toHaveBeenCalledExactlyOnceWith(bitmap, 0, 0, width, height);
  expect(drawImage.mock.calls[0][0]).toBe(bitmap);
  expect(drawImage).toHaveBeenCalledBefore(bitmap.close);
  expect(drawImage).toHaveBeenCalledBefore(encode);
  expect(encode).toHaveBeenCalledExactlyOnceWith({ type: 'image/jpeg', quality: 0.9 });
  expect(decodeDataUrl(dataUrl)).toEqual({ mime: 'image/jpeg', buffer: new Uint8Array([9, 8, 7]).buffer });
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('defaultPrepareImage', () => {
  it('decodes a low-byte wide image before deciding whether to resize', async () => {
    const fixture = installBitmap(5400, 265);
    const prepared = await defaultPrepareImage(sourceBytes, 'image/png', 4096);

    expect(createImageBitmap).toHaveBeenCalledTimes(1);
    expect(fixture.canvases).toEqual([{ width: 4096, height: 201 }]);
    expectJpeg(fixture, prepared.dataUrl, 4096, 201);
    expect(prepared.scaleX).toBeCloseTo(5400 / 4096);
    expect(prepared.scaleY).toBeCloseTo(265 / 201);
    expect(prepared.dataUrl.startsWith('data:image/jpeg;base64,')).toBe(true);
  });

  it('keeps an in-limit PNG after checking its actual dimensions', async () => {
    const { canvases } = installBitmap(800, 600);
    const prepared = await defaultPrepareImage(sourceBytes, 'image/png', 4096);

    expect(createImageBitmap).toHaveBeenCalledTimes(1);
    expect(canvases).toHaveLength(0);
    expect(decodeDataUrl(prepared.dataUrl).buffer).toEqual(sourceBytes);
    expect(prepared.scaleX).toBe(1);
    expect(prepared.scaleY).toBe(1);
  });

  it('normalizes a browser-decodable AVIF for the local OCR engine', async () => {
    const fixture = installBitmap(360, 80);
    const prepared = await defaultPrepareImage(sourceBytes, 'image/avif', 4096);

    expect(fixture.canvases).toEqual([{ width: 360, height: 80 }]);
    expectJpeg(fixture, prepared.dataUrl, 360, 80);
    expect(prepared.dataUrl.startsWith('data:image/jpeg;base64,')).toBe(true);
    expect(prepared.scaleX).toBe(1);
    expect(prepared.scaleY).toBe(1);
  });
});
