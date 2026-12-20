import childProcess from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import { EventEmitter } from 'node:events';
import { writeFileSync } from 'node:fs';
import fs from 'node:fs/promises';

childProcess.spawn = (file, args) => {
  if (!/^curl(\.exe)?$/.test(file) || !args.at(-1).endsWith('/eng.traineddata')) throw Error('Unexpected download');
  const child = new EventEmitter();
  const scenario = process.env.DOWNLOAD_TEST;
  const dest = args[args.indexOf('-o') + 1];
  if (!dest.includes('.vendor-stage-')) throw Error('Download outside of staging');
  writeFileSync(dest, Buffer.alloc(scenario === 'interrupted' ? 100001 : 200000, scenario === 'wrong' ? 5 : 7));
  queueMicrotask(() => child.emit('close', scenario === 'interrupted' ? 18 : 0));
  return child;
};
if (process.env.DOWNLOAD_TEST === 'commit-failure') {
  const rename = fs.rename;
  fs.rename = async (source, dest) => {
    if (source.includes('.vendor-stage-') && dest.endsWith('vendor-hashes.json')) {
      throw Error('simulated inventory failure');
    }
    return rename(source, dest);
  };
}
syncBuiltinESMExports();
