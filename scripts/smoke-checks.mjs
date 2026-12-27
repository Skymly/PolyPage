import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

export const tmSentence = 'The translation memory should reuse this exact sentence.';
export const hoverSentence = 'This newly inserted paragraph must be streamed when the pointer reaches it.';
export const asrPath = '/v1/audio/transcriptions';

export function findChromeExecutable(env = process.env) {
  const candidates = env.CHROME_PATH ? [env.CHROME_PATH] :
    [env.ProgramFiles, env['ProgramFiles(x86)'], env.LOCALAPPDATA]
      .filter(Boolean).map(dir => path.join(dir, 'Google', 'Chrome', 'Application', 'chrome.exe'));
  return candidates.find(file => path.isAbsolute(file) && existsSync(file));
}

export function assertGoogleChrome(product, brands) {
  // Chromium also reports Chrome/… over CDP. Check the running extension's brand list too.
  assert.match(product, /^Chrome\/\d+\./, 'Expected Chrome from Browser.getVersion');
  assert.ok(brands.includes('Google Chrome'), 'Expected Google Chrome, got ' + brands.join(', '));
}

export function smokeHosts() {
  const suffix = randomBytes(10).toString('hex');
  return {
    installed: `com.skymly.polypage.smoke.installed${suffix}`,
    missing: `com.skymly.polypage.smoke.missing${suffix}`,
  };
}

export function activeSmokeHost(settings, host) {
  const provider = settings?.providers?.find(p => p.id === settings.activeProviderId);
  return /^com\.skymly\.polypage\.smoke\.(?:installed|missing)[a-f0-9]{20}$/.test(host) &&
    provider?.enabled === true && provider.type === 'native-host' && provider.hostName === host;
}

// Generate both tracks locally. A seekable output file carries a finite duration
// for the VTT seek and the recording window. Never read an existing user clip.
export function syntheticVideo(ffmpeg) {
  const dir = mkdtempSync(path.join(tmpdir(), 'polypage-smoke-media-'));
  const out = path.join(dir, 'clip.webm');
  try {
    const run = spawnSync(ffmpeg, [
      '-nostdin', '-loglevel', 'error', '-f', 'lavfi', '-i', 'color=c=blue:s=320x180:r=10',
      '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=16000:duration=7',
      '-t', '7', '-c:v', 'libvpx', '-c:a', 'libopus', out,
    ], { windowsHide: true, encoding: 'utf8' });
    if (run.status !== 0) {
      throw Error(`Cannot generate the synthetic video (${run.error?.code ?? run.status}). Set FFMPEG_PATH to FFmpeg with libvpx and libopus.`);
    }
    return readFileSync(out);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** Handle the actual HTTP request, preserving binary bytes when parsing multipart. */
export async function replyToAsr(req, res, uploads) {
  uploads.attempts++;
  const fail = status => res.writeHead(status).end('invalid smoke upload');
  if (req.url !== asrPath) return fail(404);
  if (req.method !== 'POST') return fail(405);
  const type = req.headers['content-type'] ?? '';
  if (!/^multipart\/form-data\s*;/i.test(type)) return fail(415);
  let form;
  try {
    const parts = [];
    let size = 0;
    for await (const part of req) {
      size += part.length;
      if (size > 20 * 1024 * 1024) return fail(413);
      parts.push(part);
    }
    form = await new Response(Buffer.concat(parts), { headers: { 'content-type': type } }).formData();
  } catch {
    return fail(400);
  }
  const file = form.get('file');
  const single = (key, value) => form.getAll(key).length === 1 && form.get(key) === value;
  if (!single('model', 'whisper-1') || !single('response_format', 'verbose_json') ||
      !single('timestamp_granularities[]', 'segment') || form.getAll('file').length !== 1 ||
      !(file instanceof File) || !file.name || !/^audio\/webm\b/i.test(file.type) || !file.size) return fail(400);
  const bytes = Buffer.from(await file.arrayBuffer());
  if (bytes.length <= 39 || bytes.readUInt32BE() !== 0x1a45dfa3 || !bytes.includes('A_OPUS')) return fail(400);
  uploads.accepted.push(bytes);
  const text = 'Hello from ASR';
  return res.writeHead(200, { 'Content-Type': 'application/json' })
    .end(JSON.stringify({ text, segments: [{ start: 0, end: 2, text }] }));
}

// Each loopback fixture includes at least one scannable paragraph. The content
// listener can answer before its initial settings and scan have completed.
export function fixtureReady(state, url) {
  return state?.injected === true && state.isTopFrame === true && state.frameUrl === url &&
    state.blacklisted === false && state.total > 0;
}

export function tmComplete(text, state, pending) {
  return text === `[译] ${tmSentence}` && state?.translated === 1 &&
    state.pending === 0 && state.failed === 0 && pending === 0;
}

export function autoTranslationComplete(state, requests, paragraphs) {
  return state?.pageLanguage === 'en' && state.active === true && state.autoSkipped === false &&
    state.translated === 4 && state.failed === 0 && state.pending === 0 &&
    requests.length === 4 && paragraphs.length === 4 && new Set(paragraphs).size === 4 &&
    paragraphs.every(text => requests.filter(entry => entry.text === text).length === 1) &&
    requests.every(entry => entry.target === 'Chinese');
}

export function tmHit(before, after) {
  return before.entries > 0 && after.entries === before.entries && after.hits === before.hits + 1 &&
    after.sessionHits === before.sessionHits + 1 && after.calls === before.calls;
}

export function hoverComplete(requests, preview, final) {
  const expected = `[译] ${hoverSentence}`;
  return requests.length === 1 && requests[0].stream === true &&
    requests[0].text === hoverSentence && preview?.startsWith('[译] ') &&
    preview.length < expected.length && expected.startsWith(preview) && final === expected;
}

export function cueComplete(rows, text) {
  return rows?.src === text && rows.dst === `[译] ${text}`;
}

export function recoveredPdf({ oldId, newId, oldGone, interrupted, replayed, saved, resumed, final }) {
  return !!oldId && !!newId && newId !== oldId && oldGone && interrupted && replayed === 1 &&
    !!saved?.textHash && saved.key === 'p1-0' && resumed?.some(t =>
      t.key === saved.key && t.textHash === saved.textHash) && final === `[slow] ${saved.text}`;
}

export function assertHeldPage(command, attempts, texts) {
  assert.equal(command?.ok, true);
  assert.ok(attempts.length && texts.length);
  assert.deepEqual(attempts.flatMap(a => a.texts).sort(), [...texts].sort());
  assert.ok(attempts.every(a => a.held === true && !a.interrupted));
}

export function pageTaskSnapshot(nodes, rows, tabId, pageUrl) {
  assert.equal(rows.length, nodes.length);
  const tasks = nodes.map(({ key, textHash }) => {
    const row = rows.find(r => r.tabId === tabId && r.frameId === 0 && r.pageUrl === pageUrl &&
      r.state === 'inflight' && r.taskKey === key && r.textHash === textHash);
    assert.ok(key && textHash && row?.recordId, 'Missing original page task ' + key);
    return { key, textHash, recordId: row.recordId };
  });
  assert.equal(new Set(tasks.map(t => t.recordId)).size, nodes.length);
  return tasks;
}

export function assertResumeDelivery(messages, tasks) {
  assert.ok(tasks.length);
  assert.equal(messages.length, 1);
  const byKey = (a, b) => a.key.localeCompare(b.key);
  assert.deepEqual([...messages[0]].sort(byKey), [...tasks].sort(byKey));
}
