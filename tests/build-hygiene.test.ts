// @ts-nocheck
/**
 * M-90: production build is scripts/build.mjs; vendored tesseract has no
 * dangling source maps; tesseract.js is a pin in devDependencies.
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

describe('build hygiene (M-90)', () => {
  it('vite.config.ts does not claim a production multi-page build', () => {
    const src = readFileSync(resolve('vite.config.ts'), 'utf8');
    expect(src).not.toMatch(/build\s*:\s*\{/);
    expect(src).toContain('scripts/build.mjs');
  });

  it('ships one copy of the pinned WebAssembly core, embedded in the offline wrapper', () => {
    const hashes = JSON.parse(readFileSync(resolve('scripts/vendor-hashes.json'), 'utf8'));
    const name = 'tesseract-core-simd-lstm.wasm';
    const core = readFileSync(resolve(`node_modules/tesseract.js-core/${name}`));
    const wrapper = readFileSync(resolve(`vendor/${name}.js`), 'utf8');
    expect(WebAssembly.validate(core)).toBe(true);
    expect(wrapper.includes(core.toString('base64'))).toBe(true);
    expect(hashes.files[`${name}.js`]).toMatch(/^[0-9a-f]{64}$/);
    expect(hashes.files[name]).toBeUndefined();
  });

  it('vendor files are not subject to checkout EOL conversion', () => {
    const attr = readFileSync(resolve('.gitattributes'), 'utf8');
    expect(attr).toMatch(/vendor\/\*\* -text/);
  });

  it('vendored JS has no dangling sourceMappingURL', () => {
    for (const name of [
      'vendor/tesseract.esm.min.js',
      'vendor/tesseract-worker.min.js',
      'vendor/tesseract-core-simd-lstm.wasm.js',
      'vendor/pdf.min.mjs',
      'vendor/pdf.worker.min.mjs',
    ]) {
      const text = readFileSync(resolve(name), 'utf8');
      expect(text, name).not.toMatch(/sourceMappingURL=/);
    }
  });

  it('accounts for every package in the pinned OCR bundle source maps', () => {
    const deps = new Set<string>();
    for (const bundle of ['worker.min.js', 'tesseract.esm.min.js']) {
      const map = JSON.parse(readFileSync(`node_modules/tesseract.js/dist/${bundle}.map`, 'utf8'));
      for (const source of map.sources) {
        const name = source.match(/\/node_modules\/([^/]+)\//)?.[1];
        if (name) deps.add(name);
      }
    }
    const notices = readFileSync('vendor/tesseract-notices.txt', 'utf8');
    expect(deps.size).toBe(9);
    for (const dep of [...deps, 'webpack']) expect(notices).toContain(`https://registry.npmjs.org/${dep}/-/`);
    expect(notices).toContain('Copyright 2008 Fair Oaks Labs, Inc.');
    expect(notices).toContain('Copyright (c) 2012 imaya');
    expect(notices).toContain('Copyright (c) 2014-present, Facebook, Inc.');
    expect(notices.match(/Permission is hereby granted/g)?.length).toBeGreaterThanOrEqual(6);
  });

  it.each([['worker.min.js', 'tesseract-worker.min.js'], ['tesseract.esm.min.js', 'tesseract.esm.min.js']])(
    'marks the exact source map removal in %s without changing the bundled code', (source, target) => {
      const upstream = readFileSync(`node_modules/tesseract.js/dist/${source}`, 'utf8');
      const shipped = readFileSync(`vendor/${target}`, 'utf8');
      const directive = `\n//# sourceMappingURL=${source}.map`;
      expect(upstream.trimEnd().endsWith(directive)).toBe(true);
      expect(shipped).toBe('/*! PolyPage removed the trailing source map reference for offline packaging. */\n' +
        upstream.replace(directive, ''));
    });

  it('tesseract.js is pinned in devDependencies like pdfjs-dist', () => {
    const pkg = JSON.parse(readFileSync(resolve('package.json'), 'utf8'));
    expect(pkg.dependencies?.['tesseract.js']).toBeUndefined();
    expect(pkg.devDependencies['tesseract.js']).toBe('7.0.0');
    expect(pkg.devDependencies['pdfjs-dist']).toBe('4.10.38');
  });
});
