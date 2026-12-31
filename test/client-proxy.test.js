import assert from 'node:assert/strict';
import test from 'node:test';

// 只实例化协议工厂，无 React、DOM 或入口安装器。
async function fixture(t) {
  const chunks = new Map();
  const requests = [];
  const fetch = async (url, init) => {
    requests.push({ url, init });
    return new Response(null, { status: 204 });
  };
  const previous = { window: globalThis.window, location: globalThis.location };
  t.after(() => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete globalThis[key];
      else globalThis[key] = value;
    }
  });
  globalThis.location = new URL('http://localhost:3103/');
  globalThis.window = { fetch, __ModuleLoader__: { load: spec => chunks.set(spec.chunk, spec) } };
  await import('../lib/client.core.js?proxy-test');
  await import('../lib/client.proxy.js?proxy-test');
  const core = chunks.get('client.core.js').factory().createCore();
  const { createProxy } = chunks.get('client.proxy.js').factory();
  const sessions = new Map();
  for (const host of ['A', 'B']) sessions.set(core.virtualSessionId(host, 'same'), { __multihostHostId: host });
  const remoteBindings = new Map();
  const proxy = createProxy({
    core: { ...core, remoteFetch: async (host, path, options) => {
      requests.push({ host, path, body: JSON.parse(options.body) });
      return { ok: true, result: { ok: true, value: 1 } };
    } },
    federation: { federated: { sessions }, stateFeed: { value: { hosts: [{ hostId: 'A' }, { hostId: 'A' }] } } },
    bindings: { remoteBindings },
  });
  return { requests, proxy, fetch, sessions, remoteBindings };
}

test('协议代理：同名会话只向归属主机发送裸地址，错配拒绝，卸载恢复原通道', async t => {
  const { requests, proxy, fetch, sessions, remoteBindings } = await fixture(t);
  const a = 'multihost:A:sess:same';
  const b = 'multihost:B:sess:same';
  const local = () => 'local';
  const rpc = { call: local };
  const restoreAsset = proxy.installRemoteAssetProxy();
  const restoreOpen = proxy.installVscodeOpenProxy({ sessions: { list: { getSnapshot: () => ({
    byId: { [b]: { id: b, cwd: '/project', retainedBy: { mainView: 1 } } },
  }) } } });
  const restoreTimeline = proxy.installTimelineProxy({ connection: { rpc } });
  assert.equal(proxy.installRemoteAssetProxy(), null);
  assert.equal(proxy.installTimelineProxy({ connection: { rpc } }), null);
  for (const [id, host] of [[a, 'A'], [b, 'B']]) {
    const response = await window.fetch(`/api/changes.summary?sessionId=${id}&seq=3`);
    assert.equal(response.status, 204);
    const url = new URL(requests.pop().url, location);
    assert.equal(url.searchParams.get('hostId'), host);
    assert.equal(url.searchParams.get('path'), '/api/changes.summary?sessionId=same&seq=3');
    const payload = { sessionId: id, text: id };
    assert.deepEqual(await rpc.call('/timeline', 'edit', payload), { ok: true, value: 1 });
    assert.deepEqual(requests.pop(), { host, path: `/hosts/${host}/timeline`, body: {
      method: 'edit', payload: { sessionId: 'same', text: id },
    } });
    assert.equal(payload.sessionId, id);
  }
  await window.fetch('/open-in-app/open', { method: 'POST', body: JSON.stringify({ app: 'vscode', path: '/project' }) });
  assert.deepEqual(JSON.parse(requests.pop().init.body), { hostId: 'B', path: '/project' });
  assert.equal(rpc.call('/timeline', 'locale', { locale: 'zh' }), 'local');
  assert.equal(requests.pop().host, 'A');
  assert.equal(rpc.call('/timeline', 'edit', { sessionId: 'same' }), 'local');
  remoteBindings.set(a, { hostId: 'B' });
  assert.equal((await rpc.call('/timeline', 'edit', { sessionId: a })).ok, false);
  sessions.set(a, { __multihostHostId: 'B' });
  await assert.rejects(window.fetch(`/api/changes.open?sessionId=${a}`), /another host/);
  assert.equal(requests.length, 0);
  restoreTimeline();
  restoreOpen();
  restoreAsset();
  assert.equal(rpc.call, local);
  assert.equal(window.fetch, fetch);
});
