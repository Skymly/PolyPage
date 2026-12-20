import { describe, expect, it } from 'vitest';
import { providerBatchBudget } from '../src/providers/batch-limits';
import { defaultProvider } from '../src/shared/constants';
import type { ProviderConfig } from '../src/shared/types';

const context = {
  sourceLanguage: 'English',
  targetLanguage: '简体中文',
};

function config(type: ProviderConfig['type']): ProviderConfig {
  return {
    ...defaultProvider(),
    id: type,
    name: type,
    type,
    maxBatchItems: 50,
    maxBatchChars: 100_000,
  };
}

describe('provider request budgets', () => {
  it('measures escaped UTF-8 JSON bytes for DeepL and Google', () => {
    const escaped = '\\'.repeat(40_000);
    const deepl = providerBatchBudget(config('deepl'), [escaped], context);
    const google = providerBatchBudget(config('google-translate'), [escaped], context);

    expect(deepl.ok).toBe(true);
    expect(google.ok).toBe(true);
    expect(deepl.serializedBytes).toBeGreaterThan(80_000);
    expect(google.serializedBytes).toBeGreaterThan(80_000);
    expect(
      providerBatchBudget(config('google-translate'), [escaped, escaped], context).ok,
    ).toBe(false);
  });

  it('splits byte-heavy CJK batches while keeping each item valid', () => {
    const text = '汉'.repeat(30_000);
    const budget = providerBatchBudget(config('google-translate'), [text], context);
    expect(budget.ok).toBe(true);
    expect(
      providerBatchBudget(config('google-translate'), [text, text], context).ok,
    ).toBe(false);
  });

  it('uses Azure character limits and rejects the first over-limit item', () => {
    const azure = config('azure-translator');
    expect(providerBatchBudget(azure, ['汉'.repeat(50_000)], context).ok).toBe(true);
    const rejected = providerBatchBudget(azure, ['汉'.repeat(50_001)], context);
    expect(rejected.ok).toBe(false);
    expect(rejected.reason).toContain('50000');
  });
});
