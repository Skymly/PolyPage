// Simulate a bad copy after all source files passed their integrity checks.
import fs from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import path from 'node:path';

const cp = fs.cp;
fs.cp = async (from, dest, ...args) => {
  await cp(from, dest, ...args);
  const output = path.resolve(process.env.TEST_DEST);
  const file = path.join(output, 'vendor/tessdata/eng.traineddata');
  if (dest === output || dest === file) await fs.writeFile(file, 'bad copy');
};
syncBuiltinESMExports();
