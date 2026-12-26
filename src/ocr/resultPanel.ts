/**
 * Image OCR result panel (spec 3.0 §6.3): a Shadow DOM floating panel built
 * on the same isolation discipline as the selection panel — nothing enters
 * the page DOM, page CSS never reaches it.
 *
 * States: loading skeleton -> segments list | error with reason. Cancel
 * button aborts the in-flight OCR request via AbortController semantics.
 */

const PANEL_CSS = `
:host { all: initial; }
.wt-ocr-host { position: fixed; z-index: 2147483647; font-family: system-ui, -apple-system, sans-serif; }
.wt-ocr-panel {
  width: 100%; max-height: min(420px, 100%); overflow: auto;
  box-sizing: border-box; overscroll-behavior: contain;
  background: #ffffff; color: #1f2430;
  border: 1px solid #d8dce6; border-radius: 10px;
  box-shadow: 0 8px 28px rgba(15, 23, 42, 0.22);
  font-size: 13px; line-height: 1.55;
}
.wt-ocr-head {
  display: flex; align-items: center; justify-content: space-between; flex-wrap: wrap;
  padding: 8px 10px; border-bottom: 1px solid #eceff5; position: sticky; top: 0;
  background: #f7f8fb; font-weight: 600;
}
.wt-ocr-head .wt-ocr-actions button { margin-left: 6px; }
.wt-ocr-body { padding: 8px 10px; }
.wt-ocr-seg { padding: 6px 0; border-bottom: 1px dashed #eceff5; }
.wt-ocr-seg:last-child { border-bottom: none; }
.wt-ocr-src { color: #6b7280; font-size: 12px; white-space: pre-wrap; word-break: break-word; }
.wt-ocr-dst { color: #111827; white-space: pre-wrap; word-break: break-word; }
.wt-ocr-copy { cursor: pointer; border: 1px solid #d8dce6; background: #fff; border-radius: 4px; font-size: 11px; padding: 0 6px; margin-top: 2px; color: #4b5563; }
.wt-ocr-copy:hover { background: #eef2ff; }
.wt-ocr-skel { color: #6b7280; padding: 10px 0; }
.wt-ocr-error { color: #b91c1c; padding: 8px 0; }
button { cursor: pointer; border: none; background: transparent; font-size: 12px; color: #4b5563; }
button:hover { color: #111827; }
button:disabled { cursor: default; color: #747b89; }
`;

export interface OcrPanelCallbacks {
  onCancel(): void;
  onClose(): void;
  onRetry?(): void;
}

async function copyText(button: HTMLButtonElement, text: string): Promise<void> {
  if (!text.trim() || button.disabled) return;
  const original = button.textContent;
  button.disabled = true;
  try {
    await navigator.clipboard.writeText(text);
    button.textContent = '已复制';
  } catch {
    button.textContent = '复制失败，请选择文字复制';
  }
  window.setTimeout(() => { button.textContent = original; button.disabled = false; }, 1500);
}

export class OcrResultPanel {
  private host: HTMLElement | null = null;
  private body: HTMLElement | null = null;
  private titleEl: HTMLElement | null = null;
  private copyAll: HTMLButtonElement | null = null;
  private anchor: Element | undefined;
  private callbacks: OcrPanelCallbacks | null = null;

  private position = (): void => {
    const host = this.host;
    if (!host) return;
    const view = window.visualViewport;
    const width = view?.width || window.innerWidth;
    const height = view?.height || window.innerHeight;
    const w = Math.min(340, Math.max(1, width - 16));
    const h = Math.min(420, Math.max(1, height - 16));
    const x = view?.offsetLeft ?? 0, y = view?.offsetTop ?? 0;
    const rect = this.anchor?.getBoundingClientRect();
    const left = Math.max(x + 8, Math.min(rect ? rect.right + 12 : x + (width - w) / 2, x + width - w - 8));
    const top = Math.max(y + 8, Math.min(rect?.top ?? y + 90, y + height - h - 8));
    host.style.cssText = `position:fixed;z-index:2147483647;left:${left}px;top:${top}px;width:${w}px;max-height:${h}px;`;
    if (this.body?.parentElement) this.body.parentElement.style.maxHeight = `${h}px`;
  };

  private setCopyAll(text: string): void {
    // A previous clipboard operation may still complete. Its feedback belongs
    // only to that button, never to the new result or its disabled state.
    const button = document.createElement('button');
    button.className = 'wt-ocr-copyall';
    button.textContent = '复制全部';
    button.disabled = !text.trim();
    button.onclick = e => { e.stopPropagation(); void copyText(button, text); };
    this.copyAll?.replaceWith(button);
    this.copyAll = button;
  }

  private ensureHost(): void {
    if (this.host) return;
    const host = document.createElement('div');
    host.className = 'wt-ocr-host';
    const shadow = host.attachShadow({ mode: 'closed' });
    const style = document.createElement('style');
    style.textContent = PANEL_CSS;
    const panel = document.createElement('div');
    panel.className = 'wt-ocr-panel';
    const head = document.createElement('div');
    head.className = 'wt-ocr-head';
    const title = document.createElement('span');
    title.textContent = '图片文字翻译';
    const actions = document.createElement('span');
    actions.className = 'wt-ocr-actions';
    this.setCopyAll('');
    const closeBtn = document.createElement('button');
    closeBtn.textContent = '收起';
    actions.append(this.copyAll!, closeBtn);
    head.append(title, actions);
    const body = document.createElement('div');
    body.className = 'wt-ocr-body';
    panel.append(head, body);
    shadow.append(style, panel);
    document.documentElement.appendChild(host);

    closeBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      this.hide();
      this.callbacks?.onClose();
    });

    this.host = host;
    this.body = body;
    this.titleEl = title;
    window.addEventListener('resize', this.position);
    window.visualViewport?.addEventListener('resize', this.position);
    window.visualViewport?.addEventListener('scroll', this.position);
    this.position();
  }

  /** Position near a source element (image) or at viewport center. */
  showLoading(near?: Element): void {
    this.ensureHost();
    this.setCopyAll('');
    this.anchor = near;
    this.position();
    this.titleEl!.textContent = '图片文字翻译';
    const body = this.body!;
    body.innerHTML = '';
    const skel = document.createElement('div');
    skel.className = 'wt-ocr-skel';
    skel.textContent = '正在识别并翻译图片文字…';
    const cancel = document.createElement('button');
    cancel.className = 'wt-ocr-copy';
    cancel.textContent = '取消';
    cancel.addEventListener('click', (e) => {
      e.stopPropagation();
      this.callbacks?.onCancel();
    });
    body.append(skel, cancel);
  }

  setCallbacks(callbacks: OcrPanelCallbacks): void {
    this.callbacks = callbacks;
  }

  showSegments(
    segments: { text: string; translation: string; translationError?: string }[],
    recognitionOnly = false,
    status: 'recognition-only' | 'failed' | 'partial' | 'complete' = recognitionOnly ? 'recognition-only' : 'complete',
    errorMessage?: string,
  ): void {
    this.ensureHost();
    const body = this.body!;
    body.innerHTML = '';
    const ocrOnly = segments.length > 0 && segments.every((s) => s.translation.trim() === '');
    this.setCopyAll(segments.map(s => s.translation.trim() ? `${s.text} -> ${s.translation}` : s.text).join('\n'));
    if (this.titleEl) {
      this.titleEl.textContent =
        status === 'recognition-only' || recognitionOnly
          ? '仅识别'
          : status === 'failed' || status === 'partial' || ocrOnly
            ? '已识别，翻译未完成'
            : '图片文字翻译';
    }
    if (segments.length === 0) {
      const empty = document.createElement('div');
      empty.className = 'wt-ocr-skel';
      empty.textContent = '未识别到文字';
      body.append(empty);
      this.appendRetry();
      return;
    }
    if (errorMessage) {
      const error = document.createElement('div');
      error.className = 'wt-ocr-error';
      error.textContent = `翻译提示：${errorMessage}`;
      body.append(error);
    }
    for (const seg of segments) {
      const row = document.createElement('div');
      row.className = 'wt-ocr-seg';
      const src = document.createElement('div');
      src.className = 'wt-ocr-src';
      src.textContent = seg.text;
      const dst = document.createElement('div');
      dst.className = 'wt-ocr-dst';
      dst.textContent = seg.translation || seg.translationError || '（无译文）';
      const copy = document.createElement('button');
      copy.className = 'wt-ocr-copy';
      copy.textContent = '复制';
      copy.addEventListener('click', (e) => {
        e.stopPropagation();
        void copyText(copy, seg.translation ? `${seg.text} -> ${seg.translation}` : seg.text);
      });
      row.append(src, dst, copy);
      body.append(row);
    }
    if (!recognitionOnly && status !== 'complete' && segments.some(seg => !seg.translation.trim())) this.appendRetry();
  }

  private appendRetry(): void {
    if (!this.callbacks?.onRetry || !this.body) return;
    const retry = document.createElement('button');
    retry.className = 'wt-ocr-copy';
    retry.textContent = '重试';
    retry.addEventListener('click', e => {
      e.stopPropagation();
      this.callbacks?.onRetry?.();
    });
    this.body.append(retry);
  }

  showError(message: string): void {
    this.ensureHost();
    this.setCopyAll('');
    const body = this.body!;
    body.innerHTML = '';
    const err = document.createElement('div');
    err.className = 'wt-ocr-error';
    err.textContent = `图片翻译失败：${message}`;
    body.append(err);
    this.appendRetry();
  }

  hide(): void {
    window.removeEventListener('resize', this.position);
    window.visualViewport?.removeEventListener('resize', this.position);
    window.visualViewport?.removeEventListener('scroll', this.position);
    this.anchor = undefined;
    this.copyAll = null;
    this.host?.remove();
    this.host = null;
    this.body = null;
    this.titleEl = null;
  }

  get visible(): boolean {
    return this.host !== null;
  }

  /** Readable only inside the content script that created the closed shadow (M-06). */
  panelText(): string {
    return this.body?.textContent ?? '';
  }
}
