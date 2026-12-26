import { createHash } from 'node:crypto';
import { readFile, stat } from 'node:fs/promises';
import path from 'node:path';

export const requiredNotices = [
  'LICENSE', 'tesseract.LICENSE', 'tesseract.js.LICENSE.md', 'tessdata.LICENSE',
  'worker.min.js.LICENSE.txt', 'tesseract.min.js.LICENSE.txt', 'tesseract-notices.txt',
  'cmaps/LICENSE', 'standard_fonts/LICENSE_FOXIT', 'standard_fonts/LICENSE_LIBERATION',
];
export const trainingFiles = ['tessdata/eng.traineddata', 'tessdata/chi_sim.traineddata'];

export async function verifyVendor(dir, spec) {
  for (const name of [...requiredNotices, ...trainingFiles]) {
    if (!spec.files?.[name]) throw new Error(`Missing vendor pin: ${name}`);
  }
  // Finish all pending reads before the staging directory can be rolled
  // back. A rejected Promise.all would leave other file handles in use.
  const checks = await Promise.allSettled(Object.entries(spec.files).map(async ([name, expected]) => {
    const file = path.join(dir, name);
    const bytes = await readFile(file);
    const digest = createHash('sha256').update(bytes).digest('hex');
    if (!bytes.length || digest !== expected) throw new Error(`vendor hash mismatch for ${name}: expected ${expected}, got ${digest}`);
  }));
  const failed = checks.find(result => result.status === 'rejected');
  if (failed) throw failed.reason;
}

export async function verifyManifest(dir) {
  const manifest = JSON.parse(await readFile(path.join(dir, 'manifest.json'), 'utf8'));
  if (typeof manifest.description !== 'string' || !manifest.description.trim() || manifest.description.length > 132) {
    throw new Error('Manifest description must be 1–132 characters');
  }
  const referenced = [
    manifest.background?.service_worker, ...manifest.background?.scripts ?? [],
    ...manifest.content_scripts?.flatMap(item => [...item.js ?? [], ...item.css ?? []]) ?? [],
    manifest.action?.default_popup, manifest.options_page, ...Object.values(manifest.icons ?? {}),
    ...Object.values(manifest.action?.default_icon ?? {}),
  ].filter(Boolean);
  for (const name of referenced) {
    const info = await stat(path.join(dir, name));
    if (!info.isFile() || !info.size) throw new Error(`Manifest references empty file: ${name}`);
  }
  return manifest;
}

export async function verifyDist(dir, spec) {
  const required = [
    'manifest.json',
    'background.js',
    'content.js',
    'popup/popup.html',
    'options/options.html',
    'offscreen/offscreen.html',
    'viewer/pdf-viewer.html',
    'viewer/pdf-worker.mjs',
    'viewer/compat.mjs',
    'vendor/pdf.min.mjs',
    'vendor/pdf.worker.min.mjs',
    'vendor/cmaps/UniGB-UCS2-H.bcmap',
    'vendor/standard_fonts/LiberationSans-Regular.ttf',
    'vendor/tesseract.esm.min.js',
    'vendor/tesseract-worker.min.js',
    'vendor/tesseract-core-simd-lstm.wasm.js',
    'vendor/tessdata/eng.traineddata',
    'vendor/tessdata/chi_sim.traineddata',
    'styles/content.css',
    'icons/icon16.png',
    'icons/icon32.png',
    'icons/icon48.png',
    'icons/icon128.png',
  ];
  // Follow the generated HTML entry points as well as the manifest. Vite
  // hashes their JS/CSS filenames, so a fixed list cannot cover them.
  for (const html of required.filter(name => name.endsWith('.html'))) {
    const page = await readFile(path.join(dir, html), 'utf8');
    const resources = [...page.matchAll(/<(script|link)\b[^>]*?\b(?:src|href)="([^"]+)"/gi)];
    if (!resources.some(([, tag]) => tag === 'script')) throw Error(`Missing entry script in ${html}`);
    for (const [, , url] of resources) required.push(path.join(path.dirname(html), url));
  }
  const missing = [];
  for (const rel of required) {
    const p = path.join(dir, rel);
    const info = await stat(p).catch(error => {
      if (error.code !== 'ENOENT') throw error;
    });
    if (!info?.isFile() || !info.size) missing.push(rel);
  }
  if (missing.length > 0) {
    throw new Error(`dist verification failed, missing: ${missing.join(', ')}`);
  }
  const manifest = await verifyManifest(dir);
  await verifyVendor(path.join(dir, 'vendor'), spec);
  return manifest;
}
