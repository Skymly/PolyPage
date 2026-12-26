/**
 * PDF page object / canvas lifetime (M-65).
 *
 * After text extraction the PageProxy can release its resources. Off-screen
 * canvases can also drop their backing store.
 */
import type { PdfLine } from './segment';

export interface PdfPageHandle {
  getViewport(params: { scale: number }): { width: number; height: number };
  getTextContent(): Promise<{ items: unknown[] }>;
  cleanup?: () => void;
}

export function cleanupPdfPage(page: { cleanup?: () => void } | null | undefined): void {
  if (page && typeof page.cleanup === 'function') page.cleanup();
}

export function blankCanvas(canvas: { width: number; height: number }): void {
  canvas.width = 0;
  canvas.height = 0;
}

export async function extractPageTextThenCleanup(
  page: PdfPageHandle,
  toLines: (items: unknown[]) => PdfLine[],
): Promise<{ lines: PdfLine[]; pageHeight: number }> {
  try {
    const pageHeight = page.getViewport({ scale: 1 }).height;
    const content = await page.getTextContent();
    return { lines: toLines(content.items), pageHeight };
  } finally {
    cleanupPdfPage(page);
  }
}

export function releaseOffscreenPage(page: {
  canvas: { width: number; height: number };
  pdfPage: { cleanup?: () => void } | null;
  rendered: boolean;
  renderFailed?: boolean;
  renderGen?: number;
}): void {
  blankCanvas(page.canvas);
  cleanupPdfPage(page.pdfPage);
  page.pdfPage = null;
  page.rendered = false;
  page.renderFailed = false;
  page.renderGen = (page.renderGen ?? 0) + 1;
}
