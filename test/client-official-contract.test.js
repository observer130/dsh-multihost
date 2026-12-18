import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';

// 契约来源：dsh-api-session-controller 的 sessions/service.js（retainScope、
// publishRetention）及 dsh-cordis-client-runner 的 SlotCore / StoredEntry。
// 使用真实分片，隔离官方服务和外部 IO，不要求 CI 有桌面版或已登录的 profile。
function fixture() {
  let chunk;
  const warnings = [];
  vm.runInNewContext(readFileSync(new URL('../lib/client.bindings.js', import.meta.url), 'utf8'), {
    window: { __ModuleLoader__: { load(value) { chunk = value; } } },
    Map, Set, setTimeout, clearTimeout, setInterval: () => 1, clearInterval() {},
    console: { info() {}, warn(...args) { warnings.push(args); } },
  });
  const { createBindings } = chunk.factory(() => ({}));
  const federated = { sessions: new Map() };
  const api = createBindings({
    federated, federatedProjections: new Map(), makeSessionScope: ctx => ctx,
    markRemoteRead() {}, syncRemotePending() {}, agentTargets: new Map(),
  });
  const base = Object.freeze({
    ids: Object.freeze(['local']), byId: Object.freeze({ local: Object.freeze({ id: 'local' }) }),
    projectionsBySession: Object.freeze({}),
  });
  class Sessions {
    list = { getSnapshot: () => base };
    retainScope(id, source, facets, connected) { return [id, source, facets, connected]; }
  }
  const sessions = new Sessions();
  const ctx = { sessions };
  const register = raw => {
    const sessionId = `multihost:h:sess:${raw}`;
    const summary = { id: sessionId, title: raw };
    federated.sessions.set(sessionId, summary);
    const binding = api.createRemoteBinding({ ctx, hostId: 'h', sessionId, summary, records: [], values: {} });
    sessions.__multihostRegistry.set(sessionId, binding);
    return sessionId;
  };
  return { ctx, sessions, api, base, register, warnings, federated };
}

test('四参 retainScope 保留 facets 与连接语义，侧栏不抢主视图，释放幂等', async t => {
  const { ctx, sessions, api, register } = fixture();
  const original = sessions.retainScope;
  api.installRemoteSessions(ctx);
  t.after(sessions.__multihostRestore);
  const one = register('one');
  const two = register('two');
  const local = ['local', 'sidebarView', ['conversation'], false];
  assert.deepEqual(sessions.retainScope(...local), local);
  const main = sessions.retainScope(one, 'mainView', ['conversation'], true);
  assert.equal(await main.ready, main.binding);
  const side = sessions.retainScope(two, 'sidebarView', ['conversation'], false);
  const first = main.binding.retention.info;
  const second = side.binding.retention.info;
  assert.equal(first.retainedBy.mainView, 1);
  assert.equal(first.connectionCount, 1);
  assert.equal(second.connectionCount, undefined);
  assert.equal(second.retainedFacets.conversation, 1);
  const next = sessions.retainScope(two, 'mainView', ['conversation'], true);
  assert.equal(first.retainedBy.mainView, 0);
  assert.equal(first.connectionCount, 1);
  assert.equal(second.retainedFacets.conversation, 2);
  side.release();
  side.release();
  assert.equal(second.retainedFacets.conversation, 1);
  assert.equal(second.connectionCount, 1);
  main.release();
  next.release();
  assert.equal(first.connectionCount, undefined);
  assert.equal(second.connectionCount, undefined);
  sessions.__multihostRestore();
  assert.equal(sessions.retainScope, original);
});

test('sessions.list 只在读路径合并，快照引用稳定，重装不重复，卸载恢复', () => {
  const { ctx, sessions, api, base, federated } = fixture();
  const original = sessions.list.getSnapshot;
  const id = 'multihost:h:sess:local';
  const projectionValues = { title: 'remote' };
  federated.sessions.set(id, { id, projectionValues });
  api.installRemoteSessions(ctx);
  const patched = sessions.list.getSnapshot;
  api.installRemoteSessions(ctx);
  assert.equal(sessions.list.getSnapshot, patched);
  const snapshot = sessions.list.getSnapshot();
  assert.equal(snapshot, sessions.list.getSnapshot());
  assert.deepEqual([...snapshot.ids], ['local', id]);
  assert.equal(snapshot.byId.local, base.byId.local);
  assert.equal(snapshot.projectionsBySession[id].values, projectionValues);
  sessions.__multihostRestore();
  assert.equal(sessions.list.getSnapshot, original);
  assert.equal(sessions.list.getSnapshot(), base);
  assert.equal(sessions.__multihostRegistry, undefined);
});

test('切换主视图同步刷新两种会话 slot，保留 root，卸载撤销订阅和原型覆盖', () => {
  const { ctx, api } = fixture();
  const entries = [{ module: '@deepseek-ai/chat' }, { module: 'third-party' }, { module: 'dsh-multihost' }];
  const dirty = [];
  class Core {
    records = new Map(['session', 'session-maybe', 'root'].map(scope => [scope, { spec: { scope } }]));
    spec(key) { return this.records.get(key).spec; }
    entries() { return entries; }
    entriesOfSlot() { return entries; }
    markDirty(key, record) { assert.equal(record, this.records.get(key)); dirty.push(key); }
    flush() { dirty.push('flush'); }
  }
  const core = new Core();
  const listeners = new Set();
  const current = { subscribe(fn) { listeners.add(fn); return () => listeners.delete(fn); } };
  const select = key => { current.value = { key }; for (const fn of listeners) fn(); };
  ctx.uiSession = { current };
  ctx.slots = { _core: core };
  const cleanup = [];
  api.remoteBindings.set('remote', {});
  for (let i = 0; i < 2; i++) api.installRemoteConversationUiFilter(ctx, fn => cleanup.push(fn));
  assert.equal(cleanup.length, 1);
  assert.equal(core.entries('session'), entries);
  dirty.length = 0;
  select('remote');
  select('remote');
  assert.deepEqual(dirty, ['session', 'session-maybe', 'flush']);
  assert.deepEqual(core.entries('session'), [entries[0], entries[2]]);
  assert.deepEqual(core.entriesOfSlot('session-maybe'), [entries[0], entries[2]]);
  assert.equal(core.entries('root'), entries);
  select('local');
  assert.equal(core.entriesOfSlot('session'), entries);
  assert.deepEqual(dirty.slice(3), ['session', 'session-maybe', 'flush']);
  cleanup[0]();
  assert.equal(listeners.size, 0);
  assert.equal(Object.hasOwn(core, 'entries'), false);
  assert.equal(Object.hasOwn(core, 'entriesOfSlot'), false);
});

test('slot 内部形状变化时停止重试，不安装残缺补丁，仍可使用会话列表', () => {
  const { ctx, api, sessions, warnings } = fixture();
  assert.equal(api.installRemoteConversationUiFilter(ctx, assert.fail), false);
  const entries = () => [];
  ctx.slots = { _core: { entries } };
  ctx.uiSession = { current: { subscribe: assert.fail } };
  assert.equal(api.installRemoteConversationUiFilter(ctx, assert.fail), true);
  assert.equal(ctx.slots._core.entries, entries);
  assert.equal(warnings.length, 1);
  api.installRemoteSessions(ctx);
  assert.deepEqual([...sessions.list.getSnapshot().ids], ['local']);
  sessions.__multihostRestore();
});
