/**
 * 身份与命名：origin 归一化、hostId 派生、虚拟 ID、cwd → 工作区。
 *
 * 远端优先用 workspace registry 的 workspaceId；
 * registry 不可用时才退回按 cwd 合成（此时 ws 的 rawId 就是 cwd）。
 */

import { createHash } from 'node:crypto'
import { basename } from 'node:path'

/**
 * 远端输入只列出投影所需字段；registry 内所有关联均使用裸 ID。
 * @typedef {{hostId: string, kind: 'ws'|'sess', rawId: string}} VirtualAddress
 * @typedef {Record<string, unknown> & {title?: unknown, subagent?: {mode?: string}}} ProjectionValues
 * @typedef {object} SessionItem
 * @property {string} sessionId
 * @property {string} [origin]
 * @property {string|null} [parentSessionId]
 * @property {string|null} [cwd]
 * @property {number|string} [updatedAt]
 * @property {boolean} [running]
 * @property {boolean} [blank]
 * @property {string} [cwd]
 * @property {{values?: ProjectionValues}} [projections]
 */

/**
 * @typedef {object} RegistryWorkspace
 * @property {string} workspaceId
 * @property {string} [path]
 * @property {string|null} [title]
 * @property {string} [createdAt]
 * @property {string[]} [sessionIds]
 * @property {string} [defaultEnvironmentId]
 * @property {Array<{environmentId: string, resources: Array<{kind: string, path: string}>, createdAt?: string, updatedAt?: string}>} [environments]
 * @typedef {{items?: RegistryWorkspace[], environments?: Array<object>, archivedSessionIds?: string[], pinnedSessionIds?: string[]}} WorkspaceRegistry
 */

/**
 * @typedef {object} SessionSummary
 * @property {string} id 联邦虚拟 ID。
 * @property {string} rawId 远端裸 ID。
 * @property {string|null} title
 * @property {number} lastActivityAt
 * @property {boolean} running
 * @property {boolean} blank
 * @property {string|null} [cwd]
 * @property {ProjectionValues|null} [projectionValues]
 * @typedef {SessionSummary & {archived: boolean, pinned: boolean}} SessionRow
 * @typedef {SessionSummary & {parentId: string, mode: string, cwd: string, projectionValues: ProjectionValues|null}} SubagentRow
 */

/**
 * @typedef {object} WorkspaceGroup
 * @property {string} id 联邦虚拟 ID。
 * @property {string|null} workspaceId 退化目录和未分组桶没有注册 ID。
 * @property {string|null} name
 * @property {string|null} cwd
 * @property {boolean} [ungrouped] 新建工作区的本地回显尚无分组标记与序号。
 * @property {number} [order]
 * @property {string} [createdAt]
 * @property {SessionRow[]} sessions
 */

/** 本机固定 ID；所有 Peer 都是 `h_<8hex>`。 */
export const LOCAL_HOST_ID = 'local'

/** 未记录 cwd 的会话归到这个伪目录。 */
const UNKNOWN_CWD = '(unknown)'

/**
 * 归一化 origin：补 scheme、去尾斜杠、丢默认端口、拒掉路径与账号密码。
 * 同一台机器的不同写法必须落到同一个 hostId。
 * @param {unknown} input
 * @returns {string}
 */
export function normalizeOrigin(input) {
  const raw = String(input ?? '').trim()
  if (!raw) throw new Error('origin is required')
  const withScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(raw) ? raw : `https://${raw}`
  let url
  try {
    url = new URL(withScheme)
  } catch {
    throw new Error('origin is not a valid URL')
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new Error('origin must be http or https')
  }
  if (url.username || url.password) throw new Error('origin must not carry credentials')
  if (url.search || url.hash) throw new Error('origin must not carry a query or fragment')
  if (url.pathname !== '/' && url.pathname !== '') {
    throw new Error('origin must not carry a path')
  }
  return url.origin
}

/**
 * 稳定 hostId：只由 origin 决定，改别名、改排序都不影响它。
 * @param {string} origin
 * @returns {string}
 */
export function hostIdFromOrigin(origin) {
  const digest = createHash('sha1').update(normalizeOrigin(origin)).digest('hex')
  return `h_${digest.slice(0, 8)}`
}

/** @param {string} hostId @param {string} rawId @returns {string} */
export function virtualWorkspaceId(hostId, rawId) {
  return `multihost:${hostId}:ws:${rawId}`
}

/** @param {string} hostId @param {string} rawSessionId @returns {string} */
export function virtualSessionId(hostId, rawSessionId) {
  return `multihost:${hostId}:sess:${rawSessionId}`
}

/**
 * 解析虚拟 ID；rawId 允许含冒号（cwd 里有 Windows 盘符时靠这条）。
 * @param {unknown} id
 * @returns {VirtualAddress|null}
 */
export function parseVirtualId(id) {
  const match = /^multihost:([^:]+):(ws|sess):(.+)$/.exec(String(id ?? ''))
  if (!match) return null
  return { hostId: match[1], kind: match[2], rawId: match[3] }
}

/** 远端裸 id 的长度上限：避免把异常长串拼进 args。 */
const MAX_RAW_ID_LENGTH = 200

/**
 * 远端裸 id 清洗：只允许可见 ASCII，避免把奇怪的东西拼进 args。
 *
 * @param {unknown} value 查询参数或 RPC 参数里的原始值。
 * @returns {string | null} 清洗后的 id；不合法返回 null。
 */
export function cleanId(value) {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  if (!trimmed || trimmed.length > MAX_RAW_ID_LENGTH) return null
  if (!/^[A-Za-z0-9_.:-]+$/.test(trimmed)) return null
  return trimmed
}

/**
 * 联邦会话 id → 远端裸 id。
 *
 * 官方 `ctx.jobs.watchRows(sessionId)` 传的是 sessions.list 里的行 id；
 * 联邦行使用虚拟 id，同时兼容协议侧的裸 id。
 * 远端流端点（`job/list|follow`、`session/follow`、`forgePanel/follow`、
 * `worktreeUi/follow`、`terminal/watch`、`userQuestions/*`、`session/searchStream`
 * 等）只认裸 id，这里统一剥掉；没有前缀时原样返回。
 * @param {unknown} value
 * @returns {string|null}
 */
export function remoteSessionId(value) {
  const id = cleanId(value)
  if (id === null) return null
  const match = /^multihost:[^:]+:sess:(.+)$/.exec(id)
  return match ? match[1] : id
}

/** 工作区显示名：目录 basename；根目录等退化情况回退到完整路径。 */
export function workspaceName(cwd) {
  if (!cwd || cwd === UNKNOWN_CWD) return UNKNOWN_CWD
  const trimmed = cwd.replace(/[\\/]+$/, '')
  const name = basename(trimmed)
  return name || cwd
}

function titleOf(item) {
  const title = item?.projections?.values?.title
  return typeof title === 'string' && title.trim() ? title.trim() : null
}

/** 归一化远端环境视图；只保留目录资源与身份/时间戳，非法输入返回 null。 */
function sanitizeEnvironment(env) {
  if (!env || typeof env !== 'object' || typeof env.environmentId !== 'string' || !env.environmentId) return null
  const resources = (Array.isArray(env.resources) ? env.resources : [])
    .filter((resource) => resource && typeof resource.path === 'string' && resource.path)
    .map((resource) => ({
      kind: typeof resource.kind === 'string' && resource.kind ? resource.kind : 'dir',
      path: resource.path,
    }))
  if (resources.length === 0) return null
  return {
    environmentId: env.environmentId,
    resources,
    ...(typeof env.createdAt === 'string' && env.createdAt ? { createdAt: env.createdAt } : {}),
    ...(typeof env.updatedAt === 'string' && env.updatedAt ? { updatedAt: env.updatedAt } : {}),
  }
}

/**
 * `session/list` 的 items → 工作区数组（每个工作区带排序后的会话）。
 *
 * 分组语义与官方侧栏一致（以 workspace registry 为准）：
 * - registry 有工作区时：注册工作区**全部出组**（没有会话也出，空组由客户端
 *   显示「暂无会话」），会话按 accounted 关系归组；未 accounted 到任何工作区的
 *   会话进「未分组」桶（ungrouped: true，workspaceId 为 null）。
 *   组名用 registry 的 title（改名后即时生效），退回 path 的 basename。
 * - registry 缺失（baseline 读取失败/退化）时：退回按 cwd 合成，
 *   workspaceId 为空、ungrouped 为 false。
 *
 * 过滤规则：`origin === 'subagent'` 的子代理会话永远不进列表——它们的父会话
 * 在 `subagentCatalog` 里自带入口，铺到树上就是重复行。
 *
 * @param {string} hostId Host 标识。
 * @param {SessionItem[]} items `session/list` 返回的 items。
 * @param {WorkspaceRegistry|null} [registry]
 * @returns {WorkspaceGroup[]}
 */
export function groupSessions(hostId, items, registry = null) {
  const archivedSet = new Set(Array.isArray(registry?.archivedSessionIds) ? registry.archivedSessionIds : [])
  const pinnedSet = new Set(Array.isArray(registry?.pinnedSessionIds) ? registry.pinnedSessionIds : [])
  const environments = new Map()
  for (const env of Array.isArray(registry?.environments) ? registry.environments : []) {
    const view = sanitizeEnvironment(env)
    if (view) environments.set(view.environmentId, view)
  }
  const registered = (Array.isArray(registry?.items) ? registry.items : []).filter(
    (ws) => ws && typeof ws === 'object' && typeof ws.workspaceId === 'string' && ws.workspaceId !== '',
  )

  /** 组内手工序：registry.sessionIds 的下标。 */
  const orderOf = new Map() // workspaceId → Map(sessionId → index)
  /** 注册工作区驱动：workspaceId → group */
  const groups = new Map()
  /** 组的注册顺序。客户端「手动排序」按它排组；默认（最近活动）排序不受影响。 */
  const registeredOrder = new Map(registered.map((ws, index) => [ws.workspaceId, index]))
  let fallbackOrder = 0
  /** cwd 退化模式：cwd → group */
  const byCwd = new Map()
  /** sessionId → 注册工作区 group（accounted 关系） */
  const bySession = new Map()
  const list = []
  let ungroupedGroup = null

  const makeUngrouped = () => {
    if (!ungroupedGroup) {
      ungroupedGroup = {
        id: virtualWorkspaceId(hostId, '(ungrouped)'),
        name: null, // 客户端按 tr('tree.ungrouped') 渲染
        cwd: null,
        workspaceId: null,
        ungrouped: true,
        // 未分组永远排最后：客户端手动排序时按 ungrouped 优先降序
        order: Number.MAX_SAFE_INTEGER,
        sessions: [],
      }
      list.push(ungroupedGroup)
    }
    return ungroupedGroup
  }

  if (registered.length > 0) {
    for (const ws of registered) {
      const path = typeof ws.path === 'string' && ws.path ? ws.path : UNKNOWN_CWD
      const title = typeof ws.title === 'string' && ws.title.trim() ? ws.title.trim() : null
      const defaultEnvironmentId =
        typeof ws.defaultEnvironmentId === 'string' && ws.defaultEnvironmentId ? ws.defaultEnvironmentId : null
      const environment = defaultEnvironmentId ? environments.get(defaultEnvironmentId) ?? null : null
      const group = {
        id: virtualWorkspaceId(hostId, ws.workspaceId),
        name: title || workspaceName(path),
        cwd: path,
        workspaceId: ws.workspaceId,
        ungrouped: false,
        order: registeredOrder.get(ws.workspaceId) ?? fallbackOrder++,
        sessions: [],
        // 工作区拥有一个默认环境（目录资源列表）；编辑/新建会话都用它。
        ...(defaultEnvironmentId ? { defaultEnvironmentId } : {}),
        ...(environment ? { environment } : {}),
        // 远端注册时间：客户端主机分组行/悬停卡片要用，缺了会显示 1970。
        ...(typeof ws.createdAt === 'string' && ws.createdAt ? { createdAt: ws.createdAt } : {}),
        ...(typeof ws.updatedAt === 'string' && ws.updatedAt ? { updatedAt: ws.updatedAt } : {}),
      }
      groups.set(ws.workspaceId, group)
      list.push(group)
      const order = new Map()
      ;(Array.isArray(ws.sessionIds) ? ws.sessionIds : []).forEach((sid, index) => {
        if (typeof sid !== 'string' || sid === '') return
        order.set(sid, index)
        bySession.set(sid, group)
      })
      orderOf.set(ws.workspaceId, order)
    }
  }

  for (const item of Array.isArray(items) ? items : []) {
    if (item == null || typeof item !== 'object') continue
    if (item.origin === 'subagent') continue
    const rawId = item.sessionId
    if (typeof rawId !== 'string' || rawId === '') continue
    const cwd = typeof item.cwd === 'string' && item.cwd ? item.cwd : UNKNOWN_CWD

    let group
    if (registered.length > 0) {
      group = bySession.get(rawId) ?? makeUngrouped()
    } else {
      group = byCwd.get(cwd)
      if (!group) {
        group = {
          id: virtualWorkspaceId(hostId, cwd),
          name: workspaceName(cwd),
          cwd,
          workspaceId: null,
          ungrouped: false,
          order: fallbackOrder++,
          sessions: [],
        }
        byCwd.set(cwd, group)
        list.push(group)
      }
    }

    const values = item.projections?.values
    group.sessions.push({
      id: virtualSessionId(hostId, rawId),
      rawId,
      title: titleOf(item),
      lastActivityAt: Number(item.updatedAt) || 0,
      running: item.running === true,
      blank: item.blank === true,
      archived: archivedSet.has(rawId),
      pinned: pinnedSet.has(rawId),
      // 会话行可带 cwd 与行级投影（sessionWorktree / agentPreset / ...）。
      ...(typeof item.cwd === 'string' && item.cwd ? { cwd: item.cwd } : {}),
      ...(values && typeof values === 'object' ? { projectionValues: values } : {}),
    })
  }

  for (const group of list) {
    const order = group.workspaceId ? orderOf.get(group.workspaceId) : null
    group.sessions.sort((a, b) => {
      const pa = order?.has(a.rawId) ? order.get(a.rawId) : Number.MAX_SAFE_INTEGER
      const pb = order?.has(b.rawId) ? order.get(b.rawId) : Number.MAX_SAFE_INTEGER
      return pa - pb || b.lastActivityAt - a.lastActivityAt
    })
  }
  // 组按最近活动倒序；空组（0 会话）自然沉底，稳定排序保留注册表顺序
  list.sort((a, b) => latestActivity(b) - latestActivity(a))
  return list
}

function latestActivity(group) {
  return group.sessions.length > 0 ? group.sessions[0].lastActivityAt : 0
}

/**
 * `session/list` 里的子代理会话 → 投影行。
 *
 * 它们**不进侧栏**（父会话的 `subagentCatalog` 已经给了入口，铺到树上就是重复行，
 * 见 {@link groupSessions}），但官方中栏的子代理面板需要它们的三样东西：
 * 标题、`tokenUsage` / `subagentTiming`（每行右侧的 token 数与耗时）、以及
 * 点击后打开子会话所需的父地址（`parentSessionId` + `mode`）。
 *
 * 只取 `origin === 'subagent'` 的行，其余忽略。
 *
 * @param {string} hostId Host 标识（虚拟 id 前缀）。
 * @param {SessionItem[]} items `session/list` 返回的 items。
 * @returns {SubagentRow[]} parentId 是远端裸 ID。
 */
export function subagentSessions(hostId, items) {
  const rows = []
  for (const item of Array.isArray(items) ? items : []) {
    if (item == null || typeof item !== 'object' || item.origin !== 'subagent') continue
    const rawId = typeof item.sessionId === 'string' ? item.sessionId : ''
    const parentId = typeof item.parentSessionId === 'string' ? item.parentSessionId : ''
    if (!rawId || !parentId) continue
    const values = item.projections?.values
    // 子代理的 `mode` 只出现在投影里（`subagent.mode`）；取不到就按 unknown，
    // 远端 `session/events` 也认这个值。
    const mode = typeof values?.subagent?.mode === 'string' && values.subagent.mode
      ? values.subagent.mode
      : 'unknown'
    rows.push({
      id: virtualSessionId(hostId, rawId),
      rawId,
      parentId,
      mode,
      title: titleOf(item),
      lastActivityAt: Number(item.updatedAt) || 0,
      running: item.running === true,
      blank: item.blank === true,
      cwd: typeof item.cwd === 'string' ? item.cwd : '',
      projectionValues: values && typeof values === 'object' ? values : null,
    })
  }
  return rows
}
