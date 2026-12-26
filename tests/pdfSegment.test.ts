/**
 * PDF paragraph clustering tests (spec 3.0 §5.3, §12.1): line-gap paragraph
 * breaks, font-size heading breaks, hyphenation merge, page-number filter,
 * cross-page header/footer filter, two-column reorder, scanned detection.
 *
 * TextItems are synthesized with a pdf.js-like transform
 * [scaleX, skewY, skewX, scaleY, x, y] where y grows UPWARDS.
 */
import { describe, expect, it } from 'vitest';
import {
  clusterOptionsForPreset,
  clusterPage,
  clusterPageFromLines,
  clusterParagraphs,
  collectRepeatingLines,
  extractLines,
  isNearPageEdge,
  isPageNumberLine,
} from '../src/viewer/pdf/segment';
import type { PdfLine, TextItemLike } from '../src/viewer/pdf/segment';

/** Build a text item at (x, yFromTop) with a font size. */
function item(str: string, x: number, yFromTop: number, fontSize = 10, width?: number): TextItemLike {
  return {
    str,
    transform: [fontSize, 0, 0, fontSize, x, 792 - yFromTop],
    width: width ?? str.length * fontSize * 0.5,
  };
}

describe('extractLines', () => {
  it('retains explicit spaces independent of their font size and does not double them', () => {
    const lines = extractLines([
      item('It is', 40, 110, 12, 22), item(' ', 62, 110, 10, 2.5), item('valid', 64.5, 110, 12),
      item('普通', 40, 130, 12, 24), item('中文', 64, 130, 12),
      item('Plain ', 40, 150, 12, 30), item('text', 75, 150, 12),
      item('A', 40, 170, 12, 7), item(' ', 47, 170, 10, 80), item('B', 127, 170, 12),
    ]);
    expect(lines.map(l => l.text)).toEqual(['It is valid', '普通中文', 'Plain text', 'A', 'B']);
  });
  it('groups items on the same visual line', () => {
    const lines = extractLines([
      item('Hello', 50, 100),
      item('world', 110, 100.5),
      item('Second line', 50, 120),
    ]);
    expect(lines).toHaveLength(2);
    expect(lines[0].text).toBe('Hello world');
    expect(lines[1].text).toBe('Second line');
  });

  it('splits wide gaps into separate segments', () => {
    const lines = extractLines([
      item('left', 50, 100, 10, 30),
      item('right', 400, 100),
    ]);
    expect(lines).toHaveLength(2);
    expect(lines.map((l) => l.text)).toEqual(['left', 'right']);
  });

  it('uses the page rotation and visual text direction for all right-angle pages', () => {
    for (const rotation of [0, 90, 180, 270]) {
      const items = [
        { str: 'First', width: 30, transform: [10, 0, 0, 10, 72, 500] },
        { str: 'line.', width: 25, transform: [10, 0, 0, 10, 110, 500] },
        { str: 'Second', width: 36, transform: [10, 0, 0, 10, 72, 480] },
        { str: 'line.', width: 25, transform: [10, 0, 0, 10, 114, 480] },
      ] satisfies TextItemLike[];
      const lines = extractLines(items, {
        rotation,
        pageWidth: 792,
        pageHeight: 612,
        columnGapFactor: 80,
        minColumnRun: 99,
      });
      expect(lines, `rotation ${rotation}`).toHaveLength(2);
      expect(lines.map((line) => line.text).join(' | ')).not.toContain('First line. Second');
      expect(lines.map((line) => line.text).join(' | ')).not.toContain('Second line. First');
      const first = { text: 'First line.', bounds: [72, 497.8, 135, 510] };
      const second = { text: 'Second line.', bounds: [72, 477.8, 139, 490] };
      expect(clusterParagraphs(lines), `PDF-space bounds, rotation ${rotation}`).toMatchObject(
        rotation === 90 || rotation === 180 ? [second, first] : [first, second],
      );
    }
  });

  it.each([0, 90, 180, 270])('places upright text on a page with Rotate %i', (rotation) => {
    // Apply the inverse pdf.js viewport to the same two visible lines.
    const run = (str: string, x: number, y: number) => ({
      str, width: 24, transform: ({
        0: [12, 0, 0, 12, x, 792 - y],
        90: [0, 12, -12, 0, y, x],
        180: [-12, 0, 0, -12, 612 - x, y],
        270: [0, -12, 12, 0, 612 - y, 792 - x],
      })[rotation]!,
    });
    const lines = extractLines([
      run('line.', 108, 532), run('First', 76, 512),
      run('Second', 76, 532), run('line.', 108, 512),
    ], { rotation, pageWidth: 612, pageHeight: 792 });
    const height = rotation % 180 ? 612 : 792;
    expect(lines.map(l => [l.text, l.indent, l.right, l.y + height])).toEqual([
      ['First line.', 76, 132, 512], ['Second line.', 76, 132, 532],
    ]);
    const [first, second] = clusterParagraphs(lines);
    expect(first.bounds).toEqual(({
      0: [76, 277.36, 132, 292],
      90: [500, 76, 514.64, 132],
      180: [480, 500, 536, 514.64],
      270: [97.36, 660, 112, 716],
    })[rotation]);
    expect(second.bounds).not.toEqual(first.bounds);
  });

  it('uses the rotated CropBox for filtering and keeps the absolute PDF source position', () => {
    const lines = extractLines([120, 205, 680].map((x,i) => ({
      str: ['2026','123','4'][i], width: 30, transform: [0, 10, -10, 0, x, 95],
    })), { rotation: 90, pageWidth: 600, pageHeight: 900, pageLeft: 100, pageBottom: 35 });
    expect(lines.map(l => [l.indent, l.y])).toEqual([[60,-580],[60,-495],[60,-20]]);
    const result = clusterPageFromLines(lines, {pageHeight: 900});
    expect(result.paragraphs).toMatchObject([{text:'123',bounds:[195,95,207.2,125]}]);
  });
});

describe('clusterParagraphs', () => {
  function line(text: string, y: number, fontSize = 10, gapBefore?: number): PdfLine {
    return { y, gapBefore: gapBefore ?? 12, indent: 50, fontSize, text };
  }

  it('breaks paragraphs on large line gaps (行距换段)', () => {
    const paras = clusterParagraphs([
      line('First paragraph line one', 100),
      line('first paragraph line two', 112),
      line('Second paragraph starts here', 160, 10, 48), // big gap
    ]);
    expect(paras).toHaveLength(2);
    expect(paras[0].text).toContain('line two');
    expect(paras[1].text).toContain('Second paragraph');
  });

  it('breaks paragraphs on heading font-size change (字号换段)', () => {
    const paras = clusterParagraphs([
      line('Chapter title', 100, 18, 0),
      line('Body text follows the heading.', 130, 10, 22),
    ]);
    expect(paras).toHaveLength(2);
    expect(paras[0].text).toBe('Chapter title');
  });

  it('merges hyphenated line breaks (连字符合并)', () => {
    const paras = clusterParagraphs([
      line('The trans-', 100),
      line('lation pipeline is fast', 112),
    ]);
    expect(paras).toHaveLength(1);
    expect(paras[0].text).toBe('The translation pipeline is fast');
  });

  it('keeps hyphen when next line starts uppercase', () => {
    const paras = clusterParagraphs([
      line('Use T-', 100),
      line('SQL for the database', 112),
    ]);
    expect(paras[0].text).toBe('Use T- SQL for the database');
  });

  it('joins CJK lines without spaces', () => {
    const paras = clusterParagraphs([
      line('开源软件改变了', 100),
      line('世界。', 112),
    ]);
    expect(paras[0].text).toBe('开源软件改变了世界。');
  });
});

describe('page number filtering (页码过滤)', () => {
  it('allows page numbers and years on the edge when the filter is off', () => {
    const items = [item('2026', 45, 24), item('123', 45, 350), item('4', 45, 760)];
    for (const skipHeadersFooters of [false, true]) {
      expect(clusterPage(items, { skipHeadersFooters }).paragraphs.map(p => p.text))
        .toEqual(skipHeadersFooters ? ['123'] : ['2026', '123', '4']);
    }
  });
  it('detects plain numeric and roman page numbers', () => {
    expect(isPageNumberLine('12')).toBe(true);
    expect(isPageNumberLine('iv')).toBe(true);
    expect(isPageNumberLine('Page 12')).toBe(true);
    expect(isPageNumberLine('第 3 页')).toBe(true);
    expect(isPageNumberLine('12345678')).toBe(false);
    expect(isPageNumberLine('The year 2020')).toBe(false);
  });

  it('treats only the top/bottom 8% as the page-number band (M-37)', () => {
    expect(isNearPageEdge(-792, 792)).toBe(true);
    expect(isNearPageEdge(-10, 792)).toBe(true);
    expect(isNearPageEdge(-400, 792)).toBe(false);
  });

  it('drops standalone page numbers from clustering', () => {
    const items = [
      item('A real paragraph with enough text to matter.', 50, 100),
      item('42', 300, 760),
    ];
    const { paragraphs } = clusterPage(items);
    expect(paragraphs).toHaveLength(1);
    expect(paragraphs[0].text).toContain('real paragraph');
  });

  it('keeps a mid-page 1-4 digit quantity (M-37)', () => {
    const items = [
      item('Invoice header with enough text to matter.', 50, 180),
      item('12', 240, 220),
      item('More body text after the quantity cell.', 50, 260),
    ];
    const { paragraphs } = clusterPage(items);
    const texts = paragraphs.map((p) => p.text).join('\n');
    expect(texts).toMatch(/\b12\b/);
  });
});

describe('header/footer filtering (页眉页脚过滤)', () => {
  it('preserves central text and digits after extraction with real viewport dimensions', () => {
    const repeated = 'Applications are closed.';
    const pages = Array.from({ length: 3 }, () => extractLines([
      item(repeated, 40, 30), item(repeated, 40, 402),
      item('123', 40, 450), item('2026', 40, 752), item(repeated, 40, 780),
    ], { pageWidth: 612, pageHeight: 792, rotation: 0 }));
    const headerFooterSet = collectRepeatingLines(pages);
    expect(headerFooterSet).not.toContain('123');
    for (const lines of pages) {
      const result = clusterPageFromLines(lines, { headerFooterSet, pageHeight: 792 });
      expect(result.scanned).toBe(false);
      expect(result.paragraphs.map(p => p.text)).toEqual([repeated, '123']);
      const unfiltered = clusterPageFromLines(lines, { headerFooterSet, skipHeadersFooters: false });
      expect(unfiltered.paragraphs.map(p => p.text)).toEqual([repeated, repeated, '123', '2026', repeated]);
    }
  });
  it('collects lines repeating across page edges', () => {
    const pages: PdfLine[][] = [0, 1, 2, 3, 4].map((i) => [
      { y: 10, gapBefore: 0, indent: 50, fontSize: 9, text: 'ACME Conference 2026' },
      { y: 100, gapBefore: 90, indent: 50, fontSize: 10, text: `Body text on page ${i + 1} with enough content.` },
      { y: 700, gapBefore: 590, indent: 50, fontSize: 9, text: 'ACME Conference 2026' },
    ]);
    const repeating = collectRepeatingLines(pages);
    expect(repeating.has('acme conference 2026')).toBe(true);
  });

  it('drops repeating header/footer lines when clustering', () => {
    const hf = new Set(['acme conference 2026']);
    const items = [
      item('ACME Conference 2026', 50, 30, 9),
      item('The real content paragraph lives here.', 50, 120),
    ];
    const withFilter = clusterPage(items, { skipHeadersFooters: true, headerFooterSet: hf });
    const without = clusterPage(items, { skipHeadersFooters: false, headerFooterSet: hf });
    expect(withFilter.paragraphs.map((p) => p.text)).toEqual(['The real content paragraph lives here.']);
    expect(without.paragraphs).toHaveLength(2);
  });

  it('filters repeated text only when it is physically at an edge', () => {
    const hf = new Set(['applications are closed.']);
    const lines: PdfLine[] = [
      { y: -30, gapBefore: 0, indent: 0, fontSize: 10, text: 'Applications are closed.' },
      { y: -390, gapBefore: 360, indent: 0, fontSize: 10, text: 'Applications are closed.' },
      { y: -760, gapBefore: 370, indent: 0, fontSize: 10, text: 'Applications are closed.' },
    ];
    const result = clusterPageFromLines(lines, {
      skipHeadersFooters: true,
      headerFooterSet: hf,
      pageHeight: 792,
    });
    expect(result.paragraphs.map((p) => p.text)).toEqual(['Applications are closed.']);
    expect(result.scanned).toBe(false);
  });

  it('can be disabled globally (pdfViewer.skipHeadersFooters=false)', () => {
    const lines: PdfLine[] = [
      { y: 0, gapBefore: 0, indent: 0, fontSize: 9, text: 'HEADER' },
      { y: 1, gapBefore: 12, indent: 0, fontSize: 10, text: 'body' },
    ];
    const hf = new Set(['header']);
    const kept = clusterPageFromLines(lines, { skipHeadersFooters: false, headerFooterSet: hf });
    expect(kept.paragraphs.some((p) => p.text.includes('HEADER'))).toBe(true);
  });
});

describe('two-column layouts', () => {
  it('columns preset keeps a short two-column fixture from interleaving', () => {
    const items: TextItemLike[] = [];
    for (let row = 0; row < 2; row++) {
      items.push(item(`L${row} sentence of the left column`, 50, 100 + row * 14, 10, 40));
      items.push(item(`R${row} sentence of the right column`, 400, 100 + row * 14, 10, 40));
    }
    const auto = extractLines(items, clusterOptionsForPreset('auto')).map((l) => l.text);
    const cols = extractLines(items, clusterOptionsForPreset('columns')).map((l) => l.text);
    expect(auto[0]).toContain('L0');
    expect(cols).toEqual([
      'L0 sentence of the left column',
      'L1 sentence of the left column',
      'R0 sentence of the right column',
      'R1 sentence of the right column',
    ]);
  });

  it('reads left column fully before right column', () => {
    const items: TextItemLike[] = [];
    for (let row = 0; row < 4; row++) {
      items.push(item(`L${row}`, 50, 100 + row * 14, 10, 30));
      items.push(item(`R${row}`, 400, 100 + row * 14, 10, 30));
    }
    const lines = extractLines(items);
    const texts = lines.map((l) => l.text);
    expect(texts).toEqual(['L0', 'L1', 'L2', 'L3', 'R0', 'R1', 'R2', 'R3']);
    // Column jump forces a paragraph break.
    const paras = clusterParagraphs(lines);
    expect(paras).toHaveLength(2);
    expect(paras[0].text).toContain('L0');
    expect(paras[1].text).toContain('R0');
  });
});

describe('table fixture (4.2 P2)', () => {
  it('starts a new row at the first column even with 13pt baselines and 12pt type', () => {
    const cells = ['Item', 'Price', 'Milk', '2.50', 'Bread', '3.50'];
    const items = cells.map((t, i) => item(t, i % 2 ? 168 : 50, 110 + 13 * Math.floor(i / 2), 12));
    expect(clusterPage(items, { cluster: clusterOptionsForPreset('table') }).paragraphs.map(p => p.text)).toEqual(cells);
  });
  it('table preset keeps header cells from merging with left/right columns', () => {
    const items: TextItemLike[] = [
      item('Name', 50, 80, 10, 40),
      item('Qty', 240, 80, 10, 30),
      item('Price', 430, 80, 10, 40),
      item('Widget A', 50, 110, 10, 70),
      item('12', 240, 110, 10, 20),
      item('3.50', 430, 110, 10, 30),
      item('Gadget B', 50, 140, 10, 70),
      item('4', 240, 140, 10, 16),
      item('9.00', 430, 140, 10, 30),
    ];
    const table = clusterPage(items, { cluster: clusterOptionsForPreset('table') });
    const texts = table.paragraphs.map((p) => p.text);
    // A cell must not be concatenated with its left/right neighbour.
    expect(texts.some((t) => t.includes('Name') && t.includes('Qty'))).toBe(false);
    expect(texts.some((t) => t.includes('Widget A') && t.includes('3.50'))).toBe(false);
    expect(texts.some((t) => /Widget A/.test(t))).toBe(true);
    expect(texts.some((t) => /Gadget B/.test(t))).toBe(true);
    // M-37: mid-page table quantities are not page numbers.
    expect(texts.some((t) => /(^|\s)12(\s|$)/.test(t))).toBe(true);
    expect(texts.some((t) => /(^|\s)4(\s|$)/.test(t))).toBe(true);
  });
});

describe('scanned pages', () => {
  it('marks pages without any text items as scanned', () => {
    const result = clusterPage([]);
    expect(result.scanned).toBe(true);
    expect(result.paragraphs).toEqual([]);
  });

  it('marks whitespace-only pages as scanned', () => {
    const result = clusterPage([
      { str: '   ', transform: [10, 0, 0, 10, 50, 700] },
    ]);
    expect(result.scanned).toBe(true);
  });

  it('text pages are not scanned', () => {
    const result = clusterPage([item('Real text', 50, 100)]);
    expect(result.scanned).toBe(false);
  });

  it('marks pages whose only text is a footer page number as scanned (M-37)', () => {
    const result = clusterPage([item('12', 300, 760)]);
    expect(result.paragraphs).toEqual([]);
    expect(result.scanned).toBe(true);
  });
});
