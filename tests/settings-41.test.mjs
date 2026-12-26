import { expect, it } from 'vitest';
import { normalizeSettings } from '../src/storage/settings';
import seed from './fixtures/settings-v5.json';
import { checkFields, checkDowngrade } from '../scripts/check-settings-41.mjs';

it('rejects using the current normalizer as the downgrade reader', () => {
  expect(() => checkDowngrade(normalizeSettings, normalizeSettings)).toThrow('independent schema v5 reader');
});

it('accepts a simulated v5 reader that preserves every original field', () => {
  function readV5(document) {
    const { outputSanitize, ...rest } = document;
    return { ...rest, schemaVersion: 5 };
  }
  expect(() => checkDowngrade(normalizeSettings, readV5)).not.toThrow();
});

// This fault-injection reader verifies the guard itself. A historical
// downgrade still requires the separate checkout accepted by the CLI.
it.each(['blacklist', 'glossary', 'siteRules'])('detects losing %s only on the v6 read', field => {
  const mock = document => {
    const { outputSanitize, ...rest } = document;
    return { ...rest, schemaVersion: 5, ...(document.schemaVersion === 6 ? { [field]: [] } : {}) };
  };
  expect(seed[field].length).toBeGreaterThan(0);
  expect(() => checkDowngrade(normalizeSettings, mock)).toThrow(new RegExp(`Changed ${field}`));
});

it('checks provider, packs, overlay, ASR, TM and PDF fields after serialization', () => {
  const migrated = JSON.parse(JSON.stringify(normalizeSettings(seed)));
  checkFields(migrated);
  for (const change of [
    s => { s.blacklist = []; },
    s => { s.glossary = []; },
    s => { s.siteRules = []; },
    s => { s.siteRules[0].enabled = false; },
    s => { s.autoTranslate = false; },
    s => { s.subtitles.position = 'bottom'; },
    s => { s.providers[0].apiKey = ''; },
    s => { s.providers[0].headers = {}; },
    s => { s.ocrPacks.extraLangs = []; },
    s => { s.imageOverlay.enabled = false; },
    s => { s.asr.streaming = false; },
    s => { s.translationMemory.maxEntries = 5000; },
    s => { s.pdfViewer.layoutPreset = 'auto'; },
  ]) {
    const document = structuredClone(migrated);
    change(document);
    expect(() => checkFields(document)).toThrow(/Changed/);
  }
});
