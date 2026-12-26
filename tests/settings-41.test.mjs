import { expect, it } from 'vitest';
import { normalizeSettings } from '../src/storage/settings';
import seed from './fixtures/settings-v5.json';
import { checkFields, checkDowngrade } from '../scripts/check-settings-41.mjs';

it('rejects using the current normalizer as the downgrade reader', () => {
  expect(() => checkDowngrade(normalizeSettings, normalizeSettings)).toThrow('independent schema v5 reader');
});

it('checks provider, packs, overlay, ASR, TM and PDF fields after serialization', () => {
  const migrated = JSON.parse(JSON.stringify(normalizeSettings(seed)));
  checkFields(migrated);
  for (const change of [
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
