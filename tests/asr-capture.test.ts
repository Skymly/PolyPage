/**
 * ASR in-flight capture abort (M-10).
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AsrSession, captureMediaWindow, delay, fullCapturePrompt, isAbortError, rejectWholeFileFallback, resolveCaptureDuration, settleTabResponse } from '../src/content/media';

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

function recording(play = () => Promise.resolve()) {
  const audio = { stop: vi.fn() };
  const video = { stop: vi.fn() };
  const stop = vi.fn();
  const media = {
    currentTime: 12, duration: 3612, paused: true, play,
    captureStream: () => ({ getTracks: () => [video, audio], getAudioTracks: () => [audio] }),
  };
  vi.stubGlobal('MediaStream', class {
    constructor(tracks: unknown[]) { expect(tracks).toEqual([audio]); }
  });
  vi.stubGlobal('MediaRecorder', class {
    static isTypeSupported() { return true; }
    state = 'inactive';
    onstop?: () => void;
    ondataavailable?: (e: { data: Blob }) => void;
    start() { this.state = 'recording'; }
    requestData() { this.ondataavailable?.({ data: new Blob(['audio']) }); }
    stop() {
      stop();
      this.state = 'inactive';
      setTimeout(() => {
        this.ondataavailable?.({ data: new Blob(['-tail']) });
        this.onstop?.();
      }, 10);
    }
  });
  return { media, stop, audio, video };
}

describe('captureMediaWindow', () => {
  it.each([[2, 2, 4], [0.5, 4, 2]])('maps playback rate %f to the media clock', async (playbackRate, wall, seconds) => {
    vi.useFakeTimers();
    const { media, stop } = recording();
    const capture = captureMediaWindow({ ...media, playbackRate } as unknown as HTMLMediaElement, 4);
    await vi.advanceTimersByTimeAsync(wall * 1000);
    expect(stop).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(10);
    await expect(capture).resolves.toMatchObject({ start: 12, duration: seconds, rate:playbackRate });
  });

  it.each(['pause','seeking','ratechange','emptied'])('discards an interrupted window on %s', async (event) => {
    vi.useFakeTimers();
    const { media, stop, audio } = recording();
    const element = Object.assign(new EventTarget(), media);
    const capture = captureMediaWindow(element as unknown as HTMLMediaElement, 4);
    const check = expect(capture).rejects.toThrow(/重新转写/);
    await vi.advanceTimersByTimeAsync(1000);
    element.dispatchEvent(new Event(event));
    expect(stop).toHaveBeenCalledOnce();
    await check;
    expect(audio.stop).toHaveBeenCalledOnce();
  });

  it('refuses an incompatible gateway before acquiring tracks', async () => {
    const { media } = recording();
    const captureStream = vi.fn(media.captureStream);
    vi.useFakeTimers();
    const capture = captureMediaWindow({ ...media, captureStream } as unknown as HTMLMediaElement, 4, undefined, ['wav']);
    expect(captureStream).not.toHaveBeenCalled();
    await expect(capture).rejects.toThrow(/录音格式/);
  });

  it('acquires the replacement tracks after playing a previously ended source again', async () => {
    vi.useFakeTimers();
    const play = vi.fn(async () => {});
    const { media, audio } = recording(play);
    const captureStream = vi.fn(media.captureStream);
    const source = { ...media, captureStream, played: { length: 1, end: () => 16 } };
    const capture = captureMediaWindow(source as unknown as HTMLMediaElement, 4);
    expect(captureStream).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(4010);
    await expect(capture).resolves.toMatchObject({ start: 12, duration: 4 });
    expect(play).toHaveBeenCalledTimes(1);
    expect(captureStream).toHaveBeenCalledTimes(1);
    expect(audio.stop).toHaveBeenCalledTimes(1);
  });

  it.each([true, false])('cancels during pending play, late success=%s', async (ok) => {
    let resolve!: () => void;
    let reject!: (reason: Error) => void;
    const playback = new Promise<void>((yes, no) => { resolve = yes; reject = no; });
    const { media, stop, audio, video } = recording(() => playback);
    const ac = new AbortController();
    const work = captureMediaWindow(media as unknown as HTMLMediaElement, 10, ac.signal);
    ac.abort();
    expect(stop).toHaveBeenCalledTimes(1);
    expect(audio.stop).toHaveBeenCalledTimes(1);
    expect(video.stop).toHaveBeenCalledTimes(1);
    await expect(work).rejects.toMatchObject({ name: 'AbortError' });
    if (ok) resolve();
    else reject(new Error('late play'));
    await Promise.resolve();
    expect(stop).toHaveBeenCalledTimes(1);
    expect(media.currentTime).toBe(12);
  });

  it.each([
    [3600, true, 1800], [3600, false, 90], [400, true, 400], [4, false, 4],
  ] as const)('records only the agreed interval: %i seconds remaining, accept=%s', async (remaining, accept, seconds) => {
    vi.useFakeTimers();
    const { media, stop, audio, video } = recording();
    media.duration = 12 + remaining;
    const prompts: string[] = [];
    const { duration } = resolveCaptureDuration({
      mediaDuration: media.duration, currentTime: 12, maxSeconds: 90, confirmFull: true,
      confirmFullNow: left => { prompts.push(fullCapturePrompt(90, left)); return accept; },
    });
    if (remaining > 1800) expect(prompts[0]).toMatch(/最多 30 分钟.*1800 秒.*90 秒/);
    else if (remaining > 90) expect(prompts[0]).toContain('400 秒');
    else expect(prompts).toEqual([]);
    const capture = captureMediaWindow(media as unknown as HTMLMediaElement, duration);
    await vi.advanceTimersByTimeAsync(seconds * 1000 - 1);
    expect(stop).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(stop).toHaveBeenCalledTimes(1);
    const settled = vi.fn();
    void capture.then(settled, settled);
    await vi.advanceTimersByTimeAsync(9);
    expect(settled).not.toHaveBeenCalled();
    expect(audio.stop).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    await expect(capture).resolves.toMatchObject({ start: 12, duration: seconds });
    expect(new TextDecoder().decode((await capture).bytes)).toBe('audio-tail');
    expect(stop).toHaveBeenCalledTimes(1);
    expect(audio.stop).toHaveBeenCalledTimes(1);
    expect(video.stop).toHaveBeenCalledTimes(1);
  });
});

describe('delay (M-10)', () => {
  it('rejects when the signal aborts before the timer fires', async () => {
    const ac = new AbortController();
    const pending = delay(1000, ac.signal);
    ac.abort();
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
  });

  it('rejects immediately when the signal is already aborted', async () => {
    const ac = new AbortController();
    ac.abort();
    await expect(delay(1000, ac.signal)).rejects.toMatchObject({ name: 'AbortError' });
  });
});

describe('AsrSession (M-10)', () => {
  it('allows immediate restart and keeps the new controller after the old finally', () => {
    vi.useFakeTimers();
    const session = new AsrSession();
    const a = session.start();
    expect(session.abort()).toBe(a.requestId);
    expect(session.inFlight).toBe(false);
    const b = session.start();
    expect(a.requestId).not.toBe(b.requestId);
    session.finish(a.requestId);
    expect(session.active).toBe(true);
    expect(session.abort()).toBe(b.requestId);
    expect(b.signal.aborted).toBe(true);
  });
  it('abort returns the requestId so restore can send asr-cancel', () => {
    const session = new AsrSession();
    const { requestId } = session.start();
    expect(session.active).toBe(true);
    expect(session.abort()).toBe(requestId);
    expect(session.active).toBe(false);
    expect(isAbortError(Object.assign(new Error('请求已取消'), { name: 'AbortError' }))).toBe(true);
  });
});

describe('rejectWholeFileFallback (M-11)', () => {
  it('returns an error instead of fetching the whole media file', () => {
    const res = rejectWholeFileFallback(new Error('captureStream 失败'));
    expect(res.ok).toBe(false);
    expect(res.error).toContain('已拒绝下载整段文件');
    expect(res.error).toContain('captureStream 失败');
  });
});

describe('settleTabResponse (M-11)', () => {
  it('still sendResponse when the command promise rejects', async () => {
    const seen: unknown[] = [];
    settleTabResponse(Promise.reject(new Error('boom')), (value) => {
      seen.push(value);
    });
    await Promise.resolve();
    await Promise.resolve();
    expect(seen).toEqual([{ ok: false, error: 'boom' }]);
  });
});
