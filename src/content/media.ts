/**
 * Video subtitle translation (spec 3.0 pillar G / §7).
 *
 * MVP: `<track>` takeover — original tracks switch to mode "hidden" (never
 * removed, video source untouched), cue text flows through the background
 * immediate path (translate-cue) and renders in a self-drawn Shadow DOM
 * layer. Closing restores everything with zero residue (spec §7.1 item 7).
 *
 * Site rules identify player-drawn captions. The companion translation leaves
 * the player's source nodes intact, including when the player reuses a node.
 */
import { sendRuntime } from '../messaging/messages';
import type { SubtitleState, TranslationStageStatus } from '../shared/types';
import { acceptsAudio, ASR_FORMAT_ERROR } from '../asr/audioFormats';
import { CueScheduler, mergeMemoryCues, stripVttTags } from './subtitleScheduler';
import type { CueLike } from './subtitleScheduler';
import { DomCaptionSession } from './domCaptions';
import { bilingualSrt, translatedIntervals } from './subtitleExport';
import {
  DEFAULT_SUBTITLE_STYLE,
  cueLineOrder,
  cuePositionClass,
  cueVerticalRatio,
} from './subtitleStyle';
import type { SubtitleStyleConfig } from './subtitleStyle';

/** Mount the self-drawn layer inside native fullscreen when possible (M-32). */
export function subtitleLayerParent(): Element {
  return document.fullscreenElement ?? document.documentElement;
}

/** Match `node` or a descendant against CSS selectors; skip illegal ones (M-86). */
export function matchSelectorAgainstNode(node: Element, selectors: string[]): Element | null {
  for (const sel of selectors) {
    if (!sel) continue;
    try {
      if (node.matches(sel)) return node;
    } catch {
      continue;
    }
    try {
      const child = node.querySelector(sel);
      if (child) return child;
    } catch {
      continue;
    }
  }
  return null;
}

/** `querySelectorAll` per selector, ignoring SyntaxError from bad CSS (M-86). */
export function queryAllSafeSelectors(root: ParentNode, selectors: string[]): Element[] {
  const out: Element[] = [];
  const seen = new Set<Element>();
  for (const sel of selectors) {
    if (!sel) continue;
    let found: Element[] = [];
    try {
      found = Array.from(root.querySelectorAll(sel));
    } catch {
      continue;
    }
    for (const el of found) {
      if (seen.has(el)) continue;
      seen.add(el);
      out.push(el);
    }
  }
  return out;
}

const SUB_CSS = `
:host { all: initial; }
:host([popover]) {
  position: fixed; inset: 0; margin: 0; padding: 0; border: 0;
  width: 0; height: 0; background: transparent; overflow: visible; pointer-events: none;
}
.wt-sub-box {
  position: fixed; z-index: 2147483646; pointer-events: none;
  display: flex; flex-direction: column; align-items: center;
  font-family: system-ui, -apple-system, sans-serif;
  text-align: center; max-width: 86vw;
}
.wt-sub-pos-top { align-items: center; }
.wt-sub-pos-bottom { align-items: center; }
.wt-sub-row { pointer-events: auto; padding: 2px 10px; border-radius: 4px; background: rgba(0,0,0,.62); color: #fff; line-height: 1.45; white-space: pre-wrap; word-break: break-word; }
.wt-sub-src { font-size: .82em; color: #d8dbe4; }
.wt-sub-dst { font-size: 1em; }
/* Keep the controls contiguous so the pointer can travel from either row to
   the button without crossing a gap. Only the rows and visible button hit-test. */
.wt-sub-mark {
  pointer-events: none; opacity: 0;
  border: 1px solid rgba(255,255,255,.45); background: rgba(0,0,0,.55);
  color: #fff; border-radius: 4px; font-size: 11px; padding: 0 8px; cursor: pointer;
}
.wt-sub-box:hover .wt-sub-mark, .wt-sub-mark:focus-visible { pointer-events: auto; opacity: 1; }
.wt-sub-mark:focus-visible { outline: 2px solid white; outline-offset: 1px; }
.wt-sub-mark:disabled { opacity: 1; }
`;

interface CueHost {
  host: HTMLElement;
  box: HTMLElement;
}

class VideoSubtitleController {
  private selected: { track: TextTrack; mode: TextTrackMode } | null = null;
  private fullscreenTrack: HTMLTrackElement | null = null;
  private showingOriginal = false;
  private timer: number | null = null;
  private scheduler = new CueScheduler();
  private cueHost: CueHost | null = null;
  private lastRendered: string | null = null;
  private style: SubtitleStyleConfig = { ...DEFAULT_SUBTITLE_STYLE };
  private memoryCues: CueLike[] = [];
  private memoryFailureLabel = '翻译失败';
  private fetchEpoch = 0;

  constructor(
    private readonly media: HTMLMediaElement,
    private readonly checkSource: () => void,
  ) {}

  resetTranslations(): void {
    if (!this.selected) return;
    this.fetchEpoch++;
    this.scheduler.reset();
    this.lastRendered = null;
    this.render(null, null);
    this.tick();
  }

  get hasTracks(): boolean {
    return this.subtitleTracks().length > 0;
  }

  get cueCount(): number {
    return this.memoryCues.length;
  }

  cuesSnapshot(): CueLike[] {
    return this.memoryCues.map((c) => ({ ...c }));
  }

  private subtitleTracks(): TextTrack[] {
    if (!(this.media instanceof HTMLVideoElement)) return [];
    return Array.from(this.media.textTracks ?? []).filter(
      (t) => (t.kind === 'subtitles' || t.kind === 'captions') && t !== this.fullscreenTrack?.track,
    );
  }

  setMemoryCues(cues: CueLike[]): void {
    this.memoryCues = mergeMemoryCues(this.memoryCues, cues);
    this.memoryFailureLabel = this.memoryCues.some(cue => cue.translation?.trim()) ? '部分字幕翻译失败' : '翻译失败';
    this.lastRendered = null;
    this.ensureLayer();
    if (this.timer === null) this.timer = window.setInterval(this.tick, 250);
    this.tick();
  }

  private collectCues(): CueLike[] {
    if (this.memoryCues.length > 0) return this.memoryCues;
    const out: CueLike[] = [];
    const cues = this.selected?.track.cues;
    if (cues) {
      for (let i = 0; i < cues.length; i++) {
        const cue = cues[i];
        out.push({ startTime: cue.startTime, endTime: cue.endTime, text: (cue as VTTCue).text });
      }
    }
    return out;
  }

  exportCues(): CueLike[] {
    return this.memoryCues.length ? this.cuesSnapshot()
      : translatedIntervals(this.collectCues(), text => this.scheduler.cachedTranslation(text));
  }

  setStyles(style: SubtitleStyleConfig): void {
    this.style = { ...style };
    this.lastRendered = null; // force re-render
    this.tick();
  }

  takeover(): void {
    if (this.selected) return;
    const tracks = this.subtitleTracks();
    const track = tracks.find(t => t.mode === 'showing') ?? tracks.find(t => t.mode === 'hidden') ?? tracks[0];
    if (!track) return;
    this.select(track);
    this.media.textTracks.addEventListener('change', this.onTrackChange);
    this.ensureLayer();
    this.timer = window.setInterval(this.tick, 250);
    this.tick();
  }

  private select(track: TextTrack): void {
    this.selected?.track.removeEventListener('cuechange', this.onCueChange);
    this.selected = { track, mode: track.mode };
    track.addEventListener('cuechange', this.onCueChange);
    track.mode = this.showingOriginal ? 'showing' : 'hidden';
    this.fetchEpoch++;
    this.scheduler.reset();
    this.lastRendered = null;
    this.render(null, null);
  }

  private onTrackChange = (): void => {
    if (!this.selected) return;
    const tracks = this.subtitleTracks();
    const next = tracks.find(t => t.mode === 'showing');
    if (next && next === this.selected.track) {
      // Chromium can re-show the selected track while entering/leaving native fullscreen.
      if (!this.showingOriginal) next.mode = 'hidden';
      return;
    }
    if (next) {
      if (this.selected.track.mode === 'hidden') this.selected.track.mode = 'disabled';
      this.select(next);
      this.tick();
    } else if (this.selected.track.mode === 'disabled' || !tracks.includes(this.selected.track)) {
      this.selected.mode = 'disabled';
      this.restore();
    }
  };

  restore(): void {
    this.fetchEpoch += 1;
    if (this.timer !== null) {
      window.clearInterval(this.timer);
      this.timer = null;
    }
    if (this.selected) {
      this.media.textTracks.removeEventListener('change', this.onTrackChange);
      const { track, mode } = this.selected;
      track.removeEventListener('cuechange', this.onCueChange);
      track.mode = mode;
    }
    this.selected = null;
    this.removeFullscreenTrack();
    this.showingOriginal = false;
    this.memoryCues = [];
    this.cueHost?.host.remove();
    this.cueHost = null;
    this.scheduler.reset();
    this.lastRendered = null;
  }

  get active(): boolean {
    return this.selected !== null || this.memoryCues.length > 0;
  }

  private onCueChange = (): void => {
    this.tick();
  };

  private ensureLayer(): void {
    if (this.cueHost) return;
    const host = document.createElement('div');
    host.className = 'wt-subtitle-host';
    const shadow = host.attachShadow({ mode: 'open' });
    const style = document.createElement('style');
    style.textContent = SUB_CSS;
    const box = document.createElement('div');
    box.className = 'wt-sub-box';
    shadow.append(style, box);
    document.documentElement.appendChild(host);
    this.cueHost = { host, box };
  }

  syncPresentation(): void {
    if (!this.cueHost) return;
    const { host } = this.cueHost;
    const fullscreen = subtitleLayerParent();
    const videoFullscreen = fullscreen instanceof HTMLVideoElement;
    const ownsFullscreenVideo = videoFullscreen && fullscreen === this.media;
    const pip = document.pictureInPictureElement === this.media;
    const supportsPopover = typeof host.showPopover === 'function';
    const parent = videoFullscreen ? document.documentElement : fullscreen;
    // Keep native captions in the video compositor. Memory cues have no
    // original track, so use the top layer when available, then a temporary
    // text track for older browsers or a separate picture-in-picture window.
    const needsTrack = pip ? !this.selected : ownsFullscreenVideo && (!!this.selected || !supportsPopover);
    if (needsTrack) this.ensureFullscreenTrack();
    else this.removeFullscreenTrack();

    const popover = ownsFullscreenVideo && !pip && !this.fullscreenTrack && supportsPopover;
    this.showingOriginal = !!this.selected && (pip || (ownsFullscreenVideo && !this.fullscreenTrack && !popover));
    if (this.selected) this.selected.track.mode = this.showingOriginal ? 'showing' : 'hidden';

    if (host.parentElement !== parent) parent.appendChild(host);
    host.style.display = pip || this.fullscreenTrack || this.showingOriginal || !fullscreen.contains(this.media)
      ? 'none' : '';
    if (popover) {
      // A video is a replaced element. Use the top layer to paint above it.
      host.setAttribute('popover', 'manual');
      if (!host.matches(':popover-open')) host.showPopover();
    } else if (host.hasAttribute('popover')) {
      if (host.matches(':popover-open')) host.hidePopover();
      host.removeAttribute('popover');
    }

    this.positionLayer();
  }

  private ensureFullscreenTrack(): void {
    if (this.fullscreenTrack || typeof VTTCue !== 'function') return;
    const element = document.createElement('track');
    element.kind = 'captions';
    element.label = 'PolyPage';
    if (typeof element.track?.addCue !== 'function') return;
    this.fullscreenTrack = element;
    this.media.append(element);
    element.track.mode = 'showing';
    if (!element.track.cues) {
      this.removeFullscreenTrack();
      return;
    }
    this.lastRendered = null;
    this.tick();
  }

  private removeFullscreenTrack(): void {
    if (!this.fullscreenTrack) return;
    this.fullscreenTrack.track.mode = 'disabled';
    this.fullscreenTrack.remove();
    this.fullscreenTrack = null;
  }

  /** Position the fixed layer over the video's bottom area. */
  private positionLayer(): void {
    if (!this.cueHost) return;
    const rect = this.media.getBoundingClientRect();
    this.cueHost.box.style.display = '';
    this.cueHost.box.style.bottom = '';
    if (rect.width < 8 && rect.height < 8) {
      this.cueHost.box.style.left = '8%';
      this.cueHost.box.style.width = '84%';
      this.cueHost.box.style.top = '';
      this.cueHost.box.style.bottom = '8%';
      this.cueHost.box.style.fontSize = `${((16 * this.style.fontSizePct) / 100).toFixed(1)}px`;
    } else {
      const height = Math.max(rect.height, 40);
      const baseFont = Math.max(13, Math.min(24, height * 0.045));
      this.cueHost.box.style.fontSize = `${((baseFont * this.style.fontSizePct) / 100).toFixed(1)}px`;
      this.cueHost.box.style.left = `${Math.round(rect.left)}px`;
      this.cueHost.box.style.width = `${Math.round(Math.max(rect.width, 160))}px`;
      const ratio = cueVerticalRatio(this.style.position);
      this.cueHost.box.style.top = `${Math.round(rect.top + height * ratio)}px`;
    }
    this.cueHost.box.classList.remove('wt-sub-pos-top', 'wt-sub-pos-bottom');
    this.cueHost.box.classList.add(cuePositionClass(this.style.position));
  }

  private tick = (): void => {
    if (this.memoryCues.length) this.checkSource();
    if (!this.active) return;
    this.positionLayer();
    const cues = this.collectCues();
    const time = this.media.currentTime;
    if (this.memoryCues.length > 0) {
      const active = cues.filter((cue) => time >= cue.startTime && time < cue.endTime);
      if (active.length === 0) {
        if (this.cueHost?.box.childElementCount || this.fullscreenTrack?.track.cues?.length) {
          this.render(null, null);
          this.lastRendered = null;
        }
        return;
      }
      const source = active.map((cue) => stripVttTags(cue.text) || cue.text).filter(Boolean).join('\n');
      const failed = active.some(cue => !!cue.translationError);
      const translation = failed || active.some(cue => cue.translation?.trim())
        ? active.map(cue => cue.translationError ? this.memoryFailureLabel + '：' + cue.translationError : cue.translation?.trim() || '…').join('\n')
        : null;
      const renderKey = `memory|${source}|${translation ?? ''}`;
      if (this.lastRendered !== renderKey) {
        this.render(source || null, translation, failed);
        this.lastRendered = renderKey;
      }
      return;
    }
    const decision = this.scheduler.decide(cues, time);
    if (decision.kind === 'none') {
      // Keep last frame only while a fetch is in flight; otherwise clear.
      if (this.cueHost?.box.childElementCount || this.fullscreenTrack?.track.cues?.length) {
        this.render(null, null);
        this.lastRendered = null;
      }
      return;
    }
    if (decision.kind === 'fetch') {
      this.render(decision.text, null);
      void this.fetchTranslation(decision.text);
      return;
    }
    if (this.lastRendered !== `${decision.text}|${decision.translation ?? ''}` ||
        (this.fullscreenTrack && !this.fullscreenTrack.track.cues?.length)) {
      this.render(decision.text, decision.translation);
      this.lastRendered = `${decision.text}|${decision.translation ?? ''}`;
    }
  };

  private async fetchTranslation(text: string): Promise<void> {
    const started = this.fetchEpoch;
    try {
      const res = await sendRuntime({ type: 'translate-cue', text, domain: location.hostname });
      if (!shouldCommitCueFetch(started, this.fetchEpoch, this.active)) return;
      if (res?.ok && res.translated !== undefined) {
        this.scheduler.resolve(text, res.translated);
      } else {
        this.scheduler.resolve(text, null);
      }
    } catch {
      if (!shouldCommitCueFetch(started, this.fetchEpoch, this.active)) return;
      this.scheduler.resolve(text, null);
    }
    if (this.active) {
      this.lastRendered = null;
      this.tick();
    }
  }

  private render(source: string | null, translation: string | null, failed = false): void {
    const lines = cueLineOrder(failed ? 'both' : this.style.bilingual, this.style.swapSrcDst);
    if (!this.cueHost) return;
    const box = this.cueHost.box;
    box.innerHTML = '';
    const native = this.fullscreenTrack?.track;
    if (native) {
      for (const cue of Array.from(native.cues ?? [])) native.removeCue(cue);
      if (source) {
        const text = lines
          .map(kind => kind === 'src' ? source : translation ?? '…').join('\n');
        native.addCue(new VTTCue(0, Number.isFinite(this.media.duration) ? Math.max(1, this.media.duration) : 1e8, text));
      }
    }
    if (source === null) {
      return;
    }
    for (const kind of lines) {
      const row = document.createElement('div');
      row.className = `wt-sub-row wt-sub-${kind}`;
      row.style.background = this.style.background;
      row.textContent = kind === 'src' ? source : (translation ?? '…');
      box.appendChild(row);
    }
    if (!failed && translation !== null) {
      const mark = document.createElement('button');
      mark.type = 'button';
      mark.className = 'wt-sub-mark';
      mark.textContent = '标记坏句';
      mark.addEventListener('click', (e) => {
        e.stopPropagation();
        if (mark.disabled) return;
        mark.disabled = true;
        void sendRuntime({
          type: 'mark-feedback',
          source,
          translation,
          pageUrl: location.href,
          where: 'subtitle',
        }).then(res => {
          if (!res?.ok) throw new Error('保存失败');
          mark.textContent = '已标记';
        }).catch(() => {
          mark.disabled = false;
          mark.textContent = '保存失败，重试';
        });
      });
      box.appendChild(mark);
    }
  }
}

/* ------------------------------ manager + wiring ------------------------------ */

export class SubtitleManager {
  private controllers = new Map<HTMLMediaElement, VideoSubtitleController>();
  private activeVideo: HTMLVideoElement | null = null;
  private lastActive: HTMLMediaElement | null = null;
  private contextTarget?: { media: HTMLMediaElement; src: string };
  private revision?: string;
  private clock = { start: 0, rate: 1 };
  interaction?: number;
  translationStatus?: TranslationStageStatus | 'pending';
  translationError?: string;

  constructor(private readonly onSourceLost?: () => void) {}
  private clickedMedia: HTMLMediaElement | null = null;
  /** Media that started the current ASR capture; partials must not re-pick. */
  private asrTarget: HTMLMediaElement | null = null;
  private asrSource = '';
  private detachObserver?: MutationObserver;
  private replayRange?: { start: number; end: number };
  private style: SubtitleStyleConfig = { ...DEFAULT_SUBTITLE_STYLE };
  private domCaptions: DomCaptionSession | null = null;
  private selectorsEnabled = false;
  private domPlayer: { video: HTMLVideoElement; src: string } | null = null;
  private selectors: string[] = [];
  private wired = false;
  private pipWired = new Set<HTMLVideoElement>();

  /** Test seam (M-61). */
  get controllerCount(): number {
    return this.controllers.size;
  }

  /** Test seam (M-61). */
  get interactionWired(): boolean {
    return this.wired;
  }

  private onVideoMouseEnter = (e: Event): void => {
    if (e.target instanceof HTMLVideoElement) this.activeVideo = e.target;
  };

  private remember(media: HTMLMediaElement): void {
    this.interaction = Date.now();
    if (this.controllers.get(media)?.active || media === this.domTarget) this.lastActive = media;
  }

  private onContext = (e: Event): void => {
    this.contextTarget = e.isTrusted && e.target instanceof HTMLMediaElement
      ? { media:e.target, src:e.target.currentSrc || e.target.src } : undefined;
  };

  takeContextTarget(src: string): HTMLMediaElement | null {
    const target = this.contextTarget;
    this.contextTarget = undefined;
    if (!target?.media.isConnected || (target.media.currentSrc || target.media.src) !== target.src ||
        (src && target.src !== src)) return null;
    return target.media;
  }

  private onVideoClick = (e: Event): void => {
    if (e.type === 'focusin' && navigator.userActivation?.isActive === false) return;
    if (e.target instanceof HTMLMediaElement) {
      this.clickedMedia = e.target;
      this.remember(e.target);
    }
    if (e.target instanceof HTMLVideoElement) this.activeVideo = e.target;
  };

  private onFullscreenChange = (): void => {
    this.syncPresentation();
  };

  private onPipChange = (): void => {
    this.syncPresentation();
  };

  setTranslationRevision(revision?: string): void {
    if (this.revision === revision) return;
    this.revision = revision;
    for (const controller of this.controllers.values()) controller.resetTranslations();
    if (this.domCaptions) {
      const target = this.domTarget;
      this.restoreSelectors();
      if (target) this.startSelectors(target);
    }
  }

  configure(style: SubtitleStyleConfig): void {
    this.style = { ...style };
    for (const controller of this.controllers.values()) {
      controller.setStyles(style);
    }
  }

  wireInteraction(): void {
    if (this.wired) return;
    this.wired = true;
    document.addEventListener('contextmenu', this.onContext, true);
    document.addEventListener('mouseenter', this.onVideoMouseEnter, true);
    // Native playback controls can consume click before it reaches the media.
    document.addEventListener('pointerdown', this.onVideoClick, true);
    document.addEventListener('focusin', this.onVideoClick, true);
    document.addEventListener('click', this.onVideoClick, true);
    document.addEventListener('fullscreenchange', this.onFullscreenChange);
  }

  private unwireInteraction(): void {
    if (!this.wired) return;
    this.contextTarget = undefined;
    document.removeEventListener('contextmenu', this.onContext, true);
    document.removeEventListener('mouseenter', this.onVideoMouseEnter, true);
    document.removeEventListener('pointerdown', this.onVideoClick, true);
    document.removeEventListener('focusin', this.onVideoClick, true);
    document.removeEventListener('click', this.onVideoClick, true);
    document.removeEventListener('fullscreenchange', this.onFullscreenChange);
    this.wired = false;
  }

  syncPresentation(): void {
    this.wireInteraction();
    this.pruneDetached();
    for (const [video, controller] of this.controllers) {
      controller.syncPresentation();
      if (video instanceof HTMLVideoElement && controller.active && !this.pipWired.has(video)) {
        this.pipWired.add(video);
        video.addEventListener('enterpictureinpicture', this.onPipChange);
        video.addEventListener('leavepictureinpicture', this.onPipChange);
      }
    }
  }

  private videos(): HTMLVideoElement[] {
    this.pruneDetached();
    return Array.from(document.querySelectorAll('video'));
  }

  private pruneDetached(): void {
    for (const [media, controller] of this.controllers) {
      if (media.isConnected) continue;
      controller.restore();
      this.controllers.delete(media);
      if (media instanceof HTMLVideoElement && this.pipWired.delete(media)) {
        media.removeEventListener('enterpictureinpicture', this.onPipChange);
        media.removeEventListener('leavepictureinpicture', this.onPipChange);
      }
    }
    if (!this.activeVideo?.isConnected) this.activeVideo = null;
    if (!this.clickedMedia?.isConnected) this.clickedMedia = null;
    if (!this.lastActive?.isConnected) this.lastActive = null;
    if (this.domTarget && !this.domTarget.isConnected) this.restoreSelectors();
    this.checkSource();
  }

  private forgetSource = (): void => {
    this.closeAsr();
    this.onSourceLost?.();
  };

  private checkSource = (): void => {
    if (this.asrTarget && (!this.asrTarget.isConnected || this.asrTarget.currentSrc !== this.asrSource)) {
      this.forgetSource();
    }
  }

  private controllerFor(media: HTMLMediaElement): VideoSubtitleController {
    let controller = this.controllers.get(media);
    if (!controller) {
      controller = new VideoSubtitleController(media, this.checkSource);
      this.controllers.set(media, controller);
    }
    return controller;
  }

  /** Number of videos carrying subtitle/caption tracks. */
  subtitleVideoCount(): number {
    return this.videos().filter((v) => this.controllerFor(v).hasTracks).length + Number(this.hasDomCaptions());
  }

  captionlessMediaCount(): number {
    const dom = this.hasDomCaptions() ? this.domPlayer?.video : null;
    const videos = this.videos().filter((v) => v !== dom && !this.controllerFor(v).hasTracks).length;
    const audios = document.querySelectorAll('audio').length;
    return videos + audios;
  }

  asrActive(): boolean {
    this.pruneDetached();
    return [...this.controllers.values()].some((c) => c.cueCount > 0);
  }

  applyMemoryCues(media: HTMLMediaElement, cues: CueLike[]): void {
    const controller = this.controllerFor(media);
    controller.setStyles(this.style);
    controller.setMemoryCues(cues);
    this.syncPresentation();
  }

  pinAsrTarget(media: HTMLMediaElement): void {
    this.closeAsr();
    this.asrTarget = media;
    this.interaction = Date.now();
    this.lastActive = media;
    this.translationStatus = 'pending';
    // Capture and backend requests can be in flight before the first cue tick.
    this.detachObserver = new MutationObserver(this.checkSource);
    this.detachObserver.observe(document, {childList:true, subtree:true});
    media.addEventListener('emptied', this.forgetSource);
    media.addEventListener('loadedmetadata', this.checkSource);
    this.asrSource = media.currentSrc;
    this.replayRange = undefined;
  }

  closeAsr(): void {
    this.detachObserver?.disconnect();
    this.detachObserver = undefined;
    this.asrTarget?.removeEventListener('emptied', this.forgetSource);
    this.asrTarget?.removeEventListener('loadedmetadata', this.checkSource);
    this.translationStatus = undefined;
    this.translationError = undefined;
    this.clock = { start:0, rate:1 };
    if (this.asrTarget) this.controllers.get(this.asrTarget)?.restore();
    this.asrTarget = null;
    this.asrSource = '';
    this.replayRange = undefined;
  }

  setReplayWindow(start: number, duration: number): void {
    this.replayRange = { start, end: start + duration };
  }

  get asrWindow(): { start: number; end: number } | undefined {
    return this.asrTargetMedia() ? this.replayRange : undefined;
  }

  async replayAsr(): Promise<void> {
    const target = this.asrTargetMedia();
    if (!target || !this.replayRange) throw new Error('转写对应的媒体已失效，请重新转写');
    target.currentTime = this.replayRange.start;
    await target.play();
  }

  asrTargetMedia(): HTMLMediaElement | null {
    this.pruneDetached();
    return this.asrTarget;
  }

  setAsrClock(start: number, rate: number): void {
    this.clock = { start, rate };
  }

  applyAsrPartial(cues: CueLike[]): void {
    const media = this.asrTargetMedia();
    if (!media) return;
    const { start, rate } = this.clock;
    this.applyMemoryCues(media, cues.map(cue => ({
      ...cue,
      startTime: start + (cue.startTime - start) * rate,
      endTime: start + (cue.endTime - start) * rate,
    })));
  }

  memoryCueCount(media: HTMLMediaElement): number {
    return this.controllers.get(media)?.cueCount ?? 0;
  }

  memoryCuesOf(media: HTMLMediaElement): CueLike[] {
    return this.controllers.get(media)?.cuesSnapshot() ?? [];
  }

  mediaForTranscription(): HTMLMediaElement | null {
    this.pruneDetached();
    const media = document.querySelectorAll<HTMLMediaElement>('video,audio');
    return this.clickedMedia ?? this.activeVideo ?? (media.length === 1 ? media[0] : null);
  }

  pickCaptionlessMedia(media = this.mediaForTranscription()): HTMLMediaElement | null {
    if (!media || this.controllerFor(media).hasTracks) return null;
    return this.hasDomCaptions() && this.domPlayer?.video === media ? null : media;
  }

  state(): SubtitleState {
    const withTracks = this.videos().filter((v) => this.controllerFor(v).hasTracks);
    const dom = this.hasDomCaptions();
    if (this.domCaptions || withTracks.some((v) => this.controllerFor(v).active)) return 'on';
    return withTracks.length || dom ? 'off' : 'unavailable';
  }

  /** Toggle subtitles on the active (last-interacted) video (spec §7.1 item 6). */
  toggle(): SubtitleState {
    this.wireInteraction();
    const candidates = this.videos().filter((v) => this.controllerFor(v).hasTracks);
    const dom = this.hasDomCaptions() ? this.domPlayer?.video : undefined;
    const selected = this.clickedMedia instanceof HTMLVideoElement ? this.clickedMedia : this.activeVideo;
    const target = selected && (selected === dom || candidates.includes(selected)) ? selected
      : this.domTarget ?? candidates.find(v => this.controllerFor(v).active) ?? candidates[0] ?? dom;
    if (!target) return 'unavailable';
    this.interaction = Date.now();
    this.lastActive = target;
    if (target === dom || target === this.domTarget) {
      const closing = target === this.domTarget;
      this.restoreSelectors();
      if (!closing) this.startSelectors(target);
      return this.state();
    }
    const controller = this.controllerFor(target);
    if (controller.active) {
      controller.restore();
    } else {
      controller.setStyles(this.style);
      controller.takeover();
      this.syncPresentation();
    }
    return this.state();
  }

  restoreAll(): void {
    this.closeAsr();
    this.clickedMedia = null;
    this.lastActive = null;
    this.interaction = undefined;
    this.activeVideo = null;
    for (const controller of this.controllers.values()) controller.restore();
    for (const video of this.pipWired) {
      video.removeEventListener('enterpictureinpicture', this.onPipChange);
      video.removeEventListener('leavepictureinpicture', this.onPipChange);
    }
    this.controllers.clear();
    this.pipWired.clear();
    this.restoreSelectors();
    this.unwireInteraction();
  }

  /** Disabling caption translation must not remove an independent ASR session. */
  disableSubtitles(): void {
    this.restoreSelectors();
    this.selectorsEnabled = false;
    this.selectors = [];
    this.domPlayer = null;
    for (const [media, controller] of this.controllers) {
      if (media === this.asrTarget) continue;
      controller.restore();
      this.controllers.delete(media);
      if (media instanceof HTMLVideoElement && this.pipWired.delete(media)) {
        media.removeEventListener('enterpictureinpicture', this.onPipChange);
        media.removeEventListener('leavepictureinpicture', this.onPipChange);
      }
    }
  }

  /** Disable subtitle integration entirely until settings enable it again. */
  disable(): void {
    this.restoreAll();
    this.selectors = [];
    this.selectorsEnabled = false;
    this.domPlayer = null;
  }

  /* ------------------------- subtitleSelectors (P1) ------------------------- */

  applySelectors(selectors: string[]): void {
    if (this.selectorsEnabled && JSON.stringify(selectors) === JSON.stringify(this.selectors)) return;
    this.restoreSelectors();
    this.selectorsEnabled = true;
    this.domPlayer = null;
    this.selectors = selectors;
  }

  private domTarget: HTMLVideoElement | null = null;

  private readDomCaptions(pinned?: HTMLVideoElement): { media: HTMLVideoElement | null; nodes: Element[] } {
    const nodes = queryAllSafeSelectors(document, this.selectors).filter(el => {
      if (el.getClientRects().length === 0) return false;
      // YouTube reuses caption markup for its language-change notice and settings icon.
      return !el.closest('.caption-window.ytp-caption-window-top')
        ?.querySelector('.ytp-caption-segment svg .ytp-svg-shadow');
    });
    const groups = new Map<HTMLVideoElement, Element[]>();
    for (const node of nodes) {
      for (let parent = node.parentElement; parent; parent = parent.parentElement) {
        const videos = parent.querySelectorAll('video');
        if (!videos.length) continue;
        if (videos.length === 1 && !this.controllerFor(videos[0]).hasTracks) {
          const list = groups.get(videos[0]) ?? [];
          list.push(node);
          groups.set(videos[0], list);
        }
        break;
      }
    }
    if (pinned) return { media:pinned.isConnected ? pinned : null, nodes:groups.get(pinned) ?? [] };
    const previous = this.domPlayer;
    const selected = this.clickedMedia instanceof HTMLVideoElement ? this.clickedMedia : this.activeVideo;
    const current = selected && groups.has(selected) ? selected
      : [...groups.keys()].find(v => !v.paused) ?? groups.keys().next().value;
    if (current) this.domPlayer = { video: current, src: current.currentSrc };
    else if (previous && (!previous.video.isConnected || previous.video.currentSrc !== previous.src ||
             this.controllerFor(previous.video).hasTracks)) this.domPlayer = null;
    return { media: this.domPlayer?.video ?? null, nodes: current ? groups.get(current)! : [] };
  }

  private hasDomCaptions(): boolean {
    return this.selectors.length > 0 && !!this.readDomCaptions().media;
  }

  private startSelectors(video: HTMLVideoElement): void {
    this.domTarget = video;
    this.domCaptions = new DomCaptionSession(() => this.readDomCaptions(video));
  }

  restoreSelectors(): void {
    this.domCaptions?.close();
    this.domCaptions = null;
    this.domTarget = null;
  }

  private exportTarget(): HTMLMediaElement | undefined {
    this.pruneDetached();
    const selected = this.lastActive ?? this.clickedMedia ?? this.activeVideo;
    if (selected && (this.controllers.get(selected)?.active || selected === this.domTarget)) return selected;
    return [...this.controllers].find(([, controller]) => controller.active)?.[0] ?? this.domTarget ?? undefined;
  }

  get exportSource(): string | undefined {
    const target = this.exportTarget();
    if (!target) return;
    const number = Array.from(document.querySelectorAll<HTMLMediaElement>(target.localName)).indexOf(target) + 1;
    return (target instanceof HTMLVideoElement ? '视频 ' : '音频 ') + number;
  }

  exportSrt(): string {
    const target = this.exportTarget();
    const active = target === this.domTarget ? this.domCaptions : target && this.controllers.get(target);
    return bilingualSrt(active?.exportCues() ?? []);
  }

  get selectorList(): string[] {
    return this.selectors;
  }
}

/** Reject whole-file fetch fallback (M-11): it ignores the confirmed window. */
export function rejectWholeFileFallback(cause: unknown): { ok: false; error: string } {
  const detail = cause instanceof Error ? cause.message : String(cause);
  return {
    ok: false,
    error: `无法采集当前窗口（${detail}）。已拒绝下载整段文件，请改用可采集音轨的播放器。`,
  };
}

/** Always call sendResponse, including when the command promise rejects (M-11). */
export function settleTabResponse(
  work: Promise<unknown>,
  sendResponse: (value: unknown) => void,
): void {
  void work.then(sendResponse, (error) => {
    sendResponse({
      ok: false,
      error: error instanceof Error ? error.message : String(error),
    });
  });
}

export function isAbortError(error: unknown): boolean {
  return error instanceof Error && (error.name === 'AbortError' || error.message === '请求已取消');
}

export function abortError(): Error {
  const error = new Error('请求已取消');
  error.name = 'AbortError';
  return error;
}

/** Abortable delay used by capture so restore / pagehide can stop the window. */
export function delay(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.reject(abortError());
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = (): void => {
      clearTimeout(timer);
      reject(abortError());
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

/** In-flight ASR capture / round-trip (M-10). */
export class AsrSession {
  private controller: AbortController | null = null;
  private sequence = 0;
  requestId: string | null = null;

  get active(): boolean {
    return this.controller !== null && !this.controller.signal.aborted;
  }

  get inFlight(): boolean {
    return this.controller !== null;
  }

  get signal(): AbortSignal | undefined {
    return this.controller?.signal;
  }

  start(): { requestId: string; signal: AbortSignal } {
    this.abort();
    this.controller = new AbortController();
    this.requestId = `asr-${Date.now()}-${++this.sequence}-${Math.random().toString(36).slice(2)}`;
    return { requestId: this.requestId, signal: this.controller.signal };
  }

  abort(): string | null {
    const id = this.requestId;
    const previous = this.controller;
    this.controller = null;
    this.requestId = null;
    previous?.abort();
    return id;
  }

  finish(requestId: string): void {
    if (this.requestId !== requestId) return;
    this.controller = null;
    this.requestId = null;
  }
}

/** Hard cap after the user confirms a full-file capture (M-88). */
export const ASR_FULL_CONFIRM_CAP_SECONDS = 30 * 60;

export function fullCapturePrompt(
  maxSeconds: number,
  remaining: number,
  capSeconds = ASR_FULL_CONFIRM_CAP_SECONDS,
): string {
  const capMinutes = Math.round(capSeconds / 60);
  if (remaining > capSeconds) {
    return `当前剩余约 ${Math.round(remaining)} 秒；从当前位置最多 ${capMinutes} 分钟，末尾约 ${Math.round(remaining - capSeconds)} 秒将不会被覆盖。确定将这 ${capMinutes} 分钟上传到当前 Provider 或本地网关，取消则只转写 ${maxSeconds} 秒。`;
  }
  return `默认只转写 ${maxSeconds} 秒。整段约 ${Math.round(remaining)} 秒将上传到当前 Provider 或本地网关。确定转写整段，取消则只转写 ${maxSeconds} 秒。`;
}

export function resolveCaptureDuration(input: {
  mediaDuration: number;
  currentTime: number;
  maxSeconds: number;
  confirmFull: boolean;
  confirmFullNow: (remaining: number) => boolean;
  fullCapSeconds?: number;
}): { duration: number; ended?: boolean } {
  const maxSeconds = Math.max(1, input.maxSeconds);
  const cap = input.fullCapSeconds ?? ASR_FULL_CONFIRM_CAP_SECONDS;
  const known = Number.isFinite(input.mediaDuration) && input.mediaDuration > 0;
  if (!known) return { duration: maxSeconds };
  const remaining = Math.max(0, input.mediaDuration - (input.currentTime || 0));
  if (remaining === 0) return { duration: 0, ended: true };
  let duration = Math.min(maxSeconds, remaining);
  if (input.confirmFull && remaining > maxSeconds && input.confirmFullNow(remaining)) {
    duration = Math.min(remaining, cap);
  }
  return { duration };
}

/** Drop translate-cue results that arrive after restore (M-88). */
export function shouldCommitCueFetch(startedEpoch: number, currentEpoch: number, active: boolean): boolean {
  return active && startedEpoch === currentEpoch;
}

export async function captureMediaWindow(
  media: HTMLMediaElement,
  maxSeconds: number,
  signal?: AbortSignal,
  formats?: string[],
): Promise<{ mime: string; bytes: Uint8Array; start: number; duration: number; rate: number }> {
  if (signal?.aborted) throw abortError();
  const start = media.currentTime || 0;
  const resolved = resolveCaptureDuration({
    mediaDuration: media.duration,
    currentTime: start,
    maxSeconds,
    confirmFull: false,
    confirmFullNow: () => false,
  });
  if (resolved.ended || resolved.duration <= 0) {
    throw new Error('媒体已播放完毕');
  }
  const mime = pickRecorderMime(formats);
  if (formats && !mime) throw new Error(ASR_FORMAT_ERROR);
  // Keep both the uploaded time and the media interval within the consented window.
  const rate = media.playbackRate ?? 1;
  if (!Number.isFinite(rate) || rate <= 0) throw new Error('请恢复正常播放后重新转写');
  const seconds = Math.min(resolved.duration, resolved.duration / rate);
  const duration = seconds * rate;
  const streamFn = (
    media as HTMLMediaElement & { captureStream?: () => MediaStream; mozCaptureStream?: () => MediaStream }
  ).captureStream?.bind(media) ??
    (media as HTMLMediaElement & { mozCaptureStream?: () => MediaStream }).mozCaptureStream?.bind(media);
  if (!streamFn) {
    throw new Error('当前媒体无法 captureStream（可能受 DRM 保护或浏览器不支持）');
  }
  // After playback ends Chromium replaces its capture tracks on the next
  // play. A stream obtained before that restart can remain live but silent.
  const restarting = media.paused && media.played?.length > 0 && media.currentTime < media.played.end(media.played.length - 1);
  let stream: MediaStream | undefined;
  let recorder: MediaRecorder | undefined;
  let released = false;
  const release = (): void => {
    if (released) return;
    released = true;
    try {
      if (recorder && recorder.state !== 'inactive') recorder.stop();
    } finally {
      for (const track of stream?.getTracks() ?? []) track.stop();
    }
  };
  let cancel!: (reason: Error) => void;
  const interrupted = new Promise<never>((_, reject) => { cancel = reject; });
  const onAbort = (): void => {
    cancel(abortError());
    release();
  };
  signal?.addEventListener('abort', onAbort, { once: true });
  const changes = ['pause', 'seeking', 'ratechange', 'emptied'];
  const onChange = (event: Event): void => {
    if (event.type === 'pause' && media.ended) return;
    if (event.type === 'ratechange' && media.playbackRate === rate) return;
    cancel(new Error('播放已暂停、跳转、变速或换源，请重新转写'));
    release();
  };
  for (const type of changes) media.addEventListener?.(type, onChange);
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    if (restarting) {
      await Promise.race([media.play(), interrupted]);
      if (signal?.aborted) throw abortError();
    }
    stream = streamFn();
    const audioTracks = stream.getAudioTracks();
    if (audioTracks.length === 0) throw new Error('媒体没有可采集的音轨');
    const audioOnly = new MediaStream(audioTracks);
    recorder = mime ? new MediaRecorder(audioOnly, { mimeType: mime }) : new MediaRecorder(audioOnly);
    const chunks: Blob[] = [];
    recorder.ondataavailable = (ev) => {
      if (ev.data && ev.data.size > 0) chunks.push(ev.data);
    };
    const stopped = new Promise<void>(resolve => { recorder!.onstop = () => resolve(); });
    recorder.onerror = () => cancel(new Error('MediaRecorder 失败'));
    recorder.start(250);
    if (media.paused && !restarting) {
      await Promise.race([media.play(), interrupted]);
    }
    const elapsed = new Promise<void>(resolve => { timer = setTimeout(resolve, seconds * 1000); });
    await Promise.race([elapsed, stopped, interrupted]);
    if (signal?.aborted) throw abortError();
    if (recorder.state !== 'inactive') {
      // Force a final dataavailable turn before stop on Chromium's headless
      // MediaRecorder, where a short captured audio-only stream can otherwise
      // deliver only the stop event.
      recorder.requestData();
      recorder.stop();
    }
    await Promise.race([stopped, interrupted]);
    const blob = new Blob(chunks, { type: recorder.mimeType || mime || 'audio/webm' });
    if (!blob.size) throw new Error('未录到音频，请确认播放器正在播放并重试');
    const bytes = new Uint8Array(await blob.arrayBuffer());
    if (signal?.aborted) throw abortError();
    return { mime: blob.type || 'audio/webm', bytes, start, duration, rate };
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', onAbort);
    for (const type of changes) media.removeEventListener?.(type, onChange);
    release();
  }
}

function pickRecorderMime(formats?: string[]): string {
  const candidates = ['audio/webm;codecs=opus', 'audio/webm', 'audio/mp4'];
  for (const type of candidates) {
    if (acceptsAudio(type, formats) && typeof MediaRecorder !== 'undefined' && MediaRecorder.isTypeSupported(type)) return type;
  }
  return '';
}
