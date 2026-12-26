/**
 * Temporary-load dist-firefox via Marionette on an isolated profile, then
 * probe process-level Native Messaging (spec 4.2 pillar Q / §6).
 *
 * Must use --no-remote + a throwaway profile + a dedicated Marionette port.
 * Never attach to the user's everyday Firefox.
 * --fixture-host supplies one in-process test registry value on Windows.
 * Firefox still validates the manifest and launches the published gateway.
 *
 * Exit 0 only when the addon loads AND host-status reports
 * installed && protocol === 2 AND one native-host translation succeeds.
 * Exit 3 when the addon loaded but native-host is DEGRADED (not installed,
 * protocol != 2, probe error, or missing fx1 translation).
 * Exit 2 if Firefox is missing. Exit 1 if the addon cannot be loaded.
 */
import { spawn } from 'node:child_process';
import { gatewayEnv, ownChild } from './test-isolation.mjs';
import { createConnection } from 'node:net';
import { existsSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { cp, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { firefoxExitCode, firefoxProbeFailure, verifiedFallback, verifiedNativeConfirmation, verifiedNativeFixture } from './firefox-gateway-probe.mjs';
import { GECKO_ID } from './manifest-firefox.mjs';
import { installPacks, optionalPacks, verifyWorkerPacks } from './ocr-worker-probe.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
let addonDir = path.join(root, 'dist-firefox');
const CANDIDATES = [
  process.env.FIREFOX_PATH,
  'C:\\Program Files\\Mozilla Firefox\\firefox.exe',
  'C:\\Program Files (x86)\\Mozilla Firefox\\firefox.exe',
].filter(Boolean);
const FIREFOX = CANDIDATES.find((p) => existsSync(p));
const OVERALL_MS = Number(process.env.FX_CHECK_TIMEOUT_MS || 90000);
if (process.argv.slice(2).some(arg => !['--missing', '--fixture-host', '--storage-probe', '--offline-ocr', '--offline-pdf', '--check-packs'].includes(arg))) {
  throw Error('Unknown Firefox gateway check option');
}
const missing = process.argv.includes('--missing');
const fixtureHost = process.argv.includes('--fixture-host');
if (fixtureHost && (missing || process.platform !== 'win32')) {
  throw Error('--fixture-host requires Windows and cannot be combined with --missing');
}
const HOST_NAME = missing ? `com.skymly.polypage.gateway.missing_${randomUUID().replaceAll('-', '')}`
  : fixtureHost ? `com.skymly.polypage.gateway.fixture_${randomUUID().replaceAll('-', '')}`
  : process.env.FX_GATEWAY_HOST_NAME || 'com.skymly.polypage.gateway';
if (!/^com\.skymly\.polypage\.[a-z][a-z0-9_]*(?:\.[a-z0-9_]+)*$/.test(HOST_NAME)) throw new Error('Invalid test gateway host');
const EXPECTED_TRANSLATION = fixtureHost ? 'Firefox native fixture translation.' : process.env.FX_GATEWAY_EXPECTED_TRANSLATION;

function unwrapMarionette(x) {
  let cur = x;
  for (let i = 0; i < 3 && cur && typeof cur === 'object' && 'value' in cur; i++) cur = cur.value;
  return cur;
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

class Marionette {
  constructor(socket) {
    this.socket = socket;
    this.buf = Buffer.alloc(0);
    this.queue = [];
    socket.on('error', () => undefined);
    socket.on('data', (chunk) => {
      this.buf = Buffer.concat([this.buf, chunk]);
      for (;;) {
        const colon = this.buf.indexOf(0x3a);
        if (colon < 0) return;
        const len = Number(this.buf.subarray(0, colon).toString('ascii'));
        if (!Number.isFinite(len)) return;
        if (this.buf.length < colon + 1 + len) return;
        const json = this.buf.subarray(colon + 1, colon + 1 + len).toString('utf8');
        this.buf = this.buf.subarray(colon + 1 + len);
        const parsed = JSON.parse(json);
        if (Array.isArray(parsed)) {
          const waiter = this.queue.shift();
          if (waiter) waiter({ error: parsed[2], value: parsed[3] });
        } else {
          const waiter = this.queue.shift();
          if (waiter) waiter(parsed);
        }
      }
    });
  }
  static connect(port, timeoutMs = 25000) {
    return new Promise((resolve, reject) => {
      const deadline = Date.now() + timeoutMs;
      const tryOnce = () => {
        const socket = createConnection({ host: '127.0.0.1', port });
        const fail = (e) => {
          socket.destroy();
          if (Date.now() > deadline) reject(e);
          else setTimeout(tryOnce, 400);
        };
        socket.once('error', fail);
        socket.once('connect', () => {
          socket.removeListener('error', fail);
          const client = new Marionette(socket);
          client.next().then(() => resolve(client)).catch(reject);
        });
      };
      tryOnce();
    });
  }
  next() {
    return new Promise((resolve) => this.queue.push(resolve));
  }
  dropWaiter() {
    if (this.queue.length) this.queue.pop();
  }
  async send(name, parameters = {}, timeoutMs = 20000) {
    if (!this._id) this._id = 0;
    this._id += 1;
    const payload = JSON.stringify([0, this._id, name, parameters]);
    this.socket.write(`${Buffer.byteLength(payload)}:${payload}`);
    let timer;
    const reply = await Promise.race([
      this.next(),
      new Promise((_, reject) => {
        timer = setTimeout(() => { this.dropWaiter(); reject(new Error(name + ' timed out after ' + timeoutMs + 'ms')); }, timeoutMs);
      }),
    ]);
    clearTimeout(timer);
    if (reply.error) throw new Error(`${name}: ${JSON.stringify(reply.error)}`);
    return reply.value ?? reply;
  }
  close() {
    try { this.socket.end(); } catch { /* */ }
  }
}

if (!FIREFOX) {
  console.log('FIREFOX GATEWAY CHECK: SKIPPED (firefox.exe not found)');
  process.exitCode = 2;
  process.exit();
}
if (!existsSync(path.join(addonDir, 'manifest.json'))) {
  console.error('FIREFOX GATEWAY CHECK FAILED missing dist-firefox/manifest.json — run npm run build first');
  process.exit(1);
}

const fixtureExe = fixtureHost ? (await import('./ensure-gateway-publish.mjs')).ensurePublishedGateway() : null;
let fallbackRequests = 0, nativeRequests = 0;
const fallback = createServer(async (req, res) => {
  try {
    if (req.url === '/storage-probe') {
      return res.writeHead(200, { 'Content-Type':'text/html' }).end('<p>Storage fixture</p>');
    }
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const { q } = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    if (req.method !== 'POST' || !Array.isArray(q) || q.length !== 1 || q[0] !== 'Hello from Firefox gateway check.') {
      return res.writeHead(400).end();
    }
    if (fixtureHost && req.url === '/native') {
      nativeRequests++;
      return res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ translations: [EXPECTED_TRANSLATION] }));
    }
    if (req.url !== '/translate') return res.writeHead(404).end();
    fallbackRequests++;
    res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ translations: ['Firefox loopback fallback.'] }));
  } catch { res.writeHead(400).end(); }
});
await new Promise(resolve => fallback.listen(0, '127.0.0.1', resolve));
const profile = mkdtempSync(path.join(tmpdir(), 'polypage-fx-'));
writeFileSync(
  path.join(profile, 'user.js'),
  [
    'user_pref("marionette.enabled", true);',
    'user_pref("marionette.port", 0);',
    'user_pref("xpinstall.signatures.required", false);',
    'user_pref("extensions.autoDisableScopes", 0);',
    'user_pref("termsofuse.bypassNotification", true);',
    'user_pref("browser.shell.checkDefaultBrowser", false);',
    '',
  ].join('\n'),
);
const firefoxEnv = !fixtureHost && !missing && process.env.RUNNER_ENVIRONMENT === 'github-hosted' && EXPECTED_TRANSLATION
  ? process.env : gatewayEnv(profile);
const child = spawn(FIREFOX, [
  '--marionette',
  '--headless',
  '--new-instance',
  '--no-remote',
  '--remote-allow-system-access',
  '-profile',
  profile,
  'about:blank',
], {
  stdio: 'ignore',
  // Recent Firefox releases require this even with --remote-allow-system-access.
  env: { ...firefoxEnv, MOZ_REMOTE_ALLOW_SYSTEM_ACCESS: '1' },
});
const owned = ownChild(child);

let closing;
function cleanup() {
  return closing ??= closeFirefox();
}

async function closeFirefox() {
  fallback.close();
  fallback.closeAllConnections();
  // Let Firefox release the profile locks held by its content processes.
  await owned.close(() => fox && !result.timedOut
    ? fox.send('Marionette:Quit', { flags: ['eForceQuit'] }, 1500)
    : owned.terminate());
  fox?.close();
  await rm(profile, { recursive: true, force: true, maxRetries: 8, retryDelay: 150 });
}

const result = {
  addonLoaded: false,
  hostStatus: null,
  translate: null,
  degraded: null,
};

const overall = setTimeout(async () => {
  console.error('FIREFOX GATEWAY CHECK TIMEOUT');
  result.timedOut = true;
  await cleanup();
  process.exit(firefoxExitCode(result, EXPECTED_TRANSLATION));
}, OVERALL_MS);
let fox;
try {
  const activePort = path.join(profile, 'MarionetteActivePort');
  while (!existsSync(activePort)) {
    if (child.exitCode !== null) throw new Error('Firefox exited before Marionette was ready');
    await sleep(100);
  }
  const port = Number(readFileSync(activePort, 'utf8').trim());
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('Invalid Marionette port');
  console.log('connecting isolated marionette on', port);
  fox = await Marionette.connect(port);
  console.log('marionette connected');
  await fox.send('WebDriver:NewSession', { capabilities: { alwaysMatch: { acceptInsecureCerts: true } } }, 45000);
  console.log('session created');
  if (fixtureHost) {
    const env = gatewayEnv(profile);
    const manifest = path.join(profile, `${HOST_NAME}.firefox.json`);
    writeFileSync(manifest, JSON.stringify({
      name: HOST_NAME, description: 'PolyPage test fixture', type: 'stdio',
      path: fixtureExe, allowed_extensions: [GECKO_ID],
    }));
    writeFileSync(env.POLYPAGE_GATEWAY_CONFIG, JSON.stringify({
      defaultBackend: 'fx-fixture', http: [{
        id: 'fx-fixture', url: `http://127.0.0.1:${fallback.address().port}/native`,
        method: 'POST', bodyTemplate: '{"q":{{texts}}}', responsePath: 'translations', timeoutMs: 5000,
      }],
    }));
    // Only this throwaway Firefox process sees the test host. Keep the real
    // NativeManifests validation, connectNative, stdio and Options code paths.
    await fox.send('Marionette:SetContext', { value: 'chrome' });
    const ready = unwrapMarionette(await fox.send('WebDriver:ExecuteAsyncScript', {
      script: `
        const [profile, config, logs, host, file, done] = arguments;
        if (Services.dirsvc.get('ProfD', Ci.nsIFile).path !== profile ||
            Services.env.get('POLYPAGE_GATEWAY_CONFIG') !== config ||
            Services.env.get('POLYPAGE_GATEWAY_LOG_DIR') !== logs) {
          done(false);
        } else {
          const {WindowsRegistry} = ChromeUtils.importESModule('resource://gre/modules/WindowsRegistry.sys.mjs');
          const read = WindowsRegistry.readRegKey;
          const prefix = 'Software\\\\Mozilla\\\\NativeMessagingHosts\\\\';
          WindowsRegistry.readRegKey = function(root, key, value, ...rest) {
            if (!key.startsWith(prefix)) return read.call(this, root, key, value, ...rest);
            return root === Ci.nsIWindowsRegKey.ROOT_KEY_CURRENT_USER &&
              key === prefix + host && value === '' ? file : undefined;
          };
          done(true);
        }`,
      args: [profile, env.POLYPAGE_GATEWAY_CONFIG, env.POLYPAGE_GATEWAY_LOG_DIR, HOST_NAME, manifest],
    }));
    if (ready !== true) throw Error('Firefox fixture profile or gateway directories did not match');
    console.log('Fixture registry lookup in isolated Firefox only:', HOST_NAME);
    await fox.send('Marionette:SetContext', { value: 'content' });
  }
  if (process.argv.includes('--storage-probe')) {
    // The extra script runs only on our loopback page in a disposable copy.
    const copy = path.join(profile, 'storage-probe-addon');
    await cp(addonDir, copy, { recursive:true });
    addonDir = copy;
    const manifestPath = path.join(copy,'manifest.json');
    const manifest = JSON.parse(readFileSync(manifestPath,'utf8'));
    manifest.content_scripts.push({ matches:['http://127.0.0.1/storage-probe'], js:['storage-probe.js'] });
    writeFileSync(manifestPath, JSON.stringify(manifest));
    writeFileSync(path.join(copy,'storage-probe.js'), `void (async()=>{
      const send=type=>browser.runtime.sendMessage({type});
      const full=await send('get-full-settings');
      const projection=await send('get-content-settings');
      let direct=false;
      try { direct=/fx-fixture-(key|header)/.test(JSON.stringify(await browser.storage.local.get(null))); } catch {}
      document.documentElement.dataset.probe=JSON.stringify({
        direct,denied:full?.settings===null && !!full?.error,
        projected:projection?.autoTranslate===false && !/fx-fixture-(key|header)/.test(JSON.stringify(projection))
      });
    })();`);
  }
  const installed = unwrapMarionette(await fox.send('Addon:Install', { path: addonDir, temporary: true }));
  console.log('ADDON', JSON.stringify(installed));
  await fox.send('Marionette:SetContext', { value: 'chrome' });
  const details = unwrapMarionette(await fox.send('WebDriver:ExecuteAsyncScript', {
    script: `
      const cb = arguments[arguments.length - 1];
      (async () => {
        try {
          const { AddonManager } = ChromeUtils.importESModule('resource://gre/modules/AddonManager.sys.mjs');
          const addon = await AddonManager.getAddonByID('polypage@skymly.com');
          let optionsUrl = null;
          try {
            const policy = WebExtensionPolicy.getByID('polypage@skymly.com');
            optionsUrl = policy && policy.getURL ? policy.getURL('options/options.html') : null;
          } catch (e) {
            optionsUrl = null;
          }
          if (!optionsUrl && addon && addon.getResourceURI) {
            optionsUrl = addon.getResourceURI('options/options.html').spec;
          }
          cb({ id: addon && addon.id, isActive: addon && addon.isActive, name: addon && addon.name, optionsUrl });
        } catch (e) {
          cb({ error: String(e) });
        }
      })();
    `,
    args: [],
  }));
  console.log('ADDON_DETAILS', JSON.stringify(details));
  if (details && details.error) throw new Error(details.error);
  if (installed !== GECKO_ID || details?.id !== GECKO_ID || details.isActive !== true) {
    throw new Error('temporary addon not active');
  }
  result.addonLoaded = true;
  console.log('FIREFOX GATEWAY CHECK: addon temporary-loaded');

  const optionsUrl = details.optionsUrl;
  if (!optionsUrl?.startsWith('moz-extension://')) {
    result.degraded = 'could not resolve moz-extension options URL; connectNative not probed';
    console.log('DEGRADED', result.degraded);
  } else {
    await fox.send('Marionette:SetContext', { value: 'content' });
    console.log('navigating', optionsUrl);
    await fox.send('WebDriver:Navigate', { url: optionsUrl }, 15000);
    const here = unwrapMarionette(await fox.send('WebDriver:GetCurrentURL', {}, 8000));
    if (here !== optionsUrl) throw new Error('Options navigation failed');
    if (process.argv.includes('--storage-probe')) {
      const options = unwrapMarionette(await fox.send('WebDriver:ExecuteAsyncScript', {
        script: `
          const done=arguments[0];
          (async()=>{
            const api=globalThis.browser;
            const {settings:s}=await api.runtime.sendMessage({type:'get-full-settings'});
            s.providers[0].apiKey='fx-fixture-key';
            s.providers[0].headers={'X-Custom':'fx-fixture-header'};
            s.autoTranslate=false;
            await api.storage.local.set({settings:{...s,schemaVersion:5}});
            const {settings}=await api.runtime.sendMessage({type:'get-full-settings'});
            const trusted=settings.schemaVersion===6 && settings.providers[0].apiKey==='fx-fixture-key' &&
              settings.providers[0].headers['X-Custom']==='fx-fixture-header';
            const saved=await api.runtime.sendMessage({type:'save-settings',settings});
            const again=await api.runtime.sendMessage({type:'get-full-settings'});
            done({trusted:trusted && saved.ok && again.settings.providers[0].apiKey==='fx-fixture-key',
              accessLevel:typeof api.storage.local.setAccessLevel==='function'});
          })().catch(()=>done({trusted:false}));`, args:[],
      }));
      await fox.send('WebDriver:Navigate',{url:`http://127.0.0.1:${fallback.address().port}/storage-probe`});
      const access = unwrapMarionette(await fox.send('WebDriver:ExecuteAsyncScript', {
        script:`const done=arguments[0];
          let remaining=80;
          function read(){
            const value=document.documentElement.dataset.probe;
            if(value) done(JSON.parse(value));
            else if(--remaining) setTimeout(read,50);
            else done({});
          } read();`, args:[],
      }));
      result.storage={...options,...access};
      if (!options.trusted || !access.denied || !access.projected || access.direct!==false) {
        result.failed=true;
        throw Error('Storage projection verification failed');
      }
      await fox.send('WebDriver:Navigate',{url:optionsUrl});
    }
    if (process.argv.includes('--offline-pdf')) {
      const { layoutPdf } = await import('./fixtures/text-pdf.mjs');
      const { inspectLayout } = await import('./pdf-layout-probe.mjs');
      await fox.send('WebDriver:Navigate', {url:new URL('/viewer/pdf-viewer.html',optionsUrl).href});
      result.pdf = unwrapMarionette(await fox.send('WebDriver:ExecuteAsyncScript', {
        script:`const done = arguments[1];
          (${inspectLayout.toString()})(arguments[0]).then(done, e => done({error:String(e)}));`,
        args:[layoutPdf().toString('base64')],
      }));
      if (result.pdf?.cjk?.[0] !== '你好世界' || !result.pdf?.scan || result.pdf?.rotations?.length !== 4) {
        result.failed = true;
        throw Error('Firefox offline PDF: '+JSON.stringify(result.pdf));
      }
      await fox.send('WebDriver:Navigate', {url:optionsUrl});
    }
    const checkPacks = process.argv.includes('--check-packs');
    if (process.argv.includes('--offline-ocr') || checkPacks) {
      const png = readFileSync(path.join(root, 'scripts/fixtures/hello-world.png')).toString('base64');
      const ocr = unwrapMarionette(await fox.send('WebDriver:ExecuteAsyncScript', {
        script: `
          const [url,langs,done]=arguments;
          (async()=>{
            const api=globalThis.browser;
            const {settings:s}=await api.runtime.sendMessage({type:'get-full-settings'});
            s.imageTranslate.engine='tesseract-wasm';
            s.imageTranslate.tessLangs=['eng'];
            for(const p of s.providers){p.enabled=false;p.baseUrl=''}
            const saved=await api.runtime.sendMessage({type:'save-settings',settings:s});
            if(!saved?.ok) throw Error('Could not configure offline OCR');
            if(langs.length) await (${installPacks})(api,langs);
            const bg=await api.runtime.getBackgroundPage();
            const paths=[];
            let worker;
            const post=bg.Worker.prototype.postMessage;
            bg.Worker.prototype.postMessage=function(message,...rest){
              if(message.action==='recognize') worker=this;
              const options=message?.payload?.options;
              for(const key of ['corePath','langPath']) if(options?.[key]) paths.push(options[key]);
              return post.call(this,message,...rest);
            };
            try {
              const r=await api.runtime.sendMessage({type:'ocr-request',requestId:'offline',url,naturalWidth:360,naturalHeight:80});
              const sizes=langs.length && await (${verifyWorkerPacks})(worker,langs);
              done({ok:r?.ok,text:r?.segments?.map(s=>s.text).join(' '),error:r?.error,paths,sizes});
            } finally {bg.Worker.prototype.postMessage=post;}
          })().catch(e=>done({error:String(e)}));`,
        args: [`data:image/png;base64,${png}`, checkPacks ? optionalPacks : []],
      }));
      console.log('FIREFOX OFFLINE OCR', ocr);
      if (!ocr?.ok || !/HELLO\s+WORLD/i.test(ocr.text) || (checkPacks && !optionalPacks.every(lang=>ocr.sizes?.[lang]>0)) ||
          !ocr.paths.some(p=>p.endsWith('/vendor/tesseract-core-simd-lstm.wasm.js')) ||
          !ocr.paths.every(p=>p.startsWith('moz-extension://'))) {
        result.failed = true;
        throw new Error('Firefox offline OCR failed');
      }
      await fox.send('WebDriver:Refresh');
    }
    const selected = unwrapMarionette(await fox.send('WebDriver:ExecuteAsyncScript', {
      script: `
        const [hostName,baseUrl,cb] = arguments;
        (async()=>{
          const api = globalThis.browser || globalThis.chrome;
          const {settings:s}=await api.runtime.sendMessage({type:'get-full-settings'});
          const common={sourceLanguage:'en',targetLanguage:'zh',enabled:true,timeoutMs:5000,maxBatchItems:4,maxBatchChars:2000};
          s.providers=[
            {...common,id:'fx-native',name:'Firefox native-host',type:'native-host',hostName,fallbackProviderId:'fx-fallback'},
            {...common,id:'fx-fallback',name:'Firefox loopback',type:'custom-http',method:'POST',baseUrl,
              bodyTemplate:'{"q":{{texts}}}',responsePath:'translations'}
          ];
          s.activeProviderId='fx-native';
          s.cacheEnabled=false;
          s.translationMemory={enabled:false,maxEntries:5000};
          const saved=await api.runtime.sendMessage({type:'save-settings',settings:s});
          const {settings:current}=await api.runtime.sendMessage({type:'get-full-settings'});
          cb({ok:saved?.ok && current.activeProviderId==='fx-native' && current.providers[0]?.hostName===hostName});
        })().catch(e=>cb({error:String(e)}));`,
      args: [HOST_NAME, `http://127.0.0.1:${fallback.address().port}/translate`],
    }));
    if (!selected?.ok) throw new Error(selected?.error || 'Native provider selection did not persist');
    await fox.send('WebDriver:Refresh');
    const probe = unwrapMarionette(await fox.send('WebDriver:ExecuteAsyncScript', {
      script: `
        const hostName = arguments[0];
        const cb = arguments[arguments.length - 1];
        (async () => {
          try {
            const api = globalThis.browser || globalThis.chrome;
            if (!api || !api.runtime || !api.runtime.sendMessage) {
              cb({ error: 'extension runtime unavailable on options page' });
              return;
            }
            const status = await api.runtime.sendMessage({ v: 6, type: 'host-status', hostName });
            const wait = () => new Promise(resolve=>setTimeout(resolve,50));
            for(let i=0;i<100 && !document.querySelector('.provider-row');i++) await wait();
            if(document.getElementById('f-hostname').value!==hostName) throw Error('Unexpected visible host');
            document.getElementById('host-check').click();
            for(let i=0;i<100 && !document.querySelector('#host-status.ok,#host-status.bad');i++) await wait();
            const reason=document.getElementById('host-status').textContent;
            const compat=document.getElementById('compat-status')?.textContent;
            const translate = await api.runtime.sendMessage({
              v: 6, type: 'translate', items: [{ key: 'fx1', text: 'Hello from Firefox gateway check.' }],
            });
            cb({ status, translate, reason, compat });
          } catch (e) {
            cb({ error: String(e) });
          }
        })();
      `,
      args: [HOST_NAME],
    }));
    console.log('PROBE', JSON.stringify(probe));
    result.hostStatus = probe?.status ?? null;
    result.translate = probe?.translate ?? null;
    result.degraded = firefoxProbeFailure(probe, EXPECTED_TRANSLATION);
    result.fallbackRequests = fallbackRequests;
    if (fixtureHost) {
      const logs = gatewayEnv(profile).POLYPAGE_GATEWAY_LOG_DIR;
      result.nativeRequests = nativeRequests;
      const logged = existsSync(logs) && readdirSync(logs).some(file => /^gateway-\d{8}\.log$/.test(file) &&
        readFileSync(path.join(logs, file), 'utf8').includes('backends: fx-fixture'));
      result.fixtureVerified = verifiedNativeFixture(probe, EXPECTED_TRANSLATION, { nativeRequests, fallbackRequests, logged });
      if (!result.fixtureVerified) throw Error('Missing native HTTP, Options or isolated log evidence');
    }
    if (missing || probe?.status?.installed === false) {
      result.fallbackVerified = verifiedFallback(probe, fallbackRequests);
      if (!result.fallbackVerified) result.failed = true;
    } else if (fallbackRequests || !verifiedNativeConfirmation(probe)) {
      result.degraded ||= 'Options has not confirmed protocol 2';
    }
    if (result.degraded) console.log('DEGRADED', result.degraded);
    else console.log('FIREFOX GATEWAY CHECK: connectNative ping + translate OK');
  }
  process.exitCode = firefoxExitCode(result, EXPECTED_TRANSLATION);
  console.log(['FIREFOX ADDON INSTALL PASSED', 'FIREFOX GATEWAY CHECK FAILED', 'SKIPPED', 'FIREFOX GATEWAY CHECK: DEGRADED'][process.exitCode]);
} catch (e) {
  console.error('FIREFOX GATEWAY CHECK FAILED', e);
  if (missing && result.addonLoaded && !result.fallbackVerified) result.failed = true;
  if (result.addonLoaded) {
    result.degraded = String(e && e.message ? e.message : e);
    console.log('DEGRADED after load', result.degraded);
  }
  process.exitCode = firefoxExitCode(result, EXPECTED_TRANSLATION);
} finally {
  clearTimeout(overall);
  console.log('SUMMARY', JSON.stringify(result));
  await cleanup();
}
