// @ts-nocheck
/**
 * M-92: firefox-gateway-check must fail closed on DEGRADED native-host.
 */
import { describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { firefoxExitCode, firefoxProbeFailure, verifiedFallback, verifiedNativeFixture } from '../scripts/firefox-gateway-probe.mjs';

describe('firefox-gateway-check exit codes (M-92)', () => {
  it.each([
    ['wrong-id', 1], ['inactive', 1], ['activation-timeout', 1], ['settings-timeout', 3],
    ['probe-timeout', 3], ['missing-status', 3], ['stale', 3], ['missing-result', 3],
    ['wrong-result', 3], ['complete', 0], ['hosted-complete', 0],
  ])('executes the real CLI with simulated Marionette: %s', (scenario, code) => {
    const root = mkdtempSync(path.join(tmpdir(), 'pp-fx-cli-'));
    try {
      mkdirSync(path.join(root, 'scripts'));
      for (const file of ['firefox-gateway-check', 'firefox-gateway-probe', 'manifest-firefox', 'package-output', 'test-isolation', 'ocr-worker-probe']) {
        cpSync(`scripts/${file}.mjs`, path.join(root, 'scripts', `${file}.mjs`));
      }
      mkdirSync(path.join(root, 'dist-firefox'));
      writeFileSync(path.join(root, 'dist-firefox/manifest.json'), '{}');
      const run = spawnSync(process.execPath, [
        '--import', new URL('./fixtures/firefox-marionette.mjs', import.meta.url).href, 'scripts/firefox-gateway-check.mjs',
      ], {
        cwd: root, encoding: 'utf8', timeout: 4500,
        env: { ...process.env, FIREFOX_PATH: process.execPath, FX_SCENARIO: scenario,
          RUNNER_ENVIRONMENT: scenario === 'hosted-complete' ? 'github-hosted' : 'self-hosted',
          MOZ_REMOTE_ALLOW_SYSTEM_ACCESS: '0',
          POLYPAGE_GATEWAY_CONFIG: path.join(root, 'ci.json'),
          POLYPAGE_GATEWAY_LOG_DIR: path.join(root, 'ci-logs'),
          FX_GATEWAY_HOST_NAME: 'com.skymly.polypage.gateway.test', FX_GATEWAY_EXPECTED_TRANSLATION: 'expected',
          FX_CHECK_TIMEOUT_MS: scenario.endsWith('timeout') ? '650' : '3000' },
      });
      expect(run.status, run.stderr + run.stdout).toBe(code);
      if (scenario.endsWith('timeout')) expect(run.stderr).toContain('CHECK TIMEOUT');
      if (code === 0) expect(run.stdout).toContain('ping + translate OK');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
  const expected = 'Fixture OK';
  const success = { addonLoaded: true, hostStatus: { installed: true, protocol: 2 }, translate: { results: { fx1: expected } } };
  it.each([
    [{ addonLoaded: false }, 1], [{ addonLoaded: false, timedOut: true }, 1],
    [{ addonLoaded: true, timedOut: true }, 3], [{ ...success, hostStatus: null }, 3],
    [{ ...success, hostStatus: { installed: true, protocol: 1 } }, 3],
    [{ ...success, translate: null }, 3], [{ ...success, translate: { results: {} }, timedOut: true }, 3],
    [{ ...success, timedOut: true }, 3], [{ ...success, failed: true }, 1],
    [{ ...success, translate: { ...success.translate, actualProviderId: 'fx-fallback' } }, 3], [success, 0],
  ])('requires complete activation, probe and translation: %o', (state, code) => {
    expect(firefoxExitCode(state, expected)).toBe(code);
  });
  it('requires both a real fallback request and a UI reason', () => {
    const reason = '未连接。Firefox 需安装器写入 HKCU\\Software\\Mozilla\\NativeMessagingHosts，且 allowed_extensions 包含 polypage@skymly.com（与 dist-firefox gecko.id 一致）。';
    const fallback = { status: { installed: false, probe: 'missing', error: '未连接', browser: 'firefox', reason },
      reason: `✗ 未检测到网关：${reason}`, compat: reason,
      translate: { actualProviderId: 'fx-fallback', results: { fx1: 'Firefox loopback fallback.' } } };
    expect(verifiedFallback(fallback, 1)).toBe(true);
    expect(verifiedFallback(fallback, 0)).toBe(false);
    expect(verifiedFallback({ ...fallback, compat: '' }, 1)).toBe(false);
    for (const changes of [
      { compat: 'Firefox：connectNative ping 成功。' },
      { compat: reason.replace('Firefox', 'Chromium') },
      { reason: fallback.reason + ' protocol 2' },
      { status: { ...fallback.status, browser: 'chromium' } },
      { status: { ...fallback.status, protocol: 2 } },
      { status: { ...fallback.status, probe: 'ok' } },
    ]) expect(verifiedFallback({ ...fallback, ...changes }, 1)).toBe(false);
  });
});

describe('Firefox native gateway result', () => {
  const status = { installed: true, protocol: 2 };
  const translate = { results: { fx1: 'fixture output' }, errors: {} };

  it('requires the fixture to pass through the native host', () => {
    expect(firefoxProbeFailure({ status, translate }, 'fixture output')).toBeNull();
    expect(firefoxProbeFailure({ status, translate }, 'different output')).toMatch(/fixture/);
  });

  it('verifies the actual native call, isolated gateway log and Options confirmation together', () => {
    const probe = { status: { ...status, browser: 'firefox', version: '4.2.1', probe: 'ok' }, translate,
      reason: '✓ 网关已连接（版本 4.2.1 protocol 2）', compat: 'Firefox：connectNative ping 成功。' };
    const evidence = { nativeRequests: 1, fallbackRequests: 0, logged: true };
    const check = (changes = {}, counts = {}) =>
      verifiedNativeFixture({ ...probe, ...changes }, 'fixture output', { ...evidence, ...counts });
    expect(check()).toBe(true);
    for (const counts of [{ nativeRequests: 0 }, { nativeRequests: 2 }, { fallbackRequests: 1 }, { logged: false }]) {
      expect(check({}, counts)).toBe(false);
    }
    for (const changes of [{ status }, { reason: '' }, { compat: '' },
      { reason: probe.reason.replace('protocol 2', 'protocol 20') },
      { reason: probe.reason + '，协议过旧' },
      { status: { ...probe.status, probe: 'backend-error' } },
      { compat: 'Chromium：connectNative ping 成功。' },
      { compat: probe.compat + '未检测到网关' }, { translate: { results: { fx1: 'other' } } },
      { translate: { ...translate, actualProviderId: 'fx-fallback' } }]) {
      expect(check(changes)).toBe(false);
    }
  });

  it('fails closed for stale protocol, empty output, and translation errors', () => {
    expect(firefoxProbeFailure({ status: { ...status, protocol: 1 }, translate })).toMatch(/protocol 2/);
    expect(firefoxProbeFailure({ status, translate: { results: { fx1: ' ' } } })).toMatch(/fx1/);
    expect(firefoxProbeFailure({ status, translate: { ...translate, errors: { fx1: 'failed' } } })).toMatch(/fx1/);
  });
});
