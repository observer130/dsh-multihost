/**
 * Host 集合的编排层：注册表/缓存读写、探活调度、reading 子模型生命周期与对外 API。
 *
 * 每 Host 的配置与运行时状态统一由 `lib/host-state.js` 的单条记录持有；
 * 这里只负责「什么时候做什么」，不再并行维护同一 Host 的多份 Map。
 */

import { CODE, STATUS } from './codes.js'
import {
  isCacheFresh,
  publicHost,
  readCache,
  readRegistry,
  writeCache,
  writeRegistry,
} from './config.js'
import { compareHostsByOrder, createHostStore } from './host-state.js'
import { hostIdFromOrigin, normalizeOrigin } from './identity.js'
import { probeHost } from './probe.js'
import { createReadingTracker } from './reading.js'

/**
 * @typedef {import('./host-state.js').HostConfig} HostConfig
 * @typedef {import('./host-state.js').HostPatch} HostPatch
 * @typedef {import('./host-state.js').LocalEcho} LocalEcho
 * @typedef {{origin: string} & Pick<HostPatch, 'name'|'token'|'allowSelfSigned'|'caFile'>} NewHost
 * @typedef {ReturnType<typeof publicHost>} PublicHost
 * @typedef {ReturnType<typeof import('./reading.js').applyReadAction>} ReadingRecord
 * @typedef {import('./identity.js').SessionRow & {reading?: ReadingRecord}} PublicSession
 * @typedef {Omit<import('./identity.js').WorkspaceGroup, 'sessions'> & {sessions: PublicSession[]}} PublicWorkspace
 * @typedef {Omit<Required<import('./host-state.js').HostSnapshot>, 'workspaces'>} StateFields
 * @typedef {PublicHost & StateFields & {workspaces: PublicWorkspace[]}} PublicHostState
 * @typedef {{ok: true, hosts: PublicHostState[]}} PeerState
 */

// 兼容旧调用方：回写映射移入 host-state，但仍从 peers 导出。
export { applyEchoToWorkspaces } from './host-state.js'

const COLORS = ['teal', 'blue', 'purple', 'orange', 'pink', 'green']
const CACHE_FLUSH_MS = 30 * 1000

function nowMs() {
  return Date.now()
}

function publicError(message) {
  return String(message ?? '').slice(0, 300)
}

/**
 * @param {object} options
 * @param {{probeIntervalMs: number, requestTimeoutMs: number}} options.config
 * @param {{info: (message: string) => void, warn: (message: string) => void}} options.logger
 * @param {typeof probeHost} [options.probe]
 */
export function createPeers({ config, logger, probe = probeHost }) {
  const store = createHostStore({
    now: nowMs,
    random: () => Math.random(),
    onWarn: (message) => logger.warn(message),
  })

  let timer = null
  let disposed = false
  let cacheDirty = false
  let lastFlush = 0

  const probeIntervalMs = config.probeIntervalMs
  const requestTimeoutMs = config.requestTimeoutMs
  /**
   * 联邦会话的完成/失败记录只存在内存里（与官方 Host 的 reading records 一致），
   * 由 `/state` 动态挂到会话行上，不写进缓存。
   */
  const reading = createReadingTracker({ logger, timeoutMs: requestTimeoutMs })

  //#region 装载与持久化

  async function load() {
    const registry = await readRegistry()
    if (registry.corrupt) {
      logger.warn(
        registry.corruptBackup
          ? `[multihost] 注册表损坏，已备份到 ${registry.corruptBackup}，本轮按空注册表启动`
          : '[multihost] 注册表损坏且无法备份，本轮按空注册表启动（下次写入会覆盖坏文件）',
      )
    }
    const cache = await readCache()
    for (const [index, raw] of registry.hosts.entries()) {
      let id = raw.id
      if (!id) {
        try {
          id = hostIdFromOrigin(raw.origin)
        } catch {
          continue
        }
      }
      if (store.has(id)) continue
      const host = { ...raw, id, order: Number.isFinite(raw.order) ? raw.order : index }
      const entry = cache.hosts?.[id]
      const snapshot = entry && isCacheFresh(entry)
        ? {
            hostId: id,
            status: entry.status || STATUS.UNREACHABLE,
            code: entry.code ?? null,
            message: entry.message ?? '',
            latencyMs: Number(entry.latencyMs) || 0,
            fetchedAt: Number(entry.fetchedAt) || 0,
            stale: true,
            workspaces: Array.isArray(entry.workspaces) ? entry.workspaces : [],
            subagents: Array.isArray(entry.subagents) ? entry.subagents : [],
          }
        : null
      store.add(host, { snapshot })
    }
    logger.info(`[multihost] 载入 ${store.size()} 个 Host`)
  }

  function markCacheDirty() {
    cacheDirty = true
  }

  async function flushCache(force = false) {
    if (!cacheDirty) return
    const now = nowMs()
    if (!force && now - lastFlush < CACHE_FLUSH_MS) return
    const hostsCache = store.cacheEntries()
    cacheDirty = false
    lastFlush = now
    try {
      await writeCache({ hosts: hostsCache })
    } catch (error) {
      markCacheDirty() // 保留节流，下一轮即使没有新快照也要重试。
      logger.warn(`[multihost] 写缓存失败：${publicError(error?.message ?? error)}`)
    }
  }

  // 文件队列保证写入顺序；此处串行整个读改写事务，避免并发操作基于同一份旧状态。
  let registryTail = Promise.resolve()
  /**
   * @template T
   * @param {() => Promise<T>} operation
   * @returns {Promise<T>}
   */
  function serializeRegistry(operation) {
    const result = registryTail.then(operation)
    registryTail = result.then(() => {}, () => {})
    return result
  }

  /** @param {HostConfig[]} rows @returns {Promise<void>} */
  async function saveRegistry(rows) {
    try {
      await writeRegistry({ version: 1, hosts: rows.sort(compareHostsByOrder) })
    } catch {
      const error = new Error('主机配置保存失败')
      error.code = 'registry-write-failed'
      throw error
    }
  }

  // Cookie 是派生状态，不阻断探活；轮到任务时才取最新配置，避免复活已删除的主机。
  function persistHosts() {
    return serializeRegistry(() => saveRegistry(store.hosts())).catch(() => {
      logger.warn('[multihost] Cookie 保存失败')
    })
  }

  //#endregion

  //#region 探活编排

  /** @param {string} id @returns {symbol|null} */
  function captureGeneration(id) {
    return disposed ? null : store.captureGeneration(id)
  }

  /** @param {string} id @returns {HostConfig|null} */
  function enabledHostOf(id) {
    return disposed ? null : store.getEnabledHost(id)
  }

  /** @param {string} id @param {() => void} close @returns {(() => boolean)|undefined} */
  function trackStream(id, close) {
    if (disposed) {
      close()
      return undefined
    }
    return store.trackStream(id, close)
  }

  /**
   * @param {string} id
   * @param {HostConfig['cookie']} cookie
   * @param {symbol|null} generation
   * @returns {boolean}
   */
  function setHostCookie(id, cookie, generation) {
    return disposed ? false : store.setCookie(id, cookie, generation)
  }

  /** @param {HostConfig} host @returns {Promise<void>|undefined} */
  function runProbe(host) {
    if (disposed || !host.enabled || store.getHost(host.id) !== host) return
    return store.beginProbe(host.id, (entry) => executeProbe(host, entry))
  }

  /**
   * @param {HostConfig} host
   * @param {import('./host-state.js').ProbeToken} entry
   * @returns {Promise<void>}
   */
  async function executeProbe(host, entry) {
    const revision = entry.revision
    const request = structuredClone(host)
    const result = await probe(request, {
      timeoutMs: requestTimeoutMs,
      // 只在还没探到 'ok' 时做一次深端点检查，避免每 5s 都多打一次 RPC
      checkCompat: store.compatOf(host.id) !== 'ok',
    })
    if (captureGeneration(host.id) !== entry.generation) return
    const current = store.getHost(host.id)
    if (store.revisionOf(host.id) !== revision) {
      // RPC 写操作已经产生本地回显时，丢弃旧探活的工作区快照；下一轮会读取真实值。
      store.setNextAt(host.id, nowMs())
      return
    }

    if (result.ok) {
      const { archiveWarning } = store.recordProbeSuccess(host.id, {
        items: result.items,
        latencyMs: result.latencyMs,
        compatError: result.compatError ?? null,
        registryError: result.registryError ?? null,
        registry: result.registry ?? null,
        archiveError: result.archiveError ?? null,
        probeIntervalMs,
      })
      if (archiveWarning) {
        logger.warn(`[multihost] ${host.name} workspace baseline 读取失败：${publicError(archiveWarning)}`)
      }
      // 首次见到只建基线；只有 running 刚结束或结束后又变过才读历史。
      reading.observe(current, result.items)
      if (result.cookieRefreshed && result.cookie) {
        if (store.setCookie(host.id, result.cookie, entry.generation)) await persistHosts()
      }
      markCacheDirty()
      await flushCache()
    } else {
      store.recordProbeFailure(host.id, {
        status: result.status,
        code: result.code,
        message: publicError(result.message),
        latencyMs: result.latencyMs,
        probeIntervalMs,
      })
      if (result.code === CODE.AUTH_REQUIRED) {
        if (store.setCookie(host.id, null, entry.generation)) await persistHosts()
      }
      logger.warn(`[multihost] ${host.name} 探活失败：${result.code} ${publicError(result.message)}`)
    }
  }

  function tick() {
    if (disposed) return
    const now = nowMs()
    for (const host of store.dueHosts(now, requestTimeoutMs)) {
      void runProbe(host)
    }
    void flushCache()
  }

  function start() {
    if (timer) return
    timer = setInterval(tick, 1000)
    timer.unref?.()
    tick()
    return () => stop()
  }

  function stop() {
    disposed = true
    store.invalidateAllProbes()
    if (timer) clearInterval(timer)
    timer = null
    reading.stop()
    void flushCache(true)
  }

  //#endregion

  //#region 对外状态与增删改

  /** @returns {PeerState} */
  function state() {
    const list = store.hostsInOrder().map((host) => {
      const snap = store.snapshotOf(host.id)
      return {
        ...publicHost(host),
        status: host.enabled ? snap.status : STATUS.DISABLED,
        code: snap.code,
        message: snap.message,
        latencyMs: snap.latencyMs,
        fetchedAt: snap.fetchedAt,
        stale: snap.stale,
        // 空字符串/undefined 都归一成 null，客户端只判真假
        registryError: snap.registryError ?? null,
        compatError: snap.compatError ?? null,
        workspaces: reading.decorate(host.id, snap.workspaces),
        subagents: snap.subagents ?? [],
      }
    })
    return {
      ok: true,
      hosts: list,
    }
  }

  /** @param {NewHost} input @returns {Promise<PublicHost>} */
  async function addHost(input) {
    const origin = normalizeOrigin(input?.origin)
    const id = hostIdFromOrigin(origin)
    if (store.has(id)) {
      const error = new Error('该地址已登记')
      error.code = 'duplicate'
      throw error
    }
    const host = {
      id,
      name: String(input?.name ?? '').trim() || origin,
      origin,
      order: store.size(),
      enabled: true,
      color: COLORS[store.size() % COLORS.length],
      tls: {
        allowSelfSigned: input?.allowSelfSigned === true,
        caFile: typeof input?.caFile === 'string' && input.caFile.trim() ? input.caFile.trim() : null,
      },
      token: String(input?.token ?? '').trim(),
      cookie: null,
    }
    await saveRegistry([...store.hosts(), host])
    store.add(host)
    void runProbe(host)
    return publicHost(host)
  }

  /** @param {string} id @param {HostPatch} patch @returns {Promise<PublicHost|null>} */
  async function updateHost(id, patch) {
    const plan = store.prepareHostUpdate(id, patch)
    if (!plan) return null
    const host = store.getHost(id)
    await saveRegistry(store.hosts().map((row) => (row === host ? plan.next : row)))
    // 写盘期间探活可能已刷新 Cookie，除非换了令牌，否则保留新值。
    const updated = store.commitHostUpdate(id, plan)
    if (!updated) return null
    if (plan.changed) reading.dropHost(id)
    if (plan.shouldProbe) void runProbe(updated)
    return publicHost(updated)
  }

  /** @param {string} id @returns {Promise<boolean>} */
  async function removeHost(id) {
    if (!store.has(id)) return false
    await saveRegistry(store.hosts().filter((host) => host.id !== id))
    store.remove(id)
    reading.dropHost(id)
    markCacheDirty()
    await flushCache(true)
    return true
  }

  /** @param {string} id @returns {Promise<PeerState|null>} */
  async function probeNow(id) {
    const host = store.getHost(id)
    if (!host) return null
    if (!host.enabled) return state()
    store.resetFailures(id)
    await runProbe(host)
    return state()
  }

  /**
   * 写操作成功后**就地更新快照**。
   *
   * 否则会出现「改标题 / 归档 / 删工作区点了要等 5s 以上」：根因不是 RPC 慢，
   * 而是 `/state` 的内容来自探活快照，探活 5s 一轮，客户端操作完重拉 `/state`
   * 拿到的仍是旧快照。
   *
   * 这里在 RPC 成功后直接把结果打到快照上，客户端下一次 `/state` 立刻正确；
   * 随后的探活会用远端真实数据覆盖（幂等，不会跑偏）。
   *
   * @param {string} hostId
   * @param {string} endpoint
   * @param {LocalEcho['args']} args
   * @param {LocalEcho['value']} value
   * @param {symbol|null} [generation]
   * @returns {boolean} 是否改动了快照
   */
  function applyLocalEcho(hostId, endpoint, args, value, generation = captureGeneration(hostId)) {
    if (!generation || generation !== captureGeneration(hostId)) return false
    if (!store.applyLocalEcho(hostId, { endpoint, args, value })) return false
    markCacheDirty()
    return true
  }

  /**
   * 记录用户对某个远端会话的已读/未读操作。
   *
   * @param {string} hostId
   * @param {string} rawId
   * @param {{type: 'unread'|'read'|'acknowledge', throughTurn?: number}} action
   * @param {symbol|null} [generation] 异步请求发起时的主机代际，不能在等候远端返回后重取。
   * @returns {ReadingRecord|null}
   */
  function markReading(hostId, rawId, action, generation = captureGeneration(hostId)) {
    if (!generation || generation !== captureGeneration(hostId)) return null
    return reading.mark(hostId, rawId, action)
  }

  /**
   * 远端快照里是否有这个会话（主会话或子代理会话）。
   *
   * `/timeline` 写通道转发前用它校验 sessionId 归属：只有本机已经见过的会话
   * 才允许把时间线编辑发给该 Host，避免把任意 id 当成远端会话 id 转发。
   *
   * @param {string} hostId
   * @param {string} rawId 远端原始会话 id
   * @returns {boolean}
   */
  function hasSession(hostId, rawId) {
    return store.hasSession(hostId, rawId)
  }

  return {
    load,
    start,
    stop,
    state,
    /** @type {typeof addHost} */
    addHost: (input) => serializeRegistry(() => addHost(input)),
    /** @type {typeof updateHost} */
    updateHost: (id, patch) => serializeRegistry(() => updateHost(id, patch)),
    /** @type {typeof removeHost} */
    removeHost: (id) => serializeRegistry(() => removeHost(id)),
    probeNow,
    captureGeneration,
    setHostCookie,
    applyLocalEcho,
    markReading,
    hasSession,
    hostCount: () => store.size(),
    getHost: (id) => store.getHost(id),
    getEnabledHost: enabledHostOf,
    trackStream,
  }
}
