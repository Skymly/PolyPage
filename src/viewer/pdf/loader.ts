/**
 * pdf.js local-packaging loader (spec 3.0 §5.1 / §13). The vendor build is
 * shipped inside the extension (dist/vendor) and lazily imported only by the
 * reader page — content scripts and the service worker never load it.
 *
 * MV3 note: the worker is a same-extension module worker; if worker startup
 * fails pdf.js falls back to its fake (main-thread) worker automatically as
 * long as workerSrc points at a readable file (spec 3.0 §13 mitigation).
 */

import './compat.mjs';

/** Structural typing keeps us independent of pdf.js's own d.ts. */
export interface PdfPageLike {
  pageNumber: number;
  /** Page rotation in degrees, as reported by pdf.js. */
  rotate?: number;
  getViewport(params: { scale: number }): {
    width: number; height: number; rotation?: number; viewBox?: number[];
    convertToViewportRectangle(box: [number, number, number, number]): number[];
  };
  render(params: {
    canvasContext: CanvasRenderingContext2D;
    viewport: { width: number; height: number };
  }): { promise: Promise<void> };
  getTextContent(): Promise<{ items: unknown[] }>;
  /** pdf.js PageProxy.cleanup — drop retained text/image streams (M-65). */
  cleanup?: () => void;
}

export interface PdfDocumentLike {
  numPages: number;
  getMetadata(): Promise<{ info?: { Title?: string } }>;
  getOutline(): Promise<PdfOutlineEntry[] | null>;
  getDestination(name: string): Promise<unknown[] | null>;
  getPageIndex(ref: { num: number; gen: number }): Promise<number>;
  fingerprints?: readonly (string | null)[] | null;
  getPage(pageNumber: number): Promise<PdfPageLike>;
  destroy(): Promise<void>;
}

export interface PdfOutlineEntry {
  title: string;
  dest?: string | unknown[] | null;
  items?: PdfOutlineEntry[];
}

interface PdfJsModule {
  GlobalWorkerOptions: { workerSrc: string };
  getDocument(params: PdfDocumentOptions): { promise: Promise<PdfDocumentLike>; destroy(): Promise<void> };
}

export interface PdfDocumentOptions {
  data: ArrayBuffer | Uint8Array;
  cMapUrl: string;
  cMapPacked: boolean;
  standardFontDataUrl: string;
}

let pdfjsPromise: Promise<PdfJsModule> | null = null;

/** Build offline font resources for the packaged pdf.js distribution. */
export function pdfDocumentOptions(
  data: ArrayBuffer | Uint8Array,
  vendorUrl: string,
): PdfDocumentOptions {
  const base = vendorUrl.endsWith('/') ? vendorUrl : `${vendorUrl}/`;
  return {
    data,
    cMapUrl: `${base}cmaps/`,
    cMapPacked: true,
    standardFontDataUrl: `${base}standard_fonts/`,
  };
}

/** Lazily import the locally packaged pdf.js module. */
export function loadPdfJs(): Promise<PdfJsModule> {
  if (!pdfjsPromise) {
    const url = chrome.runtime.getURL('vendor/pdf.min.mjs');
    pdfjsPromise = import(/* @vite-ignore */ url).then((mod) => {
      const pdfjs = mod as unknown as PdfJsModule;
      pdfjs.GlobalWorkerOptions.workerSrc = chrome.runtime.getURL('viewer/pdf-worker.mjs');
      return pdfjs;
    });
  }
  return pdfjsPromise;
}

/** Open a document from raw bytes. */
export async function openPdfDocument(data: ArrayBuffer): Promise<PdfDocumentLike> {
  const pdfjs = await loadPdfJs();
  const task = pdfjs.getDocument(pdfDocumentOptions(data, chrome.runtime.getURL('vendor')));
  try {
    return await task.promise;
  } catch (error) {
    // A failed task still owns its worker, even though there is no document.
    try { await task.destroy(); } catch { /* preserve the parse failure */ }
    throw error;
  }
}
