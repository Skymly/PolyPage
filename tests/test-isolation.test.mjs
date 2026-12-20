import { EventEmitter } from 'node:events';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { readFileSync } from 'node:fs';
import { expect, it, vi } from 'vitest';
import { gatewayEnv, ownChild } from '../scripts/test-isolation.mjs';

function fake(pid, port) {
  const child = Object.assign(new EventEmitter(), { pid, port, exitCode: null, signalCode: null });
  child.quit = () => { child.exitCode = 0; child.emit('exit'); child.emit('close'); };
  child.kill = vi.fn(child.quit);
  return child;
}

it('overrides both inherited gateway paths without changing the parent', () => {
  const user = gatewayEnv(path.join(tmpdir(), 'user'), {});
  const root = path.join(tmpdir(), 'test');
  expect(gatewayEnv(root, user)).toEqual({
    POLYPAGE_GATEWAY_CONFIG: path.join(root, 'gateway.json'),
    POLYPAGE_GATEWAY_LOG_DIR: path.join(root, 'logs'),
  });
  expect(user.POLYPAGE_GATEWAY_LOG_DIR).toContain('user');
});

it.each(['normal', 'error', 'timeout', 'already exited'])('uses only the original handle: %s', async mode => {
  const browser = fake(314, 5123);
  const unrelated = [fake(43210, 51234), fake(456, 5123), fake(314, 5123)];
  const owner = ownChild(browser);
  if (mode === 'already exited') browser.quit();
  await owner.close(() => {
    if (mode === 'normal') browser.quit();
    if (mode === 'error') throw new Error('broken pipe');
  }, 5);
  owner.terminate();
  expect(browser.kill).toHaveBeenCalledTimes(['error', 'timeout'].includes(mode) ? 1 : 0);
  for (const other of unrelated) expect(other.kill).not.toHaveBeenCalled();
  for (const file of ['smoke-test', 'test-isolation']) {
    expect(readFileSync(`scripts/${file}.mjs`, 'utf8')).not.toMatch(/netstat|taskkill|process\.kill\(/i);
  }
});
