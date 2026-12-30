/**
 * 远端投影值里的会话引用在联邦层使用虚拟 ID。
 *
 * 官方子代理目录/会话面板按 `subagentCatalog[].id` 去 `sessions.list.byId` 和
 * `projectionsBySession` 里找子会话摘要；如果目录项还是远端裸 ID，摘要就查不到，
 * 状态永远按「未运行」渲染，耗时与用量也缺数据。
 */
import assert from 'node:assert/strict'
import test from 'node:test'

import { loadClientModule } from './support/client-module.js'

test('联邦快照虚拟化子代理目录与跨会话引用，子会话摘要能按目录项找到', async () => {
  const api = await loadClientModule()
  const state = {
    hosts: [
      {
        hostId: 'h1',
        status: 'online',
        workspaces: [
          {
            id: 'ws-1',
            workspaceId: 'ws-raw',
            name: '工作区',
            cwd: '/work',
            sessions: [
              {
                rawId: 'parent',
                title: '父会话',
                projectionValues: {
                  subagentCatalog: [
                    { id: 'child', mode: 'continuable', label: '子任务', createdAt: 1 },
                    { id: 'external-1', mode: 'external', label: '外部任务', createdAt: 2 },
                  ],
                  sideConversations: ['side-1'],
                  forkLineage: { origin: 'fork', sourceSessionId: 'origin', authoredByViewer: true, workspaceReadOnly: true },
                },
              },
            ],
          },
        ],
        subagents: [
          {
            rawId: 'child',
            parentId: 'parent',
            mode: 'continuable',
            title: '子任务',
            running: false,
            projectionValues: {
              subagentTiming: { settledMs: 12, lastTurnCompleted: true, lastTurnEndedAt: 100 },
              subagentCatalog: [{ id: 'grand', mode: 'continuable', label: '孙任务', createdAt: 3 }],
            },
          },
          {
            rawId: 'grand',
            parentId: 'child',
            mode: 'continuable',
            title: '孙任务',
            running: false,
            projectionValues: { subagentTiming: { settledMs: 1, lastTurnCompleted: true, lastTurnEndedAt: 50 } },
          },
        ],
      },
    ],
  }
  const snapshot = api.federationSnapshot(state)
  const parent = snapshot.sessions.get('multihost:h1:sess:parent')
  assert.equal(parent.projectionValues.subagentCatalog[0].id, 'multihost:h1:sess:child')
  assert.equal(parent.projectionValues.subagentCatalog[1].id, 'external-1', '外部执行没有本地子会话，ID 保持原样')
  assert.deepEqual(parent.projectionValues.sideConversations, ['multihost:h1:sess:side-1'])
  assert.equal(parent.projectionValues.forkLineage.sourceSessionId, 'multihost:h1:sess:origin')

  // 官方 SubagentCatalog / subagentActivities 的查找方式：按目录项 id 取摘要。
  const child = snapshot.sessions.get(parent.projectionValues.subagentCatalog[0].id)
  assert.ok(child, '子代理目录项必须命中联邦子会话行')
  assert.equal(child.projectionValues.subagentTiming.lastTurnCompleted, true)
  assert.equal(child.projectionValues.subagentTiming.lastTurnEndedAt, 100)
  assert.equal(child.projectionValues.subagentCatalog[0].id, 'multihost:h1:sess:grand')
  assert.ok(snapshot.sessions.get(child.projectionValues.subagentCatalog[0].id))
})

test('控制流 baseline 与增量投影中的会话引用统一虚拟化', async () => {
  const api = await loadClientModule()
  api.federatedProjections.clear()
  const ctx = { get: () => undefined }
  const baseline = () => ({
    type: 'baseline',
    value: {
      projections: {
        parent: {
          values: {
            subagentCatalog: [
              { id: 'child', mode: 'continuable', label: '子任务', createdAt: 1 },
              { id: 'external-1', mode: 'external', label: '外部任务', createdAt: 2 },
            ],
            sideConversations: ['side-1'],
            forkLineage: { origin: 'fork', sourceSessionId: 'origin', authoredByViewer: true, workspaceReadOnly: true },
          },
        },
        child: {
          values: { subagentTiming: { settledMs: 1, lastTurnCompleted: true, lastTurnEndedAt: 2 } },
        },
      },
    },
  })
  api.applyControlFrame(ctx, 'h1', baseline())
  let parent = api.federatedProjections.get('multihost:h1:sess:parent')
  assert.equal(parent.subagentCatalog[0].id, 'multihost:h1:sess:child')
  assert.equal(parent.subagentCatalog[1].id, 'external-1')
  assert.deepEqual(parent.sideConversations, ['multihost:h1:sess:side-1'])
  assert.equal(parent.forkLineage.sourceSessionId, 'multihost:h1:sess:origin')
  assert.equal(
    api.federatedProjections.get('multihost:h1:sess:child').subagentTiming.lastTurnCompleted,
    true,
  )

  // 重复 baseline 幂等：已经虚拟化的 id 不再叠加前缀。
  api.applyControlFrame(ctx, 'h1', baseline())
  parent = api.federatedProjections.get('multihost:h1:sess:parent')
  assert.equal(parent.subagentCatalog[0].id, 'multihost:h1:sess:child')

  api.applyControlFrame(ctx, 'h1', {
    type: 'projection',
    sessionId: 'parent',
    seq: 3,
    changes: [
      {
        key: 'subagentCatalog',
        val: [{ id: 'child-2', mode: 'continuable', label: '新子任务', createdAt: 4 }],
      },
    ],
  })
  parent = api.federatedProjections.get('multihost:h1:sess:parent')
  assert.equal(parent.subagentCatalog[0].id, 'multihost:h1:sess:child-2')
  assert.equal(parent.subagentCatalog[0].label, '新子任务')
})

test('合成 binding 的初始值、hydrate/轮询、控制投影与摘要同步都虚拟化会话引用', async () => {
  const api = await loadClientModule()
  const binding = api.createRemoteBinding({
    ctx: { extend: (values) => ({ ...values }), get: () => null },
    hostId: 'h1',
    hostName: 'test',
    sessionId: 'multihost:h1:sess:parent',
    records: [],
    hasMore: false,
    summary: { id: 'multihost:h1:sess:parent', title: '父会话' },
    values: {
      subagentCatalog: [{ id: 'child', mode: 'continuable', label: '子任务', createdAt: 1 }],
      sideConversations: ['side-1'],
    },
  })
  try {
    assert.equal(binding.projectionValues().subagentCatalog[0].id, 'multihost:h1:sess:child')
    assert.deepEqual(binding.projectionValues().sideConversations, ['multihost:h1:sess:side-1'])

    binding.updateSummary({
      projectionValues: {
        forkLineage: { origin: 'fork', sourceSessionId: 'origin', authoredByViewer: true, workspaceReadOnly: true },
      },
    })
    assert.equal(binding.projectionValues().forkLineage.sourceSessionId, 'multihost:h1:sess:origin')

    binding.hydrate({
      records: [],
      values: {
        subagentCatalog: [{ id: 'child-2', mode: 'continuable', label: '子任务 2', createdAt: 2 }],
      },
    })
    assert.equal(binding.projectionValues().subagentCatalog[0].id, 'multihost:h1:sess:child-2')

    binding.seedProjections({
      sideConversations: ['side-2'],
    })
    assert.deepEqual(binding.projectionValues().sideConversations, ['multihost:h1:sess:side-2'])
  } finally {
    binding.dispose()
  }
})
