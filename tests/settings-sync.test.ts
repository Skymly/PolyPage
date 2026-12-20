import { describe, expect, it } from 'vitest';
import { shouldStartAutoTranslate } from '../src/shared/settingsSync';
import { defaultProvider, defaultSettings } from '../src/shared/constants';
import { pageLanguageBlocksAutoTranslate } from '../src/shared/languageDetect';
import { resolveLanguageCode } from '../src/shared/langCodes';
import { effectiveLanguages } from '../src/translation/context';

describe('shouldStartAutoTranslate (M-43)', () => {
  it('starts auto-translate only on init when not blacklisted and not same-language', () => {
    expect(shouldStartAutoTranslate('init', true, false, false)).toBe(true);
    expect(shouldStartAutoTranslate('init', true, false, true)).toBe(false);
    expect(shouldStartAutoTranslate('init', true, true, false)).toBe(false);
    expect(shouldStartAutoTranslate('init', false, false, false)).toBe(false);
  });

  it('never auto-translates on a live settings broadcast', () => {
    expect(shouldStartAutoTranslate('live', true, false, false)).toBe(false);
  });

  it('compares page language with the active provider effective target', () => {
    const settings = defaultSettings();
    settings.defaultTargetLanguage = 'English';
    const provider = {
      ...defaultProvider(),
      targetLanguage: '法语',
    };
    const effectiveTarget = resolveLanguageCode(effectiveLanguages(settings, provider).target);
    expect(effectiveTarget).toBe('fr');
    expect(pageLanguageBlocksAutoTranslate('fr', true, effectiveTarget?.split('-')[0] ?? null)).toBe(true);
    expect(pageLanguageBlocksAutoTranslate('en', true, effectiveTarget?.split('-')[0] ?? null)).toBe(false);
  });
});
