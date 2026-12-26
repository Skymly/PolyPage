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
    const send = (message: unknown): Promise<unknown> => {
      let reply!: (response: unknown) => void;
      const response = new Promise(resolve => { reply = resolve; });
      expect(listener(message, {}, reply), 'keep the async response channel open').toBe(true);
      return response;
    };

    const first = send({ type: 'tesseract-recognize', requestId: 'r1', dataUrl: 'first', langs: ['eng'] });
    await firstStartedAt;
    const second = send({ type: 'tesseract-recognize', requestId: 'r2', dataUrl: 'second', langs: ['eng'] });
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(runVendoredCreateWorker).toHaveBeenCalledTimes(1);
    expect(runVendoredCreateWorker.mock.calls[0][0].dataUrl).toBe('first');
    listener({ type: 'tesseract-abort', requestId: 'r1' }, {}, () => undefined);

    await expect(first).resolves.toEqual({ ok: false, error: '已取消' });
    await expect(second).resolves.toEqual({ ok: true, text: 'SECOND', lines: undefined });
    expect(runVendoredCreateWorker).toHaveBeenCalledTimes(2);
    expect(runVendoredCreateWorker.mock.calls[1][0].dataUrl).toBe('second');
  });
});
