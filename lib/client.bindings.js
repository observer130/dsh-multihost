/**
 * dsh-multihost — 客户端半：远端 binding、会话槽位与联邦写操作。
 *
 * 本 chunk 持有远端 SessionBinding 工厂、远端 binding 表、会话槽位过滤、
 * 联邦 store 的动作改投（写操作代理）与远端会话 binding 的安装逻辑。
 * 状态归属与依赖方向见 docs/架构.md §2.4、docs/插件开发规范.md §4.1。
 *
 * 依赖通过 createBindings(deps) 注入；factory 只定义 API，不产生顶层副作用。
 */

window.__ModuleLoader__.load({
  id: 'dsh-multihost',
  chunk: 'client.bindings.js',
  deps: ['./client.core.js'],
  factory(require) {
    const module = { exports: {} }
    const exports = module.exports
    const core = require('./client.core.js')
    const { installPatch } = core

    /**
     * 依赖（createBindings(deps)，也可经 deps 顶层传入同名成员）：
     *   core（缺省 require('./client.core.js')）：request、remoteRpc、remoteFetch、rawSessionId、
     *     virtualSessionId、tr、REMOTE_READ_ENDPOINTS。
     *   federation（deps.federation）：stateFeed、refreshStateFeed、subscribeStateFeed、federated、
     *     hostStatus、restores / federationRestores、showNotice、isHostRootView、syncFederation、
     *     notifyFederatedStores。
 *   control（deps.control）：federatedProjections、syncRemotePending、agentTargets、scopeMarker、
 *     makeSessionScope、markRemoteRead、mergeSummaryPatch、admittedQueueRequestIds、
 *     lastTurnLifecycle、hasWaitingQueue。
 *   workspaceFlowContext：编辑工作区对话框的宿主上下文（editProject 写入；
 *     目录流与工作区环境兼容层读取）。
 *   projectionSignature：联邦行级投影指纹（缺省 JSON.stringify）。
 *   React baseline：deps.React（缺省 require('react')）。
     *
     * 装配约定：remoteBindings / getRemoteBinding 交给 federation 与 control；
     * notifySessionList 交给 federation / control；syncRemoteSummaries 由入口通过
     * federation.addStateProcessor 注册，在 /state 成功时先于订阅者执行；federation.restores
     * 必须是同一个数组（或经 deps.federationRestores 传入），卸载时可以还原这里的动作改投。
     *
     * @param {object} [deps]
     * @returns {object} bindings API
     */
    function createBindings(deps = {}) {
      const coreDeps = deps.core && typeof deps.core === 'object' ? deps.core : core
      const federation = deps.federation && typeof deps.federation === 'object' ? deps.federation : {}
      const controlDeps = deps.control && typeof deps.control === 'object' ? deps.control : {}

      const pick = (name, source) => {
        if (deps[name] !== undefined) return deps[name]
        if (source && source[name] !== undefined) return source[name]
        return undefined
      }
      const missing = (name) => () => {
        throw new Error('[multihost] client.bindings 缺少依赖 ' + name)
      }
      const required = (name, source) => {
        const value = pick(name, source)
        return value === undefined ? missing(name) : value
      }

      const React = deps.React !== undefined ? deps.React : require('react')

      // ---- core ----
      const request = required('request', coreDeps)
      const remoteRpc = required('remoteRpc', coreDeps)
      const remoteFetch = required('remoteFetch', coreDeps)
      const rawSessionId = required('rawSessionId', coreDeps)
      const virtualSessionId = pick('virtualSessionId', coreDeps)
        ?? ((hostId, rawId) => `multihost:${hostId}:sess:${rawId}`)
      const virtualEnvironmentId = pick('virtualEnvironmentId', coreDeps)
        ?? ((hostId, rawId) => `multihost:${hostId}:env:${rawId}`)
      const virtualizeProjectionValues = pick('virtualizeProjectionValues', coreDeps)
        ?? ((_hostId, values) => values)
      const remoteFailureResult = pick('remoteFailureResult', coreDeps)
        ?? ((error, fallback = 'multihost/rpc-failed') => {
          const remoteCode = typeof error?.remoteCode === 'string' && error.remoteCode ? error.remoteCode : ''
          const code = remoteCode || (typeof error?.code === 'string' && error.code ? error.code : fallback)
          return {
            ok: false,
            error: {
              code,
              message: String(error?.message ?? error),
              ...(error?.details !== undefined ? { details: error.details } : {}),
            },
          }
        })
      const asNamedRemoteError = pick('asNamedRemoteError', coreDeps)
        ?? ((error, name, operation) => {
          if (!error || error.name === name) return error
          const remoteCode = typeof error?.remoteCode === 'string' ? error.remoteCode : ''
          if (!remoteCode || remoteCode.startsWith('gateway/')) return error
          const rpcError = { code: remoteCode, message: error.message ?? '' }
          if (error.details !== undefined) rpcError.details = error.details
          return Object.assign(new Error(error.message || remoteCode), {
            name,
            rpcError,
            ...(operation === undefined ? {} : { operation }),
          })
        })
      const tr = pick('tr', coreDeps) ?? ((key) => key)
      const REMOTE_READ_ENDPOINTS = pick('REMOTE_READ_ENDPOINTS', coreDeps)
        ?? new Set([
          'directoryPicker/list',
          'session/modelCatalog',
          'models/catalog',
          'session/attachment',
        ])

      // ---- federation ----
      const stateFeed = pick('stateFeed', federation)
      const refreshStateFeed = required('refreshStateFeed', federation)
      const subscribeStateFeed = required('subscribeStateFeed', federation)
      const federated = pick('federated', federation)
      const workspaceFlowContext = deps.workspaceFlowContext ?? null
      const hostStatus = pick('hostStatus', federation) ?? new Map()
      const projectionSignature = pick('projectionSignature', federation) ?? ((values) => JSON.stringify(values ?? null))
      const federationRestores = (() => {
        const configured = pick('federationRestores', federation)
        if (Array.isArray(configured)) return configured
        if (Array.isArray(federation.restores)) return federation.restores
        if (Array.isArray(deps.restores)) return deps.restores
        return []
      })()
      const showNotice = pick('showNotice', federation) ?? (() => {})
      const isHostRootView = pick('isHostRootView', federation) ?? (() => false)
      const syncFederation = required('syncFederation', federation)
      const notifyFederatedStores = required('notifyFederatedStores', federation)

      // ---- control ----
      const federatedProjections = pick('federatedProjections', controlDeps) ?? new Map()
      const syncRemotePending = pick('syncRemotePending', controlDeps) ?? (() => {})
      const agentTargets = pick('agentTargets', controlDeps) ?? new WeakMap()
      const scopeMarker = pick('scopeMarker', controlDeps)
        ?? ((source) => (typeof source?.__pbScope === 'string' ? source.__pbScope : undefined))
      const makeSessionScope = pick('makeSessionScope', controlDeps)
        ?? ((ctx, sessionId) => {
          const target = typeof ctx?.extend === 'function'
            ? ctx.extend({ name: `multihost:remote-session:${sessionId}`, __pbScope: sessionId })
            : ctx
          agentTargets.set(target, sessionId)
          return target
        })
      const markRemoteRead = pick('markRemoteRead', controlDeps) ?? (() => {})
      const mergeSummaryPatch = required('mergeSummaryPatch', controlDeps)
      const admittedQueueRequestIds = required('admittedQueueRequestIds', controlDeps)
      const lastTurnLifecycle = required('lastTurnLifecycle', controlDeps)
      const hasWaitingQueue = required('hasWaitingQueue', controlDeps)

      const remoteBindings = new Map()
      // 官方 list 快照的合并缓存键。只在合成 binding 的 mainView 归属变化时
      // 失效：每次 retain/release 都失效会让 useSessions 在引用切换期间反复
      // 重渲染，官方会把仍在用的 reference 当成已释放。
      let sessionListVersion = null
      function syncRemoteSummaries(state) {
        if (!state || remoteBindings.size === 0) return
        for (const host of state.hosts ?? []) {
          for (const workspace of host.workspaces ?? []) {
            for (const session of workspace.sessions ?? []) {
              const binding = remoteBindings.get(virtualSessionId(host.hostId, session.rawId))
              if (!binding || typeof binding.updateSummary !== 'function') continue
              binding.updateSummary({
                title: session.blank ? tr('session.new') : session.title || tr('session.untitled'),
                displayTitle: session.title || workspace.name || session.rawId,
                updatedAt: session.lastActivityAt,
                running: session.running === true,
                blank: session.blank === true,
                ...(typeof session.cwd === 'string' ? { cwd: session.cwd } : {}),
                ...(session.projectionValues && typeof session.projectionValues === 'object'
                  ? { projectionValues: session.projectionValues }
                  : {}),
              })
            }
          }
        }
      }
      /**
       * 在远端工作区里找可复用的 blank 会话（与官方 createInWorkspace 语义一致）。
       *
       * 官方点“新建会话”时会优先复用同工作区的空白会话，避免每次点击都在远端
       * 留下一个空会话。远端 `session/create` 接受 `sessionId` 表示复用。
       *
       * @param {string[]} sessionIds 工作区的 sessionIds
       * @param {Map<string, object>} sessions federated.sessions
       * @param {string[]} archivedSessionIds 归档集合
       * @returns {string|null}
       */
      function findReusableBlank(sessionIds, sessions, archivedSessionIds) {
        const archived = new Set(Array.isArray(archivedSessionIds) ? archivedSessionIds : [])
        for (const id of Array.isArray(sessionIds) ? sessionIds : []) {
          if (typeof id !== 'string' || archived.has(id)) continue
          const row = sessions.get(id)
          if (row?.blank === true) return id
        }
        return null
      }

      /**
       * 官方 `ClientSessions.fork` 的标题递增规则
       * （`dsh-api-session-controller/lib/types/client/sessions/service.js` 的
       * `incrementedTitle` / `increasedForkTitle`）。分支由本机发起、子会话却在
       * 远端，标题也得按同一条规则改一次，否则远端会留下与源会话同名的两行。
       */
      function incrementedTitle(title) {
        const ascii = /^(.*?)\((\d+)\)$/u.exec(title)
        if (ascii?.[1] !== undefined && ascii[2] !== undefined) {
          return `${ascii[1]}(${BigInt(ascii[2]) + 1n})`
        }
        const fullWidth = /^(.*?)（(\d+)）$/u.exec(title)
        if (fullWidth?.[1] !== undefined && fullWidth[2] !== undefined) {
          return `${fullWidth[1]}（${BigInt(fullWidth[2]) + 1n}）`
        }
        return `${title} (1)`
      }

      function increasedForkTitle(title, taken) {
        let next = incrementedTitle(title)
        while (taken.has(next)) next = incrementedTitle(next)
        return next
      }

      /**
       * 官方 `heldFacets` 只保留值为 true 的键；`retainScope` 路径拿到的
       * 已经是由官方收敛过的数组。合成 binding 与 fork 补丁共用这一条。
       */
      function heldFacetKeys(facets) {
        if (Array.isArray(facets)) return facets.filter((facet) => typeof facet === 'string')
        if (facets === null || typeof facets !== 'object') return []
        return Object.keys(facets).filter((facet) => facets[facet] === true)
      }

      /**
       * 远端不认识本地选中的 agent preset 时，是否值得去掉 preset 重试一次。
       * 远端的 preset 名册可能没有本地新增的名字（例如 standard）。
       */
      function shouldRetryWithoutAgentPreset(request, error) {
        if (typeof request?.agentPreset !== 'string' || !request.agentPreset) return false
        return /agent[- ]preset/i.test(String(error?.message ?? error))
      }

      /**
       * 把转发失败的远端错误还原成官方 `WorkspaceArchiveError` 形状。
       *
       * 官方 `uiWorkspace.archiveAllSessions` 只认 `name === 'WorkspaceArchiveError'`：
       * `rpcError.code === 'workspace/sessions-active'` 时按 `details.sessions.length`
       * 显示「有 N 个会话正在执行任务，请先停止后重试」；其它错误一律通用失败文案。
       * 宿主半在 `/hosts/<id>/rpc` 的失败信封里透传远端业务码 `remoteCode` 与
       * `details`，这里按官方错误类的字段重新包装。
       */
      function asWorkspaceArchiveError(error) {
        return asNamedRemoteError(error, 'WorkspaceArchiveError')
      }

      /**
       * 编辑工作区对话框按 `name === 'WorkspaceCommandError'` 和
       * `rpcError.code` 区分 `workspace/environment-*` 等业务拒绝；把远端
       * 业务码重新包成同形对象。
       */
      function asWorkspaceCommandError(error, operation) {
        return asNamedRemoteError(error, 'WorkspaceCommandError', operation)
      }

      /**
       * 联邦写操作：官方侧栏的菜单、悬停按钮、拖拽会调**本机**服务，参数却是远端 id。
       * 这一层按 id 归属把调用改投到远端（都在 `lib/rpc.js` 白名单内），
       * 跨主机拖拽这类没法代理的直接拒绝——绝不能让本机拿远端 id 去写自己的状态。
       */
      function installFederatedActions(ctx, rpc) {
        const get = (name) => (typeof ctx?.get === 'function' ? ctx.get(name) : ctx?.[name])
        const workspaces = get('workspaces')
        const sessions = get('sessions')
        const uiWorkspace = get('uiWorkspace')
        if (!workspaces || !sessions || !uiWorkspace) return false
        if (workspaces.__multihostFedActions) return true
        return installPatch(restore => federationRestores.push(restore), ({ set }) => {
          patchActions(workspaces, sessions, uiWorkspace, rpc, ctx, set)
        })
      }

      function patchActions(workspaces, sessions, uiWorkspace, rpc, ctx, set) {

        const viewOf = (workspaceId) => federated.workspaces.find((item) => item.workspaceId === workspaceId)
        const setEditDialogContext = (workspaceId, hostId) => {
          if (!workspaceFlowContext) return
          workspaceFlowContext.editHost = hostId
          workspaceFlowContext.editWorkspaceId = workspaceId
        }
        const hostOfSession = (sessionId) => federated.sessions.get(sessionId)?.__multihostHostId
        const refresh = () => {
          // 写后立即刷新；共享 feed 的订阅者负责 syncFederation。
          void refreshStateFeed({ force: true })
        }
        const hostNameOf = (view) => hostStatus.get(view?.__multihostHostId)?.name ?? view?.title ?? tr('host.remote')
        /** 未代理的动作：提示里要写清是哪台机器。 */
        const reject = (view) => Promise.reject(new Error(tr('notice.remoteUnsupported', { host: hostNameOf(view) })))
        /** 合成主机行：建会话/改名/删除一律拦下，别让它落进本机 controller 或远端。 */
        const rejectHostRoot = () => Promise.reject(new Error(tr('notice.hostGroup')))
        /**
         * 按目录合成的工作区在远端没有实体（`workspaceId` 为空），改名/删除都没有
         * 可代理的对象——明确说清原因，别让用户以为是我们没实现。
         */
        const rejectSynthetic = () => Promise.reject(new Error(tr('notice.syntheticWorkspace')))
        /** 把 service 方法包一层：handler 返回非 undefined 就由它接管。 */
        const wrap = (target, name, handler) => {
          const original = target[name]
          if (typeof original !== 'function') return
          const patched = function patched(...args) {
            const handled = handler(args, original)
            return handled === undefined ? original.apply(this, args) : handled
          }
          set(target, name, patched)
        }
        const remote = (hostId, endpoint, args) => rpc(hostId, endpoint, args).then((value) => {
          refresh()
          return value
        })

        /**
         * 等 `/state` 把新会话投影进 `federated.sessions`。
         *
         * 官方 `forkAt` 一拿到返回值就 `uiWorkspace.openSession(childId)`，而
         * `retain` 只对联邦里的行造远端 binding；晚一拍就会落到「未知会话」，
         * 中栏停在新会话页。宿主半在 fork RPC 返回前已回写快照（peers.applyLocalEcho），
         * 所以这里强制重拉一次 `/state` 就够，轮询只兜网络抖动。
         */
        const waitForFederatedSession = async (sessionId) => {
          for (let attempt = 0; attempt < 20; attempt += 1) {
            if (federated.sessions.has(sessionId)) return true
            await refreshStateFeed({ force: true })
            if (federated.sessions.has(sessionId)) return true
            await new Promise((resolve) => setTimeout(resolve, 300))
          }
          return false
        }

        /**
         * 子行等不到时补一条本地占位：`retain` 只对联邦里的行造远端 binding，
         * 不能因为一次 `/state` 抖动就让官方 `openSession` 落到未知会话。
         * 下一轮 `/state` 会用真实行覆盖它（source 行仍保留在同一个工作区）。
         */
        const ensureFederatedChildRow = (hostId, childId, sourceId, title) => {
          if (federated.sessions.has(childId)) return true
          const source = federated.sessions.get(sourceId)
          if (!source) return false
          const nextTitle = typeof title === 'string' && title ? title : source.title
          federated.sessions.set(childId, {
            id: childId,
            ...(nextTitle === undefined ? {} : { title: nextTitle }),
            displayTitle: nextTitle ?? source.displayTitle,
            updatedAt: Date.now(),
            running: false,
            blank: false,
            ...(typeof source.cwd === 'string' && source.cwd ? { cwd: source.cwd } : {}),
            retainedBy: {},
            __multihostHostId: hostId,
          })
          const owner = federated.workspaces.find(
            (view) => Array.isArray(view.sessionIds) && view.sessionIds.includes(sourceId),
          )
          if (owner) {
            const index = owner.sessionIds.indexOf(sourceId)
            owner.sessionIds.splice(index + 1, 0, childId)
          }
          notifyFederatedStores(ctx)
          return true
        }

        /**
         * 读会话当前的 inbox 队列（`next-turn` / `next-step`）里的用户输入。
         *
         * 官方 `session/fork` 按事件前缀复制种子：源会话里排队、尚未消费的输入，
         * 其 `agent/inbox/spliced` 插在分支点之前，于是会被子会话继承。这些输入
         * 在源会话里还没有真正发出，不应带进新会话。
         */
        const queuedUserItemIdsFromInbox = (inbox) => {
          const queues = inbox?.queues ?? inbox
          const ids = []
          for (const target of ['next-turn', 'next-step']) {
            for (const item of queues?.[target] ?? []) {
              if (item?.source?.kind === 'user' && typeof item.id === 'string' && item.id) {
                ids.push(item.id)
              }
            }
          }
          return ids
        }

        const queuedUserItemIds = (sessionId) => {
          if (typeof sessionId !== 'string') return []
          const binding = sessions.binding?.(sessionId)
          const live = binding?.session?.projections?.faceOf?.('inbox')?.getSnapshot?.()
          const fallback = sessions.list.getSnapshot()?.projectionsBySession?.[sessionId]?.values?.inbox
          return queuedUserItemIdsFromInbox(live ?? fallback)
        }

        /**
         * 子会话刚 fork 完时还没有本地 binding，`queuedUserItemIds(childId)`
         * 读不到它的投影；直接读远端 `/session?raw=1` 的 `values.inbox`，
         * 以子会话实际继承到的队列为准（源投影可能已过期）。
         */
        const remoteQueuedUserItemIds = async (hostId, sessionId) => {
          const query = new URLSearchParams({ hostId, id: rawSessionId(hostId, sessionId), limit: '1', raw: '1' })
          const raw = await remoteFetch(hostId, `/session?${query.toString()}`)
          return queuedUserItemIdsFromInbox(raw?.values?.inbox)
        }

        /**
         * 从分支子会话里删掉继承来的排队输入。
         *
         * 本地走 manager 里具体 `Session.updateQueue`（公开的 binding.session
         * 只有只读 face），远端走 RPC；两边都只发 `{kind:'remove'}`，不改变源会话。
         */
        const clearInheritedQueue = async (hostId, childId, itemIds) => {
          for (const itemId of itemIds) {
            const request = {
              sessionId: childId,
              itemId,
              action: { kind: 'remove' },
            }
            try {
              if (hostId) {
                await rpc(hostId, 'session/updateQueue', { request })
              } else {
                const session = sessions.manager?.get?.(childId) ?? sessions.binding?.(childId)?.session
                if (typeof session?.updateQueue !== 'function') {
                  throw new Error(tr('error.localQueue'))
                }
                const result = await session.updateQueue(itemId, { kind: 'remove' })
                if (result && result.ok === false) throw result.error
              }
            } catch (error) {
              // 源会话可能已经把这一项消费掉，或子种子里没有这一项；官方返回
              // queue-item-not-found 属于正常收敛，不该阻断分支。
              if (error?.code !== 'session/queue-item-not-found') {
                console.warn('[multihost] 清理分支继承的排队输入失败', error)
              }
            }
          }
        }

        /**
         * 分支清理不能反过来阻断分支本身：读投影或删队列失败时只记日志，
         * 仍把 childId 交给官方的 openSession。
         */
        const cleanChildQueue = async (hostId, childId, sourceId, childItemIds = []) => {
          try {
            const inherited = new Set([
              ...childItemIds,
              ...queuedUserItemIds(childId),
              ...queuedUserItemIds(sourceId),
            ])
            if (inherited.size > 0) await clearInheritedQueue(hostId, childId, [...inherited])
          } catch (error) {
            console.warn('[multihost] 分支继承队列清理失败', error?.stack ?? error)
          }
        }

        /**
         * 远端分支：官方 `ISessions.fork` 的契约是
         * `fork({sessionId, atSeq?, allowMigration?, increaseTitle?, onCreated?}) → childId:string`。
         *
         * - `atSeq` 是包含式截断点，必须原样带给远端 Host，否则 fork 会走
         *   “最近一个完整轮次”而变成完整克隆；
         * - 返回子会话**原始 id**（不是 RPC 信封），调用方立刻拿它 openSession；
         * - 子行先进入联邦投影，再按官方顺序回调 onCreated、递增标题。
         */
        const forkRemoteSession = async (hostId, request) => {
          const sourceId = request.sessionId
          const listedTitle = request.increaseTitle
            ? sessions.list.getSnapshot().byId[sourceId]?.title ?? federated.sessions.get(sourceId)?.title
            : undefined
          const sourceTitle = typeof listedTitle === 'string' && listedTitle ? listedTitle : undefined
          const forkRequest = { sessionId: sourceId }
          if (request.atSeq !== undefined) forkRequest.atSeq = request.atSeq
          if (request.allowMigration !== undefined) forkRequest.allowMigration = request.allowMigration
          const value = await rpc(hostId, 'session/fork', { request: forkRequest })
          const childId = typeof value?.sessionId === 'string' && value.sessionId ? virtualSessionId(hostId, value.sessionId) : ''
          if (!childId) throw new Error(tr('error.sessionId'))
          if (!(await waitForFederatedSession(childId))) {
            // 子会话已经在 Host 上创建成功；这里不能因为 `/state` 晚一拍就抛错，
            // 否则官方 `forkAt` 的 catch 会把“打开子会话”整段跳过。
            if (!ensureFederatedChildRow(hostId, childId, sourceId, sourceTitle)) {
              throw new Error(tr('error.forkMissing'))
            }
          }
          if (request.atSeq !== undefined && request.allowMigration !== true) {
            // 先等子行落进联邦（或补占位），再读子会话真实投影：fork 后立刻读
            // 源队列会漏掉“源投影尚未刷新”的情况，子会话仍会继承排队输入。
            const childItemIds = await remoteQueuedUserItemIds(hostId, childId).catch((error) => {
              console.warn('[multihost] 读取分支会话队列失败', error)
              return []
            })
            await cleanChildQueue(hostId, childId, sourceId, childItemIds)
          }
          request.onCreated?.(childId)
          if (sourceTitle !== undefined) {
            // 标题只是分支的附属动作：远端改名校验失败也不该连累会话打开。
            try {
              const list = sessions.list.getSnapshot()
              const taken = new Set()
              for (const id of list.ids ?? []) {
                // 官方只拿本 Host 的标题去重；本机/其他 Host 的同名行不参与。
                if (hostOfSession(id) !== hostId) continue
                const title = list.byId?.[id]?.title
                if (typeof title === 'string' && title) taken.add(title)
              }
              const title = increasedForkTitle(sourceTitle, taken)
              await rpc(hostId, 'session/rename', { request: { sessionId: childId, title } })
              await refreshStateFeed({ force: true })
            } catch (error) {
              console.warn('[multihost] 分支会话标题递增失败', error)
            }
          }
          return childId
        }

        /**
         * 本地分支同样要清继承队列：官方 `session/fork` 只按事件前缀复制，
         * 源会话里排队未消费的用户输入会随 `agent/inbox/spliced` 进入子会话。
         */
        const forkLocalSession = async (original, request) => {
          const sourceId = request?.sessionId
          if (typeof sourceId !== 'string') return original.call(sessions, request)
          const childId = await original.call(sessions, request)
          if (typeof childId === 'string' && request?.atSeq !== undefined && request?.allowMigration !== true) {
            // 先让官方 openSession 完成导航，再异步清队列：清理需要读子会话
            // 投影，若在 fork 的同一个微任务里做，会干扰官方的会话打开。
            setTimeout(() => { void cleanChildQueue(undefined, childId, sourceId) }, 0)
          }
          return childId
        }

        // ---- 工作区 ----
        const virtualizeWorkspaceView = (base, returned) => {
          if (!returned || typeof returned !== 'object') return base
          const hostId = base.__multihostHostId
          const hostName = hostStatus.get(hostId)?.name
          const baseTitle = typeof base.title === 'string' ? base.title : ''
          const suffix = typeof hostName === 'string' && hostName && baseTitle.endsWith(` · ${hostName}`)
            ? ` · ${hostName}`
            : ''
          const title = typeof returned.title === 'string' ? `${returned.title}${suffix}` : base.title
          const sessionIds = Array.isArray(returned.sessionIds)
            ? returned.sessionIds
                .filter((id) => typeof id === 'string' && id)
                .map((id) => virtualSessionId(hostId, id))
            : base.sessionIds
          const defaultEnvironmentId =
            typeof returned.defaultEnvironmentId === 'string' && returned.defaultEnvironmentId
              ? virtualEnvironmentId(hostId, returned.defaultEnvironmentId)
              : base.defaultEnvironmentId
          return {
            ...base,
            ...returned,
            workspaceId: base.workspaceId,
            path: base.path,
            title,
            sessionIds,
            ...(defaultEnvironmentId === undefined ? {} : { defaultEnvironmentId }),
          }
        }
        wrap(workspaces, 'rename', ([workspaceId, title]) => {
          const view = viewOf(workspaceId)
          if (!view) return undefined
          if (isHostRootView(view)) return rejectHostRoot()
          if (!view.__multihostRawWorkspaceId) return rejectSynthetic()
          // IWorkspaces.rename 返回 WorkspaceView；远端 workspace/rename 返回
          // {workspace}，这里解包并保留对话框可识别的业务错误。
          return remote(view.__multihostHostId, 'workspace/rename', {
            request: { workspaceId: view.__multihostRawWorkspaceId, title },
          }).then(
            (value) => virtualizeWorkspaceView(view, value?.workspace ?? value),
            (error) => {
              throw asWorkspaceCommandError(error, 'rename')
            },
          )
        })
        wrap(workspaces, 'delete', ([workspaceId]) => {
          const view = viewOf(workspaceId)
          if (!view) return undefined
          if (isHostRootView(view)) return rejectHostRoot()
          if (!view.__multihostRawWorkspaceId) return rejectSynthetic()
          return remote(view.__multihostHostId, 'workspace/delete', {
            request: { workspaceId: view.__multihostRawWorkspaceId },
          }).then(() => undefined)
        })
        // 「归档所有会话」是工作区级批量写：官方消费返回的「本次新归档会话 id」
        // 数组（计数、清主视图、emit `workspace/sessions-archived`），所以只回传它。
        wrap(workspaces, 'archiveAllSessions', ([workspaceId]) => {
          const view = viewOf(workspaceId)
          if (!view) return undefined
          if (isHostRootView(view)) return rejectHostRoot()
          if (!view.__multihostRawWorkspaceId) return rejectSynthetic()
          return remote(view.__multihostHostId, 'workspace/archiveAllSessions', {
            request: { workspaceId: view.__multihostRawWorkspaceId },
          }).then(
            (value) => {
              const ids = Array.isArray(value?.newlyArchivedSessionIds) ? value.newlyArchivedSessionIds : []
              return ids.filter((id) => typeof id === 'string' && id !== '')
            },
            (error) => {
              throw asWorkspaceArchiveError(error)
            },
          )
        })
        for (const [name, endpoint, extra] of [
          ['archiveSession', 'workspace/archiveSession', { stopActivity: true }],
          ['unarchiveSession', 'workspace/unarchiveSession', {}],
          ['pinSession', 'workspace/pinSession', {}],
          ['unpinSession', 'workspace/unpinSession', {}],
        ]) {
          wrap(workspaces, name, ([sessionId]) => {
            const hostId = hostOfSession(sessionId)
            if (!hostId) return undefined
            return remote(hostId, endpoint, { request: { sessionId, ...extra } })
          })
        }
        // 拖拽排序：跨主机没有统一顺序，远端内部顺序也不该由本机写。
        wrap(workspaces, 'insertBefore', ([workspaceId, beforeWorkspaceId]) => {
          const view = viewOf(workspaceId) ?? viewOf(beforeWorkspaceId)
          return view ? reject(view) : undefined
        })
        wrap(workspaces, 'insertSessionBefore', ([workspaceId, sessionId]) => {
          const view = viewOf(workspaceId)
          if (view) return reject(view)
          return hostOfSession(sessionId) ? reject({ __multihostHostId: hostOfSession(sessionId) }) : undefined
        })

        // 编辑工作区对话框入口：合成主机行/按目录合成的工作区拒绝打开，
        // 真实远端工作区交给官方对话框（环境与写入由兼容层代理）。
        const originalEditProject = uiWorkspace.editProject
        if (typeof originalEditProject === 'function') {
          wrap(uiWorkspace, 'editProject', ([workspaceId]) => {
            const view = viewOf(workspaceId)
            if (!view) {
              setEditDialogContext(workspaceId, 'local')
              return undefined
            }
            if (isHostRootView(view)) {
              showNotice(tr('notice.hostGroup'))
              return Promise.resolve()
            }
            if (!view.__multihostRawWorkspaceId) {
              showNotice(tr('notice.syntheticWorkspace'))
              return Promise.resolve()
            }
            setEditDialogContext(workspaceId, view.__multihostHostId)
            return undefined
          })
        }

        // ---- 会话 ----
        wrap(sessions, 'rename', ([sessionId, title]) => {
          const hostId = hostOfSession(sessionId)
          if (!hostId) return undefined
          return remote(hostId, 'session/rename', { request: { sessionId, title } })
        })
        wrap(sessions, 'fork', ([request], original) => {
          const hostId = hostOfSession(request?.sessionId)
          if (hostId) return forkRemoteSession(hostId, request)
          return forkLocalSession(original, request)
        })

        // ---- 新建会话：官方会拿远端 cwd 在本机建本地会话，必须改投远端 ----
        const originalOpenWorkspace = uiWorkspace.openWorkspace
        if (typeof originalOpenWorkspace === 'function') {
          const patchedOpenWorkspace = function openWorkspace(workspaceId, beforeOpen, options) {
            const view = viewOf(workspaceId)
            if (!view) return originalOpenWorkspace.call(this, workspaceId, beforeOpen, options)
            if (isHostRootView(view)) {
              // 离线主机没有可展开的子项，点它只解释为什么是空的。
              const info = view.__multihostHostId ? hostStatus.get(view.__multihostHostId) : null
              showNotice(
                info && info.status !== 'online'
                  ? tr('tree.offline', { host: info.name ?? view.title })
                  : tr('notice.hostGroup'),
              )
              return Promise.resolve()
            }
            if (!view.__multihostRawWorkspaceId) {
              showNotice(tr('notice.syntheticWorkspace'))
              return Promise.resolve()
            }
            // 与官方 createInWorkspace 对齐：复用同工作区的 blank，并把
            // 新会话页选的 agentPreset 传给 Host（否则远端会用默认 preset）。
            const createRequest = { workspaceId: view.__multihostRawWorkspaceId }
            const preset = typeof options?.agentPreset === 'string' ? options.agentPreset : ''
            if (preset) createRequest.agentPreset = preset
            const reusable = findReusableBlank(view.sessionIds, federated.sessions, federated.archivedSessionIds)
            if (reusable) createRequest.sessionId = reusable
            const createRemoteSession = (creation) =>
              rpc(view.__multihostHostId, 'session/create', { request: creation }).then(async (value) => {
                const id = value?.sessionId && virtualSessionId(view.__multihostHostId, value.sessionId)
                if (typeof id !== 'string' || !id) throw new Error(tr('error.sessionId'))
                // 刚建的会话要等快照刷新才进联邦投影；轮询到它出现再选中。
                for (let attempt = 0; attempt < 20; attempt += 1) {
                  if (federated.sessions.has(id)) {
                    this.openSession(id)
                    // 官方 `replaceMain` 会在 retain 之后跑 beforeOpen（准备草稿/首条 prompt）。
                    // 不调它，composer 的输入 shell 就不会初始化——能打字，但发不出去。
                    try {
                      if (typeof beforeOpen === 'function') beforeOpen(id)
                    } catch (error) {
                      console.warn('[multihost] 远端会话草稿初始化失败', error)
                    }
                    return
                  }
                  try {
                    const state = await request('/state')
                    syncFederation(ctx, state)
                  } catch {
                    /* 下一轮再试 */
                  }
                  await new Promise((resolve) => setTimeout(resolve, 300))
                }
                throw new Error(tr('error.sessionMissing'))
              })
            return (async () => {
              try {
                return await createRemoteSession(createRequest)
              } catch (error) {
                // 远端不认识本地新增的 preset 名（例如 standard）；
                // 让远端用它自己的默认 preset，别让新会话直接失败。
                if (!shouldRetryWithoutAgentPreset(createRequest, error)) throw error
                const { agentPreset: _ignored, ...fallbackRequest } = createRequest
                return createRemoteSession(fallbackRequest)
              }
            })().catch((error) => {
              this.notify?.({ kind: 'createFailed', message: String(error?.message ?? error) })
            })
          }
          set(uiWorkspace, 'openWorkspace', patchedOpenWorkspace)
        }
        set(workspaces, '__multihostFedActions', true)
      }
      /**
       * 把宿主半转来的 base64 附件写回远端返回值（`readBytes` 的 `data` 字段）。
       * 网关原生用 multipart 传字节，这里按 `attachments[].path` 还原成 Uint8Array。
       */
      function applyBytesAtPath(target, path, base64) {
        if (!Array.isArray(path) || path.length === 0 || target == null) return
        // path 来自远端 multipart metadata；只允许沿自有属性走，且拒绝原型链
        // 关键字，否则远端的 ["__proto__","x"] 会写到 Object.prototype 上。
        const unsafe = new Set(['__proto__', 'constructor', 'prototype'])
        const safeKey = (key) =>
          (typeof key === 'string' || typeof key === 'number') && !unsafe.has(String(key))
        let cursor = target
        for (let index = 0; index < path.length - 1; index += 1) {
          const segment = path[index]
          if (!safeKey(segment) || !Object.hasOwn(cursor, segment)) return
          cursor = cursor[segment]
          if (cursor == null || typeof cursor !== 'object') return
        }
        const key = path[path.length - 1]
        if (cursor == null || typeof cursor !== 'object' || !safeKey(key) || !Object.hasOwn(cursor, key)) return
        try {
          const binary = atob(base64)
          const bytes = new Uint8Array(binary.length)
          for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index)
          cursor[key] = bytes
        } catch {
          /* 保持原占位 */
        }
      }

      function usePeerState() {
        const [state, setState] = React.useState(() => stateFeed.value)
        const [error, setError] = React.useState(() => stateFeed.error)

        React.useEffect(() => {
          let alive = true
          const unsubscribe = subscribeStateFeed((next, nextError) => {
            if (!alive) return
            if (next) setState(next)
            setError(nextError ?? null)
          })
          return () => {
            alive = false
            unsubscribe()
          }
        }, [])

        // 变更操作后立即拉新；所有消费者共享同一次刷新。
        return { state, error, refresh: () => refreshStateFeed({ force: true }) }
      }

      /**
       * 向上翻页的单页预算：与官方 loadOlder 的 turnWindow.minMessages 对齐，
       * 远端会在 Turn 边界收页（实际返回可能略多）。
       */
      const HISTORY_PAGE_SIZE = 50

      /**
       * base64 → 字节数组。
       *
       * 官方图片缓存按 `readAttachment()` 返回 `{attachment, data: Uint8Array}`
       * 消费（`loadCanonical` 直接把 `data` 交给 Blob / `bytesToBase64`），而远端
       * `session/attachment` 给的是 base64 字符串，这里做一次转换。
       */
      function base64ToBytes(base64) {
        const binary = atob(base64)
        const bytes = new Uint8Array(binary.length)
        for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i)
        return bytes
      }

      /**
       * File → base64（去掉 data URL 前缀）。
       *
       * 远端 `fileUploads/upload` 收 base64 而不是 multipart；官方 composer 的
       * 上传服务收的是 File，所以这里做一次转换。
       */
      function fileToBase64(file) {
        return new Promise((resolve, reject) => {
          const reader = new FileReader()
          reader.onload = () => {
            const text = String(reader.result ?? '')
            const comma = text.indexOf(',')
            resolve(comma >= 0 ? text.slice(comma + 1) : text)
          }
          reader.onerror = () => reject(reader.error ?? new Error(tr('error.uploadRead')))
          reader.readAsDataURL(file)
        })
      }

      /**
       * 纯通知：触发一次 list store 更新，让 `useSessions` 订阅者重算。
       * 用于切换会话（retain 路径）——内容由 getSnapshot 重新合并，这里只求一次通知。
       */
      let sessionListNotifyTimer = null
      let sessionListNotifyCtx = null
      function notifySessionList(ctx) {
        if (ctx) sessionListNotifyCtx = ctx
        if (sessionListNotifyTimer !== null) return
        // 控制流一个事件里可能连发多帧（baseline 后紧跟 projection）；每帧都 set
        // 会让官方 Immer store 做 N 次全量重算。合成一帧，最多 60Hz 通知一次。
        sessionListNotifyTimer = setTimeout(() => {
          sessionListNotifyTimer = null
          const target = sessionListNotifyCtx
          sessionListNotifyCtx = null
          try {
            const sessions = typeof target?.get === 'function' ? target.get('sessions') : target?.sessions
            const listObj = sessions?.list
            if (listObj?.set && listObj?.getSnapshot) listObj.set({ ...listObj.getSnapshot() })
          } catch {
            /* Immer 不接受就跳过，别阻塞交互 */
          }
        }, 16)
      }

      /**
       * 触发 `useSessions` 的订阅者（publishMain / ui-layout 的 DocumentTitle）。
       *
       * 远端绑定不走 `publishRetention`，内部的 `list.set` 也就不会发生，
       * 于是 `useSessions(selector)` 的订阅者不会重算——表现为主视图标题 /
       * 浏览器标题冻结在旧值。这里按官方 `publishRetention` 的形状更新那一行
       * （纯数据浅拷贝），Immer 才接受。
       *
       * 返回是否成功落到 store。
       */
      function patchListRow(ctx, sessionId, patch) {
        try {
          const sessions = typeof ctx?.get === 'function' ? ctx.get('sessions') : ctx?.sessions
          const listObj = sessions?.list
          if (!listObj?.set || !listObj?.getSnapshot) return false
          const state = listObj.getSnapshot()
          const row = state.byId?.[sessionId]
          if (!row) return false
          const nextRow = { ...row }
          let changed = false
          for (const [key, value] of Object.entries(patch)) {
            if (value === undefined || nextRow[key] === value) continue
            nextRow[key] = value
            changed = true
          }
          if (!changed) return false
          listObj.set({ ...state, byId: { ...state.byId, [sessionId]: nextRow } })
          return true
        } catch {
          return false
        }
      }

      /**
       * 后备：store 不接受时直接改浏览器标题。
       * ui-layout 的 DocumentTitle 只在 selector 变化时重写，所以这一改能留住。
       */
      function patchDocumentTitle(title) {
        try {
          if (!title) return
          const current = document.title
          const sep = current.indexOf(' — ')
          const product = sep > 0 ? current.slice(sep) : ''
          document.title = `${title}${product}`
        } catch {
          /* 忽略 */
        }
      }

      /**
       * `session/attachment` 的请求体。
       *
       * 远端 `session/attachment` 只收一个 `request` 参数，`attachment` 是**整条
       * 图片引用**（`ImageAttachmentRef`），不是它的 `attachmentId`。官方
       * `HistoricalImageCache` 正是把引用对象原样传给 binding 的
       * `readAttachment(attachment)`，这里照抄同一形状。
       * 形状不符返回 null，由调用方翻译成 multihost 错误。
       */
      function attachmentRequest(sessionId, attachment) {
        if (typeof attachment !== 'object' || attachment === null) return null
        if (typeof attachment.attachmentId !== 'string' || attachment.attachmentId === '') return null
        return { sessionId, attachment }
      }

      /**
       * 合成 SessionBinding：records → SessionEventWindow + 可写的 SessionFace。
       *
       * prompt/cancel/updateQueue 走 `/hosts/<id>/rpc` 白名单代理，发到远端真跑；
       * beginSubmission 按官方语义挂本地 echo（placement 区分 queued/steering/transcript），
       * 轮询观察到对应 user/message 后退役。
       * 增量轮询 2s，运行中 1s，页面隐藏暂停；新 records 以 append 入窗。
       * faceOf('modelSelection') 喂 projections 的真实投影。
       * 窗口维护 firstSeq，实现 loadOlder/loadThrough（prepend 更早的页）。
       */
      function createRemoteBinding({ ctx, hostId, hostName, sessionId, records, summary, values, hasMore, onDispose, address }) {
        // 官方 `sessions.scope(id)` 返回、`scopeOf(ctx)` 认回会话的上下文（见 makeSessionScope）。
        const scopeCtx = makeSessionScope(ctx, sessionId)
        // 子代理会话读正文必须带父地址，裸 sessionId 会被远端拒绝
        // （`subagent Sessions require their durable parent address`）。
        // 正文首帧、增量轮询、向上翻页三处共用这一截查询串。
        const addressQuery = address && typeof address.parentSessionId === 'string'
          ? `&parent=${encodeURIComponent(rawSessionId(hostId, address.parentSessionId))}&mode=${encodeURIComponent(address.mode ?? 'unknown')}`
          : ''
        const toEntries = (list) =>
          (list ?? [])
            .map((record) => (record && record.event ? { type: 'event', event: record.event } : null))
            .filter(Boolean)
        const seqOf = (entry) => Number(entry?.event?.seq) || 0
        const entries = toEntries(records)
        // ---- 事件窗（可变，订阅者通知；缓存对象防 React #185） ----
        const windowListeners = new Set()
        let windowSnapshot = {
          entries,
          hasMore: hasMore === true,
          revision: 1,
          change: { kind: 'replace', entries },
        }
        let lastSeq = entries.reduce((max, entry) => Math.max(max, seqOf(entry)), 0)
        // 窗口里最早的一条（向上翻页的排他上界）；空窗为 null
        let firstSeq = entries.reduce((min, entry) => {
          const seq = seqOf(entry)
          if (!seq) return min
          return min === null ? seq : Math.min(min, seq)
        }, null)
        // 官方 chat 的上滚分两段：loadOlder({deferConsumption:true}) 只准备页，
        // 等滚动位置确认后再 consumeOlder() 同步发布。这里保存待发布的页，
        // 避免官方把「已发布」误判成「没有可消费的页」而反复请求。
        let pendingOlder = null
        const notifyWindow = () => {
          for (const fn of [...windowListeners]) fn()
        }
        const replaceEntries = (nextEntries) => {
          const nextFirst = nextEntries.reduce((min, entry) => {
            const seq = seqOf(entry)
            if (!seq) return min
            return min === null ? seq : Math.min(min, seq)
          }, null)
          windowSnapshot = {
            entries: nextEntries,
            // 整窗换成 tail 页后，更早的历史一定还在（除非已到 seq=1）
            hasMore: nextFirst !== null && nextFirst > 1,
            revision: windowSnapshot.revision + 1,
            change: { kind: 'replace', entries: nextEntries },
          }
          lastSeq = nextEntries.reduce((max, entry) => Math.max(max, seqOf(entry)), 0)
          firstSeq = nextFirst
          syncSessionPaging()
          notifyWindow()
        }
        const appendRecords = (newRecords) => {
          const added = toEntries(newRecords)
          if (added.length === 0) return
          windowSnapshot = {
            entries: [...windowSnapshot.entries, ...added],
            hasMore: windowSnapshot.hasMore,
            revision: windowSnapshot.revision + 1,
            change: { kind: 'append', entries: added },
          }
          lastSeq = added.reduce((max, entry) => Math.max(max, seqOf(entry)), lastSeq)
          if (firstSeq === null) firstSeq = added.reduce((min, entry) => Math.min(min, seqOf(entry)), Infinity)
          syncSessionPaging()
          notifyWindow()
        }
        // 向上翻页：older 是**更早**的一页，拼在窗口前面（官方 assembler 的 prepend 语义）
        const prependEntries = (olderEntries, olderHasMore) => {
          if (olderEntries.length === 0) {
            windowSnapshot = {
              ...windowSnapshot,
              hasMore: false,
              revision: windowSnapshot.revision + 1,
              change: { kind: 'prepend', entries: [] },
            }
            syncSessionPaging()
            notifyWindow()
            return
          }
          const nextFirst = olderEntries.reduce((min, entry) => {
            const seq = seqOf(entry)
            if (!seq) return min
            return min === null ? seq : Math.min(min, seq)
          }, null)
          windowSnapshot = {
            entries: [...olderEntries, ...windowSnapshot.entries],
            hasMore: olderHasMore === true,
            revision: windowSnapshot.revision + 1,
            change: { kind: 'prepend', entries: olderEntries },
          }
          firstSeq = nextFirst ?? firstSeq
          syncSessionPaging()
          notifyWindow()
        }
        const eventSource = {
          getSnapshot: () => windowSnapshot,
          subscribe: (fn) => {
            windowListeners.add(fn)
            return () => windowListeners.delete(fn)
          },
        }
        // ---- 投影面（modelSelection 等） ----
        let projectionValues = values && typeof values === 'object'
          ? virtualizeProjectionValues(hostId, values)
          : null
        const projectionFaces = new Map()
        const projections = {
          faceOf: (key) => {
            if (!projectionFaces.has(key)) {
              const listeners = new Set()
              const face = {
                getSnapshot: () => projectionValues?.[key],
                subscribe: (fn) => {
                  listeners.add(fn)
                  return () => listeners.delete(fn)
                },
                __listeners: listeners,
              }
              projectionFaces.set(key, face)
            }
            return projectionFaces.get(key)
          },
        }
        const setProjectionValues = (nextValues) => {
          if (nextValues && typeof nextValues === 'object' && !Array.isArray(nextValues)) {
            nextValues = virtualizeProjectionValues(hostId, nextValues)
          }
          // 快照缺键 ≠ 清空：远端偶尔会回一份不完整的 values（缺 `todos` 之类），
          // 整份替换会让「任务」条整条消失、下一轮又回来。只有显式 null 才算清空。
          if (
            nextValues
            && Array.isArray(projectionValues?.todos)
            && projectionValues.todos.length > 0
            && !('todos' in nextValues)
          ) {
            nextValues = { ...nextValues, todos: projectionValues.todos }
          }
          const changed = nextValues !== undefined
          projectionValues = nextValues ?? projectionValues
          // 队列投影一到，排队回显就该退役：官方 QueueDock 用同一份 inbox 渲染
          // 持久行，回显若留着，用户删掉队列行后会看到一条假的「发送中…」。
          observeSubmissionInbox()
          // 让规范化投影表跟上最新值：控制流的 baseline/增量帧会把整张表 seed
          // 回来，表里若停留在旧快照（例如 todos 还是 null），一次无关的投影帧
          // 就能把轮询刚拿到的内容抹掉，界面表现为整条消失再出现。
          if (nextValues && typeof nextValues === 'object') {
            federatedProjections.set(sessionId, { ...(federatedProjections.get(sessionId) ?? {}), ...nextValues })
            syncRemotePending()
          }
          if (!changed) return
          for (const face of projectionFaces.values()) {
            for (const fn of [...face.__listeners]) fn()
          }
        }
        // 联邦快照读它拼 `list.projectionsBySession`（子代理目录、计划状态、todo），
        // 以及「先占位、后灌正文」的 hydrate；两者都挂在 self 上，见下方定义处。
        const hydrate = (payload) => {
          if (!payload) return
          // 重试成功：把上一次的 error 态清掉，官方中栏才会重新渲染正文。
          if (sessionSnapshot && (sessionSnapshot.openState !== 'open' || sessionSnapshot.openError)) {
            sessionSnapshot = { ...sessionSnapshot, openState: 'open', openError: null }
            publishSession()
          }
          const records = toEntries(payload.records)
          replaceEntries(records)
          // 不要拿「有没有记录」推 blank：远端空白会话也有 3 条种子事件
          // （permission/preset、sandbox/mode、approval/policy），一按记录数就
          // 判非空，官方中栏的起始页永远不出现。blank 只信 `session/list`
          // 的元数据（summary）与首次提交。
          if (payload.values !== undefined) setProjectionValues(payload.values)
          if (payload.hasMore !== undefined && windowSnapshot.hasMore !== (payload.hasMore === true)) {
            windowSnapshot = { ...windowSnapshot, hasMore: payload.hasMore === true }
            syncSessionPaging()
            notifyWindow()
          }
        }
        // 持有计数必须是「活的」：ui-session 的 publishMain 靠
        // `retainedBy.mainView > 0` 判定主视图属于谁；写死 1 会让主视图永远
        // 锁在第一个打开的会话上（换会话就没反应）。
        // 持有计数用「替换语义」（与官方 retainScope 一致）：每次变更都换一个新的
        // retainedBy 对象。不能原地改——外部 publishRetention 会往 list 里写冻结的
        // EMPTY_RETAIN_INFO.retainedBy，把我们的活对象冻住，原地赋值就静默失败。
        const listeners = new Set()
        const counts = { mainView: 0 }
        // 官方 uiConversation 只在 `retainedFacets.conversation > 0` 时订阅
        // 事件流（BoundConversation.follow）；facets 是与 source 分开的一张计数表，
        // 不能混进 retainedBy，否则侧栏会显示成持有来源。
        // facet 计数按 source 分开记：exclusiveMainView 强制收回 mainView 时
        // 只能清掉 mainView 自己持有的 facet，不能把 sidebarView 的那一份也扣掉。
        const facetsBySource = new Map()
        let retainedFacets
        // connectionCount 与官方语义一致：`connection !== false` 的 retain 计入，
        // 0 时报告 undefined（官方 releaseConnectionWork 依赖「从有到无」断开连接）。
        let connectionCount = 0
        const facetSourceKey = (source) => (typeof source === 'string' ? source : '__none__')
        const refreshRetainedFacets = () => {
          const totals = new Map()
          for (const facets of facetsBySource.values()) {
            for (const [facet, count] of facets) {
              if (count > 0) totals.set(facet, (totals.get(facet) ?? 0) + count)
            }
          }
          if (totals.size === 0) {
            retainedFacets = undefined
            return
          }
          const record = Object.create(null)
          for (const [facet, count] of totals) record[facet] = count
          retainedFacets = Object.freeze(record)
        }
        const retainFacets = (source, facets) => {
          if (facets.length === 0) return
          const key = facetSourceKey(source)
          let countsForSource = facetsBySource.get(key)
          if (!countsForSource) {
            countsForSource = new Map()
            facetsBySource.set(key, countsForSource)
          }
          for (const facet of facets) {
            countsForSource.set(facet, (countsForSource.get(facet) ?? 0) + 1)
          }
        }
        const releaseFacetsFor = (source, facets) => {
          if (facets.length === 0) return
          const key = facetSourceKey(source)
          const countsForSource = facetsBySource.get(key)
          if (!countsForSource) return
          for (const facet of facets) {
            const next = (countsForSource.get(facet) ?? 0) - 1
            if (next > 0) countsForSource.set(facet, next)
            else countsForSource.delete(facet)
          }
          if (countsForSource.size === 0) facetsBySource.delete(key)
        }
        refreshRetainedFacets()
        // 用 getter 暴露 retainedBy：外部（Immer / list.set）会冻结对象，
        // 如果共享同一个引用，冻结后原地/替换赋值都会静默失败。
        // counts 是唯一真相，getter 每次返回新副本，冻不住计数。
        const info = {}
        Object.defineProperty(info, 'retainedBy', { get: () => ({ ...counts }), configurable: true })
        Object.defineProperty(info, 'referenceCount', {
          get: () => Object.values(counts).reduce((a, b) => a + b, 0),
          configurable: true,
        })
        Object.defineProperty(info, 'retainedFacets', { get: () => retainedFacets, configurable: true })
        Object.defineProperty(info, 'connectionCount', {
          get: () => (connectionCount > 0 ? connectionCount : undefined),
          configurable: true,
        })
        let sessionSnapshot = null
        const sessionListeners = new Set()
        const publishSession = () => {
          sessionSnapshot = { ...sessionSnapshot, retainedBy: { ...counts } }
          for (const fn of [...sessionListeners]) fn()
        }
        const publish = () => {
          if (sessionSnapshot) sessionSnapshot.retainedBy = { ...counts }
          const mainView = counts.mainView ?? 0
          if (self.__pbMainView !== mainView) {
            self.__pbMainView = mainView
            if (sessionListVersion) sessionListVersion.n += 1
          }
          publishSession()
          for (const fn of [...listeners]) fn()
        }
        const retention = {
          info,
          listeners,
          retain(source, facets = [], connected = true) {
            if (source === 'mainView') counts.mainView = (counts.mainView ?? 0) + 1
            else if (source != null) counts[source] = (counts[source] ?? 0) + 1
            retainFacets(source, facets)
            if (connected !== false) connectionCount += 1
            refreshRetainedFacets()
            publish()
          },
          release(source, facets = [], connected = true) {
            if (source === 'mainView') counts.mainView = Math.max(0, (counts.mainView ?? 0) - 1)
            else if (source != null) counts[source] = Math.max(0, (counts[source] ?? 0) - 1)
            releaseFacetsFor(source, facets)
            if (connected !== false) connectionCount = Math.max(0, connectionCount - 1)
            refreshRetainedFacets()
            publish()
          },
          // 强制收回某个 source 的全部 facet（exclusiveMainView 用）；其引用
          // 之后还会 release 一次，但按 0 截断，不会影响别的 source 的计数。
          releaseFacets(source) {
            if (!facetsBySource.delete(facetSourceKey(source))) return
            refreshRetainedFacets()
            publish()
          },
        }
        sessionSnapshot = {
          sessionId,
          ...(typeof summary?.cwd === 'string' ? { cwd: summary.cwd } : {}),
          retainedBy: info.retainedBy,
          pendingSubmissions: [],
          // 打开时远端可能正在跑（比如在远端 web 里发的消息）：初值要信快照，
          // 否则官方把「停止」渲染成不可点的「发送」，用户没法从这边停。
          running: summary?.running === true,
          subagent: null,
          removed: false,
          openState: 'open',
          openError: null,
          hasMore: hasMore === true,
          loadingOlder: false,
          promptError: null,
          // 空白会话必须让官方看见 blank=true，否则「新会话」在远端工作区里会
          // 直接落进一个空对话（`conversationPhase` 判成 active），而不是像本机
          // 那样回到起始页。
          blank: summary?.blank === true,
          lastAgentError: null,
          promptAttempted: false,
          awaitingFirstTurn: false,
          historyLoadStatus: 'idle',
          historyWasPartial: hasMore === true,
        }
        /** 事件窗的分页状态投影到会话快照（官方上滚触发器读的是 session.hasMore） */
        function syncSessionPaging() {
          if (!sessionSnapshot) return
          const nextHasMore = windowSnapshot.hasMore === true
          if (sessionSnapshot.hasMore !== nextHasMore) {
            sessionSnapshot = { ...sessionSnapshot, hasMore: nextHasMore }
            publishSession()
          }
        }
        // ---- 写操作 ----
        const rpc = async (endpoint, args, signal) => {
          if (!hostId) return { ok: false, error: { code: 'multihost/no-host', message: tr('error.hostId') } }
          try {
            const value = await remoteRpc(hostId, endpoint, args, signal)
            // 宿主半已在 RPC 成功后回写快照（applyLocalEcho）：广播让侧栏立刻
            // 反映 running 点 / 最近活动排序 / 改名，不必等 5s 探活
            if (!REMOTE_READ_ENDPOINTS.has(endpoint)) {
              window.dispatchEvent(new CustomEvent('multihost:refresh'))
            }
            return { ok: true, value }
          } catch (error) {
            if (signal?.aborted) {
              return { ok: false, error: { code: 'gateway/cancelled', message: String(error?.message ?? error) } }
            }
            return remoteFailureResult(error)
          }
        }
        // 结算回调单独放（官方契约：快照里的 pendingSubmissions 是纯数据，
        // onRetire 不进快照，避免序列化消费者踩到函数）
        const settlements = new Map()
        /**
         * 排队回显的退役时机与官方 Session 一致：`inbox` 里出现带同一
         * requestId 的队列行就算被 Host 接受，回显延迟一帧退休，让 QueueDock
         * 先渲染出持久行。若只在 `user/message` 上退休，队列项被删掉后就永远
         * 等不到那条消息，回显会一直挂着「发送中…」。
         */
        function observeSubmissionInbox() {
          if (settlements.size === 0) return
          const admitted = admittedQueueRequestIds(projectionValues)
          if (admitted.size === 0) return
          for (const [requestId, settlement] of settlements) {
            if (settlement.placement !== 'queued' || settlement.retiring) continue
            if (admitted.has(requestId)) {
              // 收据与 Inbox 行谁先到都算 Host 接受；这里同步通知，回显仍延迟一帧退役。
              acceptSubmission(requestId)
              scheduleObservedRetirement(requestId)
            }
          }
        }
        function scheduleObservedRetirement(requestId) {
          const settlement = settlements.get(requestId)
          if (!settlement || settlement.retiring) return
          settlement.retiring = true
          const retire = () => retireSubmission(requestId, 'observed')
          if (typeof requestAnimationFrame === 'function') requestAnimationFrame(retire)
          else setTimeout(retire, 0)
        }
        const retireSubmission = (requestId, reason = 'observed') => {
          const settlement = settlements.get(requestId)
          // 已排定 observed 退役时，后续 failed 不能覆盖它（官方 settlement 只结算一次）
          if (reason === 'failed' && settlement?.retiring) return
          const current = sessionSnapshot.pendingSubmissions ?? []
          const next = current.filter((item) => item.requestId !== requestId)
          // 已退役（例如 scheduled retirement 的下一帧）就不要再触发一次 onRetire
          if (!settlement && next.length === current.length) return
          if (next.length !== current.length) {
            sessionSnapshot = { ...sessionSnapshot, pendingSubmissions: next }
            publishSession()
          }
          // 官方契约：onAccept 在 Host 接受 prompt 的同一更新里恰好调用一次
          // （收据或 Inbox 行谁先到都算）。失败退役不触发。
          if (reason === 'observed') acceptSubmission(requestId)
          settlements.delete(requestId)
          // 官方契约：带附件的发送会 await onRetire 的结算（reason==='observed' 才算成功）
          try {
            settlement?.onRetire?.({ reason, requestId })
          } catch {
            /* 不阻塞 */
          }
        }
        const acceptSubmission = (requestId) => {
          if (requestId == null) return
          const settlement = settlements.get(requestId)
          if (!settlement || settlement.accepted) return
          settlement.accepted = true
          try {
            settlement.onAccept?.()
          } catch {
            /* 不阻塞 */
          }
        }
        const beginSubmission = (input) => {
          const requestId = crypto.randomUUID()
          const placement = sessionSnapshot.running
            ? input.mode === 'steer' ? 'steering' : 'queued'
            : 'transcript'
          settlements.set(requestId, {
            placement,
            retiring: false,
            accepted: false,
            onAccept: typeof input.onAccept === 'function' ? input.onAccept : null,
            onRetire: typeof input.onRetire === 'function' ? input.onRetire : null,
          })
          sessionSnapshot = {
            ...sessionSnapshot,
            pendingSubmissions: [
              ...(sessionSnapshot.pendingSubmissions ?? []),
              { requestId, placement, time: Date.now(), text: input.text, attachments: input.attachments },
            ],
            promptAttempted: true,
            awaitingFirstTurn: true,
          }
          publishSession()
          return {
            requestId,
            abandon: () => {
              retireSubmission(requestId, 'failed')
              sessionSnapshot = { ...sessionSnapshot, awaitingFirstTurn: false }
              publishSession()
            },
          }
        }
        const prompt = async (content, mode, signal, requestId) => {
          sessionSnapshot = { ...sessionSnapshot, promptError: null, lastAgentError: null, promptAttempted: true }
          publishSession()
          const result = await rpc('session/prompt', {
            request: {
              requestId: requestId ?? crypto.randomUUID(),
              sessionId,
              mode,
              content,
              clientTimeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
            },
          }, signal)
          if (!result.ok) {
            if (requestId != null) retireSubmission(requestId, 'failed')
            sessionSnapshot = {
              ...sessionSnapshot,
              promptError: { op: 'send', error: result.error },
              awaitingFirstTurn: false,
            }
            publishSession()
            return result
          }
          acceptSubmission(requestId)
          sessionSnapshot = { ...sessionSnapshot, running: true, blank: false, awaitingFirstTurn: false }
          publishSession()
          startPolling(1000)
          return result
        }
        const cancel = async () => {
          const result = await rpc('session/cancel', { request: { sessionId } })
          if (!result.ok) {
            sessionSnapshot = { ...sessionSnapshot, promptError: { op: 'stop', error: result.error } }
            publishSession()
          }
          return result
        }
        const updateQueue = (itemId, action) => rpc('session/updateQueue', { request: { sessionId, itemId, action } })
        const rename = (title) => rpc('session/rename', { request: { sessionId, title } })
        const readOnlyFail = () => ({ ok: false, error: { code: 'multihost/unsupported', message: tr('error.unsupported') } })
        /**
         * 向上翻一页并 prepend 进窗口。
         * 官方 chat 的上滚触发器读 `session.hasMore`，为 true 时调用本方法。
         */
        const loadOlder = async (options) => {
          if (!hostId) return
          if (!windowSnapshot.hasMore || sessionSnapshot.loadingOlder || pendingOlder) return
          const before = firstSeq
          if (before === null || before <= 1) {
            // 已到日志开头：没有更早的了
            if (options?.deferConsumption) {
              pendingOlder = { entries: [], hasMore: false, before, firstSeq }
              sessionSnapshot = {
                ...sessionSnapshot,
                loadingOlder: false,
                historyLoadStatus: 'pendingConsumption',
              }
              publishSession()
            } else {
              sessionSnapshot = { ...sessionSnapshot, historyLoadStatus: 'idle' }
              windowSnapshot = { ...windowSnapshot, hasMore: false }
              syncSessionPaging()
              notifyWindow()
              publishSession()
            }
            return
          }
          sessionSnapshot = {
            ...sessionSnapshot,
            loadingOlder: true,
            historyLoadStatus: 'loading',
          }
          publishSession()
          try {
            const raw = await remoteFetch(
              hostId,
              `/session?hostId=${encodeURIComponent(hostId)}&id=${encodeURIComponent(rawSessionId(hostId, sessionId))}` +
                `&limit=${HISTORY_PAGE_SIZE}&before=${before}&raw=1${addressQuery}`,
            )
            const olderEntries = toEntries(raw.records)
            if (options?.deferConsumption) {
              pendingOlder = {
                entries: olderEntries,
                hasMore: raw.hasMore === true,
                before,
                firstSeq,
              }
              sessionSnapshot = {
                ...sessionSnapshot,
                loadingOlder: false,
                historyLoadStatus: 'pendingConsumption',
              }
              publishSession()
              return
            }
            prependEntries(olderEntries, raw.hasMore === true)
            sessionSnapshot = { ...sessionSnapshot, historyLoadStatus: 'idle' }
          } catch (error) {
            sessionSnapshot = {
              ...sessionSnapshot,
              historyLoadStatus: 'error',
              promptError: {
                op: 'history',
                error: { code: error?.code ?? 'multihost/history-failed', message: String(error?.message ?? error) },
              },
            }
            publishSession()
          } finally {
            sessionSnapshot = { ...sessionSnapshot, loadingOlder: false }
            publishSession()
          }
        }
        /**
         * 发布 loadOlder({deferConsumption:true}) 准备好的页。
         * 页面起点在等待期间变了（live 事件替换过窗口）就丢弃，返回 false。
         */
        const consumeOlder = () => {
          const staged = pendingOlder
          if (!staged) return false
          pendingOlder = null
          if (staged.firstSeq !== firstSeq) {
            sessionSnapshot = { ...sessionSnapshot, historyLoadStatus: 'idle' }
            publishSession()
            return false
          }
          sessionSnapshot = {
            ...sessionSnapshot,
            loadingOlder: false,
            historyLoadStatus: 'idle',
          }
          prependEntries(staged.entries, staged.hasMore)
          publishSession()
          return true
        }
        /** 逐页往前翻，直到窗口覆盖 seq（尽力而为，不保证一定到达） */
        const loadThrough = async (seq) => {
          const target = Number(seq)
          if (!Number.isFinite(target)) return
          consumeOlder()
          for (let page = 0; page < 40; page += 1) {
            if (firstSeq !== null && firstSeq <= target) return
            if (!windowSnapshot.hasMore || sessionSnapshot.loadingOlder) return
            const before = firstSeq
            await loadOlder()
            if (firstSeq === before) return // 没有前进：防死循环
          }
        }
        /**
         * 读远端附件。
         *
         * 官方 `HistoricalImageCache.loadCanonical` 就是调
         * `binding.session.readAttachment(attachment)` 拿字节、自己转 Blob URL，
         * 所以实现这个方法就够了——不用 patch `imageUrl`，也不用改渲染器。
         *
         * 契约：`{ok:true, value:{attachment:{mediaType,...}, data:Uint8Array}}`。
         * 远端给的是 base64，这里转成字节数组（`Uint8Array`）。
         */
        const readAttachment = async (attachmentRef) => {
          if (!hostId) return readOnlyFail()
          const request = attachmentRequest(sessionId, attachmentRef)
          if (!request) {
            return { ok: false, error: { code: 'multihost/bad-attachment', message: tr('error.attachmentRef') } }
          }
          const result = await rpc('session/attachment', { request })
          if (!result.ok) return result
          const attachment = result.value?.attachment
          const encoded = typeof result.value?.data === 'string' ? result.value.data : ''
          if (!attachment?.attachmentId || !encoded) {
            return { ok: false, error: { code: 'multihost/bad-attachment', message: tr('error.attachmentData') } }
          }
          try {
            return { ok: true, value: { attachment, data: base64ToBytes(encoded) } }
          } catch {
            return { ok: false, error: { code: 'multihost/bad-attachment', message: tr('error.attachmentDecode') } }
          }
        }
        const workingDirectory = () => {
          const projected = projectionValues?.workingDirectory
          if (typeof projected === 'string') return projected
          if (typeof sessionSnapshot?.cwd === 'string') return sessionSnapshot.cwd
          return typeof summary?.cwd === 'string' ? summary.cwd : undefined
        }
        const executionWorkingDirectory = () => {
          const host = projectionValues?.workingDirectoryHost
          if (host && typeof host === 'object' && typeof host.id === 'string' && host.id
            && typeof host.cwd === 'string') {
            return host.cwd
          }
          return workingDirectory()
        }
        const resumeQueue = async () => {
          if (!hostId) return readOnlyFail()
          try {
            const value = await remoteRpc(hostId, 'session/resumeQueue', { request: { sessionId } })
            return { ok: true, value: value ?? { accepted: true } }
          } catch (error) {
            return remoteFailureResult(error)
          }
        }
        const session = {
          sessionId,
          projections,
          workingDirectory,
          executionWorkingDirectory,
          resumeQueue,
          beginSubmission,
          prompt,
          readAttachment,
          updateQueue,
          cancel,
          rename,
          loadOlder,
          consumeOlder,
          loadThrough,
          command: async (line) => {
            if (!hostId) return readOnlyFail()
            try {
              const value = await remoteRpc(hostId, 'commands/execute', {
                agentId: sessionId,
                line: typeof line === 'string' ? line : String(line ?? ''),
                submittedAttachments: [],
              })
              return { ok: true, value: { matched: value !== undefined } }
            } catch (error) {
              console.warn('[multihost] command failed:', String(error?.message ?? error).slice(0, 100))
              return {
                ok: false,
                error: { code: error?.code ?? 'multihost/command-failed', message: String(error?.message ?? error) },
              }
            }
          },
          getSnapshot: () => sessionSnapshot,
          subscribe: (fn) => {
            sessionListeners.add(fn)
            return () => sessionListeners.delete(fn)
          },
        }
        // ---- 增量轮询 ----
        let pollTimer = null
        let pollInflight = false
        const poll = async () => {
          if (pollInflight || document.visibilityState === 'hidden') return
          if ((counts.mainView ?? 0) === 0) return // 没在看就不拉
          pollInflight = true
          try {
            const raw = await request(
              `/session?hostId=${encodeURIComponent(hostId)}&id=${encodeURIComponent(rawSessionId(hostId, sessionId))}&limit=100&raw=1${addressQuery}`,
            )
            const fresh = raw.records ?? []
            const freshSeqs = fresh.map((r) => Number(r.event?.seq) || 0)
            const maxSeq = freshSeqs.reduce((a, b) => Math.max(a, b), 0)
            if (raw.values) setProjectionValues(raw.values)
            if (maxSeq <= lastSeq) {
              // 无新事件：远端空闲则退出运行态。还有排队/插话回显时别停——远端下一轮
              // 可能马上接管排队消息，保持运行态等事件到达，避免停止按钮闪成发送。
              if (sessionSnapshot.running && !hasWaitingQueue(sessionSnapshot.pendingSubmissions)) {
                // 保守：只有窗口尾是明确的收尾事件才停，避免误判长思考
                const tail = windowSnapshot.entries[windowSnapshot.entries.length - 1]?.event?.type
                if (tail === 'turn/end' || tail === 'session/end-seed') {
                  sessionSnapshot = { ...sessionSnapshot, running: false }
                  publishSession()
                  startPolling(2000)
                }
              }
              return
            }
            const minSeq = freshSeqs.reduce((a, b) => Math.min(a, b), maxSeq)
            const newRecords = fresh.filter((r) => (Number(r.event?.seq) || 0) > lastSeq)
            if (minSeq > lastSeq + 1 && windowSnapshot.entries.length > 0) {
              // 中间有缺口（一轮拉不完）：整窗替换
              replaceEntries(
                fresh.map((record) => (record && record.event ? { type: 'event', event: record.event } : null)).filter(Boolean),
              )
            } else {
              appendRecords(newRecords)
            }
            // echo 退役：官方把 requestId 落在 user/message 的 source.rpcId
            // （见 dsh-api-session-controller types/commands.js hasPromptRequest）
            for (const record of newRecords) {
              const event = record?.event
              if (event?.type === 'user/message' && event.data?.source?.kind === 'user') {
                const rpcId = event.data?.source?.rpcId
                if (rpcId) retireSubmission(rpcId, 'observed')
              }
            }
            // 一轮可能收尾后立刻开下一轮（排队消息被接管、目标续轮）：按这批最后一条
            // 生命周期事件判断。先前只要出现 turn/end 就清 running，turn/end 与
            // turn/start 同批时会误判空闲，把下一轮的排队提交标成 transcript 回显。
            const boundary = lastTurnLifecycle(newRecords)
            if (boundary) {
              if (boundary.type === 'turn/start' || hasWaitingQueue(sessionSnapshot.pendingSubmissions)) {
                // turn/start 一定在运行；turn/end 但还有排队回显时保持运行态，用 1s
                // 快轮询尽快接住远端接管排队消息后的下一批事件。
                if (boundary.type === 'turn/start' && !sessionSnapshot.running) {
                  sessionSnapshot = { ...sessionSnapshot, running: true }
                  publishSession()
                }
                startPolling(1000)
              } else {
                if (sessionSnapshot.running) {
                  sessionSnapshot = { ...sessionSnapshot, running: false }
                  publishSession()
                }
                startPolling(2000)
              }
            } else if (sessionSnapshot.running) {
              startPolling(1000)
            }
          } catch (pollError) {
            // 静默吞掉会让「事件不再更新」变成不可诊断的卡死；记一次简短日志再重试
            console.warn('[multihost] 会话事件轮询失败，下轮重试:', String(pollError?.message ?? pollError).slice(0, 160))
          } finally {
            pollInflight = false
          }
        }
        function startPolling(intervalMs) {
          if (pollTimer) clearInterval(pollTimer)
          pollTimer = setInterval(poll, intervalMs)
        }
        const dispose = () => {
          if (pollTimer) clearInterval(pollTimer)
          pollTimer = null
          pendingOlder = null
        }
        startPolling(2000)
        if (summary) summary.retainedBy = info.retainedBy
        // ctx 用作用域上下文（不是插件根 ctx）：官方的会话级服务、输入机、渲染器
        // 都按 `binding.ctx` 认「这是哪个会话」，根 ctx 会让 scopeOf 认不出会话。
        const self = { sessionId, hostId, hostName: hostName || hostId || '', session, eventSource, ctx: scopeCtx, summary, retention, dispose }
        // 联邦投影入口：官方树读投影值与中栏首帧都从这里取。
        self.projectionValues = () => projectionValues ?? undefined
        self.hydrate = hydrate
        /** hydrate 失败时把官方中栏切到 error 态，而不是永远空白。 */
        self.failOpen = (error) => {
          if (!sessionSnapshot) return
          const message = String(error?.message ?? error ?? tr('error.sessionBody'))
          sessionSnapshot = {
            ...sessionSnapshot,
            openState: 'error',
            openError: {
              message,
              ...(typeof error?.code === 'string' && error.code ? { code: error.code } : {}),
            },
          }
          publishSession()
        }
        /** 控制流投影合并：`userQuestions` / `inbox` / `plan` 都是整键替换。 */
        self.seedProjections = (nextValues) => {
          if (!nextValues || typeof nextValues !== 'object') return
          const merged = { ...(projectionValues ?? {}) }
          for (const [key, value] of Object.entries(nextValues)) {
            // 控制流快照可能比轮询旧：不要用 null 抹掉已有的非空值。真正的清空
            // 由下一轮轮询（1~2s）按最新快照生效——拿这个延迟换掉闪烁。
            if (value === null && merged[key] != null) continue
            merged[key] = value
          }
          setProjectionValues(merged)
        }
        // 绑定对象会被官方 store / Immer 深冻结（实测 `Object.isFrozen(binding) === true`），
        // 冻结后 `self.summary = next` 在非严格模式下静默失败：改名只更新了浏览器标题，
        // 侧栏与主视图面包屑永远停在旧名。把 summary 的读写放到闭包里，
        // accessor 在冻结后仍可调用，冻结只作用于 data 字段。
        let summaryValue = summary
        Object.defineProperty(self, 'summary', {
          get: () => summaryValue,
          set: (value) => {
            summaryValue = value
          },
          enumerable: true,
          configurable: true,
        })
        /**
         * 回写标题：/state 刷到新名字后由 syncRemoteSummaries 调用。
         * 用「替换引用」而不是原地改——summary 可能被外部冻结，原地赋值在
         * 非严格模式下会静默失败（与 retainedBy 同一坑）。
         *
         * 还要触发 list 订阅者（document.title 的 DocumentTitle 组件订阅的是
         * `useSessions(selector)`）：远端绑定不走 publishRetention，也就没有
         * `list.set`，订阅者不会重算。手法与 forceSelect 一致。
         */
        self.updateSummary = (patch) => {
          const current = self.summary
          if (!current || !patch) return
          const { projectionValues: rawProjectionValues, ...summaryPatch } = patch
          const nextProjectionValues = rawProjectionValues && typeof rawProjectionValues === 'object'
            ? virtualizeProjectionValues(hostId, rawProjectionValues)
            : rawProjectionValues
          const merged = mergeSummaryPatch(current, summaryPatch, sessionSnapshot)
          const { summary: next, changed, retitled, snapshotPatch } = merged
          const cwdChanged = typeof patch.cwd === 'string' && current.cwd !== patch.cwd
          if (typeof patch.cwd === 'string' && sessionSnapshot && sessionSnapshot.cwd !== patch.cwd) {
            snapshotPatch.cwd = patch.cwd
          }
          const hasSnapshotPatch = Object.keys(snapshotPatch).length > 0
          let projectionChanged = false
          if (
            nextProjectionValues
            && typeof nextProjectionValues === 'object'
            && Object.keys(nextProjectionValues).length > 0
          ) {
            const previousValues = self.projectionValues?.()
            const mergedValues = { ...(previousValues ?? {}), ...nextProjectionValues }
            if (projectionSignature(previousValues) !== projectionSignature(mergedValues)) {
              setProjectionValues(mergedValues)
              projectionChanged = true
            }
          }
          if (!changed && !hasSnapshotPatch && !projectionChanged) return
          if (changed) {
            self.summary = next
            patchListRow(ctx, sessionId, {
              title: next.title,
              displayTitle: next.displayTitle,
              updatedAt: next.updatedAt,
              blank: next.blank,
              cwd: next.cwd,
            })
          }
          // 合成行按 versionRef + base 引用缓存；标题、cwd、投影变化都必须递增
          // 版本号并通知订阅者，否则列表与主视图仍读旧缓存。
          if ((changed && (retitled || cwdChanged)) || projectionChanged) {
            const sessions = typeof ctx?.get === 'function' ? ctx.get('sessions') : ctx?.sessions
            if (sessions?.__multihostVersion) sessions.__multihostVersion.n += 1
            notifySessionList(ctx)
          }
          // 快照侧的两条规则（blank 只降不升 / running 只补开）独立于 summary 是否
          // 变化：远端 running 被误清后，/state 报的 running=true 常与 summary 已有值
          // 相同，早退会把补开一起吞掉，界面一直停在空闲。
          if (hasSnapshotPatch && sessionSnapshot) {
            sessionSnapshot = { ...sessionSnapshot, ...snapshotPatch }
            publishSession()
          }
          if (!changed && !projectionChanged) return
          // store 通知链路在远端绑定下不可靠（useSessions 的内部订阅拿不到），
          // 直接把浏览器标题也同步一次；只在确实是当前主视图时改。
          if (changed && (counts.mainView ?? 0) > 0) {
            patchDocumentTitle(next.title)
            // 主视图面包屑读的是 uiSession 的主视图投影，通知一下让订阅者重算
            try {
              const uiSession = typeof ctx?.get === 'function' ? ctx.get('uiSession') : ctx?.uiSession
              if (typeof uiSession?.publishMain === 'function') uiSession.publishMain()
            } catch {
              /* 不阻塞 */
            }
          }
          if (changed) publishSession()
        }
        remoteBindings.set(sessionId, self)
        const baseDispose = dispose
        self.dispose = () => {
          baseDispose()
          // 换绑时旧 binding 也调 dispose：别误删新登记的那条
          if (remoteBindings.get(sessionId) === self) remoteBindings.delete(sessionId)
          // 让注册表（installRemoteSessions 的 registry）同步删除，并让
          // getSnapshot 缓存失效；否则已释放的远端行会永远留在“未分组”。
          try {
            onDispose?.(self)
          } catch (error) {
            console.warn('[multihost] 远端 binding 释放回调失败', error)
          }
        }
        return self
      }

      /**
       * 联邦打开一个远端会话：同步造 binding（官方树点行 → `retain` 是同步的），
       * 正文异步灌入。这是「官方侧栏 + 官方中栏」的关键衔接点。
       */
      function createFederatedBinding(ctx, info, onDispose) {
        const rawId = info.id
        const hostId = info.__multihostHostId

        const binding = createRemoteBinding({
          ctx,
          hostId,
          sessionId: rawId,
          records: [],
          values: federatedProjections.get(info.id) ?? null,
          hasMore: false,
          onDispose,
          address: info.parentId
            ? { parentSessionId: info.parentId, childSessionId: info.id, mode: info.subagentMode ?? 'unknown' }
            : null,
          summary: {
            id: rawId,
            title: info.title ?? tr('session.untitled'),
            displayTitle: info.displayTitle ?? rawId,
            updatedAt: info.updatedAt ?? 0,
            running: info.running === true,
            blank: info.blank === true,
            ...(info.cwd ? { cwd: info.cwd } : {}),
            // 子代理会话开了以后，官方 `sessionVisible` 靠 `origin === 'subagent'`
            // 把它挡在侧栏之外（`ui-workspace` 里那一行）；合成 summary 少了这个
            // 字段，子会话就会从「未分组」里冒出来。
            ...(info.parentId ? { parentId: info.parentId, origin: 'subagent' } : {}),
          },
        })
        let hydrating = false
        const startHydrate = () => {
          if (hydrating) return
          hydrating = true
          void hydrateFederatedBinding(ctx, info, binding).finally(() => {
            hydrating = false
          })
        }
        // 官方点击行走 retain；失败后重新点击同一行时给一次重试机会。
        binding.retryHydrate = () => {
          if (binding.session?.getSnapshot?.().openState !== 'error') return
          startHydrate()
        }
        startHydrate()
        return binding
      }

      async function hydrateFederatedBinding(ctx, info, binding) {
        const hostId = info.__multihostHostId
        const status = hostStatus.get(hostId)
        if (status && status.status !== 'online') {
          // 缓存标题还能看，但正文读不到：用官方 error 态 + toast 给明确提示，
          // 别让用户面对空白 + 一串 401。
          const message = tr('tree.offline', { host: status.name ?? hostId })
          showNotice(message)
          binding.failOpen?.({ code: 'multihost/offline', message })
          return
        }
        try {
          // 子代理会话（`origin === 'subagent'`）在远端**必须带父地址**才读得到正文：
          // 裸 `{kind:'session'}` 会被拒（`subagent Sessions require their durable
          // parent address`）。父 id 与 mode 都在 `session/list` 里，投影时一并带过来。
          const query = new URLSearchParams({ hostId, id: rawSessionId(hostId, info.id), limit: '200', raw: '1' })
          if (typeof info.parentId === 'string' && info.parentId) {
            query.set('parent', rawSessionId(hostId, info.parentId))
            if (typeof info.subagentMode === 'string' && info.subagentMode) query.set('mode', info.subagentMode)
          }
          const raw = await remoteFetch(hostId, `/session?${query.toString()}`)
          binding.hydrate(raw ?? {})
        } catch (error) {
          console.warn('[multihost] 远端会话正文加载失败', error)
          binding.failOpen?.(error)
          return
        }
        try {
          const sessions = typeof ctx?.get === 'function' ? ctx.get('sessions') : ctx?.sessions
          if (sessions?.__multihostVersion) sessions.__multihostVersion.n += 1
          notifySessionList(ctx)
          sessions?.refreshProjections?.(info.id)?.catch?.(() => {})
          markRemoteRead(info.id)
        } catch (error) {
          console.warn('[multihost] 联邦会话刷新失败', error)
        }
      }

      /**
       * 构造真正写回官方 Immer store 的 list 快照。
       *
       * 官方 `projectList()` 会 `list.set({ ids, byId, phase, projectionsBySession })`；
       * 这里必须以 `next` 为基底，只剥掉合成行，否则 phase / 本地会话投影会被
       * `real` 的旧值覆盖（子代理目录、计划、todo 等会停在旧值）。
       *
       * 纯函数，便于用假 store 做单测。`synthetic(id)` 为真的行/投影不写回。
       *
       * @param {object} next 调用方要写入的快照
       * @param {object} real 当前真 store 快照（用于补齐 next 未提供的字段）
       * @param {(id: string) => boolean} synthetic 合成行判定
       * @returns {object} 可交给 originalSet 的快照
       */
      function buildListSetPayload(next, real, synthetic) {
        const base = real ?? {}
        const clean = { ...base, ...next }
        clean.phase = next.phase ?? base.phase
        // 只给每行做一层浅拷贝（去掉 Immer 冻结的外层对象），不整表深克隆：
        // 行里的嵌套值原样保留，避免在每次 list.set 时做一次全量 JSON 往返。
        const byId = {}
        for (const [id, row] of Object.entries(next.byId ?? {})) {
          if (synthetic(id)) continue
          byId[id] = row && typeof row === 'object' ? { ...row } : row
        }
        clean.byId = byId
        clean.ids = (next.ids ?? []).filter((id) => !synthetic(id))
        // 远端会话的投影由 getSnapshot 合并；不要把合成键写回 Immer。
        clean.projectionsBySession = Object.fromEntries(
          Object.entries(next.projectionsBySession ?? base.projectionsBySession ?? {})
            .filter(([id]) => !synthetic(id)),
        )
        return clean
      }

      const NATIVE_SLOT_MODULE_PREFIX = '@deepseek-ai/'
      const SELF_SLOT_MODULE = 'dsh-multihost'
      const SESSION_SLOT_SCOPES = new Set(['session', 'session-maybe'])

      /**
       * 远端主视图只还原 dsh 官方前端：会话作用域 slot 上第三方插件的条目在
       * 远端主视图里不参与渲染。官方包和本插件自己的条目保留。
       */
      function filterRemoteSessionSlotEntries(entries, remoteMain, sessionScoped) {
        if (!remoteMain || !sessionScoped || !Array.isArray(entries) || entries.length === 0) return entries
        const filtered = entries.filter((entry) => {
          const moduleName = entry?.module
          return moduleName === SELF_SLOT_MODULE
            || (typeof moduleName === 'string' && moduleName.startsWith(NATIVE_SLOT_MODULE_PREFIX))
        })
        return filtered.length === entries.length ? entries : filtered
      }

      /**
       * 在 UI 读路径上按「当前主视图是否远端会话」过滤会话作用域 slot。
       * 不改插件注册表、不改官方组件：切换会话时只刷新受影响的 slot 版本，
       * 官方自己基于 progresses 的派生缓存（如 conversation.view 页签表）会跟着重算。
       * 形状不匹配（官方内部重构）时静默降级，不阻断基础功能。
       */
      function installRemoteConversationUiFilter(ctx, onDispose) {
        const slots = typeof ctx.get === 'function' ? ctx.get('slots') : ctx.slots
        const uiSession = typeof ctx.get === 'function' ? ctx.get('uiSession') : ctx.uiSession
        if (!slots || !uiSession) return false
        const core = slots._core
        const current = uiSession.current
        if (
          !core
          || typeof core.entries !== 'function'
          || typeof core.entriesOfSlot !== 'function'
          || typeof core.spec !== 'function'
          || typeof core.markDirty !== 'function'
          || typeof core.flush !== 'function'
          || !(core.records instanceof Map)
          || !current
          || typeof current.subscribe !== 'function'
        ) {
          console.warn('[multihost] 远端会话原生 UI 过滤不可用：dsh slots/uiSession 形状已变化')
          return true
        }
        if (slots.__multihostSessionUiFilter) return true
        const isRemoteMain = () => {
          const id = current.value?.key
          return typeof id === 'string' && remoteBindings.has(id)
        }
        const isSessionScoped = (key) => {
          const scope = core.spec(key)?.scope
          return scope === 'session' || scope === 'session-maybe'
        }
        const originalEntries = core.entries
        const originalEntriesOfSlot = core.entriesOfSlot
        const patchedEntries = function entries(key) {
          const list = originalEntries.call(this, key)
          return filterRemoteSessionSlotEntries(list, isRemoteMain(), isSessionScoped(key))
        }
        const patchedEntriesOfSlot = function entriesOfSlot(key) {
          const list = originalEntriesOfSlot.call(this, key)
          return filterRemoteSessionSlotEntries(list, isRemoteMain(), isSessionScoped(key))
        }
        const bumpSessionSlots = () => {
          try {
            for (const [key, record] of core.records) {
              if (SESSION_SLOT_SCOPES.has(record.spec?.scope)) core.markDirty(key, record)
            }
            // 官方页签表是 slot 订阅驱动的全局快照；同步 flush，避免切换
            // 会话后的第一帧先渲染上一会话的页签再消失。
            core.flush()
          } catch (error) {
            console.warn('[multihost] 刷新远端会话原生 UI 失败', error)
          }
        }
        installPatch(onDispose, ({ set, defer }) => {
          defer(bumpSessionSlots)
          set(slots, '__multihostSessionUiFilter', {})
          set(core, 'entries', patchedEntries)
          set(core, 'entriesOfSlot', patchedEntriesOfSlot)
          let lastRemote = isRemoteMain()
          const unsubscribe = current.subscribe(() => {
            const remote = isRemoteMain()
            if (remote === lastRemote) return
            lastRemote = remote
            bumpSessionSlots()
          })
          defer(() => unsubscribe?.())
          bumpSessionSlots()
        })
        console.info('[multihost] 远端会话原生 UI 过滤已装')
        return true
      }

      /** 把远端绑定注册进 ISessions（在原型方法上包一层查找，不动内部 store） */
      function installRemoteSessions(ctx) {
        const sessions = typeof ctx.get === 'function' ? ctx.get('sessions') : ctx.sessions
        if (!sessions) return null
        if (typeof sessions.__multihostRestore === 'function') return sessions
        installPatch(restore => { sessions.__multihostRestore = restore }, patch => patchSessions(ctx, sessions, patch))
        return sessions
      }

      function patchSessions(ctx, sessions, { set, defer, restore }) {
        const registry = new Map()
        const versionRef = { n: 0 }
        defer(() => {
          registry.clear()
          sessionListVersion = null
          delete sessions.__multihostActiveSession
          delete sessions.__multihostActiveHost
          if (sessions.__multihostRestore === restore) delete sessions.__multihostRestore
        })
        set(sessions, '__multihostRegistry', registry)
        /** 当前主视图的会话 id：供浏览器降级等「按会话归属」的入口使用。 */
        const markActiveSession = (id) => {
          if (typeof id === 'string' && id) sessions.__multihostActiveSession = id
        }
        set(sessions, '__multihostVersion', versionRef)
        sessionListVersion = versionRef
        /**
         * 释放一个已注册的远端 binding：只有它仍是当前登记的那条才删，
         * 避免换绑后旧 binding 的 dispose 把新 binding 从表里删掉。
         */
        const releaseRegistry = (id, binding) => {
          if (registry.get(id) !== binding) return
          registry.delete(id)
          versionRef.n += 1
          notifySessionList(ctx)
        }
        // 旧影子树路径在 apply 之外直接往 registry 塞 binding；给它一个统一出口。
        set(sessions, '__multihostRelease', releaseRegistry)
        // 触发 list.subscribe 订阅者（publishMain / reconcileStatus）。
        // publishRetention 被跳过后 list.set 不再被调用，订阅者收不到通知。
        const proto = Object.getPrototypeOf(sessions)
        if (proto && !proto.__multihostPatched) {
          const originalRetain = proto.retain
          const originalBinding = proto.binding
          const originalRetainInfo = proto.retainInfo
          const originalScope = proto.scope
          const originalScopeOf = proto.scopeOf
          const originalSessionOf = proto.sessionOf
          const originalRetainScope = proto.retainScope
          const originalPublishRetention = proto.publishRetention
          // mainView 全局互斥：ui-session 的 publishMain 靠
          // `retainedBy.mainView > 0` 认定主视图归属。replaceMain 的
          // `previous.release()` 在 selection.set 抛错时会被跳过，导致旧会话
          // 永远占着 mainView、新会话点不开。这里在 retain 新会话时先收回其他
          // 远端会话的 mainView，不再依赖 release 是否跑到。
          // 注意：这里是箭头函数，`.call(this)` 不会改变它的 this，必须用闭包里的
          // registry/sessions；同时直接设 uiSession.current.value，绕过
          // publishMain 的 find/currentIsMain 判定。
          const forceSelect = (id) => {
            try {
              const uiSession = typeof ctx?.get === 'function' ? ctx.get('uiSession') : ctx?.uiSession
              if (!uiSession) return
              const owner = registry.get(id) ?? originalBinding?.call(sessions, id)
              if (!owner) return
              // 记录当前主视图归属的远端 host（模型目录端点无 sessionId 参数，
              // 只能按「当前会话的归属」路由）
              sessions.__multihostActiveHost = registry.get(id)?.hostId ?? null
              const source = uiSession.sourceFor?.(owner)
              if (source && uiSession.current) {
                if (uiSession.current.value !== source.value) {
                  uiSession.current.value = source.value
                  for (const fn of [...(uiSession.current.listeners ?? [])]) fn()
                }
              }
              // 触发 list.subscribe → useSessions 重渲染 → document.title 更新
              notifySessionList(ctx)
            } catch { /* 不阻塞 */ }
          }
          const exclusiveMainView = (keepId) => {
            // 收回所有远端会话的 mainView
            for (const [otherId, other] of registry) {
              if (otherId === keepId) continue
              const held = other.retention?.info.retainedBy.mainView ?? 0
              // 这些引用之后还会由官方 reference.release() 真正释放，这里不能
              // 提前扣 connectionCount，否则会把仍活着的连接计数减成 0。
              for (let i = 0; i < held; i += 1) other.retention?.release('mainView', [], false)
              other.retention?.releaseFacets?.('mainView')
            }
          }
          const makeReference = (id, binding, source, facets, connected = true) => {
            const held = heldFacetKeys(facets)
            binding.retention?.retain(source, held, connected)
            if (source === 'mainView') {
              forceSelect(id)
              // 已打开过的 binding 不会再走 hydrate，绿点不能只靠 hydrate 清；
              // 主视图每次 retain（点行、恢复上次会话）都补一次已读。
              void markRemoteRead(id)
            }
            let released = false
            return {
              sessionId: id,
              binding,
              ready: Promise.resolve(binding),
              release: () => {
                if (released) return
                released = true
                binding.retention?.release(source, held, connected)
              },
            }
          }
          if (typeof originalRetain === 'function') {
            const patchedRetain = function retain(target, options) {
              // `target` 有两种形状：裸 id（侧栏行）与**子代理地址**
              // `{parentSessionId, childSessionId, mode}`（中栏「N 个子智能体」
              // 目录点一行时官方 `openSession(address)` 传的就是它）。只认
              // `sessionId` 会把子会话当成未知 id，点击毫无反应。
              const id = typeof target === 'string' ? target : (target?.sessionId ?? target?.childSessionId)
              markActiveSession(id)
              let binding = this.__multihostRegistry?.get(id)
              binding?.retryHydrate?.()
              // 联邦：官方树点了一条还没打开过的远端行。官方 `retain` 对未知 id
              // 会抛 `sessions.retain: unknown session`，所以这里就地造 binding。
              if (binding === undefined) {
                const info = federated.sessions.get(id)
                if (info) {
                  binding = createFederatedBinding(ctx, info, (disposed) => releaseRegistry(id, disposed))
                  this.__multihostRegistry.set(id, binding)
                  try {
                    const uiSession = typeof ctx?.get === 'function' ? ctx.get('uiSession') : ctx?.uiSession
                    if (typeof uiSession?.watchMainRetention === 'function') uiSession.watchMainRetention(id)
                  } catch { /* 不阻塞 */ }
                }
              }
              if (binding !== undefined) {
                // 只有主视图保留（replaceMain）才做 mainView 互斥与选中；
                // 右栏 SidebarSessionView 会带 source='sidebarView' 调
                // sessions.retain，若在这里无条件抢主视图，右栏一挂载就会
                // 把主视图切走，ui-session.publishMain 随之在 local/remote 之间
                // 反复震荡（表现为 rightbar reference 错误风暴）。
                if (options?.source === 'mainView') {
                  exclusiveMainView(id)
                  // source='mainView' 时释放 mainReference（replaceMain 会再调 previous.release()，幂等安全）
                  try {
                    const uiWs = typeof ctx?.get === 'function' ? ctx.get('uiWorkspace') : ctx?.uiWorkspace
                    const prev = uiWs?.mainReference
                    if (prev && prev.sessionId !== id && typeof prev.release === 'function') prev.release()
                  } catch { /* 不阻塞 */ }
                }
                return makeReference(
                  id,
                  binding,
                  options?.source,
                  options?.facets,
                  options?.connection !== false,
                )
              }
              const reference = originalRetain.call(this, target, options)
              if (options?.source !== 'mainView') return reference
              // 主视图回到本机会话：模型目录也必须跟着回本机，否则远端目录
              // （含远端才有的模型、缺本机插件模型）会留在本机会话的模型菜单里。
              sessions.__multihostActiveHost = null
              exclusiveMainView(null)
              return reference
            }
            set(proto, 'retain', patchedRetain)
          }
          if (typeof originalRetainScope === 'function') {
            // retainAgentScope 等路径直接调 retainScope，不走 retain。
            // 必须同样拦截，否则会造出「真引用」，其 binding 与 registry 里的
            // 合成 binding 不是同一对象，bindingSource 校验直接抛
            // "Session reference is not active in this Controller"。
            // 官方 retainScope 是四参 `(id, source, facets, connected)`：
            // 官方 retain 内部会把 heldFacets(facets) 与本轮 connected 一起传进来，
            // 只接两参会把 facets=undefined 丢给 shiftFacetCounts → TypeError，
            // 本机任何 retain（点行/草稿/最近视图/右侧栏）同步崩。
            const patchedRetainScope = function retainScope(id, source, facets, connected) {
              markActiveSession(id)
              let binding = this.__multihostRegistry?.get(id)
              binding?.retryHydrate?.()
              if (binding === undefined) {
                const info = federated.sessions.get(id)
                if (info) {
                  binding = createFederatedBinding(ctx, info, (disposed) => releaseRegistry(id, disposed))
                  this.__multihostRegistry.set(id, binding)
                }
              }
              if (binding !== undefined) {
                // 同 retain：只有主视图来源才收回其他 mainView，右栏/草稿等
                // 侧面保留不得抢主视图。
                if (source === 'mainView') exclusiveMainView(id)
                return makeReference(id, binding, source, facets, connected !== false)
              }
              const ref = originalRetainScope.call(this, id, source, facets ?? [], connected !== false)
              versionRef.n += 1
              return ref
            }
            set(proto, 'retainScope', patchedRetainScope)
          }
          if (typeof originalBinding === 'function') {
            const patchedBinding = function binding(id) {
              const fromRegistry = this.__multihostRegistry?.get(id)
              const result = fromRegistry ?? originalBinding.call(this, id)
              return result
            }
            set(proto, 'binding', patchedBinding)
          }
          if (typeof originalRetainInfo === 'function') {
            const patchedRetainInfo = function retainInfo(id) {
              const binding = this.__multihostRegistry?.get(id)
              if (binding?.retention) {
                const { info, listeners } = binding.retention
                return {
                  getSnapshot: () => info,
                  subscribe: (fn) => {
                    listeners.add(fn)
                    return () => listeners.delete(fn)
                  },
                }
              }
              return originalRetainInfo.call(this, id)
            }
            set(proto, 'retainInfo', patchedRetainInfo)
          }
          if (typeof originalScope === 'function') {
            const patchedScope = function scope(id) {
              return this.__multihostRegistry?.get(id)?.ctx ?? originalScope.call(this, id)
            }
            set(proto, 'scope', patchedScope)
          }
          if (typeof originalScopeOf === 'function') {
            // waterfall 处理器用 scopeOf(owner) 反查会话；远端 owner 走登记表。
            const patchedScopeOf = function scopeOf(source) {
              const remote = agentTargets.get(source) ?? scopeMarker(source)
              if (typeof remote === 'string') return remote
              return originalScopeOf.call(this, source)
            }
            set(proto, 'scopeOf', patchedScopeOf)
          }
          if (typeof originalSessionOf === 'function') {
            const patchedSessionOf = function sessionOf(ctx) {
              const tagged = scopeMarker(ctx)
              if (typeof tagged === 'string') {
                const binding = this.__multihostRegistry?.get(tagged)
                if (binding) return binding.session
              }
              for (const [id, binding] of this.__multihostRegistry ?? []) {
                if (binding.ctx === ctx) return binding.session
              }
              return originalSessionOf.call(this, ctx)
            }
            set(proto, 'sessionOf', patchedSessionOf)
          }
          if (typeof originalPublishRetention === 'function') {
            // publishRetention 会把 retentionSnapshot 的返回写回 list.set。对远端
            // 会话它拿到的是冻结的 EMPTY_RETAIN_INFO，会把我们的行覆盖掉；而且
            // list.set 收到含合成行的合并快照后，下游 Immer 订阅者会报错。远端行
            // 由 getSnapshot 合并注入，不需要也不允许写回真 store；本机会话不能
            // 跳过，否则本地 retainedBy 订阅者会停在旧值。
            const patchedPublishRetention = function publishRetention(id) {
              if (id != null && this.__multihostRegistry?.has(id)) return
              return originalPublishRetention.call(this, id)
            }
            set(proto, 'publishRetention', patchedPublishRetention)
          }
          set(proto, '__multihostPatched', true)
        }
        // 远端行通过 getSnapshot 合并注入，不写真 store：真 store（Immer）看到
        // 合成行会触发 "Immer minified error nr:2"，订阅者整个崩掉。
        // publishRetention 已在 proto 上被拦掉，但 list.set 仍可能收到含合成行的
        // 合并快照，这里在写入前把合成行剥掉。
        const listObj = sessions.list
        if (listObj && typeof listObj.set === 'function' && !listObj.__multihostSetPatched) {
          const originalSet = listObj.set
          const originalGetForSet = listObj.getSnapshot
          const patchedSet = function set(next) {
            if (next && typeof next === 'object' && next.byId) {
              // 以 next 为主、真 store 快照补齐缺失字段（官方 projectList 的
              // phase/projectionsBySession 必须保留），只把 byId/ids/projectionsBySession
              // 里的合成行剥掉。
              const real = originalGetForSet.call(this)
              const synthetic = (id) => registry.has(id) || federated.sessions.has(id)
              return originalSet.call(this, buildListSetPayload(next, real, synthetic))
            }
            return originalSet.call(this, next)
          }
          set(listObj, 'set', patchedSet)
          set(listObj, '__multihostSetPatched', true)
        }
        if (listObj && typeof listObj.getSnapshot === 'function' && !listObj.__multihostPatched) {
          const originalGet = listObj.getSnapshot
          let cachedBase = null
          let cachedVer = -1
          let cachedMerged = null
          const patchedGetSnapshot = function getSnapshot() {
            const base = originalGet.call(this)
            const ver = versionRef.n
            if (base === cachedBase && ver === cachedVer) return cachedMerged ?? base
            cachedBase = base
            cachedVer = ver
            const merged = { ...base }
            merged.byId = {}
            merged.ids = [...(base.ids ?? [])]
            merged.projectionsBySession = { ...(base.projectionsBySession ?? {}) }
            for (const [id, row] of Object.entries(base.byId ?? {})) {
              const live = sessions.retentionSnapshot?.(id)?.retainedBy
              merged.byId[id] = live ? { ...row, retainedBy: { ...live } } : row
            }
            // 联邦：未打开的远端会话也要出现在官方树里（官方按 workspace.sessionIds
            // 挂组，这里只提供行）。已打开的 binding 行在下面覆盖，拿得到活的 retainedBy。
            for (const [id, row] of federated.sessions) {
              if (merged.byId[id] !== undefined) continue
              // 官方列表行读 `projectionValues`（子代理目录/状态、模式标签、工作树）；
              // 控制流的实时投影比 `/state` 轮询新，缺键时用行快照兜底。
              const rowValues = row.projectionValues
              const live = federatedProjections.get(id)
              const mergedValues = live && typeof live === 'object'
                ? { ...(rowValues ?? {}), ...live }
                : rowValues
              merged.byId[id] = mergedValues !== rowValues && mergedValues !== undefined
                ? { ...row, projectionValues: mergedValues }
                : row
              if (!merged.ids.includes(id)) merged.ids.push(id)
            }
            for (const [id, values] of federatedProjections) {
              if (!federated.sessions.has(id)) continue
              merged.projectionsBySession[id] = { values, state: 'idle', error: null }
            }
            // 子代理会话不一定会出现在控制流 baseline 里（只有开着的 Host 才推），
            // 但 `session/list` 每一条都自带 `projections.values`：补进去，目录首屏
            // 就有标题/用量/计时，不必等用户点开子会话。
            for (const [id, row] of federated.sessions) {
              if (merged.projectionsBySession[id] !== undefined) continue
              if (row.projectionValues) {
                merged.projectionsBySession[id] = { values: row.projectionValues, state: 'idle', error: null }
              }
            }
            for (const [id, binding] of registry) {
              // 联邦投影里已经没有这个会话（主机被删/远端清理）：不要再把
              // 已释放的 binding 当孤立行注入，否则官方会把它挂进「未分组」。
              if (!federated.sessions.has(id)) continue
              // 子代理面板 / 计划卡片读的是 list.projectionsBySession；
              // 模型菜单的「xx 模式」和会话面板的「子智能体」读的是 byId 行上的
              // projectionValues（`ui-agent-preset` 的 AgentPresetLabel 就是
              // `state.byId[id].projectionValues.agentPreset`）。只写进
              // projectionsBySession 不够——行上没有投影值，模式标签就不渲染。
              const values = binding.projectionValues?.()
              // __multihost 标记：这行只为 publishMain / document.title / mainView
              // 判定而注入 useSessions 快照，**不得**进本机侧栏（否则会在
              // 「未分组」里出现远端会话的影子副本，还跟着高亮/染蓝）
              merged.byId[id] = {
                ...binding.summary,
                __multihost: true,
                retainedBy: binding.retention?.info?.retainedBy ?? {},
                ...(values === undefined ? {} : { projectionValues: values }),
              }
              if (!merged.ids.includes(id)) merged.ids.push(id)
              if (values !== undefined) {
                merged.projectionsBySession[id] = { values, state: 'idle', error: null }
              }
            }
            cachedMerged = merged
            return merged
          }
          set(listObj, 'getSnapshot', patchedGetSnapshot)
          set(listObj, '__multihostPatched', true)
        }
      }
      const testHelpers = {
        buildListSetPayload,
        shouldRetryWithoutAgentPreset,
        asWorkspaceArchiveError,
        asWorkspaceCommandError,
        findReusableBlank,
        applyBytesAtPath,
        notifySessionList,
        createRemoteBinding,
        attachmentRequest,
        filterRemoteSessionSlotEntries,
      }

      return {
        remoteBindings,
        syncRemoteSummaries,
        getRemoteBinding: (id) => remoteBindings.get(id),
        notifySessionList,
        createRemoteBinding,
        createFederatedBinding,
        hydrateFederatedBinding,
        installFederatedActions,
        installRemoteConversationUiFilter,
        installRemoteSessions,
        usePeerState,
        patchListRow,
        patchDocumentTitle,
        attachmentRequest,
        buildListSetPayload,
        filterRemoteSessionSlotEntries,
        findReusableBlank,
        incrementedTitle,
        increasedForkTitle,
        heldFacetKeys,
        shouldRetryWithoutAgentPreset,
        asWorkspaceArchiveError,
        applyBytesAtPath,
        base64ToBytes,
        fileToBase64,
        HISTORY_PAGE_SIZE,
        NATIVE_SLOT_MODULE_PREFIX,
        SELF_SLOT_MODULE,
        SESSION_SLOT_SCOPES,
        testHelpers,
      }
    }

    exports.createBindings = createBindings
    return module.exports
  },
})
