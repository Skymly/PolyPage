// @vitest-environment happy-dom
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { PageTranslator } from '../src/content/translator';
import type { TranslateItemsFn } from '../src/content/runtimeTranslate';
import type { TranslateResults } from '../src/shared/types';

beforeEach(() => {
  HTMLElement.prototype.checkVisibility = () => true;
  document.body.innerHTML = '';
});

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

describe('modeEpoch (M-27)', () => {
  it('setMode stops the previous fetchTranslations from sending later chunks', async () => {
    const paras = Array.from(
      { length: 9 },
      (_, i) => `Paragraph number ${i} needs enough characters to translate.`,
    );
    document.body.innerHTML = `<article id="root">${paras.map((t, i) => `<p id="p${i}">${t}</p>`).join('')}</article>`;

    const first = deferred();
    let calls = 0;
    const sent: string[][] = [];
    const translateItems: TranslateItemsFn = async (items) => {
      calls++;
      sent.push(items.map(item => item.text));
      const label = calls === 1 ? 'old:' : 'new:';
      if (calls === 1) await first.promise;
      return {
        results: Object.fromEntries(items.map(item => [item.key, label + item.text])),
        errors: {},
      };
    };
    const translator = new PageTranslator({ translateItems });
    translator.configure({ minTextLength: 8 });

    const running = translator.translate('bilingual');
    await vi.waitFor(() => {
      expect(calls).toBe(1);
    });

    await translator.setMode('translated');
    const current = () => [...document.querySelectorAll('p')].map(el => el.textContent);
    expect(sent).toEqual([paras.slice(0, 8), paras.slice(0, 8), paras.slice(8)]);
    expect(current()).toEqual(paras.map(t => 'new:' + t));
    first.resolve();
    await running;
    expect(calls).toBe(3);
    expect(current()).toEqual(paras.map(t => 'new:' + t));
    expect(translator.state()).toMatchObject({ translated: 9, pending: 0, failed: 0 });
  });

  it.each(['old-first', 'new-first'])('reclaims pending nodes when translate is started twice: %s', async order => {
    document.body.innerHTML = '<p id="p">A paragraph that must finish once.</p>';
    const pending: Array<() => void> = [];
    let calls = 0;
    const translateItems: TranslateItemsFn = async (items) => {
      calls++;
      const label = calls === 1 ? 'obsolete' : 'current';
      return new Promise<TranslateResults>((resolve) => {
        pending.push(() =>
          resolve({
            results: Object.fromEntries(items.map((item) => [item.key, `${label}:${item.text}`])),
            errors: {},
          }),
        );
      });
    };
    const translator = new PageTranslator({ translateItems });
    translator.configure({ minTextLength: 8 });

    const first = translator.translate('bilingual');
    await vi.waitFor(() => expect(calls).toBe(1));
    const second = translator.translate('bilingual');
    await vi.waitFor(() => expect(calls).toBe(2));

    for (const i of order === 'old-first' ? [0, 1] : [1, 0]) {
      pending[i]();
      await [first, second][i];
      expect(document.body.textContent).not.toContain('obsolete:');
    }

    expect(document.body.textContent).toContain('current:');
    expect(translator.state()).toMatchObject({ translated: 1, pending: 0, failed: 0 });
  });
});
