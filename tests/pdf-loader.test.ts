import { describe, expect, it } from 'vitest';
import { pdfDocumentOptions } from '../src/viewer/pdf/loader';

describe('packaged pdf.js resources', () => {
  it('points getDocument at packed CMaps and standard fonts under the extension', () => {
    expect(pdfDocumentOptions(new ArrayBuffer(0), 'chrome-extension://id/vendor')).toEqual({
      data: expect.any(ArrayBuffer),
      cMapUrl: 'chrome-extension://id/vendor/cmaps/',
      cMapPacked: true,
      standardFontDataUrl: 'chrome-extension://id/vendor/standard_fonts/',
    });
  });

  it('does not duplicate a trailing slash in the vendor URL', () => {
    expect(pdfDocumentOptions(new Uint8Array(), 'chrome-extension://id/vendor/')).toMatchObject({
      cMapUrl: 'chrome-extension://id/vendor/cmaps/',
      standardFontDataUrl: 'chrome-extension://id/vendor/standard_fonts/',
    });
  });
});
