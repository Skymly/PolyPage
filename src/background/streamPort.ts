import { STREAM_PORT_NAME, type StreamPortInit, type StreamPortMessage } from '../messaging/messages';
import type { TranslationPipeline } from '../translation/pipeline';
import { translationIdentity } from './recoverInflight';

/** A port carries one request, zero or more deltas, then one terminal result per key. */
export function bindStreamPort(
  port: chrome.runtime.Port,
  pipeline: Pick<TranslationPipeline, 'translate'>,
  blacklisted: (sender: chrome.runtime.MessageSender) => Promise<boolean>,
): void {
  if (port.name !== STREAM_PORT_NAME) return;
  const controller = new AbortController();
  const cleanup = () => {
    port.onMessage.removeListener(start);
    port.onDisconnect.removeListener(disconnected);
  };
  const disconnected = () => {
    cleanup();
    controller.abort();
  };
  const post = (message: StreamPortMessage) => {
    if (controller.signal.aborted) return;
    try {
      port.postMessage(message);
    } catch {
      disconnected();
      port.disconnect();
    }
  };
  const run = async (init: StreamPortInit) => {
    const pending = new Set(init.items.map(item => item.key));
    try {
      if (port.sender && await blacklisted(port.sender)) {
        for (const key of pending) post({ type: 'error', key, kind: 'config', message: '当前网站已列入黑名单，翻译已停用' });
        return;
      }
      if (controller.signal.aborted) return;
      const identity = translationIdentity(undefined, port.sender?.tab?.id, port.sender?.frameId);
      const result = await pipeline.translate(init.items.map(({ key, text, cacheScope, documentContext }) => ({
        key, text, cacheScope, documentContext, ...identity, domain: init.domain, pageLanguage: init.pageLanguage,
      })), {
        immediate: true,
        signal: controller.signal,
        onDelta: (key, delta) => post({ type: 'delta', key, delta }),
      });
      for (const key of pending) {
        const text = result.results[key];
        if (text !== undefined) {
          const { actualProviderId, actualProviderName } = result;
          post({ type: 'done', key, text, actualProviderId, actualProviderName });
        } else {
          const error = result.errors[key];
          post({ type: 'error', key, kind: error?.kind ?? 'unknown', message: error?.message ?? '翻译失败' });
        }
        pending.delete(key);
      }
    } catch {
      for (const key of pending) post({ type: 'error', key, kind: 'unknown', message: '流式翻译失败，请检查设置并重试' });
    } finally {
      post({ type: 'finished' });
      cleanup();
    }
  };
  const start = (init: StreamPortInit) => {
    port.onMessage.removeListener(start);
    if (!Array.isArray(init?.items) || !init.items.every(item => typeof item?.key === 'string' && typeof item.text === 'string')) {
      disconnected();
      port.disconnect();
      return;
    }
    void run(init);
  };
  port.onDisconnect.addListener(disconnected);
  port.onMessage.addListener(start);
}
