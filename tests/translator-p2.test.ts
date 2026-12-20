// @vitest-environment happy-dom
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { PageTranslator } from '../src/content/translator';
import type { TranslateItemsFn } from '../src/content/runtimeTranslate';
import type { TranslateResults } from '../src/shared/types';

beforeEach(() => {
  HTMLElement.prototype.checkVisibility = () => true;
  document.body.innerHTML = '';
});

function tooltipText(): string {
  const hosts = Array.from(document.querySelectorAll('.wt-tooltip-host'));
  return hosts.at(-1)?.shadowRoot?.querySelector('.wt-tooltip')?.textContent ?? '';
}

describe('translator source revisions and tooltip modes', () => {
  it.each(['bilingual', 'translated', 'inline'] as const)(
    'drops an old %s response even before the 800ms rescan detects the new source', async mode => {
      const a = 'First visible paragraph for this slot.';
      const b = 'Second visible paragraph for the same slot.';
      document.body.innerHTML = `<p>${a}</p>`;
      const pending: Array<() => void> = [];
      const translator = new PageTranslator({
        translateItems: items => new Promise(resolve => pending.push(() => resolve({
          results: { [items[0].key]: `译:${items[0].text}` }, errors: {},
        }))),
      });
      const first = translator.translate(mode);
      await vi.waitFor(() => expect(pending).toHaveLength(1));
      document.querySelector('p')!.textContent = b;
      pending[0]();
      await first;
      expect(document.body.textContent).not.toContain(`译:${a}`);
      expect(document.querySelector('p')!.textContent).toBe(b);
      expect(translator.collectExport().entries[0]?.translated).toBeNull();
      translator.rescan();
      await vi.waitFor(() => expect(pending).toHaveLength(2));
      pending[1]();
      await vi.waitFor(() => expect(translator.state()).toMatchObject({ translated: 1, pending: 0 }));
      expect(document.body.textContent).toContain(`译:${b}`);
      translator.restore();
      expect(document.querySelector('p')!.textContent).toBe(b);
    },
  );

  it('updates the reported provider after a viewport-only hover and clears it on direct success',async()=>{
    document.body.innerHTML='<p>First long text away from view.</p><p>Second long text away from view.</p>';
    const send:TranslateItemsFn=async(items,options)=>{
      expect(options?.onDelta).toBeTypeOf('function');
      return {results:{[items[0].key]:'显示译文'}, errors:{},
        ...(items[0].text.startsWith('First') ? {actualProviderName:'Backup'} : {})};
    };
    const translator=new PageTranslator({translateItems:send});
    translator.configure({streamingAvailable:true,rule:{
      viewportOnly:true,includeSelectors:[],excludeSelectors:[],subtitleSelectors:[],minTextLength:null,defaultMode:null,
    }});
    translator.init();
    await translator.translate('original_hover_translated');
    for (const [i,el] of Array.from(document.querySelectorAll('p')).entries()) {
      el.dispatchEvent(new MouseEvent('mouseover',{bubbles:true}));
      await vi.waitFor(()=>expect(translator.state().translated).toBe(i+1));
      expect(tooltipText()).toBe('显示译文');
      expect(translator.state().actualProvider).toBe(i===0?'Backup':null);
    }
    translator.restore();
  });
  it.each(['old-first', 'new-first'])('ignores an old response after a node is recycled: %s', async order => {
    const firstText = 'First source paragraph is long enough.';
    const secondText = 'Second source paragraph is long enough.';
    document.body.innerHTML = `<p id="p">${firstText}</p>`;
    const pending: Array<{
      items: Array<{ key: string; text: string }>;
      resolve: (result: TranslateResults) => void;
    }> = [];
    const translateItems: TranslateItemsFn = async (items) =>
      new Promise<TranslateResults>((resolve) => {
        pending.push({
          items: items.map(({ key, text }) => ({ key, text })),
          resolve,
        });
      });
    const translator = new PageTranslator({ translateItems });
    translator.configure({ minTextLength: 8 });

    const initial = translator.translate('bilingual');
    await vi.waitFor(() => expect(pending).toHaveLength(1));
    document.getElementById('p')!.textContent = secondText;
    translator.detectRecycledNodes();
    await vi.waitFor(() => expect(pending).toHaveLength(2));

    for (const i of order === 'old-first' ? [0, 1] : [1, 0]) {
      const item = pending[i].items[0];
      expect(item.text).toBe([firstText, secondText][i]);
      pending[i].resolve({ results: { [item.key]: `译:${item.text}` }, errors: {} });
      if (i === 0) await initial;
      else await vi.waitFor(() => expect(translator.state().translated).toBe(1));
      expect(document.body.textContent).not.toContain(`译:${firstText}`);
    }
    await vi.waitFor(() => expect(translator.state()).toMatchObject({ translated: 1, pending: 0 }));
    expect(document.body.textContent).toContain(`译:${secondText}`);
    await initial;
  });

  it('does not start old inline segment work after degraded work is restored', async () => {
    const article = document.createElement('article');
    const degraded = document.createElement('p');
    degraded.append('Outer source text is long enough.');
    const nestedList = document.createElement('ul');
    nestedList.textContent = 'Nested source text is long enough.';
    degraded.appendChild(nestedList);
    const segmented = document.createElement('p');
    segmented.textContent = 'Second source text is long enough.';
    article.append(degraded, segmented);
    document.body.appendChild(article);

    const requests: Array<Array<{ key: string; text: string }>> = [];
    let releaseFirst!: (result: TranslateResults) => void;
    const translateItems: TranslateItemsFn = async (items) => {
      requests.push(items.map(({ key, text }) => ({ key, text })));
      if (requests.length === 1) {
        return new Promise<TranslateResults>((resolve) => {
          releaseFirst = resolve;
        });
      }
      return {
        results: Object.fromEntries(items.map((item) => [item.key, `译:${item.text}`])),
        errors: {},
      };
    };
    const translator = new PageTranslator({ translateItems });
    translator.configure({ minTextLength: 8, inlineBudget: 1 });
    const firstRun = translator.translate('inline');
    await vi.waitFor(() => expect(requests).toHaveLength(1));

    translator.restore();
    releaseFirst({ results: {}, errors: {} });
    await firstRun;
    expect(requests.flat().some((item) => item.key.includes(':s'))).toBe(false);
    expect(document.querySelector('.wt-inline-dst,.wt-inline-src,.wt-bilingual-block,[data-wt-id]')).toBeNull();

    await translator.translate('inline');
    expect(requests.flat().some((item) => item.key.includes(':s'))).toBe(true);
    expect(translator.state()).toMatchObject({ translated: 2, pending: 0, failed: 0 });
  });

  it('keeps the original tooltip in original-on-hover mode after translation completes', async () => {
    const source = 'Tooltip source paragraph is long enough.';
    document.body.innerHTML = `<p id="p">${source}</p>`;
    let release!: (result: TranslateResults) => void;
    const translateItems: TranslateItemsFn = async () =>
      new Promise<TranslateResults>((resolve) => {
        release = resolve;
      });
    const translator = new PageTranslator({ translateItems });
    translator.configure({ minTextLength: 8 });
    translator.init();
    const running = translator.translate('translated_hover_original');
    await vi.waitFor(() => expect(release).toBeTypeOf('function'));
    const p = document.getElementById('p')!;
    p.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }));
    expect(tooltipText()).toBe(source);

    release({ results: { [p.getAttribute('data-wt-id')!]: 'Translated tooltip text.' }, errors: {} });
    await running;
    expect(tooltipText()).toBe(source);
    window.dispatchEvent(new Event('resize'));
    expect(tooltipText()).toBe('');
    p.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }));
    expect(tooltipText()).toBe(source);
    translator.restore();
  });

  it('refreshes the translated tooltip in translated-on-hover mode', async () => {
    const source = 'Tooltip source paragraph is long enough.';
    document.body.innerHTML = `<p id="p">${source}</p>`;
    let release!: (result: TranslateResults) => void;
    const translateItems: TranslateItemsFn = async () =>
      new Promise<TranslateResults>((resolve) => {
        release = resolve;
      });
    const translator = new PageTranslator({ translateItems });
    translator.configure({ minTextLength: 8 });
    translator.init();
    const running = translator.translate('original_hover_translated');
    await vi.waitFor(() => expect(release).toBeTypeOf('function'));
    const p = document.getElementById('p')!;
    p.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }));
    expect(tooltipText()).toBe('翻译中…');

    release({ results: { [p.getAttribute('data-wt-id')!]: 'Translated tooltip text.' }, errors: {} });
    await running;
    expect(tooltipText()).toBe('Translated tooltip text.');
    window.dispatchEvent(new Event('resize'));
    expect(tooltipText()).toBe('');
    p.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }));
    expect(tooltipText()).toBe('Translated tooltip text.');
    translator.restore();
  });
});
