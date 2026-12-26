// @vitest-environment happy-dom
import { beforeEach, describe, expect, it } from 'vitest';

beforeEach(() => {
  HTMLElement.prototype.checkVisibility = () => true;
});
import { INLINE_DST_CLASS, INLINE_SRC_CLASS, NAV_TRANSLATION_CLASS } from '../src/shared/constants';
import { pageContextReader } from '../src/content/documentContext';
import {
  isMenuChrome,
  scanTranslatableNodes,
  sourceTextOf,
} from '../src/content/scanner';

function mount(html: string): HTMLElement {
  document.body.innerHTML = html;
  return document.body;
}

describe('scanTranslatableNodes nav chrome', () => {
  it('uses only visible headings allowed by site rules, including short section labels', () => {
    mount(`<article><h2>Unlisted chapter</h2><p id="outside"></p>
      <div class="docs"><h2>TCP</h2><div class="private"><h2>Excluded heading</h2></div>
      <h2 id="invisible">Invisible heading</h2><p id="public">The port is closed.</p></div></article>`);
    document.getElementById('invisible')!.checkVisibility = () => false;
    const read = pageContextReader({
      includeSelectors: ['.docs'], excludeSelectors: ['.private'], defaultMode: null,
      minTextLength: null, viewportOnly: false, subtitleSelectors: [],
    }, sourceTextOf);
    expect(read(document.getElementById('outside')!)?.section).toBeUndefined();
    expect(read(document.getElementById('public')!)?.section).toBe('TCP');
  });
  it('includes Wikipedia-style nav list items and short labels', () => {
    mount(`
      <nav id="sidebar">
        <ul>
          <li><a href="/wiki/">Main page</a></li>
          <li><a href="#toc">Contents</a></li>
          <li><a href="#t">Tools</a></li>
        </ul>
      </nav>
      <p id="prose">Open source software has changed the world of publishing.</p>
      <button>Download now please</button>
    `);
    const found = scanTranslatableNodes(document.body, 8);
    const texts = found.map((el) => sourceTextOf(el));
    expect(texts).toContain('Main page');
    expect(texts).toContain('Contents');
    expect(texts).toContain('Tools');
    expect(texts).toContain('Open source software has changed the world of publishing.');
    expect(found.some((el) => el.tagName === 'BUTTON')).toBe(false);
    expect(found.every((el) => isMenuChrome(el) || el.id === 'prose' || el.tagName === 'P')).toBe(true);
  });

  it('ignores inserted nav suffixes when reading source text', () => {
    mount(`<nav><ul><li id="item"><a href="#">Contents<span class="${NAV_TRANSLATION_CLASS}">[目录]</span></a></li></ul></nav>`);
    const li = document.getElementById('item') as HTMLElement;
    expect(sourceTextOf(li)).toBe('Contents');
    expect(scanTranslatableNodes(document.body, 8).map((el) => sourceTextOf(el))).toEqual(['Contents']);
  });

  it('ignores inline destination spans when reading source text (M-01)', () => {
    mount(
      `<p id="p1"><span class="${INLINE_SRC_CLASS}">The quick brown fox.</span><span class="${INLINE_DST_CLASS}">敏捷的棕狐。</span></p>`,
    );
    const p = document.getElementById('p1') as HTMLElement;
    expect(sourceTextOf(p)).toBe('The quick brown fox.');
  });

  it('still skips code and form controls outside nav', () => {
    mount(`<p>Visible paragraph text here.</p><pre>const skip = true;</pre><code>nope</code>`);
    const texts = scanTranslatableNodes(document.body, 6).map((el) => sourceTextOf(el));
    expect(texts).toEqual(['Visible paragraph text here.']);
  });

  it('does not treat a nested parent li as one blob of submenu text (M-29)', () => {
    mount(`
      <ul>
        <li id="parent">Parent menu
          <ul>
            <li id="child-a">First submenu item here</li>
            <li id="child-b">Second submenu item here</li>
          </ul>
        </li>
      </ul>
    `);
    const found = scanTranslatableNodes(document.body, 8);
    const ids = found.map((el) => el.id);
    expect(ids).toContain('child-a');
    expect(ids).toContain('child-b');
    expect(ids).not.toContain('parent');
    expect(found.some((el) => sourceTextOf(el).includes('First submenu') && sourceTextOf(el).includes('Second submenu'))).toBe(
      false,
    );
  });

  it('omits SCRIPT and STYLE descendants from source text (M-30)', () => {
    mount(
      `<div id="host"><script>const payload = "this is a long script string that should never be translated at all";</script></div>`,
    );
    const host = document.getElementById('host') as HTMLElement;
    expect(sourceTextOf(host)).toBe('');
    expect(scanTranslatableNodes(document.body, 8).map((el) => el.id)).not.toContain('host');
  });

  it('keeps visible paragraph text when a SCRIPT sibling is nested (M-30)', () => {
    mount(`<p id="p1">Visible paragraph text here.<script>alert("ignore me please");</script></p>`);
    const p = document.getElementById('p1') as HTMLElement;
    expect(sourceTextOf(p)).toBe('Visible paragraph text here.');
  });

  it('does not send MathML or KaTeX formula text into the scanner (M-87)', () => {
    mount(`
      <p id="prose">See the identity below for the full derivation path.</p>
      <p id="math"><math><mi>E</mi><mo>=</mo><mi>m</mi><msup><mi>c</mi><mn>2</mn></msup></math></p>
      <div id="tex" class="katex">\\frac{a}{b} equals the long formula text here</div>
      <div id="mjx"><mjx-container>x squared plus y squared equals z squared here</mjx-container></div>
    `);
    const found = scanTranslatableNodes(document.body, 8);
    const ids = found.map((el) => el.id);
    expect(ids).toContain('prose');
    expect(ids).not.toContain('math');
    expect(ids).not.toContain('tex');
    expect(ids).not.toContain('mjx');
    expect(sourceTextOf(document.getElementById('math') as HTMLElement)).toBe('');
  });

  it('omits aria-hidden formula chrome from source text (M-87)', () => {
    mount(
      `<p id="p1">Visible paragraph text here.<span aria-hidden="true">hidden formula E=mc2 should not be translated</span></p>`,
    );
    const p = document.getElementById('p1') as HTMLElement;
    expect(sourceTextOf(p)).toBe('Visible paragraph text here.');
  });

  it('prunes excluded descendants while keeping adjacent source text', () => {
    mount(
      `<p id="p1">Before visible text.
        <span class="skip">excluded child text</span>
        <strong>After visible text.</strong>
      </p>`,
    );
    const p = document.getElementById('p1') as HTMLElement;
    expect(sourceTextOf(p, ['.skip']).replace(/\s+/g, ' ')).toBe('Before visible text. After visible text.');
  });

  it('selects nested paragraphs once inside blockquotes and table cells', () => {
    mount(`
      <blockquote><p id="quote">Quoted paragraph text is long enough.</p></blockquote>
      <table><tbody><tr><td><p id="cell">Cell paragraph text is long enough.</p></td></tr></tbody></table>
      <p id="alone">Independent paragraph text is long enough.</p>
    `);
    const found = scanTranslatableNodes(document.body, 8);
    expect(found.map((el) => el.id)).toEqual(['quote', 'cell', 'alone']);
  });

  it('does not treat OCR overlay hosts as translation candidates (M-49)', () => {
    mount(
      `<div class="wt-ocr-overlay-host"><div>旧译文盖在新图上的覆盖层文字足够长</div></div>
       <p id="prose">Open source software has changed the world of publishing.</p>`,
    );
    const found = scanTranslatableNodes(document.body, 8);
    expect(found.some((el) => el.classList.contains('wt-ocr-overlay-host'))).toBe(false);
    expect(found).toEqual([document.getElementById('prose')]);
    expect(found.map(el => el.textContent)).toEqual(['Open source software has changed the world of publishing.']);
  });
});
