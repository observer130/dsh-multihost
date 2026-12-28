#!/usr/bin/env node
/**
 * 对可信的 DSH 安装执行离线契约探针，不加载用户 profile、不启动 Web 服务。
 * DSH_APP=/path/to/resources/app node scripts/check-dsh.mjs
 * VM 仅隔离浏览器全局变量，不是运行不可信代码的安全沙箱。
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { runInNewContext } from 'node:vm';

// 只替代与探针无关的浏览器外部依赖，待测控制器和槽位来自安装包本身。
const externals = {
  '@deepseek-ai/cordis': { Service: class {} },
  '@deepseek-ai/dsh-api-gateway/client': { RemoteJournalStream: class {}, RemoteSnapshotStream: class {} },
  '@deepseek-ai/dsh-client-store': {
    createSnapshotStore: (value) => ({ getSnapshot: () => value, set(next) { value = next; } }),
  },
};

function loadClient(root, name) {
  const source = readFileSync(join(root, name, 'lib/client.js'), 'utf8');
  let entry;
  const loader = { load(row) { if (!row.chunk && row.id === `@deepseek-ai/${name}`) entry = row; } };
  runInNewContext(source, { window: { __ModuleLoader__: loader }, queueMicrotask, AbortController, AbortSignal }, {
    filename: `${name}/lib/client.js`, timeout: 5000,
  });
  assert.ok(entry, '未找到同名入口，检查 __ModuleLoader__ 注册形状');
  return entry.factory((id) => {
    assert.ok(Object.hasOwn(externals, id), `出现未核实的依赖 ${id}，需复查探针适配`);
    return externals[id];
  });
}

function checkSessions({ apply }) {
  let sessions;
  apply({
    remote: { $on() {}, $stream() {} }, effect() {},
    get: () => ({ generation: { getSnapshot: () => undefined } }),
    typert: { contexts: { registerClient() {} } },
    reflect: { provide(name, value) { if (name === 'sessions') sessions = value; } },
  });
  assert.ok(sessions, '未提供 sessions 服务');
  const prototype = Object.getPrototypeOf(sessions);
  for (const key of ['retain', 'retainScope', 'binding', 'retainInfo', 'scope', 'scopeOf', 'sessionOf', 'publishRetention']) {
    assert.equal(typeof prototype[key], 'function', `缺少原型方法 ${key}`);
  }
  assert.equal(prototype.retainScope.length, 4, 'retainScope 应接收四个参数');
  const id = 'contract-probe';
  const snapshot = sessions.list.getSnapshot();
  assert.ok(Array.isArray(snapshot.ids) && snapshot.byId && snapshot.projectionsBySession, 'sessions.list 快照结构变化');
  // 预置不联网的 scope，再通过真实 retain → retainScope 验证计数与发布。
  sessions.manager.resolveTarget = target => target;
  const empty = sessions.retentionSnapshot(id);
  assert.equal(empty.connectionCount, undefined, '无连接时 connectionCount 应为 undefined');
  sessions.scopes.set(id, { live: true, retention: empty, binding: { sessionId: id }, session: { disconnect() {} } });
  sessions.list.set({ ...snapshot, byId: { [id]: {} } });
  sessions.retain(id, { source: 'sidebarView', facets: { conversation: true }, connection: false });
  const main = sessions.retainScope(id, 'mainView', ['conversation'], true);
  const active = sessions.retentionSnapshot(id);
  assert.equal(active.connectionCount, 1);
  assert.equal(active.retainedFacets.conversation, 2);
  assert.equal(sessions.list.getSnapshot().byId[id].retainedBy.sidebarView, 1);
  main.release();
  assert.equal(sessions.retentionSnapshot(id).connectionCount, undefined);
}

function checkWorkspaces({ ClientWorkspaceModel }) {
  const model = new ClientWorkspaceModel({});
  const snapshot = model.getSnapshot();
  for (const key of ['items', 'archivedSessionIds', 'pinnedSessionIds']) {
    assert.ok(Array.isArray(snapshot[key]), `工作区快照缺少 ${key}`);
  }
  // 0.4.0 工作区环境：IWorkspaces 的环境/文件夹可用性入口挂在 model 上。
  for (const key of ['getEnvironments', 'getUnavailableDirectories', 'subscribeUnavailableDirectories', 'updateEnvironment', 'checkResources']) {
    assert.equal(typeof model[key], 'function', `工作区模型缺少 ${key}`);
  }
  assert.ok(Array.isArray(model.getEnvironments()), 'getEnvironments 应返回数组');
  const unavailable = model.getUnavailableDirectories();
  assert.ok(unavailable && typeof unavailable.has === 'function' && typeof unavailable[Symbol.iterator] === 'function', 'getUnavailableDirectories 应返回集合');
  const original = model.buildSnapshot;
  model.buildSnapshot = function () { return { ...original.call(this), probe: true }; };
  model.invalidate();
  assert.equal(model.getSnapshot().probe, true, 'invalidate 后未经过 buildSnapshot 补丁');
}

function checkSlots({ SlotCore }) {
  const slots = new SlotCore();
  const root = slots.records.get('root');
  assert.equal(slots.spec('root')?.scope, 'root');
  assert.ok(Array.isArray(slots.entries('root')) && Array.isArray(slots.entriesOfSlot('root')));
  let notified = 0;
  const off = slots.subscribe('root', () => notified++);
  slots.markDirty('root', root);
  slots.flush();
  assert.equal(notified, 1, 'markDirty + flush 未同步通知');
  off();
}

function main() {
  const { values } = parseArgs({ options: { app: { type: 'string' } } });
  const app = values.app ?? process.env.DSH_APP;
  if (!app) throw new Error('请设置 DSH_APP 或使用 --app <resources/app>');
  const root = join(app, 'dsh/node_modules/@deepseek-ai');
  const pkg = JSON.parse(readFileSync(join(root, 'dsh/package.json'), 'utf8'));
  assert.equal(pkg.name, '@deepseek-ai/dsh', '非 DSH 安装目录');
  console.info(`DSH ${pkg.version}：检查实际安装的客户端实现`);
  for (const [name, check] of Object.entries({
    'dsh-api-session-controller': checkSessions,
    'dsh-api-workspace-controller': checkWorkspaces,
    'dsh-client-ui-slots': checkSlots,
  })) {
    try {
      check(loadClient(root, name));
      console.info(`通过 ${name}`);
    } catch (error) {
      console.error(`需复核 ${name}: ${error.message}`);
      process.exitCode = 1;
    }
  }
}

try { main(); } catch (error) {
  console.error(`无法执行 DSH 检查：${error.message}`);
  process.exitCode = 1;
}
