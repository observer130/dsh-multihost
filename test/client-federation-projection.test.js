/**
 * 联邦行级投影指纹。
 *
 * `sameFederation` 用 `projectionSig` 判断行级投影有没有变化，所以指纹必须覆盖
 * 完整 `projectionValues`：工作树、模式、工作目录等任意键变化都要改变指纹，
 * 且不能受对象键插入顺序影响。
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { runInNewContext } from 'node:vm'

function loadFederation() {
  let registration = null
  const sandbox = {
    window: { __ModuleLoader__: { load(input) { registration = input } } },
  }
  runInNewContext(readFileSync(new URL('../lib/client.federation.js', import.meta.url), 'utf8'), sandbox)
  assert.ok(registration, 'client.federation.js 没有注册模块')
  const exported = registration.factory((specifier) => {
    assert.equal(specifier, './client.core.js')
    return {}
  })
  return exported.createFederation()
}

test('projectionSignature: 任意投影键变化都会改变指纹', () => {
  const { projectionSignature } = loadFederation()
  const base = {
    sessionWorktree: { path: '/repo', branch: 'main', base: 'origin/main' },
    agentPreset: 'default',
    workingDirectory: '/work',
    workingDirectoryHost: 'local',
  }
  const signature = projectionSignature(base)
  for (const [label, values] of [
    ['sessionWorktree', { ...base, sessionWorktree: { ...base.sessionWorktree, branch: 'feature' } }],
    ['agentPreset', { ...base, agentPreset: 'plan' }],
    ['workingDirectory', { ...base, workingDirectory: '/other' }],
    ['workingDirectoryHost', { ...base, workingDirectoryHost: 'host-b' }],
  ]) {
    assert.notEqual(projectionSignature(values), signature, `${label} 变化必须改变指纹`)
  }
  assert.equal(projectionSignature(base), signature, '同样的值指纹必须稳定')
})

test('projectionSignature: 对象键顺序无关，数组顺序相关，无值返回空串', () => {
  const { projectionSignature } = loadFederation()
  const left = projectionSignature({
    agentPreset: 'default',
    sessionWorktree: { path: '/repo', branch: 'main' },
  })
  const right = projectionSignature({
    sessionWorktree: { branch: 'main', path: '/repo' },
    agentPreset: 'default',
  })
  assert.equal(left, right)
  assert.notEqual(
    projectionSignature({ sessionWorktree: { list: ['a', 'b'] } }),
    projectionSignature({ sessionWorktree: { list: ['b', 'a'] } }),
    '数组顺序要计入指纹',
  )
  assert.equal(projectionSignature(null), '')
  assert.equal(projectionSignature(undefined), '')
  assert.equal(projectionSignature('text'), '')
})

test('sameFederation: projectionSig 变化会让联邦快照失效', () => {
  const { federationSnapshot, sameFederation } = loadFederation()
  const stateWith = (sessionWorktree) => ({
    hosts: [
      {
        hostId: 'host-a',
        status: 'online',
        workspaces: [
          {
            id: 'ws-1',
            workspaceId: 'ws-raw',
            cwd: '/repo',
            sessions: [
              {
                rawId: 's-1',
                title: 'session',
                projectionValues: { sessionWorktree, agentPreset: 'default' },
              },
            ],
          },
        ],
      },
    ],
  })
  const base = federationSnapshot(stateWith({ path: '/repo', branch: 'main' }))
  const same = federationSnapshot(stateWith({ path: '/repo', branch: 'main' }))
  const moved = federationSnapshot(stateWith({ path: '/repo', branch: 'feature' }))
  const row = base.sessions.get('multihost:host-a:sess:s-1')
  assert.ok(row.projectionSig)
  assert.equal(sameFederation(same, base), true)
  assert.equal(sameFederation(moved, base), false)
})

test('联邦 API 不再包含环境死代码', () => {
  const federation = loadFederation()
  assert.equal('sameEnvironments' in federation, false)
  assert.equal('environments' in federation.federated, false)
})
