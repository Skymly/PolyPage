// @vitest-environment happy-dom
/**
 * Image overlay relayout (spec 4.2 §7.2): boxes follow the image's current
 * getBoundingClientRect after scroll / resize, batched on rAF.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { applyImageOverlay, removeImageOverlay, scheduleRelayout } from '../src/ocr/overlay';

function mockRect(el: HTMLElement, rect: { left: number; top: number; width: number; height: number }): void {
  vi.spyOn(el, 'getBoundingClientRect').mockReturnValue({
    x: rect.left,
    y: rect.top,
    left: rect.left,
    top: rect.top,
    right: rect.left + rect.width,
    bottom: rect.top + rect.height,
    width: rect.width,
    height: rect.height,
    toJSON() {
      return this;
    },
  } as DOMRect);
}

describe('image overlay relayout', () => {
  afterEach(() => {
    removeImageOverlay();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('recomputes host box from the image rect after a move', () => {
    const img = document.createElement('img');
    img.src = 'https://example.com/a.png';
    Object.defineProperty(img, 'naturalWidth', { value: 200 });
    Object.defineProperty(img, 'naturalHeight', { value: 100 });
    document.body.appendChild(img);
    mockRect(img, { left: 10, top: 20, width: 200, height: 100 });
    applyImageOverlay(img, [
      { text: 'HELLO', translation: '你好', bbox: { x0: 12, y0: 10, x1: 92, y1: 30 } },
      { text: 'WORLD', translation: '世界', bbox: { x0: 22, y0: 45, x1: 152, y1: 70 } },
    ]);
    const host = document.querySelector('.wt-ocr-overlay-host') as HTMLElement;
    expect(host.style.left).toBe('10px');
    expect(host.style.top).toBe('20px');

    const frames: FrameRequestCallback[] = [];
    vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => frames.push(cb));
    const boxes = () => [...host.children].map(el => {
      const {left,top,width,height}=(el as HTMLElement).style;
      return [left,top,width,height];
    });
    expect(boxes()).toEqual([['12px','10px','80px','20px'],['22px','45px','130px','25px']]);
    mockRect(img, { left: 40, top: 80, width: 400, height: 300 });
    for (const name of ['scroll','resize','scroll']) window.dispatchEvent(new Event(name));
    expect(frames).toHaveLength(1);
    frames[0](10);
    expect(boxes()).toEqual([['24px','30px','160px','60px'],['44px','135px','260px','75px']]);
    expect(host.style.left).toBe('40px');
    expect(host.style.top).toBe('80px');
    removeImageOverlay(img);
    window.dispatchEvent(new Event('scroll'));
    expect(frames).toHaveLength(1);
    img.remove();
  });

  it('removeImageOverlay unloads every host', () => {
    const img = document.createElement('img');
    img.src = 'https://example.com/b.png';
    document.body.appendChild(img);
    mockRect(img, { left: 0, top: 0, width: 120, height: 80 });
    applyImageOverlay(img, [{ text: 'X', translation: 'Y' }]);
    expect(document.querySelectorAll('.wt-ocr-overlay-host').length).toBe(1);
    removeImageOverlay();
    expect(document.querySelectorAll('.wt-ocr-overlay-host').length).toBe(0);
    img.remove();
  });

  it('replaces the overlay when the same img element changes src (M-49)', () => {
    const img = document.createElement('img');
    img.src = 'https://example.com/old.png';
    document.body.appendChild(img);
    mockRect(img, { left: 0, top: 0, width: 120, height: 80 });
    applyImageOverlay(img, [{ text: 'OLD', translation: '旧译文' }]);
    img.src = 'https://example.com/new.png';
    applyImageOverlay(img, [{ text: 'NEW', translation: '新译文' }]);
    const hosts = document.querySelectorAll('.wt-ocr-overlay-host');
    expect(hosts.length).toBe(1);
    expect(hosts[0].textContent).toBe('新译文');
    img.remove();
  });

  it('removeImageOverlay cancels a pending rAF (M-61)', () => {
    const cancel = vi.fn();
    vi.stubGlobal(
      'requestAnimationFrame',
      vi.fn((cb: FrameRequestCallback) => {
        void cb;
        return 77;
      }),
    );
    vi.stubGlobal('cancelAnimationFrame', cancel);
    const img = document.createElement('img');
    img.src = 'https://example.com/c.png';
    document.body.appendChild(img);
    mockRect(img, { left: 0, top: 0, width: 120, height: 80 });
    applyImageOverlay(img, [{ text: 'X', translation: 'Y' }]);
    scheduleRelayout();
    removeImageOverlay();
    expect(cancel).toHaveBeenCalledWith(77);
    img.remove();
  });
});
