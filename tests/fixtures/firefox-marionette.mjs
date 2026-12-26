/** Preload in a separate Node process. Only replace Firefox, keep the real check and exit path. */
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { readFileSync, writeFileSync } from 'node:fs';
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
          status: scenario === 'missing-status' ? null : {
            installed: true, browser: 'firefox', probe: 'ok', protocol: scenario === 'stale' ? 1 : 2,
          },
          reason: '✓ 网关已连接 protocol 2', compat: 'Firefox：connectNative ping 成功。',
          translate: { results: scenario === 'missing-result' ? {} : { fx1: scenario === 'wrong-result' ? 'other' : 'expected' } },
        };
      }
    }
    reply([1, seq, null, { value }]);
    if (method === 'Marionette:Quit') socket.end(() => child.kill());
  });
});
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
childProcess.spawn = (_, args, { env }) => {
  const dir = args[args.indexOf('-profile') + 1];
  assert.ok(args.includes('--no-remote') && args.includes('--remote-allow-system-access'));
  assert.ok(args.includes('about:blank'));
  assert.equal(env.MOZ_REMOTE_ALLOW_SYSTEM_ACCESS, '1');
  const prefs = readFileSync(path.join(dir, 'user.js'), 'utf8');
  assert.ok(prefs.includes('user_pref("marionette.port", 0)'));
  assert.ok(prefs.includes('user_pref("termsofuse.bypassNotification", true)'));
  assert.ok(prefs.includes('user_pref("browser.shell.checkDefaultBrowser", false)'));
  const hosted = scenario === 'hosted-complete';
  assert.equal(env.POLYPAGE_GATEWAY_CONFIG, hosted ? process.env.POLYPAGE_GATEWAY_CONFIG : path.join(dir, 'gateway.json'));
  assert.equal(env.POLYPAGE_GATEWAY_LOG_DIR, hosted ? process.env.POLYPAGE_GATEWAY_LOG_DIR : path.join(dir, 'logs'));
  writeFileSync(path.join(dir, 'MarionetteActivePort'), String(server.address().port));
  return child;
};
syncBuiltinESMExports();
