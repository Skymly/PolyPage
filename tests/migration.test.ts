/**
 * Settings schema migration tests (spec 2.0 §9.3, 3.0 §9.3, §12.1):
 *  - v1 -> current migration preserves existing settings;
 *  - a simulated v1 reader checks a frozen v2 sample.
 * For historical implementations use scripts/check-settings-history.mjs.
 */
import { describe, expect, it } from 'vitest';
import historicalV2 from './fixtures/settings-v2.json';
import { BUILTIN_SITE_RULES, DEFAULT_IMAGE_MAX_EDGE_PX, DEFAULT_INLINE_BUDGET, DEFAULT_VIEWPORT_BUDGET } from '../src/shared/constants';
import type { Settings } from '../src/shared/types';
import { clamp } from '../src/shared/utils';
import { normalizeProvider, normalizeSettings } from '../src/storage/settings';

/** A realistic 1.0 (schema v1) settings document. */
const v1Settings = {
  schemaVersion: 1,
  activeProviderId: 'my-openai',
  providers: [
    {
      id: 'my-openai',
      name: 'My LLM',
      type: 'openai-compatible',
      baseUrl: 'https://api.openai.com/v1',
      apiKey: 'sk-test-123',
      model: 'gpt-4o-mini',
      sourceLanguage: 'English',
      targetLanguage: '简体中文',
      timeoutMs: 30000,
      maxBatchItems: 8,
      maxBatchChars: 5000,
      systemPrompt: 'translate',
      userPromptTemplate: '{{text}}',
      temperature: 0.3,
      maxTokens: 2048,
      headers: { 'X-Extra': '1' },
      enabled: true,
    },
  ],
  defaultDisplayMode: 'translated',
  autoTranslate: true,
  blacklist: ['bank.example.com'],
  defaultSourceLanguage: 'English',
  defaultTargetLanguage: '日本語',
  cacheEnabled: false,
  minTextLength: 9,
};

describe('v1 -> v3 migration', () => {
  const migrated = normalizeSettings(v1Settings);

  it('bumps schemaVersion to current', () => {
    expect(migrated.schemaVersion).toBe(6);
  });

  it('keeps every existing v1 field intact', () => {
    expect(migrated.activeProviderId).toBe('my-openai');
    expect(migrated.providers).toHaveLength(1);
    const p = migrated.providers[0];
    expect(p.apiKey).toBe('sk-test-123');
    expect(p.baseUrl).toBe('https://api.openai.com/v1');
    expect(p.timeoutMs).toBe(30000);
    expect(p.maxBatchItems).toBe(8);
    expect(p.temperature).toBe(0.3);
    expect(p.headers).toEqual({ 'X-Extra': '1' });
    expect(migrated.defaultDisplayMode).toBe('translated');
    expect(migrated.autoTranslate).toBe(true);
    expect(migrated.blacklist).toEqual(['bank.example.com']);
    expect(migrated.defaultSourceLanguage).toBe('English');
    expect(migrated.defaultTargetLanguage).toBe('日本語');
    expect(migrated.cacheEnabled).toBe(false);
    expect(migrated.minTextLength).toBe(9);
  });

  it('adds 2.0 defaults for new fields', () => {
    expect(migrated.glossary).toEqual([]);
    expect(migrated.glossaryVersion).toBe(0);
    expect(migrated.failoverChain).toEqual([]);
    expect(migrated.selectionTranslate).toBe('always');
    expect(migrated.inlineBudget).toBe(DEFAULT_INLINE_BUDGET);
    expect(migrated.viewportBudget).toBe(DEFAULT_VIEWPORT_BUDGET);
    // Built-in site rules ship with fresh installs/migrations.
    for (const builtin of BUILTIN_SITE_RULES) {
      expect(migrated.siteRules.some((r) => r.id === builtin.id)).toBe(true);
    }
  });

  it('adds 3.0 defaults for pillar E/F/G/H fields', () => {
    expect(migrated.pdfViewer).toEqual({
      enabled: true,
      defaultMode: 'bilingual',
      skipHeadersFooters: true,
      maxConcurrentPages: 3,
      autoOpen: false,
      scannedPageOcr: true,
      layoutPreset: 'auto',
    });
    expect(migrated.imageTranslate).toEqual({
      enabled: true,
      trigger: 'both',
      engine: 'llm-vision',
      maxEdgePx: DEFAULT_IMAGE_MAX_EDGE_PX,
      tessLangs: ['eng', 'chi_sim'],
    });
    expect(migrated.subtitles).toEqual({
      enabled: true,
      bilingual: 'both',
      fontSizePct: 100,
      swapSrcDst: false,
      background: 'rgba(0,0,0,.62)',
      position: 'bottom',
    });
    expect(migrated.languageDetection).toBe('auto');
    expect(migrated.selectionSpeak).toBe(true);
  });
});

/**
 * Simulated v1 reader for unit tests.
 */
function legacy10Normalize(raw: unknown): Record<string, unknown> {
  const defaults = {
    schemaVersion: 1,
    defaultDisplayMode: 'bilingual',
    autoTranslate: false,
    blacklist: [],
    defaultSourceLanguage: 'auto',
    defaultTargetLanguage: '简体中文',
    cacheEnabled: true,
    minTextLength: 6,
  };
  if (raw === null || typeof raw !== 'object') return defaults;
  const r = raw as Record<string, unknown>;
  const modes = ['original', 'translated', 'translated_hover_original', 'original_hover_translated', 'bilingual'];
  return {
    schemaVersion: 1,
    activeProviderId: typeof r.activeProviderId === 'string' ? r.activeProviderId : '',
    providers: Array.isArray(r.providers) ? r.providers : [],
    defaultDisplayMode: modes.includes(r.defaultDisplayMode as string)
      ? r.defaultDisplayMode
      : 'bilingual',
    autoTranslate: r.autoTranslate === true,
    blacklist: Array.isArray(r.blacklist)
      ? r.blacklist.filter((h): h is string => typeof h === 'string')
      : [],
    defaultSourceLanguage:
      typeof r.defaultSourceLanguage === 'string' ? r.defaultSourceLanguage : 'auto',
    defaultTargetLanguage:
      typeof r.defaultTargetLanguage === 'string' ? r.defaultTargetLanguage : '简体中文',
    cacheEnabled: r.cacheEnabled !== false,
    minTextLength:
      typeof r.minTextLength === 'number' && Number.isFinite(r.minTextLength)
        ? clamp(Math.round(r.minTextLength), 1, 200)
        : 6,
  };
}

describe('frozen v2 sample with a simulated v1 reader', () => {
  it('1.0-style normalization reads a v2 document without losing v1 fields', () => {
    const v2Doc = structuredClone(historicalV2);
    expect(v2Doc.schemaVersion).toBe(2);
    expect(v2Doc.glossary).toEqual([{ source: 'a', target: 'b' }]);
    expect(v2Doc.glossaryVersion).toBe(3);
    expect(v2Doc.failoverChain).toEqual(['my-openai']);
    const legacy = legacy10Normalize(v2Doc) as unknown as Settings;
    expect(legacy.defaultDisplayMode).toBe('translated');
    expect(legacy.autoTranslate).toBe(true);
    expect(legacy.blacklist).toEqual(['bank.example.com']);
    expect(legacy.minTextLength).toBe(9);
    expect(Array.isArray(legacy.providers)).toBe(true);
  });
});

describe('2.0 provider normalization', () => {
  it('accepts new provider types with their specific fields', () => {
    const deepl = normalizeProvider({
      id: 'd1',
      type: 'deepl',
      formality: 'more',
      baseUrl: 'https://api.deepl.com',
      apiKey: 'k',
    });
    expect(deepl?.formality).toBe('more');

    const azure = normalizeProvider({ id: 'a1', type: 'azure-translator', region: 'eastasia' });
    expect(azure?.region).toBe('eastasia');

    const native = normalizeProvider({
      id: 'n1',
      type: 'native-host',
      hostName: '',
      backend: 'ollama:qwen2.5',
      fallbackProviderId: 'd1',
    });
    expect(native?.hostName).toBe('com.skymly.polypage.gateway');
    expect(native?.backend).toBe('ollama:qwen2.5');
    expect(native?.fallbackProviderId).toBe('d1');
  });

  it('keeps unknown provider types instead of dropping them (M-56)', () => {
    const p = normalizeProvider({ id: 'x', type: 'bogus', apiKey: 'k' });
    expect(p).not.toBeNull();
    expect(p?.type).toBe('bogus');
    expect(p?.apiKey).toBe('k');
  });
});

describe('failover chain normalization', () => {
  it('drops provider ids that do not exist', () => {
    const s = normalizeSettings({
      providers: [{ id: 'a', type: 'openai-compatible', baseUrl: 'http://x' }],
      failoverChain: ['a', 'ghost', 'a'],
    });
    expect(s.failoverChain).toEqual(['a']);
  });
});

describe('glossary normalization', () => {
  it('filters incomplete entries and trims fields', () => {
    const s = normalizeSettings({
      glossary: [
        { source: ' foo ', target: ' bar ' },
        { source: '', target: 'x' },
        { source: 'y', target: '' },
        'garbage',
        { source: 'a', target: 'b', note: ' n ' },
      ],
      glossaryVersion: 4.9,
    });
    expect(s.glossary).toEqual([
      { source: 'foo', target: 'bar' },
      { source: 'a', target: 'b', note: 'n' },
    ]);
    expect(s.glossaryVersion).toBe(5);
  });
});