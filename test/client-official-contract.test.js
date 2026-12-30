import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';

// 契约来源：dsh-api-session-controller 的 sessions/service.js（retainScope、
// publishRetention）及 dsh-cordis-client-runner 的 SlotCore / StoredEntry。
// 使用真实分片，隔离官方服务和外部 IO，不要求 CI 有桌面版或已登录的 profile。
function loadChunk(name, warnings = []) {
  let chunk;
  vm.runInNewContext(readFileSync(new URL(`../lib/client.${name}.js`, import.meta.url), 'utf8'), {
    window: { __ModuleLoader__: { load(value) { chunk = value; } } },
    Map, Set, setTimeout, clearTimeout, setInterval: () => 1, clearInterval() {},
    console: { info() {}, warn(...args) { warnings.push(args); } },
  });
  return chunk.factory(() => loadChunk('core', warnings));
}

function fixture() {
  const warnings = [];
  const { createBindings } = loadChunk('bindings', warnings);
  const federated = { sessions: new Map() };
  const projections = new Map();
  const api = createBindings({
    federated, federatedProjections: projections, makeSessionScope: ctx => ctx,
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
  return { ctx, sessions, api, base, register, warnings, federated, projections };
}

test('工作区首次刷新失败回滚，重试与重装不重复登记', () => {
  const federation = loadChunk('federation').createFederation();
  const model = Object.create({ buildSnapshot() {} });
  const ctx = { workspaces: { model } };
  model.invalidate = () => { throw new Error('refresh'); };
  assert.throws(() => federation.installFederatedWorkspaces(ctx), /refresh/);
  assert.equal(model.__multihostFederated, undefined);
  assert.equal(Object.hasOwn(model, 'buildSnapshot'), false);
  assert.equal(federation.restores.length, 0);
  model.invalidate = () => {};
  federation.installFederatedWorkspaces(ctx);
  federation.installFederatedWorkspaces(ctx);
  assert.equal(federation.restores.length, 1);
  federation.restores.pop()();
  assert.equal(Object.hasOwn(model, 'buildSnapshot'), false);
});

test('联邦写操作跨多个服务失败时一起回滚，不残留单独的代理', () => {
  const federation = loadChunk('federation').createFederation();
  const bindings = loadChunk('bindings').createBindings({ federation });
  const workspaces = Object.create({ rename() {} });
  const sessions = Object.create({ fork() {} });
  const uiWorkspace = Object.freeze({ openWorkspace() {} });
  const ctx = { workspaces, sessions, uiWorkspace };
  assert.throws(() => bindings.installFederatedActions(ctx, assert.fail), /openWorkspace/);
  assert.deepEqual(Object.keys(workspaces), []);
  assert.deepEqual(Object.keys(sessions), []);
  assert.equal(federation.restores.length, 0);
  ctx.uiWorkspace = { ...uiWorkspace };
  bindings.installFederatedActions(ctx, assert.fail);
  bindings.installFederatedActions(ctx, assert.fail);
  assert.equal(federation.restores.length, 1);
  federation.restores.pop()();
  assert.equal(ctx.uiWorkspace.openWorkspace, uiWorkspace.openWorkspace);
  assert.deepEqual(Object.keys(workspaces), []);
  assert.deepEqual(Object.keys(sessions), []);
});

test('状态表卸载精确恢复原方法，保留官方订阅及其他插件的新方法', () => {
  const control = loadChunk('control').createControl();
  const cleanup = [];
  let off = 0;
  const original = { subscribe: () => () => off++, getSnapshot() {}, mark() {} };
  const status = Object.create(original);
  const ctx = { get: () => status };
  const install = () => control.installRemoteStatusOverlay(ctx, fn => cleanup.push(fn));
  Object.defineProperty(status, 'mark', { configurable: true, value: original.mark });
  assert.throws(install, /mark/);
  assert.equal(status.subscribe, original.subscribe);
  assert.equal(status.getSnapshot, original.getSnapshot);
  assert.equal(cleanup.length, 0);
  delete status.mark;
  install();
  install();
  assert.equal(cleanup.length, 1);
  const unsubscribe = status.subscribe(() => {});
  const later = () => {};
  status.mark = later;
  cleanup.pop()();
  assert.equal(status.mark, later);
  assert.deepEqual(Object.keys(status), ['mark']);
  assert.equal(off, 0);
  unsubscribe();
  assert.equal(off, 1);
});

test('会话安装中途被拒绝时回滚原型和列表，允许重试，不覆盖后装补丁', () => {
  const { api, sessions, ctx } = fixture();
  const original = sessions.retainScope;
  const list = Object.create({ set() {}, getSnapshot: sessions.list.getSnapshot });
  sessions.list = list;
  Object.defineProperty(list, '__multihostPatched', { configurable: true, value: false });
  assert.throws(() => api.installRemoteSessions(ctx), /__multihostPatched/);
  assert.equal(sessions.retainScope, original);
  assert.equal(sessions.__multihostRegistry, undefined);
  assert.deepEqual(Object.getOwnPropertyNames(list), ['__multihostPatched']);
  delete list.__multihostPatched;
  api.installRemoteSessions(ctx);
  const restore = sessions.__multihostRestore;
  const later = () => ({});
  list.getSnapshot = later;
  restore();
  assert.equal(list.getSnapshot, later);
  assert.deepEqual(Object.getOwnPropertyNames(list), ['getSnapshot']);
  api.installRemoteSessions(ctx);
  restore();
  assert.notEqual(sessions.retainScope, original);
  sessions.__multihostRestore();
  assert.equal(sessions.retainScope, original);
});

test('slot 订阅失败不留下标记或覆盖，下一轮可安装并正常卸载', () => {
  const { api, ctx } = fixture();
  const base = { entries() {}, entriesOfSlot() {}, spec() {}, markDirty() {}, flush() {}, records: new Map() };
  ctx.slots = { _core: Object.create(base) };
  ctx.uiSession = { current: { subscribe() { throw new Error('subscribe'); } } };
  assert.throws(() => api.installRemoteConversationUiFilter(ctx, assert.fail), /subscribe/);
  assert.equal(ctx.slots.__multihostSessionUiFilter, undefined);
  assert.deepEqual(Object.keys(ctx.slots._core), []);
  let calls = 0;
  ctx.uiSession.current.subscribe = () => () => calls++;
  let restore;
  api.installRemoteConversationUiFilter(ctx, fn => { restore = fn; });
  restore();
  restore();
  assert.equal(calls, 1);
});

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

test('联邦行的行级投影用实时控制投影覆盖 /state 快照', () => {
  const { ctx, sessions, api, federated, projections } = fixture();
  const id = 'multihost:h:sess:child';
  const stateValues = { agentPreset: 'default', subagentTiming: { settledMs: 0 } };
  federated.sessions.set(id, { id, projectionValues: stateValues });
  projections.set(id, { subagentTiming: { settledMs: 12, lastTurnCompleted: true, lastTurnEndedAt: 100 } });
  api.installRemoteSessions(ctx);
  try {
    const snapshot = sessions.list.getSnapshot();
    const values = snapshot.byId[id].projectionValues;
    assert.equal(values.agentPreset, 'default');
    assert.equal(values.subagentTiming.settledMs, 12);
    assert.equal(values.subagentTiming.lastTurnCompleted, true);
    assert.equal(values.subagentTiming.lastTurnEndedAt, 100);
    assert.equal(snapshot.projectionsBySession[id].values, projections.get(id));
  } finally {
    sessions.__multihostRestore();
  }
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

test('工作区改名返回虚拟视图，编辑对话框记录所属 Host 供目录流使用', async () => {
  const { createBindings } = loadChunk('bindings', [])
  const remoteView = {
    workspaceId: 'multihost:h1:ws:ws-1',
    path: '远端:/work/a',
    title: '旧 · 远端',
    sessionIds: ['multihost:h1:sess:s1'],
    defaultEnvironmentId: 'multihost:h1:env:env-1',
    __multihostHostId: 'h1',
    __multihostRawWorkspaceId: 'ws-1',
    __multihostEnvironment: {
      environmentId: 'multihost:h1:env:env-1',
      resources: [{ kind: 'dir', path: '/work/a' }],
    },
  }
  const hostRoot = {
    workspaceId: 'hostroot',
    path: '远端:',
    title: '远端',
    sessionIds: [],
    __multihostHostId: 'h1',
    __multihostHostRoot: true,
  }
  const federated = {
    workspaces: [remoteView, hostRoot],
    sessions: new Map(),
    archivedSessionIds: [],
    pinnedSessionIds: [],
  }
  const hostStatus = new Map([['h1', { name: '远端' }]])
  const restores = []
  const workspaceFlowContext = { editHost: null, editWorkspaceId: null }
  const bindings = createBindings({
    federation: {
      federated,
      hostStatus,
      restores,
      refreshStateFeed: async () => ({}),
      subscribeStateFeed: () => () => {},
      syncFederation: () => {},
      notifyFederatedStores: () => {},
      showNotice: () => {},
      isHostRootView: (view) => view?.__multihostHostRoot === true,
    },
    workspaceFlowContext,
  })
  const calls = []
  const rpc = async (hostId, endpoint, args) => {
    calls.push({ hostId, endpoint, args })
    return {
      workspace: {
        workspaceId: 'ws-1',
        path: '/work/a',
        title: '新',
        sessionIds: ['s1', 's2'],
        defaultEnvironmentId: 'env-2',
        createdAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-02T00:00:00.000Z',
      },
    }
  }
  const workspaces = { rename() {} }
  const sessions = {}
  const uiWorkspace = { editProject() { return 'opened' } }
  const ctx = {
    workspaces,
    sessions,
    uiWorkspace,
    get: (name) => ({ workspaces, sessions, uiWorkspace })[name] ?? null,
  }
  try {
    assert.equal(bindings.installFederatedActions(ctx, rpc), true)
    assert.equal(uiWorkspace.editProject('local-ws'), 'opened')
    assert.deepEqual(workspaceFlowContext, { editHost: 'local', editWorkspaceId: 'local-ws' })
    assert.equal(uiWorkspace.editProject(remoteView.workspaceId), 'opened')
    assert.deepEqual(workspaceFlowContext, {
      editHost: 'h1',
      editWorkspaceId: remoteView.workspaceId,
    })

    const renamed = await workspaces.rename(remoteView.workspaceId, '新')
    assert.deepEqual(JSON.parse(JSON.stringify(calls[0])), {
      hostId: 'h1',
      endpoint: 'workspace/rename',
      args: { request: { workspaceId: 'ws-1', title: '新' } },
    })
    assert.equal(renamed.workspaceId, 'multihost:h1:ws:ws-1')
    assert.equal(renamed.path, '远端:/work/a')
    assert.equal(renamed.title, '新 · 远端')
    assert.deepEqual(
      JSON.parse(JSON.stringify(renamed.sessionIds)),
      ['multihost:h1:sess:s1', 'multihost:h1:sess:s2'],
    )
    assert.equal(renamed.defaultEnvironmentId, 'multihost:h1:env:env-2')

    // 主机分组行不打开对话框，也不覆盖当前对话框上下文。
    await uiWorkspace.editProject('hostroot')
    assert.deepEqual(workspaceFlowContext, {
      editHost: 'h1',
      editWorkspaceId: remoteView.workspaceId,
    })
  } finally {
    for (const dispose of restores.splice(0).reverse()) dispose()
  }
})
