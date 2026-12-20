/**
 * Image translation entry points (spec 3.0 pillar F / §6.3).
 *
 * Two user-triggered entries — never automatic (spec 3.0 §0 item 5):
 *  1. context menu "翻译图片文字" (background forwards wt:translate-image);
 *  2. hover button on images >= 200px rendered edge (when enabled).
 *
 * Both open the Shadow DOM result panel and route through the background
 * OCR pipeline (ocr-request / ocr-cancel). Panels never touch page DOM.
 */
import { sendRuntime } from '../messaging/messages';
import { IMAGE_HOVER_MIN_PX } from '../shared/constants';
import { isTrustedGesture } from '../shared/imageAccess';
import type { ImageTranslateTrigger } from '../shared/types';
import { OcrResultPanel } from '../ocr/resultPanel';
import { applyImageOverlay, removeImageOverlay } from '../ocr/overlay';

export interface ImageButtonConfig {
  enabled: boolean;
  trigger: ImageTranslateTrigger;
  route?: string;
  visionSupported: boolean;
  /** 4.0: OCR can run (vision provider or tesseract-wasm). */
  ocrAvailable: boolean;
  /** Reason shown when entries are greyed out. */
  disabledReason: string | null;
  /** 4.1: overlay translations on the source image. */
  overlayEnabled?: boolean;
}

export class ImageTranslateController {
  private button: HTMLElement | null = null;
  private buttonImg: HTMLImageElement | null = null;
  private contextImage: HTMLImageElement | null = null;
  private panel = new OcrResultPanel();
  private currentRequestId: string | null = null;
  private initialized = false;
  private onContextMenu = (e: MouseEvent): void => {
    const target = e.composedPath()[0];
    this.contextImage = e.isTrusted && target instanceof HTMLImageElement ? target : null;
  };
  private config: ImageButtonConfig = {
    enabled: true,
    trigger: 'both',
    visionSupported: true,
    ocrAvailable: true,
    disabledReason: null,
    overlayEnabled: false,
  };

  configure(config: ImageButtonConfig): void {
    this.config = config;
    if (!config.enabled) this.restore();
    if (!this.hoverAllowed()) this.hideButton();
    else if (this.buttonImg) this.showButton(this.buttonImg);
    if (!config.enabled || !config.overlayEnabled) removeImageOverlay();
  }

  private hoverAllowed(): boolean {
    return (
      this.config.enabled &&
      (this.config.trigger === 'hoverButton' || this.config.trigger === 'both')
    );
  }

  init(): void {
    if (this.initialized) return;
    this.initialized = true;
    document.addEventListener('mouseover', this.onMouseOver, true);
    document.addEventListener('mouseout', this.onMouseOut, true);
    document.addEventListener('contextmenu', this.onContextMenu, true);
  }

  destroy(): void {
    if (!this.initialized) return;
    this.initialized = false;
    document.removeEventListener('mouseover', this.onMouseOver, true);
    document.removeEventListener('mouseout', this.onMouseOut, true);
    document.removeEventListener('contextmenu', this.onContextMenu, true);
    this.cancelCurrent();
    this.contextImage = null;
    this.hideButton();
    this.panel.hide();
    removeImageOverlay();
  }

  private onMouseOver = (e: MouseEvent): void => {
    if (!this.hoverAllowed()) return;
    const target = e.target;
    if (!(target instanceof HTMLImageElement)) return;
    if (this.isOwnUi(target)) return;
    const rect = target.getBoundingClientRect();
    if (rect.width < IMAGE_HOVER_MIN_PX && rect.height < IMAGE_HOVER_MIN_PX) return;
    this.showButton(target);
  };

  private onMouseOut = (e: MouseEvent): void => {
    const to = e.relatedTarget;
    if (to instanceof HTMLElement && this.isOwnUi(to)) return;
    if (to === this.buttonImg) return;
    // Keep the button while hovering the button itself.
    if (to instanceof HTMLElement && to === this.button) return;
    this.hideButton();
  };

  private isOwnUi(el: Element): boolean {
    return el.closest('.wt-ocr-host') !== null || el.classList.contains('wt-img-btn');
  }

  private showButton(img: HTMLImageElement): void {
    this.hideButton();
    const btn = document.createElement('button');
    btn.className = 'wt-img-btn';
    btn.textContent = this.config.ocrAvailable && this.config.route ? `译图 · ${this.config.route}` : '译图';
    const reason = this.config.disabledReason;
    btn.title = this.config.ocrAvailable
      ? btn.textContent
      : reason ?? '当前翻译服务不支持视觉翻译';
    btn.style.cssText = [
      'position:fixed',
      'z-index:2147483646',
      'background:#4f46e5',
      'color:#fff',
      'border:none',
      'border-radius:6px',
      'padding:4px 10px',
      'font-size:12px',
      'cursor:pointer',
      'box-shadow:0 2px 8px rgba(0,0,0,.3)',
      'font-family:system-ui,sans-serif',
    ].join(';');
    if (!this.config.ocrAvailable) {
      btn.style.background = '#9ca3af';
      btn.style.cursor = 'not-allowed';
    }
    const rect = img.getBoundingClientRect();
    btn.style.maxWidth = `${Math.max(110, Math.min(rect.width, window.innerWidth) - 12)}px`;
    btn.style.right = `${Math.max(4, Math.round(window.innerWidth - rect.right + 6))}px`;
    btn.style.top = `${Math.max(4, Math.round(rect.top + 6))}px`;
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      e.preventDefault();
      if (!isTrustedGesture(e)) return;
      if (!this.config.ocrAvailable) return;
      this.translateImage(img.currentSrc || img.src, img, true);
    });
    document.documentElement.appendChild(btn);
    this.button = btn;
    this.buttonImg = img;
  }

  panelText(): string {
    return this.panel.panelText();
  }

  private hideButton(): void {
    this.button?.remove();
    this.button = null;
    this.buttonImg = null;
  }

  private imageResource(img: HTMLImageElement): string {
    return img.currentSrc || img.src;
  }

  private uniqueImageForResource(url: string): HTMLImageElement | undefined {
    const matches = Array.from(document.querySelectorAll<HTMLImageElement>('img')).filter((img) =>
      this.imageResource(img) === url,
    );
    return matches.length === 1 ? matches[0] : undefined;
  }

  /** Entry for both hover button and background context-menu command. */
  translateImage(url: string, near?: Element, userGesture = false): void {
    if (!this.config.enabled || (!near && this.config.trigger === 'hoverButton')) return;
    const contextImage = this.contextImage;
    if (!near && contextImage?.isConnected && this.imageResource(contextImage) === url) near = contextImage;
    if (!near) near = this.uniqueImageForResource(url);
    this.contextImage = null;
    const target = near instanceof HTMLImageElement ? near : undefined;
    const requestUrl = target ? this.imageResource(target) : url;
    this.cancelCurrent();
    if (target) removeImageOverlay(target);
    if (!this.config.ocrAvailable) {
      this.panel.setCallbacks({ onCancel: () => undefined, onClose: () => undefined });
      this.panel.showLoading(near);
      this.panel.showError(this.config.disabledReason ?? '当前翻译服务不支持视觉翻译');
      return;
    }
    const requestId = `ocr-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    this.currentRequestId = requestId;
    const accept = (): boolean => {
      if (this.currentRequestId !== requestId) return false;
      this.currentRequestId = null;
      if (target && (!target.isConnected || this.imageResource(target) !== requestUrl)) {
        removeImageOverlay(target);
        this.panel.hide();
        return false;
      }
      return true;
    };
    const close = () => {
      this.cancelCurrent();
      if (target) removeImageOverlay(target);
    };
    this.panel.setCallbacks({
      onCancel: () => {
        close();
        this.panel.hide();
      },
      onClose: close,
      onRetry: () => this.translateImage(target ? this.imageResource(target) : requestUrl, target ?? near, userGesture),
    });
    this.panel.showLoading(near);
    void sendRuntime({
      type: 'ocr-request',
      requestId,
      url: requestUrl,
      userGesture,
      ...(target
        ? { naturalWidth: target.naturalWidth, naturalHeight: target.naturalHeight }
        : {}),
    })
      .then((res) => {
        if (!accept()) return;
        if (res?.ok) {
          this.panel.showSegments(
            res.segments,
            res.recognitionOnly,
            res.translationStatus,
            res.translationError,
          );
          if (this.config.overlayEnabled && target) {
            applyImageOverlay(target, res.segments);
          } else {
            if (target) removeImageOverlay(target);
          }
        } else {
          this.panel.showError(res?.error ?? '未知错误');
        }
      })
      .catch((e: unknown) => {
        if (!accept()) return;
        this.panel.showError(e instanceof Error ? e.message : String(e));
      });
  }

  /** Invalidate an image request during page restore or teardown. */
  restore(): void {
    this.cancelCurrent();
    this.contextImage = null;
    this.panel.hide();
  }

  private cancelCurrent(): void {
    const requestId = this.currentRequestId;
    this.currentRequestId = null;
    if (requestId) void sendRuntime({ type: 'ocr-cancel', requestId }).catch(() => undefined);
  }
}
