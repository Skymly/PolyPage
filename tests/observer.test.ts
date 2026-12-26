// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DomObserver } from '../src/content/observer';

describe('DomObserver shadow scan (M-83)', () => {
  it('observes the added host shadowRoot without a full-document rescan', () => {
    document.body.innerHTML = '';
    const observer = new DomObserver(() => {}, () => false);
    observer.start();
    const host = document.createElement('div');
    const shadow = host.attachShadow({ mode: 'open' });
    shadow.innerHTML = '<p>shadow paragraph text</p>';
    observer.scanForShadowRoots(host);
    expect(observer.isObserving(shadow)).toBe(true);
    observer.stop();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('reports character changes and removed page nodes after debounce', async () => {
    vi.useFakeTimers();
    document.body.innerHTML = '<p id="p">Initial visible paragraph text.</p>';
    let changes = 0;
    const observer = new DomObserver(() => {
      changes++;
    }, () => false);
    observer.start();

    document.getElementById('p')!.firstChild!.nodeValue = 'Changed visible paragraph text.';
    await Promise.resolve();
    vi.advanceTimersByTime(800);
    expect(changes).toBe(1);

    document.getElementById('p')!.remove();
    await Promise.resolve();
    vi.advanceTimersByTime(800);
    expect(changes).toBe(2);
    observer.stop();
  });

  it('ignores detached text removed during a translation block repaint', async () => {
    vi.useFakeTimers();
    document.body.innerHTML = '<div class="wt-bilingual-block">old</div>';
    const block = document.body.firstElementChild!;
    const changed = vi.fn();
    const observer = new DomObserver(changed, node => block.contains(node));
    observer.start();
    try {
      block.textContent = 'new';
      await Promise.resolve();
      vi.advanceTimersByTime(800);
      expect(changed).not.toHaveBeenCalled();
    } finally { observer.stop(); }
  });

  it('observes nested shadow roots and every host added in one mutation batch', async () => {
    document.body.innerHTML = '';
    const observer = new DomObserver(() => {}, () => false);
    observer.start();
    const outer = document.createElement('div');
    const outerShadow = outer.attachShadow({ mode: 'open' });
    const inner = document.createElement('div');
    const innerShadow = inner.attachShadow({ mode: 'open' });
    outerShadow.appendChild(inner);
    document.body.appendChild(outer);
    await Promise.resolve();
    expect(observer.isObserving(outerShadow)).toBe(true);
    expect(observer.isObserving(innerShadow)).toBe(true);

    const hostA = document.createElement('div');
    const hostB = document.createElement('div');
    hostA.attachShadow({ mode: 'open' });
    hostB.attachShadow({ mode: 'open' });
    outerShadow.append(hostA, hostB);
    await Promise.resolve();
    expect(observer.isObserving(hostA.shadowRoot!)).toBe(true);
    expect(observer.isObserving(hostB.shadowRoot!)).toBe(true);
    document.body.append(outer);
    await Promise.resolve();
    expect(observer.isObserving(innerShadow)).toBe(true);
    outer.remove();
    await Promise.resolve();
    expect(observer.isObserving(innerShadow)).toBe(false);
    expect(observer.isObserving(hostB.shadowRoot!)).toBe(false);
    observer.stop();
    expect(observer.isObserving(document.body)).toBe(false);
  });

  it('stops observing shadow roots when their host is removed', async () => {
    document.body.innerHTML = '';
    const observer = new DomObserver(() => {}, () => false);
    observer.start();
    const host = document.createElement('div');
    const shadow = host.attachShadow({ mode: 'open' });
    document.body.appendChild(host);
    observer.scanForShadowRoots(host);
    expect(observer.isObserving(shadow)).toBe(true);
    host.remove();
    await Promise.resolve();
    expect(observer.isObserving(shadow)).toBe(false);
    observer.stop();
  });
});
