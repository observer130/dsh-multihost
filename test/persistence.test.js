import assert from 'node:assert/strict'
import { promises as fs } from 'node:fs'
import test from 'node:test'
import { registryPath, writeRegistry } from '../lib/config.js'
import { createPeers } from '../lib/peers.js'

const id = 'h_00000001'

async function fixture(t) {
  const files = new Map([[registryPath(), JSON.stringify({ hosts: [
    { id, name: 'old', origin: 'https://example.invalid', enabled: false },
  ] })]])
  t.mock.method(fs, 'readFile', async (file) => files.get(file) ?? '{}')
  t.mock.method(fs, 'mkdir', async () => {})
  t.mock.method(fs, 'chmod', async () => {})
  t.mock.method(fs, 'rm', async (file) => files.delete(file))
  t.mock.method(fs, 'writeFile', async (file, text) => files.set(file, text))
  t.mock.method(fs, 'rename', async (source, target) => {
    files.set(target, files.get(source))
    files.delete(source)
  })
  const warnings = []
  const peers = createPeers({ config: {}, logger: { info() {}, warn: (msg) => warnings.push(msg) } })
  await peers.load()
  return { peers, warnings, disk: () => JSON.parse(files.get(registryPath())).hosts }
}

test('注册表增删改失败不发布草稿，不泄露底层错误，后续操作仍可提交', async (t) => {
  const { peers, disk } = await fixture(t)
  const host = peers.getHost(id)
  const original = structuredClone(host)
  const fail = async () => { throw new Error('private diagnostic') }
  for (const action of [
    () => peers.addHost({ origin: 'https://new.invalid' }),
    () => peers.updateHost(id, { name: 'new', allowSelfSigned: true, token: 'changed' }),
    () => peers.removeHost(id),
  ]) {
    fs.rename.mock.mockImplementationOnce(fail)
    await assert.rejects(action(), { code: 'registry-write-failed', message: '主机配置保存失败' })
    assert.equal(peers.hostCount(), 1)
    assert.deepEqual(peers.getHost(id), original)
    assert.equal(disk()[0].name, 'old')
  }
  await peers.updateHost(id, { name: 'saved' })
  assert.equal(peers.getHost(id), host)
  assert.equal(disk()[0].name, 'saved')
})

test('并发修改在提交后才可见，按序合并配置和写盘期间刷新过的 Cookie', async (t) => {
  const { peers, disk } = await fixture(t)
  const host = peers.getHost(id)
  let release
  const gate = new Promise((resolve) => { release = resolve })
  const entered = new Promise((resolve) => {
    fs.mkdir.mock.mockImplementationOnce(async () => {
      resolve()
      await gate
    })
  })
  const first = peers.updateHost(id, { name: 'saved' })
  const second = peers.updateHost(id, { order: 4 })
  await entered
  assert.equal(host.name, 'old')
  assert.equal(fs.mkdir.mock.callCount(), 1)
  host.cookie = { header: 'synthetic' }
  release()
  await Promise.all([first, second])
  assert.equal(host.cookie.header, 'synthetic')
  assert.deepEqual(disk(), [host])
  assert.equal(host.name, 'saved')
  assert.equal(host.order, 4)
})

test('文件队列入队时冻结内容，临时文件唯一，前一次失败不阻塞后续写入', async (t) => {
  const { disk } = await fixture(t)
  const registry = { hosts: [{ name: 'one' }] }
  fs.rename.mock.mockImplementationOnce(async () => { throw new Error('failed') })
  const first = writeRegistry(registry)
  registry.hosts[0].name = 'two'
  const second = writeRegistry(registry)
  registry.hosts[0].name = 'three'
  await assert.rejects(first, /failed/)
  await second
  assert.equal(disk()[0].name, 'two')
  const [a, b] = fs.writeFile.mock.calls
  assert.notEqual(a.arguments[0], b.arguments[0])
  assert.equal(JSON.parse(a.arguments[1]).hosts[0].name, 'one')
})

test('缓存写入失败后即使没有新快照，停止时也会重试', async (t) => {
  const { peers, warnings } = await fixture(t)
  fs.rename.mock.mockImplementationOnce(async () => {}, 0)
  fs.rename.mock.mockImplementationOnce(async () => { throw new Error('cache failed') }, 1)
  await peers.removeHost(id)
  assert.equal(warnings.length, 1)
  peers.stop()
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(fs.rename.mock.callCount(), 3)
})
