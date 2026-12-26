import { describe, expect, it } from 'vitest';
import { providerTestContext } from '../src/shared/providerTest';

describe('provider test context', () => {
  it('contains only the sample languages and does not inherit the saved glossary', () => {
    expect(providerTestContext({
      sourceLanguage: ' English ',
      targetLanguage: ' 简体中文 ',
    })).toEqual({
      sourceLanguage: 'English',
      targetLanguage: '简体中文',
    });
    expect(providerTestContext({ sourceLanguage: '', targetLanguage: '' })).toEqual({
      sourceLanguage: 'English',
      targetLanguage: '简体中文',
    });
    expect(providerTestContext({
      sourceLanguage: 'English',
      targetLanguage: '简体中文',
    })).not.toHaveProperty('glossary');
  });
});
