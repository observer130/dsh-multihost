/**
 * dsh-multihost — 客户端联邦层 chunk：共享 `/state` feed、主机状态、联邦快照/投影、
 * 工作区自动收起与主机分组。
 *
 * 只由入口以工厂方式装配；模块加载时不产生任何 DOM/定时器/监听器副作用。
 *
 * 依赖（createFederation(deps)，也可经 deps.core 传入同名成员）：
 *   - request(path, options?)            宿主路由请求（`GET /state`）
 *   - tr(key, params?)                   客户端文案
 *   - virtualSessionId(hostId, rawId)    虚拟会话 id
 *   - getRemoteBinding(virtualId)        查询远端 binding（或 deps.remoteBindings Map）
 *   - notifySessionList(ctx)             通知官方会话 list store
 *   - getService / serviceOf(ctx, name)  读取 ctx 服务（默认 ctx.get/属性）
 *   - federationRestores / addRestore    共享还原函数集合
 *   - stateProcessors / addStateProcessor `/state` 成功后的处理器（先于订阅者执行）；
 *                                        `syncRemoteReading` / `syncRemoteSummaries` 在这里注册
 *
 * API（createFederation 返回值）：
 *   stateFeed, emitStateFeed, refreshStateFeed, subscribeStateFeed, startStateFeed,
 *   addStateProcessor, hostStatus, federated, federationSnapshot, projectionSignature,
 *   sameIdSet, sameFederation, syncHostStatus, syncFederation, pruneStaleBindings,
 *   notifyFederatedStores, installFederatedWorkspaces, restores,
 *   applyOfflineHosts, installHostRowDelegates, resetOfflineHosts, OFFLINE_STYLE_ID,
 *   AUTO_COLLAPSE_KEY, AUTO_COLLAPSE_MIGRATION_KEY, readAutoCollapseMigrated,
 *   markAutoCollapseMigrated, readAutoCollapsedIds, writeAutoCollapsedIds,
 *   collapseRemoteGroups, HOST_GROUP_KEY, LOCAL_HOST_ROOT_ID, readHostGroupsEnabled,
 *   writeHostGroupsEnabled, hostRootId, keepGroupsForCurrent, isHostRootView, showNotice
 */
window.__ModuleLoader__.load({
  id: 'dsh-multihost',
  chunk: 'client.federation.js',
  deps: ['./client.core.js'],
  factory(require) {
    const module = { exports: {} }
    const exports = module.exports
    const core = require('./client.core.js')

    function createFederation(deps = {}) {
      const coreDeps = deps.core && typeof deps.core === 'object' ? deps.core : core
      const dep = (name) => (deps[name] !== undefined ? deps[name] : coreDeps?.[name])
      const fn = (name, fallback) => (typeof dep(name) === 'function' ? dep(name) : fallback)
      const missing = (name) => () => {
        throw new Error(`[multihost] client.federation 缺少依赖 ${name}`)
      }
      const request = fn('request', missing('request'))
      const tr = fn('tr', (key) => key)
      const virtualSessionId = fn('virtualSessionId', (hostId, rawId) => `multihost:${hostId}:sess:${rawId}`)
      const virtualEnvironmentId = fn(
        'virtualEnvironmentId',
        (hostId, rawId) => `multihost:${hostId}:env:${rawId}`,
      )
      const remoteBindings = dep('remoteBindings')
      const getRemoteBinding = fn('getRemoteBinding', (id) =>
        remoteBindings && typeof remoteBindings.get === 'function' ? remoteBindings.get(id) : undefined,
      )
      const notifySessionList = fn('notifySessionList', () => {})
      const getService = fn('getService', fn('serviceOf', (ctx, name) =>
        typeof ctx?.get === 'function' ? ctx.get(name) : ctx?.[name],
      ))
      const configuredRestores = dep('federationRestores')
      const restores = Array.isArray(configuredRestores) ? configuredRestores : []
      const addRestore = fn('addRestore', (restore) => {
        restores.push(restore)
      })
      const stateProcessors = Array.isArray(deps.stateProcessors)
        ? deps.stateProcessors.filter((processor) => typeof processor === 'function')
        : []

      function addStateProcessor(processor) {
        if (typeof processor !== 'function') return () => {}
        stateProcessors.push(processor)
        return () => {
          const index = stateProcessors.indexOf(processor)
          if (index >= 0) stateProcessors.splice(index, 1)
        }
      }

      function runStateProcessors(state) {
        for (const processor of stateProcessors) processor(state)
      }

      const stateFeed = {
        value: null,
        error: null,
        inflight: null,
        listeners: new Set(),
        timer: null,
        started: false,
      }

      function emitStateFeed() {
        const value = stateFeed.value
        const error = stateFeed.error
        for (const listener of [...stateFeed.listeners]) {
          try {
            listener(value, error)
          } catch (cause) {
            console.warn('[multihost] /state 订阅者失败', cause)
          }
        }
      }

      /**
       * 所有轮询和写后刷新共用同一个 `/state` 请求。
       * 返回缓存快照（失败时是上一次成功值），不抛错；错误通过订阅回调传递。
       */
      async function refreshStateFeed({ force = false } = {}) {
        if (stateFeed.inflight) {
          // 写后刷新不能被写前已经在路上的探活“吞掉”，否则又退回等 5s。
          // 等当前请求收尾后再补一轮；普通轮询仍复用同一个在途请求。
          if (!force) return stateFeed.inflight
          return stateFeed.inflight.then(() => refreshStateFeed({ force: true }))
        }
        if (!force && document.visibilityState === 'hidden' && stateFeed.value) return stateFeed.value
        const pending = request('/state')
          .then((state) => {
            stateFeed.value = state
            stateFeed.error = null
            runStateProcessors(state)
            emitStateFeed()
            return state
          })
          .catch((error) => {
            stateFeed.error = error
            emitStateFeed()
            return stateFeed.value
          })
          .finally(() => {
            stateFeed.inflight = null
          })
        stateFeed.inflight = pending
        return pending
      }

      function subscribeStateFeed(listener) {
        stateFeed.listeners.add(listener)
        if (stateFeed.value) {
          try {
            listener(stateFeed.value, stateFeed.error)
          } catch (cause) {
            console.warn('[multihost] /state 订阅者失败', cause)
          }
        } else {
          void refreshStateFeed()
        }
        return () => {
          stateFeed.listeners.delete(listener)
        }
      }

      /** 唯一 5s 轮询入口；组件只订阅缓存，不再各自起 interval。 */
      function startStateFeed() {
        if (stateFeed.started) return () => {}
        stateFeed.started = true
        stateFeed.timer = setInterval(() => {
          if (document.visibilityState !== 'hidden') void refreshStateFeed()
        }, 5000)
        const onVisible = () => {
          if (document.visibilityState === 'visible') void refreshStateFeed()
        }
        const onRefresh = () => {
          void refreshStateFeed({ force: true })
        }
        document.addEventListener('visibilitychange', onVisible)
        window.addEventListener('multihost:refresh', onRefresh)
        void refreshStateFeed()
        return () => {
          if (!stateFeed.started) return
          stateFeed.started = false
          clearInterval(stateFeed.timer)
          stateFeed.timer = null
          document.removeEventListener('visibilitychange', onVisible)
          window.removeEventListener('multihost:refresh', onRefresh)
        }
      }

      //#endregion

      //#region 原生会话联邦
      /** 最近一次 `/state` 里的主机状态；联邦打开会话前用它判断要不要发请求。 */
      const hostStatus = new Map()
      /**
       * 联邦投影：把远端工作区/会话变成官方 store 里的「真」条目。
       *
       * 官方侧栏的树完全由两个快照驱动（`dsh-client-ui-workspace/lib/client.js`）：
       *   - `workspaces.list`：`{ items: [{workspaceId, path, title, sessionIds, createdAt, updatedAt}] }`
       *   - `sessions.list`：`{ ids, byId, phase, projectionsBySession }`
       * `groupByWorkspace` 按 `workspace.sessionIds` 把会话挂到组下，没挂上的进
       * 「未分组」。所以只要这两个快照里出现远端条目，官方就会原样渲染——菜单、
       * 悬停操作、运行点、未读、搜索、派生面板全都不用我们重写。
       *
       * 这里只维护一份「远端事实」，再在 store 的读路径上合并；不往 Immer 的
       * 真 store 里写（写进去会被下一次 `projectList` 冲掉，也会撞冻结对象）。
       */
      const federated = {
        workspaces: [],
        environments: [],
        sessions: new Map(),
        archivedSessionIds: [],
        pinnedSessionIds: [],
      }

      /**
       * 离线主机行的图标：云上压一道斜杠，表示「断开」。
       *
       * 主机行的 data-row-key 由 hostId 派生（`workspace:multihost:<id>:hostroot`），
       * 状态只来自 `/state`，所以每台离线主机生成一条规则：选择器与基础规则同
       * 权重（两条属性选择器），靠插入顺序覆盖云图标。规则集合不变就不动 DOM，
       * 免得每 5s 的轮询重写样式表。
       */
      let offlineHostsKey = null
      function applyOfflineHosts(state) {
        const offline = []
        for (const host of Array.isArray(state?.hosts) ? state.hosts : []) {
          if (!host?.hostId || host.status === 'online') continue
          offline.push(String(host.hostId))
        }
        const key = offline.slice().sort().join(',')
        if (key === offlineHostsKey) return
        offlineHostsKey = key
        let style = document.getElementById(OFFLINE_STYLE_ID)
        if (!style) {
          style = document.createElement('style')
          style.id = OFFLINE_STYLE_ID
          document.head.append(style)
        }
        style.textContent = offline
          .map(
            (hostId) =>
              `[data-row-key^="workspace:multihost:"][data-row-key="workspace:multihost:${hostId}:hostroot"] { --dshp-host-icon: var(--dshp-icon-cloud-off); color: var(--dsw-alias-label-tertiary, inherit); }`,
          )
          .join('\n')
      }

      /**
       * 主机行的事件委托。行是官方渲染的，插件不为它加节点，只在 document 捕获
       * 阶段拦两件事：
       * - click：离线主机没有子项可展开，说明「为什么是空的」；
       * - contextmenu：主机行不是工作区，右键菜单里的重命名 / 在文件夹中显示 /
       *   删除工作区全是死的（守卫会拒绝），干脆不弹。React 的 onContextMenu 挂在
       *   根容器上，捕获阶段 stopPropagation 就轮不到它。
       */
      function installHostRowDelegates() {
        const hostRowOf = (event) => {
          const target = event.target instanceof Element ? event.target : null
          return target?.closest?.('[data-row-key^="workspace:multihost:"][data-row-key$=":hostroot"]') ?? null
        }
        const onClick = (event) => {
          const row = hostRowOf(event)
          if (!row) return
          const hostId = /^workspace:multihost:(.+):hostroot$/.exec(row.getAttribute('data-row-key') ?? '')?.[1]
          const info = hostId ? hostStatus.get(hostId) : null
          if (!info || info.status === 'online') return
          showNotice(tr('tree.offline', { host: info.name ?? hostId }))
        }
        const onContextMenu = (event) => {
          if (!hostRowOf(event)) return
          event.preventDefault()
          event.stopPropagation()
        }
        document.addEventListener('click', onClick, true)
        document.addEventListener('contextmenu', onContextMenu, true)
        return () => {
          document.removeEventListener('click', onClick, true)
          document.removeEventListener('contextmenu', onContextMenu, true)
        }
      }

      /**
       * @typedef {{rawId: string, title?: string, lastActivityAt?: number, running?: boolean,
       *   blank?: boolean, archived?: boolean, pinned?: boolean, parentSessionId?: string, cwd?: string,
       *   projectionValues?: object}} StateSession
       * @typedef {{id: string, workspaceId?: string|null, cwd?: string, name?: string,
       *   order?: number, defaultEnvironmentId?: string, environment?: object,
       *   sessions?: StateSession[]}} StateWorkspace
       * @typedef {{hostId: string, name?: string, status: string, order?: number,
       *   workspaces?: StateWorkspace[], subagents?: Array<StateSession & {parentId?: string,
       *   mode?: string, cwd?: string, projectionValues?: object}>}} StateHost
       * @typedef {{id: string, displayTitle: string, updatedAt: number, running: boolean,
       *   blank: boolean, parentId?: string, __multihostHostId: string, __multihostSubagent?: boolean}} ProjectedSession
       * @typedef {{workspaces: Array<{workspaceId: string, path: string, sessionIds: string[]}>,
       *   environments: Array<object>, sessions: Map<string, ProjectedSession>,
       *   archivedSessionIds: string[], pinnedSessionIds: string[]}} FederationSnapshot
       */

      /**
       * 把 `/state` 里的远端默认环境投影成官方 `EnvironmentView` 形状。
       *
       * `environmentId` 必须虚拟化：不同 Host 的环境 id 会撞，而工作区的
       * `defaultEnvironmentId` 要能唯一指向自己的环境。资源路径保持远端原样
       * （工作区的 `path` 在分组模式下带主机前缀，不能拿它当文件夹路径）。
       * @param {string} hostId
       * @param {object|null} env
       * @returns {object|null}
       */
      function environmentViewOf(hostId, env) {
        if (!env || typeof env !== 'object' || typeof env.environmentId !== 'string' || !env.environmentId) return null
        const resources = (Array.isArray(env.resources) ? env.resources : [])
          .filter((resource) => resource && typeof resource.path === 'string' && resource.path)
          .map((resource) => ({
            kind: typeof resource.kind === 'string' && resource.kind ? resource.kind : 'dir',
            path: resource.path,
          }))
        if (resources.length === 0) return null
        return {
          environmentId: virtualEnvironmentId(hostId, env.environmentId),
          resources,
          ...(typeof env.createdAt === 'string' && env.createdAt ? { createdAt: env.createdAt } : {}),
          ...(typeof env.updatedAt === 'string' && env.updatedAt ? { updatedAt: env.updatedAt } : {}),
        }
      }

      /**
       * `/state` → 官方快照形状。
       *
       * 分组开着时主机行本身就是来源，工作区标题只写名字（第二行没有位置放
       * 「· 主机名」这种后缀）；用户把分组方式切到平铺时节点会退化成一列，
       * 那时才补「· host 名」，否则两台机器上的同名工作区无法区分。
       * @param {{hosts?: StateHost[]}|null} state
       * @returns {FederationSnapshot} 会话键、父地址与置顶/归档列表均使用虚拟 ID。
       */
      function federationSnapshot(state) {
        const workspaces = []
        const environments = []
        const environmentIds = new Set()
        const sessions = new Map()
        const archivedSessionIds = []
        const pinnedSessionIds = []
        const hostGroups = readHostGroupsEnabled()
        // 本机根放最前：官方树的根行顺序 = 工作区顺序，本机在前是既有约定。
        // 真身（createdAt 等）在 buildSnapshot 里按官方快照补齐；这里只放模板，
        // 让 viewOf() 认得这个合成 id（拦建会话/改名/删除要用）。
        if (hostGroups) {
          workspaces.push({
            workspaceId: LOCAL_HOST_ROOT_ID,
            path: '/',
            title: tr('host.local'),
            sessionIds: [],
            createdAt: new Date(0).toISOString(),
            updatedAt: new Date(0).toISOString(),
            __multihostLocalRoot: true,
            __multihostHostId: 'local',
          })
        }
        const hosts = [...(Array.isArray(state?.hosts) ? state.hosts : [])]
        hosts.sort((a, b) => (a.order ?? 0) - (b.order ?? 0))
        // 同名主机要给不同前缀，否则两台的路径会互相嵌套。
        const usedPrefixes = new Set()
        const prefixOf = (host) => {
          const base = String(host.name ?? host.hostId ?? 'remote').trim() || 'remote'
          let prefix = base
          let index = 2
          while (usedPrefixes.has(prefix)) prefix = `${base} (${index++})`
          usedPrefixes.add(prefix)
          return prefix
        }
        for (const host of hosts) {
          const groups = [...(Array.isArray(host.workspaces) ? host.workspaces : [])]
          groups.sort((a, b) => (a.order ?? 0) - (b.order ?? 0))
          const prefix = hostGroups ? prefixOf(host) : null
          // 离线主机只留主机名标签：缓存里的工作区/会话不再投影。展开缓存只能
          // 点到「历史加载失败」，还让用户以为断线后仍能操作。主机行本身保留
          // （图标带斜杠），用户仍看得到这台机器。本机不在 hosts 里，不会误伤。
          const present = host.status === 'online'
          for (const workspace of present ? groups : []) {
            // 空白会话也要保留：官方树只在「它是当前会话」时才渲染空行，
            // 但刚在远端新建的会话必须先有行，`openSession` 才能把它选中。
            const rows = (Array.isArray(workspace.sessions) ? workspace.sessions : []).filter(
              (session) => typeof session.rawId === 'string' && session.rawId !== '',
            )
            const sessionIds = []
            for (const session of rows) {
              const rawId = session.rawId
              const title = typeof session.title === 'string' && session.title.trim() ? session.title.trim() : undefined
              const id = virtualSessionId(host.hostId, rawId)
              sessionIds.push(id)
              if (session.archived === true) archivedSessionIds.push(id)
              if (session.pinned === true) pinnedSessionIds.push(id)
              sessions.set(id, {
                id,
                ...(title === undefined ? {} : { title }),
                displayTitle: title ?? workspace.name ?? host.name ?? rawId,
                updatedAt: Number.isFinite(session.lastActivityAt) ? session.lastActivityAt : 0,
                running: session.running === true,
                blank: session.blank === true,
                ...(typeof session.cwd === 'string' && session.cwd
                  ? { cwd: session.cwd }
                  : typeof workspace.cwd === 'string' && workspace.cwd
                    ? { cwd: workspace.cwd }
                    : {}),
                ...(session.projectionValues && typeof session.projectionValues === 'object'
                  ? { projectionValues: session.projectionValues, projectionSig: projectionSignature(session.projectionValues) }
                  : {}),
                ...(typeof session.parentSessionId === 'string' && session.parentSessionId
                  ? { parentId: virtualSessionId(host.hostId, session.parentSessionId), origin: 'subagent' }
                  : {}),
                retainedBy: {},
                __multihostHostId: host.hostId,
              })
            }
            // 按目录合成的工作区（`workspaceId` 为空）没有实体：会话全归档后
            // 组里一个可见行都没有，官方会画出一个空组。这种组直接不投影。
            const registered = typeof workspace.workspaceId === 'string' && workspace.workspaceId !== ''
            // 官方的 blank 行只在「它就是当前会话」时才渲染，所以合成组是否可见
            // 不看 blank：有正式会话（未归档、非空白）或该 blank 正在被打开才算有内容。
            const visible = rows.some(
              (session) =>
                session.archived !== true
                && (session.blank !== true
                  || (getRemoteBinding(virtualSessionId(host.hostId, session.rawId))?.retention?.info?.retainedBy?.mainView ?? 0) > 0),
            )
            if (!registered && !visible) continue
            const name = workspace.name ?? tr('tree.ungrouped')
            // 远端「未分组」桶（workspaceId 为 null 的合成组）：
            // - 分组模式下挂到主机根下面（path 是 `host-a:/未分组`），否则会画在顶层，
            //   和「本机 / 远端主机」并排，看不出这些会话属于哪台机器；
            // - 不设 createdAt：官方用它决定要不要画悬停卡，缺省就不画，
            //   免得暴露 `host-a:/未分组` 这种只为嵌套而造的伪路径。
            const ungrouped = workspace.ungrouped === true
            const environment = environmentViewOf(host.hostId, workspace.environment)
            if (environment && !environmentIds.has(environment.environmentId)) {
              environmentIds.add(environment.environmentId)
              environments.push(environment)
            }
            const path = hostGroups
              ? workspace.cwd
                ? `${prefix}:${workspace.cwd}`
                : ungrouped
                  ? `${prefix}:/${tr('tree.ungrouped')}`
                  : workspace.cwd ?? ''
              : workspace.cwd ?? ''
            workspaces.push({
              workspaceId: workspace.id ?? `${host.hostId}:${workspace.cwd ?? ''}`,
              path,
              title: !hostGroups && host.name ? `${name} · ${host.name}` : name,
              sessionIds,
              ...(ungrouped
                ? {}
                : {
                    createdAt:
                      typeof workspace.createdAt === 'string' ? workspace.createdAt : new Date(0).toISOString(),
                    updatedAt:
                      typeof workspace.updatedAt === 'string'
                        ? workspace.updatedAt
                        : typeof workspace.createdAt === 'string'
                          ? workspace.createdAt
                          : new Date(0).toISOString(),
                  }),
              __multihostHostId: host.hostId,
              // 0.4.0 工作区默认环境：编辑工作区对话框按它找文件夹列表。
              ...(environment
                ? { defaultEnvironmentId: environment.environmentId, __multihostEnvironment: environment }
                : {}),
              // 远端真 workspaceId：在远端开会话/改名都要它（虚拟 id 只给我方用）。
              ...(typeof workspace.workspaceId === 'string' && workspace.workspaceId
                ? { __multihostRawWorkspaceId: workspace.workspaceId }
                : {}),
            })
          }
          // 主机行是这台机器在侧栏的入口：只要登记着、没被停用就画，哪怕它现在
          // 离线且一份缓存工作区都没有（重启后缓存过期就是这样）。不能拿
          // `groups.length > 0` 当条件——那会让离线主机整行消失，用户以为主机没了。
          if (hostGroups && host.enabled !== false) {
            const stamps = groups
              .map((workspace) => Date.parse(workspace.createdAt ?? ''))
              .filter((stamp) => Number.isFinite(stamp))
            const created = new Date(stamps.length > 0 ? Math.min(...stamps) : 0).toISOString()
            workspaces.push({
              workspaceId: hostRootId(host.hostId),
              path: `${prefix}:`,
              title: host.name ?? host.hostId,
              sessionIds: [],
              // 没有任何子工作区时不给 createdAt：官方用它渲染悬停卡，epoch 会显示
              // 1970；缺省时官方直接不画卡片（`row.createdAt === undefined` 早退）。
              ...(stamps.length > 0 ? { createdAt: created, updatedAt: created } : {}),
              __multihostHostId: host.hostId,
              __multihostHostRoot: true,
            })
          }
          // 子代理会话：**不进侧栏**（父会话的「N 个子智能体」目录就是入口，
          // 铺到树上会重复），但官方中栏那个目录要读它们的三样东西——
          // 标题、`tokenUsage` / `subagentTiming`（每行右侧的 token 与耗时）、
          // 以及点击打开子会话时要用的父地址（`parentSessionId` + `mode`）。
          // 这里只把行喂进 `sessions.list` 快照，不塞进任何工作区的 `sessionIds`。
          for (const sub of present ? (Array.isArray(host.subagents) ? host.subagents : []) : []) {
            const rawId = typeof sub?.rawId === 'string' ? sub.rawId : ''
            const id = virtualSessionId(host.hostId, rawId)
            if (!rawId || sessions.has(id)) continue
            const title = typeof sub.title === 'string' && sub.title.trim() ? sub.title.trim() : undefined
            sessions.set(id, {
              id,
              ...(title === undefined ? {} : { title }),
              displayTitle: title ?? host.name ?? rawId,
              updatedAt: Number(sub.lastActivityAt) || 0,
              running: sub.running === true,
              blank: sub.blank === true,
              ...(typeof sub.cwd === 'string' && sub.cwd ? { cwd: sub.cwd } : {}),
              parentId: typeof sub.parentId === 'string' ? virtualSessionId(host.hostId, sub.parentId) : undefined,
              origin: 'subagent',
              subagentMode: typeof sub.mode === 'string' && sub.mode ? sub.mode : 'unknown',
              projectionValues: sub.projectionValues && typeof sub.projectionValues === 'object' ? sub.projectionValues : undefined,
              // 只用于「变了没有」的比较：token 数与耗时每秒都在动，不比较它
              // 们，`sameFederation` 会认为没变化，面板上的数字就冻住。
              projectionSig: projectionSignature(sub.projectionValues),
              retainedBy: {},
              __multihostHostId: host.hostId,
              __multihostSubagent: true,
            })
          }
        }
        return { workspaces, environments, sessions, archivedSessionIds, pinnedSessionIds }
      }

      /** 子代理行的投影指纹：用量与计时变了就要让快照失效。 */
      function projectionSignature(values) {
        if (!values || typeof values !== 'object') return ''
        const usage = values.tokenUsage
        const timing = values.subagentTiming
        const tokens = usage
          ? [usage.uncachedInputTokens, usage.outputTokens, usage.cacheReadTokens, usage.cacheWriteTokens]
            .map((n) => (Number.isFinite(Number(n)) ? Number(n) : 0))
            .join(',')
          : ''
        const active = timing?.active ? `${timing.active.since ?? ''}-${timing.active.through ?? ''}` : ''
        return `${tokens}|${Number(timing?.settledMs) || 0}|${active}|${timing?.lastTurnCompleted === true ? 1 : 0}`
      }

      /** 集合相等（忽略重复与顺序）；空数组与 undefined 视为同一集合。 */
      function sameIdSet(a, b) {
        const left = new Set(Array.isArray(a) ? a : [])
        const right = new Set(Array.isArray(b) ? b : [])
        if (left.size !== right.size) return false
        for (const id of left) if (!right.has(id)) return false
        return true
      }

      /** 用最新 `/state` 刷新联邦投影；变了才通知 store（避免每 5s 无谓重渲染）。 */
      function syncHostStatus(state) {
        let changed = false
        const seen = new Set()
        for (const host of state?.hosts ?? []) {
          if (!host?.hostId) continue
          seen.add(host.hostId)
          const next = {
            status: host.status,
            name: host.name,
            origin: host.origin,
            latencyMs: host.latencyMs,
            code: host.code,
            message: host.message,
            fetchedAt: host.fetchedAt,
            stale: host.stale === true,
          }
          const previous = hostStatus.get(host.hostId)
          if (
            !previous
            || previous.status !== next.status
            || previous.name !== next.name
            || previous.origin !== next.origin
            || previous.latencyMs !== next.latencyMs
            || previous.code !== next.code
            || previous.message !== next.message
            || previous.fetchedAt !== next.fetchedAt
            || previous.stale !== next.stale
          ) {
            hostStatus.set(host.hostId, next)
            changed = true
          }
        }
        for (const hostId of [...hostStatus.keys()]) {
          if (seen.has(hostId)) continue
          hostStatus.delete(hostId)
          changed = true
        }
      }

      function syncFederation(ctx, state) {
        if (!state) return
        syncHostStatus(state)
        applyOfflineHosts(state)
        const next = federationSnapshot(state)
        const same =
          next.sessions.size === federated.sessions.size &&
          next.workspaces.length === federated.workspaces.length &&
          // 归档/置顶是**集合**状态，不能只比长度：先置顶 A、再置顶 B（或
          // 归档 A 的同时取消归档 B）都可能保持长度不变，旧逻辑于是认为
          // “没变”，侧栏的置顶/归档状态一直停在旧值。
          sameIdSet(next.archivedSessionIds, federated.archivedSessionIds) &&
          sameIdSet(next.pinnedSessionIds, federated.pinnedSessionIds) &&
          sameFederation(next, federated)
        if (same) return
        federated.workspaces = next.workspaces
        federated.sessions = next.sessions
        federated.archivedSessionIds = next.archivedSessionIds
        federated.pinnedSessionIds = next.pinnedSessionIds
        pruneStaleBindings(ctx, next.sessions)
        notifyFederatedStores(ctx)
      }

      /**
       * 释放已经从 `/state` 消失的远端 binding（主机删除、会话被远端清理）。
       * 不这么做时 registry 里的旧 binding 会继续注入 list 快照，轮询也会继续跑。
       * 只处理 official 模式：旧影子树不维护 federated.sessions。
       */
      function pruneStaleBindings(ctx, sessionsMap) {
        const sessions = getService(ctx, 'sessions')
        const registry = sessions?.__multihostRegistry
        if (!registry) return
        for (const [id, binding] of [...registry]) {
          if (sessionsMap.has(id)) continue
          try {
            binding.dispose?.()
          } catch (error) {
            console.warn('[multihost] 释放已消失的远端 binding 失败', error)
          }
        }
      }

      function sameFederation(next, current) {
        for (let index = 0; index < next.workspaces.length; index += 1) {
          const a = next.workspaces[index]
          const b = current.workspaces[index]
          if (!b || a.workspaceId !== b.workspaceId || a.title !== b.title) return false
          if (a.path !== b.path || a.createdAt !== b.createdAt || a.updatedAt !== b.updatedAt) return false
          if (a.defaultEnvironmentId !== b.defaultEnvironmentId) return false
          if (a.sessionIds.join('\n') !== b.sessionIds.join('\n')) return false
        }
        for (const [id, row] of next.sessions) {
          const other = current.sessions.get(id)
          if (!other) return false
          if (other.title !== row.title || other.displayTitle !== row.displayTitle) return false
          if (other.running !== row.running || other.updatedAt !== row.updatedAt) return false
          // blank 影响官方中栏的空态/首次提交判定；它变化时也必须让 list 失效。
          if (other.blank !== row.blank) return false
          if ((other.cwd ?? '') !== (row.cwd ?? '')) return false
          // 行级投影（子代理 token 数/耗时、sessionWorktree、agentPreset 等）变了
          // 也要让快照失效，否则会话行/悬停卡停在首次投影的值上。
          if (other.projectionSig !== row.projectionSig) return false
        }
        return true
      }

      /** 远端默认环境是否变化（资源列表/主目录/时间戳）。 */
      function sameEnvironments(next, current) {
        const left = Array.isArray(next) ? next : []
        const right = Array.isArray(current) ? current : []
        if (left.length !== right.length) return false
        for (let index = 0; index < left.length; index += 1) {
          const a = left[index]
          const b = right[index]
          if (!b || a.environmentId !== b.environmentId) return false
          if ((a.updatedAt ?? '') !== (b.updatedAt ?? '')) return false
          if (a.resources.length !== b.resources.length) return false
          for (let position = 0; position < a.resources.length; position += 1) {
            if (a.resources[position].path !== b.resources[position].path) return false
            if (a.resources[position].kind !== b.resources[position].kind) return false
          }
        }
        return true
      }

      /**
       * 远端工作区组默认收起。
       *
       * 官方侧栏（`dsh-client-ui-workspace`）把每个工作区画成一个可折叠分组，
       * 展开状态存在浏览器本地（`dsh.workspace.view.v5`.groupExpansion），对外只
       * 暴露写动作 `uiWorkspace.view.setGroupExpanded(id, expanded)`——插件没有读通道，
       * 也没有「分组头」座位。所以这里用一份本地账本
       * `dsh-multihost.collapsedRemote.v1` 记住「哪些远端组我们已经收过」，新出现的
       * 收一次；之后的展开/收起完全交给官方（重载后保留）。
       *
       * 只在组已经出现在官方快照里（`workspaces.list` items）时才写：官方渲染后会
       * 按当前工作区清掉过期折叠键（`retainAccountKeys`），写早了会被清掉。
       *
       * 掉线的工作区会从官方快照里消失、折叠键被清；账本跟着清，恢复后按
       * 「默认收起」重新处理，而不是沿用一份已经失效的记忆。
       */
      const AUTO_COLLAPSE_KEY = 'dsh-multihost.collapsedRemote.v1'
      /**
       * 一次性迁移标记。
       *
       * 官方分组默认就是收起的，但用户展开过之后官方会把状态存下来（重载保留）。
       * 这个标记不存在时（刚加上这段逻辑后的首次加载），把**已有**远端组也收一次，
       * 让侧栏立刻变紧凑；之后完全尊重官方记住的展开状态，不再强制。
       */
      const AUTO_COLLAPSE_MIGRATION_KEY = 'dsh-multihost.collapsedRemote.migrated.v1'

      function readAutoCollapseMigrated() {
        try {
          return globalThis.localStorage?.getItem(AUTO_COLLAPSE_MIGRATION_KEY) === '1'
        } catch {
          return true
        }
      }

      function markAutoCollapseMigrated() {
        try {
          globalThis.localStorage?.setItem(AUTO_COLLAPSE_MIGRATION_KEY, '1')
        } catch {
          // 记不住就下次再收一遍，无害。
        }
      }

      function readAutoCollapsedIds() {
        try {
          const parsed = JSON.parse(globalThis.localStorage?.getItem(AUTO_COLLAPSE_KEY) ?? '[]')
          return new Set(Array.isArray(parsed) ? parsed.filter((id) => typeof id === 'string') : [])
        } catch {
          return new Set()
        }
      }

      function writeAutoCollapsedIds(ids) {
        try {
          const text = JSON.stringify([...ids].sort())
          // 账本每 5s 都会被同步一遍；内容没变就不要写 localStorage。
          if (globalThis.localStorage?.getItem(AUTO_COLLAPSE_KEY) === text) return
          globalThis.localStorage?.setItem(AUTO_COLLAPSE_KEY, text)
        } catch {
          // 隐私模式/配额：账本丢了最多把组再收一次，不值得打扰用户。
        }
      }

      /**
       * 收起远端组。
       * @param {object} uiWorkspace 官方 uiWorkspace 服务（需要 `.view.setGroupExpanded`）
       * @param {object} workspaces 官方工作区 controller（需要 `.list.getSnapshot`）
       * @param {string[]} remoteIds 远端组的虚拟 workspaceId
       * @param {boolean} [all] true = 全部收起（设置页按钮），不看账本
       * @param {Set<string>} [keep] 这次不收的组（当前会话所在组，仍记进账本）
       * @param {boolean} [expandKeep] keep 里的组若被收起过，是否展开（当前会话切换时用）
       * @returns {number} 实际收起的组数；服务/快照没就绪返回 -1
       */
      function collapseRemoteGroups(uiWorkspace, workspaces, remoteIds, all = false, keep = null, expandKeep = false) {
        const view = uiWorkspace?.view
        const snapshot = workspaces?.list?.getSnapshot?.()
        if (typeof view?.setGroupExpanded !== 'function' || snapshot?.phase !== 'ready') return -1
        const present = new Set((snapshot.items ?? []).map((item) => item.workspaceId))
        const live = [...new Set(remoteIds.filter((id) => typeof id === 'string' && present.has(id)))]
        const seen = readAutoCollapsedIds()
        const liveSet = new Set(live)
        for (const id of [...seen]) if (!liveSet.has(id)) seen.delete(id)
        // 迁移标记不存在时（首次加载）：已有远端组也收一次（之后以官方记住的状态为准）。
        const migrated = readAutoCollapseMigrated()
        let collapsed = 0
        for (const id of live) {
          // 当前会话所在的组不收起：重载后把用户正在看的行藏起来太粗暴。
          // 如果它在 current 就绪前已经被自动收过，这里补一次展开（只在
          // current/分组形态变化时做，避免每 5s 覆盖用户的手动收起）。
          if (keep?.has(id)) {
            seen.add(id)
            if (expandKeep) {
              try {
                view.setGroupExpanded(id, true)
              } catch (error) {
                console.warn('[multihost] 展开当前会话所在组失败', error)
              }
            }
            continue
          }
          if (!all && migrated && seen.has(id)) continue
          seen.add(id)
          try {
            view.setGroupExpanded(id, false)
            collapsed += 1
          } catch (error) {
            console.warn('[multihost] 收起远端工作区组失败', error)
          }
        }
        writeAutoCollapsedIds(seen)
        if (!migrated) markAutoCollapseMigrated()
        return collapsed
      }

      /**
       * 主机分组（投影时默认开，没有开关）。
       *
       * 官方树支持任意层级，但父级只按**路径前缀**判定（`owningParentFolder`）。
       * 所以远端的「主机」层这样做：
       *   - 投影时给远端工作区路径加 `主机名:` 前缀（`host-a:/srv/project`）；
       *   - 每台主机注入一个合成父工作区（`path: "host-a:"`，title 就是主机名）；
       *   - 本机用 `path: "/"` 的合成根（远端带前缀的路径不是绝对路径，不会串台）。
       * 官方树于是把工作区嵌在主机行下，折叠/展开/缩进全是官方的；
       * **仍然不注册 `sidebar.workspaces`**，没有任何自绘节点。
       *
       * 这个投影只在「分组方式 = 按工作区树」下成立，而分组方式由官方视图选项
       * 控制。所以键里存的不是「用户开关」，而是「当前适不适用」：用户切到别的
       * 分组方式时写 `'0'`，投影退回平铺的真实路径；切回来再写 `'1'`。
       * 设置页不再提供这个开关；键名带 v2，是为了让改版前的旧键失效。
       *
       * 代价（已接受）：悬停卡片里显示带前缀的伪路径；主机行本身不能建会话/
       * 改名/删除（下面统一拦掉）；平铺时工作区标题带「· 主机名」后缀以免重名。
       */
      const HOST_GROUP_KEY = 'dsh-multihost.hostGroups.v2'
      const LOCAL_HOST_ROOT_ID = 'multihost:local:hostroot'
      /** 离线主机行的动态样式表（主机名 → 斜杠云图标的规则按 /state 生成）。 */
      const OFFLINE_STYLE_ID = 'dshp-host-offline'

      function readHostGroupsEnabled() {
        try {
          const raw = globalThis.localStorage?.getItem(HOST_GROUP_KEY)
          return raw === null || raw === undefined ? true : raw !== '0'
        } catch {
          return true
        }
      }

      function writeHostGroupsEnabled(enabled) {
        try {
          globalThis.localStorage?.setItem(HOST_GROUP_KEY, enabled ? '1' : '0')
        } catch {
          // 记不住就按默认（开）走。
        }
      }

      function hostRootId(hostId) {
        return `multihost:${hostId}:hostroot`
      }

      /**
       * 自动收起时不能收的组：当前会话所在的工作区组，以及它外面的主机根。
       *
       * 默认是主机分组模式，工作区组挂在 `hostroot` 下；只 keep 工作区组的话，
       * 父级主机根仍会被收起，重载后用户正在看的那一行还是被藏起来。
       * 当前是本机会话（不在 federated.workspaces 的 sessionIds 里）时 keep 本机根。
       *
       * @param {Array<object>} workspaces federated.workspaces
       * @param {string|undefined} current 当前主视图 sessionId
       * @returns {Set<string>}
       */
      function keepGroupsForCurrent(workspaces, current) {
        const keep = new Set()
        if (typeof current !== 'string' || !current) return keep
        for (const workspace of Array.isArray(workspaces) ? workspaces : []) {
          if (!Array.isArray(workspace?.sessionIds) || !workspace.sessionIds.includes(current)) continue
          if (typeof workspace.workspaceId === 'string') keep.add(workspace.workspaceId)
          if (typeof workspace.__multihostHostId === 'string' && workspace.__multihostHostId) {
            keep.add(hostRootId(workspace.__multihostHostId))
          }
        }
        // 本机会话不在联邦投影里；保留本机根，避免重载把当前本机会话藏起来。
        if (keep.size === 0) keep.add(LOCAL_HOST_ROOT_ID)
        return keep
      }

      /** 合成的主机行（远端主机根 / 本机根）：只能看，不能当工作区用。 */
      function isHostRootView(view) {
        return view?.__multihostHostRoot === true || view?.__multihostLocalRoot === true
      }

      function notifyFederatedStores(ctx) {
        try {
          const workspaces = getService(ctx, 'workspaces')
          workspaces?.model?.invalidate?.()
        } catch (error) {
          console.warn('[multihost] 通知官方工作区 store 失败', error)
        }
        try {
          const sessions = getService(ctx, 'sessions')
          if (sessions?.__multihostVersion) sessions.__multihostVersion.n += 1
          notifySessionList(ctx)
        } catch (error) {
          console.warn('[multihost] 通知官方会话 store 失败', error)
        }
      }

      /**
       * 在 `ClientWorkspaceModel.buildSnapshot` 上追加远端组。
       *
       * 追加在 `items` 末尾 = 本机在前、远端在后，正是需求要的顺序；官方
       * `installOrder`/`upsert` 只动它自己的 `this.items`，碰不到我们这份，
       * 所以 `workspace/follow` 推 baseline 不会把远端组冲掉。
       */
      function installFederatedWorkspaces(ctx) {
        const workspaces = getService(ctx, 'workspaces')
        const model = workspaces?.model
        if (!model || typeof model.buildSnapshot !== 'function') return false
        if (model.__multihostFederated) return true
        const original = model.buildSnapshot
        const wrapped = function buildSnapshot() {
          const snapshot = original.call(this)
          if (federated.workspaces.length === 0) return snapshot
          const items = [...snapshot.items]
          const isLocalId = (id) => !String(id ?? '').startsWith('multihost:')
          const localItems = items.filter((item) => isLocalId(item.workspaceId))
          // 本机根：只在真有本机工作区时出现，createdAt 取最早的那个（悬停卡片
          // 不会显示 1970）；放在远端行之前，根行顺序就是 本机 → 各主机。
          const localRoot = federated.workspaces.find((view) => view.__multihostLocalRoot)
          if (localRoot && localItems.length > 0) {
            const stamps = localItems
              .map((item) => Date.parse(item.createdAt ?? ''))
              .filter((stamp) => Number.isFinite(stamp))
            const created = new Date(stamps.length > 0 ? Math.min(...stamps) : 0).toISOString()
            items.push({ ...localRoot, createdAt: created, updatedAt: created })
          }
          for (const view of federated.workspaces) {
            if (view.__multihostLocalRoot) continue
            if (items.some((item) => item.workspaceId === view.workspaceId)) continue
            items.push(view)
          }
          const merge = (left, right) => [...new Set([...(left ?? []), ...right])]
          return {
            ...snapshot,
            items,
            // 官方按这两个集合过滤/排序；不合并的话远端归档会话会一直显示在默认视图里
            archivedSessionIds: merge(snapshot.archivedSessionIds, federated.archivedSessionIds),
            pinnedSessionIds: merge(snapshot.pinnedSessionIds, federated.pinnedSessionIds),
          }
        }
        return core.installPatch(addRestore, ({ set, defer }) => {
          defer(() => model.invalidate?.())
          set(model, 'buildSnapshot', wrapped)
          set(model, '__multihostFederated', true)
          model.invalidate?.()
        })
      }

      /**
       * 轻量提示条：官方侧栏/中栏没有「Host 离线」这种通用 toast，而自绘面板是
       * 明令禁止的。这里只做一条 4 秒后自动淡出的浮层文本，不抢占任何官方 UI。
       */
      function showNotice(message) {
        if (typeof document === 'undefined' || !message) return
        try {
          let node = document.getElementById('dshp-notice')
          if (!node) {
            node = document.createElement('div')
            node.id = 'dshp-notice'
            Object.assign(node.style, {
              position: 'fixed',
              left: '50%',
              bottom: '24px',
              transform: 'translateX(-50%)',
              zIndex: '2147483000',
              background: 'rgba(24,24,27,.92)',
              color: '#fff',
              padding: '8px 14px',
              borderRadius: '10px',
              font: '13px/20px system-ui, sans-serif',
              pointerEvents: 'none',
              transition: 'opacity .2s',
              maxWidth: '70vw',
            })
            document.body.appendChild(node)
          }
          node.textContent = message
          node.style.opacity = '1'
          clearTimeout(showNotice.timer)
          showNotice.timer = setTimeout(() => {
            node.style.opacity = '0'
          }, 4000)
        } catch {
          /* 浮层失败不影响功能 */
        }
      }

      function resetOfflineHosts() {
        document.getElementById(OFFLINE_STYLE_ID)?.remove()
        offlineHostsKey = null
      }

      return {
        stateFeed,
        emitStateFeed,
        refreshStateFeed,
        subscribeStateFeed,
        startStateFeed,
        addStateProcessor,
        hostStatus,
        federated,
        federationSnapshot,
        projectionSignature,
        sameIdSet,
        sameFederation,
        sameEnvironments,
        syncHostStatus,
        syncFederation,
        pruneStaleBindings,
        notifyFederatedStores,
        installFederatedWorkspaces,
        restores,
        applyOfflineHosts,
        installHostRowDelegates,
        resetOfflineHosts,
        OFFLINE_STYLE_ID,
        AUTO_COLLAPSE_KEY,
        AUTO_COLLAPSE_MIGRATION_KEY,
        readAutoCollapseMigrated,
        markAutoCollapseMigrated,
        readAutoCollapsedIds,
        writeAutoCollapsedIds,
        collapseRemoteGroups,
        HOST_GROUP_KEY,
        LOCAL_HOST_ROOT_ID,
        readHostGroupsEnabled,
        writeHostGroupsEnabled,
        hostRootId,
        keepGroupsForCurrent,
        isHostRootView,
        showNotice,
      }
    }

    exports.createFederation = createFederation
    return module.exports
  },
})
