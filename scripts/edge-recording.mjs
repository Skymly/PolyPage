import { build } from 'vite';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createServer } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { openFixtureBrowser } from './chromium-fixture.mjs';

export async function recordFixture() {
  const bundle = await build({
    configFile: false, logLevel: 'error',
    build: { write: false, lib: { entry: 'src/content/media.ts', formats: ['iife'], name: 'media' } },
  });
  const fixtureDir = await mkdtemp(path.join(os.tmpdir(), 'polypage-edge-audio-'));
  const samplePath = path.join(fixtureDir, 'sample.webm');
  execFileSync(process.env.FFMPEG_PATH || 'ffmpeg', [
    '-v', 'error', '-f', 'lavfi', '-i', 'sine=frequency=880:duration=2',
    '-f', 'lavfi', '-i', 'color=c=gray:size=160x90:rate=10', '-t', '2',
    '-c:v', 'libvpx', '-c:a', 'libopus', '-f', 'webm', samplePath,
  ], { windowsHide: true });
  const sample = await readFile(samplePath);
  const server = createServer((req, res) => {
    if (req.url === '/sample.webm') {
      res.writeHead(200, {
        'content-type': 'audio/webm',
        'content-length': sample.byteLength,
        'accept-ranges': 'bytes',
      });
      res.end(sample);
      return;
    }
    res.writeHead(200, { 'content-type': 'text/html' }).end('<!doctype html><title>audio fixture</title>');
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${server.address().port}/`;
  const browser = await openFixtureBrowser(null);
  try {
    const page = await browser.page(url);
    for (let i = 0; i < 100; i++) {
      if ((await page.eval('location.href')).startsWith(url)) break;
      await new Promise(resolve => setTimeout(resolve, 20));
    }
    const recording = await page.eval(`(async () => {
      ${bundle[0].output[0].code}
      const track = document.createElement('audio');
      track.src = ${JSON.stringify(url + 'sample.webm')};
      track.loop = true;
      track.muted = false;
      track.volume = 0;
      document.documentElement.append(track);
      await new Promise((resolve, reject) => {
        if (track.readyState >= 2) resolve();
        else {
          track.onloadeddata = resolve;
          track.onerror = () => reject(new Error('fixture media failed to load: ' + (track.error?.code ?? 'unknown') + ' ' + (track.error?.message ?? '')));
        }
      });
      await track.play();
      const debug = {
        readyState: track.readyState,
        duration: track.duration,
        paused: track.paused,
        tracks: track.captureStream().getAudioTracks().length,
      };
      const directStream = new MediaStream(track.captureStream().getAudioTracks());
      const directRecorder = new MediaRecorder(directStream, { mimeType: 'audio/webm;codecs=opus' });
      let directBytes = 0;
      directRecorder.ondataavailable = e => { directBytes += e.data.size; };
      const directStopped = new Promise(resolve => { directRecorder.onstop = resolve; });
      directRecorder.start(100);
      await new Promise(resolve => setTimeout(resolve, 500));
      directRecorder.requestData();
      directRecorder.stop();
      await directStopped;
      debug.directBytes = directBytes;
      const { bytes, mime } = await media.captureMediaWindow(track, 1);
      track.pause();
      return { bytes: Array.from(bytes), mime, debug };
    })()`, { userGesture: true });
    console.log('Edge recorder debug:', recording.debug);
    assert.match(recording.mime, /^audio\/webm;\s*codecs=opus$/i);
    assert.ok(recording.bytes.length > 0, `Edge recorder returned ${recording.bytes.length} bytes`);
    console.log(`Edge captureMediaWindow: ${recording.mime}, ${recording.bytes.length} bytes`);
    return { bytes: Buffer.from(recording.bytes), mime: recording.mime };
  } finally {
    await browser.close();
    server.close();
    await rm(fixtureDir, { recursive: true, force: true });
  }
}
