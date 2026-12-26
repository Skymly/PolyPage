/**
 * Vendor sync for locally packaged pdf.js + tesseract.js (spec 3.0 §13 / 4.0 §7.1).
 *
 * Copies pinned build artifacts from node_modules into vendor/ and re-pins
 * their SHA-256 hashes in scripts/vendor-hashes.json. scripts/build.mjs
 * refuses to build when vendor files drift from the pinned hashes.
 *
 * Same-repo hashes are drift detection, not tamper-proofing: anyone who can
 * change vendor/ can change the pin file. Do not treat this as a signing
 * infrastructure.
 *
 * Tessdata language packs (eng + chi_sim) are data files, not remote code.
 * They are downloaded from tesseract-ocr/tessdata_fast when missing
 * (jsDelivr CDN is a fallback for the same GitHub files). Review upstream
 * digests independently in tessdata-targets.json before a deliberate upgrade.
 * A missing pin in the generated inventory never grants trust in local bytes.
 *
 *   npm install --save-dev pdfjs-dist@<version>
 *   npm install --save-dev tesseract.js@<version>
 *   node scripts/sync-vendor.mjs
 */
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFile, mkdir, mkdtemp, readdir, readFile, rename, writeFile, stat, rm } from 'node:fs/promises';
import { trainingFiles, verifyVendor } from './vendor-integrity.mjs';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const live = path.join(root, 'vendor');
const pdfSrc = path.join(root, 'node_modules', 'pdfjs-dist');
const tessSrc = path.join(root, 'node_modules', 'tesseract.js');
const coreSrc = path.join(root, 'node_modules', 'tesseract.js-core');

/** Official tessdata_fast; jsDelivr is the same GitHub files (CDN fallback). */
const TESSDATA_URLS = (lang) => [
  `https://github.com/tesseract-ocr/tessdata_fast/raw/main/${lang}.traineddata`,
  `https://cdn.jsdelivr.net/gh/tesseract-ocr/tessdata_fast@main/${lang}.traineddata`,
];
const MIN_TRAINEDDATA_BYTES = 100_000;
const CURL = process.platform === 'win32' ? 'curl.exe' : 'curl';

const pdfFiles = [
  { from: path.join(pdfSrc, 'build', 'pdf.min.mjs'), to: 'pdf.min.mjs' },
  { from: path.join(pdfSrc, 'build', 'pdf.worker.min.mjs'), to: 'pdf.worker.min.mjs' },
];

function pickTesseractCore() {
  const preferred = [
    'tesseract-core-simd-lstm.wasm.js',
    'tesseract-core-simd.wasm.js',
    'tesseract-core-lstm.wasm.js',
    'tesseract-core.wasm.js',
  ];
  for (const name of preferred) {
    if (existsSync(path.join(coreSrc, name))) return name;
  }
  throw new Error('tesseract.js-core WASM wrapper not found in node_modules');
}

async function ensureDirectories(base, names) {
  const dirs = new Set(names.map(name => path.dirname(path.join(base, name))));
  for (const dir of dirs) await mkdir(dir, { recursive: true });
}

async function copyToVendor(vendor, from, rel) {
  const dest = path.join(vendor, rel);
  if (rel === 'tesseract-notices.txt') {
    return writeFile(dest, (await readFile(from, 'utf8')).replaceAll('\r\n', '\n'));
  }
  if (rel === 'tesseract-worker.min.js' || rel === 'tesseract.esm.min.js') {
    const text = await readFile(from, 'utf8');
    const directive = `\n//# sourceMappingURL=${path.basename(from)}.map`;
    const code = text.trimEnd();
    if (!code.endsWith(directive)) throw Error(`Review source map treatment for ${rel}`);
    const notice = '/*! PolyPage removed the trailing source map reference for offline packaging. */\n';
    return writeFile(dest, notice + code.slice(0, -directive.length) + text.slice(code.length));
  }
  // Keep the two pdf.js notices reproducible in Git without trailing whitespace.
  if (rel === 'cmaps/LICENSE' || rel === 'standard_fonts/LICENSE_LIBERATION') {
    const text = await readFile(from, 'utf8');
    return writeFile(dest, text.replace(/[ \t]+$/gm, '').trimEnd() + '\n');
  }
  await copyFile(from, dest);
}

function curlDownload(url, dest, maxTimeSec = 600) {
  return new Promise((resolve, reject) => {
    const args = [
      '-L',
      '--fail',
      '--retry',
      '5',
      '--retry-delay',
      '2',
      '--retry-all-errors',
      '--connect-timeout',
      '20',
      '--max-time',
      String(maxTimeSec),
      '-o',
      dest,
      url,
    ];
    const child = spawn(CURL, args, { stdio: ['ignore', 'inherit', 'inherit'] });
    child.on('error', reject);
    child.on('close', (code) => {
      if (code === 0) resolve();
      else reject(new Error(`${CURL} exit ${code} for ${url}`));
    });
  });
}

async function download(urls, dest, expected) {
  let lastErr;
  for (const url of urls) {
    try {
      console.log(`  downloading ${url}`);
      await curlDownload(url, dest);
      const size = (await stat(dest)).size;
      if (size < MIN_TRAINEDDATA_BYTES) {
        throw new Error(`${url} too small (${size} bytes); refusing to keep`);
      }
      if (await sha256File(dest) !== expected) throw new Error(`tessdata hash mismatch for ${url}`);
      return size;
    } catch (e) {
      lastErr = e;
      await rm(dest, { force: true });
      console.warn(`  download failed: ${e instanceof Error ? e.message : e}`);
    }
  }
  throw lastErr;
}

const pdfPkg = JSON.parse(await readFile(path.join(pdfSrc, 'package.json'), 'utf8'));
const tessPkg = JSON.parse(await readFile(path.join(tessSrc, 'package.json'), 'utf8'));
const coreName = pickTesseractCore();

// Source maps identify the bundled modules. The license texts come from
// the exact npm archives in the upstream 7.0.0 lockfile, including build
// dependencies that are not installed in this extension's node_modules.
if (tessPkg.version !== '7.0.0') throw Error('Review tesseract-notices.txt before changing Tesseract.js');
const tessFiles = [
  { from: path.join(root, 'scripts/tesseract-notices.txt'), to: 'tesseract-notices.txt' },
  { from: path.join(tessSrc, 'dist', 'tesseract.esm.min.js'), to: 'tesseract.esm.min.js' },
  { from: path.join(tessSrc, 'dist', 'worker.min.js'), to: 'tesseract-worker.min.js' },
  { from: path.join(coreSrc, coreName), to: 'tesseract-core-simd-lstm.wasm.js' },
  { from: path.join(coreSrc, 'LICENSE'), to: 'tesseract.LICENSE' },
  { from: path.join(tessSrc, 'LICENSE.md'), to: 'tesseract.js.LICENSE.md' },
  ...['worker.min.js.LICENSE.txt', 'tesseract.min.js.LICENSE.txt'].map(to => ({
    from: path.join(tessSrc, 'dist', to), to,
  })),
];
pdfFiles.push({ from: path.join(pdfSrc, 'LICENSE'), to: 'LICENSE' });
for (const dir of ['cmaps', 'standard_fonts']) {
  for (const file of await readdir(path.join(pdfSrc, dir))) {
    pdfFiles.push({ from: path.join(pdfSrc, dir, file), to: `${dir}/${file}` });
  }
}

const hashesPath = path.join(root, 'scripts', 'vendor-hashes.json');
const targets = JSON.parse(await readFile(path.join(root, 'scripts/tessdata-targets.json'), 'utf8'));

async function sha256File(file) {
  return createHash('sha256').update(await readFile(file)).digest('hex');
}

async function prepare(vendor) {
  const files = [...pdfFiles, ...tessFiles];
  const names = [...files.map(f => f.to), ...trainingFiles, 'tessdata.LICENSE'].sort();
  await ensureDirectories(vendor, names);
  for (const rel of trainingFiles) {
    const expected = targets[rel];
    if (!/^[a-f0-9]{64}$/.test(expected ?? '')) throw new Error(`Missing reviewed digest for ${rel}`);
    const source = path.join(live, rel);
    const staged = path.join(vendor, rel);
    if (existsSync(source) && await sha256File(source) === expected) {
      await copyToVendor(vendor, source, rel);
    } else {
      await download(TESSDATA_URLS(path.basename(rel, '.traineddata')), staged, expected);
    }
    if (await sha256File(staged) !== expected) throw new Error(`tessdata hash mismatch for ${rel}`);
  }
  // Let independent copies overlap, but wait for all writes before cleanup
  // if any source is missing. Publishing and rollback stay ordered.
  const copies = await Promise.allSettled(files.map(({ from, to }) => copyToVendor(vendor, from, to)));
  const failure = copies.find(copy => copy.status === 'rejected');
  if (failure) throw failure.reason;
  await writeFile(
    path.join(vendor, 'tessdata.LICENSE'),
    'These language data files (eng.traineddata, chi_sim.traineddata) come from\n'
      + 'https://github.com/tesseract-ocr/tessdata_fast\n'
      + 'and are licensed under the Apache License, Version 2.0.\n\n'
      + 'The Apache License 2.0 text is also in vendor/LICENSE and vendor/tesseract.LICENSE.\n',
  );
  const pinned = {
    _comment:
      'SHA-256 hashes of the pdf.js + tesseract.js vendor distribution (including tessdata_fast language packs). Drift detection only (same-repo pins, not tamper-proof). scripts/build.mjs refuses to build when a file changes without a matching hash update. Hashes are of git blob bytes (vendor/** is -text in .gitattributes).',
    pdfjsVersion: pdfPkg.version, tesseractJsVersion: tessPkg.version, files: {},
  };
  for (const name of names) {
    pinned.files[name] = await sha256File(path.join(vendor, name));
  }
  await verifyVendor(vendor, pinned);
  return pinned;
}

// Keep the old files and pin inventory until all inputs have been verified.
const staging = await mkdtemp(path.join(root, '.vendor-stage-'));
const vendor = path.join(staging, 'vendor');
let keepBackups = false;
try {
  const pinned = await prepare(vendor);
  const inventory = path.join(staging, 'vendor-hashes.json');
  await writeFile(inventory, JSON.stringify(pinned, null, 2) + '\n');
  await ensureDirectories(live, Object.keys(pinned.files));
  const changed = [];
  try {
    for (const [rel, digest] of Object.entries(pinned.files)) {
      const dest = path.join(live, rel);
      const exists = existsSync(dest);
      if (exists && await sha256File(dest) === digest) continue;
      const backup = exists ? path.join(staging, `old-${changed.length}`) : null;
      if (backup) await copyFile(dest, backup);
      await rename(path.join(vendor, rel), dest);
      changed.push({ dest, backup });
    }
    await rename(inventory, hashesPath);
  } catch (error) {
    keepBackups = true;
    for (const { dest, backup } of changed.reverse()) {
      if (backup) await rename(backup, dest);
      else await rm(dest, { force: true });
    }
    keepBackups = false;
    throw error;
  }
  console.log(`vendor synced: pdfjs-dist ${pdfPkg.version}, tesseract.js ${tessPkg.version} (${Object.keys(pinned.files).length} files pinned)`);
} finally {
  if (!keepBackups) await rm(staging, { recursive: true, force: true });
  else console.error(`Restore incomplete. Backups: ${staging}`);
}
