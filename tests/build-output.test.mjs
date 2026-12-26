import { spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { inflateSync } from 'node:zlib';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { requiredNotices, verifyManifest } from '../scripts/vendor-integrity.mjs';

const root = mkdtempSync(path.join(tmpdir(), 'pp-isolated-build-'));
const local = name => path.join(root, name);
const read = name => readFileSync(local(name));
const manifest = JSON.parse(readFileSync('public/manifest.json', 'utf8'));
function build(corrupt) {
  const args = corrupt ? ['--import', new URL('./fixtures/corrupt-dist.mjs', import.meta.url).href] : [];
  const run = spawnSync(process.execPath, [...args, 'scripts/build.mjs'], {
    cwd: root, encoding: 'utf8', env: { ...process.env, TEST_DEST: corrupt ?? '' },
  });
  if (run.error) throw run.error;
  return run;
}
beforeAll(() => {
  for (const name of ['public', 'src', 'vendor', 'package.json', 'tsconfig.json']) {
    cpSync(name, local(name), { recursive: true });
  }
  mkdirSync(local('scripts'));
  for (const name of ['build.mjs', 'vendor-integrity.mjs', 'manifest-firefox.mjs', 'generate-icons.mjs', 'vendor-hashes.json']) {
    cpSync(`scripts/${name}`, local(`scripts/${name}`));
  }
  symlinkSync(path.resolve('node_modules'), local('node_modules'), 'junction');
});
afterAll(() => {
  if (existsSync(local('node_modules'))) unlinkSync(local('node_modules'));
  rmSync(root, { recursive: true, force: true, maxRetries: 4 });
});

it.each(requiredNotices)('fails the actual build on missing %s', file => {
  const src = local(`vendor/${file}`);
  renameSync(src, `${src}.bak`);
  try {
    const run = build();
    expect(run.status).toBe(1);
    expect(run.stderr).toContain(path.basename(file));
  } finally { renameSync(`${src}.bak`, src); }
});
it('rejects damaged training data before generating bundles', () => {
  const src = local('vendor/tessdata/eng.traineddata');
  const original = readFileSync(src);
  writeFileSync(src, original.subarray(0, -1));
  try {
    const run = build();
    expect(run.status).toBe(1);
    expect(run.stderr).toMatch(/hash mismatch for tessdata\/eng/);
    expect(run.stdout).not.toContain('[1/7]');
  } finally { writeFileSync(src, original); }
});
it.each(['dist', 'dist-firefox'])('detects damage in the final %s', dest => {
  const run = build(dest);
  expect(run.status, run.stderr).toBe(1);
  expect(run.stderr).toMatch(/hash mismatch for tessdata\/eng/);
  expect(run.stdout).toContain(dest === 'dist' ? '[6/7]' : '[7/7]');
}, 30000);
it('rejects 133 characters, and accepts 132', async () => {
  for (const length of [133, 132]) {
    writeFileSync(local('public/manifest.json'), JSON.stringify({ ...manifest, description: 'a'.repeat(length) }));
    if (length > 132) {
      const run = build();
      expect(run.status).toBe(1);
      expect(run.stderr).toMatch(/description.*132/);
    } else {
      const run = build();
      expect(run.status, run.stderr).toBe(0);
      for (const dir of ['dist', 'dist-firefox']) {
        await verifyManifest(local(dir));
        expect(JSON.parse(read(`${dir}/manifest.json`)).description.length).toBe(132);
        expect(existsSync(local(`${dir}/vendor/tesseract-core-simd-lstm.wasm`))).toBe(false);
        for (const file of requiredNotices) {
          expect(read(`${dir}/vendor/${file}`).equals(read(`vendor/${file}`)), file).toBe(true);
        }
        for (const file of ['worker.min.js.LICENSE.txt', 'tesseract.min.js.LICENSE.txt']) {
          expect(read(`${dir}/vendor/${file}`).equals(readFileSync(`node_modules/tesseract.js/dist/${file}`))).toBe(true);
        }
      }
    }
  }
}, 60000);

it('composites generated PNG edges with straight alpha at every size', async () => {
  const { generateIcons } = await import('../scripts/generate-icons.mjs');
  await generateIcons(local('sample'));
  let partial = 0;
  for (const size of [16, 32, 48, 128]) {
    const png = read(`sample/icon${size}.png`);
    const pixels = inflateSync(png.subarray(41, 41 + png.readUInt32BE(33)));
    const row = size * 4 + 1;
    const pixel = (x, y) => Array.from(pixels.subarray(y * row + 1 + 4 * x, y * row + 5 + 4 * x));
    expect(pixel(0, 0)).toEqual([0, 0, 0, 0]);
    expect(pixel(size / 2, size / 2)).toEqual([255, 255, 255, 255]);
    expect(pixel(size / 2, 0)).toEqual([79, 70, 229, 255]);
    for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) {
      const [r,g,b,a] = pixel(x,y);
      if (!a || a === 255) continue;
      partial++;
      for (const base of [0, 255]) {
        const composite = c => Math.round(base + (c - base) * a / 255);
        expect([r,g,b].map(composite)).toEqual([79,70,229].map(composite));
      }
    }
  }
  expect(partial).toBe(288);
});
