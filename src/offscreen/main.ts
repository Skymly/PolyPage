/**
 * Offscreen document that can new Worker (M-02). The service worker forwards
 * tesseract-recognize here because Chrome MV3 service workers cannot construct Worker.
 */
import { runVendoredCreateWorker } from '../ocr/tesseract';

interface QueuedRecognize {
  requestId: string;
  dataUrl: string;
  langs: string[];
  controller: AbortController;
  sendResponse: (response: unknown) => void;
}

const requests = new Map<string, QueuedRecognize>();
const queue: QueuedRecognize[] = [];
let draining = false;

async function drainQueue(): Promise<void> {
  if (draining) return;
  draining = true;
  try {
    while (queue.length > 0) {
      const task = queue.shift()!;
      if (task.controller.signal.aborted) {
        task.sendResponse({ ok: false, error: '已取消' });
        if (requests.get(task.requestId) === task) requests.delete(task.requestId);
        continue;
      }
      try {
        const raw = await runVendoredCreateWorker(
          { dataUrl: task.dataUrl, langs: task.langs },
          task.controller.signal,
        );
        task.sendResponse({ ok: true, text: raw.text, lines: raw.lines });
      } catch (e) {
        task.sendResponse({ ok: false, error: e instanceof Error ? e.message : String(e) });
      } finally {
        if (requests.get(task.requestId) === task) requests.delete(task.requestId);
      }
    }
  } finally {
    draining = false;
    if (queue.length > 0) void drainQueue();
  }
}

chrome.runtime.onMessage.addListener((message: unknown, _sender, sendResponse) => {
  if (!message || typeof message !== 'object') return;
  const msg = message as { type?: string; requestId?: string; dataUrl?: string; langs?: unknown };
  if (msg.type === 'tesseract-abort') {
    const requestId = typeof msg.requestId === 'string' ? msg.requestId : '';
    if (requestId) requests.get(requestId)?.controller.abort();
    return;
  }
  if (msg.type !== 'tesseract-recognize') return;
  const requestId = typeof msg.requestId === 'string' ? msg.requestId : '';
  if (!requestId) {
    sendResponse({ ok: false, error: '缺少 OCR 请求标识' });
    return;
  }
  const dataUrl = typeof msg.dataUrl === 'string' ? msg.dataUrl : '';
  const langs = Array.isArray(msg.langs) ? msg.langs.filter((l): l is string => typeof l === 'string') : [];
  requests.get(requestId)?.controller.abort();
  const task: QueuedRecognize = {
    requestId,
    dataUrl,
    langs,
    controller: new AbortController(),
    sendResponse,
  };
  requests.set(requestId, task);
  queue.push(task);
  void drainQueue();
  return true;
});
