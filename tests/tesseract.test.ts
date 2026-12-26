/**
 * tesseract-wasm two-step OCR (spec 4.0 §7.1, §12.1):
 * WASM stub fills text; translation is applied by the caller via translateTexts.
 */
import { describe, expect, it, vi } from 'vitest';
import { splitOcrText, TesseractEngine, TessWorkerPool } from '../src/ocr/tesseract';
import type { TessRecognizeFn } from '../src/ocr/tesseract';
import type { TranslationContext, TranslationProvider } from '../src/providers/provider';

const ctx: TranslationContext = {
  sourceLanguage: 'auto',
  targetLanguage: '简体中文',
  glossary: '',
};

const stub: TessRecognizeFn = async () => ({
  text: 'HELLO WORLD\n\n  \nSECOND LINE\n',
});

describe('splitOcrText', () => {
  it('drops empty fragments and trims lines', () => {
    expect(splitOcrText('HELLO WORLD\n\n  \nSECOND LINE\n')).toEqual(['HELLO WORLD', 'SECOND LINE']);
  });
});

describe('TesseractEngine', () => {
  it('can open an offscreen document when the runtime has createDocument but lacks hasDocument', async () => {
    const createDocument = vi.fn(async () => {});
    vi.stubGlobal('Worker', undefined);
    vi.stubGlobal('chrome', {
      offscreen: { createDocument, Reason: { WORKERS: 'WORKERS', BLOBS: 'BLOBS' } },
      runtime: { getURL: String, sendMessage: async () => ({ ok: true, text: 'OFFLINE' }) },
    });
    try {
      const response = await new TesseractEngine().recognize({ dataUrl: 'image' }, ctx, new AbortController().signal);
      expect(response.segments).toEqual([{ text: 'OFFLINE', translation: '' }]);
      expect(createDocument).toHaveBeenCalledTimes(1);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('cancels the same offscreen request on timeout exactly once and ignores a late abort', async () => {
    vi.useFakeTimers();
    try {
      const messages: { type: string; requestId: string }[] = [];
      vi.stubGlobal('Worker', undefined);
      vi.stubGlobal('chrome', {
        offscreen: { hasDocument: async () => true, createDocument: async () => {} },
        runtime: { getURL: String, sendMessage: async (message: typeof messages[number]) => {
          messages.push(message);
          if (message.type === 'tesseract-recognize') await new Promise(() => {});
        } },
      });
      const ac = new AbortController();
      const result = new TesseractEngine().recognize({ dataUrl: 'first' }, ctx, ac.signal);
      const rejected = expect(result).rejects.toMatchObject({ kind: 'invalid_response', message: expect.stringContaining('超时') });
      await vi.advanceTimersByTimeAsync(90_000);
      await rejected;
      const id = messages[0].requestId;
      expect(id).toBeTruthy();
      expect(messages[0]).toMatchObject({ type: 'tesseract-recognize' });
      expect(messages.slice(1)).toEqual([{ type: 'tesseract-abort', requestId: id }]);
      ac.abort();
      expect(messages).toHaveLength(2);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
      vi.unstubAllGlobals();
    }
  });

  it('fills text from the WASM stub and leaves translation empty', async () => {
    const engine = new TesseractEngine(stub);
    const result = await engine.recognize({ dataUrl: 'data:image/png;base64,AAA' }, ctx, new AbortController().signal);
    expect(engine.id).toBe('tesseract-wasm');
    expect(result.engine).toBe('tesseract-wasm');
    expect(result.segments).toEqual([
      { text: 'HELLO WORLD', translation: '' },
      { text: 'SECOND LINE', translation: '' },
    ]);
  });

  it('two-step: text is then translated through translateTexts', async () => {
    const engine = new TesseractEngine(stub);
    const ocr = await engine.recognize({ dataUrl: 'data:image/png;base64,AAA' }, ctx, new AbortController().signal);
    const provider: Pick<TranslationProvider, 'translateTexts'> = {
      async translateTexts(texts) {
        return texts.map((t) => (t === 'HELLO WORLD' ? '你好世界' : '第二行'));
      },
    };
    const translated = await provider.translateTexts(
      ocr.segments.map((s) => s.text),
      ctx,
      new AbortController().signal,
    );
    const segments = ocr.segments.map((s, i) => ({ text: s.text, translation: translated[i] ?? '' }));
    expect(segments).toEqual([
      { text: 'HELLO WORLD', translation: '你好世界' },
      { text: 'SECOND LINE', translation: '第二行' },
    ]);
  });
});

describe('TessWorkerPool (M-58)', () => {
  it('cancels even while initializing and disposes a late initialization without disturbing the next worker', async () => {
    const terminated: string[] = [];
    let release!: () => void;
    const pool = new TessWorkerPool(async lang => {
      if (lang === 'fra') await new Promise<void>(resolve => { release = resolve; });
      return {
        recognize: async () => ({ data: { text: lang } }),
        terminate: async () => { terminated.push(lang); },
      };
    });
    const first = new AbortController();
    const next = new AbortController();
    const pending = pool.recognize('fra', 'a', first.signal);
    await vi.waitFor(() => expect(release).toBeDefined());
    const second = pool.recognize('eng', 'b', next.signal);
    first.abort();
    await expect(pending).rejects.toMatchObject({ kind: 'aborted' });
    await expect(second).resolves.toMatchObject({ text: 'eng' });
    release();
    await vi.waitFor(() => expect(terminated).toEqual(['fra']));
    expect((await pool.recognize('eng', 'c', next.signal)).text).toBe('eng');
    expect(terminated).toEqual(['fra']);
  }, 1500);

  it('times out stalled initialization and releases the queue', async () => {
    vi.useFakeTimers();
    try {
      const pool = new TessWorkerPool(async lang => {
        if (lang === 'fra') await new Promise(() => {});
        return { recognize: async () => ({ data: { text: lang } }), terminate: async () => {} };
      });
      const ac = new AbortController();
      const first = pool.recognize('fra', 'a', ac.signal);
      const second = pool.recognize('eng', 'b', ac.signal);
      const failed = expect(first).rejects.toMatchObject({ message: expect.stringContaining('超时') });
      await vi.advanceTimersByTimeAsync(90_000);
      await failed;
      await expect(second).resolves.toMatchObject({ text: 'eng' });
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  }, 1500);

  it('settles only the aborted recognition and starts the next one on a healthy worker', async () => {
    const starts: string[] = [];
    let created = 0;
    const pool = new TessWorkerPool(async () => {
      const id = ++created;
      return {
        recognize: async data => {
          starts.push(id + ':' + data);
          if (data === 'A' || (id === 1 && data === 'B')) await new Promise(() => {});
          return { data: { text: data } };
        },
        terminate: async () => {},
      };
    });
    const a = new AbortController();
    const b = new AbortController();
    await pool.recognize('eng', 'warm', b.signal);
    const first = pool.recognize('eng', 'A', a.signal);
    const second = pool.recognize('eng', 'B', b.signal);
    await vi.waitFor(() => expect(starts).toContain('1:A'));
    a.abort();
    await expect(first).rejects.toMatchObject({ kind: 'aborted' });
    expect(starts).not.toContain('1:B');
    await expect(second).resolves.toMatchObject({ text: 'B' });
    expect(starts).toEqual(['1:warm', '1:A', '2:B']);
  });

  it('reuses one worker for the same language', async () => {
    let created = 0;
    let terminated = 0;
    const pool = new TessWorkerPool(async () => {
      created += 1;
      return {
        recognize: async () => ({ data: { text: 'HI', lines: [] } }),
        terminate: async () => {
          terminated += 1;
        },
      };
    });
    await pool.recognize('eng', 'data:image/png;base64,AA', new AbortController().signal);
    await pool.recognize('eng', 'data:image/png;base64,BB', new AbortController().signal);
    expect(created).toBe(1);
    expect(terminated).toBe(0);
  });

  it('aborts an in-flight recognize and does not return its text', async () => {
    let created = 0;
    const terminated: number[] = [];
    let release!: () => void;
    let started!: () => void;
    const startedAt = new Promise<void>((resolve) => {
      started = resolve;
    });
    const pool = new TessWorkerPool(async () => {
      const id = ++created;
      return {
      recognize: () => {
        if (id !== 1) return Promise.resolve({ data: { text: 'NEW' } });
        started();
        return new Promise<{ data: { text: string; lines: [] } }>((resolve) => {
          release = () => resolve({ data: { text: 'LATE', lines: [] } });
        });
      },
      terminate: async () => { terminated.push(id); },
    }; });
    const ac = new AbortController();
    const pending = pool.recognize('eng', 'data:image/png;base64,AA', ac.signal);
    await startedAt;
    ac.abort();
    await expect(pending).rejects.toMatchObject({ kind: 'aborted' });
    expect(terminated).toEqual([1]);
    const next = () => pool.recognize('eng', 'data:image/png;base64,AA', new AbortController().signal);
    expect((await next()).text).toBe('NEW');
    release();
    expect((await next()).text).toBe('NEW');
    expect(created).toBe(2);
    await pool.drop();
    expect(terminated).toEqual([1,2]);
  });

  it('requests v7 blocks and preserves paragraph/line order while ignoring invalid boxes', async () => {
    const bbox = { x0: 13, y0: 40, x1: 70, y1: 58 };
    const pool = new TessWorkerPool(async () => ({
      recognize: async (...args: unknown[]) => {
        expect(args[2]).toMatchObject({ blocks: true, text: true });
        return {data:{text:'A\nB',blocks:[{paragraphs:[
          {lines:[{text:'A ',bbox}]},{lines:[{text:' B',bbox:{...bbox,x1:10}}]},
        ]}]}};
      },
      terminate: async () => {},
    }));
    expect((await pool.recognize('eng','test',new AbortController().signal)).lines)
      .toEqual([{text:'A',bbox},{text:'B'}]);
  });
});
