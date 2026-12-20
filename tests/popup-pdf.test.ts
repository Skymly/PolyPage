import { describe, expect, it } from 'vitest';
import { looksLikePdf, pdfEntryVisible } from '../src/popup/pdfEntry';

describe('Popup PDF entry', () => {
  it('recognizes uppercase extensions with query strings', () => {
    expect(looksLikePdf('https://example.test/FILE.PDF?q=32')).toBe(true);
    expect(looksLikePdf('https://example.test/file.pdf#page=2')).toBe(true);
    expect(looksLikePdf('https://example.test/file.pdfx')).toBe(false);
  });

  it('does not depend on a content-script state to show an enabled PDF entry', () => {
    expect(pdfEntryVisible('https://example.test/file.pdf?q=32', true)).toBe(true);
    expect(pdfEntryVisible('https://example.test/file.pdf?q=32', false)).toBe(false);
    expect(pdfEntryVisible('https://example.test/page.html', true)).toBe(false);
  });
});
