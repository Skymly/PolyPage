import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const [model, flag, input, expected, mode] = process.argv.slice(2);
assert.equal(model, 'fixture model');
assert.equal(flag, '-f');
assert.match(input, /\.webm$/);
assert.deepEqual(readFileSync(input), readFileSync(expected));
process.stderr.write('fixture diagnostic');
const outputs = {
  plain: 'plain local transcript\n',
  timed: '[00:00:00.000 --> 00:00:01.120]  First line\n[00:00:01.120 --> 00:00:02.000]  next line\n',
  json: '{"text":"compatible transcript"}',
  empty: ' \n',
  damaged: '{"text":',
  unrelated: '{"error":"fixture diagnostic"}',
  diagnostic: 'whisper_init_from_file_with_params: loading model',
  failure: 'must never be a subtitle',
};
process.stdout.write(outputs[mode]);
if (mode === 'failure') process.exitCode = 17;
