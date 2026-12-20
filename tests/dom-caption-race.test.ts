/**
 * Self-drawn captions must bind async results to the observed node/session.
 */
// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DomCaptionSession } from '../src/content/domCaptions';
import { sendRuntime } from '../src/messaging/messages';

vi.mock('../src/messaging/messages', () => ({ sendRuntime: vi.fn() }));

afterEach(() => {
  document.body.replaceChildren();
  vi.clearAllMocks();
  vi.restoreAllMocks();
});

function fixture() {
  const video = document.createElement('video');
  const caption = document.createElement('div');
  caption.textContent = 'alpha';
  caption.title = 'site title';
  Object.defineProperty(video, 'currentTime', { configurable: true, writable: true, value: 1 });
  document.body.append(video, caption);
  return { video, caption };
}

describe('DomCaptionSession async races', () => {
  it('does not let an old sentence overwrite a replacement node', async () => {
    const { video, caption } = fixture();
    const pending = new Map<string, (value: unknown) => void>();
    vi.mocked(sendRuntime).mockImplementation(((message: { text: string }) =>
      new Promise<unknown>(resolve => pending.set(message.text, resolve))) as typeof sendRuntime);
    const session = new DomCaptionSession(() => ({ media: video, nodes: [caption] }));

    caption.textContent = 'next';
    session.sample();
    expect([...pending.keys()]).toEqual(['alpha', 'next']);
    pending.get('alpha')!({ ok: true, translated: '译:alpha' });
    await Promise.resolve();
    await Promise.resolve();
    expect(caption.getAttribute('data-wt-caption-translation')).toBeNull();

    pending.get('next')!({ ok: true, translated: '译:next' });
    await Promise.resolve();
    await Promise.resolve();
    expect(caption.getAttribute('data-wt-caption-translation')).toBe('译:next');
    session.close();
    expect(caption.textContent).toBe('next');
    expect(caption.title).toBe('site title');
    expect(caption.hasAttribute('data-wt-caption-translation')).toBe(false);
  });

  it.each(['success', 'failure', 'reject'])('does not repaint after close: late %s', async (result) => {
    const { video, caption } = fixture();
    let finish!: () => void;
    vi.mocked(sendRuntime).mockImplementation((() => new Promise<unknown>((resolve, reject) => {
      finish = () => result === 'reject' ? reject(new Error('late'))
        : resolve(result === 'success' ? { ok: true, translated: '迟到成功' } : { ok: false, error: '迟到失败' });
    })) as typeof sendRuntime);
    const session = new DomCaptionSession(() => ({ media: video, nodes: [caption] }));
    expect(sendRuntime).toHaveBeenCalledWith(expect.objectContaining({ text: 'alpha' }));
    session.close();
    finish();
    await Promise.resolve();
    await Promise.resolve();
    expect(caption.hasAttribute('data-wt-caption-translation')).toBe(false);
    expect(caption.textContent).toBe('alpha');
    expect(caption.title).toBe('site title');
  });
});
