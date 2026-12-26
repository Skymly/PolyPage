/**
 * Build pipeline for the PolyPage (Web Translator) extension.
 *
 * 1. Bundle Popup + Options HTML pages (multi-entry HTML build, may code-split).
 * 2. Bundle the background service worker as a single self-contained ES module.
 * 3. Bundle the content script as a single self-contained IIFE.
 * 4. Copy static assets (manifest.json, icons, content styles and the pinned
 *    pdf.js CMap/font data) into dist/.
 *
 * The three builds are separate because MV3 content scripts cannot be ES
 * modules and cannot load shared chunks, while the service worker is a module.
 */
import { cp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { verifyVendor, verifyManifest } from './vendor-integrity.mjs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { writeFirefoxDist, GECKO_ID } from './manifest-firefox.mjs';
import { generateIcons } from './generate-icons.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const dist = path.join(root, 'dist');

const shared = {
  target: 'chrome116',
  sourcemap: false,
  minify: true,
};

async function buildPage(name) {
  await build({
    root,
    configFile: false,
    base: './',
    publicDir: false, // static assets are copied once by copyStatic()
    build: {
      ...shared,
      outDir: `dist/${name}`,
      emptyOutDir: false,
      rolldownOptions: {
        input: { [name]: path.join(root, `src/${name}/${name}.html`) },
      },
    },
  });
  // Vite emits the HTML at <outDir>/src/<name>/<name>.html; hoist it to
  // <outDir>/<name>.html and rewrite the relative asset paths accordingly.
  const deepHtml = path.join(dist, name, 'src', name, `${name}.html`);
  if (existsSync(deepHtml)) {
    const html = (await readFile(deepHtml, 'utf8')).replace(/\.\.\/\.\.\//g, './');
    await writeFile(path.join(dist, name, `${name}.html`), html);
    await rm(path.join(dist, name, 'src'), { recursive: true, force: true });
  }
}

async function buildPages() {
  await buildPage('popup');
  await buildPage('options');
  await buildPage('offscreen');
}

/**
 * PDF bilingual reader page (3.0 pillar E). Built like popup/options, but the
 * html file name differs from the folder name (pdf-viewer.html in src/viewer).
 */
async function buildViewer() {
  await build({
    root,
    configFile: false,
    base: './',
    publicDir: false,
    build: {
      ...shared,
      outDir: 'dist/viewer',
      emptyOutDir: false,
      rolldownOptions: {
        input: { 'pdf-viewer': path.join(root, 'src/viewer/pdf-viewer.html') },
      },
    },
  });
  const deepHtml = path.join(dist, 'viewer', 'src', 'viewer', 'pdf-viewer.html');
  for (const name of ['pdf-worker.mjs', 'compat.mjs']) {
    await cp(path.join(root, 'src/viewer/pdf', name), path.join(dist, 'viewer', name));
  }
  if (existsSync(deepHtml)) {
    const html = (await readFile(deepHtml, 'utf8')).replace(/\.\.\/\.\.\//g, './');
    await writeFile(path.join(dist, 'viewer', 'pdf-viewer.html'), html);
    await rm(path.join(dist, 'viewer', 'src'), { recursive: true, force: true });
  }
}

/**
 * Verify the locally packaged pdf.js + tesseract.js vendor distribution
 * against pinned SHA-256 hashes (spec 3.0 §13 / 4.0 §7.1), then copy it
 * to dist/vendor (including nested tessdata/, cmaps/ and standard_fonts/).
 * Same-repo hashes are drift detection, not tamper-proofing.
 */
async function copyVendor(vendorDir, spec) {
  const files = Object.keys(spec.files);
  await mkdir(path.join(dist, 'vendor'), { recursive: true });
  await mkdir(path.join(dist, 'vendor', 'tessdata'), { recursive: true });
  await Promise.all(files.map(async name => {
    const dest = path.join(dist, 'vendor', name);
    await mkdir(path.dirname(dest), { recursive: true });
    await cp(path.join(vendorDir, name), dest);
  }));
  const tessLabel = spec.tesseractJsVersion ? ` + tesseract.js v${spec.tesseractJsVersion}` : '';
  console.log(`    vendor pdf.js v${spec.pdfjsVersion}${tessLabel} verified (${files.length} files) and copied`);
}

async function buildBackground() {
  await build({
    root,
    configFile: false,
    build: {
      ...shared,
      outDir: 'dist',
      emptyOutDir: false,
      lib: {
        entry: path.join(root, 'src/background/service-worker.ts'),
        formats: ['es'],
        fileName: () => 'background.js',
      },
      rolldownOptions: {
        output: { codeSplitting: false },
      },
    },
  });
}

async function buildContent() {
  await build({
    root,
    configFile: false,
    build: {
      ...shared,
      outDir: 'dist',
      emptyOutDir: false,
      lib: {
        name: 'PolyPageContent',
        entry: path.join(root, 'src/content/index.ts'),
        formats: ['iife'],
        fileName: () => 'content.js',
      },
      rolldownOptions: {
        output: { codeSplitting: false },
      },
    },
  });
}

async function copyStatic() {
  await generateIcons(path.join(root, 'public/icons'));
  await cp(path.join(root, 'public/manifest.json'), path.join(dist, 'manifest.json'));
  await cp(path.join(root, 'public/icons'), path.join(dist, 'icons'), { recursive: true });
  await mkdir(path.join(dist, 'styles'), { recursive: true });
  await cp(path.join(root, 'src/styles/content.css'), path.join(dist, 'styles/content.css'));
}

async function verifyDist(dir, spec) {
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
  const missing = [];
  for (const rel of required) {
    const p = path.join(dir, rel);
    if (!existsSync(p)) missing.push(rel);
  }
  if (missing.length > 0) {
    throw new Error(`dist verification failed, missing: ${missing.join(', ')}`);
  }
  await verifyManifest(dir);
  await verifyVendor(path.join(dir, 'vendor'), spec);
}

const vendorDir = path.join(root, 'vendor');
const spec = JSON.parse(await readFile(path.join(root, 'scripts/vendor-hashes.json'), 'utf8'));
await verifyVendor(vendorDir, spec);
const { build } = await import('vite');
await rm(dist, { recursive: true, force: true });
console.log('[1/7] Building popup/options pages...');
await buildPages();
console.log('[2/7] Building PDF viewer page...');
await buildViewer();
console.log('[3/7] Building background service worker...');
await buildBackground();
console.log('[4/7] Building content script...');
await buildContent();
console.log('[5/7] Generating icons + copying static assets + verifying vendor pdf.js / tesseract...');
await copyStatic();
await copyVendor(vendorDir, spec);
console.log('[6/7] Verifying dist...');
await verifyDist(dist, spec);
console.log('[7/7] Writing dist-firefox/ (gecko.id + event-page background)...');
const fx = await writeFirefoxDist(dist, path.join(root, 'dist-firefox'));
await verifyDist(fx.outDir, spec);
const fxManifest = JSON.parse(await readFile(path.join(fx.outDir, 'manifest.json'), 'utf8'));
if (fxManifest.browser_specific_settings?.gecko?.id !== GECKO_ID) {
  throw new Error('dist-firefox manifest missing gecko.id');
}
if (!Array.isArray(fxManifest.background?.scripts) || fxManifest.background.scripts.length === 0) {
  throw new Error('dist-firefox manifest missing background.scripts');
}
console.log(`Build complete: dist/ (Chrome/Edge) and ${fx.outDir} (Firefox, ${fx.geckoId}) are ready.`);
