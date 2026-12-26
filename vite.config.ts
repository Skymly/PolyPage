import { availableParallelism } from 'node:os';
import { configDefaults, defineConfig } from 'vitest/config';

const vendorSync = 'tests/vendor-pin.test.ts';
const packageBuild = 'tests/build-output.test.mjs';

/**
 * Vite config consumed by Vitest (`npm test`). Production bundles are built
 * by `scripts/build.mjs` with `configFile: false` — do not put MV3 entry
 * lists here; they would drift from the script (offscreen, IIFE content, etc.).
 */
export default defineConfig({
  // Relative base: extension pages must not reference absolute "/assets" URLs
  // if anyone runs `vite build` by hand. The real page builds pass this in
  // build.mjs.
  base: './',
  test: {
    maxWorkers: Math.min(4, availableParallelism()),
    // These suites copy the vendor tree and launch sync/build subprocesses.
    // Run each alone before the DOM tests import the extension entry points.
    projects: [
      { test: { name: 'sync', include: [vendorSync], sequence: { groupOrder: 0 } } },
      { test: { name: 'build', include: [packageBuild], sequence: { groupOrder: 1 } } },
      { test: {
        name: 'main',
        exclude: [...configDefaults.exclude, '.scratch/**', vendorSync, packageBuild],
        sequence: { groupOrder: 2 },
      } },
    ],
  },
});
