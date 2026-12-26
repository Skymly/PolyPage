/**
 * Resume task table tests (spec 3.0 §8.4, §12.1): persistence through the
 * injectable store, recovery listing, per-tab cleanup, ring eviction and
 * cache-idempotent completion.
 */
import { describe, expect, it } from 'vitest';
import {
  MemoryTaskStore,
  resumePayloadForTab,
  resumePayloadsByFrame,
  TaskTable,
} from '../src/storage/taskTable';
import { hashText } from '../src/shared/utils';

function makeTable(max = 5000): { table: TaskTable; store: MemoryTaskStore } {
  const store = new MemoryTaskStore();
  return { table: new TaskTable(store, max), store };
}

describe('TaskTable persistence', () => {
  it('records in-flight tasks with text hashes', async () => {
    const { table, store } = makeTable();
    await table.markInflight(1, 0, [{ key: 'wt-1', text: 'hello' }]);
    const all = await store.getAll();
    expect(all).toHaveLength(1);
    expect(all[0]).toMatchObject({
      tabId: 1,
      frameId: 0,
      taskKey: 'wt-1',
      textHash: hashText('hello'),
      state: 'inflight',
    });
  });

  it('lists only in-flight records, oldest first', async () => {
    const { table, store } = makeTable();
    const url = 'https://example.test/current';
    for (const [taskKey, ts, state, pageUrl] of [
      ['late',90,'inflight',url], ['done',60,'done',url],
      ['other',20,'inflight',url+'/other'], ['early',30,'inflight',url],
    ] as const) {
      await store.add({taskKey,ts,state,pageUrl,tabId:1,frameId:0,textHash:'h-'+taskKey});
    }
    const inflight = await table.listInflight();
    expect(inflight.map((r) => r.taskKey)).toEqual(['other','early','late']);
    expect(resumePayloadsByFrame(inflight,url).get(0)).toEqual([
      {key:'early',textHash:'h-early'}, {key:'late',textHash:'h-late'},
    ]);
  });
});

describe('resume idempotency (缓存幂等跳过已完成条目)', () => {
  it('markDone removes records so they are never resumed twice', async () => {
    const { table } = makeTable();
    await table.markInflight(1, 0, [
      { key: 'a', text: 'x' },
      { key: 'b', text: 'y' },
    ]);
    await table.markDone(1, ['a']);
    const inflight = await table.listInflight();
    expect(inflight.map((r) => r.taskKey)).toEqual(['b']);
    // Completing again (idempotent) is a no-op.
    await table.markDone(1, ['a']);
    expect((await table.listInflight()).map((r) => r.taskKey)).toEqual(['b']);
  });

  it('markDone on another tab does not touch this tab', async () => {
    const { table } = makeTable();
    await table.markInflight(1, 0, [{ key: 'a', text: 'x' }]);
    await table.markDone(2, ['a']);
    expect(await table.count()).toBe(1);
  });

  it('markDone with frameId leaves the same key inflight on another frame (M-26)', async () => {
    const { table } = makeTable();
    await table.markInflight(1, 0, [{ key: 'wt-1', text: 'x' }]);
    await table.markInflight(1, 3, [{ key: 'wt-1', text: 'y' }]);
    await table.markDone(1, ['wt-1'], 0);
    const inflight = await table.listInflight();
    expect(inflight).toHaveLength(1);
    expect(inflight[0]).toMatchObject({ tabId: 1, frameId: 3, taskKey: 'wt-1' });
  });

  it('removes only the accepted snapshot when a new matching task is added', async () => {
    const { table, store } = makeTable();
    await table.markInflight(1, 0, [{ key: 'same', text: 'same text' }]);
    const snapshot = (await store.getAll())[0];
    await table.markInflight(1, 0, [{ key: 'same', text: 'same text' }]);
    await table.removeRecords([snapshot]);
    const left = await table.listInflight();
    expect(left).toHaveLength(1);
    expect(left[0].recordId).not.toBe(snapshot.recordId);
  });

  it('keeps unconfirmed rows, wrong hashes and later writes on partial or repeated resume replies', async () => {
    const { table } = makeTable();
    const same = { key: 'p1-0', text: 'first version' };
    await table.markInflight(1, 0, [same, { ...same, text: 'changed' }, { key: 'p1-1', text: 'second' }]);
    const snapshot = await table.listInflight();
    await table.markInflight(1, 0, [same]);
    const all = await table.listInflight();
    const acceptedTasks = [{ key: same.key, textHash: hashText(same.text) }];
    for (const reply of [undefined, { ok: false, acceptedTasks }, { ok: true }, { ok: true, acceptedTasks: [] }]) {
      await table.acknowledge(snapshot, reply);
      expect(await table.listInflight()).toEqual(all);
    }
    for (let i = 0; i < 2; i++) {
      await table.acknowledge(snapshot, { ok: true, acceptedTasks });
      expect(await table.listInflight()).toEqual(all.slice(1));
    }
  });

  it('never offers a request from the current worker, including during persistence', async () => {
    const { table, store } = makeTable();
    const previous = new TaskTable(store);
    await previous.markInflight(2, 0, [{key:'prior',text:'persisted'}]);
    const add = store.add.bind(store);
    const snapshots: string[][] = [];
    store.add = async item => {
      await add(item);
      snapshots.push((await table.listRecoverable()).map(r => r.taskKey));
    };
    await table.markInflight(2, 0, [{key:'new',text:'live'}, {key:'new2',text:'also live'}]);
    expect(snapshots).toEqual([['prior'], ['prior']]);
    expect((await new TaskTable(store).listRecoverable()).map(r => r.taskKey)).toEqual(['prior','new','new2']);
  });

  it('requires matching row ID, key and hash on a viewer pull, including pre-recordId duplicates', async () => {
    const { table, store } = makeTable();
    const row = {tabId:5, frameId:0, taskKey:'p1-0', textHash:'abc', ts:123, state:'inflight' as const};
    await store.add({id:1,...row});
    await store.add({id:2,...row});
    const rows = await table.listInflight();
    const [chosen, other] = resumePayloadForTab(rows, undefined, true);
    expect(chosen.recordId).toBeTruthy();
    expect(chosen.recordId).not.toBe(other.recordId);
    for (const patch of [{recordId:undefined},{recordId:'unknown'},{key:'p1-1'},{textHash:'bad'}]) {
      await table.acknowledge(rows, {ok:true,acceptedTasks:[{...chosen,...patch}]}, true);
      expect(await table.listInflight()).toEqual(rows);
    }
    await table.acknowledge(rows, {ok:true,acceptedTasks:[chosen]}, true);
    expect(await table.listInflight()).toEqual([rows[1]]);
  });
});

describe('tab cleanup (tabs.onRemoved)', () => {
  it('removeTab clears every record of that tab', async () => {
    const { table } = makeTable();
    await table.markInflight(1, 0, [{ key: 'a', text: 'x' }]);
    await table.markInflight(1, 3, [{ key: 'b', text: 'y' }]);
    await table.markInflight(2, 0, [{ key: 'c', text: 'z' }]);
    await table.removeTab(1);
    const left = await table.listInflight();
    expect(left).toHaveLength(1);
    expect(left[0]).toMatchObject({ tabId: 2, taskKey: 'c' });
  });
});

describe('ring eviction (总量上限 5000 条环形淘汰)', () => {
  it('keeps only the newest N records', async () => {
    const { table, store } = makeTable(5);
    for (let i = 0; i < 8; i++) {
      await table.markInflight(1, 0, [{ key: `k${i}`, text: `t${i}` }]);
      // Distinct timestamps so eviction order is deterministic.
      store.records[store.records.length - 1].ts = 1000 + i;
    }
    const all = await store.getAll();
    expect(all.length).toBe(5);
    expect(all.map((r) => r.taskKey).sort()).toEqual(['k3', 'k4', 'k5', 'k6', 'k7']);
  });
});

describe('resume payload URL filter (M-16)', () => {
  it('stores pageUrl on inflight records', async () => {
    const { table, store } = makeTable();
    await table.markInflight(1, 0, [{ key: 'wt-1', text: 'hello' }], 'https://example.com/a');
    expect((await store.getAll())[0].pageUrl).toBe('https://example.com/a');
  });

  it('drops records whose pageUrl does not match the current tab', async () => {
    const { table } = makeTable();
    await table.markInflight(1, 0, [{ key: 'old', text: 'hello' }], 'https://example.com/old');
    await table.markInflight(1, 0, [{ key: 'now', text: 'world' }], 'https://example.com/now');
    const inflight = await table.listInflight();
    const tasks = resumePayloadForTab(inflight, 'https://example.com/now');
    expect(tasks.map((t) => t.key)).toEqual(['now']);
    expect(tasks[0].textHash).toBe(hashText('world'));
  });

  it('keeps legacy records that have no pageUrl', async () => {
    const { table } = makeTable();
    await table.markInflight(1, 0, [{ key: 'legacy', text: 'hello' }]);
    const tasks = resumePayloadForTab(await table.listInflight(), 'https://example.com/now');
    expect(tasks.map((t) => t.key)).toEqual(['legacy']);
  });

  it('keeps equal task keys and hashes separate for each frame after restart', async () => {
    const { table } = makeTable();
    await table.markInflight(1, 0, [{ key: 'same', text: 'identical' }], 'https://example.com');
    await table.markInflight(1, 3, [{ key: 'same', text: 'identical' }], 'https://example.com');
    const payloads = resumePayloadsByFrame(await table.listInflight(), 'https://example.com');
    expect(payloads.get(0)).toEqual([{ key: 'same', textHash: hashText('identical') }]);
    expect(payloads.get(3)).toEqual([{ key: 'same', textHash: hashText('identical') }]);
    const before = await table.listInflight();
    expect(before.map(r => r.frameId)).toEqual([0, 3]);
    await table.acknowledge([before[0]], { ok: true, acceptedTasks: payloads.get(0) });
    expect(await table.listInflight()).toEqual([before[1]]);
  });
});

it('returns ownership of committed rows even if the optional pruning read fails', async () => {
  const { table, store } = makeTable();
  const read = store.getAll.bind(store);
  store.getAll = async () => { throw Error('temporary read failure'); };
  const ids = await table.markInflight(8, 3, [{ key: 'a', text: 'first' }, { key: 'b', text: 'second' }]);
  expect(ids).toHaveLength(2);
  store.getAll = read;
  await table.markDone(8, ['a','b'], 3, ids);
  expect(await new TaskTable(store).listRecoverable()).toEqual([]);
});

it('rolls back a partially written batch and preserves pre-existing rows', async () => {
  const { table, store } = makeTable();
  const [old] = await table.markInflight(8, 0, [{ key: 'a', text: 'before' }]);
  const add = store.add.bind(store);
  store.add = async row => {
    if (row.taskKey === 'b') throw Error('storage full');
    await add(row);
  };
  await expect(table.markInflight(8, 0, [{key:'a',text:'first'}, {key:'b',text:'second'}]))
    .rejects.toThrow('storage full');
  expect((await new TaskTable(store).listRecoverable()).map(r => r.recordId)).toEqual([old]);
});
