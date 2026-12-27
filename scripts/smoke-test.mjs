/**
 * End-to-end smoke test (headless Edge by default, Google Chrome with --chrome).
 *
 *  - serves fixture pages (port 8123; cross-origin port 8125) and a mock
 *    OpenAI-compatible API (8124, with SSE streaming support);
 *  - launches the selected browser with dist/ loaded as an unpacked extension;
 *  - drives the content script through the real runtime/tabs pipeline;
 *  - 1.0 assertions stay intact (zero regression, spec 2.0 §0 item 1);
 *  - 2.0 additions: inline mode, Shadow DOM, iframes + frame aggregation,
 *    site rules, selection translate, SSE streaming hover, bilingual export,
 *    the REAL .NET gateway via Native Messaging, and failover chains.
 *
 * All commands go to the child browser's private DevTools pipe.
 * --isolated omits system installation, registry access and the installed-host case.
 *
 * Env overrides (M-91): EDGE_PATH, CHROME_PATH, SMOKE_PORT_PAGE / SMOKE_PORT_API /
 * SMOKE_PORT_XORIGIN, SMOKE_CDP_PORT, FFMPEG_PATH.
 */
import { createServer } from 'node:http';
import { spawnSync } from 'node:child_process';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, writeFile, rm } from 'node:fs/promises';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import os from 'node:os';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { DEFAULT_GATEWAY_EXE, ensurePublishedGateway } from './ensure-gateway-publish.mjs';
import { openFixtureBrowser } from './chromium-fixture.mjs';
import { assertGoogleChrome, assertHeldPage, assertResumeDelivery, pageTaskSnapshot, activeSmokeHost,
  autoTranslationComplete, findChromeExecutable, cueComplete, fixtureReady, hoverComplete, hoverSentence, recoveredPdf, replyToAsr,
  smokeHosts, syntheticVideo, tmComplete, tmHit, tmSentence } from './smoke-checks.mjs';
import { hashText } from './shared-source.mjs';
import { taskRows } from './fixtures/browser-probes.mjs';
import { hasThinkResidue } from './translation-output-check.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const distDir = path.join(root, 'dist');
const isolated = process.argv.includes('--isolated');
const useChrome = process.argv.includes('--chrome');
if (process.argv.slice(2).some(arg => !['--isolated', '--chrome'].includes(arg))) {
  throw Error('Usage: smoke-test.mjs [--chrome] [--isolated]');
}
function envPort(name, fallback) {
  const raw = process.env[name];
  if (raw == null || raw === '') return fallback;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1 || n > 65535) {
    throw new Error(`${name}=${JSON.stringify(raw)} is not a valid TCP port`);
  }
  return n;
}

const PORT_PAGE = envPort('SMOKE_PORT_PAGE', 8123);
const PORT_API = envPort('SMOKE_PORT_API', 8124);
const PORT_XORIGIN = envPort('SMOKE_PORT_XORIGIN', 8125);
const PORT_CDP = !isolated && process.env.SMOKE_CDP_PORT ? envPort('SMOKE_CDP_PORT', 9222) : undefined;
const BROWSER = useChrome ? (findChromeExecutable() ?? '') :
  process.env.EDGE_PATH ||
  'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe';
const FFMPEG = process.env.FFMPEG_PATH || 'ffmpeg';
const GATEWAY_EXE = DEFAULT_GATEWAY_EXE;
const { installed: HOST_NAME, missing: MISSING_HOST } = smokeHosts();
const LOCAL_APP_DATA = process.env.LOCALAPPDATA ?? path.join(os.homedir(), 'AppData', 'Local');
const GATEWAY_DIR = path.join(LOCAL_APP_DATA, 'PolyPage');
const HOST_MANIFEST = path.join(GATEWAY_DIR, `${HOST_NAME}.json`);
const FIREFOX_MANIFEST = path.join(GATEWAY_DIR, `${HOST_NAME}.firefox.json`);
const SMOKE_INSTALLED_EXE = path.join(GATEWAY_DIR, `${HOST_NAME}.exe`);

/* ------------------------------- test fixtures ------------------------------- */

const P1 = 'The quick brown fox jumps over the lazy dog near the river bank.';
const P2 = 'Machine learning models require large amounts of training data.';
const P3 = 'Open source software has changed the way companies build products.';

const heading = 'A test article heading long enough to translate';
const pageTexts = [heading, P1, P2, P3];
const testPage = `<!doctype html>
<html><head><meta charset="utf-8"><title>Smoke</title></head>
<body>
  <article>
    <h1>${heading}</h1>
    <p id="p1">${P1}</p>
    <p id="p2">${P2}</p>
    <p id="p3">${P3}</p>
  </article>
</body></html>`;

const shadowPage = `<!doctype html>
<html><head><meta charset="utf-8"><title>Shadow</title></head>
<body>
  <p id="outside">A normal paragraph outside any shadow root lives here.</p>
  <div id="shadow-host"></div>
  <script>
    const host = document.getElementById('shadow-host');
    const shadow = host.attachShadow({ mode: 'open' });
    const p = document.createElement('p');
    p.id = 'shadow-p';
    p.textContent = 'This paragraph lives inside an open shadow root element.';
    shadow.appendChild(p);
  </script>
</body></html>`;

const iframeChildPage = `<!doctype html>
<html><head><meta charset="utf-8"><title>Frame child</title></head>
<body>
  <p id="frame-p1">The iframe child paragraph contains enough text to translate.</p>
  <p id="frame-p2">Another frame paragraph with plenty of translatable content.</p>
</body></html>`;

const iframesPage = `<!doctype html>
<html><head><meta charset="utf-8"><title>Iframes</title></head>
<body>
  <p id="top-p">The top-level page paragraph sits next to two embedded frames.</p>
  <iframe id="same-origin" src="http://127.0.0.1:${PORT_PAGE}/iframe-child.html" width="400" height="200"></iframe>
  <iframe id="cross-origin" src="http://127.0.0.1:${PORT_XORIGIN}/iframe-child.html" width="400" height="200"></iframe>
</body></html>`;

const selectionText = 'Selecting this sentence should reveal a floating translate button nearby.';
const selectionPage = `<!doctype html>
<html><head><meta charset="utf-8"><title>Selection</title></head>
<body>
  <p id="sel-p">${selectionText}</p>
</body></html>`;

const navPage = `<!doctype html>
<html><head><meta charset="utf-8"><title>Nav</title></head>
<body>
  <nav id="sidebar">
    <ul>
      <li id="nav-contents"><a href="#toc">Contents</a></li>
      <li id="nav-about"><a href="#about">About Wikipedia</a></li>
      <li id="nav-tools"><a href="#tools">Tools</a></li>
    </ul>
  </nav>
  <main>
    <p id="nav-prose">The article body paragraph stays long enough for a bilingual block.</p>
  </main>
</body></html>`;

const inlinePage = `<!doctype html>
<html><head><meta charset="utf-8"><title>Inline</title></head>
<body>
  <p id="in1">Lead text with <strong>bold markup</strong> and <a href="#">a hyperlink</a> inside the paragraph.</p>
  <p id="in2">A second paragraph that stays plain but long enough for translation.</p>
</body></html>`;

/* --------------------------- 3.0 fixtures: PDF ------------------------------- */

/** Escape PDF string literal specials. */
function pdfEscape(text) {
  return text.replace(/\\/g, '\\\\').replace(/\(/g, '\\(').replace(/\)/g, '\\)');
}

/**
 * Build a small multi-page PDF with a real text layer (Helvetica, one Tj per
 * line). Page 4 has an empty content stream => "scanned" page. Xref offsets
 * are computed programmatically so pdf.js accepts the file.
 */
function buildFixturePdf() {
  const HEADER = 'SMOKE CONFERENCE 2026';
  const pages = [
    {
      lines: [
        { t: HEADER, y: 760, size: 9 },
        { t: 'The bilingual reader extracts text layers page by page.', y: 700, size: 12 },
        { t: 'Paragraph clustering rebuilds readable blocks for translation.', y: 680, size: 12 },
        { t: 'A second paragraph starts after a larger vertical gap below.', y: 620, size: 12 },
        { t: '1', y: 40, size: 9 },
      ],
    },
    {
      lines: [
        { t: HEADER, y: 760, size: 9 },
        { t: 'Headers repeating on most pages are filtered before translation.', y: 700, size: 12 },
        { t: '2', y: 40, size: 9 },
      ],
    },
    {
      lines: [
        { t: HEADER, y: 760, size: 9 },
        { t: 'Cache keys carry the document fingerprint for zero-cost reopens.', y: 700, size: 12 },
        { t: '3', y: 40, size: 9 },
      ],
    },
    { lines: [] }, // scanned page placeholder (no text layer)
  ];

  const objects = []; // 1-based; each entry: raw body between "N 0 obj" and "endobj"
  const pageObjIds = [];
  // Reserve ids: 1 catalog, 2 pages tree, 3 font; pages start at 4.
  let nextId = 4;
  const perPage = pages.map((page) => {
    const pageId = nextId++;
    const contentId = nextId++;
    pageObjIds.push(pageId);
    const ops = ['BT'];
    for (const line of page.lines) {
      ops.push(`/F1 ${line.size} Tf`);
      ops.push(`1 0 0 1 50 ${line.y} Tm`);
      ops.push(`(${pdfEscape(line.t)}) Tj`);
    }
    ops.push('ET');
    const stream = ops.join('\n');
    objects[contentId - 1] = `<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`;
    objects[pageId - 1] =
      `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] ` +
      `/Resources << /Font << /F1 3 0 R >> >> /Contents ${contentId} 0 R >>`;
    return pageId;
  });
  objects[0] = `<< /Type /Catalog /Pages 2 0 R >>`;
  objects[1] = `<< /Type /Pages /Kids [${pageObjIds.map((id) => `${id} 0 R`).join(' ')}] /Count ${pages.length} >>`;
  objects[2] = `<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>`;

  let out = '%PDF-1.4\n';
  const offsets = [];
  for (let i = 0; i < objects.length; i++) {
    offsets.push(out.length);
    out += `${i + 1} 0 obj\n${objects[i]}\nendobj\n`;
  }
  const xrefPos = out.length;
  out += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (const off of offsets) out += `${String(off).padStart(10, '0')} 00000 n \n`;
  out += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefPos}\n%%EOF`;
  return Buffer.from(out, 'latin1');
}

const fixturePdf = buildFixturePdf();

/* ------------------------ 3.0 fixtures: image & video ------------------------ */

/** 1x1 red PNG, displayed at 320x240 via CSS so the hover button qualifies. */
const PNG_1PX_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';

const helloWorldPng = readFileSync(path.join(root, 'scripts', 'fixtures', 'hello-world.png'));

const imagePage = `<!doctype html>
<html><head><meta charset="utf-8"><title>Image</title></head>
<body>
  <p id="img-caption">Hover the picture below and use PolyPage to translate its text.</p>
  <img id="photo" src="/img.png" alt="fixture" style="width:320px;height:240px;background:#ddd;" />
</body></html>`;

const tessImagePage = `<!doctype html>
<html><head><meta charset="utf-8"><title>Tesseract</title></head>
<body>
  <p id="tess-caption">Hover the HELLO WORLD fixture and run local OCR.</p>
  <img id="photo" src="/hello-world.png" alt="hello world" style="width:480px;height:140px;background:#fff;" />
</body></html>`;

const subtitleVtt = `WEBVTT

1
00:00:01.000 --> 00:00:03.000
Hello from the smoke fixture

2
00:00:04.000 --> 00:00:06.000
Second cue line here
`;

const videoPage = `<!doctype html>
<html><head><meta charset="utf-8"><title>Video</title></head>
<body>
  <p id="vid-caption">A fixture video with a WebVTT subtitle track.</p>
  <video id="vid" width="480" height="270" controls src="/clip.webm" preload="auto" style="background:#000;">
    <track kind="subtitles" src="/subs.vtt" srclang="en" label="English" default />
  </video>
</body></html>`;

// Set FFMPEG_PATH when FFmpeg with libvpx and libopus is not on PATH.
const clipWebm = syntheticVideo(FFMPEG);

const captionlessPage = `<!doctype html>
<html><head><meta charset="utf-8"><title>Captionless</title></head>
<body>
  <p id="asr-caption">A fixture video with no subtitle track.</p>
  <video id="vid" width="480" height="270" controls preload="auto" src="/clip.webm" style="background:#000;"></video>
</body></html>`;

function startPageServer() {
  return new Promise((resolve) => {
    const server = createServer((req, res) => {
      const url = req.url ?? '/';
      const pages = {
        '/': testPage,
        '/shadow.html': shadowPage,
        '/iframes.html': iframesPage,
        '/iframe-child.html': iframeChildPage,
        '/selection.html': selectionPage,
        '/inline.html': inlinePage,
        '/nav.html': navPage,
        '/tm-a.html': `<!doctype html><p id="tm-sent">${tmSentence}</p>`,
        '/tm-b.html': `<!doctype html><p id="tm-sent">${tmSentence}</p>`,
        '/image.html': imagePage,
        '/tess-image.html': tessImagePage,
        '/video.html': videoPage,
        '/captionless.html': captionlessPage,
      };
      const pathOnly = url.split('?')[0];
      if (pathOnly === '/sample.pdf') {
        res.writeHead(200, { 'Content-Type': 'application/pdf' });
        return res.end(fixturePdf);
      }
      if (pathOnly === '/img.png') {
        res.writeHead(200, { 'Content-Type': 'image/png' });
        return res.end(Buffer.from(PNG_1PX_BASE64, 'base64'));
      }
      if (pathOnly === '/hello-world.png') {
        res.writeHead(200, { 'Content-Type': 'image/png' });
        return res.end(helloWorldPng);
      }
      if (pathOnly === '/subs.vtt') {
        res.writeHead(200, { 'Content-Type': 'text/vtt; charset=utf-8' });
        return res.end(subtitleVtt);
      }
      if (pathOnly === '/clip.webm') {
        const start = Number(req.headers.range?.match(/^bytes=(\d+)-/)?.[1] ?? 0);
        res.writeHead(req.headers.range ? 206 : 200, {
          'Content-Type': 'video/webm', 'Content-Length': clipWebm.length - start, 'Accept-Ranges':'bytes',
          ...(req.headers.range ? { 'Content-Range': `bytes ${start}-${clipWebm.length-1}/${clipWebm.length}` } : {}),
        });
        return res.end(clipWebm.subarray(start));
      }
      const html = pages[pathOnly];
      if (!html) {
        res.writeHead(404);
        return res.end('not found');
      }
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(html);
    });
    server.listen(PORT_PAGE, '127.0.0.1', () => resolve(server));
  });
}

function startCrossOriginServer() {
  return new Promise((resolve) => {
    const server = createServer((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(iframeChildPage);
    });
    server.listen(PORT_XORIGIN, '127.0.0.1', () => resolve(server));
  });
}

function startMockApi() {
  let requests = 0;
  let sseRequests = 0;
  let visionRequests = 0;
  const uploads = { attempts: 0, accepted: [] };
  const history = [];
  const web = { hold: false, attempts: [] };
  let pending = 0;
  const hover = Promise.withResolvers();
  const pdf = { target: 'The bilingual reader extracts text layers page by page.', held: false,
    interrupted: false, replayed: 0, enabled: false };
  const server = createServer((req, res) => {
    if (!['/v1/chat/completions', '/custom-translate', '/slow-translate'].includes(req.url)) {
      return void replyToAsr(req, res, uploads);
    }
    if (req.method !== 'POST') return res.writeHead(405).end();
    pending++;
    res.once('close', () => pending--);
    let body = '';
    req.setEncoding('utf8');
    req.on('data', (c) => (body += c));
    req.on('end', async () => {
      requests++;
      let parsed;
      try {
        parsed = JSON.parse(body);
      } catch {
        res.writeHead(400);
        return res.end('{}');
      }

      // 2.0: deliberately slow endpoint for the cancel-on-restore phase.
      if ((req.url ?? '').startsWith('/slow-translate')) {
        const slowTexts = Array.isArray(parsed.q) ? parsed.q : [];
        if (slowTexts.some(text => pageTexts.includes(text))) {
          const attempt = { texts: slowTexts, held: web.hold, interrupted: false };
          web.attempts.push(attempt);
          res.once('close', () => { attempt.interrupted = !res.writableEnded; });
          if (attempt.held) return; // Only a disconnect can finish this request.
        }
        if (pdf.enabled && slowTexts.some(t => t.startsWith(pdf.target))) {
          if (!pdf.held) {
            pdf.held = true;
            pdf.text = slowTexts.find(t => t.startsWith(pdf.target));
            res.once('close', () => { pdf.interrupted = !res.writableEnded; });
            return; // Old request can never deliver a successful response.
          }
          pdf.replayed++;
        }
        await sleep(2000);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(
          JSON.stringify({ data: { translations: slowTexts.map((t) => `[slow] ${t}`) } }),
        );
      }

      // 3.0 (pillar F): multimodal vision endpoint — user content is an
      // array containing an image_url part; reply with fixed segments.
      const firstUser = Array.isArray(parsed.messages)
        ? parsed.messages.filter((m) => m.role === 'user').pop()
        : null;
      if (firstUser && Array.isArray(firstUser.content)) {
        const hasImage = firstUser.content.some((p) => p?.type === 'image_url');
        if (hasImage) {
          visionRequests++;
          res.writeHead(200, { 'Content-Type': 'application/json' });
          return res.end(
            JSON.stringify({
              choices: [
                {
                  message: {
                    content:
                      '[{"text":"HELLO WORLD","translation":"你好，世界"},' +
                      '{"text":"PolyPage 3.0","translation":"PolyPage 3.0（测试）"}]',
                  },
                },
              ],
            }),
          );
        }
      }

      // 2.0: gateway HttpBackend endpoint (custom JSON shape).
      if ((req.url ?? '').startsWith('/custom-translate')) {
        const texts = Array.isArray(parsed.q) ? parsed.q : [];
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(
          JSON.stringify({ data: { translations: texts.map((t) => `[gw] ${t}`) } }),
        );
      }

      const user = parsed.messages?.filter((m) => m.role === 'user').pop()?.content ?? '';
      const numbered = [...user.matchAll(/^\d+\)\s+(.*)$/gm)].map((m) => m[1]);
      // Single-item requests arrive wrapped in the user prompt template;
      // extract the trailing text so translations mirror real providers.
      const singleMatch = user.match(/Translate the following text from [^:]+:\s*\n\n([\s\S]+)$/);
      const texts =
        numbered.length > 0 ? numbered : [singleMatch ? singleMatch[1].trim() : user.trim()];
      const target = user.match(/^Translate the following (?:text|\d+ texts) from .+? to (.+?)[.:]$/m)?.[1];
      for (const text of texts) history.push({ text, stream: parsed.stream === true, target });
      const translations = texts.map((t) =>
        String(t).includes('Open source software')
          ? `<think>internal reasoning should not leak</think>[译] ${t}`
          : `[译] ${t}`,
      );

      // 2.0: SSE streaming response (spec 2.0 §7.3).
      if (parsed.stream === true) {
        sseRequests++;
        res.writeHead(200, {
          'Content-Type': 'text/event-stream',
          'Cache-Control': 'no-cache',
        });
        const full = translations[0];
        // Emit in growing chunks so the smoke test can observe increments.
        const chunks = [full.slice(0, 6), full.slice(6, 20), full.slice(20)];
        const firstAnswer = chunks[0];
        if (texts[0] === selectionText || texts[0] === hoverSentence) {
          chunks.unshift('fixture reasoning', '\n</thi', 'nk>');
        } else {
          // A distinct reasoning channel gives the append-only preview a safe boundary.
          res.write('data: {"choices":[{"delta":{"reasoning_content":"private draft"}}]}\n\n');
        }
        for (const chunk of chunks) {
          if (chunk === '') continue;
          res.write(
            `data: ${JSON.stringify({ choices: [{ delta: { content: chunk } }] })}\n\n`,
          );
          if (texts[0] === hoverSentence && chunk === firstAnswer) await hover.promise;
          await sleep(40);
        }
        res.write('data: [DONE]\n\n');
        return res.end();
      }

      const content = numbered.length > 0 ? JSON.stringify(translations) : translations[0];
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ choices: [{ message: { content } }] }));
    });
  });
  return new Promise((resolve) => {
    server.listen(PORT_API, '127.0.0.1', () =>
      resolve({
        server,
        count: () => requests,
        sseCount: () => sseRequests,
        visionCount: () => visionRequests,
        uploads,
        pending: () => pending,
        history, hover, pdf, web,
      }),
    );
  });
}

/* --------------------------------- CDP client -------------------------------- */

let browserCdp;
async function targets() {
  return (await browserCdp.send('Target.getTargets')).targetInfos;
}

async function connect(target) {
  const session = await browserCdp.attach(target.targetId);
  return { ...session, eval: (expression, timeoutMs) => session.eval(expression, { timeoutMs }) };
}

async function captureSmokeScreenshot() {
  const dir = path.join(os.tmpdir(), 'polypage-smoke-diagnostics');
  mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `crash-${Date.now()}.png`);
  try {
    const page = (await targets()).find((t) => t.type === 'page');
    if (!page) return null;
    const client = await connect(page);
    try {
      const { data } = await client.send('Page.captureScreenshot', { format: 'png' }, 8000);
      if (!data) return null;
      writeFileSync(file, Buffer.from(data, 'base64'));
      return file;
    } finally {
      client.close();
    }
  } catch {
    return null;
  }
}

async function until(label, test, timeoutMs = 6000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const found = await test();
    if (found) return found;
    await sleep(50);
  }
  throw Error(`Timed out: ${label}`);
}

function waitForTarget(predicate, label, timeoutMs = 20000) {
  return until(label, async () => (await targets()).find(predicate), timeoutMs);
}
/* ----------------------------------- main ------------------------------------ */

if (!existsSync(BROWSER)) {
  console.error(useChrome
    ? 'Google Chrome not found. Set CHROME_PATH to the absolute path of chrome.exe.'
    : `Edge not found at ${BROWSER}. Set EDGE_PATH to msedge.exe.`);
  process.exit(1);
}

let ownsInstallation = false;
function uninstallSmokeHost() {
  if (isolated || !ownsInstallation) return;
  const run = spawnSync(GATEWAY_EXE, ['--host-name', HOST_NAME, '--uninstall'], { stdio: 'ignore' });
  if (run.status !== 0) throw Error('Smoke gateway removal failed: ' + HOST_NAME);
  ownsInstallation = false;
}

if (!isolated) ensurePublishedGateway(GATEWAY_EXE);

const pageServer = await startPageServer();
const xoriginServer = await startCrossOriginServer();
const mock = await startMockApi();

/* ---------------------- gateway installation (2.0 pillar A) ------------------- */

let gatewayInstalled = false;
const gatewayConfigPath = path.join(await mkdtemp(path.join(tmpdir(), 'polypage-smoke-gw-')), 'gateway.json');
await writeFile(
  gatewayConfigPath,
  JSON.stringify({
    defaultBackend: 'stub-http',
    ollama: [],
    http: [
      {
        id: 'stub-http',
        name: 'Smoke stub backend',
        url: `http://127.0.0.1:${PORT_API}/custom-translate`,
        method: 'POST',
        bodyTemplate: '{ "q": {{texts}}, "from": "{{sourceLanguage}}", "to": "{{targetLanguage}}" }',
        responsePath: 'data.translations',
        apiKey: '',
        headers: {},
        timeoutMs: 10000,
      },
    ],
  }),
);

let failures = 0;
let passed = 0;
let lastCheckName = '(none yet)';
function check(name, cond, detail = '') {
  lastCheckName = name;
  if (cond) {
    passed++;
    console.log(`  PASS  ${name}`);
  } else {
    failures++;
    console.log(`  FAIL  ${name}${detail ? ` — ${detail}` : ''}`);
  }
}

/* ------------------------------- settings helper ------------------------------ */

function providerOpenAi(id, name, baseUrl) {
  return {
    id,
    name,
    type: 'openai-compatible',
    baseUrl,
    apiKey: 'test-key',
    model: 'mock-model',
    transcriptionModel: 'whisper-1',
    sourceLanguage: 'English',
    targetLanguage: 'Chinese',
    timeoutMs: 15000,
    maxBatchItems: 10,
    maxBatchChars: 6000,
    systemPrompt: 'Translate. Output only translations.',
    userPromptTemplate:
      'Translate the following text from {{sourceLanguage}} to {{targetLanguage}}:\n\n{{text}}',
    temperature: 0.2,
    maxTokens: 4096,
    headers: {},
    enabled: true,
    supportsVision: true,
    supportsAsr: true,
    supportsStreaming: true,
  };
}

function settingsPayload(overrides) {
  return JSON.stringify({
    schemaVersion: 2,
    activeProviderId: 'mock',
    providers: [providerOpenAi('mock', 'Mock LLM', `http://127.0.0.1:${PORT_API}/v1`)],
    defaultDisplayMode: 'bilingual',
    autoTranslate: false,
    blacklist: [],
    defaultSourceLanguage: 'auto',
    defaultTargetLanguage: '简体中文',
    cacheEnabled: false,
    minTextLength: 6,
    glossary: [],
    glossaryVersion: 0,
    siteRules: [],
    failoverChain: [],
    selectionTranslate: 'always',
    inlineBudget: 300,
    viewportBudget: 500,
    ...overrides,
  });
}

let ext = null;
let extensionId = null;

/** Target an exact fixture URL. Only readiness probes address the top frame alone. */
function sendToTabWithUrl(url, cmdJson, topOnly = false) {
  return `
    (async () => {
      const tabs = await chrome.tabs.query({});
      const tab = tabs.find((t) => t.url === ${JSON.stringify(url)});
      if (!tab) throw new Error('no tab matching ' + ${JSON.stringify(url)});
      return await chrome.tabs.sendMessage(tab.id, ${cmdJson}${topOnly ? ', {frameId:0}' : ''});
    })()`;
}

async function readOcrPanel(urlPrefix) {
  const state = await ext.eval(sendToTabWithUrl(urlPrefix, `{ type: 'wt:get-state' }`));
  return state?.ocrPanelText ?? '';
}

async function requestImageOcr(urlPrefix, src) {
  return ext.eval(
    sendToTabWithUrl(urlPrefix, `{ type: 'wt:translate-image', url: ${JSON.stringify(src)} }`),
  );
}

async function hoverFixtureImage(client, reload = false) {
  const previous = reload ? await client.eval('performance.timeOrigin') : null;
  if (reload) await client.eval('location.reload()');
  const deadline = Date.now() + 6000;
  // The caption is indexed after the image controller has received settings.
  const point = await until('image and content listener ready', () => client.eval(`(() => {
    const img = document.querySelector('#photo');
    if (performance.timeOrigin === ${previous} || !img?.naturalWidth ||
        !document.querySelector('p[data-wt-id]')) return null;
    const r = img.getBoundingClientRect();
    return {x:r.left + 12, y:r.top + r.height/2};
  })()`).catch(() => null));
  await client.send('Input.dispatchMouseEvent', {type:'mouseMoved', x:1, y:1});
  await client.send('Input.dispatchMouseEvent', {type:'mouseMoved', ...point});
  return until('visible OCR hover entry', () => client.eval(`(() => {
    const button = document.querySelector('.wt-img-btn');
    const r = button?.getBoundingClientRect();
    if (!r?.width || !r.height) return null;
    const x = r.left + r.width/2, y = r.top + r.height/2;
    return document.elementFromPoint(x,y) === button && {x,y,title:button.title,cursor:button.style.cursor};
  })()`), deadline - Date.now());
}

/** CDP can report a new target before tabs.query or the content script is ready.
 * Retry only the read-only probe; a translate command must run exactly once. */
async function openPage(browserCdp, url) {
  const deadline = Date.now() + 20000;
  const target = await browserCdp.send('Target.createTarget', { url });
  const client = await connect(target);
  await client.send('Runtime.enable');
  await until(`fixture ready: ${url}`, async () => {
    const loaded = await client.eval(`location.href === ${JSON.stringify(url)} &&
      document.readyState === 'complete'`).catch(() => false);
    if (!loaded || !url.startsWith('http:')) return loaded;
    const state = await ext.eval(sendToTabWithUrl(url, `{type:'wt:get-state'}`, true)).catch(() => null);
    return fixtureReady(state, url);
  }, deadline - Date.now());
  return client;
}

async function waitForExtensionSettings(client, url, id) {
  const deadline = Date.now() + 15000;
  let state;
  while (Date.now() < deadline) {
    try {
      state = await client.eval(`
        (async () => {
          const url = location.href;
          const id = globalThis.chrome?.runtime?.id;
          const storage = globalThis.chrome?.storage?.local;
          const ready = document.readyState === 'complete' && url === ${JSON.stringify(url)} &&
            id === ${JSON.stringify(id)} && !!storage;
          const settings = ready && !!(await storage.get('settings')).settings;
          return { url, id, settings };
        })()`, 2000);
      if (state?.settings) return;
    } catch {
      // A navigation can replace the default execution context mid-evaluation.
    }
    await sleep(150);
  }
  throw new Error(`PolyPage Options settings unavailable: ${JSON.stringify(state ?? null)}`);
}

async function closePage(browserCdp, urlPrefix) {
  for (const t of (await targets()).filter((x) => x.type === 'page' && x.url.startsWith(urlPrefix))) {
    try {
      await browserCdp.send('Target.closeTarget', { targetId: t.targetId });
    } catch {
      /* ignore */
    }
  }
  await sleep(300);
}

async function visitReaderPage(viewer, number, selector) {
  const deadline = Date.now() + 9000;
  try {
    await until('PDF jump form ready', () => viewer.eval(`(() => {
      const form = document.querySelector('#page-jump');
      const field = document.querySelector('#page-number');
      if (!form?.offsetWidth || !field || document.querySelector('#document')?.getAttribute('aria-busy') !== 'false') return false;
      field.value = '${number}';
      let handled = false;
      form.addEventListener('submit', event => { handled = event.defaultPrevented; }, {once:true});
      form.requestSubmit();
      if (!handled) throw Error('Unhandled PDF page jump');
      return true;
    })()`), deadline - Date.now());
    await until(`page ${number} shows ${selector}`, () =>
      viewer.eval(`!!document.querySelector(${JSON.stringify(`[data-page="${number}"] ${selector}`)})`),
      deadline - Date.now());
  } catch (error) {
    console.error('PDF reader state:', await viewer.eval(`({
      hasSource: new URLSearchParams(location.search).has('src'),
      busy: document.querySelector('#document')?.getAttribute('aria-busy'),
      progress: document.querySelector('#progress')?.textContent,
      error: document.querySelector('#fatal:not(.hidden),.page-error,.dst.error')?.textContent
    })`).catch(() => null));
    throw error;
  }
}

async function saveSettingsThroughExtension(payload) {
  const res = await ext.eval(
    `chrome.runtime.sendMessage({ type: 'save-settings', settings: ${payload} })`,
  );
  return res?.ok === true;
}

async function reloadForLanguageCheck(page, url, label, accept, timeoutMs) {
  const previous = await page.eval('performance.timeOrigin');
  await page.eval('location.reload()');
  let state;
  try {
    return await until(label, async () => {
      // A tab can still answer messages from the old document, or lose the
      // reply channel during the navigation. Wait inside the original deadline.
      const ready = await page.eval(`performance.timeOrigin !== ${previous} &&
        document.readyState === 'complete' && location.href === ${JSON.stringify(url)}`).catch(() => false);
      if (!ready) return false;
      state = await ext.eval(sendToTabWithUrl(url, `{type:'wt:get-state'}`)).catch(() => null);
      return state?.frameUrl === url && accept(state) && state;
    }, timeoutMs);
  } catch (error) {
    const { active, autoSkipped, pageLanguage, translated, pending, failed } = state ?? {};
    console.error('Auto-translation state:', { active, autoSkipped, pageLanguage, translated, pending, failed });
    throw error;
  }
}

async function waitForTmPage(page, url) {
  const value = await until('exact settled TM translation', async () => {
    const text = await page.eval(`document.querySelector('#tm-sent + .wt-bilingual-block:not(.wt-bilingual-pending):not(.wt-bilingual-error)')?.textContent`);
    const state = await ext.eval(sendToTabWithUrl(url, `{ type: 'wt:get-state' }`));
    return tmComplete(text, state, mock.pending()) && text;
  });
  const stats = await ext.eval(`chrome.runtime.sendMessage({type:'tm-stats'})`);
  return { ...stats, value, calls: mock.count() };
}

async function waitForCue(client, text) {
  return until('bilingual cue: ' + text, async () => {
    const rows = await client.eval(`(() => {
      const box = document.querySelector('.wt-subtitle-host')?.shadowRoot?.querySelector('.wt-sub-box');
      return {src:box?.querySelector('.wt-sub-src')?.textContent, dst:box?.querySelector('.wt-sub-dst')?.textContent};
    })()`);
    return cueComplete(rows, text) && rows;
  }, 10000);
}

async function restartWorker(isExtensionWorker) {
  const old = (await targets()).find(isExtensionWorker);
  assert.ok(old?.targetId, 'No extension worker to terminate');
  const oldId = old.targetId;
  const closed = await browserCdp.send('Target.closeTarget', { targetId: oldId });
  assert.equal(closed.success, true, 'Failed to terminate extension worker');
  const oldGone = await until('old worker must disappear', async () =>
    !(await targets()).some(t => t.targetId === oldId));
  await until('new worker answers an extension request', () =>
    ext.eval(`chrome.runtime.sendMessage({type:'get-cache-stats'}).then(r=>!!r).catch(()=>false)`, 4000).catch(()=>false));
  const replacement = await waitForTarget(t => isExtensionWorker(t) && t.targetId !== oldId, 'distinct replacement worker', 6000);
  return { oldId, newId: replacement.targetId, oldGone };
}

async function saveAndProbe(payload, hostName, worker) {
  assert.ok(activeSmokeHost(JSON.parse(payload), hostName), 'Unexpected host in test configuration');
  assert.ok(await saveSettingsThroughExtension(payload));
  const current = await ext.eval(`chrome.runtime.sendMessage({type:'get-full-settings'}).then(r=>r.settings)`);
  assert.ok(activeSmokeHost(current, hostName), 'Saved host differs from requested test host');
  const status = await ext.eval(`chrome.runtime.sendMessage({v:6,type:'host-status',hostName:${JSON.stringify(hostName)}})`);
  const seen = await worker.eval('globalThis.smokeHostsSeen');
  assert.ok(seen.includes(hostName) && seen.every(name => [HOST_NAME,MISSING_HOST].includes(name)));
  console.log('  Native target:', hostName, 'installed:', status.installed, 'protocol:', status.protocol);
  return status;
}

try {
  const builtManifest = JSON.parse(await readFile(path.join(distDir, 'manifest.json'), 'utf8'));
  browserCdp = await openFixtureBrowser(distDir, {
    executablePath: BROWSER, gatewayDirectory: path.dirname(gatewayConfigPath), debugPort: PORT_CDP,
  });
  const { product } = await browserCdp.send('Browser.getVersion');
  console.log('Smoke browser:', product, BROWSER);
  extensionId = browserCdp.extensionId;
  assert.match(extensionId, /^[a-p]{32}$/);
  const extensionOrigin = `chrome-extension://${extensionId}`;
  const workerUrl = `${extensionOrigin}/${builtManifest.background.service_worker}`;
  const isExtensionWorker = (target) => target.type === 'service_worker' && target.url === workerUrl;

  const worker = await waitForTarget(isExtensionWorker, 'PolyPage service worker', 30000);
  const workerCdp = await connect(worker);
  try {
    if (useChrome) {
      const brands = await workerCdp.eval('navigator.userAgentData?.brands.map(b => b.brand) ?? []');
      assertGoogleChrome(product, brands);
      console.log('Verified Google Chrome in the extension worker:', brands);
    }
    if (isolated) {
      console.log('ISOLATED: no system installation or registry changes. Installed-host verification excluded.');
    } else {
      if ([SMOKE_INSTALLED_EXE, HOST_MANIFEST, FIREFOX_MANIFEST].some(existsSync)) throw Error('Test host already exists');
      ownsInstallation = true;
      process.once('exit', uninstallSmokeHost);
      const install = spawnSync(GATEWAY_EXE,
        ['--host-name', HOST_NAME, '--install', '--allow', `${extensionOrigin}/`], {encoding:'utf8'});
      assert.equal(install.status, 0, 'Test gateway installation failed');
      const manifest = JSON.parse(await readFile(HOST_MANIFEST, 'utf8'));
      assert.equal(manifest.name, HOST_NAME);
      assert.deepEqual(manifest.allowed_origins, [`${extensionOrigin}/`]);
      gatewayInstalled = true;
      console.log('Installed test gateway:', HOST_NAME, 'for', extensionOrigin);
    }

    // Open Options from PolyPage itself so the navigation has an extension initiator.
    await workerCdp.eval(`
      (async () => {
        for (let attempt = 0; attempt < 60; attempt++) {
          const runtime = globalThis.chrome?.runtime;
          if (runtime?.id === ${JSON.stringify(extensionId)}) {
            await runtime.openOptionsPage();
            return;
          }
          await new Promise((resolve) => setTimeout(resolve, 150));
        }
        throw new Error('PolyPage worker runtime did not become available');
      })()`);
  } finally {
    await workerCdp.close();
  }
  check('extension loaded (service worker registered)', true);

  const optionsUrl = `${extensionOrigin}/${builtManifest.options_page}`;
  const optionsTarget = await waitForTarget(
    (t) => t.type === 'page' && t.url === optionsUrl,
    'options page',
  );
  ext = await connect(optionsTarget);
  await ext.send('Runtime.enable');
  await waitForExtensionSettings(ext, optionsUrl, extensionId);
  check('save-settings accepted', await saveSettingsThroughExtension(settingsPayload({})));

  // 3.0 (spec §9.3): the v2 payload above must land as schema v3 with the
  // pillar E/F/G/H sections defaulted — the real save-settings migration path.
  const savedV3 = await ext.eval(
    `chrome.runtime.sendMessage({ type: 'get-full-settings' }).then((r) => r.settings)`,
  );
  check('v2 payload migrated to schemaVersion 6', savedV3?.schemaVersion === 6, `v=${savedV3?.schemaVersion}`);
  check(
    '3.0 pillar sections defaulted on migration',
    !!savedV3?.pdfViewer &&
      !!savedV3?.imageTranslate &&
      !!savedV3?.subtitles &&
      savedV3?.languageDetection === 'auto' &&
      savedV3?.selectionSpeak === true,
    JSON.stringify({ pdf: !!savedV3?.pdfViewer, img: !!savedV3?.imageTranslate, sub: !!savedV3?.subtitles }),
  );
  check(
    '4.0 sections defaulted on v2→v5 migration',
    savedV3?.asr?.enabled === true &&
      savedV3?.asr?.maxSeconds === 90 &&
      savedV3?.translationMemory?.enabled === false &&
      savedV3?.pdfViewer?.scannedPageOcr === true &&
      savedV3?.subtitles?.swapSrcDst === false,
    JSON.stringify({ asr: savedV3?.asr, tm: savedV3?.translationMemory, scanned: savedV3?.pdfViewer?.scannedPageOcr }),
  );
  check(
    '4.1 sections defaulted on v2→v6 migration',
    Array.isArray(savedV3?.ocrPacks?.extraLangs) &&
      savedV3?.ocrPacks?.extraLangs.length === 0 &&
      savedV3?.imageOverlay?.enabled === false &&
      savedV3?.asr?.streaming === false &&
      savedV3?.pdfViewer?.layoutPreset === 'auto',
    JSON.stringify({ packs: savedV3?.ocrPacks, overlay: savedV3?.imageOverlay, asr: savedV3?.asr, layout: savedV3?.pdfViewer?.layoutPreset }),
  );
  check(
    '4.2 outputSanitize defaulted on v2→v6 migration',
    savedV3?.outputSanitize?.enabled === true &&
      savedV3?.outputSanitize?.stripThink === true &&
      savedV3?.outputSanitize?.stripCodeFences === false,
    JSON.stringify(savedV3?.outputSanitize),
  );

  // Boot the popup page inside the extension and verify its UI initializes.
  const popupUrl = `chrome-extension://${extensionId}/popup/popup.html`;
  const popup = await openPage(browserCdp, popupUrl);
  let popupModes = 0;
  for (let i = 0; i < 20; i++) {
    popupModes = await popup.eval(`document.querySelectorAll('.mode-item').length`);
    if (popupModes === 6) break; // 2.0: six display modes (adds inline)
    await sleep(300);
  }
  check('popup UI initialized (6 display modes rendered)', popupModes === 6, `modes=${popupModes}`);
  const popupProvider = await popup.eval(
    `document.getElementById('info-provider')?.textContent ?? ''`,
  );
  check('popup shows active provider', popupProvider.includes('Mock LLM'), popupProvider);
  await closePage(browserCdp, popupUrl);
  popup.close();
  /* ============================ 1.0 baseline suite ============================ */

  const pageUrl = `http://127.0.0.1:${PORT_PAGE}/`;
  const page = await openPage(browserCdp, pageUrl);
  let state = null;
  for (let i = 0; i < 25; i++) {
    try {
      state = await ext.eval(sendToTabWithUrl(pageUrl, `{ type: 'wt:get-state' }`), 5000);
      if (state?.injected && state.total >= 4) break;
    } catch {
      // Navigation and the initial scan can finish after the tab is created.
    }
    await sleep(400);
  }
  check('content script injected', state?.injected === true, JSON.stringify(state));
  check('scanner found paragraphs', (state?.total ?? 0) >= 4, `total=${state?.total}`);

  for (const v of [undefined, 5, 6, 2, 7, '5', '6', null, false, {}, []]) {
    const api = await ext.eval(`chrome.runtime.sendMessage(${JSON.stringify({ type:'get-content-settings', v })})`);
    const tab = await ext.eval(sendToTabWithUrl(pageUrl, JSON.stringify({ type:'wt:get-state', v })));
    const supported = v === undefined || v === 5 || v === 6;
    check(`background and content ${supported ? 'accept' : 'reject'} protocol ${JSON.stringify(v) ?? 'omitted'}`,
      supported ? api?.defaultDisplayMode === 'bilingual' && tab?.injected === true
        : api?.ok === false && api.kind === 'config' && tab?.ok === false);
  }

  // Trigger translation (bilingual default mode).
  await ext.eval(sendToTabWithUrl(pageUrl, `{ type: 'wt:translate' }`), 5000);

  // Poll for bilingual blocks (h1 + 3 paragraphs).
  let blocks = [];
  for (let i = 0; i < 30; i++) {
    blocks = await page.eval(
      `[...document.querySelectorAll('.wt-bilingual-block')].map(b => b.textContent)`,
    );
    if (blocks.length >= 4 && blocks.every((t) => t.includes('[译]'))) break;
    await sleep(500);
  }
  check('bilingual blocks inserted', blocks.length >= 4, `got ${blocks.length}`);
  check(
    'translations rendered from mock API',
    blocks.some((t) => t.includes('[译] Machine learning models')),
    JSON.stringify(blocks),
  );
  const p1 = await page.eval(`document.getElementById('p1').textContent`);
  check('original text preserved alongside translation', p1 === P1, JSON.stringify(p1));

  const midState = await ext.eval(sendToTabWithUrl(pageUrl, `{ type: 'wt:get-state' }`));
  check('state reports translated count', (midState?.translated ?? 0) >= 4, JSON.stringify(midState));
  check('no failed items', (midState?.failed ?? -1) === 0, JSON.stringify(midState));
  check('mock API was actually called', mock.count() >= 1, `calls=${mock.count()}`);
  const pageHtml = await page.eval(`document.body.innerHTML`);
  check(
    'think tags stripped from page translations',
    blocks.every(text => !hasThinkResidue(text)) && typeof pageHtml === 'string' &&
      !hasThinkResidue(pageHtml) && !pageHtml.includes('internal reasoning should not leak'),
    'think leaked into page HTML',
  );
  const p3Next = await page.eval(`document.getElementById('p3')?.nextElementSibling?.textContent ?? ''`);
  check(
    'qwen3-style think residue absent from p3 translation',
     typeof p3Next === 'string' && p3Next.includes('[译]') && !hasThinkResidue(p3Next) && !p3Next.includes('internal reasoning'),
    JSON.stringify(p3Next).slice(0, 160),
  );

  // Switch to translated mode, then hover mode, then restore.
  await ext.eval(sendToTabWithUrl(pageUrl, `{ type: 'wt:set-mode', mode: 'translated' }`), 5000);
  await sleep(600);
  const bodyText = await page.eval(`document.getElementById('p2').textContent`);
  check('translated mode swaps body text', bodyText.includes('[译]'), JSON.stringify(bodyText));

  await ext.eval(
    sendToTabWithUrl(pageUrl, `{ type: 'wt:set-mode', mode: 'translated_hover_original' }`),
    5000,
  );
  const hoverState = await ext.eval(sendToTabWithUrl(pageUrl, `{ type: 'wt:get-state' }`));
  check('hover mode switches without refetch', hoverState?.mode === 'translated_hover_original');
  check(
    'hover mode still shows translation in body',
    (await page.eval(`document.getElementById('p3').textContent`)).includes('[译]'),
  );

  // Simulate a hover: tooltip must appear in a Shadow DOM host with the ORIGINAL text.
  await page.eval(`document.querySelector('p[data-wt-id]').dispatchEvent(new MouseEvent('mouseover', { bubbles: true }))`);
  await sleep(400);
  const tooltipText = await page.eval(
    `document.querySelector('.wt-tooltip-host')?.shadowRoot?.textContent ?? null`,
  );
  check(
    'hover tooltip shows original text in Shadow DOM',
    typeof tooltipText === 'string' && tooltipText.includes(P1),
    JSON.stringify(tooltipText),
  );
  const tooltipInPageDom = await page.eval(
    `document.querySelector('.wt-tooltip-host')?.shadowRoot?.querySelector('.wt-tooltip') !== null`,
  );
  check('tooltip content isolated inside Shadow DOM', tooltipInPageDom === true);

  await ext.eval(sendToTabWithUrl(pageUrl, `{ type: 'wt:restore' }`), 5000);
  let afterBlocks = -1;
  for (let i = 0; i < 20; i++) {
    afterBlocks = await page.eval(`document.querySelectorAll('.wt-bilingual-block').length`);
    if (afterBlocks === 0) break;
    await sleep(300);
  }
  const restoredP2 = await page.eval(`document.getElementById('p2').textContent`);
  check('restore removes bilingual blocks', afterBlocks === 0, `blocks=${afterBlocks}`);
  check('original fully restorable', restoredP2 === P2, JSON.stringify(restoredP2));

  const finalState = await ext.eval(sendToTabWithUrl(pageUrl, `{ type: 'wt:get-state' }`));
  check('state resets after restore', finalState?.active === false, JSON.stringify(finalState));

  /* ============================== nav chrome (4.0) ============================== */

  const navUrl = `http://127.0.0.1:${PORT_PAGE}/nav.html`;
  const navPageCdp = await openPage(browserCdp, navUrl);
  await ext.eval(sendToTabWithUrl(navUrl, `{ type: 'wt:translate' }`), 5000);
  let navSnap = { contents: '', href: '', suffix: '', tools: '', about: '', navBlocks: 0, proseBlocks: 0 };
  for (let i = 0; i < 30; i++) {
    navSnap = await navPageCdp.eval(`(() => {
      const contents = document.querySelector('#nav-contents a');
      const tools = document.querySelector('#nav-tools a');
      const about = document.querySelector('#nav-about a');
      return {
        contents: contents?.textContent ?? '',
        href: contents?.getAttribute('href') ?? '',
        suffix: contents?.querySelector('.wt-nav-translation')?.textContent ?? '',
        tools: tools?.textContent ?? '',
        about: about?.textContent ?? '',
        navBlocks: document.querySelectorAll('nav .wt-bilingual-block').length,
        proseBlocks: document.querySelectorAll('#nav-prose + .wt-bilingual-block, main .wt-bilingual-block').length,
      };
    })()`);
    if (navSnap.suffix.includes('[译]') && navSnap.proseBlocks >= 1) break;
    await sleep(400);
  }
  check('nav keeps the original link href', navSnap.href === '#toc', JSON.stringify(navSnap));
  check(
    'nav Contents gets a compact [译] suffix',
    navSnap.contents.includes('Contents') && navSnap.suffix.includes('[译]'),
    JSON.stringify(navSnap),
  );
  check('short nav label Tools is translated', navSnap.tools.includes('Tools') && navSnap.tools.includes('[译]'), navSnap.tools);
  check('nav About Wikipedia is translated', navSnap.about.includes('About Wikipedia') && navSnap.about.includes('[译]'), navSnap.about);
  check('nav does not use stacked bilingual blocks', navSnap.navBlocks === 0, JSON.stringify(navSnap));
  check('article body next to nav still gets a bilingual block', navSnap.proseBlocks >= 1, JSON.stringify(navSnap));
  await ext.eval(sendToTabWithUrl(navUrl, `{ type: 'wt:restore' }`), 5000);
  await sleep(400);
  const restoredNav = await navPageCdp.eval(`document.querySelector('#nav-contents a')?.textContent ?? ''`);
  check('restore removes nav suffix', restoredNav === 'Contents', JSON.stringify(restoredNav));
  await closePage(browserCdp, navUrl);
  navPageCdp.close();

  /* ============================== 4.1 TM (pillar M) ============================== */
  check(
    'TM smoke settings saved',
    await saveSettingsThroughExtension(
      settingsPayload({
        cacheEnabled: false,
        translationMemory: { enabled: true, maxEntries: 5000 },
      }),
    ),
  );
  const tmA = `http://127.0.0.1:${PORT_PAGE}/tm-a.html`;
  const tmB = `http://127.0.0.1:${PORT_PAGE}/tm-b.html`;
  await ext.eval(`chrome.runtime.sendMessage({type:'tm-clear'})`);
  const tmCallsBefore = mock.count();
  const tmACdp = await openPage(browserCdp, tmA);
  await ext.eval(sendToTabWithUrl(tmA, `{ type: 'wt:translate' }`), 5000);
  const first = await waitForTmPage(tmACdp, tmA);
  check('TM first page translated via mock', first.calls === tmCallsBefore + 1, JSON.stringify(first));
  check('TM wrote exactly one entry', first.entries === 1 && first.hits === 0, JSON.stringify(first));
  await closePage(browserCdp, tmA);
  tmACdp.close();
  const tmBCdp = await openPage(browserCdp, tmB);
  await ext.eval(sendToTabWithUrl(tmB, `{ type: 'wt:translate' }`), 5000);
  const second = await waitForTmPage(tmBCdp, tmB);
  check('TM second page shows exact completed translation', second.value === first.value);
  check('TM adds one durable and session hit with zero additional requests', tmHit(first, second), JSON.stringify({first,second}));
  await closePage(browserCdp, tmB);
  tmBCdp.close();
  check(
    'restore smoke settings after TM',
    await saveSettingsThroughExtension(settingsPayload({})),
  );


  /* ============================== 2.0 site rules ============================== */

  // Rule for 127.0.0.1 excludes #p3 from translation.
  const rulesSettings = settingsPayload({
    siteRules: [
      {
        id: 'smoke-rule',
        match: ['127.0.0.1'],
        excludeSelectors: ['#p3'],
        enabled: true,
      },
    ],
  });
  check('site rules saved', await saveSettingsThroughExtension(rulesSettings));
  await page.eval(`location.reload()`);
  await sleep(1500);
  await ext.eval(sendToTabWithUrl(pageUrl, `{ type: 'wt:translate' }`), 5000);
  let ruleBlocks = 0;
  let p3Translated = null;
  for (let i = 0; i < 30; i++) {
    ruleBlocks = await page.eval(`document.querySelectorAll('.wt-bilingual-block').length`);
    p3Translated = await page.eval(
      `!!document.getElementById('p3')?.closest('article')?.querySelector('.wt-bilingual-block[data-wt-id]') && document.querySelector('[data-wt-id] + .wt-bilingual-block') !== null`,
    );
    if (ruleBlocks >= 3) break;
    await sleep(500);
  }
  const p3HasBlock = await page.eval(`
    (() => {
      const p3 = document.getElementById('p3');
      const next = p3?.nextElementSibling;
      return !!(next && next.classList.contains('wt-bilingual-block'));
    })()`);
  const p1HasBlock = await page.eval(`
    (() => {
      const p1 = document.getElementById('p1');
      const next = p1?.nextElementSibling;
      return !!(next && next.classList.contains('wt-bilingual-block'));
    })()`);
  check('site rule include: p1 still translated', p1HasBlock === true);
  check('site rule exclude: #p3 skipped', p3HasBlock === false, `p3HasBlock=${p3HasBlock}`);
  await ext.eval(sendToTabWithUrl(pageUrl, `{ type: 'wt:restore' }`), 5000);
  // Reset rules for later phases.
  check('site rules reset', await saveSettingsThroughExtension(settingsPayload({})));

  /* ============================ 2.0 inline mode ============================== */

  const inlineUrl = `http://127.0.0.1:${PORT_PAGE}/inline.html`;
  const inlinePageClient = await openPage(browserCdp, inlineUrl);
  await ext.eval(sendToTabWithUrl(inlineUrl, `{ type: 'wt:set-mode', mode: 'inline' }`), 5000);

  let dstTexts = [];
  for (let i = 0; i < 30; i++) {
    dstTexts = await inlinePageClient.eval(
      `[...document.querySelectorAll('.wt-inline-dst')].map(s => s.textContent)`,
    );
    if (dstTexts.length >= 2 && dstTexts.every((t) => t.includes('[译]'))) break;
    await sleep(500);
  }
  check('inline mode inserts dst spans', dstTexts.length >= 2, JSON.stringify(dstTexts));
  check(
    'inline translations come from mock API',
    dstTexts.some((t) => t.includes('[译]')),
    JSON.stringify(dstTexts),
  );
  const strongPreserved = await inlinePageClient.eval(
    `document.querySelector('#in1 strong') !== null && document.querySelector('#in1 a') !== null`,
  );
  check('inline mode preserves inline markup (strong/a)', strongPreserved === true);
  const srcPreserved = await inlinePageClient.eval(
    `[...document.querySelectorAll('.wt-inline-src')].map(s => s.textContent).join(' ')`,
  );
  check('inline mode keeps original text visible', srcPreserved.includes('Lead text with'));

  // Restore must fully undo inline spans.
  await ext.eval(sendToTabWithUrl(inlineUrl, `{ type: 'wt:restore' }`), 5000);
  await sleep(400);
  const inlineAfter = await inlinePageClient.eval(
    `document.querySelectorAll('.wt-inline-src, .wt-inline-dst').length`,
  );
  if (inlineAfter !== 0) {
    const leftover = await inlinePageClient.eval(
      `[...document.querySelectorAll('.wt-inline-src, .wt-inline-dst')]
        .map((s) => s.parentElement?.id + '|' + s.className + '|' + s.textContent.slice(0, 40))`,
    );
    console.log('  DEBUG inline leftovers:', JSON.stringify(leftover));
  }
  const inlineP1Restored = await inlinePageClient.eval(
    `document.getElementById('in1').textContent`,
  );
  check('inline restore removes all spans', inlineAfter === 0, `left=${inlineAfter}`);
  check(
    'inline restore recovers original markup',
    inlineP1Restored.includes('bold markup') &&
      (await inlinePageClient.eval(`document.querySelector('#in1 strong') !== null`)) === true,
  );
  await closePage(browserCdp, inlineUrl);
  inlinePageClient.close();
  /* ============================ 2.0 Shadow DOM =============================== */

  const shadowUrl = `http://127.0.0.1:${PORT_PAGE}/shadow.html`;
  const shadowClient = await openPage(browserCdp, shadowUrl);
  const shadowStateBefore = await ext.eval(
    sendToTabWithUrl(shadowUrl, `{ type: 'wt:get-state' }`),
  );
  check(
    'scanner descends into open shadow roots',
    (shadowStateBefore?.total ?? 0) >= 2,
    `total=${shadowStateBefore?.total}`,
  );
  await ext.eval(sendToTabWithUrl(shadowUrl, `{ type: 'wt:translate' }`), 5000);
  let shadowBlocks = 0;
  let shadowBlockText = '';
  for (let i = 0; i < 30; i++) {
    shadowBlocks = await shadowClient.eval(`
      (() => {
        const root = document.getElementById('shadow-host')?.shadowRoot;
        return root ? root.querySelectorAll('.wt-bilingual-block').length : 0;
      })()`);
    shadowBlockText = await shadowClient.eval(`
      (() => {
        const root = document.getElementById('shadow-host')?.shadowRoot;
        return root ? (root.querySelector('.wt-bilingual-block')?.textContent ?? '') : '';
      })()`);
    if (shadowBlocks >= 1 && shadowBlockText.includes('[译]')) break;
    await sleep(500);
  }
  check('shadow root paragraph translated', shadowBlocks >= 1, `blocks=${shadowBlocks}`);
  check(
    'shadow translation comes from mock API',
    shadowBlockText.includes('[译]') && shadowBlockText.includes('shadow root'),
    JSON.stringify(shadowBlockText),
  );
  const shadowStyleInjected = await shadowClient.eval(`
    document.getElementById('shadow-host')?.shadowRoot?.querySelector('style[data-wt-shadow-style]') !== null`);
  check('shadow root received style clone', shadowStyleInjected === true);
  await ext.eval(sendToTabWithUrl(shadowUrl, `{ type: 'wt:restore' }`), 5000);
  await closePage(browserCdp, shadowUrl);
  shadowClient.close();

  /* ========================== 2.0 iframes + aggregation ======================= */

  const iframesUrl = `http://127.0.0.1:${PORT_PAGE}/iframes.html`;
  const iframesClient = await openPage(browserCdp, iframesUrl);
  await sleep(1200); // let both frames load + inject
  await ext.eval(sendToTabWithUrl(iframesUrl, `{ type: 'wt:translate' }`), 5000);

  // Frame aggregation: background should hear from top + both frames.
  const iframesTabId = await ext.eval(`
    (async () => {
      const tabs = await chrome.tabs.query({});
      const tab = tabs.find((t) => (t.url ?? '').startsWith(${JSON.stringify(iframesUrl)}));
      return tab?.id ?? -1;
    })()`);
  let frames = [];
  for (let i = 0; i < 30; i++) {
    const res = await ext.eval(
      `chrome.runtime.sendMessage({ v: 6, type: 'get-frame-states', tabId: ${iframesTabId} })`,
    );
    frames = res?.frames ?? [];
    if (frames.length >= 3 && frames.every((f) => f.state.active)) break;
    await sleep(500);
  }
  check('frame aggregation sees 3 frames', frames.length >= 3, `frames=${frames.length}`);
  const aggregatedTotal = frames.reduce((sum, f) => sum + (f.state.total ?? 0), 0);
  check('aggregated totals cover all frames', aggregatedTotal >= 5, `total=${aggregatedTotal}`);

  // Same-origin iframe: inspect through contentDocument.
  let sameOriginBlocks = 0;
  for (let i = 0; i < 30; i++) {
    sameOriginBlocks = await iframesClient.eval(`
      document.getElementById('same-origin')?.contentDocument?.querySelectorAll('.wt-bilingual-block').length ?? 0`);
    if (sameOriginBlocks >= 2) break;
    await sleep(500);
  }
  check('same-origin iframe translated', sameOriginBlocks >= 2, `blocks=${sameOriginBlocks}`);

  // Cross-origin frames may share a process; always verify the second report,
  // and inspect the rendered DOM directly if there is an independent target.
  const crossOrigin = `http://127.0.0.1:${PORT_XORIGIN}/`;
  const secondReport = await until('three live frames with completed child translations', async () => {
    const res = await ext.eval(
      `chrome.runtime.sendMessage({ v: 6, type: 'get-frame-states', tabId: ${iframesTabId} })`,
    );
    const xframe = res?.frames?.find(f => f.state.frameUrl?.startsWith(crossOrigin));
    return res?.frames?.length >= 3 && xframe?.state.translated >= 2 && xframe.state.failed === 0 && res.frames;
  });
  check('cross-origin iframe translated (all_frames)', secondReport.length >= 3);
  const xoriginTarget = (await targets()).find(
    t => (t.type === 'iframe' || t.type === 'page') && t.url.startsWith(crossOrigin));
  if (xoriginTarget) {
    const xclient = await connect(xoriginTarget);
    await xclient.send('Runtime.enable');
    await until('translated cross-origin target', () => xclient.eval(
      `[...document.querySelectorAll('.wt-bilingual-block')].filter(b => b.textContent.includes('[译]')).length >= 2`));
    await xclient.close();
  }

  // Restore on the top frame must broadcast restore to all frames.
  await ext.eval(sendToTabWithUrl(iframesUrl, `{ type: 'wt:restore' }`), 5000);
  let sameOriginAfter = -1;
  for (let i = 0; i < 20; i++) {
    sameOriginAfter = await iframesClient.eval(`
      document.getElementById('same-origin')?.contentDocument?.querySelectorAll('.wt-bilingual-block').length ?? -1`);
    if (sameOriginAfter === 0) break;
    await sleep(400);
  }
  check('restore broadcasts into frames', sameOriginAfter === 0, `blocks=${sameOriginAfter}`);
  await closePage(browserCdp, iframesUrl);
  iframesClient.close();

  /* =========================== 2.0 selection translate ======================== */

  const selectionUrl = `http://127.0.0.1:${PORT_PAGE}/selection.html`;
  const selectionClient = await openPage(browserCdp, selectionUrl);
  await selectionClient.eval(`
    (() => {
      const p = document.getElementById('sel-p');
      const range = document.createRange();
      range.selectNodeContents(p);
      const sel = window.getSelection();
      sel.removeAllRanges();
      sel.addRange(range);
      document.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, clientX: 100, clientY: 60 }));
    })()`);
  let selBtnVisible = false;
  for (let i = 0; i < 20; i++) {
    selBtnVisible = await selectionClient.eval(`
      (() => {
        const host = document.querySelector('.wt-selection-host');
        const btn = host?.shadowRoot?.querySelector('.wt-sel-btn');
        return !!btn && btn.style.display !== 'none';
      })()`);
    if (selBtnVisible) break;
    await sleep(300);
  }
  check('selection shows floating translate button', selBtnVisible === true);

  // Observe the actual panel, then click its button so the request tests the
  // settings-to-content path as well as the streaming port.
  const selectionSseBefore = mock.sseCount();
  await selectionClient.eval(`(() => {
    const shadow = document.querySelector('.wt-selection-host').shadowRoot;
    const panel = shadow.querySelector('.wt-sel-panel');
    const text = panel.querySelector('.wt-sel-text');
    const updates = [];
    new MutationObserver(() => {
      if (panel.getAttribute('aria-busy') === 'true') updates.push(text.textContent);
    }).observe(text, { childList: true, subtree: true, characterData: true });
    window.__smokeSelectionUpdates = updates;
    shadow.querySelector('.wt-sel-btn').click();
  })()`);
  const completedSelectionText = `document.querySelector('.wt-selection-host')?.shadowRoot
    ?.querySelector('.wt-sel-panel[aria-busy="false"] .wt-sel-text')?.textContent ?? ''`;
  let panelText = '';
  for (let i = 0; i < 30; i++) {
    panelText = await selectionClient.eval(completedSelectionText);
    if (panelText.includes('[译]')) break;
    await sleep(400);
  }
  const selectionUpdates = await selectionClient.eval('window.__smokeSelectionUpdates ?? []');
  check('selection click uses SSE', mock.sseCount() === selectionSseBefore + 1);
  check('selection panel shows final translation', panelText === `[译] ${selectionText}`, JSON.stringify(panelText));
  check(
    'selection panel shows an intermediate translation',
    selectionUpdates.some((text) => text.startsWith('[译]') && text.length < panelText.length && panelText.startsWith(text)),
    JSON.stringify(selectionUpdates),
  );
  check(
    'selection panel hides split think tags and the preceding reasoning',
    selectionUpdates.every((text) => !/fixture reasoning|<\/?thi/i.test(text) && !hasThinkResidue(text)),
    JSON.stringify(selectionUpdates),
  );
  const panelIsolated = await selectionClient.eval(`
    (() => {
      const host = document.querySelector('.wt-selection-host');
      return !!host && host.parentElement === document.documentElement &&
        !document.body.querySelector('.wt-sel-panel');
    })()`);
  check('selection panel lives outside page DOM', panelIsolated === true);
  await closePage(browserCdp, selectionUrl);
  selectionClient.close();

  /* ============================ 2.0 SSE streaming ============================= */

  // (a) Protocol level: drive the background streaming port directly and
  // assert SSE deltas arrive incrementally with a consistent final text.
  const sseBefore = mock.sseCount();
  const dynText = 'A dynamically inserted paragraph that needs on-demand streaming translation.';
  const sseResult = await ext.eval(`
    new Promise((resolve) => {
      const port = chrome.runtime.connect({ name: 'wt-stream' });
      const deltas = [];
      const timer = setTimeout(() => resolve({ timeout: true }), 20000);
      port.onMessage.addListener((msg) => {
        if (msg.type === 'delta') deltas.push(msg.delta);
        if (msg.type === 'done') {
          clearTimeout(timer);
          resolve({ deltas, final: msg.text });
          port.disconnect();
        }
        if (msg.type === 'error') {
          clearTimeout(timer);
          resolve({ error: msg.message });
          port.disconnect();
        }
      });
      port.postMessage({ items: [{ key: 'sse-1', text: ${JSON.stringify(dynText)} }], domain: '127.0.0.1' });
    })`, 25000);
  check('SSE endpoint was used', mock.sseCount() === sseBefore + 1, `sse=${mock.sseCount()}`);
  check(
    'streaming delivered multiple incremental deltas',
    Array.isArray(sseResult?.deltas) && sseResult.deltas.length >= 2,
    JSON.stringify(sseResult),
  );
  check(
    'streaming reached final consistent text',
    sseResult?.final === `[译] ${dynText}`,
    JSON.stringify(sseResult?.final),
  );

  // Keep the paragraph outside the viewport observer's margin. A positioned
  // inline child remains a real pointer target inside the viewport.
  assert.ok(await saveSettingsThroughExtension(settingsPayload({
    siteRules: [{id:'hover', match:['127.0.0.1'], enabled:true, viewportOnly:true}],
    cacheEnabled:false, translationMemory:{enabled:false},
  })));
  await page.eval(`location.reload()`);
  await sleep(1200);
  await ext.eval(
    sendToTabWithUrl(pageUrl, `{ type: 'wt:set-mode', mode: 'original_hover_translated' }`),
    5000,
  );
  // Wait for the initial batch translation to finish, then insert a fresh
  // paragraph the observer registers as a new idle entry.
  let initialDone = false;
  for (let i = 0; i < 30; i++) {
    const st = await ext.eval(sendToTabWithUrl(pageUrl, `{ type: 'wt:get-state' }`));
    if ((st?.pending ?? 1) === 0 && (st?.translated ?? 0) >= 4) {
      initialDone = true;
      break;
    }
    await sleep(400);
  }
  check('initial batch finished before streaming hover', initialDone);
  const hoverRequests = () => mock.history.filter(r => r.text === hoverSentence);
  await page.eval(`
    (() => {
      const p = document.createElement('p');
      p.id = 'p-dyn';
      p.style.cssText='position:absolute;top:5000px;width:480px';
      const span = document.createElement('span');
      span.style.cssText='position:fixed;left:20px;top:230px;width:440px;line-height:28px';
      span.textContent=${JSON.stringify(hoverSentence)};
      p.append(span);
      document.querySelector('article').appendChild(p);
    })()`);
  await until('registered idle paragraph', () => page.eval(`!!document.querySelector('#p-dyn[data-wt-id]')`));
  const beforeHover = await ext.eval(sendToTabWithUrl(pageUrl, `{type:'wt:get-state'}`));
  assert.ok(beforeHover.viewportOnly && beforeHover.pending === 0 && beforeHover.translated === 4);
  assert.deepEqual(hoverRequests(), []);
  const tip = loading => page.eval(`document.querySelector('.wt-tooltip-host')?.shadowRoot
    ?.querySelector('.wt-tooltip${loading ? '.wt-tooltip--loading' : ':not(.wt-tooltip--loading)'}')?.textContent`);
  let preview;
  try {
    await page.send('Input.dispatchMouseEvent', {type:'mouseMoved', x:35, y:240});
    preview = await until('visible hover delta before releasing SSE', async () => {
      const text = await tip(true);
      return text?.startsWith('[译] ') && text;
    }, 5000);
  } finally {
    mock.hover.resolve();
  }
  const finalTip = await until('hover tooltip completion', () => tip(false), 5000);
  check('trusted hover issued exactly one stream; intermediate and final tooltip matched',
    hoverComplete(hoverRequests(), preview, finalTip), JSON.stringify({preview,finalTip,requests:hoverRequests()}));
  await ext.eval(sendToTabWithUrl(pageUrl, `{ type: 'wt:restore' }`), 5000);
  await page.eval(`document.getElementById('p-dyn').remove()`);
  assert.ok(await saveSettingsThroughExtension(settingsPayload({})));

  /* ============================ 2.0 bilingual export ========================== */

  // Translate again, then collect the export payload through the background.
  await ext.eval(sendToTabWithUrl(pageUrl, `{ type: 'wt:translate' }`), 5000);
  const mainTabId = await ext.eval(`
    (async () => {
      const tabs = await chrome.tabs.query({});
      const tab = tabs.find((t) => (t.url ?? '').startsWith(${JSON.stringify(pageUrl)}));
      return tab?.id ?? -1;
    })()`);
  let exportEntries = [];
  for (let i = 0; i < 30; i++) {
    const res = await ext.eval(
      `chrome.runtime.sendMessage({ v: 6, type: 'get-export-payload', tabId: ${mainTabId} })`,
    );
    exportEntries = res?.ok ? res.entries : [];
    if (exportEntries.length >= 4 && exportEntries.every((e) => e.status === 'done')) break;
    await sleep(400);
  }
  check(
    'export payload contains bilingual entries',
    exportEntries.length >= 4 &&
      exportEntries.every((e) => typeof e.original === 'string' && (e.translated ?? '').includes('[译]')),
    `entries=${exportEntries.length}`,
  );
  await ext.eval(sendToTabWithUrl(pageUrl, `{ type: 'wt:restore' }`), 5000);
  /* ================ 2.0 cancel on restore (spec §5.3 item 5) ================= */

  const slowSettings = settingsPayload({
    activeProviderId: 'slow',
    providers: [
      {
        id: 'slow',
        name: 'Slow HTTP',
        type: 'custom-http',
        baseUrl: `http://127.0.0.1:${PORT_API}/slow-translate`,
        apiKey: '',
        model: '',
        sourceLanguage: 'English',
        targetLanguage: 'Chinese',
        timeoutMs: 15000,
        maxBatchItems: 10,
        maxBatchChars: 6000,
        systemPrompt: '',
        userPromptTemplate: '',
        temperature: 0.2,
        maxTokens: 4096,
        headers: {},
        enabled: true,
        method: 'POST',
        bodyTemplate: '{ "q": {{texts}}, "from": "{{sourceLanguage}}", "to": "{{targetLanguage}}" }',
        responsePath: 'data.translations',
        apiKeyPlacement: 'header',
        apiKeyParamName: 'Authorization',
      },
    ],
  });
  check('slow provider saved', await saveSettingsThroughExtension(slowSettings));
  const slowTab = await ext.eval(`chrome.tabs.query({}).then(t => t.find(x => x.url === ${JSON.stringify(pageUrl)}).id)`);
  const readWebRows = () => ext.eval('(' + taskRows + ')(' + slowTab + ')');
  async function holdPageRequests() {
    await reloadForLanguageCheck(page, pageUrl, 'fresh page scan', s => s.total === 4 && !s.active, 10000);
    mock.web.attempts.length = 0;
    mock.web.hold = true;
    const started = await ext.eval(sendToTabWithUrl(pageUrl, "{ type: 'wt:translate' }", true));
    assert.equal(started?.ok, true);
    await until('four actual pending HTTP texts', () => mock.web.attempts.flatMap(a => a.texts).length >= 4);
    const held = mock.web.attempts.slice();
    assertHeldPage(started, held, pageTexts);
    mock.web.hold = false;
    return held;
  }
  const cancelled = await holdPageRequests();
  const restored = await ext.eval(sendToTabWithUrl(pageUrl, "{ type: 'wt:restore' }", true));
  assert.equal(restored?.ok, true);
  await until('restore closed every pending response', () => cancelled.every(a => a.interrupted));
  await until('cancelled task records cleared', async () => !(await readWebRows()).length);
  check('restore stopped every held HTTP request before it could answer', cancelled.every(a => a.interrupted),
    JSON.stringify(cancelled));

  // Watch the whole slow window: no bilingual block may ever appear.
  let maxBlocksDuringSlowWindow = 0;
  const slowDeadline = Date.now() + 3500;
  while (Date.now() < slowDeadline) {
    const n = await page.eval(`document.querySelectorAll('.wt-bilingual-block').length`);
    maxBlocksDuringSlowWindow = Math.max(maxBlocksDuringSlowWindow, n);
    await sleep(150);
  }
  check(
    'restore cancels in-flight translation (no blocks ever rendered)',
    maxBlocksDuringSlowWindow === 0,
    `max=${maxBlocksDuringSlowWindow}`,
  );
  const cancelledState = await ext.eval(sendToTabWithUrl(pageUrl, `{ type: 'wt:get-state' }`));
  check(
    'cancelled page stays idle with no pending',
    cancelledState?.active === false && (cancelledState?.pending ?? 1) === 0,
    JSON.stringify(cancelledState),
  );
  const bodyAfterCancel = await page.eval(`document.getElementById('p1').textContent`);
  check('original text intact after cancel', bodyAfterCancel === P1, JSON.stringify(bodyAfterCancel));
  check('settings restored', await saveSettingsThroughExtension(settingsPayload({})));

  /* ==================== 3.0 language detection + auto guard ================== */

  await ext.eval(sendToTabWithUrl(pageUrl, `{ type: 'wt:translate' }`), 5000);
  let langState = null;
  for (let i = 0; i < 30; i++) {
    langState = await ext.eval(sendToTabWithUrl(pageUrl, `{ type: 'wt:get-state' }`));
    if ((langState?.pending ?? 1) === 0 && (langState?.translated ?? 0) >= 4) break;
    await sleep(400);
  }
  check(
    'page language auto-detected as en (spec 8.1)',
    langState?.pageLanguage === 'en',
    JSON.stringify(langState?.pageLanguage),
  );
  await ext.eval(sendToTabWithUrl(pageUrl, `{ type: 'wt:restore' }`), 5000);

  // The active provider overrides the global default in both directions.
  const guardCalls = mock.count();
  const guardHistory = mock.history.length;
  assert.ok(await saveSettingsThroughExtension(settingsPayload({
    autoTranslate: true, defaultTargetLanguage: 'English',
  })));
  const translatedState = await reloadForLanguageCheck(page, pageUrl, 'English page translated to provider target Chinese',
    s => s.translated === 4 && s.pending === 0, 6000);
  const guardRequests = mock.history.slice(guardHistory);
  check('global English default does not override provider Chinese',
    autoTranslationComplete(translatedState, guardRequests, pageTexts) && mock.count() > guardCalls,
    JSON.stringify({targets:guardRequests.map(r => r.target), count:guardRequests.length}));
  await ext.eval(sendToTabWithUrl(pageUrl, `{type:'wt:restore'}`));
  const beforeSkip = mock.count();
  const sameLangSettings = settingsPayload({
    autoTranslate: true,
    providers: [{ ...providerOpenAi('mock', 'Mock LLM', `http://127.0.0.1:${PORT_API}/v1`), targetLanguage: 'English' }],
  });
  check('same-language guard settings saved', await saveSettingsThroughExtension(sameLangSettings));
  const effectiveTarget = await ext.eval(`chrome.runtime.sendMessage({type:'get-content-settings'}).then(r=>r.defaultTargetLanguage)`);
  assert.equal(effectiveTarget, 'English');
  const guardState = await reloadForLanguageCheck(page, pageUrl, 'English page skipped for provider target English',
    s => s.pageLanguage && s.autoSkipped, 10000);
  check(
    'auto-translate skipped when page language == target',
    guardState?.pageLanguage === 'en' && guardState?.autoSkipped === true && guardState?.active === false &&
      guardState.pending === 0 && mock.count() === beforeSkip,
    JSON.stringify(guardState),
  );
  const guardBlocks = await page.eval(`document.querySelectorAll('.wt-bilingual-block').length`);
  check('no blocks rendered for same-language page', guardBlocks === 0, `blocks=${guardBlocks}`);
  check('settings restored after guard test', await saveSettingsThroughExtension(settingsPayload({})));
  await page.eval(`location.reload()`);
  await sleep(1200);

  /* ============================ 3.0 quality feedback ========================== */

  await ext.eval(sendToTabWithUrl(pageUrl, `{ type: 'wt:translate' }`), 5000);
  let fbBlocks = 0;
  for (let i = 0; i < 30; i++) {
    fbBlocks = await page.eval(`document.querySelectorAll('.wt-bilingual-block').length`);
    if (fbBlocks >= 4) break;
    await sleep(400);
  }
  check('bilingual blocks present for feedback test', fbBlocks >= 4, `blocks=${fbBlocks}`);
  // Wait until translations land; the mark button only appears on completed blocks.
  let fbDone = false;
  for (let i = 0; i < 30; i++) {
    fbDone = await page.eval(
      `[...document.querySelectorAll('.wt-bilingual-block')].filter((b) => b.textContent.includes('[译]')).length >= 4`,
    );
    if (fbDone) break;
    await sleep(400);
  }
  check('feedback test blocks fully translated', fbDone === true);
  await page.eval(
    `document.querySelector('.wt-bilingual-block').dispatchEvent(new MouseEvent('mouseover', { bubbles: true, clientX: 120, clientY: 120 }))`,
  );
  let fbBtnText = null;
  for (let i = 0; i < 15; i++) {
    fbBtnText = await page.eval(`document.querySelector('.wt-feedback-btn')?.textContent ?? null`);
    if (fbBtnText) break;
    await sleep(200);
  }
  check('bad-translation mark button appears on hover', typeof fbBtnText === 'string' && fbBtnText.includes('标记'), JSON.stringify(fbBtnText));
  await page.eval(`document.querySelector('.wt-feedback-btn')?.click()`);
  let fbLog = { entries: [] };
  for (let i = 0; i < 15; i++) {
    fbLog = await ext.eval(`chrome.runtime.sendMessage({ type: 'get-feedback-log' })`);
    if ((fbLog?.entries ?? []).length >= 1) break;
    await sleep(300);
  }
  check(
    'feedback entry recorded with source + translation',
    (fbLog?.entries ?? []).length >= 1 &&
      typeof fbLog.entries[0].source === 'string' &&
      fbLog.entries[0].translation.includes('[译]') &&
      fbLog.entries[0].where === 'page',
    JSON.stringify(fbLog?.entries?.[0]),
  );
  await ext.eval(sendToTabWithUrl(pageUrl, `{ type: 'wt:restore' }`), 5000);

  /* ========================== 3.0 Alt+Q repeat-selection ====================== */

  const repeatUrl = `http://127.0.0.1:${PORT_PAGE}/selection.html`;
  const repeatClient = await openPage(browserCdp, repeatUrl);
  await repeatClient.eval(`
    (() => {
      const p = document.getElementById('sel-p');
      const range = document.createRange();
      range.selectNodeContents(p);
      const sel = window.getSelection();
      sel.removeAllRanges();
      sel.addRange(range);
      document.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, clientX: 100, clientY: 60 }));
    })()`);
  await sleep(400);
  await repeatClient.eval(
    `document.querySelector('.wt-selection-host')?.shadowRoot?.querySelector('.wt-sel-btn')?.click()`,
  );
  let repeatPanel = '';
  for (let i = 0; i < 30; i++) {
    repeatPanel = await repeatClient.eval(completedSelectionText);
    if (repeatPanel.includes('[译]')) break;
    await sleep(400);
  }
  check('selection translated before repeat test', repeatPanel.includes('[译]'), JSON.stringify(repeatPanel));
  // Close panel + clear the selection, then replay via the command path.
  await repeatClient.eval(`
    (() => {
      const btns = [...document.querySelector('.wt-selection-host')?.shadowRoot?.querySelectorAll('.wt-sel-actions button') ?? []];
      btns.find((b) => b.textContent === '收起')?.click();
      window.getSelection().removeAllRanges();
    })()`);
  await sleep(300);
  await ext.eval(sendToTabWithUrl(repeatUrl, `{ type: 'wt:repeat-selection' }`), 5000);
  await sleep(400);
  const replayed = await repeatClient.eval(`
    (() => {
      const panel = document.querySelector('.wt-selection-host')?.shadowRoot?.querySelector('.wt-sel-panel');
      return { display: panel?.style.display, text: panel?.querySelector('.wt-sel-text')?.textContent ?? '' };
    })()`);
  check(
    'repeat-selection replays last panel without a selection',
    replayed?.display === 'block' && replayed.text === repeatPanel,
    JSON.stringify(replayed),
  );
  // Speak button exists (capability probe may disable it in headless).
  const speakBtnPresent = await repeatClient.eval(
    `document.querySelector('.wt-selection-host')?.shadowRoot?.querySelectorAll('.wt-sel-actions button').length >= 4`,
  );
  check('selection panel gained speak + mark buttons', speakBtnPresent === true);
  await closePage(browserCdp, repeatUrl);
  repeatClient.close();

  /* ============================ 3.0 image OCR (pillar F) ===================== */

  // Enable the cache for the OCR + PDF phases (fingerprint/hit assertions).
  check('cache enabled for OCR/PDF phases', await saveSettingsThroughExtension(settingsPayload({ cacheEnabled: true })));

  const imageUrl = `http://127.0.0.1:${PORT_PAGE}/image.html`;
  const imageClient = await openPage(browserCdp, imageUrl);
  const hoverBtn = await hoverFixtureImage(imageClient);
  check('image hover translate button appears (>=200px)', hoverBtn.cursor === 'pointer');

  const visionBefore = mock.visionCount();
  const imageSrc = `http://127.0.0.1:${PORT_PAGE}/img.png`;
  await requestImageOcr(imageUrl, imageSrc);
  let ocrText = '';
  for (let i = 0; i < 40; i++) {
    ocrText = await readOcrPanel(imageUrl);
    if (ocrText.includes('你好，世界')) break;
    await sleep(400);
  }
  check('mock vision endpoint called exactly once', mock.visionCount() === visionBefore + 1, `vision=${mock.visionCount()}`);
  check(
    'OCR result panel lists structured segments',
    ocrText.includes('HELLO WORLD') && ocrText.includes('你好，世界'),
    JSON.stringify(ocrText.slice(0, 120)),
  );
  check(
    'OCR panel isolated in Shadow DOM (never page DOM)',
    (await imageClient.eval(
      `!!document.querySelector('.wt-ocr-host') && document.querySelector('.wt-ocr-host').shadowRoot === null && document.body.querySelector('.wt-ocr-panel') === null`,
    )) === true,
  );

  // Re-trigger the same image: cache hit, no second vision call.
  await requestImageOcr(imageUrl, imageSrc);
  let ocrAgain = '';
  for (let i = 0; i < 40; i++) {
    ocrAgain = await readOcrPanel(imageUrl);
    if (ocrAgain.includes('你好，世界')) break;
    await sleep(400);
  }
  check(
    'second OCR of identical image served from cache',
    mock.visionCount() === visionBefore + 1 && ocrAgain.includes('你好，世界'),
    `vision=${mock.visionCount()}`,
  );

  // Grey-out: provider without vision capability disables the entry.
  const noVisionSettings = settingsPayload({
    cacheEnabled: true,
    activeProviderId: 'no-vision',
    providers: [
      providerOpenAi('mock', 'Mock LLM', `http://127.0.0.1:${PORT_API}/v1`),
      {
        id: 'no-vision',
        name: 'Plain HTTP (no vision)',
        type: 'custom-http',
        baseUrl: `http://127.0.0.1:${PORT_API}/custom-translate`,
        apiKey: '',
        model: '',
        sourceLanguage: 'English',
        targetLanguage: 'Chinese',
        timeoutMs: 15000,
        maxBatchItems: 10,
        maxBatchChars: 6000,
        systemPrompt: '',
        userPromptTemplate: '',
        temperature: 0.2,
        maxTokens: 4096,
        headers: {},
        enabled: true,
        method: 'POST',
        bodyTemplate: '{ "q": {{texts}}, "from": "{{sourceLanguage}}", "to": "{{targetLanguage}}" }',
        responsePath: 'data.translations',
        apiKeyPlacement: 'header',
        apiKeyParamName: 'Authorization',
      },
    ],
  });
  check('no-vision provider saved', await saveSettingsThroughExtension(noVisionSettings));
  const csGrey = await ext.eval(`chrome.runtime.sendMessage({ type: 'get-content-settings' })`);
  check('content settings report visionSupported=false', csGrey?.visionSupported === false);
  const grey = await hoverFixtureImage(imageClient, true);
  check('hover entry greyed out with reason', grey.title.includes('不支持视觉') && grey.cursor === 'not-allowed', JSON.stringify(grey));
  const beforeGrey = mock.count();
  for (const type of ['mouseMoved','mousePressed','mouseReleased']) {
    await imageClient.send('Input.dispatchMouseEvent', { type, x:grey.x, y:grey.y,
      ...(type === 'mouseMoved' ? {} : {button:'left', clickCount:1}) });
  }
  await sleep(600);
  check(
    'greyed entry never opens the OCR panel',
    (await imageClient.eval(`document.querySelector('.wt-ocr-host') === null`)) === true && mock.count() === beforeGrey,
  );
  check('settings restored after grey-out test', await saveSettingsThroughExtension(settingsPayload({ cacheEnabled: true })));

  // M-02: Chrome SW has no Worker; offscreen (or Firefox event-page Worker)
  // must still run vendored tesseract-wasm against a fixed fixture.
  const tessSettings = settingsPayload({
    cacheEnabled: false,
    imageTranslate: {
      enabled: true,
      trigger: 'both',
      engine: 'tesseract-wasm',
      maxEdgePx: 2048,
      tessLangs: ['eng'],
    },
  });
  check('tesseract-wasm engine saved', await saveSettingsThroughExtension(tessSettings));
  const csTess = await ext.eval(`chrome.runtime.sendMessage({ type: 'get-content-settings' })`);
  check('content settings report tesseract available', csTess?.ocrEngine === 'tesseract-wasm' && csTess?.ocrAvailable === true, JSON.stringify(csTess));
  const tessUrl = `http://127.0.0.1:${PORT_PAGE}/tess-image.html`;
  const tessClient = await openPage(browserCdp, tessUrl);
  const tessHover = await hoverFixtureImage(tessClient);
  check('tesseract hover button appears', tessHover.cursor === 'pointer');
  const visionBeforeTess = mock.visionCount();
  await requestImageOcr(tessUrl, `http://127.0.0.1:${PORT_PAGE}/hello-world.png`);
  let tessText = '';
  for (let i = 0; i < 200; i++) {
    tessText = await readOcrPanel(tessUrl);
    if (/HELLO\s+WORLD/i.test(tessText) || tessText.includes('失败') || tessText.includes('未识别')) break;
    await sleep(500);
  }
  let tessDiag = tessText.slice(0, 200);
  if (!/HELLO\s+WORLD/i.test(tessText)) {
    try {
      const errLog = await ext.eval(`chrome.runtime.sendMessage({ type: 'get-error-log' })`);
      tessDiag += ` | errors=${JSON.stringify((errLog?.entries ?? []).slice(-3))}`;
    } catch (e) {
      tessDiag += ` | error-log=${e instanceof Error ? e.message : e}`;
    }
    try {
      const off = (await targets()).find((t) => String(t.url ?? '').includes('offscreen'));
      tessDiag += ` | offscreen=${off ? off.url : 'missing'}`;
      if (off) {
        const offClient = await connect(off);
        try {
          const log = await offClient.eval(`globalThis.__ppTessLog ?? null`, 5000);
          tessDiag += ` | tessLog=${JSON.stringify(log)}`;
        } finally {
          offClient.close();
        }
      }
    } catch (e) {
      tessDiag += ` | cdp=${e instanceof Error ? e.message : e}`;
    }
  }
  check(
    'tesseract-wasm recognizes HELLO WORLD on fixture',
    /HELLO\s+WORLD/i.test(tessText),
    JSON.stringify(tessDiag),
  );
  check(
    'tesseract path does not call the vision endpoint',
    mock.visionCount() === visionBeforeTess,
    `vision=${mock.visionCount()}`,
  );
  await closePage(browserCdp, tessUrl);
  tessClient.close();
  check('settings restored after tesseract OCR', await saveSettingsThroughExtension(settingsPayload({ cacheEnabled: true })));
  await closePage(browserCdp, imageUrl);
  imageClient.close();

  /* ========================== 3.0 video subtitles (pillar G) ================= */

  const videoUrl = `http://127.0.0.1:${PORT_PAGE}/video.html`;
  const videoClient = await openPage(browserCdp, videoUrl);
  await until('decoded VTT video and two cues', () => videoClient.eval(
    `document.querySelector('video')?.readyState >= 2 && document.querySelector('track')?.track.cues?.length === 2`));
  await ext.eval(sendToTabWithUrl(videoUrl, `{ type: 'wt:toggle-subtitles' }`), 5000);
  await videoClient.eval(`
    (() => {
      const v = document.getElementById('vid');
      v.currentTime = 1.2;
      v.dispatchEvent(new Event('timeupdate'));
    })()`);
  const cueText = await waitForCue(videoClient, 'Hello from the smoke fixture');
  check(
    'subtitle layer renders bilingual cue (译 + 原文)',
    cueComplete(cueText, 'Hello from the smoke fixture'),
    JSON.stringify(cueText),
  );
  check(
    'original track switched to hidden, not removed',
    (await videoClient.eval(`document.querySelector('track')?.track?.mode`)) === 'hidden',
  );

  // Cue switch: second cue activates and translates.
  await videoClient.eval(`
    (() => {
      const v = document.getElementById('vid');
      v.currentTime = 4.5;
      v.dispatchEvent(new Event('timeupdate'));
    })()`);
  const cue2 = await waitForCue(videoClient, 'Second cue line here');
  check(
    'cue switch renders the second cue bilingually',
    cueComplete(cue2, 'Second cue line here'),
    JSON.stringify(cue2),
  );

  // Toggle off: layer removed, track mode restored — zero residue.
  await ext.eval(sendToTabWithUrl(videoUrl, `{ type: 'wt:toggle-subtitles' }`), 5000);
  await sleep(600);
  check(
    'subtitle teardown removes the layer',
    (await videoClient.eval(`document.querySelector('.wt-subtitle-host') === null`)) === true,
  );
  check(
    'track mode restored after teardown',
    (await videoClient.eval(`document.querySelector('track')?.track?.mode`)) === 'showing',
  );
  check(
    'tracked 3.0 video does not auto-ASR',
    mock.uploads.attempts === 0 && mock.uploads.accepted.length === 0,
    `attempts=${mock.uploads.attempts} accepted=${mock.uploads.accepted.length}`,
  );
  await closePage(browserCdp, videoUrl);
  videoClient.close();

  /* ========================= 4.0 captionless ASR (pillar I) ================== */

  check(
    'asr smoke settings saved',
    await saveSettingsThroughExtension(
      settingsPayload({
        cacheEnabled: true,
        asr: { enabled: true, maxSeconds: 10, confirmFull: false, maxUploadMb: 20 },
      }),
    ),
  );
  const asrUrl = `http://127.0.0.1:${PORT_PAGE}/captionless.html`;
  const asrClient = await openPage(browserCdp, asrUrl);
  await until('captionless video decoded', () => asrClient.eval(`document.querySelector('video')?.readyState >= 2`));
  const media = await asrClient.eval(`(() => {
    const video = document.querySelector('video'), stream = video.captureStream();
    const tracks = stream.getTracks().map(t => t.kind);
    stream.getTracks().forEach(t => t.stop());
    return { duration:video.duration, tracks };
  })()`);
  assert.ok(media.duration >= 7 && media.duration < 7.1 && media.tracks.includes('audio') && media.tracks.includes('video'), JSON.stringify(media));
  const asrBefore = mock.uploads.accepted.length;
  const attemptsBefore = mock.uploads.attempts;
  assert.equal(attemptsBefore, 0, 'No upload before starting transcription');
  const asrRes = await ext.eval(sendToTabWithUrl(asrUrl, `{ type: 'wt:transcribe-media' }`), 25000);
  check('captionless wt:transcribe-media returns ok', asrRes?.ok === true, JSON.stringify(asrRes));
  assert.equal((await ext.eval(sendToTabWithUrl(asrUrl, `{ type: 'wt:replay-asr' }`))).ok, true);
  const asrCue = await waitForCue(asrClient, 'Hello from ASR');
  const recording = mock.uploads.accepted[asrBefore];
  assert.ok(recording?.length > 1000 && !recording.equals(clipWebm));
  console.log('  Synthetic media:', media, 'recorded bytes:', recording.length);
  check(
    'captionless video mock /audio/transcriptions called exactly once',
    mock.uploads.attempts === attemptsBefore + 1 && mock.uploads.accepted.length === asrBefore + 1,
    `attempts=${mock.uploads.attempts} accepted=${mock.uploads.accepted.length}`,
  );
  check(
    'captionless ASR injects bilingual memory cues',
    cueComplete(asrCue, 'Hello from ASR'),
    JSON.stringify(asrCue),
  );
  await ext.eval(sendToTabWithUrl(asrUrl, `{ type: 'wt:transcribe-media' }`), 5000);
  check(
    'ASR close leaves zero residue',
    (await asrClient.eval(`document.querySelector('.wt-subtitle-host') === null`)) === true,
  );
  assert.equal(mock.uploads.attempts, 1, 'No repeat upload after replay or close');
  assert.equal(mock.uploads.accepted.length, 1);
  await closePage(browserCdp, asrUrl);
  asrClient.close();

  /* ========================= 3.0 PDF bilingual reader (E) ==================== */

  const pdfSrc = `http://127.0.0.1:${PORT_PAGE}/sample.pdf`;
  const viewerUrl = `chrome-extension://${extensionId}/viewer/pdf-viewer.html?src=${encodeURIComponent(pdfSrc)}`;
  const viewer = await openPage(browserCdp, viewerUrl);
  await visitReaderPage(viewer, 1, '.dst:not(.pending):not(.error)');
  await visitReaderPage(viewer, 2, '.dst:not(.pending):not(.error)');
  await visitReaderPage(viewer, 3, '.dst:not(.pending):not(.error)');
  await visitReaderPage(viewer, 4, '.ocr-page-btn');
  let pdfDst = [];
  for (let i = 0; i < 60; i++) {
    pdfDst = await viewer.eval(`[...document.querySelectorAll('.para .dst')].map((d) => d.textContent)`);
    if (pdfDst.length >= 4 && pdfDst.filter((t) => t.includes('[译]')).length >= 4) break;
    await sleep(500);
    if (i === 10) await viewer.eval(`window.scrollTo(0, 0)`);
    if (i === 20) await viewer.eval(`window.scrollTo(0, document.body.scrollHeight)`);
  }
  check(
    'PDF reader translates clustered paragraphs via background pipeline',
    pdfDst.filter((t) => t.includes('[译]')).length >= 4,
    JSON.stringify(pdfDst),
  );
  const pdfSrcText = await viewer.eval(
    `[...document.querySelectorAll('.para .src')].map((s) => s.textContent).join(' | ')`,
  );
  check(
    'repeating headers + page numbers filtered out',
    !pdfSrcText.includes('SMOKE CONFERENCE') && pdfSrcText.includes('bilingual reader extracts'),
    JSON.stringify(pdfSrcText.slice(0, 160)),
  );
  const scannedHint = await viewer.eval(`document.querySelector('.scanned-hint')?.textContent ?? ''`);
  check('scanned page shows explicit no-text-layer hint', scannedHint.includes('没有文本层'), JSON.stringify(scannedHint));
  const ocrPageBtn = await viewer.eval(`document.querySelector('.ocr-page-btn')?.textContent ?? ''`);
  check('scanned page offers 识别本页', ocrPageBtn.includes('识别本页'), JSON.stringify(ocrPageBtn));
  const visionBeforeScan = mock.visionCount();
  await viewer.eval(`document.querySelector('.ocr-page-btn')?.click()`);
  let scannedDst = [];
  for (let i = 0; i < 40; i++) {
    scannedDst = await viewer.eval(
      `[...document.querySelectorAll('.para .dst')].map((d) => d.textContent ?? '')`,
    );
    if (scannedDst.some((t) => t.includes('你好'))) break;
    await sleep(250);
  }
  check(
    'scanned-page OCR click renders translations without mode switch',
    scannedDst.some((t) => t.includes('你好')),
    JSON.stringify(scannedDst),
  );
  check(
    'scanned-page OCR called the vision endpoint',
    mock.visionCount() === visionBeforeScan + 1,
    `vision=${mock.visionCount()} before=${visionBeforeScan}`,
  );
  const pdfProgress = await viewer.eval(`document.getElementById('progress')?.textContent ?? ''`);
  check('reader toolbar reports translated/total progress', pdfProgress.includes('已译'), JSON.stringify(pdfProgress));
  const canvases = await viewer.eval(`document.querySelectorAll('.page canvas').length`);
  check('reader renders page canvases', canvases >= 1, `canvases=${canvases}`);
  // Drain in-flight PDF batches before snapshotting; otherwise a late
  // first-open completion inflates mock.count() during reopen.
  let drained = mock.count();
  for (let i = 0; i < 15; i++) {
    await sleep(200);
    const n = mock.count();
    if (n === drained) break;
    drained = n;
  }
  await closePage(browserCdp, viewerUrl);
  viewer.close();

  // Reopen: every paragraph must come from the fingerprint cache — zero calls.
  const apiCallsBeforeReopen = mock.count();
  await sleep(400);
  const viewer2 = await openPage(browserCdp, viewerUrl);
  await visitReaderPage(viewer2, 1, '.dst:not(.pending):not(.error)');
  await visitReaderPage(viewer2, 2, '.dst:not(.pending):not(.error)');
  await visitReaderPage(viewer2, 3, '.dst:not(.pending):not(.error)');
  let pdfDst2 = [];
  for (let i = 0; i < 60; i++) {
    pdfDst2 = await viewer2.eval(`[...document.querySelectorAll('.para .dst')].map((d) => d.textContent)`);
    if (pdfDst2.filter((t) => t.includes('[译]')).length >= 4) break;
    await sleep(500);
  }
  check('reopened document shows cached translations', pdfDst2.filter((t) => t.includes('[译]')).length >= 4 &&
    JSON.stringify(pdfDst2) === JSON.stringify(pdfDst), JSON.stringify({pdfDst, pdfDst2}));
  check(
    'reopening costs zero API calls (document fingerprint cache)',
    mock.count() === apiCallsBeforeReopen,
    `before=${apiCallsBeforeReopen} after=${mock.count()}`,
  );
  await closePage(browserCdp, viewerUrl);
  viewer2.close();

  /* ============================ 3.0 resume (pillar H) ======================== */

  // Translate against the 2s-slow endpoint, kill the service worker mid-flight,
  // wake it back up, and assert the persisted task table recovers everything.
  check('slow provider saved for resume test', await saveSettingsThroughExtension(slowSettings));
  const heldWeb = await holdPageRequests();
  const content = await browserCdp.attach(page.targetId);
  const contextId = await content.contentWorld();
  const isolatedEval = expression => content.eval(expression, { contextId });
  await isolatedEval(`
    globalThis.recoveries = [];
    chrome.runtime.onMessage.addListener(m => {
      if (m.type === 'wt:resume-inflight') recoveries.push(m.tasks);
    });`);
  const sourceNodes = await page.eval(`[...document.querySelectorAll('article h1,article p')].map(n => ({
    key: n.dataset.wtId, text: n.textContent,
  }))`);
  assert.deepEqual(sourceNodes.map(n => n.text), pageTexts);
  const pendingRows = await readWebRows();
  assert.equal(pendingRows.length, 4);
  const expectedTasks = pageTaskSnapshot(
    sourceNodes.map(({ key, text }) => ({ key, textHash: hashText(text) })), pendingRows, slowTab, pageUrl,
  );
  const webRestart = await restartWorker(isExtensionWorker);
  check('service worker terminated and distinct instance reachable', webRestart.oldGone && webRestart.newId !== webRestart.oldId);

  await until('old web requests interrupted', () => heldWeb.every(a => a.interrupted));
  await until('resume delivery to original frame', () => isolatedEval('recoveries.length'));
  await until('all resumed paragraphs done', async () => {
    const state = await ext.eval(sendToTabWithUrl(pageUrl, "{type:'wt:get-state'}", true));
    return state.translated === 4 && !state.pending && !state.failed && !(await readWebRows()).length;
  }, 12000);
  const messages = await isolatedEval('recoveries');
  assertResumeDelivery(messages, expectedTasks);
  const replay = mock.web.attempts.filter(a => !a.held);
  assert.deepEqual(replay.flatMap(a => a.texts).sort(), [...pageTexts].sort());
  const resumeBlocks = await page.eval(`[...document.querySelectorAll('article h1,article p')].map(n => {
    const block = n.nextElementSibling;
    return block?.matches('.wt-bilingual-block') && block.dataset.wtId === n.dataset.wtId && block.textContent;
  })`);
  assert.deepEqual(resumeBlocks, pageTexts.map(text => '[slow] ' + text));
  check('resume: in-flight tasks recovered after SW restart', heldWeb.every(a => a.interrupted) &&
    replay.every(a => !a.interrupted) && await page.eval("document.querySelectorAll('.wt-bilingual-block').length") === 4,
    JSON.stringify({ messages, resumeBlocks }));
  await content.close();

  /* PDF viewer resume (M-03): extension pages have no content script. */
  mock.pdf.enabled = true;
  const pdfResumeSrc = `http://127.0.0.1:${PORT_PAGE}/sample.pdf`;
  const pdfResumeUrl = `chrome-extension://${extensionId}/viewer/pdf-viewer.html?src=${encodeURIComponent(pdfResumeSrc)}`;
  const pdfResumeClient = await openPage(browserCdp, pdfResumeUrl);
  await visitReaderPage(pdfResumeClient, 1, '.dst.pending');
  await visitReaderPage(pdfResumeClient, 2, '.dst.pending');
  await visitReaderPage(pdfResumeClient, 1, '.dst.pending');
  await until('held PDF request at the slow endpoint', () => mock.pdf.held);
  const saved = await pdfResumeClient.eval(`(async () => {
    const {id} = await chrome.tabs.getCurrent();
    globalThis.resumed = [];
    chrome.runtime.onMessage.addListener(m => {
      if (m.type === 'viewer:resume-inflight' && m.tabId === id) globalThis.resumed.push(...m.tasks);
    });
    const records = await new Promise((resolve,reject) => {
      const open = indexedDB.open('polypage-tasktable');
      open.onsuccess = () => {
        const db = open.result, tx = db.transaction('tasks'), req = tx.objectStore('tasks').getAll();
        tx.oncomplete = () => {db.close();resolve(req.result)};
        tx.onabort = () => reject(tx.error);
      };
      open.onerror = () => reject(open.error);
    });
    const row = records.find(t => t.tabId === id && t.pageUrl === location.href &&
      t.state === 'inflight' && t.taskKey === 'p1-0');
    const para = document.querySelector('[data-page="1"] .para');
    return row && para.querySelector('.dst.pending')?.textContent === '翻译中…' &&
      {key:row.taskKey, textHash:row.textHash, text:para.querySelector('.src').textContent};
  })()`);
  assert.ok(saved?.textHash && saved.text === mock.pdf.text && mock.pdf.replayed === 0, 'Missing persisted pending PDF task');
  const pdfRestart = await restartWorker(isExtensionWorker);
  await until('old HTTP request interrupted', () => mock.pdf.interrupted);
  await visitReaderPage(pdfResumeClient, 1, '.dst:not(.pending):not(.error)');
  const final = await pdfResumeClient.eval(`document.querySelector('[data-page="1"] .para .dst').textContent`);
  const resumed = await pdfResumeClient.eval('globalThis.resumed');
  console.log('  PDF restart:', pdfRestart, 'recovered:', resumed.map(t => t.key), 'replays:', mock.pdf.replayed);
  check('PDF restart terminated old HTTP, delivered matching persisted task and translated it exactly once',
    recoveredPdf({...pdfRestart,...mock.pdf,saved,resumed,final}), JSON.stringify({saved,resumed,final}));
  await visitReaderPage(pdfResumeClient, 2, '.dst:not(.pending):not(.error)');
  await visitReaderPage(pdfResumeClient, 3, '.dst:not(.pending):not(.error)');
  let pdfResumeDst = [];
  for (let i = 0; i < 50; i++) {
    pdfResumeDst = await pdfResumeClient.eval(
      `[...document.querySelectorAll('.para .dst')].map((d) => d.textContent)`,
    );
    if (pdfResumeDst.filter((t) => typeof t === 'string' && t.includes('[slow]')).length >= 4) break;
    await sleep(500);
  }
  check(
    'PDF resume: in-flight paragraphs recovered after SW restart',
    pdfResumeDst.filter((t) => typeof t === 'string' && t.includes('[slow]')).length >= 4,
    JSON.stringify(pdfResumeDst),
  );
  await closePage(browserCdp, pdfResumeUrl);
  pdfResumeClient.close();

  await ext.eval(sendToTabWithUrl(pageUrl, `{ type: 'wt:restore' }`), 5000);
  check('settings restored after resume test', await saveSettingsThroughExtension(settingsPayload({})));

  /* ====================== 2.0 native-host gateway + failover ================= */

  // Fail closed even if a future normalizer replaces a test ID with the default.
  const nativeWorker = await connect(await waitForTarget(isExtensionWorker, 'native probe worker'));
  await nativeWorker.eval(`(() => {
    const connect = chrome.runtime.connectNative.bind(chrome.runtime);
    const allowed = ${JSON.stringify(isolated ? [MISSING_HOST] : [HOST_NAME, MISSING_HOST])};
    globalThis.smokeHostsSeen = [];
    chrome.runtime.connectNative = name => {
      globalThis.smokeHostsSeen.push(name);
      if (!allowed.includes(name)) throw Error('Non-fixture native host blocked');
      return connect(name);
    };
  })()`);
  if (gatewayInstalled) {
    // Configure a native-host provider (gateway backend stub-http) as active.
    const nativeSettings = settingsPayload({
      activeProviderId: 'native-gw',
      providers: [
        providerOpenAi('mock', 'Mock LLM', `http://127.0.0.1:${PORT_API}/v1`),
        {
          id: 'native-gw',
          name: 'Local Gateway',
          type: 'native-host',
          baseUrl: '',
          apiKey: '',
          model: '',
          sourceLanguage: 'English',
          targetLanguage: 'Chinese',
          timeoutMs: 20000,
          maxBatchItems: 10,
          maxBatchChars: 6000,
          systemPrompt: '',
          userPromptTemplate: '',
          temperature: 0.2,
          maxTokens: 4096,
          headers: {},
          enabled: true,
          hostName: HOST_NAME,
          backend: 'stub-http',
          fallbackProviderId: 'mock',
        },
      ],
    });
    const hostStatus = await saveAndProbe(nativeSettings, HOST_NAME, nativeWorker);
    check('native-host provider saved; installed host responds with protocol 2',
      hostStatus.installed === true && hostStatus.protocol === 2);

    await page.eval(`location.reload()`);
    await sleep(1200);
    await ext.eval(sendToTabWithUrl(pageUrl, `{ type: 'wt:translate' }`), 5000);
    let gwBlocks = [];
    for (let i = 0; i < 40; i++) {
      gwBlocks = await page.eval(
        `[...document.querySelectorAll('.wt-bilingual-block')].map(b => b.textContent)`,
      );
      if (gwBlocks.length >= 4 && gwBlocks.every((t) => t.includes('[gw]'))) break;
      await sleep(500);
    }
    check(
      'translation served through the real .NET gateway',
      gwBlocks.length >= 4 && gwBlocks.every((t) => t.includes('[gw]')),
      JSON.stringify(gwBlocks),
    );
    const gwState = await ext.eval(sendToTabWithUrl(pageUrl, `{ type: 'wt:get-state' }`));
    check('gateway translation reports no failures', (gwState?.failed ?? -1) === 0, JSON.stringify(gwState));
    await ext.eval(sendToTabWithUrl(pageUrl, `{ type: 'wt:restore' }`), 5000);
  } else if (!isolated) {
    check('gateway installed for native-host phases', false, 'gateway exe missing or install failed');
  }
  {
    // Failover: point the native provider at a host that is NOT installed;
    // the chain must fall back to the mock provider (spec 2.0 §5.6).
    const failoverSettings = settingsPayload({
      activeProviderId: 'native-missing',
      providers: [
        providerOpenAi('mock', 'Mock LLM', `http://127.0.0.1:${PORT_API}/v1`),
        {
          id: 'native-missing',
          name: 'Missing Gateway',
          type: 'native-host',
          baseUrl: '',
          apiKey: '',
          model: '',
          sourceLanguage: 'English',
          targetLanguage: 'Chinese',
          timeoutMs: 15000,
          maxBatchItems: 10,
          maxBatchChars: 6000,
          systemPrompt: '',
          userPromptTemplate: '',
          temperature: 0.2,
          maxTokens: 4096,
          headers: {},
          enabled: true,
          hostName: MISSING_HOST,
          backend: '',
          fallbackProviderId: 'mock',
        },
      ],
    });
    const missing = await saveAndProbe(failoverSettings, MISSING_HOST, nativeWorker);
    assert.equal(missing.installed, false);
    assert.equal(missing.probe, 'missing');
    check('missing gateway is distinct, persisted and unavailable', MISSING_HOST !== HOST_NAME && !!missing.reason);
    const startCalls = mock.history.length;
    await page.eval(`location.reload()`);
    await sleep(1200);
    await ext.eval(sendToTabWithUrl(pageUrl, `{ type: 'wt:translate' }`), 5000);
    let foBlocks = [];
    for (let i = 0; i < 40; i++) {
      foBlocks = await page.eval(
        `[...document.querySelectorAll('.wt-bilingual-block')].map(b => b.textContent)`,
      );
      if (foBlocks.length >= 4 && foBlocks.every((t) => t.includes('[译]'))) break;
      await sleep(500);
    }
    check(
      'failover: missing gateway sends the article to the loopback fallback',
      foBlocks.length >= 4 && foBlocks.every((t) => t.includes('[译]')) &&
        foBlocks.includes(`[译] ${P1}`) && mock.history.slice(startCalls).some(r => r.text === P1),
      JSON.stringify(foBlocks),
    );
    const logRes = await ext.eval(`chrome.runtime.sendMessage({ type: 'get-error-log' })`);
    const failoverLogged = (logRes?.entries ?? []).some(
      (e) => e.where === 'failover' && e.message.includes('故障转移成功'),
    );
    check('failover recorded in error log', failoverLogged === true, JSON.stringify(logRes?.entries?.[0]));
    const foState = await ext.eval(sendToTabWithUrl(pageUrl, `{ type: 'wt:get-state' }`));
    check(
      'state exposes actual provider after failover',
      typeof foState?.actualProvider === 'string' && foState.actualProvider.includes('Mock'),
      JSON.stringify(foState?.actualProvider),
    );
    await ext.eval(sendToTabWithUrl(pageUrl, `{ type: 'wt:restore' }`), 5000);
    const seen = await nativeWorker.eval('globalThis.smokeHostsSeen');
    check('only test Native Messaging names were opened', seen.every(name => name === MISSING_HOST || (!isolated && name === HOST_NAME)));
  }
  await nativeWorker.close();
} catch (e) {
  failures++;
  console.log(`  FAIL  smoke test crashed — ${e instanceof Error ? e.message : e}`);
  console.log(`         last assertion: ${lastCheckName}`);
  const shot = await captureSmokeScreenshot();
  console.log(`         screenshot: ${shot ?? '(unavailable)'}`);
} finally {
  mock.hover.resolve();
  await browserCdp?.close();
  pageServer.close();
  xoriginServer.close();
  mock.server.close();

  if (ownsInstallation) {
    uninstallSmokeHost();
    for (let i = 0; i < 5 && existsSync(SMOKE_INSTALLED_EXE); i++) {
      try {
        await rm(SMOKE_INSTALLED_EXE, { force: true });
      } catch {
        await sleep(600);
      }
    }
    check('test gateway executable removed', !existsSync(SMOKE_INSTALLED_EXE));
    check('test gateway manifests removed', !existsSync(HOST_MANIFEST) && !existsSync(FIREFOX_MANIFEST));
    // The installer registers the same temporary host for all three browsers.
    const registry = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', String.raw`
      $ErrorActionPreference = 'Stop'
      foreach ($browser in 'Google\Chrome', 'Microsoft\Edge', 'Mozilla') {
        $key = "HKCU:\Software\$browser\NativeMessagingHosts\$env:SMOKE_HOST"
        if (Test-Path -LiteralPath $key) { throw "Test registration still exists at $key" }
      }
    `], { env: { ...process.env, SMOKE_HOST: HOST_NAME }, encoding: 'utf8', windowsHide: true, timeout: 15000 });
    check('test gateway registry entries removed', registry.status === 0, registry.stderr || registry.error?.message);
  }
  await rm(path.dirname(gatewayConfigPath), { recursive: true, force: true }).catch(() => {});
}

console.log(
  isolated ? `ISOLATED BROWSER CHECKS: ${passed} passed, ${failures} failed. Installed gateway not run.` :
  failures === 0
    ? `SMOKE TEST: ALL PASSED (${passed} assertions)`
    : `SMOKE TEST: ${failures} FAILURE(S) / ${passed} passed`,
);
process.exit(failures === 0 ? 0 : 1);
