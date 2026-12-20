import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

export const tmSentence = 'The translation memory should reuse this exact sentence.';
export const hoverSentence = 'This newly inserted paragraph must be streamed when the pointer reaches it.';
export const asrPath = '/v1/audio/transcriptions';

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
export async function replyToAsr(req, res, accepted) {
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
  accepted(bytes);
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

export function autoTranslationComplete(state, requests, paragraph) {
  return state?.pageLanguage === 'en' && state.active === true && state.autoSkipped === false &&
    state.translated === 4 && state.failed === 0 && state.pending === 0 &&
    requests.length === 4 && requests.some(entry => entry.text === paragraph) &&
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
