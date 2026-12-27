import { execFileSync, spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { inflateSync } from 'node:zlib';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { requiredNotices, verifyManifest } from '../scripts/vendor-integrity.mjs';

const root = mkdtempSync(path.join(tmpdir(), 'pp-isolated-build-'));
const local = name => path.join(root, name);
const read = name => readFileSync(local(name));
const manifest = JSON.parse(readFileSync('public/manifest.json', 'utf8'));
function build(corrupt, cwd = root) {
  const args = corrupt ? ['--import', new URL('./fixtures/corrupt-dist.mjs', import.meta.url).href] : [];
  const run = spawnSync(process.execPath, [...args, 'scripts/build.mjs'], {
    cwd, encoding: 'utf8', timeout: 30000, env: { ...process.env, TEST_DEST: corrupt ?? '' },
  });
  if (run.error) throw run.error;
  return run;
}
beforeAll(() => {
  for (const name of ['public', 'src', 'vendor', 'package.json', 'tsconfig.json']) {
    cpSync(name, local(name), { recursive: true });
  }
  mkdirSync(local('scripts'));
  for (const name of ['build.mjs', 'vendor-integrity.mjs', 'manifest-firefox.mjs', 'package-output.mjs', 'generate-icons.mjs', 'vendor-hashes.json']) {
    cpSync(`scripts/${name}`, local(`scripts/${name}`));
  }
  symlinkSync(path.resolve('node_modules'), local('node_modules'), 'junction');
});
afterAll(() => {
  if (existsSync(local('node_modules'))) unlinkSync(local('node_modules'));
  rmSync(root, { recursive: true, force: true, maxRetries: 4 });
});

it('keeps HTML assets package-relative when launched via a Windows 8.3 path', () => {
  // Ask Windows for real short names, even when TEMP uses the long path.
  // On volumes without 8.3 aliases, %~fsI retains the long names.
  const cwd = process.platform === 'win32'
    ? execFileSync('cmd.exe', ['/d', '/u', '/c', 'for %I in (.) do @echo %~fsI'], {
      cwd: root, encoding: 'utf16le', windowsHide: true, timeout: 10000,
    }).trim()
    : root;
  expect(realpathSync.native(cwd)).toBe(realpathSync.native(root));
  const run = build(undefined, cwd);
  expect(run.status, run.stderr).toBe(0);
  for (const dir of ['dist', 'dist-firefox']) {
    for (const entry of ['popup/popup.html', 'options/options.html', 'offscreen/offscreen.html', 'viewer/pdf-viewer.html']) {
      const html = read(`${dir}/${entry}`).toString();
      const script = html.match(/src="\.\/(assets\/[^"/]+\.js)"/)?.[1];
      expect(script, `${dir}/${entry}`).toBeTruthy();
      expect(read(path.join(dir, path.dirname(entry), script)).length).toBeGreaterThan(0);
    }
  }
}, 60000);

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
it.each(['dist', 'dist-firefox', 'publish'])('keeps both packages when %s fails', dest => {
  for (const dir of ['dist', 'dist-firefox']) {
    mkdirSync(local(dir), { recursive: true });
    writeFileSync(local(`${dir}/previous.txt`), 'last good package');
  }
  const run = build(dest);
  expect(run.status, run.stderr).toBe(1);
  expect(run.stderr).toMatch(dest === 'publish' ? /simulated Firefox publish failure/ : /hash mismatch for tessdata\/eng/);
  expect(run.stdout).toContain(dest === 'dist' ? '[6/7]' : '[7/7]');
  for (const dir of ['dist', 'dist-firefox']) {
    expect(read(`${dir}/previous.txt`).toString()).toBe('last good package');
  }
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
        const packaged = await verifyManifest(local(dir));
        expect(packaged.description.length).toBe(132);
        expect(packaged.permissions).toEqual(dir === 'dist'
          ? ['storage', 'nativeMessaging', 'contextMenus', 'offscreen', 'alarms']
          : ['storage', 'nativeMessaging', 'contextMenus', 'alarms']);
        expect(packaged.optional_permissions).toEqual(['webNavigation']);
        expect(packaged.host_permissions).toEqual(['<all_urls>']);
        if (dir === 'dist-firefox') {
          expect(packaged.browser_specific_settings.gecko.id).toBe('polypage@skymly.com');
          expect(packaged.background).toEqual({ scripts: ['background.js'], type: 'module' });
        }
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

it('standalone Firefox packaging validates both copies and keeps the last good output on failure', () => {
  const built = build();
  expect(built.status, built.stderr).toBe(0);
  const run = (fault = '') => {
    // A blocked synchronous child also blocks Vitest's own test timer.
    const child = spawnSync(process.execPath, [
      ...fault ? ['--import', new URL('./fixtures/corrupt-dist.mjs', import.meta.url).href] : [],
      'scripts/manifest-firefox.mjs',
    ], { cwd: root, encoding: 'utf8', timeout: 30000, env: { ...process.env, TEST_DEST: fault } });
    if (child.error) throw child.error;
    return child;
  };
  const marker = local('dist-firefox/previous.txt');
  const previous = read('dist-firefox/manifest.json');
  writeFileSync(marker, 'last good package');
  function preserved(result, failure) {
    expect(result.status, result.stdout + result.stderr).toBe(1);
    expect(result.stderr).toMatch(failure);
    expect(result.stdout).not.toContain('package ready');
    expect(readFileSync(marker, 'utf8')).toBe('last good package');
    expect(read('dist-firefox/manifest.json').equals(previous)).toBe(true);
    expect(read('dist-firefox/background.js').length).toBeGreaterThan(0);
  }
  const popupScript = read('dist/popup/popup.html').toString().match(/src="\.\/(assets\/[^"]+\.js)"/)?.[1];
  expect(popupScript).toBeTruthy();
  for (const file of ['background.js', 'content.js', 'viewer/pdf-worker.mjs', 'vendor/worker.min.js.LICENSE.txt',
    `popup/${popupScript}`]) {
    const target = local('dist/' + file);
    renameSync(target, target + '.bak');
    try { preserved(run(), /missing|ENOENT/i); } finally { renameSync(target + '.bak', target); }
  }
  const source = local('dist/manifest.json');
  const original = readFileSync(source);
  try {
    const corrupt = JSON.parse(original);
    delete corrupt.background;
    writeFileSync(source, JSON.stringify(corrupt));
    preserved(run(), /background/);
  } finally { writeFileSync(source, original); }
  preserved(run('read-failure'), /Error: simulated read failure/);
  expect(read('read-completed.txt').toString()).toBe('closed');
  preserved(run('dist-firefox'), /hash mismatch/);
  preserved(run('publish'), /simulated Firefox publish failure/);
  const good = run();
  expect(good.status, good.stderr).toBe(0);
  expect(existsSync(marker)).toBe(false);
  expect(read('dist-firefox/manifest.json').equals(previous)).toBe(true);
}, 120000);

it('lets Node drain normally after a missing Firefox vendor notice', () => {
  const built = build();
  expect(built.status, built.stderr).toBe(0);
  const notice = local('dist/vendor/worker.min.js.LICENSE.txt');
  const observer = new URL('./fixtures/observe-package-exit.mjs', import.meta.url).href;
  renameSync(notice, notice + '.bak');
  try {
    const child = spawnSync(process.execPath, ['--import', observer, 'scripts/manifest-firefox.mjs'], {
      cwd: root, encoding: 'utf8', timeout: 30000,
    });
    if (child.error) throw child.error;
    expect(child.status, child.stderr).toBe(1);
    expect(child.stderr).toContain(path.basename(notice));
    // Exit code 1 alone also passes on an uncaught top-level rejection.
    expect(child.stdout).not.toContain('uncaught');
    expect(child.stdout).toContain('beforeExit=1');
    expect(child.stdout).not.toContain('package ready');
  } finally {
    renameSync(notice + '.bak', notice);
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
