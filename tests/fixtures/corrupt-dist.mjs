// Simulate a bad copy after all source files passed their integrity checks.
import fs from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import path from 'node:path';

if (process.env.TEST_DEST === 'read-failure') {
  const read = fs.readFile;
  fs.readFile = async (name, ...args) => {
    // Node 22's ESM loader also calls readFile with a module URL.
    if (typeof name !== 'string') return read(name, ...args);
    if (name.endsWith(path.join('vendor', 'worker.min.js.LICENSE.txt'))) throw Error('simulated read failure');
    const bytes = await read(name, ...args);
    if (name.endsWith(path.join('vendor', 'tesseract.js.LICENSE.md'))) {
      await new Promise(resolve => setTimeout(resolve, 100));
      await fs.writeFile('read-completed.txt', 'closed');
    }
    return bytes;
  };
}
const cp = fs.cp;
fs.cp = async (from, dest, ...args) => {
  await cp(from, dest, ...args);
  const packaged = name => path.basename(path.dirname(name)).startsWith('.package-stage-');
  if (process.env.TEST_DEST === 'dist' && dest.endsWith(path.join('dist', 'vendor/tessdata/eng.traineddata'))) {
    await fs.writeFile(dest, 'bad copy');
  }
  if (process.env.TEST_DEST === 'dist-firefox' && packaged(dest) && path.basename(dest) === 'dist-firefox') {
    await fs.writeFile(path.join(dest, 'vendor/tessdata/eng.traineddata'), 'bad copy');
  }
};
const rename = fs.rename;
fs.rename = async (from, dest) => {
  if (process.env.TEST_DEST === 'publish' && path.basename(from) === 'dist-firefox' && path.basename(path.dirname(from)).startsWith('.package-stage-')) {
    throw Error('simulated Firefox publish failure');
  }
  return rename(from, dest);
};
syncBuiltinESMExports();
