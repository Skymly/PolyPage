import type { RuntimeMessage } from '../messaging/messages';
import { isExtensionPageSender } from './privilegedSender';
import { sendTabCommand, sendViewerResume } from '../messaging/messages';
import type { FrameStateEntry, PageState } from '../shared/types';
import { IdbTaskStore, resumePayloadForTab, resumeRecordsByFrame, TaskTable } from '../storage/taskTable';
import { isExtensionViewerUrl, tabIdForTranslate } from './recoverInflight';

/** Resume task table (spec 3.0 §8.4). Falls back to in-memory when IndexedDB
 *  is unavailable (never blocks translation). */
const taskTable = new TaskTable(new IdbTaskStore());

export async function completeTasks(
  tabId: number | undefined,
  keys: string[],
  frameId: number | undefined,
  recordIds: string[],
): Promise<void> {
  if (tabId === undefined || !recordIds.length) return;
  try {
    await taskTable.markDone(tabId, keys, frameId ?? 0, recordIds);
  } catch {
    /* persistence is best-effort */
  }
}

export async function recordInflight(
  tabId: number | undefined,
  frameId: number | undefined,
  items: { key: string; text: string }[],
) {
  if (tabId === undefined || items.length === 0) return;
  try {
    let pageUrl: string | undefined;
    try {
      pageUrl = (await chrome.tabs.get(tabId)).url;
    } catch {
      /* tab gone */
    }
    return await taskTable.markInflight(tabId, frameId ?? 0, items, pageUrl);
  } catch {
    /* persistence is best-effort */
  }
}

const frameStates = new Map<number, Map<number, PageState>>();

export function recordFrameState(tabId: number | undefined, frameId: number | undefined, state: PageState): void {
  if (tabId === undefined) return;
  let frames = frameStates.get(tabId);
  if (!frames) {
    frames = new Map();
    frameStates.set(tabId, frames);
  }
  frames.set(frameId ?? 0, state);
}

export function registerTabCleanup(cancelTranslations: (tabId: number) => void): void {
  const clearTab = (tabId: number): void => {
    frameStates.delete(tabId);
    cancelTranslations(tabId);
    void taskTable.removeTab(tabId).catch(() => undefined);
  };
  chrome.tabs.onRemoved.addListener(clearTab);
  chrome.tabs.onUpdated.addListener((tabId, changeInfo) => {
    if (changeInfo.status === 'loading') clearTab(tabId);
  });
}

export async function handleGetFrameStates(tabId?: number): Promise<{ frames: FrameStateEntry[] }> {
  let target = tabId;
  if (target === undefined) {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    target = tab?.id;
  }
  if (target === undefined) return { frames: [] };
  const frames = frameStates.get(target);
  if (!frames) return { frames: [] };
  return {
    frames: [...frames.entries()]
      .sort((a, b) => a[0] - b[0])
      .map(([frameId, state]) => ({ frameId, state })),
  };
}

/**
 * SW startup recovery (spec 3.0 §8.4 item 2): scan persisted in-flight
 * records whose tabs are still alive and ask the content scripts to
 * re-submit them. Cache idempotency skips anything already done.
 */
export async function recoverInflightTasks(): Promise<void> {
  try {
    const inflight = await taskTable.listRecoverable();
    if (inflight.length === 0) return;
    const byTab = new Map<number, typeof inflight>();
    for (const rec of inflight) {
      if (rec.tabId < 0) continue;
      const list = byTab.get(rec.tabId) ?? [];
      list.push(rec);
      byTab.set(rec.tabId, list);
    }
    for (const [tabId, records] of byTab) {
      let tabExists = false;
      try {
        const tab = await chrome.tabs.get(tabId); // throws when the tab is gone
        tabExists = true;
        const currentRecords = records.filter(
          (record) => !record.pageUrl || !tab.url || record.pageUrl === tab.url,
        );
        const staleRecords = records.filter((record) => !currentRecords.includes(record));
        await taskTable.removeRecords(staleRecords);
        if (isExtensionViewerUrl(tab.url)) {
          const tasks = resumePayloadForTab(currentRecords, tab.url);
          if (tasks.length > 0) {
            const reply = await sendViewerResume(tabId, tasks);
            await taskTable.acknowledge(currentRecords, reply);
          }
        } else {
          const recordsByFrame = resumeRecordsByFrame(currentRecords, tab.url);
          for (const [frameId, frameRecords] of recordsByFrame) {
            const tasks = frameRecords.map((record) => ({
              key: record.taskKey,
              textHash: record.textHash,
            }));
            try {
              const response = await sendTabCommand(
                tabId,
                { type: 'wt:resume-inflight', tasks },
                { frameId },
              );
              await taskTable.acknowledge(frameRecords, response);
            } catch {
              /* Keep this frame's snapshot for a later recovery attempt. */
            }
          }
        }
      } catch {
        // Tab closed or receiver absent — keep records when the tab still exists.
      }
      if (!tabExists) await taskTable.removeTab(tabId);
    }
  } catch {
    /* IndexedDB unavailable; resume is best-effort */
  }
}

export async function viewerInflight(
  message: Extract<RuntimeMessage, { type: 'get-inflight' | 'ack-inflight' }>,
  sender: chrome.runtime.MessageSender,
  extensionOrigin: string,
) {
  const tabId = tabIdForTranslate(message.tabId, sender.tab?.id);
  const viewer = isExtensionPageSender(sender, extensionOrigin) &&
    new URL(sender.url!).pathname === '/viewer/pdf-viewer.html';
  const unavailable = message.type === 'get-inflight' ? { tasks: [] } : { ok: false };
  if (tabId === undefined || !viewer) return unavailable;
  let url: string | undefined;
  try {
    url = (await chrome.tabs.get(tabId)).url;
  } catch {
    return unavailable;
  }
  const mine = (await taskTable.listRecoverable()).filter(r =>
    r.tabId === tabId && r.frameId === 0 && (!r.pageUrl || r.pageUrl === url));
  if (message.type === 'ack-inflight') {
    await taskTable.acknowledge(mine, { ok: true, acceptedTasks: message.acceptedTasks }, true);
    return { ok: true };
  }
  return { tasks: resumePayloadForTab(mine, url, true) };
}
