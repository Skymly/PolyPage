/**
 * Produce dist-firefox/ from a completed Chrome/Edge dist/ by merging
 * browser_specific_settings.gecko.id (spec 4.0 §8.2 / M9).
 *
 * Chrome/Edge continue to load dist/. Firefox temporary load uses dist-firefox/.
 */
import { cp, readFile, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { stagePackages } from './package-output.mjs';

export const GECKO_ID = 'polypage@skymly.com';
export const GECKO_MIN_VERSION = '121.0';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

export async function writeFirefoxDist(
  distDir = path.join(root, 'dist'),
  outDir = path.join(root, 'dist-firefox'),
) {
  if (path.resolve(distDir) === path.resolve(outDir)) throw Error('Firefox output must be separate from Chrome dist');
  await stagePackages([outDir], candidate => prepareFirefoxDist(distDir, candidate));
  return { outDir, geckoId: GECKO_ID };
}

export async function prepareFirefoxDist(distDir, candidate, onVerified) {
  if (!existsSync(path.join(distDir, 'manifest.json'))) {
    throw new Error(`Chrome dist missing at ${distDir}; run scripts/build.mjs first`);
  }
  const { verifyDist } = await import('./vendor-integrity.mjs');
  const pins = JSON.parse(await readFile(path.join(root, 'scripts/vendor-hashes.json'), 'utf8'));
  const manifest = await verifyDist(distDir, pins);
  if (manifest.background?.service_worker !== 'background.js' || manifest.background.type !== 'module') {
    throw Error('Expected Chrome background.service_worker module');
  }
  manifest.browser_specific_settings = {
    gecko: {
      id: GECKO_ID,
      strict_min_version: GECKO_MIN_VERSION,
    },
  };
  // Firefox MV3 event-page form: scripts + type=module. Chrome dist keeps
  // service_worker. Same background.js bundle works in both.
  const sw = manifest.background.service_worker;
  manifest.background = { scripts: [sw], type: 'module' };
  // Firefox event pages can new Worker; they do not implement chrome.offscreen.
  if (Array.isArray(manifest.permissions)) {
    manifest.permissions = manifest.permissions.filter((p) => p !== 'offscreen');
  }
  onVerified?.();
  await cp(distDir, candidate, { recursive: true });
  await writeFile(path.join(candidate, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`);
  const verified = await verifyDist(candidate, pins);
  if (verified.browser_specific_settings?.gecko?.id !== GECKO_ID ||
      verified.background?.scripts?.length !== 1 || verified.background.scripts[0] !== sw ||
      'service_worker' in verified.background || verified.permissions?.includes('offscreen')) {
    throw Error('Invalid Firefox manifest');
  }
}

const invokedDirectly = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (invokedDirectly) {
  try {
    const result = await writeFirefoxDist();
    console.log(`Firefox MV3 package ready: ${result.outDir} (gecko.id=${result.geckoId})`);
  } catch (error) {
    // On Windows, Node 24 can hang joining a V8 compiler thread during
    // uncaught exception shutdown. Report the failure and let Node drain.
    console.error(error);
    process.exitCode = 1;
  }
}
