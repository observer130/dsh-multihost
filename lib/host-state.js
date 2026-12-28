/**
 * 每 Host 的唯一显式状态记录：配置、快照、探活代际与在途请求、退避和诊断。
 *
 * 以前 peers.js 用 hosts/snapshots/failures/nextAt/probes/registries/archiveNoted/
 * compatState 八个并行 Map 维护同一 Host 的不同字段；删除、失效或重加时要逐个清理，
 * 漏一个就会串到新实例。现在同一 Host 只有一条记录，所有状态转换都从这里走，
 * peers.js 保留为读写盘、探活调用、reading 生命周期和对外 API 的编排层。
 */

import { STATUS } from './codes.js'
import { nextDelayMs } from './probe.js'
import {
  groupSessions,
  subagentSessions,
  virtualSessionId,
  virtualWorkspaceId,
  workspaceName,
} from './identity.js'

/**
 * 仅供宿主内部使用；对外必须经过 publicHost。
 * @typedef {{header: string, savedAt: number}} HostCookie
 * @typedef {object} HostConfig
 * @property {string} id
 * @property {string} name
 * @property {string} origin
 * @property {number} order
 * @property {boolean} enabled
 * @property {string} [color]
 * @property {{allowSelfSigned: boolean, caFile: string|null}} tls
 * @property {string} token
 * @property {HostCookie|null} cookie
 * @typedef {Partial<Pick<HostConfig, 'name'|'order'|'enabled'|'token'> & HostConfig['tls']>} HostPatch
 * @typedef {{next: HostConfig, changed: boolean, tokenChanged: boolean, shouldProbe: boolean}} HostUpdate
 */

/**
 * @typedef {object} HostSnapshot
 * @property {string} hostId
 * @property {(typeof STATUS)[keyof typeof STATUS]} status
 * @property {string|null} code
 * @property {string} message
 * @property {number} latencyMs
 * @property {number} fetchedAt 最近一次成功或本地回显的时间；失败不刷新。
 * @property {boolean} stale
 * @property {string|null} [registryError] 缓存恢复时两个诊断字段均缺省。
 * @property {string|null} [compatError]
 * @property {import('./identity.js').WorkspaceGroup[]} workspaces
 * @property {import('./identity.js').SubagentRow[]} subagents
 */

/**
 * generation 隔离配置变更；revision 隔离同一代际中晚到的探活和本地回显。
 * @typedef {{generation: symbol, revision: number}} ProbeToken
 * @typedef {ProbeToken & {pending: Promise<void>|null, streams: Set<() => void>}} ProbeState
 * @typedef {import('./probe.js').ProbeSuccess} ProbeSuccess
 * @typedef {Partial<Pick<ProbeSuccess, 'compatError'|'registryError'|'registry'|'archiveError'>>} ProbeDiagnostics
 * @typedef {Pick<ProbeSuccess, 'items'|'latencyMs'> & ProbeDiagnostics & {probeIntervalMs: number}} ProbeUpdate
 * @typedef {object} HostRecord
 * @property {HostConfig} host
 * @property {HostSnapshot|null} snapshot
 * @property {ProbeState} probe
 * @property {number} failures
 * @property {number} nextAt
 * @property {import('./identity.js').WorkspaceRegistry|null} registry
 * @property {string|null} archiveNoted
 * @property {string|null} compat null 表示未检查，'ok' 表示兼容，否则为错误描述。
 */

/**
 * 回显只消费 RPC 的部分字段；其他结果原样忽略。
 * @typedef {object} LocalEcho
 * @property {string} endpoint
 * @property {{request?: {sessionId?: string, workspaceId?: string, title?: string}}} [args]
 * @property {{sessionId?: string, workspace?: Partial<import('./identity.js').RegistryWorkspace>, workspaceIds?: string[], newlyArchivedSessionIds?: string[]}|null} [value]
 */

export function compareHostsByOrder(a, b) {
  return (Number(a.order) || 0) - (Number(b.order) || 0) || a.name.localeCompare(b.name)
}

/** @returns {ProbeState} */
function createProbe() {
  return {
    generation: Symbol('multihost-probe'),
    revision: 0,
    pending: null,
    streams: new Set(),
  }
}

/** @param {string} hostId @returns {HostSnapshot} */
function emptySnapshot(hostId) {
  return {
    hostId,
    status: STATUS.UNREACHABLE,
    code: null,
    message: '尚未探活',
    latencyMs: 0,
    fetchedAt: 0,
    stale: true,
    registryError: null,
    compatError: null,
    workspaces: [],
    subagents: [],
  }
}

/**
 * @param {HostConfig} host
 * @param {HostSnapshot|null} snapshot
 * @returns {HostRecord}
 */
function createRecord(host, snapshot) {
  return {
    host,
    snapshot,
    probe: createProbe(),
    failures: 0,
    nextAt: 0,
    registry: null,
    archiveNoted: null,
    compat: null,
  }
}

/**
 * 创建一个 Host 状态仓库。每 Host 一条记录，所有转换都返回/保留显式结果，
 * 不暴露记录本身；`now`/`random` 可注入，便于覆盖退避与代际边界。
 *
 * @param {{now?: () => number, random?: () => number, onWarn?: (message: string) => void}} [options]
 */
export function createHostStore({ now = Date.now, random = Math.random, onWarn = () => {} } = {}) {
  /** @type {Map<string, HostRecord>} */
  const records = new Map()

  function has(id) {
    return records.has(id)
  }

  function size() {
    return records.size
  }

  function getHost(id) {
    return records.get(id)?.host ?? null
  }

  function getEnabledHost(id) {
    const host = records.get(id)?.host
    return host?.enabled === true ? host : null
  }

  /** 注册表写盘用：Map 插入序的 Host 配置对象。 */
  function hosts() {
    return [...records.values()].map((record) => record.host)
  }

  function hostsInOrder() {
    return hosts().sort(compareHostsByOrder)
  }

  /** @param {HostConfig} host @param {{snapshot?: HostSnapshot|null}} [options] */
  function add(host, { snapshot = null } = {}) {
    if (records.has(host.id)) throw new Error(`Host 记录已存在：${host.id}`)
    records.set(host.id, createRecord(host, snapshot))
    return host
  }

  /** @param {string} id @returns {HostSnapshot} */
  function snapshotOf(id) {
    return records.get(id)?.snapshot ?? emptySnapshot(id)
  }

  function cacheEntries() {
    const entries = {}
    for (const [id, record] of records) {
      const snap = record.snapshot
      if (!snap) continue
      entries[id] = {
        status: snap.status,
        code: snap.code,
        message: snap.message,
        latencyMs: snap.latencyMs,
        fetchedAt: snap.fetchedAt,
        workspaces: snap.workspaces,
        subagents: snap.subagents ?? [],
      }
    }
    return entries
  }

  /** @param {string} id @param {HostPatch} patch @returns {HostUpdate|null} */
  function prepareHostUpdate(id, patch) {
    const record = records.get(id)
    if (!record) return null
    const host = record.host
    const next = { ...host, tls: { ...host.tls } }
    if (patch?.name != null) next.name = String(patch.name).trim() || host.origin
    if (patch?.order != null && Number.isFinite(Number(patch.order))) next.order = Number(patch.order)
    if (patch?.enabled != null) next.enabled = patch.enabled === true
    if (patch?.allowSelfSigned != null) next.tls.allowSelfSigned = patch.allowSelfSigned === true
    if (patch?.caFile !== undefined) {
      next.tls.caFile = typeof patch.caFile === 'string' && patch.caFile.trim() ? patch.caFile.trim() : null
    }
    if (patch?.token != null) next.token = String(patch.token).trim()
    const tokenChanged = next.token !== host.token
    if (tokenChanged) next.cookie = null
    const changed = tokenChanged || next.enabled !== host.enabled ||
      next.tls.allowSelfSigned !== host.tls.allowSelfSigned || next.tls.caFile !== host.tls.caFile
    return {
      next,
      changed,
      tokenChanged,
      shouldProbe: changed || patch?.token != null || patch?.enabled === true,
    }
  }

  /** @param {string} id @param {HostUpdate} plan @returns {HostConfig|null} */
  function commitHostUpdate(id, plan) {
    const record = records.get(id)
    if (!record) return null
    // 写盘期间探活可能已刷新 Cookie；除非换了令牌，否则保留新值。
    if (!plan.tokenChanged) plan.next.cookie = record.host.cookie
    Object.assign(record.host, plan.next)
    if (plan.changed) invalidateRecord(record)
    return record.host
  }

  /** @param {string} id @returns {symbol|null} */
  function captureGeneration(id) {
    const record = records.get(id)
    return record?.host?.enabled ? record.probe.generation : null
  }

  /** @param {string} id @param {HostCookie|null} cookie @param {symbol|null} generation @returns {boolean} */
  function setCookie(id, cookie, generation) {
    const record = records.get(id)
    if (!record || record.probe.generation !== generation) return false
    record.host.cookie = cookie
    return true
  }

  /** @param {string} id @param {() => void} close @returns {(() => boolean)|undefined} */
  function trackStream(id, close) {
    if (!captureGeneration(id)) {
      close()
      return undefined
    }
    const streams = records.get(id).probe.streams
    streams.add(close)
    return () => streams.delete(close)
  }

  /** @param {HostRecord} record */
  function invalidateRecord(record) {
    const streams = record.probe.streams
    // 先换掉代际：旧在途探活/请求检查 generation 时立刻失效；关闭流时旧 untrack
    // 只会碰旧 Set，不会影响新代际里登记的流。
    record.probe = createProbe()
    for (const close of streams) {
      try {
        close()
      } catch {
        onWarn('[multihost] 流关闭失败')
      }
    }
    record.compat = null
    record.failures = 0
    record.nextAt = 0
  }

  function invalidateProbe(id) {
    const record = records.get(id)
    if (record) invalidateRecord(record)
  }

  function invalidateAllProbes() {
    for (const record of records.values()) invalidateRecord(record)
  }

  function remove(id) {
    const record = records.get(id)
    if (!record) return false
    // 与旧实现一致：先摘掉配置，再关闭流并清运行时字段，保证 close 回调里读不到旧 Host。
    records.delete(id)
    invalidateRecord(record)
    return true
  }

  /**
   * @param {string} id
   * @param {(token: ProbeToken) => Promise<void>} start
   * @returns {Promise<void>|undefined} 同一代际的并发调用复用在途任务。
   */
  function beginProbe(id, start) {
    const record = records.get(id)
    if (!record) return undefined
    const probe = record.probe
    if (!probe.pending) {
      const token = { generation: probe.generation, revision: probe.revision }
      probe.pending = start(token).finally(() => {
        probe.pending = null
      })
    }
    return probe.pending
  }

  function revisionOf(id) {
    return records.get(id)?.probe.revision ?? 0
  }

  function compatOf(id) {
    return records.get(id)?.compat ?? null
  }

  function resetFailures(id) {
    const record = records.get(id)
    if (record) record.failures = 0
  }

  function setNextAt(id, at) {
    const record = records.get(id)
    if (record) record.nextAt = at
  }

  /** 取出本轮到期的 Host，并先占住下一轮时间窗口防止重入。 */
  function dueHosts(at, timeoutMs) {
    const due = []
    for (const record of records.values()) {
      if (!record.host.enabled) continue
      if (record.nextAt > at) continue
      record.nextAt = at + timeoutMs
      due.push(record.host)
    }
    return due
  }

  /**
   * @param {string} id
   * @param {ProbeUpdate} result
   * @returns {{archiveWarning: string|null}|null}
   */
  function recordProbeSuccess(id, {
    items,
    latencyMs,
    compatError = null,
    registryError = null,
    registry = null,
    archiveError = null,
    probeIntervalMs,
  }) {
    const record = records.get(id)
    if (!record) return null
    if (compatError) record.compat = compatError
    else if (record.compat !== 'ok') record.compat = 'ok'
    record.failures = 0
    const at = now()
    record.nextAt = at + probeIntervalMs
    let archiveWarning = null
    if (registry) {
      record.registry = registry
      record.archiveNoted = null
    } else if (archiveError && record.archiveNoted !== archiveError) {
      record.archiveNoted = archiveError
      archiveWarning = archiveError
    }
    record.snapshot = {
      hostId: id,
      status: STATUS.ONLINE,
      code: null,
      message: '',
      latencyMs,
      fetchedAt: at,
      stale: false,
      // baseline 读失败的原因：客户端据此解释「工作区菜单为什么不可用」
      registryError: registryError ?? null,
      // 版本兼容探测的结论：非空时侧栏提示「远端 dsh 可能不兼容」
      compatError: compatError ?? null,
      workspaces: groupSessions(id, items, record.registry ?? null),
      // 子代理会话不进侧栏，但中栏的子代理面板要它们的标题/用量/父地址。
      subagents: subagentSessions(id, items),
    }
    return { archiveWarning }
  }

  /**
   * @param {string} id
   * @param {Omit<import('./probe.js').ProbeFailure, 'ok'> & {probeIntervalMs: number}} result
   */
  function recordProbeFailure(id, { status, code, message, latencyMs, probeIntervalMs }) {
    const record = records.get(id)
    if (!record) return
    const count = record.failures + 1
    record.failures = count
    const at = now()
    record.nextAt = at + nextDelayMs(count, { baseMs: probeIntervalMs, random })
    const previous = record.snapshot
    record.snapshot = {
      hostId: id,
      status,
      code,
      message,
      latencyMs,
      fetchedAt: previous?.fetchedAt ?? 0,
      stale: true,
      registryError: previous?.registryError ?? null,
      compatError: record.compat === 'ok' ? null : (record.compat ?? null),
      workspaces: previous?.workspaces ?? [],
      subagents: previous?.subagents ?? [],
    }
  }

  function hasSession(id, rawId) {
    if (!records.has(id) || typeof rawId !== 'string' || !rawId) return false
    const snap = snapshotOf(id)
    for (const row of snap.subagents ?? []) {
      if (row?.rawId === rawId) return true
    }
    for (const workspace of snap.workspaces ?? []) {
      for (const session of workspace?.sessions ?? []) {
        if (session?.rawId === rawId) return true
      }
    }
    return false
  }

  /** @param {string} id @param {LocalEcho} echo @returns {boolean} */
  function applyLocalEcho(id, { endpoint, args, value }) {
    const record = records.get(id)
    if (!record || !record.snapshot) return false
    const at = now()
    const next = applyEchoToWorkspaces({
      hostId: id,
      workspaces: record.snapshot.workspaces ?? [],
      endpoint,
      args,
      value,
      now: at,
    })
    if (!next) return false
    record.probe.revision += 1
    record.snapshot = { ...record.snapshot, workspaces: next, fetchedAt: at }
    return true
  }

  return {
    has,
    size,
    getHost,
    getEnabledHost,
    hosts,
    hostsInOrder,
    add,
    remove,
    snapshotOf,
    cacheEntries,
    prepareHostUpdate,
    commitHostUpdate,
    captureGeneration,
    setCookie,
    trackStream,
    invalidateProbe,
    invalidateAllProbes,
    beginProbe,
    revisionOf,
    compatOf,
    resetFailures,
    setNextAt,
    dueHosts,
    recordProbeSuccess,
    recordProbeFailure,
    hasSession,
    applyLocalEcho,
  }
}

/**
 * 纯函数：把一次 RPC 的结果映射到工作区快照上。
 *
 * 与 `lib/rpc.js` 的白名单对齐：每个白名单端点要么在这里有映射，要么在单测的
 * 「不需要更新快照」清单里登记，防止新增端点时漏网。
 * 只处理「侧栏立刻可见」的状态；内容类变化（会话正文、队列、模型）由会话绑定
 * 自己的通道负责，不走这里。
 *
 * @param {LocalEcho & {hostId: string, workspaces: HostSnapshot['workspaces'], now?: number}} input
 * @returns {HostSnapshot['workspaces']|null} 新的工作区数组；无需改动时返回 null
 */
export function applyEchoToWorkspaces({ hostId, workspaces, endpoint, args, value, now = Date.now() }) {
  const request = args?.request ?? {}
  const asString = (v) => (typeof v === 'string' && v ? v : null)
  const sessionId = asString(request.sessionId)
  const workspaceId = asString(request.workspaceId)
  let list = workspaces ?? []
  let changed = false
  const commit = (next) => {
    list = next
    changed = true
  }

  /** 对所有工作区里的会话做补丁（无实际字段变化时不算改动） */
  const patchSessions = (match, patch) => {
    let any = false
    const next = list.map((ws) => {
      let wsChanged = false
      const sessions = (ws.sessions ?? []).map((s) => {
        if (!match(s)) return s
        const merged = { ...s }
        let diff = false
        for (const [key, v] of Object.entries(patch)) {
          if (v === undefined || merged[key] === v) continue
          merged[key] = v
          diff = true
        }
        if (!diff) return s
        wsChanged = true
        return merged
      })
      if (!wsChanged) return ws
      any = true
      return { ...ws, sessions }
    })
    if (any) commit(next)
    return any
  }

  /** 对匹配的工作区做补丁（补丁返回同一对象时不算改动） */
  const patchWorkspace = (match, patch) => {
    let any = false
    const next = list.map((ws) => {
      if (!match(ws)) return ws
      const patched = patch(ws)
      if (patched !== ws) any = true
      return patched
    })
    if (any) commit(next)
    return any
  }

  const makeBlankRow = (rawId) => ({
    id: virtualSessionId(hostId, rawId),
    rawId,
    title: null,
    lastActivityAt: now,
    running: false,
    blank: true,
    archived: false,
    pinned: false,
  })

  /** 往工作区插一行；afterRawId 给出时插在它后面，否则插最前 */
  const insertSession = (wsId, rawId, afterRawId) => {
    if (!wsId || !rawId) return false
    return patchWorkspace(
      (ws) => ws.workspaceId === wsId,
      (ws) => {
        const sessions = ws.sessions ?? []
        if (sessions.some((s) => s.rawId === rawId)) return ws
        const row = makeBlankRow(rawId)
        const index = afterRawId ? sessions.findIndex((s) => s.rawId === afterRawId) : -1
        const nextSessions =
          index >= 0 ? [...sessions.slice(0, index + 1), row, ...sessions.slice(index + 1)] : [row, ...sessions]
        return { ...ws, sessions: nextSessions }
      },
    )
  }

  switch (endpoint) {
    case 'workspace/archiveAllSessions': {
      // 批量归档：只认远端返回的「本次新归档」id（已归档的不在其中），
      // 官方语义是归档的同时清掉置顶。
      const ids = Array.isArray(value?.newlyArchivedSessionIds)
        ? value.newlyArchivedSessionIds.filter((id) => typeof id === 'string' && id !== '')
        : []
      if (ids.length === 0) break
      const archived = new Set(ids)
      patchSessions((s) => archived.has(s.rawId), { archived: true, pinned: false })
      break
    }
    case 'workspace/archiveSession':
      if (sessionId) patchSessions((s) => s.rawId === sessionId, { archived: true })
      break
    case 'workspace/unarchiveSession':
      if (sessionId) patchSessions((s) => s.rawId === sessionId, { archived: false })
      break
    case 'workspace/pinSession':
      if (sessionId) patchSessions((s) => s.rawId === sessionId, { pinned: true })
      break
    case 'workspace/unpinSession':
      if (sessionId) patchSessions((s) => s.rawId === sessionId, { pinned: false })
      break
    case 'session/rename':
      if (sessionId && typeof request.title === 'string') {
        patchSessions((s) => s.rawId === sessionId, { title: request.title })
      }
      break
    // 发消息 / 停止：侧栏要立刻看到 running 点与「最近活动」排序变化
    case 'session/prompt':
      if (sessionId) patchSessions((s) => s.rawId === sessionId, { running: true, lastActivityAt: now })
      break
    case 'session/cancel':
      if (sessionId) patchSessions((s) => s.rawId === sessionId, { running: false })
      break
    case 'session/create':
      insertSession(workspaceId, asString(value?.sessionId))
      break
    case 'session/fork': {
      // 新会话和原会话同一个工作区，紧跟原会话之后
      const created = asString(value?.sessionId)
      if (created && sessionId) {
        const owner = list.find((ws) => (ws.sessions ?? []).some((s) => s.rawId === sessionId))
        if (owner) insertSession(owner.workspaceId, created, sessionId)
      }
      break
    }
    case 'workspace/rename': {
      const renamed = asString(value?.workspace?.title) ?? (typeof request.title === 'string' ? request.title : null)
      if (workspaceId && renamed) {
        patchWorkspace(
          (ws) => ws.workspaceId === workspaceId,
          (ws) => ({ ...ws, name: renamed }),
        )
      }
      break
    }
    case 'workspace/delete':
      if (workspaceId) {
        const next = list.filter((ws) => ws.workspaceId !== workspaceId)
        if (next.length !== list.length) commit(next)
      }
      break
    case 'workspace/create': {
      // 新建工作区：注册表里的 workspaceId 只有这一步拿得到
      const created = value?.workspace
      const wsId = asString(created?.workspaceId)
      const wsPath = asString(created?.path)
      if (!wsId || !wsPath) break
      if (list.some((ws) => ws.workspaceId === wsId)) break
      const environmentId = asString(created?.defaultEnvironmentId)
      const environment = environmentId
        ? {
            environmentId,
            resources: [{ kind: 'dir', path: wsPath }],
            ...(asString(created?.createdAt) ? { createdAt: created.createdAt } : {}),
            ...(asString(created?.updatedAt) ? { updatedAt: created.updatedAt } : {}),
          }
        : null
      commit([
        {
          // 与 identity.groupSessions 的 registry 模式保持同一个虚拟 id：
          // 用 wsPath 会在下一次探活换成 wsId，侧栏的折叠账本/选中态会跟着重置。
          id: virtualWorkspaceId(hostId, wsId),
          name: asString(created?.title) || workspaceName(wsPath),
          cwd: wsPath,
          workspaceId: wsId,
          ...(environmentId ? { defaultEnvironmentId: environmentId } : {}),
          ...(environment ? { environment } : {}),
          sessions: [],
        },
        ...list,
      ])
      break
    }
    case 'workspace/updateEnvironment': {
      // 0.4.0：用户在工作区编辑对话框里改文件夹列表；马上把主目录/资源更新到侧栏缓存。
      const updated = value?.environment
      const environmentId = asString(updated?.environmentId) || asString(request?.environmentId)
      if (!environmentId) break
      const resources = (Array.isArray(updated?.resources) ? updated.resources : [])
        .filter((resource) => resource && typeof resource.path === 'string' && resource.path)
        .map((resource) => ({ kind: typeof resource.kind === 'string' ? resource.kind : 'dir', path: resource.path }))
      if (resources.length === 0) break
      const main = asString(resources[0]?.path)
      patchWorkspace(
        (ws) =>
          asString(ws?.environment?.environmentId) === environmentId
          || asString(ws?.defaultEnvironmentId) === environmentId,
        (ws) => ({
          ...ws,
          ...(main ? { cwd: main } : {}),
          environment: {
            environmentId,
            resources,
            ...(asString(updated?.createdAt) || asString(ws?.environment?.createdAt)
              ? { createdAt: updated?.createdAt ?? ws?.environment?.createdAt }
              : {}),
            ...(asString(updated?.updatedAt) ? { updatedAt: updated.updatedAt } : {}),
          },
        }),
      )
      break
    }
    case 'workspace/insertBefore': {
      // 工作区级手工排序：返回完整顺序，照它重排（列表外的追加末尾）
      const order = Array.isArray(value?.workspaceIds) ? value.workspaceIds : null
      if (!order) break
      const byId = new Map(list.map((ws) => [ws.workspaceId, ws]))
      const ordered = order.map((id) => byId.get(id)).filter(Boolean)
      if (ordered.length === 0) break
      commit([...ordered, ...list.filter((ws) => !order.includes(ws.workspaceId))])
      break
    }
    case 'workspace/insertSessionBefore': {
      // 组内手工排序：按返回的 sessionIds 重排（未 accounted 的保持原序追加）
      const updated = value?.workspace
      const targetId = asString(updated?.workspaceId)
      const order = Array.isArray(updated?.sessionIds) ? updated.sessionIds : null
      if (!targetId || !order) break
      patchWorkspace(
        (ws) => ws.workspaceId === targetId,
        (ws) => {
          const sessions = ws.sessions ?? []
          const byRaw = new Map(sessions.map((s) => [s.rawId, s]))
          const ordered = order.map((id) => byRaw.get(id)).filter(Boolean)
          if (ordered.length === 0) return ws
          return { ...ws, sessions: [...ordered, ...sessions.filter((s) => !order.includes(s.rawId))] }
        },
      )
      break
    }
    default:
      return null
  }

  return changed ? list : null
}
