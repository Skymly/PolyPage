// @vitest-environment happy-dom
import { beforeEach, describe, expect, it } from 'vitest';
import { PageTranslator } from '../src/content/translator';
import type { TranslateItemsFn } from '../src/content/runtimeTranslate';
import type { EffectiveRule } from '../src/shared/types';

beforeEach(() => {
  HTMLElement.prototype.checkVisibility = () => true;
  document.body.innerHTML = '';
});

const rule = (overrides: Partial<EffectiveRule> = {}): EffectiveRule => ({
  includeSelectors: [],
  excludeSelectors: [],
  minTextLength: null,
  defaultMode: null,
  viewportOnly: false,
  subtitleSelectors: [],
  ...overrides,
});

const SOURCE = 'Visible source paragraph remains in the request.';

function translatorWithRequests(requests: string[]): PageTranslator {
  const translateItems: TranslateItemsFn = async (items) => {
    requests.push(...items.map((item) => item.text));
    return {
      results: Object.fromEntries(items.map((item) => [item.key, `译:${item.text}`])),
      errors: {},
    };
  };
  const translator = new PageTranslator({ translateItems });
  translator.configure({ minTextLength: 8 });
  return translator;
}

describe('content source and activation lifecycle', () => {
  it.each(['setMode', 'translate'] as const)('does not submit content when %s selects original on an idle tab', async action => {
    document.body.innerHTML = `<p>${SOURCE}<code>private</code></p>`;
    const requests: string[] = [];
    const translator = translatorWithRequests(requests);
    translator.scan();
    await translator[action]('original');
    expect(requests).toEqual([]);
    expect(translator.active).toBe(false);
  });

  it.each(['bilingual', 'inline', 'translated', 'translated_hover_original', 'original_hover_translated'] as const)(
    'uses one filtered source for %s mode and restores excluded markup',
    async (mode) => {
      document.body.innerHTML = `
        <p id="p">${SOURCE}
          <code>CODE-1234 must not be sent</code>
          <button>Button label must not be sent</button>
          <textarea>Form value must not be sent</textarea>
          <span aria-hidden="true">Hidden formula must not be sent</span>
          <span style="display:none">CSS hidden text must not be sent</span>
          <span class="skip">Rule excluded text must not be sent</span>
        </p>
      `;
      const requests: string[] = [];
      const translator = translatorWithRequests(requests);
      translator.configure({ rule: rule({ excludeSelectors: ['.skip'] }) });

      const before = document.getElementById('p')!.innerHTML;
      await translator.translate(mode);

      expect(requests).toHaveLength(1);
      expect(requests[0].replace(/\s+/g, ' ').trim()).toBe(SOURCE);
      translator.restore();
      expect(document.getElementById('p')!.innerHTML).toBe(before);
      expect(document.querySelector('code')?.textContent).toContain('CODE-1234');
      expect(document.querySelector('.skip')).not.toBeNull();
      expect(document.querySelector('[aria-hidden="true"]')).not.toBeNull();
    },
  );

  it('never submits text from excluded siblings when a detached original changes', async () => {
    document.body.innerHTML = `<p>${SOURCE}<script type="application/json">{"secret":1}</script>` +
      `<code>sample()</code><span class="skip">ignored</span></p>`;
    const original = document.querySelector('p')!.firstChild!;
    const requests: string[] = [];
    const translator = translatorWithRequests(requests);
    translator.configure({ rule: rule({ excludeSelectors: ['.skip'] }) });
    await translator.translate('translated');
    expect(original.isConnected).toBe(false);
    expect(translator.detectRecycledNodes()).toBe(false);
    original.nodeValue = 'Replacement source paragraph for the next item.';
    translator.detectRecycledNodes();
    await Promise.resolve();
    expect(requests).toEqual([SOURCE, original.nodeValue]);
    translator.restore();
    expect(document.querySelector('p')!.firstChild).toBe(original);
  });

  it('refreshes a pre-scanned idle entry before first activation', async () => {
    document.body.innerHTML = '<p id="p">First source paragraph is long enough.</p>';
    const requests: string[] = [];
    const translator = translatorWithRequests(requests);
    translator.scan();
    document.getElementById('p')!.textContent = 'Updated source paragraph is long enough.';

    await translator.translate('bilingual');

    expect(requests).toEqual(['Updated source paragraph is long enough.']);
    expect(document.getElementById('p')?.textContent).toContain('Updated source paragraph');
    expect(document.getElementById('p')?.textContent).not.toContain('First source paragraph');
    translator.restore();
    expect(document.getElementById('p')?.textContent).toBe('Updated source paragraph is long enough.');
  });

  it('skips a paragraph hidden after the pre-scan', async () => {
    document.body.innerHTML = `<p>${SOURCE}</p>`;
    const requests: string[] = [];
    const translator = translatorWithRequests(requests);
    expect(translator.scan()).toBe(1);
    document.querySelector('p')!.hidden = true;
    await translator.translate('translated');
    expect(requests).toEqual([]);
    expect(translator.state().total).toBe(0);
    translator.restore();
    expect(document.querySelector('p')!.textContent).toBe(SOURCE);
  });

  it('submits only the inner paragraphs of quotes and cells and restores the outer markup', async () => {
    document.body.innerHTML = `<blockquote><p>${SOURCE}</p><p class="">Another independent paragraph.</p></blockquote>` +
      '<table><tbody><tr><td><p>A paragraph in a cell.</p></td></tr></tbody></table>';
    const before = document.body.innerHTML;
    const requests: string[] = [];
    const translator = translatorWithRequests(requests);
    await translator.translate('bilingual');
    expect(document.querySelectorAll('.wt-bilingual-block')).toHaveLength(3);
    await translator.setMode('translated');
    expect(requests).toEqual([SOURCE, 'Another independent paragraph.', 'A paragraph in a cell.']);
    translator.restore();
    expect(document.body.innerHTML).toBe(before);
  });

  it('drops a pre-scanned entry when a new exclusion rule makes it ineligible', async () => {
    document.body.innerHTML = '<p id="p">A paragraph that becomes excluded.</p>';
    const requests: string[] = [];
    const translator = translatorWithRequests(requests);
    translator.scan();
    document.getElementById('p')!.classList.add('skip');
    translator.configure({ rule: rule({ excludeSelectors: ['.skip'] }) });

    await translator.translate('bilingual');

    expect(requests).toHaveLength(0);
    expect(translator.state().total).toBe(0);
  });
});
