import assert from 'node:assert/strict'
import test from 'node:test'

import { loadClientModule } from './support/client-module.js'

test('只有远端明确报 agent preset 不识别时才去掉 preset 重试', async () => {
  const { shouldRetryWithoutAgentPreset } = await loadClientModule()
  const request = { agentPreset: 'standard' }
  assert.equal(
    shouldRetryWithoutAgentPreset(request, new Error('Unknown agent preset: standard')),
    true,
  )
  assert.equal(
    shouldRetryWithoutAgentPreset(request, new Error('agent-preset/not-found')),
    true,
  )
  assert.equal(shouldRetryWithoutAgentPreset(request, new Error('workspace/not-found')), false)
  assert.equal(shouldRetryWithoutAgentPreset({}, new Error('Unknown agent preset: standard')), false)
  assert.equal(shouldRetryWithoutAgentPreset(request, null), false)
})
