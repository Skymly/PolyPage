/**
 * Subtitle layer follows native fullscreen (M-32).
 */
// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { SubtitleManager, subtitleLayerParent } from '../src/content/media';

vi.mock('../src/messaging/messages', () => ({
  sendRuntime: vi.fn(async () => ({ ok: true, translated: '你好' })),
}));

function setFullscreen(element: Element | null): void {
  Object.defineProperty(document, 'fullscreenElement', { configurable: true, get: () => element });
  document.dispatchEvent(new Event('fullscreenchange'));
}

function setPip(video: HTMLVideoElement, active: boolean): void {
  Object.defineProperty(document, 'pictureInPictureElement', { configurable: true, value: active ? video : null });
  video.dispatchEvent(new Event(active ? 'enterpictureinpicture' : 'leavepictureinpicture'));
}

// happy-dom constructs a new TextTrack on every getter. Emulate a browser's
// stable track and cue list so add/remove and duplicate cues are observable.
function temporaryTrack(): TextTrack {
  const cues: VTTCue[] = [];
  const track = Object.assign(new EventTarget(), {
    kind: 'captions', mode: 'disabled', cues,
    addCue(cue: VTTCue) { cues.push(cue); },
    removeCue(cue: VTTCue) { cues.splice(cues.indexOf(cue), 1); },
  }) as unknown as TextTrack;
  vi.spyOn(HTMLTrackElement.prototype, 'track', 'get').mockReturnValue(track);
  return track;
}

describe('subtitleLayerParent (M-32)', () => {
  it('uses documentElement when nothing is fullscreen', () => {
    expect(subtitleLayerParent()).toBe(document.documentElement);
  });

  it('uses document.fullscreenElement when present', () => {
    document.body.innerHTML = '<div id="player"></div>';
    const player = document.getElementById('player') as HTMLDivElement;
    Object.defineProperty(document, 'fullscreenElement', {
      configurable: true,
      get: () => player,
    });
    expect(subtitleLayerParent()).toBe(player);
    Object.defineProperty(document, 'fullscreenElement', {
      configurable: true,
      get: () => null,
    });
  });
});

describe('SubtitleManager fullscreen reparent (M-32)', () => {
  const manager = new SubtitleManager();

  afterEach(() => {
    manager.restoreAll();
    setFullscreen(null);
    Reflect.deleteProperty(document, 'pictureInPictureElement');
    vi.restoreAllMocks();
    document.body.replaceChildren();
  });

  it('moves the subtitle host into the fullscreen element', () => {
    document.body.innerHTML = '<div id="player"><video id="v"></video></div>';
    const player = document.getElementById('player') as HTMLDivElement;
    const video = document.getElementById('v') as HTMLVideoElement;
    Object.defineProperty(video, 'currentTime', { configurable: true, value: 1 });
    manager.applyMemoryCues(video, [{ startTime: 0, endTime: 2, text: 'hi', translation: '你好' }]);
    const host = document.querySelector('.wt-subtitle-host');
    expect(host?.parentElement).toBe(document.documentElement);
    Object.defineProperty(document, 'fullscreenElement', {
      configurable: true,
      get: () => player,
    });
    manager.syncPresentation();
    expect(host?.parentElement).toBe(player);
    Object.defineProperty(document, 'fullscreenElement', {
      configurable: true,
      get: () => null,
    });
    manager.syncPresentation();
    expect(host?.parentElement).toBe(document.documentElement);
  });

  it('opens the active video overlay above native fullscreen and clears the popover on exit', () => {
    document.body.innerHTML = '<video></video>';
    const video = document.querySelector('video')!;
    manager.applyMemoryCues(video, [{ startTime: 0, endTime: 2, text: 'hi', translation: '你好' }]);
    const host = document.querySelector<HTMLElement>('.wt-subtitle-host')!;
    let open = false;
    host.showPopover = vi.fn(() => { open = true; });
    host.hidePopover = vi.fn(() => { open = false; });
    vi.spyOn(host, 'matches').mockImplementation((selector) => selector === ':popover-open' && open);

    setFullscreen(video);
    expect(host.parentElement).toBe(document.documentElement);
    expect(host.getAttribute('popover')).toBe('manual');
    expect(host.showPopover).toHaveBeenCalledOnce();

    setFullscreen(null);
    expect(host.hidePopover).toHaveBeenCalledOnce();
    expect(host.hasAttribute('popover')).toBe(false);
    expect(host.parentElement).toBe(document.documentElement);
  });

  it('restores the original track in native fullscreen when popovers are unavailable', () => {
    document.body.innerHTML = '<video></video>';
    const video = document.querySelector('video')!;
    const track = Object.assign(new EventTarget(), { kind: 'subtitles', mode: 'showing' });
    const tracks = Object.assign(new EventTarget(), { 0: track, length: 1 });
    Object.defineProperty(video, 'textTracks', { value: tracks });
    expect(manager.toggle()).toBe('on');

    const host = document.querySelector<HTMLElement>('.wt-subtitle-host')!;
    Object.defineProperty(host, 'showPopover', { value: undefined });
    expect(track.mode).toBe('hidden');
    setFullscreen(video);
    tracks.dispatchEvent(new Event('change'));
    expect(track.mode).toBe('showing');
    expect(host.style.display).toBe('none');
    expect(video.querySelector('track')).toBeNull();

    setFullscreen(null);
    expect(track.mode).toBe('hidden');
    expect(host.style.display).toBe('');
    manager.restoreAll();
    expect(track.mode).toBe('showing');
  });

  it('keeps one translated native cue and restores only the selected track in PiP', async () => {
    const native = temporaryTrack();
    document.body.innerHTML = '<video></video>';
    const video = document.querySelector('video')!;
    const en = Object.assign(new EventTarget(), {
      kind: 'subtitles', mode: 'showing', cues: [{ startTime: 0, endTime: 2, text: 'Hello' }],
    });
    const fr = Object.assign(new EventTarget(), { kind: 'captions', mode: 'disabled' });
    const tracks = Object.assign(new EventTarget(), { 0: en, 1: fr, length: 2 });
    Object.defineProperty(video, 'textTracks', { value: tracks });
    expect(manager.toggle()).toBe('on');
    await Promise.resolve();
    const host = document.querySelector<HTMLElement>('.wt-subtitle-host')!;
    host.showPopover = vi.fn();
    setFullscreen(video);
    manager.syncPresentation();
    expect(host.showPopover).not.toHaveBeenCalled();
    expect(host.style.display).toBe('none');
    expect(video.querySelectorAll('track[label="PolyPage"]')).toHaveLength(1);
    expect(native.mode).toBe('showing');
    expect(native.cues).toHaveLength(1);
    expect((native.cues![0] as VTTCue).text).toBe('Hello\n你好');
    expect(en.mode).toBe('hidden');
    setFullscreen(null);
    expect(native.mode).toBe('disabled');
    expect(video.querySelector('track')).toBeNull();
    expect(host.style.display).toBe('');

    setPip(video, true);
    tracks.dispatchEvent(new Event('change'));
    expect(en.mode).toBe('showing');
    expect(fr.mode).toBe('disabled');
    expect(host.style.display).toBe('none');
    // The player can switch languages while it owns the visible captions.
    en.mode = 'disabled';
    fr.mode = 'showing';
    tracks.dispatchEvent(new Event('change'));
    expect(fr.mode).toBe('showing');
    setPip(video, false);
    expect(en.mode).toBe('disabled');
    expect(fr.mode).toBe('hidden');
    expect(host.style.display).toBe('');
    manager.restoreAll();
    expect(en.mode).toBe('disabled');
    expect(fr.mode).toBe('showing');
  });

  it('keeps ASR in the correct video during fullscreen changes without popovers', () => {
    const native = temporaryTrack();
    document.body.innerHTML = '<video></video><video></video>';
    const [a, b] = document.querySelectorAll('video');
    manager.applyMemoryCues(a, [{ startTime: 0, endTime: 2, text: 'A', translation: '甲' }]);
    manager.applyMemoryCues(b, [{ startTime: 0, endTime: 2, text: 'B', translation: '乙' }]);
    const hosts = document.querySelectorAll<HTMLElement>('.wt-subtitle-host');
    for (const host of hosts) Object.defineProperty(host, 'showPopover', { value: undefined });
    setFullscreen(a);
    expect(a.querySelector('track')).toBeTruthy();
    expect(b.querySelector('track')).toBeNull();
    expect((native.cues![0] as VTTCue).text).toBe('A\n甲');
    expect(hosts[1].style.display).toBe('none');
    setFullscreen(b);
    expect(a.querySelector('track')).toBeNull();
    expect(b.querySelector('track')).toBeTruthy();
    expect(native.cues).toHaveLength(1);
    expect((native.cues![0] as VTTCue).text).toBe('B\n乙');
    expect(hosts[0].style.display).toBe('none');
    expect(manager.memoryCueCount(a)).toBe(1);
    expect(manager.memoryCueCount(b)).toBe(1);
    setFullscreen(null);
    expect(document.querySelectorAll('track')).toHaveLength(0);
    expect(Array.from(hosts, host => host.style.display)).toEqual(['', '']);
  });
});
