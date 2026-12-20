// @vitest-environment happy-dom
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { INLINE_SRC_CLASS } from '../src/shared/constants';
import { PageTranslator } from '../src/content/translator';
import type { TranslateItemsFn } from '../src/content/runtimeTranslate';
import type { EffectiveRule } from '../src/shared/types';

const A = 'The first paragraph is long enough to be translated as its own unit.';
const B = 'The second paragraph is also long enough to be translated on its own.';

type FakeIO = {
  observed: Set<Element>;
  trigger: (el: Element, isIntersecting: boolean) => void;
};

let lastIO: FakeIO | null = null;

beforeEach(() => {
  HTMLElement.prototype.checkVisibility = () => true;
  document.body.innerHTML = '';
  lastIO = null;
  class FakeIntersectionObserver {
    observed = new Set<Element>();
    private readonly cb: IntersectionObserverCallback;
    constructor(cb: IntersectionObserverCallback) {
      this.cb = cb;
      lastIO = this;
    }
    observe(el: Element): void {
      this.observed.add(el);
    }
    unobserve(el: Element): void {
      this.observed.delete(el);
    }
    disconnect(): void {
      this.observed.clear();
    }
    takeRecords(): IntersectionObserverEntry[] {
      return [];
    }
    trigger(el: Element, isIntersecting: boolean): void {
      this.cb(
        [
          {
            target: el,
            isIntersecting,
            intersectionRatio: isIntersecting ? 1 : 0,
            time: 0,
            boundingClientRect: el.getBoundingClientRect(),
            intersectionRect: el.getBoundingClientRect(),
            rootBounds: null,
            isVisible: isIntersecting,
          } as IntersectionObserverEntry,
        ],
        this as unknown as IntersectionObserver,
      );
    }
  }
  globalThis.IntersectionObserver = FakeIntersectionObserver as unknown as typeof IntersectionObserver;
});

describe('viewport IntersectionObserver (M-83)', () => {
  it('unobserves an entry after it first becomes visible', async () => {
    document.body.innerHTML = `<article><p id="p1">${A}</p><p id="p2">${B}</p></article>`;
    const translateItems: TranslateItemsFn = async (items) => ({
      results: Object.fromEntries(items.map((item) => [item.key, `译:${item.text}`])),
      errors: {},
    });
    const translator = new PageTranslator({ translateItems });
    translator.configure({ minTextLength: 8, viewportBudget: 1 });
    const running = translator.translate('bilingual');
    const p1 = document.getElementById('p1') as HTMLElement;
    expect(lastIO).not.toBeNull();
    expect(lastIO!.observed.has(p1)).toBe(true);
    lastIO!.trigger(p1, true);
    await running;
    expect(lastIO!.observed.has(p1)).toBe(false);
  });

  it('observes pre-scanned entries when a site rule forces viewport mode', async () => {
    document.body.innerHTML = `<article><p id="p1">${A}</p><p id="p2">${B}</p></article>`;
    const calls: string[][] = [];
    const translateItems: TranslateItemsFn = async (items) => {
      calls.push(items.map((item) => item.text));
      return {
        results: Object.fromEntries(items.map((item) => [item.key, `译:${item.text}`])),
        errors: {},
      };
    };
    const translator = new PageTranslator({ translateItems });
    translator.configure({
      minTextLength: 8,
      rule: {
        includeSelectors: [],
        excludeSelectors: [],
        minTextLength: null,
        defaultMode: null,
        viewportOnly: true,
        subtitleSelectors: [],
      } satisfies EffectiveRule,
    });
    translator.scan();
    await translator.translate('bilingual');
    expect(calls).toHaveLength(0);
    expect(lastIO?.observed.has(document.getElementById('p1')!)).toBe(true);

    lastIO!.trigger(document.getElementById('p1')!, true);
    await vi.waitFor(() => expect(calls).toHaveLength(1));
    expect(calls[0]).toEqual([A]);
  });

  it('gates inline segments and degraded paragraphs by the same viewport state', async () => {
    document.body.innerHTML = `<article><p id="p1">${A}</p><p id="p2">${B}</p></article>`;
    const calls: string[][] = [];
    const translateItems: TranslateItemsFn = async (items) => {
      calls.push(items.map((item) => item.text));
      return {
        results: Object.fromEntries(items.map((item) => [item.key, `译:${item.text}`])),
        errors: {},
      };
    };
    const translator = new PageTranslator({ translateItems });
    translator.configure({
      minTextLength: 8,
      inlineBudget: 1,
      rule: {
        includeSelectors: [],
        excludeSelectors: [],
        minTextLength: null,
        defaultMode: null,
        viewportOnly: true,
        subtitleSelectors: [],
      } satisfies EffectiveRule,
    });

    await translator.translate('inline');
    expect(calls).toHaveLength(0);
    lastIO!.trigger(document.getElementById('p1')!, true);
    await vi.waitFor(() => expect(calls).toHaveLength(1));
    expect(calls[0]).toEqual([A]);
    lastIO!.trigger(document.getElementById('p2')!, true);
    await vi.waitFor(() => expect(calls).toEqual([[A], [B]]));
  });

  it('only submits visible entries across the 50 segment limit in a 51 paragraph page', async () => {
    const sources = Array.from({ length: 51 }, (_, i) => `Paragraph number ${i} with distinct text.`);
    document.body.innerHTML = sources.map(text => `<p>${text}</p>`).join('');
    const paragraphs = document.querySelectorAll('p');
    const requests: string[] = [];
    const translator = new PageTranslator({ translateItems: async items => {
      requests.push(...items.map(item => item.text));
      return { results: Object.fromEntries(items.map(item => [item.key, '译:' + item.text])), errors: {} };
    } });
    translator.configure({ inlineBudget: 50, viewportBudget: 50 });
    translator.scan();
    await translator.translate('inline');
    expect(lastIO!.observed.size).toBe(51);
    expect(document.querySelectorAll('.wt-inline-dst')).toHaveLength(50);
    expect(paragraphs[50].nextElementSibling?.classList.contains('wt-bilingual-block')).toBe(true);
    expect(requests).toEqual([]);
    for (const i of [0, 50, 37]) {
      lastIO!.trigger(paragraphs[i], true);
      await vi.waitFor(() => expect(requests.at(-1)).toBe(sources[i]));
    }
    expect(requests).toEqual([sources[0], sources[50], sources[37]]);
    translator.restore();
    expect(lastIO!.observed.size).toBe(0);
  });

  it('resets old viewport observers on restore and ignores their late callback', async () => {
    document.body.innerHTML = `<article><p id="p1">${A}</p></article>`;
    let calls = 0;
    const translateItems: TranslateItemsFn = async (items) => {
      calls++;
      return {
        results: Object.fromEntries(items.map((item) => [item.key, `译:${item.text}`])),
        errors: {},
      };
    };
    const translator = new PageTranslator({ translateItems });
    translator.configure({
      minTextLength: 8,
      rule: {
        includeSelectors: [],
        excludeSelectors: [],
        minTextLength: null,
        defaultMode: null,
        viewportOnly: true,
        subtitleSelectors: [],
      } satisfies EffectiveRule,
    });
    await translator.translate('bilingual');
    const oldObserver = lastIO!;
    translator.restore();
    expect(oldObserver.observed.size).toBe(0);
    oldObserver.trigger(document.getElementById('p1')!, true);
    await Promise.resolve();
    expect(calls).toBe(0);

    document.getElementById('p1')!.classList.add('skipped');
    document.querySelector('article')!.insertAdjacentHTML('beforeend', `<p id="p2">${B}</p>`);
    translator.configure({ rule: {
      includeSelectors: [], excludeSelectors: ['.skipped'], minTextLength: null,
      defaultMode: null, viewportOnly: true, subtitleSelectors: [],
    } });
    await translator.translate('bilingual');
    expect(lastIO).not.toBe(oldObserver);
    expect(lastIO!.observed.has(document.getElementById('p1')!)).toBe(false);
    oldObserver.trigger(document.getElementById('p2')!, true);
    expect(calls).toBe(0);
    lastIO!.trigger(document.getElementById('p2')!, true);
    await vi.waitFor(() => expect(calls).toBe(1));
  });

  it('keeps the inline budget global across incremental scans and reuses freed slots', async () => {
    const paragraphs = Array.from(
      { length: 10 },
      (_, index) => `<p id="p${index}">Paragraph ${index} has enough source text.</p>`,
    ).join('');
    document.body.innerHTML = `<article>${paragraphs}</article>`;
    const requests: Array<Array<{ key: string; text: string }>> = [];
    const translateItems: TranslateItemsFn = async (items) => {
      requests.push(items.map(({ key, text }) => ({ key, text })));
      return {
        results: Object.fromEntries(items.map((item) => [item.key, `译:${item.text}`])),
        errors: {},
      };
    };
    const translator = new PageTranslator({ translateItems });
    translator.configure({ minTextLength: 8, inlineBudget: 10 });
    await translator.translate('inline');

    const extra = document.createElement('p');
    extra.id = 'p10';
    extra.textContent = 'Paragraph 10 has enough source text.';
    document.querySelector('article')!.appendChild(extra);
    translator.rescan();
    await vi.waitFor(() => {
      expect(requests.some((batch) => batch.some((item) => item.key === extra.getAttribute('data-wt-id')))).toBe(true);
    });
    expect(extra.querySelector(`.${INLINE_SRC_CLASS}`)).toBeNull();

    document.getElementById('p0')!.remove();
    translator.rescan();
    await vi.waitFor(() => {
      expect(extra.querySelector(`.${INLINE_SRC_CLASS}`)).not.toBeNull();
    });
  });
});
