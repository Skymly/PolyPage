// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from 'vitest';
import html from '../src/popup/popup.html?raw';

afterEach(() => {
  vi.clearAllTimers();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  document.body.replaceChildren();
});

it('retains separate settings, export and media failures across live polls and clears them independently', async () => {
  vi.useFakeTimers();
  document.body.innerHTML = html.split('<body>')[1].split('<script')[0];
  const state = { active: false, isTopFrame: true, captionlessMedia: 1, lastError: '', total: 1 };
  let exportOK = false;
  let polls = 0;
  const download = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
  vi.stubGlobal('chrome', {
    tabs: {
      query: async () => [{ id: 1, url: 'https://fixture.invalid/' }],
      sendMessage(_id: number, msg: { type: string }, _options: unknown, done: (v: unknown) => void) {
        if (msg.type === 'wt:get-state') { polls++; done({ ...state }); }
        else done({ ok: false, error: '无法采集音频' });
      },
    },
    runtime: {
      getManifest: () => ({ version: '9.8.7' }),
      sendMessage(msg: { type: string }, done: (v: unknown) => void) {
        if (msg.type === 'get-settings-summary') done({ providerConfigured: false, asrEnabled: true, asrSupported: true });
        else if (msg.type === 'get-frame-states') done({ frames: [] });
        else done(exportOK ? { ok: true, entries: [] } : { ok: false, error: '无法导出' });
      },
    },
  });
  await import('../src/popup/main');
  await vi.advanceTimersByTimeAsync(0);
  expect(document.querySelector('.version')!.textContent).toBe('v9.8.7');
  const click = (id: string) => document.getElementById(id)!.click();
  const notice = document.getElementById('info-error')!;
  expect(notice.textContent).toContain('尚未配置');
  click('btn-export-md');
  click('btn-transcribe');
  state.lastError = '段落出错';
  await vi.advanceTimersByTimeAsync(3600);
  expect(polls).toBeGreaterThanOrEqual(4);
  for (const message of ['尚未配置', '无法导出', '无法采集音频', '段落出错']) expect(notice.textContent).toContain(message);
  exportOK = true;
  click('btn-export-md');
  await vi.advanceTimersByTimeAsync(1200);
  expect(download).toHaveBeenCalledOnce();
  expect(notice.textContent).not.toContain('无法导出');
  expect(notice.textContent).toContain('无法采集音频');
  click('dismiss-notice');
  await vi.advanceTimersByTimeAsync(2400);
  expect(notice.textContent).toBe('最近错误：段落出错');
  state.lastError = '';
  await vi.advanceTimersByTimeAsync(1200);
  expect(notice.classList.contains('hidden')).toBe(true);
});
