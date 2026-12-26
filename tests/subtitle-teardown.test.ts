/**
 * M-61: restoreAll must drop controller map entries and capture listeners.
 */
// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { SubtitleManager } from '../src/content/media';

describe('SubtitleManager teardown (M-61)', () => {
  afterEach(() => { vi.restoreAllMocks(); vi.useRealTimers(); });
  it('releases listeners, intervals and controllers on eight player replacements', () => {
    vi.useFakeTimers();
    const scheduled = vi.spyOn(window, 'setInterval');
    const cleared = vi.spyOn(window, 'clearInterval');
    const baseline = vi.getTimerCount();
    const manager = new SubtitleManager();
    for (let i = 0; i <= 8; i++) {
      const video = document.createElement('video');
      const add = vi.spyOn(video, 'addEventListener');
      document.body.replaceChildren(video);
      manager.state();
      manager.subtitleVideoCount();
      manager.captionlessMediaCount();
      expect(manager.controllerCount).toBe(1);
      manager.applyMemoryCues(video, [{ text: 'sample', startTime: 0, endTime: 2 }]);
      expect(scheduled).toHaveBeenCalledTimes(i + 1);
      expect(vi.getTimerCount()).toBe(baseline + 1);
      const handle = scheduled.mock.results[i].value;
      const remove = vi.spyOn(video, 'removeEventListener');
      video.remove();
      manager.state();
      expect(cleared).toHaveBeenCalledTimes(i + 1);
      expect(cleared.mock.calls[i]).toEqual([handle]);
      expect(vi.getTimerCount()).toBe(baseline);
      expect(manager.controllerCount).toBe(0);
      expect(remove).toHaveBeenCalledWith('leavepictureinpicture', expect.any(Function));
      expect(remove).toHaveBeenCalledWith('enterpictureinpicture', expect.any(Function));
      for (const name of ['enterpictureinpicture','leavepictureinpicture']) {
        const matches = add.mock.calls.filter(([type]) => type === name);
        expect(matches).toHaveLength(1);
        expect(remove.mock.calls.filter(([type]) => type === name)).toEqual(matches);
      }
      expect(document.querySelector('.wt-subtitle-host')).toBeNull();
    }
    manager.restoreAll();
    expect(manager.interactionWired).toBe(false);
  });
  it('restoreAll deletes controllers and unwires capture listeners', () => {
    document.body.innerHTML = '<video id="v"></video>';
    const video = document.getElementById('v') as HTMLVideoElement;
    const add = vi.spyOn(document, 'addEventListener');
    const remove = vi.spyOn(document, 'removeEventListener');
    const manager = new SubtitleManager();
    manager.applyMemoryCues(video, [{ startTime: 0, endTime: 1, text: 'hi' }]);
    expect(manager.controllerCount).toBe(1);
    expect(manager.interactionWired).toBe(true);
    expect(add).toHaveBeenCalledWith('mouseenter', expect.any(Function), true);
    manager.restoreAll();
    expect(manager.controllerCount).toBe(0);
    expect(manager.interactionWired).toBe(false);
    expect(remove).toHaveBeenCalledWith('mouseenter', expect.any(Function), true);
    expect(remove).toHaveBeenCalledWith('click', expect.any(Function), true);
    expect(remove).toHaveBeenCalledWith('pointerdown', expect.any(Function), true);
    expect(remove).toHaveBeenCalledWith('fullscreenchange', expect.any(Function));
    for (const name of ['mouseenter','click','pointerdown','focusin','fullscreenchange']) {
      const matches = add.mock.calls.filter(([type]) => type === name);
      expect(matches).toHaveLength(1);
      expect(remove.mock.calls.filter(([type]) => type === name)).toEqual(matches);
    }
    add.mockRestore();
    remove.mockRestore();
  });
});
