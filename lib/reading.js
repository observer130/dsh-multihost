/**
 * 联邦会话的完成/失败记录。
 *
 * 完成提醒（绿点/红点）读宿主 `sessionStatus` 的 reading records，不再由前端按
 * `running` 翻转推导。远端 Host 的 `sessionStatus/follow` 流由客户端半直接消费
 * （lib/control.js 代理），这里仍按官方 Host 的语义补一份兼容记录，供流不可用时
 * 由 `/state` 提供给客户端：
 *
 * - 只在观察到 `running: true → false`（或会话结束后的新 `updatedAt`）时读一次
 *   远端 `session/events`，取最后一个 `turn/end`；
 * - `completedTurn` 与 `failed` 都取**最后一轮**，与官方 `complete()` 一致；
 *   `aborted` 不算失败；
 * - `readTurn` / `manualUnread` 只存在内存里，打开会话或右键「标记已读」时更新。
 *
 * 这里只读远端历史，不写远端；记录不写入缓存，行为与官方 Host 的 reading records
 * 一样随进程重启消失。
 */

import { CODE, failure } from './codes.js'
import { callRpc, readRawPage } from './remote.js'

const DEFAULT_LIMIT = 20
const EMPTY_RECORD = Object.freeze({
  completedTurn: 0,
  failed: false,
  readTurn: 0,
  manualUnread: false,
})

/**
 * 取最后一轮 `turn/end` 的结果。
 *
 * 远端 `session/events` 的窗口可能包含多轮；官方 Host 每收到一个 `turn/end` 就
 * 覆盖一次记录，所以这里也只认最后一条。`aborted`（用户取消/宿主回收）不是失败。
 *
 * @param {Array<{event?: {type?: string, data?: object}}>} records
 * @returns {{completedTurn: number, failed: boolean} | null}
 */
export function lastTurnOutcome(records) {
  for (let index = (Array.isArray(records) ? records.length : 0) - 1; index >= 0; index -= 1) {
    const event = records[index]?.event
    if (!event || event.type !== 'turn/end') continue
    const data = event.data && typeof event.data === 'object' ? event.data : null
    const turn = Number(data?.turn)
    if (!Number.isFinite(turn) || turn <= 0) continue
    const reason = data?.reason && typeof data.reason === 'object' ? data.reason : null
    return { completedTurn: turn, failed: reason?.kind === 'error' }
  }
  return null
}

/**
 * 把一次 reading 动作应用到记录上，语义对齐官方 `SessionStatusService.mark()`：
 * - `unread`：只置 manualUnread，不动 readTurn；
 * - `read`：清 manualUnread，readTurn 最多推进到 completedTurn；
 * - `acknowledge`：只推进 readTurn，保留 manualUnread。
 *
 * @param {{completedTurn: number, failed: boolean, readTurn: number, manualUnread: boolean}} record
 * @param {{type: 'unread'|'read'|'acknowledge', throughTurn?: number}} action
 * @returns {{completedTurn: number, failed: boolean, readTurn: number, manualUnread: boolean}}
 */
export function applyReadAction(record, action) {
  const base = record ?? EMPTY_RECORD
  const type = action?.type
  if (type !== 'unread' && type !== 'read' && type !== 'acknowledge') return { ...base }
  const through = Number(action?.throughTurn)
  const target = Number.isFinite(through) ? through : base.completedTurn
  return {
    ...base,
    manualUnread: type === 'acknowledge' ? base.manualUnread : type === 'unread',
    readTurn:
      type === 'unread'
        ? base.readTurn
        : Math.max(base.readTurn, Math.min(target, base.completedTurn)),
  }
}

/**
 * @param {object} options
 * @param {(host: object, sessionId: string, limit: number, options: object) => Promise<object>} [options.readPage]
 * @param {{warn?: Function}} [options.logger]
 * @param {number} [options.timeoutMs]
 * @param {number} [options.concurrency]
 */
export function createReadingTracker({
  readPage = readRawPage,
  logger = null,
  timeoutMs = 8000,
  concurrency = 3,
} = {}) {
  /** @type {Map<string, {baseline: Map<string, object>, records: Map<string, object>, pending: Set<string>, rerun: Set<string>, noted: Map<string, string>}>} */
  const hosts = new Map()
  const queue = []
  let active = 0
  let stopped = false

  function hostState(hostId) {
    let state = hosts.get(hostId)
    if (!state) {
      state = {
        baseline: new Map(),
        records: new Map(),
        pending: new Set(),
        rerun: new Set(),
        noted: new Map(),
      }
      hosts.set(hostId, state)
    }
    return state
  }

  function keyOf(hostId, rawId) {
    return `${hostId}\u0000${rawId}`
  }

  function schedule(host, rawId, targetUpdatedAt) {
    if (stopped) return
    const state = hosts.get(host.id)
    if (!state) return
    const key = keyOf(host.id, rawId)
    if (state.pending.has(key)) {
      state.rerun.add(key)
      return
    }
    state.pending.add(key)
    // 删除后重新登记可能复用 hostId；状态对象标识这次登记的生命周期。
    queue.push({ host, hostId: host.id, state, rawId, targetUpdatedAt })
    pump()
  }

  function pump() {
    while (!stopped && active < concurrency && queue.length > 0) {
      const job = queue.shift()
      active += 1
      void inspect(job).finally(() => {
        active -= 1
        pump()
      })
    }
  }

  async function inspect(job) {
    const { state } = job
    if (stopped || hosts.get(job.hostId) !== state) return
    let result
    try {
      result = await readPage(job.host, job.rawId, DEFAULT_LIMIT, { timeoutMs })
    } catch (error) {
      result = { ok: false, code: 'unreachable', message: String(error?.message ?? error) }
    }
    if (stopped || hosts.get(job.hostId) !== state) return

    const key = keyOf(job.hostId, job.rawId)
    state.pending.delete(key)
    const rerun = state.rerun.delete(key)
    const baseline = state.baseline.get(job.rawId)

    if (result?.ok) {
      const outcome = lastTurnOutcome(result.records)
      if (outcome && state.baseline.has(job.rawId)) {
        const previous = state.records.get(job.rawId)
        if (
          !previous
          || previous.completedTurn !== outcome.completedTurn
          || previous.failed !== outcome.failed
        ) {
          state.records.set(job.rawId, {
            sessionId: job.rawId,
            completedTurn: outcome.completedTurn,
            failed: outcome.failed,
            readTurn: previous?.readTurn ?? 0,
            manualUnread: previous?.manualUnread ?? false,
          })
        }
      }
      // 读到的仍是这一版 `updatedAt` 才记为已检查；否则下一轮观察会再读一次，
      // 避免「读历史期间又结束一轮」被旧结果盖掉。
      if (baseline && baseline.updatedAt === job.targetUpdatedAt) {
        state.baseline.set(job.rawId, { ...baseline, inspectedAt: job.targetUpdatedAt })
      }
      state.noted.delete(key)
    } else {
      // 不推进 inspectedAt：下一轮 /state 还会满足 stale 条件，自动重试。
      const code = String(result?.code ?? 'error')
      if (state.noted.get(key) !== code) {
        state.noted.set(key, code)
        const message = String(result?.message ?? '').slice(0, 200)
        logger?.warn?.(`[multihost] ${job.hostId} 读取会话完成状态失败：${code} ${message}`)
      }
    }

    const latest = state.baseline.get(job.rawId)
    if (rerun && latest && latest.running !== true) {
      schedule(job.host, job.rawId, latest.updatedAt)
    }
  }

  /**
   * 每次成功的 `session/list` 后调用。
   *
   * 第一次见到某个会话只建基线，不读历史：进程刚启动/插件刚挂载时，过去的
   * 完成记录不该变成未读。之后只对「刚结束」或「结束后又变过」的会话读一次。
   *
   * @param {{id: string}} host
   * @param {Array<object>} items
   */
  function observe(host, items) {
    if (stopped || !host?.id) return
    const state = hostState(host.id)
    const seen = new Set()
    for (const item of Array.isArray(items) ? items : []) {
      const rawId = typeof item?.sessionId === 'string' ? item.sessionId : ''
      // 子代理会话不进侧栏，也不该为它们的每次活动去读一页历史。
      if (!rawId || item.blank === true || item.origin === 'subagent') continue
      seen.add(rawId)
      const running = item.running === true
      const updatedAt = Number(item.updatedAt) || 0
      const previous = state.baseline.get(rawId)
      if (!previous) {
        state.baseline.set(rawId, { running, updatedAt, inspectedAt: updatedAt })
        continue
      }
      const justEnded = previous.running === true && running === false
      const changed = updatedAt > previous.inspectedAt
      state.baseline.set(rawId, { running, updatedAt, inspectedAt: previous.inspectedAt })
      if (!running && (justEnded || changed)) schedule(host, rawId, updatedAt)
    }
    for (const rawId of [...state.baseline.keys()]) {
      if (seen.has(rawId)) continue
      state.baseline.delete(rawId)
      state.records.delete(rawId)
    }
  }

  /**
   * 把记录挂到 `/state` 的会话行上；没有记录的行原样返回。
   * 快照对象不能被缓存污染，所以只复制有变化的组/行。
   *
   * @param {string} hostId
   * @param {Array<object>} workspaces
   * @returns {Array<object>}
   */
  function decorate(hostId, workspaces) {
    const state = hosts.get(hostId)
    if (!state || state.records.size === 0 || !Array.isArray(workspaces)) return workspaces
    let changed = false
    const next = workspaces.map((workspace) => {
      let groupChanged = false
      const sessions = (workspace.sessions ?? []).map((session) => {
        const record = state.records.get(session.rawId)
        if (!record) return session
        groupChanged = true
        changed = true
        return { ...session, reading: { ...record } }
      })
      return groupChanged ? { ...workspace, sessions } : workspace
    })
    return changed ? next : workspaces
  }

  /**
   * 更新阅读状态；返回更新后的记录（没有记录且不是「标记未读」时返回 null）。
   *
   * @param {string} hostId
   * @param {string} rawId
   * @param {{type: 'unread'|'read'|'acknowledge', throughTurn?: number}} action
   * @returns {object | null}
   */
  function mark(hostId, rawId, action) {
    if (typeof hostId !== 'string' || typeof rawId !== 'string' || rawId === '') return null
    if (action?.type !== 'unread' && action?.type !== 'read' && action?.type !== 'acknowledge') return null
    const state = hostState(hostId)
    const current = state.records.get(rawId)
    if (!current && action.type !== 'unread') return null
    const next = {
      sessionId: rawId,
      ...applyReadAction(current ?? EMPTY_RECORD, action),
    }
    state.records.set(rawId, next)
    return next
  }

  function record(hostId, rawId) {
    return hosts.get(hostId)?.records.get(rawId) ?? null
  }

  function dropHost(hostId) {
    hosts.delete(hostId)
  }

  function stop() {
    stopped = true
    queue.length = 0
    hosts.clear()
  }

  return { observe, decorate, mark, record, dropHost, stop }
}

/**
 * 写入远端会话的已读/未读状态（`/hosts/<id>/sessions/<rawId>/reading` 路由）。
 *
 * 客户端在状态表接管时优先直连 `sessionStatus/mark`；直连失败以及自动标已读时
 * 走这条路由。这里先转发远端，再更新本机兼容记录：
 * - 远端写成功但本机没有兼容记录，也算成功——不能因为本机记录缺失就回 404，
 *   否则明明消掉的未读在客户端会被当成失败重试；
 * - 远端 `AUTH_REQUIRED` 不阻止本机记录更新，只有本机也没有记录时才把 401
 *   透出去；
 * - 其余远端失败（没有该端点 / 瞬断）退回本机兼容记录，保证离线也能消点。
 *
 * @param {object} options
 * @param {object} options.host 已登记的 Host。
 * @param {string} options.sessionId 远端裸 id。
 * @param {{type: 'unread'|'read'|'acknowledge', throughTurn?: number}} options.action
 * @param {(hostId: string, rawId: string, action: object) => object|null} options.mark
 *   本机兼容记录写入（peers.markReading）。
 * @param {(host: object, endpoint: string, args: object, options: object) => Promise<object>} [options.call]
 *   默认 callRpc；单测可注入。
 * @param {number} [options.timeoutMs]
 * @returns {Promise<{ok: boolean, status: number, body: object}>}
 */
export async function markRemoteReading({ host, sessionId, action, mark, call = callRpc, timeoutMs = 8000 }) {
  let remote = null
  if (host?.cookie?.header) {
    try {
      remote = await call(host, 'sessionStatus/mark', { sessionId, action }, { timeoutMs })
    } catch (error) {
      remote = { ok: false, code: CODE.UNREACHABLE, message: String(error?.message ?? error) }
    }
  }
  const record = mark(host.id, sessionId, action)
  if (record) return { ok: true, status: 200, body: { ok: true, reading: record } }
  if (remote?.ok) return { ok: true, status: 200, body: { ok: true } }
  if (remote?.code === CODE.AUTH_REQUIRED) {
    return { ok: false, status: 401, body: failure(CODE.AUTH_REQUIRED, remote.message) }
  }
  return { ok: false, status: 404, body: failure(CODE.BAD_REQUEST, '该会话还没有完成记录') }
}
