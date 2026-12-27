/** Isolated Chromium browser fixture. Uses the DevTools pipe for loading an
 * unpacked extension and for trusted keyboard, IME and pointer input. */
import { spawn } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { gatewayEnv, ownChild } from './test-isolation.mjs';

export async function openFixtureBrowser(extensionDir = 'dist', {
  headless = true, manualProfile, gatewayDirectory, debugPort,
  executablePath = process.env.EDGE_PATH || 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
} = {}) {
  if (manualProfile && headless) throw new Error('Automated checks require a fresh browser profile');
  const temp = path.resolve(os.tmpdir());
  const profile = manualProfile ? path.resolve(manualProfile) : await mkdtemp(path.join(temp, 'polypage-browser-'));
  const browser = spawn(executablePath, [
    ...(headless ? ['--headless=new'] : []), '--autoplay-policy=no-user-gesture-required',
    '--disable-background-timer-throttling', '--disable-renderer-backgrounding', '--disable-backgrounding-occluded-windows',
    '--no-first-run', '--no-default-browser-check', '--disable-sync',
    '--remote-debugging-pipe', ...(debugPort ? [`--remote-debugging-port=${debugPort}`] : []),
    '--enable-unsafe-extension-debugging', '--user-data-dir=' + profile, 'about:blank',
  ], { stdio: ['ignore', 'ignore', 'ignore', 'pipe', 'pipe'], windowsHide: true, env: gatewayEnv(gatewayDirectory ?? profile) });
  const pending = new Map();
  const listeners = new Map();
  let sequence = 0;
  let buffer = '';
  let ended = false;
  const owned = ownChild(browser);
  process.once('exit', owned.terminate);
  function end(error) {
    ended = true;
    for (const finish of pending.values()) finish({ error });
    pending.clear();
  }
  browser.on('error', end);
  browser.once('close', () => end(new Error('Fixture browser exited')));
  browser.stdio[3].on('error', end);
  browser.stdio[4].setEncoding('utf8');
  browser.stdio[4].on('data', chunk => {
    buffer += chunk;
    let at;
    while ((at = buffer.indexOf('\0')) >= 0) {
      const message = JSON.parse(buffer.slice(0, at));
      buffer = buffer.slice(at + 1);
      pending.get(message.id)?.(message);
      if (message.method) listeners.get(message.sessionId)?.(message.method, message.params);
    }
  });
  function send(method, params = {}, sessionId, timeoutMs = headless ? 20000 : 45000) {
    if (ended) return Promise.reject(new Error('Fixture browser is closed'));
    return new Promise((resolve, reject) => {
      const id = ++sequence;
      const timeout = setTimeout(() => {
        pending.delete(id);
        reject(new Error('DevTools timed out on ' + method));
      }, timeoutMs);
      pending.set(id, message => {
        clearTimeout(timeout);
        pending.delete(id);
        if (message.error) reject(new Error(message.error.message));
        else resolve(message.result);
      });
      browser.stdio[3].write(JSON.stringify({ id, method, params, sessionId }) + '\0');
    });
  }
  async function close() {
    await owned.close(() => send('Browser.close'));
    process.off('exit', owned.terminate);
    const resolved = path.resolve(profile);
    if (!manualProfile && path.dirname(resolved) === temp && path.basename(resolved).startsWith('polypage-browser-')) {
      await rm(resolved, { recursive: true, force: true, maxRetries: 8, retryDelay: 150 });
    }
  }
  try {
    const extensionId = extensionDir === null ? null :
      (await send('Extensions.loadUnpacked', { path: path.resolve(extensionDir) })).id;
    async function attach(targetId) {
      const { sessionId } = await send('Target.attachToTarget', { targetId, flatten: true });
      return {
        targetId, send: (method, params, timeoutMs) => send(method, params, sessionId, timeoutMs),
        close: () => send('Target.detachFromTarget', { sessionId }).catch(() => {}),
        async contentWorld() {
          const contexts = [];
          listeners.set(sessionId, (method, params) => {
            if (method === 'Runtime.executionContextCreated') contexts.push(params.context);
          });
          try {
            await send('Runtime.enable', {}, sessionId);
            const world = contexts.find(c => c.origin === `chrome-extension://${extensionId}` && !c.auxData?.isDefault);
            if (!world) throw new Error('Extension isolated world not found');
            return world.id;
          } finally {
            listeners.delete(sessionId);
          }
        },
        async eval(expression, { userGesture = false, contextId, timeoutMs } = {}) {
          const call = new Error('DevTools evaluation failed');
          const r = await send('Runtime.evaluate', {
            expression, returnByValue: true, awaitPromise: true, userGesture, contextId,
          }, sessionId, timeoutMs).catch(cause => { throw Object.assign(call, { cause }); });
          if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text);
          return r.result.value;
        },
      };
    }
    return {
      extensionId, send, close, attach,
      async page(url) {
        const { targetId } = await send('Target.createTarget', { url });
        return attach(targetId);
      },
    };
  } catch (error) {
    await close();
    throw error;
  }
}
