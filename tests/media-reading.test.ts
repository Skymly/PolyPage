// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { SubtitleManager } from '../src/content/media';
import { ImageTranslateController } from '../src/content/imageButton';
import { sendRuntime } from '../src/messaging/messages';
import { applyImageOverlay, removeImageOverlay } from '../src/ocr/overlay';

vi.mock('../src/messaging/messages', () => ({ sendRuntime: vi.fn() }));
afterEach(() => {
  removeImageOverlay();
  document.querySelectorAll('.wt-ocr-host').forEach((node) => node.remove());
  document.body.replaceChildren();
  vi.clearAllMocks();
  vi.restoreAllMocks();
});

function rect(width = 240, height = 120): void {
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue({
    x: 0, y: 0, left: 0, top: 0, right: width, bottom: height, width, height,
    toJSON() { return this; },
  } as DOMRect);
}

describe('media reading regressions', () => {
  it('clears the initial pending frame and rejects a prior reply after reopening the same cue', async () => {
    vi.useFakeTimers();
    const video = document.createElement('video');
    const track = Object.assign(new EventTarget(), {
      kind: 'subtitles', mode: 'showing', cues: [
        { startTime: 0, endTime: 1, text: 'yes' }, { startTime: 2, endTime: 4, text: 'next' },
      ],
    });
    Object.defineProperty(video, 'textTracks', { value: Object.assign(new EventTarget(), { 0: track, length: 1 }) });
    Object.defineProperty(video, 'currentTime', { value: 0.99, writable: true });
    document.body.append(video);
    const replies: Array<(result: unknown) => void> = [];
    vi.mocked(sendRuntime).mockImplementation((() =>
      new Promise<unknown>(resolve => replies.push(resolve))) as typeof sendRuntime);
    const manager = new SubtitleManager();
    const text = () => document.querySelector('.wt-subtitle-host')!.shadowRoot!.querySelector('.wt-sub-box')!.textContent;
    try {
      manager.toggle();
      expect(text()).toContain('yes…');
      video.currentTime = 1.1;
      vi.advanceTimersByTime(250);
      expect(text()).toBe('');
      replies[0]({ ok: true, translated: '空白期迟到' });
      await Promise.resolve();
      expect(text()).toBe('');
      video.currentTime = 2;
      vi.advanceTimersByTime(250);
      expect(text()).toContain('next…');
      manager.toggle();
      manager.toggle();
      expect(replies).toHaveLength(3);
      replies[2]({ ok: true, translated: '新一代' });
      await Promise.resolve();
      replies[1]({ ok: true, translated: '上一代' });
      await Promise.resolve();
      expect(text()).toContain('新一代');
      expect(text()).not.toContain('上一代');
    } finally { manager.restoreAll(); vi.useRealTimers(); }
  });
  it('keeps site-caption rules dormant until the user enables subtitle translation', async () => {
    vi.useFakeTimers();
    const video = document.createElement('video');
    const caption = document.createElement('div');
    caption.className = 'demo';
    caption.textContent = 'alpha original';
    document.body.append(video, caption);
    Object.defineProperty(video, 'currentSrc', { configurable: true, value: 'fixture.mp4' });
    Object.defineProperty(video, 'paused', { configurable: true, value: false });
    Object.defineProperty(video, 'currentTime', { configurable: true, value: 0, writable: true });
    Object.defineProperty(caption, 'getClientRects', { configurable: true, value: () => [{ width: 200, height: 20 }] });
    vi.mocked(sendRuntime).mockResolvedValue({ ok: true, translated: 'TR:alpha original' });
    const manager = new SubtitleManager();
    try {
      manager.applySelectors(['.demo']);
      expect(sendRuntime).not.toHaveBeenCalled();

      manager.toggle();
      expect(sendRuntime).toHaveBeenCalledTimes(1);

      manager.toggle();
      caption.textContent = 'beta original';
      vi.advanceTimersByTime(500);
      expect(sendRuntime).toHaveBeenCalledTimes(1);
    } finally {
      manager.restoreAll();
      vi.useRealTimers();
    }
  });

  it('translates only the selected native track and follows a new language', async () => {
    const v = document.createElement('video');
    document.body.append(v);
    function track(mode: TextTrackMode, text: string) {
      return Object.assign(new EventTarget(), { mode, kind: 'subtitles', cues: [{ startTime: 0, endTime: 1, text }] });
    }
    const en = track('showing', 'Hello');
    const fr = track('disabled', 'Bonjour');
    const de = track('disabled', 'Hallo');
    const tracks = Object.assign(new EventTarget(), { 0: en, 1: fr, 2: de, length: 3 });
    Object.defineProperty(v, 'textTracks', { value: tracks });
    vi.mocked(sendRuntime).mockResolvedValue({ ok: true, translated: '你好' });
    const manager = new SubtitleManager();
    try {
      manager.toggle();
      await Promise.resolve();
      expect(sendRuntime).toHaveBeenCalledWith(expect.objectContaining({ text: 'Hello' }));
      expect(sendRuntime).not.toHaveBeenCalledWith(expect.objectContaining({ text: 'Bonjour' }));
      expect(sendRuntime).not.toHaveBeenCalledWith(expect.objectContaining({ text: 'Hallo' }));
      fr.mode = 'showing';
      en.mode = 'disabled';
      tracks.dispatchEvent(new Event('change'));
      expect(sendRuntime).toHaveBeenCalledWith(expect.objectContaining({ text: 'Bonjour' }));
    } finally { manager.restoreAll(); }
    expect(fr.mode).toBe('showing');
    expect(en.mode).toBe('disabled');
  });

  it('discards a late OCR result after the panel closes', async () => {
    let finish!: (value: unknown) => void;
    vi.mocked(sendRuntime).mockImplementation(((message: { type: string }) =>
      message.type === 'ocr-request' ? new Promise<unknown>(resolve => { finish = resolve; }) : Promise.resolve({ ok: true })) as typeof sendRuntime);
    const ctl = new ImageTranslateController();
    const shadow = vi.spyOn(HTMLElement.prototype, 'attachShadow').mockImplementation(function (this: HTMLElement, init) {
      return Element.prototype.attachShadow.call(this, { ...init, mode: 'open' });
    });
    try {
      ctl.translateImage('https://example.test/photo.png', undefined, true);
      const close = document.querySelector('.wt-ocr-host')!.shadowRoot!.querySelectorAll('button')[1];
      close.click();
      finish({ ok: true, segments: [{ text: 'Hi', translation: '好' }] });
      await Promise.resolve();
      expect(document.querySelector('.wt-ocr-host')).toBeNull();
    } finally { shadow.mockRestore(); document.querySelector('.wt-ocr-host')?.remove(); }
  });

  it('keeps other image overlays when a context-menu OCR request targets one image', async () => {
    rect();
    const first = document.createElement('img');
    const second = document.createElement('img');
    first.src = 'https://example.test/first.png';
    second.src = 'https://example.test/second.png';
    Object.defineProperty(first, 'naturalWidth', { value: 240 });
    Object.defineProperty(first, 'naturalHeight', { value: 120 });
    Object.defineProperty(second, 'naturalWidth', { value: 240 });
    Object.defineProperty(second, 'naturalHeight', { value: 120 });
    document.body.append(first, second);
    applyImageOverlay(second, [{ text: 'OLD', translation: '旧覆盖' }]);
    vi.mocked(sendRuntime).mockResolvedValue({
      ok: true,
      segments: [{ text: 'NEW', translation: '新覆盖' }],
      cached: false,
      engine: 'llm-vision',
      translationStatus: 'complete',
    });
    const ctl = new ImageTranslateController();
    ctl.configure({
      enabled: true,
      trigger: 'both',
      visionSupported: true,
      ocrAvailable: true,
      disabledReason: null,
      overlayEnabled: true,
    });
    ctl.translateImage(first.src, first, true);
    await Promise.resolve();
    await Promise.resolve();
    const hosts = [...document.querySelectorAll('.wt-ocr-overlay-host')];
    expect(hosts).toHaveLength(2);
    expect(hosts.map((host) => host.textContent)).toEqual(expect.arrayContaining(['旧覆盖', '新覆盖']));
    removeImageOverlay();
  });

  it('sends the currentSrc resource and drops a stale response after the image changes', async () => {
    rect();
    const img = document.createElement('img');
    img.src = 'https://example.test/fallback.png';
    Object.defineProperty(img, 'currentSrc', { configurable: true, writable: true, value: 'https://example.test/current.avif' });
    Object.defineProperty(img, 'naturalWidth', { value: 240 });
    Object.defineProperty(img, 'naturalHeight', { value: 120 });
    document.body.append(img);
    applyImageOverlay(img, [{ text: 'OLD', translation: '旧覆盖' }]);
    let finish!: (value: unknown) => void;
    vi.mocked(sendRuntime).mockImplementation(((message: { type: string }) =>
      message.type === 'ocr-request' ? new Promise<unknown>(resolve => { finish = resolve; }) : Promise.resolve({ ok: true })) as typeof sendRuntime);
    const ctl = new ImageTranslateController();
    ctl.configure({
      enabled: true,
      trigger: 'both',
      visionSupported: true,
      ocrAvailable: true,
      disabledReason: null,
      overlayEnabled: true,
    });
    ctl.translateImage(img.src, img, true);
    expect(vi.mocked(sendRuntime)).toHaveBeenCalledWith(expect.objectContaining({ url: 'https://example.test/current.avif' }));
    Object.defineProperty(img, 'currentSrc', { configurable: true, value: 'https://example.test/new.png' });
    finish({
      ok: true,
      segments: [{ text: 'LATE', translation: '迟到覆盖' }],
      cached: false,
      engine: 'llm-vision',
      translationStatus: 'complete',
    });
    await Promise.resolve();
    await Promise.resolve();
    expect(document.querySelector('.wt-ocr-overlay-host')).toBeNull();
    expect(document.querySelector('.wt-ocr-host')).toBeNull();
  });

  it('renders overlapping pretranslated cues by interval when their source text matches', () => {
    vi.useFakeTimers();
    const video = document.createElement('video');
    Object.defineProperty(video, 'currentTime', { configurable: true, writable: true, value: 1.5 });
    document.body.append(video);
    const manager = new SubtitleManager();
    try {
      const cues = [
        { startTime: 0, endTime: 3, text: 'yes', translation: '第一语境' },
        { startTime: 1, endTime: 4, text: 'yes', translation: '第二语境' },
      ];
      manager.applyMemoryCues(video, cues);
      let host = document.querySelector('.wt-subtitle-host')!;
      expect(host.shadowRoot?.querySelector('.wt-sub-src')?.textContent).toBe('yes\nyes');
      expect(host.shadowRoot?.querySelector('.wt-sub-dst')?.textContent).toBe('第一语境\n第二语境');

      video.currentTime = 3.5;
      vi.advanceTimersByTime(250);
      host = document.querySelector('.wt-subtitle-host')!;
      expect(host.shadowRoot?.querySelector('.wt-sub-src')?.textContent).toBe('yes');
      expect(host.shadowRoot?.querySelector('.wt-sub-dst')?.textContent).toBe('第二语境');
      video.currentTime = 0;
      vi.advanceTimersByTime(250);
      expect(host.shadowRoot?.querySelector('.wt-sub-dst')?.textContent).toBe('第一语境');
      expect(sendRuntime).not.toHaveBeenCalled();
    } finally {
      manager.restoreAll();
      vi.useRealTimers();
    }
  });

  it('invalidates an in-flight OCR request when the controller is restored', async () => {
    let finish!: (value: unknown) => void;
    vi.mocked(sendRuntime).mockImplementation(((message: { type: string }) =>
      message.type === 'ocr-request' ? new Promise<unknown>(resolve => { finish = resolve; }) : Promise.resolve({ ok: true })) as typeof sendRuntime);
    const ctl = new ImageTranslateController();
    ctl.translateImage('https://example.test/photo.png', undefined, true);
    ctl.restore();
    finish({
      ok: true,
      segments: [{ text: 'LATE', translation: '迟到结果' }],
      cached: false,
      engine: 'llm-vision',
      translationStatus: 'complete',
    });
    await Promise.resolve();
    expect(document.querySelector('.wt-ocr-host')).toBeNull();
  });
});
