/**
 * Subtitle style field application (spec 4.0 §7.3, §12.1):
 * swapSrcDst row order, position class, background on cue rows.
 */
// @vitest-environment happy-dom
import { describe, expect, it } from 'vitest';
import { SubtitleManager } from '../src/content/media';
import {
  cueLineOrder,
  cuePositionClass,
  cueVerticalRatio,
} from '../src/content/subtitleStyle';

describe('cueLineOrder', () => {
  it('places source above translation by default', () => {
    expect(cueLineOrder('both', false)).toEqual(['src', 'dst']);
  });

  it('places translation above source when swapSrcDst is true', () => {
    expect(cueLineOrder('both', true)).toEqual(['dst', 'src']);
  });

  it('keeps single-line bilingual modes independent of swap', () => {
    expect(cueLineOrder('src', false)).toEqual(['src']);
    expect(cueLineOrder('src', true)).toEqual(['src']);
    expect(cueLineOrder('dst', false)).toEqual(['dst']);
    expect(cueLineOrder('dst', true)).toEqual(['dst']);
  });
});

describe('cue vertical position', () => {
  it('uses the top band for position=top and the bottom band otherwise', () => {
    expect(cueVerticalRatio('top')).toBe(0.08);
    expect(cueVerticalRatio('bottom')).toBe(0.82);
    expect(cuePositionClass('top')).toBe('wt-sub-pos-top');
    expect(cuePositionClass('bottom')).toBe('wt-sub-pos-bottom');
  });
});

describe('cue row DOM', () => {
  it('applies swap order, position class and background to rows', () => {
    const manager = new SubtitleManager();
    const video = document.createElement('video');
    document.body.append(video);
    video.getBoundingClientRect = () => new DOMRect(0, 10, 640, 400);
    const background = 'rgba(12,34,56,.8)';
    try {
      manager.configure({ background, position: 'top', swapSrcDst: true, bilingual: 'both', fontSizePct: 150 });
      manager.applyMemoryCues(video, [{ startTime: 0, endTime: 3, text: 'Hello', translation: '你好' }]);
      const box = document.querySelector('.wt-subtitle-host')!.shadowRoot!.querySelector<HTMLElement>('.wt-sub-box')!;
      const rows = [...box.querySelectorAll<HTMLElement>('.wt-sub-row')];
      expect(box.classList.contains('wt-sub-pos-top')).toBe(true);
      expect(box.style.top).toBe('42px');
      expect(parseFloat(box.style.fontSize)).toBe(27);
      expect(rows.map((el) => el.className)).toEqual(['wt-sub-row wt-sub-dst', 'wt-sub-row wt-sub-src']);
      expect(rows[0].textContent).toBe('你好');
      expect(rows[1].textContent).toBe('Hello');
      for (const row of rows) expect(row.style.background.replace(/\s/g, '')).toBe('rgba(12,34,56,.8)');
      manager.configure({ background: 'black', position: 'bottom', swapSrcDst: false, bilingual: 'both', fontSizePct: 100 });
      expect(box.style.top).toBe('338px');
      expect(parseFloat(box.style.fontSize)).toBe(18);
      expect([...box.querySelectorAll('.wt-sub-row')].map(row => row.textContent)).toEqual(['Hello', '你好']);
      expect(box.querySelector<HTMLElement>('.wt-sub-row')!.style.background).toBe('black');
    } finally {
      manager.restoreAll();
      video.remove();
    }
  });
});
