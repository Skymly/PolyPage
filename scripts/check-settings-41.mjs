/**
 * Usage: node scripts/check-settings-41.mjs <trusted-4.1-source-directory>
 * The synthetic seed is the v5Settings literal from d05f66f:tests/migration6.test.ts.
 * Both readers run from source. No browser profile or user settings are opened.
 */
import assert from 'node:assert/strict';
import { readFileSync, realpathSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const seed = JSON.parse(readFileSync(path.join(root, 'tests/fixtures/settings-v5.json'), 'utf8'));
const serialize = data => JSON.parse(JSON.stringify(data));

// Compare every field present in the v5 seed, allowing later schema additions.
function checkSeed(actual, expected, field) {
  if (Array.isArray(expected)) {
    assert.ok(Array.isArray(actual), `Changed ${field}`);
    assert.equal(actual.length, expected.length, `Changed ${field}.length`);
    expected.forEach((item, index) => checkSeed(actual[index], item, `${field}[${index}]`));
  } else if (expected && typeof expected === 'object') {
    assert.ok(actual && typeof actual === 'object' && !Array.isArray(actual), `Changed ${field}`);
    for (const [name, value] of Object.entries(expected)) checkSeed(actual[name], value, `${field}.${name}`);
  } else {
    assert.deepEqual(actual, expected, `Changed ${field}`);
  }
}

export function checkFields(settings) {
  for (const [name, expected] of Object.entries(seed)) {
    if (name === 'schemaVersion') continue;
    const value = name === 'siteRules'
      ? settings.siteRules?.filter(rule => !rule.id.startsWith('builtin-'))
      : settings[name];
    checkSeed(value, expected, name);
  }
}

export function checkDowngrade(upgrade, oldRead) {
  const original = oldRead(serialize(seed));
  assert.equal(original.schemaVersion, 5, 'Expected an independent schema v5 reader');
  checkFields(original);
  const migrated = serialize(upgrade(serialize(seed)));
  assert.equal(migrated.schemaVersion, 6);
  assert.ok(migrated.outputSanitize.enabled);
  checkFields(migrated);
  function roundTrip(document) {
    const restored = oldRead(serialize(document));
    assert.equal(restored.schemaVersion, 5);
    assert.equal(restored.outputSanitize, undefined);
    checkFields(restored);
  }
  roundTrip(migrated);
  for (const key of ['blacklist', 'glossary', 'siteRules']) {
    assert.ok(seed[key].length, `Empty fixture for ${key}`);
    const broken = serialize(migrated);
    broken[key] = [];
    assert.throws(() => roundTrip(broken), new RegExp(`Changed ${key}`), `Lost ${key} went undetected`);
  }
  for (const key of ['providers', 'ocrPacks', 'imageOverlay', 'asr', 'pdfViewer']) {
    const broken = serialize(migrated);
    delete broken[key];
    assert.throws(() => roundTrip(broken), `Missing ${key} went undetected`);
  }
}

export async function readNormalizer(dir) {
  const { createServer } = await import('vite');
  const server = await createServer({
    root: dir, configFile: false, envFile: false, logLevel: 'silent', appType: 'custom',
    server: { middlewareMode: true, hmr: false, watch: null },
  });
  try {
    return (await server.ssrLoadModule('/src/storage/settings.ts')).normalizeSettings;
  } finally {
    await server.close();
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const dir = process.argv[2] && realpathSync(process.argv[2]);
  if (!dir || dir === realpathSync(root)) throw Error('A separate, verified PolyPage 4.1 source directory is required');
  const manifest = JSON.parse(readFileSync(path.join(dir, 'public/manifest.json'), 'utf8'));
  assert.match(manifest.version, /^4\.1\.\d+$/, 'Wrong extension version');
  const [upgrade, oldRead] = await Promise.all([readNormalizer(root), readNormalizer(dir)]);
  checkDowngrade(upgrade, oldRead);
  console.log('PolyPage', manifest.version, 'read the serialized v6 document; eight corruption controls failed as expected.');
}
