import path from 'node:path';

export function gatewayEnv(root, env = process.env) {
  if (!path.isAbsolute(root)) throw new Error('Expected a temporary directory');
  return {
    ...env,
    POLYPAGE_GATEWAY_CONFIG: path.join(root, 'gateway.json'),
    POLYPAGE_GATEWAY_LOG_DIR: path.join(root, 'logs'),
  };
}

// The spawned ChildProcess owns the OS handle. Never reacquire it by PID or port.
export function ownChild(child) {
  const pid = child.pid;
  let done = false;
  const closed = new Promise(resolve => {
    child.once('exit', () => { done = true; });
    child.once('close', () => { done = true; resolve(); });
  });
  const live = () => !done && pid > 0 && child.pid === pid &&
    child.exitCode === null && child.signalCode === null && !child.killed;
  function terminate() {
    if (live()) child.kill('SIGKILL');
  }
  async function close(request, graceMs = 2000) {
    if (live()) {
      const timer = setTimeout(terminate, graceMs);
      try {
        Promise.resolve().then(request).catch(terminate);
        await closed;
      } finally {
        clearTimeout(timer);
      }
    } else if (pid) await closed;
  }
  return { close, terminate };
}
