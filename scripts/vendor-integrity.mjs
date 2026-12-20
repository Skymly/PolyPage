import { createHash } from 'node:crypto';
import { readFile, stat } from 'node:fs/promises';
import path from 'node:path';

export const requiredNotices = [
  'LICENSE', 'tesseract.LICENSE', 'tesseract.js.LICENSE.md', 'tessdata.LICENSE',
  'worker.min.js.LICENSE.txt', 'tesseract.min.js.LICENSE.txt',
  'cmaps/LICENSE', 'standard_fonts/LICENSE_FOXIT', 'standard_fonts/LICENSE_LIBERATION',
];
export const trainingFiles = ['tessdata/eng.traineddata', 'tessdata/chi_sim.traineddata'];

export async function verifyVendor(dir, spec) {
  for (const name of [...requiredNotices, ...trainingFiles]) {
    if (!spec.files?.[name]) throw new Error(`Missing vendor pin: ${name}`);
  }
  await Promise.all(Object.entries(spec.files).map(async ([name, expected]) => {
    const file = path.join(dir, name);
    const bytes = await readFile(file);
    const digest = createHash('sha256').update(bytes).digest('hex');
    if (!bytes.length || digest !== expected) throw new Error(`vendor hash mismatch for ${name}: expected ${expected}, got ${digest}`);
  }));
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
    if (!(await stat(path.join(dir, name))).size) throw new Error(`Manifest references empty file: ${name}`);
  }
}
