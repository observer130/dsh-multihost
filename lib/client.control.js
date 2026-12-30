/**
 * dsh-multihost — 客户端控制 chunk（client.control.js）。
 *
 * 持有远端阅读/完成状态、`session/control` 投影、远端状态覆盖
 * （`uiSession:sessionStatus`）与控制桥（`$events` waterfall / `session/control` /
 * `sessionStatus/follow`）的合并结果。只由入口以工厂方式装配；模块加载时不产生任何
 * DOM/定时器/监听器副作用。
 *
 * 依赖（createControl(deps)，也可经 deps.core 传入同名成员）：
 *   - request(path, options?)              宿主路由请求（reading 写回）
 *   - remoteRpc(hostId, endpoint, args)    远端 RPC（sessionStatus/mark）
 *   - virtualSessionId(hostId, rawId)      虚拟会话 id
 *   - rawSessionId(hostId, virtualId)      虚拟 id → 裸 id
 *   - tr(key, params?)                     客户端文案
 *   - lookupService(name)（或 serviceLookup/serviceOf）读取 uiSession（判断会话是否
 *     正在查看）；也可直接注入 isRemoteSessionViewing(rawId)
 *   - React / prim（或 primitives）         完成点组件所需官方 UI 组件
 *   - federation: {
 *       federated: { sessions: Map },      联邦会话表（归属与运行状态查询）
 *       subscribeStateFeed(listener)       `/state` feed 订阅
 *     }
 *   - bindings: {
 *       remoteBindings,                    Map 或返回 Map 的访问器；帧到达时 seed 已打开 binding
 *       notifySessionList(ctx),            通知官方会话列表 store
 *     }
 *     （以上也可直接挂在 deps 顶层；federation/bindings 允许后挂，调用时动态读取。）
 *   - API / NS                             本机路由前缀与 locale 命名空间；默认同 core
 *
 * 工厂 API（createControl 返回值）：
 *   federatedProjections（Map，只读视图；由本 chunk 写入，bindings 读取）
 *   syncRemoteReading / clearRemoteReading / getRemoteReading / markRemoteRead /
 *     sendRemoteReading / RemoteCompletionDot / installRemoteCompletionSlot
 *   remoteStatusOwnerOf / setRemoteStatusRecord / syncRemotePending / noteRemoteApproval /
 *     remotePendingKindOf / applyRemoteStatusFrame / remoteStatusRecord /
 *     remoteStatusByHostSnapshot / mergeRemoteStatusEntries / mergeRemoteStatus /
 *     subscribeRemoteStatus / installRemoteStatusOverlay
 *   agentTargets / scopeMarker / makeAgentTarget / makeSessionScope
 *     （远端 owner 合成与 scopeOf 共享状态，bindings 安装 scopeOf 补丁时消费）
 *   admittedQueueRequestIds / lastTurnLifecycle / hasWaitingQueue / mergeSummaryPatch
 *     （bindings 的队列/摘要合并纯函数）
 *   applyControlFrame / retryDelayFor / startControlBridge
 *
 * 接线提示：
 *   - `syncRemoteReading` 应通过 federation.addStateProcessor(...) 注册为 `/state` 处理器
 *     （同步、在订阅者之前执行），不要由本 chunk 自行订阅或启动 feed。
 *   - `installRemoteStatusOverlay` / `installRemoteCompletionSlot` 在 UI 服务就绪后安装；
 *     卸载时由传入的 registerDispose 还原。
 */
window.__ModuleLoader__.load({
  id: 'dsh-multihost',
  chunk: 'client.control.js',
  deps: ['./client.core.js'],
  factory(require) {
    const module = { exports: {} }
    const exports = module.exports
    const core = require('./client.core.js')

    /**
     * @param {object} [deps] 见文件头依赖清单。
     * @returns {object} 控制 chunk API。
     */
    function createControl(deps = {}) {
      const coreDeps = deps.core && typeof deps.core === 'object' ? deps.core : core
      const pick = (name) => (deps[name] !== undefined ? deps[name] : coreDeps?.[name])
      const fn = (name, fallback) => {
        const value = pick(name)
        return typeof value === 'function' ? value : fallback
      }
      const missing = (name) => () => {
        throw new Error(`[multihost] client.control 缺少依赖 ${name}`)
      }

      const federationDep = () => (deps.federation && typeof deps.federation === 'object' ? deps.federation : {})
      const bindingDeps = () => (deps.bindings && typeof deps.bindings === 'object' ? deps.bindings : {})

      const API = pick('API') ?? '/dsh-multihost/api'
      const NS = pick('NS') ?? 'dsh-multihost'
      const tr = fn('tr', (key) => key)
      const virtualSessionId = fn('virtualSessionId', (hostId, rawId) => `multihost:${hostId}:sess:${rawId}`)
      const virtualizeProjectionValues = fn('virtualizeProjectionValues', (_hostId, values) => values)
      const rawSessionId = fn('rawSessionId', missing('rawSessionId'))
      const request = fn('request', missing('request'))
      const remoteRpc = fn('remoteRpc', missing('remoteRpc'))

      const React = pick('React') ?? pick('react') ?? null
      const primitives = pick('primitives') ?? null
      const prim = fn('prim', (name, props) => {
        const Component = primitives?.[name]
        return Component && React ? React.createElement(Component, props) : null
      })

      const federationSessions = () => {
        const federated = pick('federated') ?? federationDep().federated ?? null
        const sessions = federated?.sessions
        return sessions && typeof sessions.get === 'function' ? sessions : null
      }

      const currentSubscribeStateFeed = () => {
        const federation = federationDep()
        const federationSubscribe = typeof federation.subscribeStateFeed === 'function'
          ? federation.subscribeStateFeed.bind(federation)
          : null
        return fn('subscribeStateFeed', federationSubscribe ?? missing('subscribeStateFeed'))
      }

      const remoteBindingsValue = () => {
        const explicit = pick('remoteBindings')
        const value = explicit !== undefined ? explicit : bindingDeps().remoteBindings
        return typeof value === 'function' ? value() : value
      }

      const currentNotifySessionList = () => fn(
        'notifySessionList',
        typeof bindingDeps().notifySessionList === 'function' ? bindingDeps().notifySessionList : () => {},
      )

      let remoteReading = new Map()
      const remoteReadingListeners = new Set()

      function sameReading(left, right) {
        return (
          left?.completedTurn === right?.completedTurn
          && left?.failed === right?.failed
          && left?.readTurn === right?.readTurn
          && left?.manualUnread === right?.manualUnread
        )
      }

      function normalizeReading(raw) {
        if (!raw || typeof raw !== 'object') return null
        const completedTurn = Number(raw.completedTurn)
        const readTurn = Number(raw.readTurn)
        if (!Number.isFinite(completedTurn) || completedTurn < 0) return null
        if (!Number.isFinite(readTurn) || readTurn < 0) return null
        return {
          completedTurn,
          failed: raw.failed === true,
          readTurn,
          manualUnread: raw.manualUnread === true,
        }
      }

      function notifyRemoteReading() {
        for (const listener of remoteReadingListeners) {
          try {
            listener()
          } catch (error) {
            console.warn('[multihost] 远端完成状态监听失败', error)
          }
        }
      }

      /**
       * 官方 `sidebar.session.row.leading` 只在主状态 idle 时渲染；
       * 状态表补丁未生效时，这里补画与原生一致的完成/失败点。
       * running 时官方行自己画 spinner，不会重复。
       */
      function RemoteCompletionDot({ sessionId }) {
        if (typeof React?.useState !== 'function' || typeof React?.useEffect !== 'function') {
          throw new Error('[multihost] client.control 缺少依赖 React')
        }
        const [entry, setEntry] = React.useState(() => remoteReading.get(sessionId) ?? null)
        React.useEffect(() => {
          const update = () => setEntry(remoteReading.get(sessionId) ?? null)
          update()
          remoteReadingListeners.add(update)
          return () => remoteReadingListeners.delete(update)
        }, [sessionId])
        if (!entry) return null
        const record = entry.record
        if (record.completedTurn <= 0) return null
        if (!record.manualUnread && record.readTurn >= record.completedTurn) return null
        const state = record.failed ? 'error' : 'done'
        const label = state === 'error' ? tr('status.failed') : tr('status.completed')
        return React.createElement(
          'span',
          { className: 'dshp-completion-dot', title: label, 'aria-label': label },
          prim('StateDot', { state }),
        )
      }

      function installRemoteCompletionSlot(ctx) {
        try {
          ctx.slots.inject('sidebar.session.row.leading', () => {
            try {
              return ctx.slots.register({
                name: 'sidebar.session.row.leading',
                id: 'multihost-completion-dot',
                locale: NS,
              }, RemoteCompletionDot)
            } catch (error) {
              console.warn('[multihost] 远端完成状态点注册失败', error)
            }
          })
        } catch (error) {
          console.warn('[multihost] 远端完成状态点不可用', error)
        }
      }

      function syncRemoteReading(state) {
        const next = new Map()
        for (const host of state?.hosts ?? []) {
          for (const workspace of host.workspaces ?? []) {
            for (const session of workspace.sessions ?? []) {
              const record = normalizeReading(session.reading)
              if (!record) continue
              // 没有完成、也没有手动未读的行不需要进状态表；否则每个远端会话都会
              // 多一条空记录。
              if (record.completedTurn === 0 && !record.manualUnread) continue
              // 官方 slot 传入的是裸 session id，reading 也必须按裸 id 建键；
              // 会话行的 `id` 是虚拟 id（multihost:<host>:sess:<raw>），不能直接用。
              const id = typeof session.rawId === 'string' && session.rawId ? virtualSessionId(host.hostId, session.rawId) : session.id
              if (!id) continue
              next.set(id, {
                hostId: host.hostId,
                record: { sessionId: id, ...record },
              })
            }
          }
        }
        let changed = next.size !== remoteReading.size
        if (!changed) {
          for (const [id, entry] of next) {
            const previous = remoteReading.get(id)
            if (!previous || previous.hostId !== entry.hostId || !sameReading(previous.record, entry.record)) {
              changed = true
              break
            }
          }
        }
        if (!changed) return
        remoteReading = next
        notifyRemoteReading()
        notifyRemoteStatus()
        // 会话已经开着时新完成的一轮不会产生“点一下”事件，主视图也不会重新
        // retain；这里补一次，避免完成点挂在正在看的会话上。
        for (const [id, entry] of next) {
          const record = entry.record
          if (!record.manualUnread && record.completedTurn <= record.readTurn) continue
          if (isRemoteSessionViewing(id)) void markRemoteRead(id)
        }
      }

      async function sendRemoteReading(entry, action) {
        const result = await request(
          `/hosts/${encodeURIComponent(entry.hostId)}/sessions/${encodeURIComponent(rawSessionId(entry.hostId, entry.record.sessionId))}/reading`,
          { method: 'POST', body: JSON.stringify({ action }) },
        )
        const record = normalizeReading(result?.reading)
        if (!record) throw new Error(tr('error.reading'))
        const next = { sessionId: entry.record.sessionId, ...record }
        remoteReading.set(entry.record.sessionId, { hostId: entry.hostId, record: next })
        setRemoteStatusRecord(entry.hostId, next)
        notifyRemoteReading()
      }

      async function markRemoteRead(rawId) {
        const entry = remoteReading.get(rawId)
        if (!entry) return
        // 手动标未读时 completedTurn 可能已经等于 readTurn；打开会话也要清掉
        // manualUnread，否则官方菜单标了未读后再打开永远消不掉。
        if (!entry.record.manualUnread && entry.record.completedTurn <= entry.record.readTurn) return
        const action = {
          type: 'read',
          throughTurn: entry.record.completedTurn,
        }
        try {
          // reading 记录由远端 Host 维护；只改本机记录的话，刷新/重连后未读会复活。
          // 宿主的 /reading 路由会优先转发远端 sessionStatus/mark，再更新本地投影；
          // 端点不可用时退回插件自己的兼容记录。
          await sendRemoteReading(entry, action)
        } catch (error) {
          console.warn('[multihost] 远端已读状态同步失败', error)
        }
      }

      function isRemoteSessionViewing(rawId) {
        const injectedViewing = fn('isRemoteSessionViewing', null)
        if (typeof injectedViewing === 'function') {
          try {
            return injectedViewing(rawId) === true
          } catch {
            return false
          }
        }
        try {
          const serviceLookup = fn('lookupService', fn('serviceLookup', fn('serviceOf', null)))
          const uiSession = typeof serviceLookup === 'function' ? serviceLookup('uiSession') : null
          return uiSession?.current?.value?.key === rawId
        } catch {
          return false
        }
      }

      const federatedProjections = new Map()
      /**
       * 远端 Host 的 `sessionStatus/follow` 快照（hostId → sessionId → record）。
       * 支持范围内的远端都有这个流；端点异常时继续用 `/state` 的 reading 作为后备。
       */
      const remoteStatusByHost = new Map()
      /**
       * 远端会话当前的待交互类型（approval / plan-review / question）。
       *
       * 官方 `UiSessionStatus` 会把 `uiSession.pendingInteractions` 合进状态表，
       * 但远端 waterfall 的 owner 是本插件合成的 Context；审批/提问插件登记的
       * pending 可能落在另一个 id 域。这里再按远端投影补一份，保证侧栏能显示
       * 官方警示点。
       */
      let remotePendingKinds = new Map()
      const remoteApprovalCounts = new Map()
      const remoteApprovalHosts = new Map()
      let remotePendingSignature = ''
      const remoteStatusListeners = new Set()
      let remoteStatusVersion = 0
      let remoteStatusCache = null

      function notifyRemoteStatus() {
        remoteStatusVersion += 1
        remoteStatusCache = null
        for (const listener of [...remoteStatusListeners]) {
          try {
            listener()
          } catch (error) {
            console.warn('[multihost] 远端已读状态监听失败', error)
          }
        }
      }

      function subscribeRemoteStatus(listener) {
        if (typeof listener !== 'function') return () => {}
        remoteStatusListeners.add(listener)
        return () => remoteStatusListeners.delete(listener)
      }

      /** 会话归属：联邦快照优先，其次 `/state` 的 reading 记录；未知返回 null。 */
      function remoteStatusOwnerOf(sessionId) {
        return federationSessions()?.get(sessionId)?.__multihostHostId
          ?? remoteReading.get(sessionId)?.hostId
          ?? null
      }

      function setRemoteStatusRecord(hostId, record) {
        if (!hostId || !record?.sessionId) return
        // 同一 raw id 在不同 Host 间会撞：只接受属于该 Host 的会话，防止一台
        // 远端把状态注入到本机/别的主机的会话行上。
        const owner = remoteStatusOwnerOf(record.sessionId)
        if (owner && owner !== hostId) return
        const hostMap = remoteStatusByHost.get(hostId) ?? new Map()
        hostMap.set(record.sessionId, record)
        remoteStatusByHost.set(hostId, hostMap)
        notifyRemoteStatus()
      }

      /**
       * 从远端投影里读「这条会话正在等用户」。
       *
       * 审批请求由官方 approval 插件登记 pending；计划和提问则更适合读投影：
       * `userQuestions.active` 只要还有未关闭的行，侧栏就应该亮警示点。
       */
      function remotePendingKindOf(values) {
        const plan = values?.plan
        if (plan?.pending === true && plan?.active === true) return 'plan-review'
        const active = values?.userQuestions?.active
        const rows = Array.isArray(active)
          ? active
          : active && typeof active === 'object'
            ? Object.values(active)
            : []
        for (const row of rows) {
          if (!row || typeof row !== 'object') continue
          if (row.state === 'closed' || row.closed === true) continue
          const questions = Array.isArray(row.questions) ? row.questions : []
          const first = questions[0]
          if (
            questions.length === 1
            && first
            && first.intent?.kind === 'plan-review'
            && first.detail !== undefined
          ) {
            return 'plan-review'
          }
          return 'question'
        }
        return null
      }

      function syncRemotePending() {
        const next = new Map()
        for (const [sessionId, values] of federatedProjections) {
          const kind = remotePendingKindOf(values)
          if (kind) next.set(sessionId, kind)
        }
        for (const [sessionId, count] of remoteApprovalCounts) {
          if (count > 0) next.set(sessionId, 'approval')
        }
        const signature = [...next]
          .sort(([left], [right]) => left.localeCompare(right))
          .map(([sessionId, kind]) => `${sessionId}:${kind}`)
          .join('|')
        if (signature === remotePendingSignature) return
        remotePendingSignature = signature
        remotePendingKinds = next
        notifyRemoteStatus()
      }

      function noteRemoteApproval(sessionId, delta, hostId) {
        if (typeof sessionId !== 'string' || !sessionId) return
        const count = (remoteApprovalCounts.get(sessionId) ?? 0) + delta
        if (count > 0) {
          remoteApprovalCounts.set(sessionId, count)
          if (hostId) remoteApprovalHosts.set(sessionId, hostId)
        } else {
          remoteApprovalCounts.delete(sessionId)
          remoteApprovalHosts.delete(sessionId)
        }
        syncRemotePending()
      }

      function applyRemoteStatusFrame(hostId, frame, ownerOf = remoteStatusOwnerOf) {
        if (!hostId || !frame || typeof frame !== 'object') return false
        if (frame.type === 'baseline' && Array.isArray(frame.items)) {
          const next = new Map()
          for (const item of frame.items) {
            const record = normalizeReading(item)
            if (!record || typeof item.sessionId !== 'string' || !item.sessionId) continue
            const owner = ownerOf(item.sessionId)
            if (owner && owner !== hostId) continue
            next.set(item.sessionId, { sessionId: item.sessionId, ...record })
          }
          remoteStatusByHost.set(hostId, next)
          notifyRemoteStatus()
          return true
        }
        if (frame.type === 'changed' && frame.state && typeof frame.state === 'object') {
          const record = normalizeReading(frame.state)
          const sessionId = frame.state.sessionId
          if (!record || typeof sessionId !== 'string' || !sessionId) return false
          const owner = ownerOf(sessionId)
          if (owner && owner !== hostId) return false
          setRemoteStatusRecord(hostId, { sessionId, ...record })
          return true
        }
        return false
      }

      function remoteStatusRecord(sessionId) {
        if (typeof sessionId !== 'string' || !sessionId) return null
        const owner = remoteStatusOwnerOf(sessionId)
        if (owner) {
          return remoteStatusByHost.get(owner)?.get(sessionId) ?? remoteReading.get(sessionId)?.record ?? null
        }
        // 会话还没进联邦快照（刚创建、下一轮 /state 未到）：退回旧的全表扫描。
        for (const hostMap of remoteStatusByHost.values()) {
          const record = hostMap.get(sessionId)
          if (record) return record
        }
        return remoteReading.get(sessionId)?.record ?? null
      }

      /** 仅测试：把两层状态表导出成普通 Map，便于断言帧解析结果。 */
      function remoteStatusByHostSnapshot() {
        return new Map([...remoteStatusByHost].map(([hostId, hostMap]) => [hostId, new Map(hostMap)]))
      }

      /**
       * 远端状态表的纯合并逻辑（测试可单独调用）。
       *
       * 输入都是普通数据：`statusByHost` 是 hostId → sessionId → record 的两层
       * Map，`reading` 是 `/state` 的后备记录，`pendingKinds` 是 sessionId → kind。
       * 依赖的「当前是否正在 viewing」「会话是否还存在」通过回调注入。
       */
      function mergeRemoteStatusEntries({
        base,
        statusByHost,
        reading,
        pendingKinds,
        isViewing = () => false,
        runningOf = () => false,
        hasSession = () => true,
      }) {
        const merged = new Map(base ?? [])
        const seen = new Set()
        const pending = pendingKinds ?? new Map()
        let changed = false

        const mergeRecord = (sessionId, record) => {
          const pendingKind = pending.get(sessionId)
          if (record.completedTurn <= 0 && !record.manualUnread && !pendingKind) return
          const previous = merged.get(sessionId) ?? {}
          const unread = record.manualUnread
            || (record.completedTurn > record.readTurn && !isViewing(sessionId))
          merged.set(sessionId, {
            ...previous,
            running: previous.running ?? (runningOf(sessionId) === true),
            completionUnread: unread,
            completionFailed: unread && record.failed === true,
            ...(pendingKind && !previous.pendingInteraction
              ? { pendingInteraction: { kind: pendingKind, key: `multihost:pending:${sessionId}` } }
              : {}),
          })
          changed = true
        }

        for (const hostMap of statusByHost ? statusByHost.values() : []) {
          for (const [sessionId, record] of hostMap) {
            // 只合并仍在联邦会话表里的行：本机会话/已删除会话的裸 id 不能被
            // 远端状态覆盖。
            if (!hasSession(sessionId)) continue
            seen.add(sessionId)
            mergeRecord(sessionId, record)
          }
        }
        // 老 Host 没有 sessionStatus/follow：用 /state 推导的 reading 补位。
        for (const [sessionId, entry] of reading ?? new Map()) {
          if (seen.has(sessionId) || !hasSession(sessionId)) continue
          mergeRecord(sessionId, entry.record)
        }
        // 没有 reading 记录、但投影里正在等用户（例如刚发起一轮计划审批）：
        // 官方状态表也要给侧栏一个 pending 行。
        for (const [sessionId, pendingKind] of pending) {
          if (!hasSession(sessionId)) continue
          const previous = merged.get(sessionId) ?? {}
          if (previous.pendingInteraction) continue
          merged.set(sessionId, {
            ...previous,
            pendingInteraction: { kind: pendingKind, key: `multihost:pending:${sessionId}` },
          })
          changed = true
        }
        return { value: changed ? merged : base, changed }
      }

      function mergeRemoteStatus(base) {
        if (
          remoteStatusCache
          && remoteStatusCache.base === base
          && remoteStatusCache.version === remoteStatusVersion
        ) {
          return remoteStatusCache.value
        }
        const { value } = mergeRemoteStatusEntries({
          base,
          statusByHost: remoteStatusByHost,
          reading: remoteReading,
          pendingKinds: remotePendingKinds,
          isViewing: isRemoteSessionViewing,
          runningOf: (sessionId) => federationSessions()?.get(sessionId)?.running === true,
          hasSession: (sessionId) => federationSessions()?.has(sessionId) === true,
        })
        remoteStatusCache = { base, version: remoteStatusVersion, value }
        return value
      }

      /**
       * 把远端 reading/status 合进官方 `uiSession:sessionStatus` 快照。
       * 官方行首点读这张表；补丁装不上时，由 `RemoteCompletionDot` 在行首插槽后备。
       */
      function installRemoteStatusOverlay(ctx, registerDispose) {
        // `ctx.get` 读服务不需要 inject；直接读 `uiSession.sessionStatus`
        // 会触发 Cordis 的 inject 门（cannot get property ... without inject）。
        const status = typeof ctx?.get === 'function' ? ctx.get('uiSession:sessionStatus') : null
        if (!status || typeof status.getSnapshot !== 'function' || typeof status.subscribe !== 'function') return false
        if (status.__multihostPatched) return true
        if (typeof status.mark !== 'function') return false
        const originalGetSnapshot = status.getSnapshot.bind(status)
        const originalSubscribe = status.subscribe.bind(status)
        const originalMark = status.mark.bind(status)
        const listeners = new Set()
        const subscribe = (listener) => {
          const off = originalSubscribe(listener)
          // 只撤销插件侧监听；官方 store 订阅生命周期仍由调用方持有。
          const notify = () => listener()
          listeners.add(notify)
          remoteStatusListeners.add(notify)
          return () => {
            listeners.delete(notify)
            remoteStatusListeners.delete(notify)
            off()
          }
        }
        const mark = async (sessionId, unread) => {
          const hostId = federationSessions()?.get(sessionId)?.__multihostHostId
            ?? remoteReading.get(sessionId)?.hostId
          if (!hostId) return originalMark(sessionId, unread)
          const record = remoteStatusRecord(sessionId) ?? {
            sessionId,
            completedTurn: 0,
            failed: false,
            readTurn: 0,
            manualUnread: false,
          }
          const throughTurn = Number(record.completedTurn) || 0
          const action = unread ? { type: 'unread' } : { type: 'read', throughTurn }
          try {
            await remoteRpc(hostId, 'sessionStatus/mark', { sessionId, action })
            setRemoteStatusRecord(hostId, {
              ...record,
              manualUnread: unread === true,
              readTurn: unread === true ? record.readTurn : Math.max(record.readTurn, throughTurn),
            })
          } catch (error) {
            // 远端没有 sessionStatus/mark：退回插件自己的 reading 记录。
            const entry = remoteReading.get(sessionId)
            if (!entry) throw error
            await sendRemoteReading(entry, action)
          }
        }
        core.installPatch(registerDispose, ({ set, defer }) => {
          defer(() => {
            for (const notify of listeners) remoteStatusListeners.delete(notify)
            listeners.clear()
          })
          set(status, 'getSnapshot', () => mergeRemoteStatus(originalGetSnapshot()))
          set(status, 'subscribe', subscribe)
          set(status, 'mark', mark)
          set(status, '__multihostPatched', true)
        })
        console.info('[multihost] 远端会话状态表已接管')
        return true
      }

      /**
       * 远端 agent 目标 → sessionId。
       *
       * `$events` 的 waterfall 处理器（用户提问、工具审批）通过 `ctx.sessions.scopeOf(owner)`
       * 找会话；远端 agentId 在本机没有 scope，所以给每个请求造一个子 Context 并登记，
       * 再让 `scopeOf` 认识它。
       */
      const agentTargets = new WeakMap()

      function makeAgentTarget(ctx, sessionId) {
        const target = typeof ctx?.extend === 'function' ? ctx.extend({ name: `multihost:remote-agent:${sessionId}` }) : ctx
        agentTargets.set(target, sessionId)
        return target
      }

      /** 作用域上下文的身份标记：`scopeOf` 收到的可能是 traceable 包装，WeakMap 认不出。 */
      const scopeMarker = (source) => (typeof source?.__pbScope === 'string' ? source.__pbScope : undefined)

      /**
       * 远端会话的「作用域上下文」——也就是官方 `ISessions.scope(id)` 该返回的东西。
       *
       * 官方的会话作用域上下文带一个包内私有 Symbol 标签（`dsh-api-session-controller`
       * 的 `kScope`），跨 bundle 拿不到，只能自己造一个子 Context 并在 `scopeOf`
       * 补丁里认回来。**这不是可选项**：官方 `conversation` 服务的每个动作
       * （`cancel` / `updateQueue` / `send`）都先 `scopeOf(this.ctx)` 拿到 sessionId，
       * 再 `binding(id)` 取会话面；scope 解析不出来就抛
       * `conversation.cancel requires a session scope`。而「停止」的调用点把这句
       * 异常 `catch` 掉了（`ui-conversation` 的 `stop(sessionId)` → `.catch(() => {})`），
       * 于是表现成「点停止按钮毫无反应」，连一个请求都不会发出去。
       */
      function makeSessionScope(ctx, sessionId) {
        const target = typeof ctx?.extend === 'function' ? ctx.extend({ name: `multihost:remote-session:${sessionId}`, __pbScope: sessionId }) : ctx
        agentTargets.set(target, sessionId)
        return target
      }

      function applyControlFrame(ctx, hostId, frame) {
        if (!frame || typeof frame !== 'object') return
        if (frame.type === 'baseline') {
          const blocks = frame.value?.projections
          if (!blocks || typeof blocks !== 'object') return
          for (const [sessionId, block] of Object.entries(blocks)) {
            if (!block || typeof block !== 'object') continue
            federatedProjections.set(
              virtualSessionId(hostId, sessionId),
              virtualizeProjectionValues(hostId, { ...(block.values ?? {}) }),
            )
          }
        } else if (frame.type === 'projection') {
          const sessionId = frame.sessionId && virtualSessionId(hostId, frame.sessionId)
          if (typeof sessionId !== 'string' || !sessionId) return
          // 远端 `session/control` 的 projection 帧是**批量**的：
          // `{type:'projection', sessionId, seq, changes:[{key, val}, …]}`；
          // 同时接受单键 `{key, value}` 形状，避免只认单键时整帧丢掉批量增量。
          const changes = Array.isArray(frame.changes)
            ? frame.changes
            : typeof frame.key === 'string'
              ? [{ key: frame.key, val: frame.value }]
              : []
          if (changes.length === 0) return
          const current = federatedProjections.get(sessionId) ?? {}
          const next = { ...current }
          for (const change of changes) {
            if (!change || typeof change.key !== 'string') continue
            next[change.key] = virtualizeProjectionValues(hostId, { [change.key]: change.val })[change.key]
          }
          federatedProjections.set(sessionId, next)
        } else {
          return
        }
        syncRemotePending()
        // 已打开的会话立刻更新 binding 的投影面；未打开的等打开时 seed。
        const remoteBindings = remoteBindingsValue()
        if (remoteBindings && typeof remoteBindings[Symbol.iterator] === 'function') {
          for (const [sessionId, binding] of remoteBindings) {
            const values = federatedProjections.get(sessionId)
            if (values && typeof binding.seedProjections === 'function') binding.seedProjections(values)
          }
        }
        try {
          const sessions = typeof ctx?.get === 'function' ? ctx.get('sessions') : ctx?.sessions
          if (sessions?.__multihostVersion) sessions.__multihostVersion.n += 1
          currentNotifySessionList()(ctx)
        } catch (error) {
          console.warn('[multihost] 通知投影订阅者失败', error)
        }
      }

      /**
       * 从 `inbox` 投影里取回已被远端队列接管的 requestId。
       *
       * QueueDock 的持久队列行来自 `inbox['next-turn']`，行的 `source.rpcId`
       * 就是发送时用的 requestId。官方 Session 用同一字段判断「排队回显
       * 已被 Host 接受」，见 dsh-api-session-controller 的
       * `observeSubmissionInbox`：回显只在队列行到达前显示；行一出现，
       * 回显就必须退役，否则用户把队列行删掉后回显会重新露出来。
       *
       * @param {object|undefined} values 会话投影值（含 `inbox`）
       * @returns {Set<string>} 已被队列接管的 requestId
       */
      function admittedQueueRequestIds(values) {
        const ids = new Set()
        const inbox = values?.inbox
        if (!inbox || typeof inbox !== 'object') return ids
        for (const target of ['next-turn', 'next-step']) {
          const rows = Array.isArray(inbox[target]) ? inbox[target] : []
          for (const row of rows) {
            const source = row?.source
            if (source?.kind !== 'user') continue
            if (typeof source.rpcId === 'string' && source.rpcId) ids.add(source.rpcId)
          }
        }
        return ids
      }

      /**
       * 取一批事件记录里最后一条轮次生命周期事件：`turn/start`、`turn/end` 或
       * `session/end-seed`。轮询一次可能同时拿到「上一轮收尾」和「下一轮开始」，
       * 只有最后一条边界决定这批结束时是否还在运行；只看有没有 `turn/end` 会在
       * 排队消息/目标续轮立刻开下一轮时误判空闲，接着把刚提交的排队消息标成
       * transcript 回显（不上排队栏、直接画成用户气泡）。
       *
       * @param {Array<{event?: {type?: string, seq?: number}}>} records 事件记录（升序）
       * @returns {{type: string, seq: number}|null} 最后一条边界；没有边界时 null
       */
      function lastTurnLifecycle(records) {
        let found = null
        for (const record of Array.isArray(records) ? records : []) {
          const event = record?.event
          const type = event?.type
          if (type !== 'turn/start' && type !== 'turn/end' && type !== 'session/end-seed') continue
          found = { type, seq: Number(event?.seq) || 0 }
        }
        return found
      }

      /**
       * 是否还有「等远端接管」的排队/插话回显。
       * `transcript` 是空闲发送的裸回显，不算排队（官方 QueueDock / 输入机也按这个
       * 规则把 transcript 回显排除在排队队列之外）。
       *
       * @param {Array<{placement?: string}>|undefined} pendingSubmissions
       * @returns {boolean}
       */
      function hasWaitingQueue(pendingSubmissions) {
        if (!Array.isArray(pendingSubmissions)) return false
        return pendingSubmissions.some((item) => item && item.placement !== 'transcript')
      }

      /**
       * 把 `/state` 的 summary 补丁与当前 summary / 会话快照合并成纯结果。
       *
       * 两条官方约束固化在这里：
       * - `blank` 只会降不会升（false → true 只由 summary 初值决定，避免迟到旧快照
       *   把对话弹回起始页）；
       * - `running` 只用来「补开」；清 running 交给事件轮询（`/state` 在某些时刻比
       *   prompt 回包旧）。
       *
       * 快照补丁单独列出来，是因为它必须独立于 summary 字段是否变化：远端 running
       * 被误清后，`/state` 报的 `running=true` 往往和 summary 里已有的 true 相同，
       * 若把补开塞在 `changed` 早退之后就会永远补不回来。
       *
       * @param {object} current 当前 summary
       * @param {object} patch 来自 `/state` 的补丁
       * @param {object|null|undefined} snapshot 当前会话快照
       * @returns {{summary: object, changed: boolean, retitled: boolean, snapshotPatch: object}}
       */
      function mergeSummaryPatch(current, patch, snapshot) {
        const next = { ...current }
        let changed = false
        let retitled = false
        for (const [key, value] of Object.entries(patch ?? {})) {
          if (value === undefined || next[key] === value) continue
          next[key] = value
          changed = true
          if (key === 'title' || key === 'displayTitle') retitled = true
        }
        const snapshotPatch = {}
        if (patch?.blank === false && snapshot?.blank === true) snapshotPatch.blank = false
        if (patch?.running === true && snapshot?.running === false) snapshotPatch.running = true
        return { summary: next, changed, retitled, snapshotPatch }
      }

      /**
       * 控制/事件流断线重连的退避：3s → 6s → 12s → 24s → 30s 封顶。
       * 收到过远端帧会清零，健康连接断开后仍从 3s 开始。
       * @param {number} attempt 第几次连续失败（从 1 开始）
       * @returns {number} 毫秒
       */
      function retryDelayFor(attempt) {
        const n = Math.max(1, Math.floor(Number(attempt) || 1))
        return Math.min(30000, 3000 * 2 ** Math.min(n - 1, 4))
      }

      /**
       * 每条在线 Host 开一条 `session/control` 单向 WS（远端 → 浏览器）。
       * 计划审阅、用户提问、子代理目录都靠这条流；不开它，远端会话的投影永远是空的。
       */
      function startControlBridge(ctx) {
        let disposed = false
        const sockets = new Map()
        const retries = new Map()
        const eventSockets = new Map()
        const eventRetries = new Map()
        const statusSockets = new Map()
        const statusRetries = new Map()
        const statusUnsupported = new Set()
        const activeRequests = new Map()
        /** 最近一轮 /state 里在线的 Host；离线时不再为它重连。 */
        const onlineHosts = new Set()
        /** 连续失败次数：收到过远端帧就清零。 */
        const controlAttempts = new Map()
        const eventAttempts = new Map()
        const statusAttempts = new Map()

        const cancelRetry = (retryMap, hostId) => {
          const timer = retryMap.get(hostId)
          if (timer) clearTimeout(timer)
          retryMap.delete(hostId)
        }

        const scheduleRetry = (hostId, retryMap, attempts, opener) => {
          // 主动关闭（Host 离线）不重连；只有仍在线且 socket 意外断开才退避重试。
          if (disposed || retryMap.has(hostId) || !onlineHosts.has(hostId)) return
          const attempt = (attempts.get(hostId) ?? 0) + 1
          attempts.set(hostId, attempt)
          const timer = setTimeout(() => {
            retryMap.delete(hostId)
            opener(hostId)
          }, retryDelayFor(attempt))
          retryMap.set(hostId, timer)
        }

        const open = (hostId) => {
          if (disposed || sockets.has(hostId) || !onlineHosts.has(hostId)) return
          const url = `${API}/control?hostId=${encodeURIComponent(hostId)}`
          let socket = null
          try {
            const connection = typeof ctx?.get === 'function' ? ctx.get('connection') : ctx?.connection
            socket = typeof connection?.openWebSocket === 'function'
              ? connection.openWebSocket(url)
              : new WebSocket(`${location.protocol === 'https:' ? 'wss:' : 'ws:'}//${location.host}${url}`)
          } catch (error) {
            console.warn('[multihost] 打开控制流失败', error)
            return
          }
          sockets.set(hostId, socket)
          socket.addEventListener('message', (event) => {
            let message
            try {
              message = JSON.parse(event.data)
            } catch {
              return
            }
            if (message?.type === 'item') {
              // 收到远端帧说明这条流是通的；下一次断开重新从 3s 开始退避。
              // 只有 error 帧不算健康，否则持续失败的流会永远停在 3s 重连。
              controlAttempts.delete(hostId)
              applyControlFrame(ctx, hostId, message.value)
            } else if (message?.type === 'error') {
              console.warn('[multihost] 控制流错误', message.error?.message ?? message.error)
            }
          })
          socket.addEventListener('close', () => {
            sockets.delete(hostId)
            scheduleRetry(hostId, retries, controlAttempts, open)
          })
        }

        /**
         * 远端 `$events`：只处理 waterfall（用户提问 / 工具审批 / 计划审阅）。
         * 帧本身是官方的，处理器也是官方的（`dsh-client-ui-user-questions` 等
         * 用 `ctx.remote.$on` 注册），这里只负责把远端帧喂进去、把结果送回远端。
         */
        const openEvents = (hostId) => {
          if (disposed || eventSockets.has(hostId) || !onlineHosts.has(hostId)) return
          const url = `${API}/events?hostId=${encodeURIComponent(hostId)}`
          let socket = null
          try {
            const connection = typeof ctx?.get === 'function' ? ctx.get('connection') : ctx?.connection
            socket = typeof connection?.openWebSocket === 'function'
              ? connection.openWebSocket(url)
              : new WebSocket(`${location.protocol === 'https:' ? 'wss:' : 'ws:'}//${location.host}${url}`)
          } catch (error) {
            console.warn('[multihost] 打开远端事件流失败', error)
            return
          }
          eventSockets.set(hostId, socket)
          let clientId = null
          /**
           * 这条 `$events` 连接代际里尚未结束的交互请求（key → controller）。
           * 与 `activeRequests` 分开记，避免旧 socket 的迟到 close 事件误伤新代际。
           */
          const socketRequests = new Map()
          socket.addEventListener('message', (event) => {
            let message
            try {
              message = JSON.parse(event.data)
            } catch {
              return
            }
            if (message?.type === 'error') {
              console.warn('[multihost] 远端事件流错误', message.error?.message ?? message.error)
              return
            }
            const frame = message?.type === 'item' ? message.value : null
            if (!frame) return
            // 只有正常的 item 帧才算流健康；error 帧不重置退避。
            eventAttempts.delete(hostId)
            if (frame.type === 'ready') {
              clientId = frame.clientId
              return
            }
            if (frame.type === 'cancel') {
              activeRequests.get(`${hostId}:${frame.eventId}`)?.abort(new Error(tr('error.cancelled')))
              return
            }
            const remote = typeof ctx?.get === 'function' ? ctx.get('remote') : ctx?.remote
            const events = remote?.events
            if (frame.type === 'emit') {
              // 远端 emit 帧暂不转发（官方转发白名单见
              // dsh-api-remotes/lib/types/remote-events.js）：故远端 `schedule/changed`、
              // `commands/change`、`llm/models-updated`、`settings/document-updated`、
              // `api-session/status` 等不会反映到本机订阅者。
              return
            }
            if (frame.type !== 'waterfall') return
            // 与官方 `ClientRemoteEvents.pumpEvents` 对齐：没收到 ready 就没有
            // clientId，结果送不回远端，不能先建卡。
            if (clientId === null) return
            if (typeof events?.dispatchWaterfall !== 'function') return
            const requestKey = `${hostId}:${frame.eventId}`
            // 同一条事件在当前代际重复到达时只派发一次：第一份已经建卡并等用户
            // 操作，再派发一次会多出一张匿名卡；提交后旧卡仍留在面板。
            if (activeRequests.has(requestKey)) return
            const agentId = frame.agentId && virtualSessionId(hostId, frame.agentId)
            const target = makeAgentTarget(ctx, agentId)
            const request = frame.request?.sessionId
              ? { ...frame.request, sessionId: virtualSessionId(hostId, frame.request.sessionId) }
              : frame.request
            const approvalSessionId = frame.event === 'approval/request'
              ? typeof frame.request?.sessionId === 'string'
                ? request.sessionId
                : agentId
              : null
            if (approvalSessionId) noteRemoteApproval(approvalSessionId, 1, hostId)
            const controller = new AbortController()
            activeRequests.set(requestKey, controller)
            socketRequests.set(requestKey, controller)
            Promise.resolve()
              .then(() => events.dispatchWaterfall(target, { ...frame, agentId, request, type: 'request' }, controller.signal))
              .then((outcome) => {
                if (socket.readyState !== 1) return
                socket.send(JSON.stringify({ type: 'result', value: { clientId, eventId: frame.eventId, outcome } }))
              })
              .catch((error) => {
                if (!controller.signal.aborted) console.warn('[multihost] 远端交互处理失败', error)
              })
              .finally(() => {
                if (socketRequests.get(requestKey) === controller) socketRequests.delete(requestKey)
                if (activeRequests.get(requestKey) === controller) activeRequests.delete(requestKey)
                if (approvalSessionId) noteRemoteApproval(approvalSessionId, -1, hostId)
              })
          })
          socket.addEventListener('close', () => {
            eventSockets.delete(hostId)
            // 官方 `pumpEvents` 在事件流代际结束时中止全部 active 控制器；这里同理。
            // 远端网关在新 `$events` 客户端连上时会把所有 pending 事件重投一遍；
            // 若旧代际的处理器不中止，旧卡片的 `answerQuestion` 会一直悬着，用户提交
            // 新卡片后 PendingInteractionDomain 回退显示旧卡（表现为“对话框不消失”）。
            for (const [key, controller] of socketRequests) {
              if (activeRequests.get(key) === controller) activeRequests.delete(key)
              if (!controller.signal.aborted) controller.abort(new Error(tr('error.disconnected')))
            }
            socketRequests.clear()
            for (const [sessionId, owner] of remoteApprovalHosts) {
              if (owner !== hostId) continue
              remoteApprovalCounts.delete(sessionId)
              remoteApprovalHosts.delete(sessionId)
            }
            syncRemotePending()
            scheduleRetry(hostId, eventRetries, eventAttempts, openEvents)
          })
        }

        /**
         * 远端 `sessionStatus/follow`：已读/未读记录。支持范围内的远端都有；
         * 端点异常时客户端保留 `/state` reading 作为后备。
         */
        const permanentStatusFailure = new Set(['incompatible', 'not-dsh'])
        const openStatus = (hostId) => {
          if (disposed || statusUnsupported.has(hostId) || statusSockets.has(hostId) || !onlineHosts.has(hostId)) return
          const url = `${API}/status?hostId=${encodeURIComponent(hostId)}`
          let socket = null
          try {
            const connection = typeof ctx?.get === 'function' ? ctx.get('connection') : ctx?.connection
            socket = typeof connection?.openWebSocket === 'function'
              ? connection.openWebSocket(url)
              : new WebSocket(`${location.protocol === 'https:' ? 'wss:' : 'ws:'}//${location.host}${url}`)
          } catch (error) {
            console.warn('[multihost] 打开远端阅读状态流失败', error)
            return
          }
          statusSockets.set(hostId, socket)
          socket.addEventListener('message', (event) => {
            let message
            try {
              message = JSON.parse(event.data)
            } catch {
              return
            }
            if (message?.type === 'item') {
              statusAttempts.delete(hostId)
              const frame = message.value
              const project = (row) => row?.sessionId ? { ...row, sessionId: virtualSessionId(hostId, row.sessionId) } : row
              applyRemoteStatusFrame(hostId, { ...frame, items: frame?.items?.map(project), state: project(frame?.state) })
            } else if (message?.type === 'error') {
              if (permanentStatusFailure.has(message.error?.code)) {
                statusUnsupported.add(hostId)
                console.info('[multihost] 远端阅读状态流不可用，使用 reading 兜底', message.error?.message ?? message.error)
              } else {
                console.warn('[multihost] 远端阅读状态流暂时失败，稍后重试', message.error?.message ?? message.error)
              }
              try {
                socket.close()
              } catch {
                /* 忽略 */
              }
            }
          })
          socket.addEventListener('close', () => {
            statusSockets.delete(hostId)
            if (!statusUnsupported.has(hostId)) scheduleRetry(hostId, statusRetries, statusAttempts, openStatus)
          })
        }

        const sync = (state) => {
          if (disposed || (typeof document !== 'undefined' && document.visibilityState === 'hidden')) return
          const online = new Set(
            (state?.hosts ?? []).filter((host) => host.status === 'online').map((host) => host.hostId),
          )
          onlineHosts.clear()
          for (const hostId of online) onlineHosts.add(hostId)
          for (const hostId of online) {
            open(hostId)
            openEvents(hostId)
            openStatus(hostId)
          }
          for (const [hostId, socket] of [...sockets]) {
            if (online.has(hostId)) continue
            sockets.delete(hostId)
            cancelRetry(retries, hostId)
            controlAttempts.delete(hostId)
            try {
              socket.close()
            } catch {
              /* 忽略 */
            }
          }
          for (const [hostId, socket] of [...eventSockets]) {
            if (online.has(hostId)) continue
            eventSockets.delete(hostId)
            cancelRetry(eventRetries, hostId)
            eventAttempts.delete(hostId)
            try {
              socket.close()
            } catch {
              /* 忽略 */
            }
          }
          for (const [hostId, socket] of [...statusSockets]) {
            if (online.has(hostId)) continue
            statusSockets.delete(hostId)
            statusUnsupported.delete(hostId)
            cancelRetry(statusRetries, hostId)
            statusAttempts.delete(hostId)
            try {
              socket.close()
            } catch {
              /* 忽略 */
            }
          }
          for (const hostId of [...statusUnsupported]) {
            if (online.has(hostId)) continue
            statusUnsupported.delete(hostId)
            cancelRetry(statusRetries, hostId)
            statusAttempts.delete(hostId)
          }
        }

        const unsubscribeState = currentSubscribeStateFeed()((state, error) => {
          if (!state || error) return
          sync(state)
        })
        return () => {
          disposed = true
          unsubscribeState()
          for (const pending of retries.values()) clearTimeout(pending)
          retries.clear()
          for (const controller of activeRequests.values()) controller.abort(new Error(tr('error.unloaded')))
          activeRequests.clear()
          for (const pending of eventRetries.values()) clearTimeout(pending)
          eventRetries.clear()
          for (const pending of statusRetries.values()) clearTimeout(pending)
          statusRetries.clear()
          onlineHosts.clear()
          controlAttempts.clear()
          eventAttempts.clear()
          statusAttempts.clear()
          statusUnsupported.clear()
          for (const socket of [...sockets.values(), ...eventSockets.values(), ...statusSockets.values()]) {
            try {
              socket.close()
            } catch {
              /* 忽略 */
            }
          }
          sockets.clear()
          eventSockets.clear()
          statusSockets.clear()
        }
      }

      function clearRemoteReading() {
        remoteReading.clear()
      }

      function getRemoteReading(sessionId) {
        return remoteReading.get(sessionId) ?? null
      }

      return {
        // 本 chunk 持有的投影存储：bindings 只读消费；写入走 applyControlFrame。
        federatedProjections,
        // 阅读 / 完成点
        syncRemoteReading,
        clearRemoteReading,
        getRemoteReading,
        markRemoteRead,
        sendRemoteReading,
        RemoteCompletionDot,
        installRemoteCompletionSlot,
        // 远端状态覆盖
        remoteStatusOwnerOf,
        setRemoteStatusRecord,
        syncRemotePending,
        noteRemoteApproval,
        remotePendingKindOf,
        applyRemoteStatusFrame,
        remoteStatusRecord,
        remoteStatusByHostSnapshot,
        mergeRemoteStatusEntries,
        mergeRemoteStatus,
        subscribeRemoteStatus,
        installRemoteStatusOverlay,
        // 远端 owner / scope 共享状态（bindings 的 scopeOf 补丁消费）
        agentTargets,
        scopeMarker,
        makeAgentTarget,
        makeSessionScope,
        // bindings 的队列 / 摘要合并纯函数
        admittedQueueRequestIds,
        lastTurnLifecycle,
        hasWaitingQueue,
        mergeSummaryPatch,
        // 控制桥
        applyControlFrame,
        retryDelayFor,
        startControlBridge,
      }
    }

    exports.createControl = createControl
    return module.exports
  },
})
