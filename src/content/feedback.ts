/**
 * Bad-translation marking on bilingual blocks (spec 3.0 §8.2). A single
 * floating mini-button appears while hovering a translated bilingual block;
 * clicking records the pair in the background feedback log. Marking never
 * changes rendering (spec §8.2 item 4).
 *
 * The selection panel and subtitle layer own their own mark buttons; this
 * module covers page bilingual blocks.
 */
import { sendRuntime } from '../messaging/messages';
import { BILINGUAL_CLASS } from '../shared/constants';
import { bilingualPair } from './renderer';

export class FeedbackMarker {
  private btn: HTMLButtonElement | null = null;
  private currentBlock: HTMLElement | null = null;
  private initialized = false;

  init(): void {
    if (this.initialized) return;
    this.initialized = true;
    document.addEventListener('mouseover', this.onMouseOver, true);
    document.addEventListener('mouseout', this.onMouseOut, true);
    document.addEventListener('keydown', this.onKey, true);
  }

  destroy(): void {
    if (!this.initialized) return;
    this.initialized = false;
    document.removeEventListener('mouseover', this.onMouseOver, true);
    document.removeEventListener('mouseout', this.onMouseOut, true);
    document.removeEventListener('keydown', this.onKey, true);
    this.hide();
  }

  private onKey = (e: KeyboardEvent): void => {
    const block = e.composedPath()[0];
    if (e.key !== 'Enter' || e.repeat || !(block instanceof HTMLElement) || !bilingualPair(block)) return;
    e.preventDefault();
    const rect = block.getBoundingClientRect();
    this.show(block, rect.left, rect.top);
    void this.mark();
  };

  private onMouseOver = (e: MouseEvent): void => {
    const target = e.composedPath()[0];
    if (!(target instanceof Element)) return;
    if (target === this.btn || this.btn?.contains(target)) return;
    const block = target.closest(`.${BILINGUAL_CLASS}`);
    if (!(block instanceof HTMLElement) || !bilingualPair(block)) return;
    this.show(block, e.clientX, e.clientY);
  };

  private onMouseOut = (e: MouseEvent): void => {
    const to = e.relatedTarget;
    if (to === this.btn || (to instanceof Node && this.btn?.contains(to))) return;
    const block = this.currentBlock;
    if (block && to instanceof Node && block.contains(to)) return;
    if (block) this.scheduleHide();
  };

  private show(block: HTMLElement, clientX: number, clientY: number): void {
    this.clearHide();
    if (this.currentBlock === block && this.btn?.isConnected) return;
    this.hide();
    this.currentBlock = block;
    if (!this.btn) {
      const btn = document.createElement('button');
      btn.className = 'wt-feedback-btn';
      btn.textContent = '标记坏句';
      btn.style.cssText = [
        'position:fixed',
        'z-index:2147483646',
        'background:#fff',
        'color:#6b7280',
        'border:1px solid #d8dce6',
        'border-radius:4px',
        'padding:1px 8px',
        'font-size:11px',
        'cursor:pointer',
        'box-shadow:0 2px 6px rgba(0,0,0,.12)',
        'font-family:system-ui,sans-serif',
      ].join(';');
      btn.addEventListener('click', (ev) => {
        ev.stopPropagation();
        ev.preventDefault();
        void this.mark();
      });
      btn.addEventListener('mouseenter', () => this.clearHide());
      btn.addEventListener('mouseleave', () => {
        this.clearHide();
        this.scheduleHide();
      });
      this.btn = btn;
    }
    document.documentElement.appendChild(this.btn);
    const x = Math.min(clientX + 12, window.innerWidth - 90);
    const y = Math.max(4, clientY - 24);
    this.btn.style.left = `${Math.round(x)}px`;
    this.btn.style.top = `${Math.round(y)}px`;
    this.btn.textContent = '标记坏句';
  }

  private hideTimer: number | null = null;

  private clearHide(): void {
    if (this.hideTimer !== null) window.clearTimeout(this.hideTimer);
    this.hideTimer = null;
  }

  private scheduleHide(ms = 250): void {
    if (this.hideTimer !== null) return;
    this.hideTimer = window.setTimeout(() => {
      this.hideTimer = null;
      this.hide();
    }, ms);
  }

  private hide(): void {
    this.clearHide();
    this.btn?.remove();
    this.btn = null;
    this.currentBlock = null;
  }

  private async mark(): Promise<void> {
    const block = this.currentBlock;
    const btn = this.btn;
    if (!block?.isConnected || !btn || btn.disabled) return;
    const pair = bilingualPair(block);
    if (!pair || block.textContent !== pair.translation) return;
    btn.disabled = true;
    try {
      const saved = await sendRuntime({
        type: 'mark-feedback',
        ...pair,
        pageUrl: location.href,
        where: 'page',
      });
      if (!saved?.ok) throw new Error('保存失败');
      if (btn !== this.btn) return;
      btn.textContent = '已标记 ✓';
      this.clearHide();
      this.scheduleHide(900);
    } catch {
      btn.disabled = false;
      btn.textContent = '保存失败，重试';
    }
  }
}
