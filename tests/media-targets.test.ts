// @vitest-environment happy-dom
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { SubtitleManager } from '../src/content/media';
import { sendRuntime } from '../src/messaging/messages';

vi.mock('../src/messaging/messages', () => ({ sendRuntime: vi.fn() }));
let manager: SubtitleManager;
let video: HTMLVideoElement;
let audio: HTMLAudioElement;
let track: TextTrack;

beforeEach(() => {
  vi.useFakeTimers();
  document.body.innerHTML = '<video id="native"></video><div><video id="custom"></video><span class="cap">B</span></div><audio></audio>';
  video = document.querySelector('video')!;
  audio = document.querySelector('audio')!;
  track = Object.assign(new EventTarget(), {
    mode: 'showing', kind: 'captions', cues: [{ startTime: 0, endTime: 1, text: 'A' }],
  }) as unknown as TextTrack;
  Object.defineProperty(video, 'textTracks', { value: Object.assign(new EventTarget(), { 0: track, length: 1 }) });
  const caption = document.querySelector('.cap')!;
  Object.defineProperty(caption, 'getClientRects', { value: () => [{}] });
  vi.mocked(sendRuntime).mockResolvedValue({ ok:true, translated:'ZH' });
  manager = new SubtitleManager();
  manager.wireInteraction();
  manager.applySelectors(['.cap']);
});
afterEach(() => {
  manager.restoreAll();
  vi.resetAllMocks();
  vi.useRealTimers();
  document.body.replaceChildren();
});

it('takes over the selected site captions and leaves the native player untouched', async () => {
  document.querySelector<HTMLVideoElement>('#custom')!.click();
  expect(manager.toggle()).toBe('on');
  await vi.advanceTimersByTimeAsync(0);
  expect(track.mode).toBe('showing');
  expect(sendRuntime).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ text: 'B' }));
  expect(document.querySelector('.cap')!.getAttribute('data-wt-caption-translation')).toBe('ZH');
  expect(manager.toggle()).toBe('off');
});

it('exports the recently selected audio while a separate native track is active', async () => {
  video.click();
  manager.toggle();
  await Promise.resolve();
  audio.click();
  manager.pinAsrTarget(audio);
  manager.applyMemoryCues(audio, [{ startTime: 0, endTime: 1, text:'song', translation:'lyric' }]);
  expect(manager.exportSrt()).toContain('song\r\nlyric');
  video.click();
  expect(manager.exportSrt()).toContain('A\r\nZH');
});

it('drops the prior source without a popup status poll, including during a clock tick', () => {
  Object.defineProperty(audio, 'currentSrc', { value:'a.wav', configurable:true });
  manager.pinAsrTarget(audio);
  manager.applyAsrPartial([{ startTime:0, endTime:2, text:'old' }]);
  manager.setReplayWindow(0,2);
  expect(document.querySelector('.wt-subtitle-host')).not.toBeNull();
  Object.defineProperty(audio, 'currentSrc', { value:'b.wav', configurable:true });
  vi.advanceTimersByTime(850);
  expect(document.querySelector('.wt-subtitle-host')).toBeNull();
  expect(manager.memoryCueCount(audio)).toBe(0);
  expect(manager.asrWindow).toBeUndefined();
});

it('shows final translation failures while leaving pending partials distinguishable', () => {
  manager.pinAsrTarget(audio);
  const text = () => document.querySelector('.wt-subtitle-host')!.shadowRoot!.querySelector('.wt-sub-box')!.textContent;
  manager.applyAsrPartial([{ startTime:0, endTime:1, text:'hello' }]);
  expect(text()).toContain('…');
  manager.applyMemoryCues(audio,[{ startTime:0, endTime:1, text:'hello', translationError:'quota' }]);
  expect(text()).toContain('hello');
  expect(text()).toContain('翻译失败');
  expect(text()).not.toContain('…');
  expect(document.querySelector('.wt-subtitle-host')!.shadowRoot!.querySelector('.wt-sub-mark')).toBeNull();
});

it('drops late and cached replies after a target language or provider change', async () => {
  let release!: (reply: {ok:true; translated:string}) => void;
  vi.mocked(sendRuntime).mockImplementationOnce(()=>new Promise(resolve=>{release=resolve;}));
  manager.setTranslationRevision('A');
  video.click();
  manager.toggle();
  expect(sendRuntime).toHaveBeenCalledTimes(1);
  manager.setTranslationRevision('A');
  expect(sendRuntime).toHaveBeenCalledTimes(1);
  manager.setTranslationRevision('B');
  await vi.advanceTimersByTimeAsync(10);
  expect(manager.exportSrt()).toContain('A\r\nZH');
  release({ok:true,translated:'stale'});
  await vi.advanceTimersByTimeAsync(400);
  expect(manager.exportSrt()).not.toContain('stale');
  vi.mocked(sendRuntime).mockResolvedValue({ok:true,translated:'FR'});
  manager.setTranslationRevision('C');
  await vi.advanceTimersByTimeAsync(10);
  expect(manager.exportSrt()).toContain('A\r\nFR');
  expect(manager.exportSrt()).not.toContain('ZH');
  expect(sendRuntime).toHaveBeenCalledTimes(3);
});

it('keeps the ASR clock while disabling site captions and frees it on removal', async () => {
  manager.pinAsrTarget(audio);
  manager.setAsrClock(10,2);
  manager.applyAsrPartial([{ startTime:10.5, endTime:12, text:'speech' }]);
  manager.setReplayWindow(10,4);
  manager.disableSubtitles();
  expect(manager.memoryCuesOf(audio)).toEqual([{startTime:11,endTime:14,text:'speech'}]);
  expect(manager.asrWindow).toEqual({start:10,end:14});
  audio.remove();
  await vi.advanceTimersByTimeAsync(300);
  expect(manager.memoryCueCount(audio)).toBe(0);
  expect(manager.asrWindow).toBeUndefined();
  expect(document.querySelector('.wt-subtitle-host')).toBeNull();
});
