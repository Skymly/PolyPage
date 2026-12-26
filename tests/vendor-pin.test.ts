// @ts-nocheck
/**
 * M-96: tessdata downloads must match an existing pin; hashes are drift detection.
 */
import { cpSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { resolve, join } from 'node:path';
import { tmpdir } from 'node:os';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { verifyVendor } from '../scripts/vendor-integrity.mjs';
import { describe, expect, it } from 'vitest';

describe('vendor pins (M-96)', () => {
  it.each(['no-target', 'interrupted', 'wrong', 'verified', 'current', 'commit-failure'])('stages the actual sync: %s', async scenario => {
    const root = mkdtempSync(join(tmpdir(), 'pp-sync-'));
    const local = name => join(root, name);
    const key = 'tessdata/eng.traineddata';
    const inventory = local('scripts/vendor-hashes.json');
    const model = local(`vendor/${key}`);
    const target = local('scripts/tessdata-targets.json');
    const reviewed = createHash('sha256').update(Buffer.alloc(200000, 7)).digest('hex');
    symlinkSync(resolve('node_modules'), local('node_modules'), 'junction');
    try {
      cpSync('vendor/tessdata', local('vendor/tessdata'), { recursive: true });
      for (const name of ['sync-vendor.mjs', 'vendor-integrity.mjs', 'tessdata-targets.json', 'vendor-hashes.json', 'tesseract-notices.txt']) {
        cpSync(`scripts/${name}`, local(`scripts/${name}`));
      }
      if (scenario !== 'current') {
        const pins = JSON.parse(readFileSync(inventory, 'utf8'));
        delete pins.files[key];
        writeFileSync(inventory, JSON.stringify(pins));
        const targets = JSON.parse(readFileSync(target, 'utf8'));
        if (scenario === 'no-target') delete targets[key];
        else targets[key] = reviewed;
        writeFileSync(target, JSON.stringify(targets));
        writeFileSync(model, Buffer.alloc(100001, 7));
      }
      const before = [readFileSync(inventory), readFileSync(model)];
      const run = spawnSync(process.execPath, [
        '--import', new URL('./fixtures/tessdata-download.mjs', import.meta.url).href, 'scripts/sync-vendor.mjs',
      ], { cwd: root, encoding: 'utf8', env: { ...process.env, DOWNLOAD_TEST: scenario } });
      expect(readdirSync(root).some(n => n.startsWith('.vendor-stage-'))).toBe(false);
      if (['verified', 'current'].includes(scenario)) {
        expect(run.status, run.stderr).toBe(0);
        const pins = JSON.parse(readFileSync(inventory, 'utf8'));
        await verifyVendor(local('vendor'), pins);
        if (scenario === 'verified') expect(pins.files[key]).toBe(reviewed);
        else expect(pins).toEqual(JSON.parse(before[0]));
      } else {
        expect(run.status).toBe(1);
        expect(run.stderr).toContain({
          'no-target': 'Missing reviewed digest', interrupted: 'exit 18', wrong: 'hash mismatch',
          'commit-failure': 'simulated inventory failure',
        }[scenario]);
        expect(readFileSync(inventory).equals(before[0])).toBe(true);
        expect(readFileSync(model).equals(before[1])).toBe(true);
        if (scenario === 'commit-failure') {
          const files = readdirSync(local('vendor'), { recursive: true, withFileTypes: true });
          expect(files.filter(file => file.isFile()).map(file => file.name).sort())
            .toEqual(['chi_sim.traineddata', 'eng.traineddata']);
        }
      }
    } finally {
      unlinkSync(local('node_modules'));
      rmSync(root, { recursive: true, force: true, maxRetries: 4 });
    }
  }, 30000);

  it('documents same-repo hashes as drift detection', () => {
    const sync = readFileSync(resolve('scripts/sync-vendor.mjs'), 'utf8');
    const build = readFileSync(resolve('scripts/build.mjs'), 'utf8');
    const hashes = readFileSync(resolve('scripts/vendor-hashes.json'), 'utf8');
    expect(sync).toMatch(/drift detection/i);
    expect(build).toMatch(/drift detection/i);
    expect(hashes).toMatch(/drift detection/i);
  });
});
