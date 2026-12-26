/**
 * Internal node state for 网页翻译. Not part of the module interface.
 */
import type { NodeStatus } from '../shared/types';

export interface InlineSegmentState {
  key: string;
  text: string;
  dstEl: HTMLElement | null;
  srcEls?: HTMLElement[];
  status: NodeStatus;
  translated: string | null;
  error: string | null;
}

export interface NodeEntry {
  id: string;
  el: HTMLElement;
  originalText: string;
  textHash: string;
  /** Incremented whenever the live source is recycled to a new text version. */
  revision: number;
  originalNodes: ChildNode[] | null;
  /** The exact replacement we own. Other siblings may be live page edits. */
  renderedText?: { node: ChildNode; value: string };
  /** Bounded title and section actually sent for the current revision. */
  contextStamp?: string;
  /** Watcher on detached original nodes (translated mode, M-28). */
  originalWatcher: MutationObserver | null;
  translated: string | null;
  status: NodeStatus;
  error: string | null;
  bilingualEl: HTMLElement | null;
  inlineSegments: InlineSegmentState[] | null;
  inlineDegraded: boolean;
  visible: boolean;
}
