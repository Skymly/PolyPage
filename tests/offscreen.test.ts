import { afterEach, describe, expect, it, vi } from 'vitest';

const runVendoredCreateWorker = vi.hoisted(() => vi.fn());

vi.mock('../src/ocr/tesseract', () => ({ runVendoredCreateWorker }));

afterEach(() => {
  vi.unstubAllGlobals();
  vi.resetModules();
  runVendoredCreateWorker.mockReset();
});

describe('offscreen OCR queue', () => {
  it('cancels only the requested task and lets a queued task finish', async () => {
    let listener!: (
      message: unknown,
      sender: unknown,
      sendResponse: (response: unknown) => void,
    ) => unknown;
    vi.stubGlobal('chrome', {
      runtime: {
        onMessage: {
          addListener(fn: typeof listener) {
            listener = fn;
          },
        },
      },
    });
    await import('../src/offscreen/main');

    let firstStarted!: () => void;
    const firstStartedAt = new Promise<void>((resolve) => {
      firstStarted = resolve;
    });
    runVendoredCreateWorker.mockImplementation(
      ({ dataUrl }: { dataUrl: string }, signal: AbortSignal) =>
        dataUrl === 'first'
          ? new Promise((_resolve, reject) => {
              firstStarted();
              signal.addEventListener('abort', () => reject(new Error('已取消')), { once: true });
            })
          : Promise.resolve({ text: 'SECOND' }),
    );
    const send = (message: unknown): Promise<unknown> =>
      new Promise((resolve) => {
        listener(message, {}, resolve);
      });

    const first = send({ type: 'tesseract-recognize', requestId: 'r1', dataUrl: 'first', langs: ['eng'] });
    await firstStartedAt;
    const second = send({ type: 'tesseract-recognize', requestId: 'r2', dataUrl: 'second', langs: ['eng'] });
    listener({ type: 'tesseract-abort', requestId: 'r1' }, {}, () => undefined);

    await expect(first).resolves.toEqual({ ok: false, error: '已取消' });
    await expect(second).resolves.toEqual({ ok: true, text: 'SECOND', lines: undefined });
    expect(runVendoredCreateWorker).toHaveBeenCalledTimes(2);
  });
});
