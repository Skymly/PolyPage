import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, rename, rm } from 'node:fs/promises';
import path from 'node:path';

// Build siblings on the same volume. Verify all candidates before touching
// any live package. If publishing the second fails, roll back the first.
export async function stagePackages(destinations, prepare) {
  const parent = path.dirname(destinations[0]);
  await mkdir(parent, { recursive: true });
  const stage = await mkdtemp(path.join(parent, '.package-stage-'));
  const entries = destinations.map((out, i) => ({
    out, candidate: path.join(stage, path.basename(out)), backup: path.join(stage, 'previous-' + i),
    saved: false, installed: false,
  }));
  let keep = false;
  try {
    await prepare(...entries.map(entry => entry.candidate));
    try {
      for (const entry of entries) {
        if (existsSync(entry.out)) {
          await rename(entry.out, entry.backup);
          entry.saved = true;
        }
        await rename(entry.candidate, entry.out);
        entry.installed = true;
      }
    } catch (error) {
      const failures = [error];
      for (const entry of entries.reverse()) {
        try {
          if (entry.installed) await rename(entry.out, entry.candidate);
          if (entry.saved) await rename(entry.backup, entry.out);
        } catch (restore) {
          failures.push(restore);
          keep = true;
        }
      }
      if (keep) throw new AggregateError(failures, `Package restore failed. Backups retained at ${stage}`);
      throw error;
    }
  } finally {
    if (!keep) await rm(stage, { recursive: true, force: true, maxRetries: 4 });
  }
}
