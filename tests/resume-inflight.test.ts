// @vitest-environment happy-dom
import { beforeEach, describe, expect, it } from 'vitest';
import { DATA_ATTR } from '../src/shared/constants';
import { PageTranslator } from '../src/content/translator';
import type { TranslateItemsFn } from '../src/content/runtimeTranslate';
import { hashText } from '../src/shared/utils';

beforeEach(() => {
  HTMLElement.prototype.checkVisibility = () => true;
  document.body.innerHTML = '';
});

const ORIGINAL = 'The quick brown fox jumps over the lazy dog near the river bank.';

describe('resumeInflight textHash (M-16)', () => {
  it('does not activate or fetch when the hash does not match the current node', async () => {
    document.body.innerHTML = `<article><p id="p1">${ORIGINAL}</p></article>`;
    let calls = 0;
    const translateItems: TranslateItemsFn = async (items) => {
      calls++;
      return {
        results: Object.fromEntries(items.map((item) => [item.key, `译:${item.text}`])),
        errors: {},
      };
    };
    const translator = new PageTranslator({ translateItems });
    translator.configure({ minTextLength: 8 });
    translator.scan();
    const id = document.getElementById('p1')?.getAttribute(DATA_ATTR);
    expect(id).toBeTruthy();
    await translator.resumeInflight([{ key: id!, textHash: 'not-the-hash' }]);
    expect(translator.active).toBe(false);
    expect(calls).toBe(0);
  });

  it('rejects a formerly matching receipt before the next DOM scan', async () => {
    document.body.innerHTML = '<article><p>' + ORIGINAL + '</p></article>';
    const translator = new PageTranslator({ translateItems: async () => {
      throw new Error('must not dispatch stale text');
    } });
    translator.scan();
    const node = document.querySelector('p')!;
    const receipt = { key: node.getAttribute(DATA_ATTR)!, textHash: hashText(ORIGINAL), recordId: 'r42' };
    node.textContent = 'Another item in the virtual list.';
    expect(translator.startResumeInflight([receipt])).toEqual([]);
    node.textContent = ORIGINAL;
    node.remove();
    expect(translator.startResumeInflight([receipt])).toEqual([]);
    expect(translator.active).toBe(false);
  });

  it('re-submits when the hash matches the current node', async () => {
    document.body.innerHTML = `<article><p id="p1">${ORIGINAL}</p></article>`;
    let calls = 0;
    const translateItems: TranslateItemsFn = async (items) => {
      calls++;
      return {
        results: Object.fromEntries(items.map((item) => [item.key, `译:${item.text}`])),
        errors: {},
      };
    };
    const translator = new PageTranslator({ translateItems });
    translator.configure({ minTextLength: 8 });
    translator.scan();
    const id = document.getElementById('p1')?.getAttribute(DATA_ATTR);
    await translator.resumeInflight([{ key: id!, textHash: hashText(ORIGINAL) }]);
    expect(translator.active).toBe(true);
    expect(calls).toBe(1);
  });

  it('reports accepted key and hash before background recovery waits for the provider', async () => {
    document.body.innerHTML = `<article><p id="p1">${ORIGINAL}</p></article>`;
    let calls = 0;
    const translateItems: TranslateItemsFn = async (items) => {
      calls++;
      return {
        results: Object.fromEntries(items.map((item) => [item.key, `译:${item.text}`])),
        errors: {},
      };
    };
    const translator = new PageTranslator({ translateItems });
    translator.configure({ minTextLength: 8 });
    translator.scan();
    const id = document.getElementById('p1')?.getAttribute(DATA_ATTR);
    const accepted = translator.startResumeInflight([{ key: id!, textHash: hashText(ORIGINAL) }]);
    expect(accepted).toEqual([{ key: id, textHash: hashText(ORIGINAL) }]);
    await Promise.resolve();
    expect(calls).toBe(1);
  });

  it('keeps a matching hash when a later record has the same key but different text', async () => {
    document.body.innerHTML = `<p>${ORIGINAL}</p>`;
    const calls: string[] = [];
    const translator = new PageTranslator({ translateItems: async items => {
      calls.push(...items.map(i => i.text));
      return { results: Object.fromEntries(items.map(i => [i.key, '译文'])), errors: {} };
    } });
    translator.configure({minTextLength:8});
    translator.scan();
    const key = document.querySelector('p')!.getAttribute(DATA_ATTR)!;
    const match = { key, textHash: hashText(ORIGINAL) };
    expect(await translator.resumeInflight([match, {key,textHash:'other'}])).toEqual([match]);
    expect(calls).toEqual([ORIGINAL]);
  });

  it('retries only the failed inline segment and accepts its segment resume key', async () => {
    document.body.innerHTML = `
      <article>
        <p id="p1">First paragraph has enough source text.</p>
        <p id="p2">Second paragraph has enough source text.</p>
      </article>
    `;
    const requests: Array<Array<{ key: string; text: string }>> = [];
    let call = 0;
    const translateItems: TranslateItemsFn = async (items) => {
      requests.push(items.map(({ key, text }) => ({ key, text })));
      call++;
      if (call === 1) {
        return {
          results: { [items[1].key]: `译:${items[1].text}` },
          errors: { [items[0].key]: { kind: 'server', message: 'first failed' } },
        };
      }
      return {
        results: Object.fromEntries(items.map((item) => [item.key, `译:${item.text}`])),
        errors: {},
      };
    };
    const translator = new PageTranslator({ translateItems });
    translator.configure({ minTextLength: 8, inlineBudget: 10 });
    await translator.translate('inline');
    expect(translator.state()).toMatchObject({ translated: 1, failed: 1 });

    await translator.retryFailed();
    expect(requests[0][0].key).toBe('wt-1:s1');
    expect(requests[1]).toHaveLength(1);
    expect(requests[1][0].key).toBe(requests[0][0].key);
    expect(translator.state()).toMatchObject({ translated: 2, failed: 0 });
    expect(translator.collectExport().entries.map(e => e.translated)).toEqual(requests[0].map(item => `译:${item.text}`));

    translator.restore();
    document.body.innerHTML = `
      <article>
        <p id="resume">Resume paragraph has enough source text.</p>
      </article>
    `;
    const resumeRequests: Array<Array<{ key: string; text: string }>> = [];
    let resumeCall = 0;
    const resumeTranslateItems: TranslateItemsFn = async (items) => {
      resumeRequests.push(items.map(({ key, text }) => ({ key, text })));
      resumeCall++;
      return resumeCall === 1
        ? {
            results: {},
            errors: Object.fromEntries(
              items.map((item) => [item.key, { kind: 'server' as const, message: 'resume first failed' }]),
            ),
          }
        : {
            results: Object.fromEntries(items.map((item) => [item.key, `译:${item.text}`])),
            errors: {},
          };
    };
    const fresh = new PageTranslator({ translateItems: resumeTranslateItems });
    fresh.configure({ minTextLength: 8, inlineBudget: 10 });
    await fresh.translate('inline');
    const segment = resumeRequests[0][0];
    expect(await fresh.resumeInflight([{ key: segment.key, textHash: hashText('obsolete') }])).toEqual([]);
    expect(resumeRequests).toHaveLength(1);
    const accepted = await fresh.resumeInflight([{ key: segment.key, textHash: hashText(segment.text) }]);
    expect(accepted).toEqual([{ key: segment.key, textHash: hashText(segment.text) }]);
    expect(fresh.state()).toMatchObject({ translated: 1, failed: 0 });
    expect(fresh.collectExport().entries[0].translated).toBe(`译:${segment.text}`);
    expect(await fresh.resumeInflight(accepted)).toEqual([]);
    expect(resumeRequests).toHaveLength(2);
  });
});
