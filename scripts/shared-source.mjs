// Node 22.12–22.17 needs an explicit TypeScript loader. Use Vite's existing
// module runner there and when native type stripping is switched off.
import { fileURLToPath } from 'node:url';

const source = new URL('./shared-entry.ts', import.meta.url);
async function loadShared() {
  if (process.features.typescript) return import(source.href);
  const { runnerImport } = await import('vite');
  const { module } = await runnerImport(fileURLToPath(source), {
    configFile: false, envFile: false, logLevel: 'silent',
  });
  return module;
}

export const { encodeFrame, FrameDecoder, splitBinaryChunks, sha256Hex, hashText } = await loadShared();
