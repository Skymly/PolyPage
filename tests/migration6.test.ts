/**
 * Schema v6 migration tests (spec 4.2 §9.3, §12.1):
 *  - v5 -> v6 migration only adds defaults and never clears existing fields;
 *  - scripts/check-settings-41.mjs separately checks the original reader.
 */
import { describe, expect, it } from 'vitest';
import { normalizeSettings } from '../src/storage/settings';
import historicalV5 from './fixtures/settings-v5.json';

const v5Settings = {
  ...historicalV5,
  siteRules: [
    { id:'user-rule', match:['example.com','*.example.org'], minTextLength:9, enabled:true,
      includeSelectors:['article','.copy'], excludeSelectors:['aside'], subtitleSelectors:['.captions'], viewportOnly:true },
    { id:'off', match:['off.example.org'], enabled:false, minTextLength:17, excludeSelectors:['.banner'] },
  ],
};

describe('v5 -> v6 migration', () => {
  const migrated = normalizeSettings(v5Settings);

  it('bumps schemaVersion to 6', () => {
    expect(migrated.schemaVersion).toBe(6);
  });

  it('keeps every existing v5 field intact', () => {
    expect(migrated.activeProviderId).toBe('my-openai');
    expect(migrated.providers[0].apiKey).toBe('sk-test-420');
    expect(migrated.defaultDisplayMode).toBe('inline');
    expect(migrated.autoTranslate).toBe(true);
    expect(migrated.minTextLength).toBe(7);
    expect(migrated.glossary).toEqual([{ source: 'model', target: '模型' }]);
    expect(migrated.selectionTranslate).toBe('alt');
    expect(migrated.pdfViewer.scannedPageOcr).toBe(false);
    expect(migrated.pdfViewer.layoutPreset).toBe('columns');
    expect(migrated.imageTranslate.engine).toBe('tesseract-wasm');
    expect(migrated.subtitles.swapSrcDst).toBe(true);
    expect(migrated.asr.enabled).toBe(false);
    expect(migrated.asr.streaming).toBe(true);
    expect(migrated.translationMemory.enabled).toBe(true);
    expect(migrated.ocrPacks.extraLangs).toEqual(['fra']);
    expect(migrated.imageOverlay.enabled).toBe(true);
  });

  it('adds 4.2 outputSanitize defaults without touching stored fields', () => {
    expect(migrated.outputSanitize).toEqual({
      enabled: true,
      stripThink: true,
      stripCodeFences: false,
    });
  });
});

describe('v6 is additive over v5 (M-93)', () => {
  it('keeps the v5 seed and only adds 4.2 fields', () => {
    const v6 = normalizeSettings(v5Settings);
    const { schemaVersion: _ignored, siteRules, ...seed } = v5Settings;
    expect(v6).toMatchObject(seed);
    const users = v6.siteRules.filter(r => !r.id.startsWith('builtin-'));
    expect(users).toEqual(siteRules);
    for (const corruption of [{enabled:false},{minTextLength:12},{match:['other.test']},{includeSelectors:['p']},
      {excludeSelectors:[]},{subtitleSelectors:[]},{viewportOnly:false}]) {
      expect([{...users[0],...corruption},...users.slice(1)]).not.toEqual(siteRules);
    }
    expect(v6.schemaVersion).toBe(6);
    expect(v6.outputSanitize).toEqual({
      enabled: true,
      stripThink: true,
      stripCodeFences: false,
    });
  });
});
