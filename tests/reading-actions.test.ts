// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { FeedbackMarker } from '../src/content/feedback';
import { PageTranslator } from '../src/content/translator';
import { SelectionTranslator } from '../src/content/selection';
import { sendRuntime } from '../src/messaging/messages';

vi.mock('../src/messaging/messages', () => ({ sendRuntime: vi.fn() }));
afterEach(() => {
  window.getSelection()?.removeAllRanges();
  document.body.replaceChildren();
  vi.useRealTimers();
  vi.clearAllMocks();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function select(text: string) {
  const node = document.createElement('p');
  node.textContent = text;
  document.body.append(node);
  const range = document.createRange();
  range.selectNodeContents(node);
  window.getSelection()!.removeAllRanges();
  window.getSelection()!.addRange(range);
}

describe('reading and feedback', () => {
  it('keeps speech, feedback and replay paired across reversed replies and Escape', async () => {
    const selection = new SelectionTranslator();
    const speech = vi.fn();
    vi.stubGlobal('speechSynthesis', { cancel: vi.fn(), getVoices: () => [], speak: speech });
    vi.stubGlobal('SpeechSynthesisUtterance', class {
      constructor(public text: string) {}
    });
    const replies = new Map<string, (response: unknown) => void>();
    vi.mocked(sendRuntime).mockImplementation(((msg: { type: string; text: string }) =>
      msg.type === 'translate-selection' ? new Promise<unknown>(resolve => replies.set(msg.text, resolve))
        : Promise.resolve({ ok: true })) as typeof sendRuntime);
    selection.start();
    selection.setSpeak(true);
    try {
      select('alpha word');
      selection.translateCurrentSelection();
      select('beta word');
      selection.translateCurrentSelection();
      const root = document.querySelector('.wt-selection-host')!.shadowRoot!;
      const panel = root.querySelector<HTMLElement>('.wt-sel-panel')!;
      const [speak, mark] = root.querySelectorAll<HTMLButtonElement>('.wt-sel-actions button');
      replies.get('beta word')!({ ok: true, translated: 'ベータ', language: 'ja' });
      await vi.waitFor(() => expect(panel.textContent).toContain('ベータ'));
      replies.get('alpha word')!({ ok: true, translated: '旧结果', language: 'zh' });
      await Promise.resolve();
      await Promise.resolve();
      expect(panel.textContent).toContain('ベータ');
      select('gamma word');
      selection.translateCurrentSelection();
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
      replies.get('gamma word')!({ ok: true, translated: '取消的请求', language: 'zh' });
      await Promise.resolve();
      await Promise.resolve();
      expect(panel.style.display).toBe('none');
      window.getSelection()?.removeAllRanges();
      expect(selection.repeatLast()).toBe(true);
      expect(panel.textContent).toContain('ベータ');
      speak.click();
      speak.dispatchEvent(new MouseEvent('click', { altKey: true }));
      expect(speech.mock.calls.map(([u]) => [u.text, u.lang])).toEqual([['ベータ', 'ja'], ['beta word', undefined]]);
      mark.click();
      expect(sendRuntime).toHaveBeenLastCalledWith(expect.objectContaining({
        where: 'selection', source: 'beta word', translation: 'ベータ',
      }));
    } finally { selection.destroy(); }
  });

  it('uses the matching saved paragraph and keeps the button reachable across the gap', async () => {
    const marker = new FeedbackMarker();
    const translator = new PageTranslator({ translateItems: async items => ({
      results: Object.fromEntries(items.map(item => [item.key, `TR:${item.text}`])), errors: {},
    }) });
    marker.init();
    vi.spyOn(HTMLElement.prototype, 'checkVisibility').mockReturnValue(true);
    document.body.innerHTML = '<ul><li>First original sentence.<button>Ignore me</button></li></ul><p>Second original sentence.</p><p>Third original sentence.</p>';
    try {
      await translator.translate('bilingual');
      vi.useFakeTimers();
      const blocks = [...document.querySelectorAll<HTMLElement>('.wt-bilingual-block')];
      expect(blocks).toHaveLength(3);
      expect(blocks[0].parentElement?.tagName).toBe('LI');
      const seen: string[] = [];
      let failures = 2;
      vi.mocked(sendRuntime).mockImplementation((async (msg: { source: string }) => {
        if (failures-- === 2) return { ok: false, error: 'storage full' };
        if (failures === 0) throw new Error('send failed');
        seen.push(msg.source);
        return { ok: true };
      }) as typeof sendRuntime);
      for (const [i, block] of blocks.entries()) {
        block.dispatchEvent(new MouseEvent('mouseover', { bubbles: true, clientY: 40 }));
        block.dispatchEvent(new MouseEvent('mouseout', { bubbles: true, relatedTarget: document.body }));
        vi.advanceTimersByTime(100);
        const button = document.querySelector<HTMLButtonElement>('.wt-feedback-btn')!;
        expect(button).not.toBeNull();
        button.dispatchEvent(new MouseEvent('mouseenter'));
        if (!i) {
          for (let j = 0; j < 2; j++) {
            button.click();
            await vi.advanceTimersByTimeAsync(0);
            expect(button.textContent).toContain('重试');
            expect(seen).toEqual([]);
          }
        }
        button.click();
        await vi.advanceTimersByTimeAsync(0);
        expect(button.textContent).toContain('已标记');
        button.dispatchEvent(new MouseEvent('mouseleave'));
        vi.advanceTimersByTime(300);
        expect(button.isConnected).toBe(false);
      }
      expect(seen).toEqual(['First original sentence.', 'Second original sentence.', 'Third original sentence.']);
    } finally { marker.destroy(); translator.restore(); }
  });
});
