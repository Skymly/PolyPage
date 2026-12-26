/**
 * Load independent 1.0, 2.0, 3.0 and 4.0 sources in that order. See
 * tests/fixtures/settings-history.md for sample provenance and invocation.
 * This executes code from the supplied directories. Only use trusted sources.
 */
import assert from 'node:assert/strict';
import { readFileSync, realpathSync } from 'node:fs';
import path from 'node:path';
import { readNormalizer } from './check-settings-41.mjs';

// Only these properties were introduced after the target reader's schema.
const additions = {
  2: ['glossary', 'glossaryVersion', 'siteRules', 'failoverChain', 'selectionTranslate', 'inlineBudget', 'viewportBudget'],
  3: ['pdfViewer', 'imageTranslate', 'subtitles', 'languageDetection', 'selectionSpeak'],
  4: ['asr', 'translationMemory', 'pdfViewer.scannedPageOcr', 'imageTranslate.tessLangs',
      'subtitles.swapSrcDst', 'subtitles.background', 'subtitles.position'],
  5: ['ocrPacks', 'imageOverlay', 'pdfViewer.layoutPreset', 'asr.streaming'],
};

function userDocument(settings) {
  const doc = JSON.parse(JSON.stringify(settings));
  if (doc.siteRules) doc.siteRules = doc.siteRules.filter(r => !r.id.startsWith('builtin-'));
  return doc;
}

const args = process.argv.slice(2);
assert.equal(args.length, 4, 'Usage: node scripts/check-settings-history.mjs <1.0> <2.0> <3.0> <4.0>');
for (const [index, dir] of args.entries()) {
  const version = index + 1;
  const next = version + 1;
  const root = realpathSync(dir);
  const manifest = JSON.parse(readFileSync(path.join(root, 'public/manifest.json'), 'utf8'));
  assert.equal(manifest.version, `${version}.0.0`, 'Wrong extension version');
  const reader = await readNormalizer(root);
  const file = new URL(`../tests/fixtures/settings-v${next}.json`, import.meta.url);
  const sample = JSON.parse(readFileSync(file, 'utf8'));
  assert.equal(sample.schemaVersion, next);
  const expected = userDocument(sample);
  expected.schemaVersion = version;
  for (const key of additions[next]) {
    const [field, sub] = key.split('.');
    const parent = sub ? expected[field] : expected;
    assert.ok(Object.hasOwn(parent, sub ?? field), `Missing fixture field: ${key}`);
    delete parent[sub ?? field];
  }
  const check = raw => assert.deepEqual(userDocument(reader(structuredClone(raw))), expected);
  check(sample);
  for (const field of ['blacklist', 'glossary', 'siteRules']) {
    if (!expected[field]) continue;
    assert.ok(expected[field].length);
    assert.throws(() => check({ ...sample, [field]: [] }), assert.AssertionError);
  }
  console.log(`PolyPage ${manifest.version} read v${next} and preserved all v${version} user fields. Corruption controls passed.`);
}
