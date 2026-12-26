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

describe('active document changes', () => {
  it('drops a node moved outside its include selector before resubmission', async () => {
    document.body.innerHTML = '<main><p>' + SOURCE + '</p></main><aside></aside>';
    const requests: string[] = [];
    const translator = translatorWithRequests(requests);
    translator.configure({ rule: rule({ includeSelectors: ['main'] }) });
    await translator.translate('bilingual');
    const p = document.querySelector('p')!;
    document.querySelector('aside')!.append(p);
    p.textContent = 'Private text that is no longer in scope.';
    translator.rescan();
    await Promise.resolve();
    expect(requests).toEqual([SOURCE]);
    expect(translator.state().total).toBe(0);
    expect(document.querySelector('.wt-bilingual-block')).toBeNull();
    expect(p.hasAttribute('data-wt-id')).toBe(false);
  });

  it.each(['translated','inline'] as const)('preserves live append and nested markup after %s', async mode => {
    document.body.innerHTML = '<p><b>' + SOURCE + '</b></p>';
    const p = document.querySelector('p')!;
    const original = p.firstChild;
    const requests: string[] = [];
    const translator = translatorWithRequests(requests);
    await translator.translate(mode);
    const suffix = document.createElement('em');
    suffix.textContent = ' Extra details.';
    p.append(suffix);
    translator.rescan();
    await Promise.resolve();
    translator.restore();
    expect(requests).toEqual([SOURCE, SOURCE + ' Extra details.']);
    expect(p.innerHTML).toBe('<b>' + SOURCE + '</b><em> Extra details.</em>');
    expect(p.firstChild).toBe(original);
    expect(p.lastChild).toBe(suffix);
  });

  it('reattaches the right bilingual block after reorder, removal and parent replacement', async () => {
    document.body.innerHTML = '<main><p>First paragraph of the document.</p><p>Second paragraph of the document.</p></main>';
    const requests: string[] = [];
    const translator = translatorWithRequests(requests);
    await translator.translate('bilingual');
    const [first, second] = [...document.querySelectorAll('p')];
    const parent = first.parentElement!;
    first.nextElementSibling!.remove();
    parent.prepend(second);
    translator.rescan();
    for (const n of [first, second]) expect(n.nextElementSibling?.textContent).toBe('译:' + n.textContent);
    const next = document.createElement('main');
    next.append(first,second);
    parent.replaceWith(next);
    translator.rescan();
    for (const n of [first, second]) expect(n.nextElementSibling?.textContent).toBe('译:' + n.textContent);
    expect(requests).toHaveLength(2);
  });

  it.each(['bilingual','translated','inline'] as const)('refreshes the section on unchanged %s text', async mode => {
    document.body.innerHTML = '<main><h2>Old heading</h2><p>' + SOURCE + '</p></main>';
    const seen: string[] = [];
    const translator = new PageTranslator({ translateItems: async items => {
      for (const i of items) if (i.text === SOURCE) seen.push(i.documentContext?.section ?? '');
      return { results: Object.fromEntries(items.map(i => [i.key, '译:' + i.documentContext?.section])), errors: {} };
    } });
    await translator.translate(mode);
    document.querySelector('h2')!.textContent = 'New heading';
    translator.rescan();
    await Promise.resolve();
    expect(seen).toEqual(['Old heading', 'New heading']);
    translator.restore();
    expect(document.querySelector('h2')!.textContent).toBe('New heading');
    expect(document.querySelector('p')!.textContent).toBe(SOURCE);
  });
});
