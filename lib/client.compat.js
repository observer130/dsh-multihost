/**
 * dsh-multihost — 客户端兼容补丁 chunk（client.compat.js）。
 *
 * 持有并安装官方**未公开 service 形状**上的私有兼容补丁：
 *  - 远端会话 `sidebarRight.openTab('browser', …)` 降级（loopback 地址复制+提示）；
 *  - 远端会话附件上传改投宿主半 `fileUploads/upload`；
 *  - `RemoteNamespaceService.invokeRemote` 按会话归属改投 `/hosts/<id>/rpc`，
 *    覆盖 models/catalog、office 拒绝、readBytes、终端/会话历史/任务/forge 流、
 *    各 unary 端点白名单与只读流占位实现。
 *
 * 本 chunk 没有顶层副作用：只定义工厂并返回 API。所有补丁在返回的
 * `installClientCompat()` 内安装，并沿传入的 `onDispose` / `timers` 归还清理。
 * 不持有跨块业务状态；federation/control/binding/core 的数据一律经 deps 读取。
 * 不注册 UI slot、不做 `/state` feed 或模型目录新鲜度接线（留在入口）。
 *
 * 工厂 API：
 *   createCompat(deps) -> installClientCompat
 *     - installClientCompat(): 安装全部兼容补丁
 *     - 返回值同时挂 .install / .installClientCompat 别名
 *
 * deps（扁平注入优先；也接受 deps.core / deps.federation / deps.bindings 聚合对象；
 * 未提供时尝试从 core 同名导出取用）：
 *   ctx                 插件根上下文（无会话参数的端点按主视图 Host 路由时用 `ctx.get('sessions')`；
 *                       未注入 serviceOf 时也由它推导默认服务查找）
 *   apiBase / API       本机插件 API 前缀，默认 `/dsh-multihost/api`
 *   serviceOf(name)     官方服务查找（ctx.get / ctx[name]）；缺省由 ctx 推导（不接受两参 core.serviceOf）
 *   tr(key, params)     当前语言的文案翻译
 *   onDispose(fn)       登记卸载清理；必须由入口统一回收
 *   pollUntil(patch, label) 服务未就绪时轮询安装
 *   timers              Set：应用级定时器账本（optionalRetry 会 add/delete）
 *   remoteBindings      Map<sessionId, { hostId, hostName? }> 或
 *                       getRemoteBinding(id) 访问器（也接受 deps.bindings.*）
 *   getRemoteBinding(id) sessionId → 远端 binding；缺省从 remoteBindings.get 读取
 *   federated           { sessions: Map<virtualSessionId, { __multihostHostId }> } 或
 *                       getFederatedSession(id) 访问器（也接受 deps.federation.federated）
 *   getFederatedSession(id) 虚拟会话 id → 联邦行；缺省从 federated.sessions.get 读取
 *   remoteRpc(hostId, endpoint, args)
 *   remoteFetch(hostId, path, options)
 *   rawSessionId(hostId, virtualId)
 *   virtualEnvironmentId(hostId, rawId)
 *   parseVirtualEnvironmentId(id)
 *   wireAddress(hostId, value)
 *   remoteFailureResult(error, fallback)
 *   asNamedRemoteError(error, name, operation)
 *   fileToBase64(file)
 *   applyBytesAtPath(target, path, base64)
 *   getCatalogLoadHost() 返回当前 `catalogLoadHost`（官方模型目录 load() 期间的
 *                       目标 Host；由入口模型目录新鲜度接线提供，避免跨模块搬状态；
 *                       也接受函数形式的 catalogLoadHost 别名）
 *   workspaceFlowContext 共享对象 { editHost: hostId | 'local' | null, editWorkspaceId: string | null }：
 *                       编辑工作区对话框的宿主上下文，打开时写入、卸载时清空，
 *                       供对话框内「添加文件夹」目录流与文件夹检查选主机
 *
 * 原 `installModelCatalogFreshness` / `CATALOG_TTL_MS` / `catalogOwner` 及入口
 * 其余编排（startStateFeed、联邦/投影/控制/UI 安装）未迁入，由入口负责接线。
 */

window.__ModuleLoader__.load({
  id: 'dsh-multihost',
  chunk: 'client.compat.js',
  deps: ['./client.core.js'],
  factory(require) {
    const module = { exports: {} }
    const exports = module.exports
    const core = require('./client.core.js')

    /**
     * 兼容补丁工厂。
     *
     * 不在此处安装任何补丁；调用返回的 installClientCompat() 才会注册官方
     * service patch。调用方须保证 deps 中的 onDispose/pollUntil/timers 与
     * 入口生命周期一致，这样卸载时所有 patch 都被精确还原。
     *
     * @param {object} deps 见文件头 deps 清单
     * @returns {(() => void) & { install: () => void, installClientCompat: () => void }}
     */
    function createCompat(deps = {}) {
      const coreDeps = deps.core && typeof deps.core === 'object' ? deps.core : core
      const federationDeps = deps.federation && typeof deps.federation === 'object' ? deps.federation : null
      const bindingsDeps = deps.bindings && typeof deps.bindings === 'object' ? deps.bindings : null
      const dep = (name) => (deps[name] !== undefined ? deps[name] : coreDeps?.[name])
      const fn = (name, fallback) => {
        const value = dep(name)
        return typeof value === 'function' ? value : fallback
      }
      const missing = (name) => () => {
        throw new Error(`[multihost] client.compat 缺少依赖 ${name}`)
      }

      const ctx = deps.ctx ?? null
      const API = deps.apiBase ?? dep('API') ?? '/dsh-multihost/api'
      const serviceOf = typeof deps.serviceOf === 'function'
        ? deps.serviceOf
        : (name) => {
            try {
              if (typeof ctx?.get === 'function') {
                const found = ctx.get(name)
                if (found) return found
              }
              return ctx?.[name] ?? null
            } catch {
              return null
            }
          }
      const tr = fn('tr', (key) => key)
      const onDispose = fn('onDispose', missing('onDispose'))
      const pollUntil = fn('pollUntil', missing('pollUntil'))
      const timers = dep('timers') ?? null
      const remoteBindings = dep('remoteBindings') ?? bindingsDeps?.remoteBindings ?? null
      const getRemoteBinding = fn(
        'getRemoteBinding',
        typeof bindingsDeps?.getRemoteBinding === 'function'
          ? bindingsDeps.getRemoteBinding
          : (id) => remoteBindings?.get?.(id),
      )
      const federated = dep('federated') ?? federationDeps?.federated ?? null
      const getFederatedSession = fn(
        'getFederatedSession',
        typeof federationDeps?.getFederatedSession === 'function'
          ? federationDeps.getFederatedSession
          : (id) => (federationDeps?.federated ?? federated)?.sessions?.get?.(id),
      )
      const remoteRpc = fn('remoteRpc', missing('remoteRpc'))
      const remoteFetch = fn('remoteFetch', missing('remoteFetch'))
      const rawSessionId = fn('rawSessionId', missing('rawSessionId'))
      const virtualizeProjectionValues = fn('virtualizeProjectionValues', (_hostId, values) => values)
      const virtualEnvironmentId = fn(
        'virtualEnvironmentId',
        (hostId, rawId) => `multihost:${hostId}:env:${rawId}`,
      )
      const parseVirtualEnvironmentId = fn(
        'parseVirtualEnvironmentId',
        (id) => {
          const match = /^multihost:([^:]+):env:(.+)$/.exec(String(id ?? ''))
          return match && match[2] && !match[2].startsWith('multihost:')
            ? { hostId: match[1], rawId: match[2] }
            : null
        },
      )
      const wireAddress = fn('wireAddress', missing('wireAddress'))
      const fileToBase64 = fn('fileToBase64', missing('fileToBase64'))
      const applyBytesAtPath = fn('applyBytesAtPath', missing('applyBytesAtPath'))
      const getCatalogLoadHost = fn(
        'getCatalogLoadHost',
        typeof deps.catalogLoadHost === 'function' ? deps.catalogLoadHost : () => null,
      )
      const workspaceFlowContext = dep('workspaceFlowContext') ?? null

      const remoteFailureResult = fn('remoteFailureResult', missing('remoteFailureResult'))
      const asNamedRemoteError = fn('asNamedRemoteError', missing('asNamedRemoteError'))
      const remoteFailure = (error, fallback = 'multihost/rpc-failed') => remoteFailureResult(error, fallback)
      const failureFor = (error, fallback, signal) => (
        signal?.aborted
          ? { ok: false, error: { code: 'gateway/cancelled', message: String(error?.message ?? error) } }
          : remoteFailure(error, fallback)
      )

      const installClientCompat = () => {
        /**
         * 远端会话里的文件引用由「文档预览」直接打开。
         *
         * 文本/Markdown 走已代理的 `workspaceFiles/read`，二进制（`readBytes`）
         * 显式提示暂不支持且不会落到本机文件库；`sidebarRight.openResource`
         * 不另做拦截。
         */
        /** 远端会话里的 loopback URL：本机打开会命中本机服务（或空白），改为提示 + 复制。 */
        const isLoopbackUrl = (value) => {
          try {
            const url = new URL(value)
            const host = url.hostname.toLowerCase()
            if (host === 'localhost' || host.endsWith('.localhost') || host === '::1' || host === '[::1]') return true
            if (/^127\.\d+\.\d+\.\d+$/.test(host)) return true
            return host === '0.0.0.0'
          } catch {
            return false
          }
        }

        /**
         * 远端会话的浏览器面板降级。
         *
         * 官方「浏览器」tab 用本机 iframe/webview 打开 URL；远端会话里它预览的永远是
         * 本机，指向远端 localhost 的链接还会打到本机端口。这里不改面板本身，
         * 只在 `sidebarRight.openTab('browser', …)` 上按会话归属拦：
         * - 带 loopback URL → 复制地址 + 提示「去远端打开」；
         * - 不带 URL（引导页/面板入口）→ 提示面板不可用，不再打开空白本机页；
         * - 非 loopback（公网/局域网可达地址）→ 照常打开。
         * 官方快捷键 `openTabFromTarget('browser', …)` 最终也调 `openTab`，
         * 因此走同一条拦截；桌面端的快捷键路径还没单独实测。
         */
        const patchRemoteBrowserPanel = () => {
          const right = serviceOf('sidebarRight')
          if (!right || typeof right.openTab !== 'function') return false
          if (right.__multihostBrowserGuard) return true
          const original = right.openTab
          const activeSession = () =>
            serviceOf('sessions')?.__multihostActiveSession ?? right.mounted?.getSnapshot?.()
          const patched = function openTab(kind, options) {
            if (kind !== 'browser') return original.call(this, kind, options)
            const sessionId = activeSession()
            const binding = sessionId ? getRemoteBinding(sessionId) : null
            if (!binding) return original.call(this, kind, options)
            const host = binding.hostName || binding.hostId || ''
            const url = typeof options?.params?.url === 'string' ? options.params.url : ''
            if (!url) {
              window.dispatchEvent(new CustomEvent('multihost:notice', { detail: { message: tr('notice.remoteBrowserBlank', { host }) } }))
              return
            }
            if (!isLoopbackUrl(url)) return original.call(this, kind, options)
            try {
              void navigator.clipboard?.writeText(url).catch(() => {})
            } catch {
              /* 剪贴板不可用时仍然给提示 */
            }
            window.dispatchEvent(new CustomEvent('multihost:notice', { detail: { message: tr('notice.remoteBrowser', { url, host }) } }))
          }
          core.installPatch(onDispose, ({ set }) => {
            set(right, 'openTab', patched)
            set(right, '__multihostBrowserGuard', true)
          })
          console.info('[multihost] 远端浏览器面板降级已装')
          return true
        }
        pollUntil(patchRemoteBrowserPanel, '远端浏览器拦截')

        /**
         * 远端会话的非图片附件上传。
         *
         * 官方 composer 提交前会调 `ctx.fileUpload.upload(sessionId, file, ...)`。
         * 对远端会话，这本机会把文件存进**本机**附件库（错机器），远端会话引用不到，
         * 于是附件发出去就是坏引用。这里按 sessionId 归属改投远端：RPC
         * `fileUploads/upload`（base64 入参、lookup 参数 agentId），拿回该会话
         * 作用域内有效的 receiptId。
         *
         * 图片（kind === 'image'）不走这里——官方用 `encodeImage` 内联 base64 发送，
         * 远端 prompt 直接接受 `{type:'image', mediaType, data}`。
         */
        const patchRemoteFileUpload = () => {
          const service = serviceOf('fileUpload')
          if (!service || typeof service.upload !== 'function') return false
          if (service.__multihostUpload) return true
          const original = service.upload
          const patched = async function upload(sessionId, file, name, signal, onProgress) {
            const binding = getRemoteBinding(sessionId)
            if (!binding) return original.call(this, sessionId, file, name, signal, onProgress)
            const aborted = () => ({ ok: false, error: { code: 'multihost/aborted', message: tr('error.uploadCancelled') } })
            try {
              if (signal?.aborted) return aborted()
              const data = await fileToBase64(file)
              if (signal?.aborted) return aborted()
              onProgress?.({ loaded: file.size ?? 0, total: file.size ?? 0 })
              const value = await remoteRpc(binding.hostId, 'fileUploads/upload', {
                agentId: sessionId,
                request: { data, name: name || file.name || 'upload' },
              }, signal)
              return { ok: true, value }
            } catch (error) {
              if (signal?.aborted) return aborted()
              return {
                ok: false,
                error: remoteFailure(error, 'multihost/upload-failed').error,
              }
            }
          }
          core.installPatch(onDispose, ({ set }) => {
            set(service, 'upload', patched)
            set(service, '__multihostUpload', true)
          })
          console.info('[multihost] 远端附件上传已接管')
          return true
        }
        pollUntil(patchRemoteFileUpload, '远端附件上传')

        /**
         * 拦截 `RemoteNamespaceService.invokeRemote`——所有 namespace 方法
         * （commands/*、workspaceFiles/*、session/* 等）调用的共同出口。
         *
         * 这些 namespace 挂在 `ctx.remote`（连接级 face）上，绑定的是本机 host。
         * 远端会话的 sessionId 传进去后走本机 RPC 必然失败。这里按 sessionId
         * 归属把远端调用改投 `/hosts/<id>/rpc`。
         *
         * 为什么 patch `invokeRemote` 而不是逐个 patch 方法：`RemoteNamespaceService`
         * 的方法是 getter（`Object.defineProperty`），每次访问都返回新闭包，直接
         * 覆盖 `service.list` 会被下次 getter 求值重新覆盖；`invokeRemote` 是
         * 实例属性（构造器里 `this.invokeRemote = invokeRemote`），一换就全拦住。
         */
        const REMOTE_NS_ENDPOINTS = {
          'commands/list': (args) => ({ agentId: args[0] }),
          'commands/execute': (args) => ({ agentId: args[0], line: args[1], submittedAttachments: args[2] ?? [] }),
          // 六个 workspaceFiles RPC 统一为 (sessionId, WorkspaceLocation,
          // ...) 坐标：location 是 { path, hostId? }，不能再把裸 path 传给远端。
          'workspaceFiles/list': (args) => ({ workspaceFileScopeId: args[0], location: args[1] }),
          'workspaceFiles/read': (args) => ({
            workspaceFileScopeId: args[0],
            location: args[1],
            range: args[2] ?? {},
          }),
          'workspaceFiles/stat': (args) => ({ workspaceFileScopeId: args[0], location: args[1] }),
          'workspaceFiles/search': (args) => ({
            workspaceFileScopeId: args[0],
            location: args[1],
            request: args[2] ?? {},
          }),
          // 模型选择（session namespace）。selectModel 的参数是对象（UI 传
          // {sessionId, provider, model, ...}）；模型目录端点无参数，按当前主视图
          // 会话的归属 host 路由。
          'session/selectModel': (args) => ({ request: args[0] ?? {} }),
          // 智能体团队协作开关（模型菜单）：调用 `remote.agentTeams.setEnabled(
          // sessionId, enabled)`，wire 参数是 lookup 形状的 `agentId` + `enabled`；
          // 不改投就会拿远端 sessionId 去问本机 Host，报 `session "…" not found`。
          'agentTeams/setEnabled': (args) => ({ agentId: args[0], enabled: args[1] }),
          // goal 条带：Host 侧是 agent 作用域，wire 用 agentId；
          // edit 的第三个参数在 wire 上叫 request（{objective?, maxGoalRounds?}）。
          'goals/get': (args) => ({ agentId: args[0] }),
          'goals/edit': (args) => ({ agentId: args[0], ref: args[1], request: args[2] ?? {} }),
          'goals/pause': (args) => ({ agentId: args[0], ref: args[1] }),
          'goals/resume': (args) => ({ agentId: args[0], ref: args[1] }),
          'goals/clear': (args) => ({ agentId: args[0], ref: args[1] }),
          // 子代理模型选择：wire 只有一个 request 对象。
          'subagents/selectModelByUser': (args) => ({ request: args[0] ?? {} }),
          // 子代理续聊与中断（用户显式操作）；request.childSessionId 经
          // wireAddress 还原为远端裸 id。
          'subagents/prompt': (args) => ({ request: args[0] ?? {} }),
          'subagents/interruptByUser': (args) => ({ childSessionId: args[0] }),
          // Agent 预设：按 Agent 作用域读写；list/read 是全局设置与查看，仍走本机。
          'agentPresets/composed': (args) => ({ agentId: args[0] }),
          'agentPresets/label': (args) => ({ agentId: args[0] }),
          'agentPresets/select': (args) => ({ agentId: args[0], agentPreset: args[1] }),
          // 后台任务终止：用户在任务列表里亲手点「终止」才会发出，语义与终端的
          // 关闭标签一致（显式动作，不是后台自动写入）。
          'job/kill': (args) => ({ request: args[0] ?? {} }),
          // 模型目录异常回退端点（`session/modelCatalog`）；宿主半优先读
          // `models/catalog`，缺端点时回退到这里。
          'session/modelCatalog': () => ({}),
          // 会话投影：子代理目录（subagentCatalog）、plan 状态、todo 都在 values 里。
          // 远端会话没有本地投影，改投该会话所属 Host 的 session/projections。
          'session/projections': (args) => ({ request: args[0] ?? {} }),
          // 会话历史页：官方与插件都直接读
          // `session/events`（同形 `SessionPageRequest`，返回带 cursor 的页）。
          'session/events': (args) => ({ request: args[0] ?? {} }),
          // 队列恢复：空闲 Agent 继续消费已排队的输入（用户点「恢复」）。
          'session/resumeQueue': (args) => ({ request: args[0] ?? {} }),
          // 用户提问：args = (agentId, callId, answer)
          'userQuestions/answer': (args) => ({ agentId: args[0], callId: args[1], answer: args[2] }),
          // 消息反馈（回复下的 👍/👎）：按会话读写，参数都是 {sessionId, …}。
          // 不代理的话本机读不到远端会话的反馈，条形下方显示「反馈状态加载失败」。
          'messageFeedback/list': (args) => ({ request: args[0] ?? {} }),
          'messageFeedback/put': (args) => ({ request: args[0] ?? {} }),
          'messageFeedback/delete': (args) => ({ request: args[0] ?? {} }),
          // action card 的「暂不需要」/卡片动作。Host 侧同样是 agent
          // 作用域，wire 参数是 agentId + cardId + verb + payload。
          'actionCards/act': (args) => ({
            agentId: args[0],
            cardId: args[1],
            verb: args[2],
            payload: args[3],
          }),
          // 会话级反馈（不是消息级 messageFeedback）。
          'sessionFeedback/record': (args) => ({ request: args[0] ?? {} }),
          // 「@」补全：按路径前缀列候选（lookup 参数 agentId + json query）
          'fileReferences/list': (args) => ({ agentId: args[0], query: args[1] }),
          // 「@」里的会话引用候选
          'sessionReferenceResolver/candidates': (args) => ({ agentId: args[0], query: args[1] }),
          // 斜杠命令里的 skill 源（args[0] 是 {sessionId}）
          'skills/list': (args) => ({ request: args[0] ?? {} }),
          // 定时提问：用户查看/保持倒计时（hold 是显式用户操作，但只影响该问题）。
          'userQuestions/holdTimeout': (args) => ({ agentId: args[0], id: args[1] }),
          // 工作树远程（新建会话选项/创建卡片/恢复/继续项目）：
          // 全部由官方工作树 UI 的用户操作触发；只读方法也在同一张表。
          'worktreeUi/cancelWorktree': (args) => ({ sessionId: args[0] }),
          'worktreeUi/continueInProject': (args) => ({ sessionId: args[0] }),
          'worktreeUi/requestWorktree': (args) => ({
            sessionId: args[0],
            from: args[1] ?? null,
            name: args[2] ?? null,
          }),
          'worktreeUi/restoreWorktree': (args) => ({ sessionId: args[0] }),
          'worktreeUi/retryWorktree': (args) => ({ sessionId: args[0], fetch: args[1] !== false }),
          'worktreeUi/stopCreation': (args) => ({ sessionId: args[0] }),
          'worktreeUi/revisit': (args) => ({ sessionId: args[0] }),
          'worktreeUi/worktreeBases': (args) => ({ sessionId: args[0], query: args[1] ?? '' }),
          'worktreeUi/worktreeCleanup': (args) => ({ sessionId: args[0], revision: args[1] ?? null }),
          // 远端终端（unary）。attach/retain 是双工流，走下面的 WS 代理。
          'terminal/environment': (args) => ({ agentId: args[0] }),
          'terminal/shells': (args) => ({ agentId: args[0] }),
          'terminal/list': (args) => ({ sessionId: args[0] }),
          'terminal/create': (args) => ({ agentId: args[0], request: args[1] ?? {} }),
          'terminal/rename': (args) => ({ agentId: args[0], id: args[1], title: args[2] }),
          'terminal/close': (args) => ({ agentId: args[0], id: args[1] }),
          // 远端终端「收回」按钮（handedBack -> handBack）。
          'terminal/handBack': (args) => ({ agentId: args[0], id: args[1], confirmed: args[2] }),
        }
        // 终端双工流端点：只有这两个，白名单外的流继续走原有的只读占位实现。
        const TERMINAL_STREAM_ENDPOINTS = new Set(['terminal/attach', 'terminal/retain'])

        /**
         * 打开终端 WS。
         *
         * 不能自己拼 `location.host`：DSH Desktop 的页面跑在 `dsh-app://app`，
         * `location.host` 是 `app` 而不是宿主 origin，拼出来必然连不上（实测报
         * 「远端终端连接失败」）。官方 `connection.openWebSocket` 会用
         * `streamBaseUrl`（宿主 origin）拼 URL，Desktop 的 webRequest 钩子再补
         * Origin 与 cookie，Web 与 Desktop 都能走。
         */
        const openTerminalSocket = () => {
          const connection = serviceOf('connection')
          if (connection && typeof connection.openWebSocket === 'function') {
            return connection.openWebSocket(`${API}/terminal`)
          }
          const scheme = typeof location !== 'undefined' && location.protocol === 'https:' ? 'wss:' : 'ws:'
          const origin = typeof location !== 'undefined' ? location.host : ''
          return new WebSocket(`${scheme}//${origin}${API}/terminal`)
        }

        /**
         * 把 `ctx.remote.terminal.attach|retain` 的返回值换成同形状的双工句柄。
         *
         * 官方模型只依赖 `send()` + `for await`：帧的序号、ack、输入窗口、重连
         * 仍由官方 `$stream` 与终端模型处理，这里只负责把帧原样送过本机插件到
         * 远端 mux。因此右侧栏终端、xterm、标签恢复都无需重写。
         */
        const createRemoteTerminalStream = (endpoint, hostId, sessionId, id, signal) => {
          const streamId = `multihost-terminal-${Math.random().toString(36).slice(2, 10)}`
          let socket = null
          let disposed = false
          let done = false
          let diagnosing = false
          let failure = null
          let abortHandler = null
          const queue = []
          const waiters = []
          const pending = []
          const detachSignal = () => {
            if (!abortHandler || !signal) return
            try {
              signal.removeEventListener('abort', abortHandler)
            } catch {
              /* 忽略 */
            }
            abortHandler = null
          }

          const settleDone = () => {
            if (done) return
            done = true
            for (const waiter of waiters.splice(0)) waiter.resolve({ done: true, value: undefined })
          }
          const settleFailure = (error) => {
            if (done) return
            done = true
            failure = error
            for (const waiter of waiters.splice(0)) waiter.reject(error)
          }
          const push = (value) => {
            if (done) return
            const waiter = waiters.shift()
            if (waiter) waiter.resolve({ done: false, value })
            else queue.push(value)
          }
          const emit = (message) => {
            const text = JSON.stringify(message)
            if (socket && socket.readyState === 1) socket.send(text)
            else pending.push(text)
          }
          const close = (error) => {
            detachSignal()
            if (error) settleFailure(error)
            else settleDone()
            try {
              socket?.close()
            } catch {
              /* 忽略 */
            }
            socket = null
          }

          try {
            socket = openTerminalSocket()
          } catch (error) {
            settleFailure(error)
          }
          if (socket) {
            socket.addEventListener('open', () => {
              emit({ type: 'open', streamId, endpoint, payload: { args: { hostId, sessionId: rawSessionId(hostId, sessionId), id } } })
              for (const text of pending.splice(0)) {
                try {
                  socket.send(text)
                } catch {
                  /* 连接刚断，交给 close */
                }
              }
            })
            socket.addEventListener('message', (event) => {
              let message
              try {
                message = JSON.parse(event.data)
              } catch {
                return
              }
              if (message?.type === 'item') {
                push(message.value)
              } else if (message?.type === 'end') {
                close()
              } else if (message?.type === 'error') {
                close(Object.assign(new Error(String(message.error?.message ?? tr('error.terminalStream'))), {
                  code: message.error?.code ?? 'multihost/terminal-failed',
                }))
              }
            })
            /**
             * 连接失败时先问一句 `/health`，把「宿主半没加载」和「Host 掉线」
             * 区分开——否则浏览器只能拿到 1006，用户看到的就是一句无信息量的
             * 「连接失败」（Desktop 走 dsh-app:// 时尤其难判断）。
             */
            const failConnection = (code) => {
              if (done || diagnosing) return
              diagnosing = true
              void (async () => {
                let hint = tr('terminal.hintUnreachable')
                try {
                  const response = await fetch(`${API}/health`, {
                    credentials: 'same-origin',
                    cache: 'no-store',
                    signal: typeof AbortSignal !== 'undefined' && AbortSignal.timeout ? AbortSignal.timeout(3000) : undefined,
                  })
                  if (response.ok) {
                    const body = await response.json().catch(() => null)
                    hint = tr('terminal.hintOnline', { version: String(body?.version ?? '?') })
                  } else {
                    hint = tr('terminal.hintMissing', { status: String(response.status) })
                  }
                } catch {
                  /* 保持默认提示 */
                }
                if (code) hint = `${hint}；code ${code}`
                close(Object.assign(new Error(tr('terminal.failed', { hint })), {
                  code: 'multihost/terminal-disconnected',
                }))
              })()
            }
            socket.addEventListener('error', () => failConnection(0))
            socket.addEventListener('close', (event) => {
              if (!event?.code || event.code === 1000 || event.code === 1005) {
                close()
                return
              }
              failConnection(event.code)
            })
          }

          const dispose = () => {
            if (disposed) return
            disposed = true
            detachSignal()
            try {
              socket?.close()
            } catch {
              /* 忽略 */
            }
            socket = null
            settleDone()
          }
          if (signal) {
            if (signal.aborted) {
              dispose()
            } else {
              abortHandler = dispose
              try {
                signal.addEventListener('abort', abortHandler, { once: true })
              } catch {
                abortHandler = null
              }
            }
          }

          return {
            endpoint,
            get disposed() {
              return disposed
            },
            send(value) {
              if (done) throw new Error(tr('error.terminalClosed'))
              emit({ type: 'item', streamId, value })
            },
            end() {
              if (!done) emit({ type: 'end', streamId })
            },
            dispose,
            [Symbol.asyncIterator]() {
              return {
                next() {
                  if (queue.length > 0) return Promise.resolve({ done: false, value: queue.shift() })
                  if (done) return failure ? Promise.reject(failure) : Promise.resolve({ done: true, value: undefined })
                  return new Promise((resolve, reject) => waiters.push({ resolve, reject }))
                },
                return() {
                  dispose()
                  return Promise.resolve({ done: true, value: undefined })
                },
                throw(error) {
                  dispose()
                  return Promise.reject(error)
                },
              }
            },
          }
        }
        /**
         * 打开本机插件的一条 WS 桥（终端 / 事件 / 控制 / 会话历史）。
         *
         * 不能自己拼 `location.host`：Desktop 的页面跑在 `dsh-app://app`，
         * `location.host` 是 `app` 而不是宿主 origin（见 openTerminalSocket）。
         */
        const openBridgeSocket = (path) => {
          const connection = serviceOf('connection')
          if (connection && typeof connection.openWebSocket === 'function') {
            return connection.openWebSocket(path)
          }
          const scheme = typeof location !== 'undefined' && location.protocol === 'https:' ? 'wss:' : 'ws:'
          const origin = typeof location !== 'undefined' ? location.host : ''
          return new WebSocket(`${scheme}//${origin}${path}`)
        }

        /**
         * 官方生成的调用把可选的 `AbortSignal` 放在业务参数之后；插件接管
         * `invokeRemote` 后需要把它交给流桥，取消时才能关闭远端流。
         */
        const callerSignalOf = (args) => {
          if (!Array.isArray(args) || args.length === 0) return undefined
          const last = args[args.length - 1]
          return last && typeof last === 'object'
            && typeof last.aborted === 'boolean'
            && typeof last.addEventListener === 'function'
            ? last
            : undefined
        }
        /**
         * 把宿主半一条单向 WS 桥包成官方 `RemoteStreamHandle` 形状。
         *
         * 会话事件流（`/follow`）、后台任务（`/jobs`）、forge 面板（`/forge`）等
         * 单向桥的差异只有：桥路径与查询参数、上报的 `endpoint`、失败文案。队列、
         * 单消费者约束、`dispose` 收尾、`send` 抛错完全相同，集中在这里，
         * 避免多份实现各自漂移。
         *
         * @param {{ path: string, endpoint: string, failureMessage: string, failureCode: string, uplinkMessage: string, signal?: AbortSignal, initialMessage?: object }} spec
         */
        const createRemoteReadonlyStream = ({ path, endpoint, failureMessage, failureCode, uplinkMessage, signal, initialMessage, transform }) => {
          let socket = null
          let disposed = false
          let done = false
          let failure = null
          let consumed = false
          let abortHandler = null
          const queue = []
          const waiters = []

          const detachSignal = () => {
            if (!abortHandler) return
            try {
              signal?.removeEventListener?.('abort', abortHandler)
            } catch {
              /* 忽略 */
            }
            abortHandler = null
          }
          const settleDone = () => {
            if (done) return
            done = true
            detachSignal()
            for (const waiter of waiters.splice(0)) waiter.resolve({ done: true, value: undefined })
          }
          const settleFailure = (error) => {
            if (done) return
            done = true
            failure = error
            detachSignal()
            for (const waiter of waiters.splice(0)) waiter.reject(error)
          }
          const push = (value) => {
            if (done) return
            const waiter = waiters.shift()
            if (waiter) waiter.resolve({ done: false, value })
            else queue.push(value)
          }
          const closeSocket = () => {
            try {
              socket?.close()
            } catch {
              /* 忽略 */
            }
            socket = null
          }
          const dispose = () => {
            if (disposed) return
            disposed = true
            detachSignal()
            queue.length = 0
            closeSocket()
            settleDone()
          }

          return {
            endpoint,
            get disposed() {
              return disposed
            },
            send: () => {
              throw new Error(uplinkMessage)
            },
            end: () => {},
            dispose,
            [Symbol.asyncIterator]() {
              if (consumed) throw new Error(tr('error.streamConsumed', { endpoint }))
              consumed = true
              if (signal?.aborted) {
                disposed = true
                settleDone()
              }
              try {
                if (!disposed) socket = openBridgeSocket(path)
              } catch (error) {
                settleFailure(error)
              }
              if (socket) {
                if (signal) {
                  abortHandler = () => dispose()
                  try {
                    signal.addEventListener('abort', abortHandler, { once: true })
                  } catch {
                    abortHandler = null
                  }
                }
                if (initialMessage) {
                  const sendInitial = () => {
                    if (disposed || done || typeof socket?.send !== 'function') return
                    try {
                      socket.send(JSON.stringify(initialMessage))
                    } catch {
                      /* 交给连接关闭处理 */
                    }
                  }
                  if (socket.readyState === 1) sendInitial()
                  else socket.addEventListener('open', sendInitial, { once: true })
                }
                socket.addEventListener('message', (event) => {
                  let message
                  try {
                    message = JSON.parse(event.data)
                  } catch {
                    return
                  }
                  if (message?.type === 'item') {
                    push(typeof transform === 'function' ? transform(message.value) : message.value)
                  } else if (message?.type === 'end') {
                    settleDone()
                    closeSocket()
                  } else if (message?.type === 'error') {
                    settleFailure(Object.assign(new Error(String(message.error?.message ?? failureMessage)), {
                      code: message.error?.code ?? failureCode,
                    }))
                    closeSocket()
                  }
                })
                socket.addEventListener('close', () => {
                  if (!done) settleDone()
                })
              }
              return {
                next() {
                  if (queue.length > 0) return Promise.resolve({ done: false, value: queue.shift() })
                  if (done) return failure ? Promise.reject(failure) : Promise.resolve({ done: true, value: undefined })
                  return new Promise((resolve, reject) => waiters.push({ resolve, reject }))
                },
                return() {
                  dispose()
                  return Promise.resolve({ done: true, value: undefined })
                },
                throw(error) {
                  dispose()
                  return Promise.reject(error)
                },
              }
            },
          }
        }

        /** 通用只读远端流：接到宿主半 `/api/stream` 的新只读端点桥。 */
        const createRemoteStreamBridge = (hostId, endpoint, params, endpointLabel, signal, initialMessage) => {
          const query = new URLSearchParams({ hostId, endpoint, ...params })
          return createRemoteReadonlyStream({
            path: `${API}/stream?${query.toString()}`,
            endpoint: endpointLabel ?? endpoint,
            failureMessage: tr('error.streamFailed', { endpoint: endpointLabel ?? endpoint }),
            failureCode: 'multihost/stream-failed',
            uplinkMessage: tr('error.readOnlyStream', { endpoint: endpointLabel ?? endpoint }),
            signal,
            initialMessage,
          })
        }
        const createRemoteWorktreeStream = (hostId, sessionId, signal) => createRemoteStreamBridge(
          hostId,
          'worktreeUi/follow',
          { sessionId: rawSessionId(hostId, sessionId) },
          undefined,
          signal,
        )
        const createRemoteTerminalWatchStream = (hostId, sessionId, signal) => createRemoteStreamBridge(
          hostId,
          'terminal/watch',
          { sessionId: rawSessionId(hostId, sessionId) },
          undefined,
          signal,
        )
        const createRemoteQuestionStream = (hostId, endpoint, sessionId, extra, signal) => createRemoteStreamBridge(
          hostId,
          endpoint,
          { sessionId: rawSessionId(hostId, sessionId), ...extra },
          undefined,
          signal,
        )
        const createRemoteSearchStream = (hostId, request, signal) => {
          const params = { query: String(request?.query ?? '') }
          if (request?.archived) params.archived = String(request.archived)
          if (request?.expanded === true) params.expanded = '1'
          if (request?.continuation === true) params.continuation = '1'
          let initialMessage = null
          if (Array.isArray(request?.seen) && request.seen.length > 0) {
            params.seen = 'deferred'
            initialMessage = {
              type: 'seen',
              seen: request.seen.map((id) => rawSessionId(hostId, id)),
            }
          }
          return createRemoteStreamBridge(hostId, 'session/searchStream', params, undefined, signal, initialMessage)
        }

        /**
         * 会话事件流（`session/follow`）：把官方 `remote.follow()` 的异步迭代
         * 接到宿主半的 `/api/follow` 单向 WS 上。
         *
         * 官方 `SessionEventStream` 用 `session/follow` 承载事件流（首帧 snapshot
         * 带历史窗口与投影，随后是增量帧）；`session/events` 负责 unary 历史分页。
         * 桥完整转发请求选项（`activate`、`assistantStream`、`maxMessages`、`turnWindow`）。
         */
        const createRemoteFollowStream = (hostId, request, signal) => {
          const address = request?.address ?? {}
          const query = new URLSearchParams({ hostId })
          if (address.kind === 'subagent') {
            query.set('parent', rawSessionId(hostId, String(address.parentSessionId ?? '')))
            query.set('child', rawSessionId(hostId, String(address.childSessionId ?? '')))
            query.set('mode', String(address.mode ?? ''))
          } else {
            query.set('sessionId', rawSessionId(hostId, String(address.sessionId ?? '')))
          }
          // 官方事件流会带这些选项；完整转发，不能只保留 address。
          if (request?.activate === true) query.set('activate', '1')
          if (request?.assistantStream === true) query.set('assistantStream', '1')
          if (Number.isFinite(Number(request?.maxMessages)) && Number(request.maxMessages) > 0) {
            query.set('maxMessages', String(Math.min(1000, Math.floor(Number(request.maxMessages)))))
          }
          if (request?.turnWindow && typeof request.turnWindow === 'object') {
            const { minMessages, minTurns } = request.turnWindow
            if (Number.isFinite(Number(minMessages)) && Number(minMessages) > 0
              && Number.isFinite(Number(minTurns)) && Number(minTurns) > 0) {
              query.set('turnWindow', JSON.stringify({ minMessages: Number(minMessages), minTurns: Number(minTurns) }))
            }
          }
          return createRemoteReadonlyStream({
            path: `${API}/follow?${query.toString()}`,
            endpoint: 'session/follow',
            failureMessage: tr('error.historyStream'),
            failureCode: 'multihost/follow-failed',
            uplinkMessage: tr('error.readOnlyStream', { endpoint: 'session/follow' }),
            signal,
            transform: (frame) => {
              if (!frame || frame.type !== 'snapshot') return frame
              const projections = frame.projections
              if (!projections || typeof projections !== 'object' || !projections.values) return frame
              return {
                ...frame,
                projections: {
                  ...projections,
                  values: virtualizeProjectionValues(hostId, projections.values),
                },
              }
            },
          })
        }

        /**
         * 后台任务流（`job/list` / `job/follow`）：接到宿主半的 `/api/jobs` WS 上。
         *
         * 官方 `ctx.jobs` 只认本机 Host，远端会话拿不到名册，会话面板的
         * 「后台任务」分栏就为空。这里给同形状的只读句柄：`job/list` 每帧是
         * `{type:'rows', jobs:[…]}`，`job/follow` 是 `opened` / `output` / `settled`，
         * 与远端 mux 原样一致，官方 UI 不需要改。
         */
        const createRemoteJobStream = (hostId, endpoint, request, signal) => {
          const query = new URLSearchParams({ hostId, endpoint })
          if (typeof request?.sessionId === 'string' && request.sessionId) query.set('sessionId', rawSessionId(hostId, request.sessionId))
          if (typeof request?.jobId === 'string' && request.jobId) query.set('jobId', request.jobId)
          if (Number.isFinite(Number(request?.from))) query.set('from', String(Number(request.from)))
          return createRemoteReadonlyStream({
            path: `${API}/jobs?${query.toString()}`,
            endpoint,
            failureMessage: tr('error.jobStream'),
            failureCode: 'multihost/jobs-failed',
            uplinkMessage: tr('error.readOnlyStream', { endpoint }),
            signal,
          })
        }

        /**
         * forge 面板流（`forgePanel/follow`）：接到宿主半的 `/api/forge` WS 上。
         *
         * 会话面板「环境」卡片（分支 / 工作树 / 变更请求）的数据源就是这条流；
         * 官方 ForgePanel 的 followOpened 先 retain 会话、再订阅这条流。
         * 不代理时远端会话永远拿不到第一帧，环境行报「状态已停止更新」。
         * 每帧是完整的 ForgePanelState，只读，不上行。
         */
        const createRemoteForgeStream = (hostId, sessionId, signal) => {
          const query = new URLSearchParams({ hostId, sessionId: rawSessionId(hostId, sessionId) })
          return createRemoteReadonlyStream({
            path: `${API}/forge?${query.toString()}`,
            endpoint: 'forgePanel/follow',
            failureMessage: tr('error.forgeStream'),
            failureCode: 'multihost/forge-failed',
            uplinkMessage: tr('error.readOnlyStream', { endpoint: 'forgePanel/follow' }),
            signal,
          })
        }
        // 模型目录异常回退端点（session/modelCatalog）在 args 里拿不到 sessionId，
        // hostId 从当前主视图解析
        const NS_ENDPOINTS_NEED_ACTIVE_HOST = new Set(['session/modelCatalog'])
        const patchRemoteNamespaceInvoker = () => {
          const remote = serviceOf('remote')
          const namespaces = remote?.namespaces
          if (!namespaces || typeof namespaces.get !== 'function') return false
          let patchedCount = 0
          // 每个 namespace 都要拦：这些方法都是 getter（每次访问返回新闭包），
          // 直接给方法赋值会被下次求值重新覆盖；只有构造器里赋值的
          // `invokeRemote` 实例属性一换就全拦住。
          // 缺一个就会出现「某个入口静默失效」——@ 弹窗（fileReferences/skills/
          // sessionReferenceResolver）和模型（session）就是这么漏掉的。
          const TARGET_NAMESPACES = [
            'commands',
            'workspaceFiles',
            'session',
            'fileReferences',
            'skills',
            'sessionReferenceResolver',
            // 模型菜单的「启用智能体团队协作」开关（Agent Team 模式）
            'agentTeams',
            'terminal',
            'userQuestions',
            'messageFeedback',
            // 后台任务：名册/输出是流（下方单独接），终止是 unary（走 RPC 白名单）
            'job',
            // 模型目录：官方 ModelCatalogDirectory 使用 `models/catalog`（异常时
            // 回退 `session/modelCatalog`）；不拦这个 namespace 就会永远拿本机
            // 目录，远端会话里出现只装在本机的插件模型（如 workbuddy）。
            'models',
          ]
          // Office 转换的 namespace 随部署变（`officeToPdf/*` 与 `officeKit/*`）。
          // 两者都当可选：装在哪个拦哪个，缺一个不算「服务没就绪」，
          // 否则每页必打一条假告警。Office 转换与会话级扩展能力都可能因
          // profile 组合缺席；缺席时只失去对应功能，不应让核心 namespace 的
          // 补丁一直等「全部就位」。
          const OPTIONAL_NAMESPACES = [
            'officeToPdf',
            'officeKit',
            'goals',
            'actionCards',
            'subagents',
            // Agent 预设名册/切换：预设服务可能未安装。
            'agentPresets',
            'sessionFeedback',
            // forge 面板：环境卡片（分支 / 工作树 / 变更请求）。只在装了
            // dsh-experimental-client-ui-forge 的 profile 存在，缺了不影响核心。
            'forgePanel',
          // 工作树 UI（新会话「新建工作树」选项、创建卡片、恢复）。
            'worktreeUi',
            // Office 原生预览命名空间：远端会话的 open 直接拒绝，本机照旧。
            'officePreview',
          ]
          let missing = 0
          for (const nsName of [...TARGET_NAMESPACES, ...OPTIONAL_NAMESPACES]) {
            const required = TARGET_NAMESPACES.includes(nsName)
            const entry = namespaces.get(nsName)
            const service = entry?.service
            if (!service || typeof service.invokeRemote !== 'function') {
              if (required) missing += 1
              continue
            }
            if (service.__multihostInvoker) { patchedCount += 1; continue }
            const original = service.invokeRemote
            const patched = function invokeRemote(direct, scoped, callerCtx, args) {
              const descriptor = direct?.descriptor ?? scoped?.descriptor
              const endpoint = descriptor ? `${descriptor.namespace}/${descriptor.method}` : null
              const signal = callerSignalOf(args)
              // 子代理历史请求只有 address.childSessionId / parentSessionId，
              // 不能因顶层缺少 sessionId 把虚拟地址交给本机服务。
              const input = args?.[0]
              const sessionId = typeof input === 'string' ? input : [
                input?.sessionId, input?.address?.sessionId,
                input?.childSessionId, input?.address?.childSessionId,
              ].find((id) => typeof id === 'string' && id) ?? null
              let binding = sessionId ? getRemoteBinding(sessionId) : null
              if (!binding && sessionId) {
                // 子代理选模型等入口拿得到 childSessionId，但父面板不一定已经
                // retain 过子会话；联邦行本身带 hostId，足够做一次远端 RPC。
                const parentId = input?.address?.parentSessionId ?? input?.parentSessionId
                const info = getFederatedSession(sessionId)
                  ?? (parentId && (getRemoteBinding(parentId) ?? getFederatedSession(parentId)))
                if (info?.__multihostHostId) binding = { hostId: info.__multihostHostId }
                else if (info?.hostId) binding = { hostId: info.hostId }
              }
              if (!binding && NS_ENDPOINTS_NEED_ACTIVE_HOST.has(endpoint)) {
                // 模型目录回退端点无参数：按当前主视图会话的归属 host 路由
                try {
                  const sessions = typeof ctx?.get === 'function' ? ctx.get('sessions') : ctx?.sessions
                  const activeHost = sessions?.__multihostActiveHost
                  if (activeHost) binding = { hostId: activeHost }
                } catch {
                  /* 拿不到就落本机 */
                }
              }
              // `models/catalog` 也只由官方目录 load() 触发时才改投远端：
              // 同一个端点在「设置 → 模型」里读的是本机配置，不能跟着主视图跑。
              // catalogLoadHost 由入口的模型目录新鲜度接线持有；这里只按需读取。
              if (endpoint === 'models/catalog') {
                const catalogHost = typeof getCatalogLoadHost === 'function' ? getCatalogLoadHost() : null
                if (catalogHost) binding = { hostId: catalogHost }
              }

              // Office（Word/PPT）转换/原生预览依赖本地转换器与本地路径，远端会话
              // 直接拒绝，避免静默拿本机同名文件去转。
              if (
                binding
                && (endpoint?.startsWith('officeToPdf/')
                  || endpoint?.startsWith('officeKit/')
                  || endpoint?.startsWith('officePreview/'))
              ) {
                return Promise.resolve({
                  ok: false,
                  error: { code: 'multihost/office-preview', message: tr('notice.remoteBinaryPreview') },
                })
              }

              // 文档预览的二进制字节（图片/PDF）：网关走 multipart 附件，
              // 宿主半转成 base64，这里按 path 还原成 Uint8Array。
              if (binding && endpoint === 'workspaceFiles/readBytes') {
                const wire = {
                  workspaceFileScopeId: args[0],
                  location: args[1],
                  options: args[2] ?? {},
                }
                return remoteFetch(binding.hostId, `/hosts/${encodeURIComponent(binding.hostId)}/rpc`, {
                  method: 'POST',
                  body: JSON.stringify({ endpoint, args: wireAddress(binding.hostId, wire) }),
                  ...(signal ? { signal } : {}),
                })
                  .then((payload) => {
                    const value = payload?.value
                    for (const attachment of payload?.attachments ?? []) {
                      applyBytesAtPath(value, attachment.path, attachment.base64)
                    }
                    return { ok: true, value }
                  })
                  .catch((error) => failureFor(error, 'multihost/binary-preview', signal))
              }

              // 终端双工流：交给 WS 代理（官方 attach/retain 的帧语义原样透传）。
              if (descriptor?.mode !== undefined && binding && endpoint && TERMINAL_STREAM_ENDPOINTS.has(endpoint)) {
                return createRemoteTerminalStream(endpoint, binding.hostId, sessionId, args?.[1], args?.[2])
              }

              // 会话事件流：把官方 follow 请求原样转给远端。
              if (descriptor?.mode !== undefined && binding && endpoint === 'session/follow') {
                return createRemoteFollowStream(binding.hostId, args?.[0] ?? {}, signal)
              }

              // 工作树状态流、终端名册流、定时提问等待流。
              if (descriptor?.mode !== undefined && binding) {
                if (endpoint === 'worktreeUi/follow') {
                  const target = typeof args?.[0] === 'string' ? args[0] : null
                  if (target) return createRemoteWorktreeStream(binding.hostId, target, signal)
                }
                if (endpoint === 'terminal/watch') {
                  const target = typeof args?.[0] === 'string' ? args[0] : null
                  if (target) return createRemoteTerminalWatchStream(binding.hostId, target, signal)
                }
                if (endpoint === 'userQuestions/attachWait' || endpoint === 'userQuestions/watchTimeout') {
                  const target = typeof args?.[0] === 'string' ? args[0] : null
                  const key = endpoint === 'userQuestions/attachWait' ? 'callId' : 'id'
                  if (target && typeof args?.[1] === 'string') {
                    return createRemoteQuestionStream(binding.hostId, endpoint, target, { [key]: args[1] }, signal)
                  }
                }
              }

              // forge 面板流：会话面板「环境」卡片（分支 / 工作树 / 变更请求）
              // 的数据源。远端会话必须代理，否则 ForgePanel 的 followOpened 拿不到
              // 第一帧，ConnectionRow 一直显示「状态已停止更新」。
              if (descriptor?.mode !== undefined && binding && endpoint === 'forgePanel/follow') {
                const forgeSessionId = typeof args?.[0] === 'string' ? args[0] : sessionId
                if (forgeSessionId) return createRemoteForgeStream(binding.hostId, forgeSessionId, signal)
              }

              // 后台任务名册/输出：远端会话的任务不在本机 Host 上，官方 `ctx.jobs`
              // 读不到，会话面板的「后台任务」分栏就为空。改投远端的只读流。
              // `binding` 由上面的 sessionId 归属解析；`job/follow` 的 sessionId 可缺省，
              // 再从联邦行查一次归属。
              if (descriptor?.mode !== undefined && (endpoint === 'job/list' || endpoint === 'job/follow')) {
                const request = args?.[0] && typeof args[0] === 'object' ? args[0] : {}
                const ownerId = binding?.hostId
                  ?? getFederatedSession(typeof request?.sessionId === 'string' ? request.sessionId : '')?.__multihostHostId
                if (ownerId) return createRemoteJobStream(ownerId, endpoint, request, signal)
              }

              // 流式端点（descriptor.mode 非空）：unary 拦截不适用。
              // 官方返回 ClientStreamHandle（有 send/end/dispose + asyncIterator，且
              // 构造时就 primed.next()）。之前返回「立即 done 的迷你对象」有两个后果：
              // UI 调 dispose()/send() 直接 TypeError → 「@」弹窗崩溃一闪而过；
              // 迭代立即 done → 文件面板报「Directory watch ended」。
              // 这里给「挂起流」：next() 永不 resolve，接口与 handle 对齐——
              // 目录列表正常显示，只是收不到实时变更（可接受的退化）。
              if (descriptor?.mode !== undefined) {
                if (binding) {
                  let consumed = false
                  let disposed = false
                  let delivered = false
                  let es = null
                  const queue = []
                  const waiters = []
                  let failure = null
                  let abortHandler = null
                  const detachSignal = () => {
                    if (!abortHandler) return
                    try {
                      signal?.removeEventListener?.('abort', abortHandler)
                    } catch {
                      /* 忽略 */
                    }
                    abortHandler = null
                  }
                  const finish = () => {
                    detachSignal()
                    for (const waiter of waiters.splice(0)) waiter.resolve({ done: true, value: undefined })
                  }
                  const fail = (error) => {
                    if (disposed || failure) return
                    failure = error
                    closeSource()
                    for (const waiter of waiters.splice(0)) waiter.reject(error)
                  }
                  const push = (value) => {
                    if (disposed || failure) return
                    const waiter = waiters.shift()
                    if (waiter) waiter.resolve({ done: false, value })
                    else queue.push(value)
                  }
                  const closeSource = () => {
                    if (!es) return
                    try {
                      es.close()
                    } catch {
                      /* 忽略 */
                    }
                    es = null
                  }
                  /**
                   * `workspaceFiles/changes` 走宿主半的 SSE 转发
                   * （/dsh-multihost/api/watch → 远端 mux），第一条 ready 由我们合成
                   * （保证目录首屏 list 一定触发），之后只转发 change 帧。
                   */
                  const startStream = () => {
                    if (endpoint !== 'workspaceFiles/changes') return
                    if (typeof EventSource === 'undefined') {
                      fail(Object.assign(new Error(tr('error.streamFailed', { endpoint })), {
                        code: 'multihost/watch-unavailable',
                      }))
                      return
                    }
                    const scopeId = typeof args?.[0] === 'string' ? args[0] : null
                    const location = args?.[1] && typeof args[1] === 'object' ? args[1] : null
                    const path = typeof location?.path === 'string' ? location.path : ''
                    if (!scopeId || !path) {
                      fail(Object.assign(new Error(tr('error.streamFailed', { endpoint })), {
                        code: 'multihost/bad-stream-request',
                      }))
                      return
                    }
                    try {
                      const query =
                        `hostId=${encodeURIComponent(binding.hostId)}`
                        + `&sessionId=${encodeURIComponent(rawSessionId(binding.hostId, scopeId))}`
                        + `&path=${encodeURIComponent(path)}`
                        + (typeof location?.hostId === 'string' && location.hostId
                          ? `&locationHostId=${encodeURIComponent(location.hostId)}`
                          : '')
                      es = new EventSource(`${API}/watch?${query}`)
                    } catch (error) {
                      fail(Object.assign(
                        new Error(String(error?.message ?? tr('error.streamFailed', { endpoint }))),
                        { code: 'multihost/watch-failed' },
                      ))
                      return
                    }
                    es.onmessage = (event) => {
                      let value
                      try {
                        value = JSON.parse(event.data)
                      } catch {
                        return
                      }
                      // ready 已由本地合成；远端断线重连再发 ready 也忽略
                      if (!value || value.kind === 'ready') return
                      push(value)
                    }
                    es.addEventListener('error', (event) => {
                      // 宿主半的 `event: error` 带 JSON；网络错误没有 data。
                      let detail = null
                      try {
                        detail = typeof event?.data === 'string' && event.data ? JSON.parse(event.data) : null
                      } catch {
                        detail = null
                      }
                      const code = typeof detail?.code === 'string' && detail.code ? detail.code : 'multihost/watch-failed'
                      const message = typeof detail?.message === 'string' && detail.message
                        ? detail.message
                        : tr('error.streamFailed', { endpoint: 'workspaceFiles/changes' })
                      fail(Object.assign(new Error(message), { code }))
                    })
                  }
                  const handle = {
                    endpoint,
                    get disposed() {
                      return disposed
                    },
                    get consumed() {
                      return consumed
                    },
                    send: () => {
                      throw new Error(tr('error.readOnlyStream', { endpoint }))
                    },
                    end: () => {},
                    dispose: () => {
                      disposed = true
                      closeSource()
                      finish()
                    },
                    [Symbol.asyncIterator]() {
                      if (consumed) throw new Error(tr('error.streamConsumed', { endpoint }))
                      consumed = true
                      return {
                        next: () => {
                          if (failure) return Promise.reject(failure)
                          if (disposed) return Promise.resolve({ done: true, value: undefined })
                          // 第一条必须是 readiness 事件：官方 DirectoryNode 由它触发
                          // 首次 list（「正在读取…」卡死就是漏了这一条）。
                          if (!delivered) {
                            delivered = true
                            startStream()
                            if (failure) return Promise.reject(failure)
                            return Promise.resolve({ done: false, value: { kind: 'ready' } })
                          }
                          if (queue.length > 0) return Promise.resolve({ done: false, value: queue.shift() })
                          return new Promise((resolve, reject) => waiters.push({ resolve, reject }))
                        },
                        return: (value) => {
                          disposed = true
                          closeSource()
                          finish()
                          return Promise.resolve({ done: true, value })
                        },
                        throw: (error) => {
                          disposed = true
                          closeSource()
                          finish()
                          return Promise.reject(error)
                        },
                      }
                    },
                  }
                  if (signal) {
                    if (signal.aborted) {
                      handle.dispose()
                    } else {
                      abortHandler = () => handle.dispose()
                      try {
                        signal.addEventListener('abort', abortHandler, { once: true })
                      } catch {
                        abortHandler = null
                      }
                    }
                  }
                  return handle
                }
                return original.call(this, direct, scoped, callerCtx, args)
              }

              const wireBuilder = endpoint ? REMOTE_NS_ENDPOINTS[endpoint] : null
              if (binding && endpoint === 'models/catalog') {
                // 模型目录的异常回退在宿主半做（先试 `models/catalog`，缺端点时回退
                // `session/modelCatalog` 并缓存），这里只发一个请求，避免浏览器
                // 控制台出现 404/502。
                return remoteRpc(binding.hostId, 'models/catalog', {}, signal)
                  .then((value) => ({ ok: true, value }))
                  .catch((error) => failureFor(error, undefined, signal))
              }
              if (binding && wireBuilder && endpoint) {
                const wire = wireBuilder(args)
                return remoteRpc(binding.hostId, endpoint, wire, signal)
                  .then((value) => {
                    const mapped = endpoint === 'session/projections'
                      && value && typeof value === 'object'
                      && value.values && typeof value.values === 'object'
                      ? { ...value, values: virtualizeProjectionValues(binding.hostId, value.values) }
                      : value
                    return { ok: true, value: mapped }
                  })
                  .catch((error) => failureFor(error, undefined, signal))
              }
              return original.call(this, direct, scoped, callerCtx, args)
            }
            core.installPatch(onDispose, ({ set }) => {
              set(service, 'invokeRemote', patched)
              set(service, '__multihostInvoker', true)
            })
            patchedCount += 1
            console.info(`[multihost] ${nsName} namespace 拦截已装`)
          }
          // required namespace 全部就位才算成功；namespace 逐个 mount，早到的先装上，
          // 缺的继续由外层轮询补齐。
          return missing === 0 && patchedCount >= 3
        }
        /**
         * 工作区环境（`IWorkspaces.environments` / `updateEnvironment` /
         * `checkResources` / `unavailableDirectories`）。
         *
         * 官方模型只认识本机 follow 流里的环境。远端工作区投影进 `workspaces.list`
         * 之后，官方编辑工作区对话框会按 `defaultEnvironmentId` 查环境；不合并远端
         * 环境时 folders 只读、无法增删改。这里：
         *  - 把远端工作区的默认环境（已在 federation 里虚拟化 id）并进
         *    `workspaces.environments` 快照；
         *  - `updateEnvironment(virtualEnvId, resources)` 按环境 id 归属改投远端并立即覆盖；
         *  - `checkResources(resources)` 在编辑对话框内时优先用对话框记录的 Host，
         *    其余按路径匹配；结果并进 `unavailableDirectories`。
         */
        const patchWorkspaceEnvironmentCompat = () => {
          const workspaces = serviceOf('workspaces')
          if (
            !workspaces
            || typeof workspaces.updateEnvironment !== 'function'
            || typeof workspaces.checkResources !== 'function'
            || !workspaces.environments
            || !workspaces.unavailableDirectories
            || !workspaces.list
          ) {
            return false
          }
          if (workspaces.__multihostWorkspaceEnvPatched) return true
          const federatedState = federated ?? federationDeps?.federated ?? null
          const envSource = workspaces.environments
          const unavailableSource = workspaces.unavailableDirectories
          const originalEnvGet = typeof envSource.getSnapshot === 'function' ? envSource.getSnapshot : null
          const originalUnavailableGet =
            typeof unavailableSource.getSnapshot === 'function' ? unavailableSource.getSnapshot : null
          const originalUnavailableSub =
            typeof unavailableSource.subscribe === 'function' ? unavailableSource.subscribe : null
          const originalUpdateEnvironment = workspaces.updateEnvironment
          const originalCheckResources = workspaces.checkResources

          const cleanPath = (value) => {
            const text = String(value ?? '')
            if (!text) return ''
            const trimmed = text.replace(/[\\/]+$/, '')
            return trimmed || text
          }
          const normalizeResources = (resources) =>
            (Array.isArray(resources) ? resources : [])
              .filter((resource) => resource && typeof resource.path === 'string' && resource.path)
              .map((resource) => ({
                kind: typeof resource.kind === 'string' && resource.kind ? resource.kind : 'dir',
                path: resource.path,
              }))
          const environmentView = (hostId, env) => {
            if (!env || typeof env !== 'object' || typeof env.environmentId !== 'string' || !env.environmentId) return null
            const resources = normalizeResources(env.resources)
            if (resources.length === 0) return null
            return {
              environmentId: virtualEnvironmentId(hostId, env.environmentId),
              resources,
              ...(typeof env.createdAt === 'string' && env.createdAt ? { createdAt: env.createdAt } : {}),
              ...(typeof env.updatedAt === 'string' && env.updatedAt ? { updatedAt: env.updatedAt } : {}),
            }
          }
          const environmentOverrides = new Map()
          const unavailableByHost = new Map()
          const unavailableListeners = new Set()

          const notifyUnavailable = () => {
            for (const listener of [...unavailableListeners]) {
              try {
                listener()
              } catch (error) {
                console.warn('[multihost] 通知文件夹可用性失败', error)
              }
            }
          }

          const collectRemoteEnvironments = () => {
            const map = new Map()
            const workspacesList = Array.isArray(federatedState?.workspaces) ? federatedState.workspaces : []
            for (const workspace of workspacesList) {
              const env = workspace?.__multihostEnvironment
              if (env && typeof env.environmentId === 'string' && env.environmentId.startsWith('multihost:')) {
                map.set(env.environmentId, env)
              }
            }
            for (const [id, override] of [...environmentOverrides]) {
              const base = map.get(id)
              if (!base) {
                environmentOverrides.delete(id)
                continue
              }
              const overrideAt = Date.parse(override.updatedAt ?? '')
              const baseAt = Date.parse(base.updatedAt ?? '')
              if (!Number.isFinite(baseAt) || !Number.isFinite(overrideAt) || overrideAt >= baseAt) {
                map.set(id, override)
              }
            }
            return [...map.values()]
          }
          const collectRemoteUnavailable = () => {
            const union = new Set()
            for (const paths of unavailableByHost.values()) for (const path of paths) union.add(path)
            return union
          }

          if (originalEnvGet) {
            let cachedBase = null
            let cachedSig = ''
            let cachedValue = null
            const patchedEnvGet = function getSnapshot() {
              const base = originalEnvGet.call(this) ?? []
              const remote = collectRemoteEnvironments()
              const sig = remote
                .map((env) =>
                  `${env.environmentId}|${env.updatedAt ?? ''}|${env.resources.map((r) => `${r.kind}:${r.path}`).join(',')}`,
                )
                .join('\n')
              if (cachedBase === base && cachedSig === sig) return cachedValue
              cachedBase = base
              cachedSig = sig
              cachedValue = remote.length === 0 ? base : [...base, ...remote]
              return cachedValue
            }
            core.installPatch(onDispose, ({ set }) => {
              set(envSource, 'getSnapshot', patchedEnvGet)
            })
          }

          if (originalUnavailableGet) {
            let cachedBase = null
            let cachedSig = ''
            let cachedValue = null
            const patchedUnavailableGet = function getSnapshot() {
              const base = originalUnavailableGet.call(this) ?? new Set()
              const remote = collectRemoteUnavailable()
              const sig = [...remote].sort().join('\u0000')
              if (cachedBase === base && cachedSig === sig) return cachedValue
              cachedBase = base
              cachedSig = sig
              if (remote.size === 0) {
                cachedValue = base
              } else {
                const merged = new Set(base)
                for (const path of remote) merged.add(path)
                cachedValue = merged
              }
              return cachedValue
            }
            const patchedUnavailableSub = function subscribe(listener) {
              const offBase = typeof originalUnavailableSub === 'function' ? originalUnavailableSub.call(this, listener) : () => {}
              const wrapped = () => {
                try {
                  listener()
                } catch (error) {
                  console.warn('[multihost] 文件夹可用性订阅者失败', error)
                }
              }
              unavailableListeners.add(wrapped)
              return () => {
                unavailableListeners.delete(wrapped)
                try {
                  offBase?.()
                } catch {
                  /* 忽略 */
                }
              }
            }
            core.installPatch(onDispose, ({ set }) => {
              set(unavailableSource, 'getSnapshot', patchedUnavailableGet)
              if (typeof originalUnavailableSub === 'function') set(unavailableSource, 'subscribe', patchedUnavailableSub)
            })
          }

          const localPaths = () => {
            const paths = new Set()
            try {
              const envs = originalEnvGet ? originalEnvGet.call(envSource) : []
              for (const env of Array.isArray(envs) ? envs : []) {
                for (const resource of Array.isArray(env?.resources) ? env.resources : []) {
                  const path = cleanPath(resource?.path)
                  if (path) paths.add(path)
                }
              }
            } catch {
              /* 忽略 */
            }
            try {
              const items = workspaces.list.getSnapshot?.()?.items ?? []
              for (const item of Array.isArray(items) ? items : []) {
                if (typeof item?.__multihostHostId === 'string') continue
                if (String(item?.workspaceId ?? '').startsWith('multihost:')) continue
                const path = cleanPath(item?.path)
                if (path) paths.add(path)
              }
            } catch {
              /* 忽略 */
            }
            return paths
          }
          const resolveFolderHost = (resources) => {
            const paths = resources.map((resource) => cleanPath(resource.path)).filter(Boolean)
            if (paths.length === 0) return null
            const locals = localPaths()
            if (paths.some((path) => locals.has(path))) return null
            const workspacesList = Array.isArray(federatedState?.workspaces) ? federatedState.workspaces : []
            for (const workspace of workspacesList) {
              const hostId = workspace?.__multihostHostId
              const env = workspace?.__multihostEnvironment
              if (typeof hostId !== 'string' || !hostId) continue
              const candidates = (Array.isArray(env?.resources) ? env.resources : [])
                .map((resource) => cleanPath(resource?.path))
                .filter(Boolean)
              if (paths.some((path) => candidates.includes(path))) return hostId
            }
            return null
          }
          /**
           * 当前编辑工作区对话框的宿主与文件夹。对话框打开时由 editProject
           * 写入；只有请求的文件夹属于该工作区时才按对话框宿主处理，避免把
           * 其他会话/本机的后台检查误投到远端。
           */
          const dialogFolderHost = (resources) => {
            const editHost = workspaceFlowContext?.editHost
            const editWorkspaceId = workspaceFlowContext?.editWorkspaceId
            if (typeof editHost !== 'string' || !editHost || editHost === 'local') return null
            if (typeof editWorkspaceId !== 'string' || !editWorkspaceId) return null
            const workspacesList = Array.isArray(federatedState?.workspaces) ? federatedState.workspaces : []
            const workspace = workspacesList.find((item) => item?.workspaceId === editWorkspaceId)
            if (!workspace) return null
            const resourcesInDialog = Array.isArray(workspace.__multihostEnvironment?.resources)
              ? workspace.__multihostEnvironment.resources
              : []
            const dialogPaths = new Set(
              resourcesInDialog.map((resource) => cleanPath(resource?.path)).filter(Boolean),
            )
            if (dialogPaths.size === 0) return null
            const requestPaths = resources.map((resource) => cleanPath(resource.path)).filter(Boolean)
            return requestPaths.some((path) => dialogPaths.has(path)) ? editHost : null
          }

          const patchedUpdateEnvironment = async function updateEnvironment(environmentId, resources) {
            const parsed = parseVirtualEnvironmentId(environmentId)
            if (!parsed) return originalUpdateEnvironment.call(this, environmentId, resources)
            try {
              const value = await remoteRpc(parsed.hostId, 'workspace/updateEnvironment', {
                request: { environmentId: parsed.rawId, resources: normalizeResources(resources) },
              })
              const view =
                environmentView(parsed.hostId, value?.environment)
                ?? environmentView(parsed.hostId, { environmentId: parsed.rawId, resources: normalizeResources(resources) })
              if (view) {
                environmentOverrides.set(view.environmentId, view)
                try {
                  workspaces.model?.invalidate?.()
                } catch {
                  /* 模型形状异常时等下一轮 /state */
                }
              }
              try {
                window.dispatchEvent(new CustomEvent('multihost:refresh'))
              } catch {
                /* 忽略 */
              }
              return view
            } catch (error) {
              throw asNamedRemoteError(error, 'WorkspaceCommandError', 'environment update')
            }
          }

          const patchedCheckResources = async function checkResources(resources) {
            const normalized = normalizeResources(resources)
            if (normalized.length === 0) return originalCheckResources.call(this, resources)
            const hostId = dialogFolderHost(normalized) ?? resolveFolderHost(normalized)
            if (!hostId) return originalCheckResources.call(this, resources)
            try {
              const value = await remoteRpc(hostId, 'workspace/checkResources', {
                request: { resources: normalized },
              })
              const gone = new Set(
                (Array.isArray(value?.unavailable) ? value.unavailable : [])
                  .map((resource) => (typeof resource?.path === 'string' ? resource.path : ''))
                  .filter(Boolean),
              )
              const set = unavailableByHost.get(hostId) ?? new Set()
              for (const resource of normalized) {
                if (gone.has(resource.path)) set.add(resource.path)
                else set.delete(resource.path)
              }
              if (set.size === 0) unavailableByHost.delete(hostId)
              else unavailableByHost.set(hostId, set)
              notifyUnavailable()
              return true
            } catch {
              return false
            }
          }

          core.installPatch(onDispose, ({ set }) => {
            set(workspaces, 'updateEnvironment', patchedUpdateEnvironment)
            set(workspaces, 'checkResources', patchedCheckResources)
            set(workspaces, '__multihostWorkspaceEnvPatched', true)
            onDispose(() => {
              environmentOverrides.clear()
              for (const paths of unavailableByHost.values()) paths.clear()
              unavailableByHost.clear()
              unavailableListeners.clear()
            })
          })
          console.info('[multihost] 工作区环境兼容补丁已装')
          return true
        }
        pollUntil(patchWorkspaceEnvironmentCompat, '工作区环境兼容补丁')

        /**
         * 侧边栏内容搜索：官方 `sessions.searchStream(request, signal)` 走本机
         * `remote.session.searchStream`，请求里没有 sessionId，无法按会话归属改投。
         * 这里把本机流与所有在线远端 Host 的同一流并发合并：
         *  - 远端 `matches` 的 sessionId 转回虚拟 ID（官方 `deriveSearchResults` 用
         *    `sessions.list` 的可见集合过滤，虚拟 ID 才能对上）；
         *  - 每个 Host 的 `seen` 只传它自己的裸 ID，`expanded/continuation` 原样透传；
         *  - 等所有来源结束再发一个聚合 `done`。
         * 任一来源失败都记为不完整；还有来源可用时保留已有结果并置
         * `complete:false`，全部失败才把错误抛给调用方。每个来源有独立超时与取消。
         */
        const patchRemoteSearch = () => {
          const sessions = serviceOf('sessions')
          if (!sessions || typeof sessions.searchStream !== 'function') return false
          if (sessions.__multihostSearchPatched) return true
          const originalSearch = sessions.searchStream
          const stateOf = () =>
            federationDeps?.stateFeed?.value
            ?? federationDeps?.stateFeed?.getSnapshot?.()
            ?? null
          const onlineHostIds = () => {
            const state = stateOf()
            const hosts = Array.isArray(state?.hosts) ? state.hosts : []
            return hosts
              .filter((host) => host && typeof host.hostId === 'string' && host.hostId && host.status === 'online' && host.enabled !== false)
              .sort((a, b) => (a.order ?? 0) - (b.order ?? 0))
              .map((host) => host.hostId)
          }
          const buildLocalRequest = (request) => {
            if (!Array.isArray(request?.seen)) return request
            const seen = request.seen.filter((id) => typeof id === 'string' && !id.startsWith('multihost:'))
            return { ...request, seen }
          }
          const searchSourceTimeoutMs = Number.isFinite(Number(deps.searchSourceTimeoutMs))
            && Number(deps.searchSourceTimeoutMs) > 0
            ? Number(deps.searchSourceTimeoutMs)
            : 30000
          const mergeStreams = (localSource, remoteSources, signal) => {
            const sources = [{ hostId: null, handle: null, ...localSource }, ...remoteSources]
            const queue = []
            const waiters = []
            let finished = 0
            let allDone = false
            let stopped = false
            let callerAborted = false
            let fatalError = null
            const push = (frame) => {
              if (stopped) return
              const waiter = waiters.shift()
              if (waiter) waiter.resolve({ value: frame, done: false })
              else queue.push(frame)
            }
            const finishAll = () => {
              allDone = true
              for (const waiter of waiters.splice(0)) waiter.resolve({ done: true, value: undefined })
            }
            const failAll = (error) => {
              fatalError = error
              allDone = true
              for (const waiter of waiters.splice(0)) waiter.reject(error)
            }
            const abortAll = () => {
              for (const source of sources) {
                try {
                  source.controller?.abort?.()
                } catch {
                  /* 忽略 */
                }
                try {
                  source.handle?.dispose?.()
                } catch {
                  /* 忽略 */
                }
              }
            }
            return (async function* merged() {
              const results = sources.map(() => ({
                available: false,
                complete: false,
                hasMore: false,
                progress: undefined,
                done: false,
                failed: false,
                error: null,
              }))
              if (signal?.aborted) {
                callerAborted = true
                return
              }
              const onAbort = () => {
                callerAborted = true
                abortAll()
                finishAll()
              }
              try {
                signal?.addEventListener?.('abort', onAbort, { once: true })
              } catch {
                /* 忽略 */
              }
              const finishSource = (index) => {
                finished += 1
                if (finished < sources.length) return
                if (stopped || callerAborted || allDone) {
                  finishAll()
                  return
                }
                const failures = results
                  .map((result, at) => (result.failed ? { error: result.error, at } : null))
                  .filter(Boolean)
                const anyAvailable = results.some((result) => result.available)
                if (failures.length > 0 && !anyAvailable) {
                  failAll(failures[0].error ?? new Error(tr('error.searchFailed')))
                  return
                }
                const complete = failures.length === 0 && results.every((result) => result.complete === true)
                const hasMore = results.some((result) => result.hasMore)
                let progress
                if (failures.length > 0) {
                  progress = { state: 'failed' }
                } else {
                  const incomplete = results.filter((result) => result.complete !== true)
                  if (incomplete.length > 0) {
                    const states = new Set(incomplete.map((result) => result.progress?.state ?? 'indexing'))
                    if (states.has('indexing')) progress = { state: 'indexing' }
                    else if (states.has('failed')) progress = { state: 'failed' }
                    else if (states.size === 1) progress = { state: [...states][0] }
                  }
                }
                push({
                  type: 'done',
                  hasMore,
                  available: anyAvailable,
                  complete,
                  ...(progress ? { progress } : {}),
                })
                finishAll()
              }
              for (let index = 0; index < sources.length; index += 1) {
                const source = sources[index]
                void (async () => {
                  let timer = null
                  try {
                    timer = setTimeout(() => {
                      if (results[index].done || results[index].failed || stopped || callerAborted) return
                      results[index] = {
                        ...results[index],
                        failed: true,
                        complete: false,
                        error: new Error(tr('error.searchTimeout')),
                      }
                      try {
                        source.controller?.abort?.()
                      } catch {
                        /* 忽略 */
                      }
                      try {
                        source.handle?.dispose?.()
                      } catch {
                        /* 忽略 */
                      }
                    }, searchSourceTimeoutMs)
                    for await (const frame of source.iterable) {
                      if (frame?.type === 'matches' && Array.isArray(frame.items)) {
                        const items = source.hostId
                          ? frame.items
                              .filter((item) => item && typeof item.sessionId === 'string' && item.sessionId)
                              .map((item) => ({
                                ...item,
                                sessionId: `multihost:${source.hostId}:sess:${item.sessionId}`,
                              }))
                          : frame.items
                        if (items.length > 0) push({ type: 'matches', items })
                      } else if (frame?.type === 'done') {
                        results[index] = {
                          available: frame.available === true,
                          complete: frame.complete === true,
                          hasMore: frame.hasMore === true,
                          progress: frame.progress,
                          done: true,
                          failed: false,
                          error: null,
                        }
                        break
                      }
                    }
                    if (!results[index].done && !results[index].failed && !stopped && !callerAborted) {
                      results[index] = {
                        ...results[index],
                        failed: true,
                        complete: false,
                        error: new Error(tr('error.searchIncomplete')),
                      }
                    }
                  } catch (error) {
                    if (!results[index].done && !results[index].failed && !stopped && !callerAborted) {
                      results[index] = {
                        ...results[index],
                        failed: true,
                        complete: false,
                        error: error instanceof Error ? error : new Error(String(error)),
                      }
                      const who = source.hostId ? `远端搜索流失败 ${source.hostId}` : '本机搜索流失败'
                      console.warn(`[multihost] ${who}: ${String(error?.message ?? error).slice(0, 160)}`)
                    }
                  } finally {
                    if (timer) clearTimeout(timer)
                    finishSource(index)
                  }
                })()
              }
              try {
                while (true) {
                  if (signal?.aborted) break
                  if (queue.length > 0) {
                    yield queue.shift()
                    continue
                  }
                  if (fatalError) throw fatalError
                  if (allDone) break
                  const next = await new Promise((resolve, reject) => waiters.push({ resolve, reject }))
                  if (next.done) break
                  yield next.value
                }
              } finally {
                stopped = true
                try {
                  signal?.removeEventListener?.('abort', onAbort)
                } catch {
                  /* 忽略 */
                }
                abortAll()
              }
            })()
          }
          const patchedSearch = function searchStream(request, signal) {
            const hosts = onlineHostIds()
            if (hosts.length === 0) return originalSearch.call(this, request, signal)
            const localRequest = buildLocalRequest(request ?? {})
            const localController = new AbortController()
            const local = {
              iterable: originalSearch.call(this, localRequest, localController.signal),
              controller: localController,
            }
            const remoteSources = []
            for (const hostId of hosts) {
              const seen = Array.isArray(request?.seen)
                ? request.seen
                    .filter((id) => typeof id === 'string' && id.startsWith(`multihost:${hostId}:sess:`))
                    .map((id) => {
                      try {
                        return rawSessionId(hostId, id)
                      } catch {
                        return null
                      }
                    })
                    .filter(Boolean)
                : undefined
              const remoteRequest = {
                query: request?.query,
                ...(request?.archived ? { archived: request.archived } : {}),
                ...(request?.expanded === true ? { expanded: true } : {}),
                ...(request?.continuation === true ? { continuation: true } : {}),
                ...(seen && seen.length > 0 ? { seen } : {}),
              }
              const controller = new AbortController()
              const handle = createRemoteSearchStream(hostId, remoteRequest, controller.signal)
              remoteSources.push({ hostId, iterable: handle, handle, controller })
            }
            return mergeStreams(local, remoteSources, signal)
          }
          core.installPatch(onDispose, ({ set }) => {
            set(sessions, 'searchStream', patchedSearch)
            set(sessions, '__multihostSearchPatched', true)
          })
          console.info('[multihost] 跨主机会话搜索已接管')
          return true
        }
        pollUntil(patchRemoteSearch, '跨主机会话搜索')

        pollUntil(patchRemoteNamespaceInvoker, '远端 namespace 拦截')
        // 可选 namespace（Office 转换、工作树、预览等）可能晚于核心就绪：
        // 核心 namespace 装齐后仍持续低频补装，晚挂载的 namespace 不会落回本机。
        let optionalRetryDisposed = false
        let optionalRetryTimer = null
        const scheduleOptionalRetry = () => {
          if (optionalRetryDisposed) return
          optionalRetryTimer = setTimeout(() => {
            timers?.delete(optionalRetryTimer)
            optionalRetryTimer = null
            if (optionalRetryDisposed) return
            try {
              patchRemoteNamespaceInvoker()
            } catch {
              /* 不阻塞 */
            }
            scheduleOptionalRetry()
          }, 5000)
          timers?.add(optionalRetryTimer)
        }
        scheduleOptionalRetry()
        onDispose(() => {
          optionalRetryDisposed = true
          if (optionalRetryTimer !== null) {
            clearTimeout(optionalRetryTimer)
            timers?.delete(optionalRetryTimer)
            optionalRetryTimer = null
          }
        })
      }
      installClientCompat.install = installClientCompat
      installClientCompat.installClientCompat = installClientCompat
      return installClientCompat
    }

    exports.createCompat = createCompat
    return module.exports
  },
})
