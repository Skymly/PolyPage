/** Return whether displayed translation text still contains think-tag residue. */
export function hasThinkResidue(value) {
  let decoded = String(value ?? '');
  for (let i = 0; i < 2; i++) {
    const next = decoded
      .replace(/&amp;/gi, '&')
      .replace(/&lt;/gi, '<')
      .replace(/&gt;/gi, '>')
      .replace(/&#0*60;/gi, '<')
      .replace(/&#x0*3c;/gi, '<')
      .replace(/&#0*62;/gi, '>')
      .replace(/&#x0*3e;/gi, '>');
    if (next === decoded) break;
    decoded = next;
  }
  return /<\s*\/?\s*think\b[^>]*>/i.test(decoded);
}
