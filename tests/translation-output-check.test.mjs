import { describe, expect, it } from 'vitest';
import { hasThinkResidue } from '../scripts/translation-output-check.mjs';

describe('translation output checks', () => {
  it.each([
    '<think>draft',
    '</think>',
    '&lt;/think&gt;',
    '&#60;think&#62;draft&#60;/think&#62;',
    '&#x3c;/think&#x3e;',
    '合成翻译</think>',
    '中文&lt;THINK&gt;残留',
    '合成翻译&amp;lt;/think&amp;gt;',
  ])('rejects think residue in %s', (text) => {
    expect(hasThinkResidue(text)).toBe(true);
  });

  it.each(['开源软件改变了世界。', 'I think this is valid prose.', '[译] 正式译文'])(
    'accepts legitimate displayed text %s',
    (text) => {
      expect(hasThinkResidue(text)).toBe(false);
    },
  );
});
