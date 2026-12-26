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

import { checkVision } from '../scripts/live-settings.mjs';

describe('vision fixture translation', () => {
  const check = translation => checkVision({eval: async () => ({
    ok: true, segments: [{ text: 'HELLO WORLD', translation }],
  })}, 'fixture');
  it.each(['HELLO WORLD', 'HELLO WORLD 译', 'HELLO 世界', '你好世界&lt;/think&gt;', 'HELLO', ''])(
    'rejects invalid translation %s', async text => {
      await expect(check(text)).rejects.toThrow(/OCR/);
    });
  it('checks every segment for leftover markup', async () => {
    await expect(checkVision({ eval: async () => ({ ok: true, segments: [
      { text: 'HELLO', translation: '你好' }, { text: 'WORLD', translation: '世界</think>' },
    ] }) }, 'fixture')).rejects.toThrow(/OCR/);
  });
  it('accepts a Chinese greeting', async () => {
    await expect(check('你好，世界！')).resolves.toHaveLength(1);
  });
});
