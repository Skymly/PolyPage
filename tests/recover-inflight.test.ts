import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  isExtensionViewerUrl,
  tabIdForTranslate,
  translationIdentity,
} from '../src/background/recoverInflight';

import { IdbTaskStore, MemoryTaskStore, TaskTable } from '../src/storage/taskTable';
import { recordInflight, recoverInflightTasks, registerTabCleanup } from '../src/background/tabState';
import type { ResumeTask } from '../src/shared/types';
import { hashText } from '../src/shared/utils';

describe('tabIdForTranslate (M-03)', () => {
  it('prefers the trusted sender tab and falls back to explicit viewer tabId', () => {
    expect(tabIdForTranslate(42, undefined)).toBe(42);
    expect(tabIdForTranslate(42, 7)).toBe(7);
    expect(tabIdForTranslate(undefined, 7)).toBe(7);
    expect(tabIdForTranslate(undefined, undefined)).toBeUndefined();
  });
});

describe('translationIdentity', () => {
  it('keeps sender frame identity and gives sender tab precedence', () => {
    expect(translationIdentity(42, 7, 3)).toEqual({ tabId: 7, frameId: 3 });
    expect(translationIdentity(42, undefined, 0)).toEqual({ tabId: 42, frameId: 0 });
  });
});

describe('isExtensionViewerUrl (M-03)', () => {
  it('treats chrome-extension and moz-extension viewer URLs as extension pages', () => {
    expect(isExtensionViewerUrl('chrome-extension://abc/viewer/pdf-viewer.html?src=x')).toBe(true);
    expect(isExtensionViewerUrl('moz-extension://abc/viewer/pdf-viewer.html')).toBe(true);
    expect(isExtensionViewerUrl('https://example.com/a.pdf')).toBe(false);
    expect(isExtensionViewerUrl(undefined)).toBe(false);
  });
});

describe('worker restart delivery through tabState', () => {
  let store: MemoryTaskStore;
  const url = 'https://example.test/current';
  const item = { key: 'same', text: 'same text' };
  const get = vi.fn(async (_tab: number) => ({ url }));
  const send = vi.fn();
  let navigate: (tabId: number, change: { status: string }) => void;
  beforeEach(() => {
    store = new MemoryTaskStore();
    for (const name of ['getAll', 'deleteMany', 'add'] as const) {
      vi.spyOn(IdbTaskStore.prototype, name).mockImplementation(store[name].bind(store));
    }
    vi.spyOn(IdbTaskStore.prototype, 'addMany').mockImplementation(async records => {
      for (const row of records) await store.add(row);
    });
    vi.stubGlobal('chrome', { runtime: {}, tabs: {
      get, sendMessage: send, onRemoved: { addListener() {} },
      onUpdated: { addListener(fn: typeof navigate) { navigate = fn; } },
    } });
    registerTabCleanup(vi.fn());
  });
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    send.mockReset();
    get.mockClear();
  });

  it('drops only the startup snapshot of a gone tab', async () => {
    const prior = new TaskTable(store);
    await prior.markInflight(4, 0, [item], url);
    get.mockImplementationOnce(async () => {
      await prior.markInflight(4, 0, [{ ...item, key: 'later' }], url);
      throw Error('No tab with id: 4');
    });
    await recoverInflightTasks();
    expect(send).not.toHaveBeenCalled();
    expect(store.records.map(r => r.taskKey)).toEqual(['later']);
  });

  it('keeps failed delivery, refused rows and wrong hashes in live frames, excluding stale URLs', async () => {
    const prior = new TaskTable(store);
    for (const frame of [0,1,2,3]) await prior.markInflight(4, frame, [item], url);
    await prior.markInflight(4, 0, [item], url + '/previous');
    send.mockImplementation((id, { type, tasks }, { frameId }, done) => {
      expect(id).toBe(4);
      expect(type).toBe('wt:resume-inflight');
      if (frameId === 0) throw Error('absent');
      done({ ok: frameId !== 1, acceptedTasks: frameId === 2 ? [{ ...tasks[0], textHash: 'wrong' }] : tasks });
    });
    await recoverInflightTasks();
    expect(send.mock.calls.map(c => c[2].frameId)).toEqual([0,1,2,3]);
    expect(store.records.map(r => r.frameId)).toEqual([0,1,2]);
  });

  it('rejects replies bearing a sibling frame identity and ignores duplicate acknowledgements', async () => {
    const prior = new TaskTable(store);
    const [id] = await prior.markInflight(4, 0, [item], url);
    const [other] = await prior.markInflight(4, 2, [item], url);
    send.mockImplementation((_, { tasks }, _target, done) => {
      const receipt = { key: item.key, textHash: hashText(item.text), recordId: other };
      done({ ok: true, acceptedTasks: [receipt, receipt] });
      done({ ok: true, acceptedTasks: tasks });
    });
    await recoverInflightTasks();
    expect(send.mock.calls.map(c => c[1].tasks[0].recordId)).toEqual([id, other]);
    expect(store.records.map(r => r.recordId)).toEqual([id]);
  });

  it('delays one acceptance past navigation without removing the new document row', async () => {
    const prior = new TaskTable(store);
    await prior.markInflight(4, 1, [item], url);
    let release!: () => void;
    send.mockImplementation((_, { tasks }: { tasks: ResumeTask[] }, _options, done) => {
      release = () => done({ ok: true, acceptedTasks: tasks });
    });
    const recovering = recoverInflightTasks();
    await vi.waitFor(() => expect(send).toHaveBeenCalledOnce());
    expect(store.records).toHaveLength(1);
    navigate(4, { status: 'loading' });
    const [later] = await prior.markInflight(4, 1, [item], url);
    release();
    await recovering;
    expect(store.records.map(r => r.recordId)).toEqual([later]);
  });

  it('retains a live viewer after failed delivery and retries after the next worker start', async () => {
    const viewer = 'chrome-extension://abc/viewer/pdf-viewer.html';
    get.mockResolvedValueOnce({ url: viewer }).mockResolvedValueOnce({ url: viewer });
    const prior = new TaskTable(store);
    await prior.markInflight(4, 0, [item], viewer);
    chrome.runtime.sendMessage = vi.fn().mockImplementationOnce(() => { throw Error('not ready'); })
      .mockImplementationOnce(({ tasks }, done) => done({ ok: true, acceptedTasks: tasks }));
    await recoverInflightTasks();
    expect(store.records).toHaveLength(1);
    await recoverInflightTasks();
    expect(store.records).toEqual([]);
    expect(send).not.toHaveBeenCalled();
  });

  it('never recreates a row if navigation races the initial tab read', async () => {
    get.mockImplementationOnce(async () => {
      navigate(4, {status: 'loading'});
      return { url: url + '/new' };
    });
    await recordInflight(4, 0, [item]);
    expect(store.records).toEqual([]);
  });
});
