// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from 'vitest';
import html from '../src/popup/popup.html?raw';
import { looksLikePdf, pdfEntryVisible } from '../src/popup/pdfEntry';

describe('Popup PDF entry', () => {
  afterEach(() => {
    vi.clearAllTimers();
    vi.useRealTimers();
    vi.unstubAllGlobals();
    document.body.replaceChildren();
  });

  it.each([
    ['article.html', true, false, true],
    ['article.html', false, false, false],
    ['document.pdf', true, true, true],
    ['document.pdf', false, false, false],
  ] as const)('projects both entries on %s with the reader enabled=%s', async (path, enabled, online, local) => {
    vi.resetModules();
    vi.useFakeTimers();
    document.body.innerHTML = html.split('<body>')[1].split('<script')[0];
    vi.stubGlobal('chrome', {
      runtime: {
        getManifest: () => ({ version: '4.2.1' }),
        sendMessage(msg: { type: string }, done: (response: unknown) => void) {
          done(msg.type === 'get-settings-summary' ? { pdfViewerEnabled: enabled } : { frames: [] });
        },
      },
      tabs: {
        query: async () => [{ id: 1, url: 'https://example.test/' + path }],
        sendMessage(_id: number, _msg: unknown, _opts: unknown, done: (response: unknown) => void) { done(null); },
      },
    });
    await import('../src/popup/main');
    await vi.advanceTimersByTimeAsync(0);
    expect(document.querySelector('#btn-open-pdf')!.classList.contains('hidden')).toBe(!online);
    expect(document.querySelector('#open-local-pdf')!.classList.contains('hidden')).toBe(!local);
  });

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
