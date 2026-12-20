import type { ProviderConfig } from './types';

/** Context for the Options "test provider" sample request. */
export function providerTestContext(
  provider: Pick<ProviderConfig, 'sourceLanguage' | 'targetLanguage'>,
): { sourceLanguage: string; targetLanguage: string } {
  return {
    sourceLanguage: provider.sourceLanguage.trim() || 'English',
    targetLanguage: provider.targetLanguage.trim() || '简体中文',
  };
}
