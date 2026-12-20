/**
 * MutationObserver for dynamically added content (spec §10.2 item 8),
 * evolved for 2.0: shadow roots are observed too (spec 2.0 §6.1), and
 * characterData changes are surfaced so the translator can detect
 * recycled virtual-list nodes (spec 2.0 §6.3).
 */
const DEBOUNCE_MS = 800;

export class DomObserver {
  private observerByRoot = new Map<Node, MutationObserver>();
  private timer: number | null = null;

  constructor(
    private readonly onChange: () => void,
    private readonly isOwnNode: (node: Node) => boolean,
  ) {}

  start(): void {
    if (document.body) this.observeRoot(document.body);
  }

  /** Observe a root (document.body or a shadow root) exactly once. */
  observeRoot(root: Node): void {
    if (this.observerByRoot.has(root)) return;
    const mo = new MutationObserver((mutations) => {
      let meaningful = false;
      let removedHost = false;
      for (const m of mutations) {
        // Removed Text nodes have already lost their parent. The mutation
        // target still tells us whether a translation block was repainted.
        if (this.isOwnNode(m.target)) continue;
        if (m.type === 'childList') {
          for (const n of Array.from(m.addedNodes)) {
            if (this.isOwnNode(n)) continue;
            meaningful = true;
            if (n instanceof Element && n.isConnected) this.scanForShadowRoots(n);
          }
          for (const n of Array.from(m.removedNodes)) {
            if (this.isOwnNode(n)) continue;
            meaningful = true;
            if (n instanceof Element) removedHost = true;
          }
        } else if (m.type === 'characterData') {
          meaningful = true;
        }
      }
      // One pass also covers nested roots and keeps hosts reparented during
      // the same mutation batch under observation.
      if (removedHost) {
        for (const [observed, watcher] of this.observerByRoot) {
          if (observed instanceof ShadowRoot && !observed.host.isConnected) {
            watcher.disconnect();
            this.observerByRoot.delete(observed);
          }
        }
      }
      if (meaningful) this.schedule();
    });
    mo.observe(root, { childList: true, subtree: true, characterData: true });
    this.observerByRoot.set(root, mo);
    // Pick up shadow roots that already exist under this root.
    this.scanForShadowRoots(root);
  }

  /** Attach observers to any open shadow roots beneath a node. */
  scanForShadowRoots(node: Node): void {
    if (node instanceof Element && node.shadowRoot) this.observeRoot(node.shadowRoot);
    if (!(node instanceof Element) && !(node instanceof Document) && !(node instanceof ShadowRoot)) return;
    let elements: ArrayLike<Element> = [];
    try {
      elements = (node as Element | Document).querySelectorAll?.('*') ?? [];
    } catch {
      return;
    }
    for (const el of Array.from(elements)) {
      const shadow = (el as HTMLElement).shadowRoot;
      if (shadow) this.observeRoot(shadow);
    }
  }

  /** Whether this root is already observed (test seam). */
  isObserving(node: Node): boolean {
    return this.observerByRoot.has(node);
  }

  private schedule(): void {
    if (this.timer !== null) return;
    this.timer = window.setTimeout(() => {
      this.timer = null;
      this.onChange();
    }, DEBOUNCE_MS);
  }

  stop(): void {
    for (const mo of this.observerByRoot.values()) mo.disconnect();
    this.observerByRoot.clear();
    if (this.timer !== null) {
      clearTimeout(this.timer);
      this.timer = null;
    }
  }
}
