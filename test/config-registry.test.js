/**
 * 损坏的注册表不能静默当成空表再被下一次写入覆盖。
 */
import assert from 'node:assert/strict'
import { promises as fs } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { readRegistry, registryPath } from '../lib/config.js'

test('readRegistry: 坏 JSON 先备份，再返回空表并标记 corrupt', async () => {
  const dir = await fs.mkdtemp(join(tmpdir(), 'multihost-config-'))
  const previous = process.env.DSH_HOME
  process.env.DSH_HOME = dir
  try {
    await fs.writeFile(registryPath(), '{"hosts":[', 'utf8')
    const registry = await readRegistry()
    assert.equal(registry.corrupt, true)
    assert.deepEqual(registry.hosts, [])
    assert.ok(registry.corruptBackup, '应返回备份路径')
    const names = await fs.readdir(dir)
    assert.ok(names.some((name) => name.startsWith('dsh-multihost.json.corrupt-')), `没有生成备份：${names.join(',')}`)
    const backup = await fs.readFile(registry.corruptBackup, 'utf8')
    assert.equal(backup, '{"hosts":[')
    await assert.rejects(fs.readFile(registryPath(), 'utf8'), /ENOENT/, '坏文件应已移走')
  } finally {
    if (previous === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previous
    await fs.rm(dir, { recursive: true, force: true })
  }
})

test('readRegistry: 文件不存在时不标记 corrupt', async () => {
  const dir = await fs.mkdtemp(join(tmpdir(), 'multihost-config-'))
  const previous = process.env.DSH_HOME
  process.env.DSH_HOME = dir
  try {
    const registry = await readRegistry()
    assert.equal(registry.corrupt, undefined)
    assert.deepEqual(registry.hosts, [])
  } finally {
    if (previous === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previous
    await fs.rm(dir, { recursive: true, force: true })
  }
})

test('readRegistry: 新文件名不存在时读回 2.0 之前的 dsh-peerbar.json', async () => {
  const dir = await fs.mkdtemp(join(tmpdir(), 'multihost-config-'))
  const previous = process.env.DSH_HOME
  process.env.DSH_HOME = dir
  try {
    await fs.writeFile(
      join(dir, 'dsh-peerbar.json'),
      JSON.stringify({ version: 1, hosts: [{ origin: 'http://192.0.2.9:3080', name: 'host-a' }] }),
      'utf8',
    )
    const registry = await readRegistry()
    assert.equal(registry.corrupt, undefined)
    assert.equal(registry.hosts.length, 1)
    assert.equal(registry.hosts[0].name, 'host-a')
  } finally {
    if (previous === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previous
    await fs.rm(dir, { recursive: true, force: true })
  }
})

test('readRegistry: 新旧文件都在时以新文件为准', async () => {
  const dir = await fs.mkdtemp(join(tmpdir(), 'multihost-config-'))
  const previous = process.env.DSH_HOME
  process.env.DSH_HOME = dir
  try {
    await fs.writeFile(
      join(dir, 'dsh-peerbar.json'),
      JSON.stringify({ version: 1, hosts: [{ origin: 'http://192.0.2.9:3080', name: 'old' }] }),
      'utf8',
    )
    await fs.writeFile(
      registryPath(),
      JSON.stringify({ version: 1, hosts: [{ origin: 'http://192.0.2.10:3080', name: 'new' }] }),
      'utf8',
    )
    const registry = await readRegistry()
    assert.deepEqual(
      registry.hosts.map((host) => host.name),
      ['new'],
    )
  } finally {
    if (previous === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previous
    await fs.rm(dir, { recursive: true, force: true })
  }
})
