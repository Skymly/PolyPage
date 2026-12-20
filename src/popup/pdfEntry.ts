export function looksLikePdf(url: string): boolean {
  try {
    return new URL(url).pathname.toLowerCase().endsWith('.pdf');
  } catch {
    return url.toLowerCase().split('?')[0].endsWith('.pdf');
  }
}

export function pdfEntryVisible(url: string, pdfViewerEnabled: boolean): boolean {
  return pdfViewerEnabled && looksLikePdf(url);
}
