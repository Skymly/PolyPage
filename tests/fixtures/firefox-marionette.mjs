/** Preload in a separate Node process. Only replace Firefox, keep the real check and exit path. */
import { EventEmitter } from 'node:events';
import { writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { syncBuiltinESMExports } from 'node:module';
import path from 'node:path';
import childProcess from 'node:child_process';

const scenario = process.env.FX_SCENARIO;
const id = 'polypage@skymly.com';
const optionsUrl = 'moz-extension://synthetic/options/options.html';
const child = Object.assign(new EventEmitter(), {
  pid: 100, exitCode: null, signalCode: null,
  kill() {
    if (this.exitCode !== null) return;
    this.exitCode = 0;
    server.close();
    this.emit('exit');
    this.emit('close');
  },
});
const server = createServer(socket => {
  const reply = data => {
    const json = JSON.stringify(data);
    socket.write(`${Buffer.byteLength(json)}:${json}`);
  };
  reply({ applicationType: 'gecko' });
  let buffer = Buffer.alloc(0);
  socket.on('data', chunk => {
    buffer = Buffer.concat([buffer, chunk]);
    const i = buffer.indexOf(58);
    if (i < 0 || buffer.length < i + 1 + Number(buffer.subarray(0, i))) return;
    const [, seq, method, params] = JSON.parse(buffer.subarray(i + 1).toString());
    buffer = Buffer.alloc(0);
    let value = {};
    if (method === 'Addon:Install') value = scenario === 'wrong-id' ? 'other' : id;
    if (method === 'WebDriver:GetCurrentURL') value = optionsUrl;
    if (method === 'WebDriver:ExecuteAsyncScript') {
      if (!params.args.length) {
        if (scenario === 'activation-timeout') return;
        value = { id, isActive: scenario !== 'inactive', optionsUrl };
      } else if (params.args.length === 2) {
        if (scenario === 'settings-timeout') return;
        value = { ok: true };
      } else {
        if (scenario === 'probe-timeout') return;
        value = {
          status: scenario === 'missing-status' ? null : { installed: true, protocol: scenario === 'stale' ? 1 : 2 },
          reason: 'connected protocol 2',
          translate: { results: scenario === 'missing-result' ? {} : { fx1: scenario === 'wrong-result' ? 'other' : 'expected' } },
        };
      }
    }
    reply([1, seq, null, { value }]);
    if (method === 'Marionette:Quit') socket.end(() => child.kill());
  });
});
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
childProcess.spawn = (_, args) => {
  const dir = args[args.indexOf('-profile') + 1];
  writeFileSync(path.join(dir, 'MarionetteActivePort'), String(server.address().port));
  return child;
};
syncBuiltinESMExports();
