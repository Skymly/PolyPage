import assert from 'node:assert/strict';
import { cp, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { openFixtureBrowser } from '../chromium-fixture.mjs';

/** Install probes before the extension subscribes to browser events, including on restart. */
export async function withProbes(probes, check) {
  const temp = await mkdtemp(path.join(tmpdir(), 'polypage-probe-'));
  try {
    await cp('dist', temp, { recursive: true });
    for (const [name, probe] of Object.entries(probes)) {
      const file = path.join(temp, name);
      const source = await readFile(file, 'utf8');
      await writeFile(file, `(${probe})();\n${source}`);
    }
    const browser = await openFixtureBrowser(temp);
    try {
      await check(browser);
    } finally {
      await browser.close();
    }
  } finally {
    await rm(temp, { recursive: true, force: true, maxRetries: 4 });
  }
}

export async function background(browser) {
  const target = (await browser.send('Target.getTargets')).targetInfos.find(
    t => t.type === 'service_worker' && t.url === `chrome-extension://${browser.extensionId}/background.js`);
  assert.ok(target);
  return browser.attach(target.targetId);
}

// Run in the temporary extension origin, using the production IDB schema.
export async function taskRows(tabId, add = []) {
  const db = await new Promise((resolve, reject) => {
    const req = indexedDB.open('polypage-tasktable');
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
  try {
    return await new Promise((resolve, reject) => {
      const tx = db.transaction('tasks', add.length ? 'readwrite' : 'readonly');
      const store = tx.objectStore('tasks');
      for (const item of add) store.add({ tabId, frameId: 0, state: 'inflight', ts: Date.now(), ...item });
      const read = store.getAll();
      tx.oncomplete = () => resolve(read.result.filter(r => r.tabId === tabId));
      tx.onabort = () => reject(tx.error);
    });
  } finally {
    db.close();
  }
}

export async function until(label, fn) {
  const end = Date.now() + 8000;
  do {
    const value = await fn();
    if (value) return value;
    await delay(30);
  } while (Date.now() < end);
  throw Error(`Timeout: ${label}`);
}

export async function restartBackground(browser, options) {
  const workers = async () => (await browser.send('Target.getTargets')).targetInfos.filter(
    t => t.type === 'service_worker' && t.url === `chrome-extension://${browser.extensionId}/background.js`);
  const [old] = await workers();
  assert.ok(old);
  await browser.send('Target.closeTarget', { targetId: old.targetId });
  await until('old worker removed', async () => !(await workers()).some(t => t.targetId === old.targetId));
  await until('new worker ready', () => options.eval(
    `chrome.runtime.sendMessage({type:'get-full-settings'}).then(r=>!!r.settings).catch(()=>false)`));
  const [next] = await workers();
  assert.ok(next && next.targetId !== old.targetId);
  return next.targetId;
}
