/**
 * dsh-multihost — 客户端兼容补丁 chunk（client.compat.js）。
 *
 * 持有并安装官方**未公开 service 形状**上的私有兼容补丁，全部来自
 * lib/client.js 原 `installClientCompat` 闭包（原文件行 5828-6793）：
 *  - 远端会话 `sidebarRight.openTab('browser', …)` 降级（loopback 地址复制+提示）；
 *  - 远端会话附件上传改投宿主半 `fileUploads/upload`；
 *  - `RemoteNamespaceService.invokeRemote` 按会话归属改投 `/hosts/<id>/rpc`，
 *    覆盖 models/catalog、office 拒绝、readBytes、终端/会话历史/任务/forge 流、
 *    session/events 旧 Host 翻译、各 unary 端点白名单与只读流占位实现。
 *
 * 本 chunk 没有顶层副作用：只定义工厂并返回 API。所有补丁在返回的
 * `installClientCompat()` 内安装，并沿传入的 `onDispose` / `timers` 归还清理。
 * 不持有跨块业务状态；federation/control/binding/core 的数据一律经 deps 读取。
 * 不注册 UI slot、不做 `/state` feed 或模型目录新鲜度接线（留在入口）。
 *
 * 工厂 API：
 *   createCompat(deps) -> installClientCompat
 *     - installClientCompat(): 安装全部兼容补丁（原 installClientCompat() 语义）
 *     - 返回值同时挂 .install / .installClientCompat 别名
 *
 * deps（扁平注入优先；也接受 deps.core / deps.federation / deps.bindings 聚合对象；
 * 未提供时尝试从 core 同名导出取用）：
 *   ctx                 插件根上下文（旧端点按主视图 Host 路由用 `ctx.get('sessions')`；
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
 *   wireAddress(hostId, value)
 *   fileToBase64(file)
 *   applyBytesAtPath(target, path, base64)
 *   getCatalogLoadHost() 返回当前 `catalogLoadHost`（官方模型目录 load() 期间的
 *                       目标 Host；由入口模型目录新鲜度接线提供，避免跨模块搬状态；
 *                       也接受函数形式的 catalogLoadHost 别名）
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
      const wireAddress = fn('wireAddress', missing('wireAddress'))
      const fileToBase64 = fn('fileToBase64', missing('fileToBase64'))
      const applyBytesAtPath = fn('applyBytesAtPath', missing('applyBytesAtPath'))
      const getCatalogLoadHost = fn(
        'getCatalogLoadHost',
        typeof deps.catalogLoadHost === 'function' ? deps.catalogLoadHost : () => null,
      )

      const installClientCompat = () => {
        /**
         * 远端会话里的文件引用改由「文档预览」直接打开。
         *
         * 旧版插件（dsh-peerbar 0.7.x）曾在这里拦截 `sidebarRight.openResource`：
         * 那时预览读的是本机文件库，拿远端路径去查会命中本机同名文件。现在
         * 文本/Markdown 走已代理的 `workspaceFiles/read`，二进制（`readBytes`）
         * 显式提示暂不支持且不会落到本机文件库，所以这里不再拦截。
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
              })
              return { ok: true, value }
            } catch (error) {
              return {
                ok: false,
                error: { code: error?.code ?? 'multihost/upload-failed', message: String(error?.message ?? error) },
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
          'workspaceFiles/list': (args) => ({ workspaceFileScopeId: args[0], path: args[1] }),
          'workspaceFiles/read': (args) => ({ workspaceFileScopeId: args[0], path: args[1], range: args[2] ?? {} }),
          'workspaceFiles/stat': (args) => ({ workspaceFileScopeId: args[0], path: args[1] }),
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
          // 后台任务终止：用户在任务列表里亲手点「终止」才会发出，语义与终端的
          // 关闭标签一致（显式动作，不是后台自动写入）。
          'job/kill': (args) => ({ request: args[0] ?? {} }),
          // 旧版模型目录端点；支持范围内的 Host 已改用 `models/catalog`，这里
          // 保留映射只为旧 Host/异常回退（宿主半会优先尝试新名）。
          'session/modelCatalog': () => ({}),
          // 会话投影：子代理目录（subagentCatalog）、plan 状态、todo 都在 values 里。
          // 远端会话没有本地投影，改投该会话所属 Host 的 session/projections。
          'session/projections': (args) => ({ request: args[0] ?? {} }),
          // 会话历史翻页：0.3.0 计划页签从 session/events 拿到 cursor 起点后，
          // 翻译与旧 Host 回退都经这里往前翻页（见 session/events 拦截处）。
          'session/page': (args) => ({ request: args[0] ?? {} }),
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
          const queue = []
          const waiters = []
          const pending = []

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
            try {
              socket?.close()
            } catch {
              /* 忽略 */
            }
            socket = null
            settleDone()
          }
          try {
            signal?.addEventListener?.('abort', dispose, { once: true })
          } catch {
            /* 忽略 */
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
         * 把宿主半一条单向 WS 桥包成官方 `RemoteStreamHandle` 形状。
         *
         * 会话历史（`/follow`）、后台任务（`/jobs`）、forge 面板（`/forge`）三条流
         * 的差异只有：桥路径与查询参数、上报的 `endpoint`、失败文案。队列、
         * 单消费者约束、`dispose` 收尾、`send` 抛错完全相同，集中在这里，
         * 避免三份实现各自漂移。
         *
         * @param {{ path: string, endpoint: string, failureMessage: string, failureCode: string, uplinkMessage: string }} spec
         */
        const createRemoteReadonlyStream = ({ path, endpoint, failureMessage, failureCode, uplinkMessage }) => {
          let socket = null
          let disposed = false
          let done = false
          let failure = null
          let consumed = false
          const queue = []
          const waiters = []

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
              try {
                socket = openBridgeSocket(path)
              } catch (error) {
                settleFailure(error)
              }
              if (socket) {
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

        /**
         * 会话历史流（`session/follow`）：把官方 `remote.follow()` 的异步迭代
         * 接到宿主半的 `/api/follow` 单向 WS 上（兼容旧 Host/旧调用方）。
         *
         * 0.3.0 的「计划」页签已改用 `session/events` 的 `cursor` 起点再经
         * `session/page` 翻页；旧调用方仍只取 opening snapshot（`{type:'snapshot',
         * records, hasMore, cursor}`），拿到即 break（会调 `return()` 关流）。
         * 这里给同形状的句柄即可，不需要重写计划卡片或页签。
         */
        const createRemoteFollowStream = (hostId, request) => {
          const address = request?.address ?? {}
          const query = new URLSearchParams({ hostId })
          if (address.kind === 'subagent') {
            query.set('parent', rawSessionId(hostId, String(address.parentSessionId ?? '')))
            query.set('child', rawSessionId(hostId, String(address.childSessionId ?? '')))
            query.set('mode', String(address.mode ?? ''))
          } else {
            query.set('sessionId', rawSessionId(hostId, String(address.sessionId ?? '')))
          }
          return createRemoteReadonlyStream({
            path: `${API}/follow?${query.toString()}`,
            endpoint: 'session/follow',
            failureMessage: tr('error.historyStream'),
            failureCode: 'multihost/follow-failed',
            uplinkMessage: tr('error.readOnlyStream', { endpoint: 'session/follow' }),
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
        const createRemoteJobStream = (hostId, endpoint, request) => {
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
        const createRemoteForgeStream = (hostId, sessionId) => {
          const query = new URLSearchParams({ hostId, sessionId: rawSessionId(hostId, sessionId) })
          return createRemoteReadonlyStream({
            path: `${API}/forge?${query.toString()}`,
            endpoint: 'forgePanel/follow',
            failureMessage: tr('error.forgeStream'),
            failureCode: 'multihost/forge-failed',
            uplinkMessage: tr('error.readOnlyStream', { endpoint: 'forgePanel/follow' }),
          })
        }
        // 模型目录旧端点（session/modelCatalog）在 args 里拿不到 sessionId，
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
            // 模型目录：官方 ModelCatalogDirectory 已改用 `models/catalog`，旧名
            // `session/modelCatalog` 不再提供；不拦这个 namespace 就会永远拿本机
            // 目录，远端会话里出现只装在本机的插件模型（如 workbuddy）。
            'models',
          ]
          // Office 转换的 namespace 随版本/部署变：旧名 `officeToPdf/*` 在
          // 0.2.2-alpha.3 改名为 `officeKit/*`（宿主升级指南的 `office-kit-package`
          // 条目）。两者都当可选：装在哪个拦哪个，缺一个不算「服务没就绪」，
          // 否则每页必打一条假告警。Office 转换与会话级扩展能力都可能因
          // profile 组合缺席；缺席时只失去对应功能，不应让核心 namespace 的
          // 补丁一直等「全部就位」。
          const OPTIONAL_NAMESPACES = [
            'officeToPdf',
            'officeKit',
            'goals',
            'actionCards',
            'subagents',
            'sessionFeedback',
            // forge 面板：环境卡片（分支 / 工作树 / 变更请求）。只在装了
            // dsh-experimental-client-ui-forge 的 profile 存在，缺了不影响核心。
            'forgePanel',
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
                // 旧模型目录端点无参数：按当前主视图会话的归属 host 路由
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

              // Office（Word/PPT）转换依赖本地转换器与本地路径，远端会话直接拒绝，
              // 避免静默拿本机同名文件去转。
              if (binding && (endpoint?.startsWith('officeToPdf/') || endpoint?.startsWith('officeKit/'))) {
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
                  path: args[1],
                  options: args[2] ?? {},
                }
                return remoteFetch(binding.hostId, `/hosts/${encodeURIComponent(binding.hostId)}/rpc`, {
                  method: 'POST',
                  body: JSON.stringify({ endpoint, args: wireAddress(binding.hostId, wire) }),
                })
                  .then((payload) => {
                    const value = payload?.value
                    for (const attachment of payload?.attachments ?? []) {
                      applyBytesAtPath(value, attachment.path, attachment.base64)
                    }
                    return { ok: true, value }
                  })
                  .catch((error) => ({
                    ok: false,
                    error: {
                      code: error?.code ?? 'multihost/binary-preview',
                      message: String(error?.message ?? error),
                    },
                  }))
              }

              // 终端双工流：交给 WS 代理（官方 attach/retain 的帧语义原样透传）。
              if (descriptor?.mode !== undefined && binding && endpoint && TERMINAL_STREAM_ENDPOINTS.has(endpoint)) {
                return createRemoteTerminalStream(endpoint, binding.hostId, sessionId, args?.[1], args?.[2])
              }

              // 会话历史流（兼容旧 Host/旧调用方）：旧调用方只取第一帧 snapshot 就
              // break，必须给真帧，否则旧页面停在「正在读取计划…」。0.3.0 计划页签
              // 已改走 session/events + session/page，不经过这里。
              if (descriptor?.mode !== undefined && binding && endpoint === 'session/follow') {
                return createRemoteFollowStream(binding.hostId, args?.[0] ?? {})
              }

              // forge 面板流：会话面板「环境」卡片（分支 / 工作树 / 变更请求）
              // 的数据源。远端会话必须代理，否则 ForgePanel 的 followOpened 拿不到
              // 第一帧，ConnectionRow 一直显示「状态已停止更新」。
              if (descriptor?.mode !== undefined && binding && endpoint === 'forgePanel/follow') {
                const forgeSessionId = typeof args?.[0] === 'string' ? args[0] : sessionId
                if (forgeSessionId) return createRemoteForgeStream(binding.hostId, forgeSessionId)
              }

              // 后台任务名册/输出：远端会话的任务不在本机 Host 上，官方 `ctx.jobs`
              // 读不到，会话面板的「后台任务」分栏就为空。改投远端的只读流。
              // `binding` 由上面的 sessionId 归属解析；`job/follow` 的 sessionId 可缺省，
              // 再从联邦行查一次归属。
              if (descriptor?.mode !== undefined && (endpoint === 'job/list' || endpoint === 'job/follow')) {
                const request = args?.[0] && typeof args[0] === 'object' ? args[0] : {}
                const ownerId = binding?.hostId
                  ?? getFederatedSession(typeof request?.sessionId === 'string' ? request.sessionId : '')?.__multihostHostId
                if (ownerId) return createRemoteJobStream(ownerId, endpoint, request)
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
                  const finish = () => {
                    for (const resolve of waiters.splice(0)) resolve({ done: true, value: undefined })
                  }
                  const push = (value) => {
                    if (disposed) return
                    const resolve = waiters.shift()
                    if (resolve) resolve({ done: false, value })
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
                    if (typeof EventSource === 'undefined') return
                    const scopeId = typeof args?.[0] === 'string' ? args[0] : null
                    const path = typeof args?.[1] === 'string' ? args[1] : ''
                    if (!scopeId) return
                    try {
                      const query =
                        `hostId=${encodeURIComponent(binding.hostId)}`
                        + `&sessionId=${encodeURIComponent(rawSessionId(binding.hostId, scopeId))}`
                        + `&path=${encodeURIComponent(path)}`
                      es = new EventSource(`${API}/watch?${query}`)
                    } catch {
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
                    es.addEventListener('error', () => {
                      closeSource()
                    })
                  }
                  return {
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
                          if (disposed) return Promise.resolve({ done: true, value: undefined })
                          // 第一条必须是 readiness 事件：官方 DirectoryNode 由它触发
                          // 首次 list（「正在读取…」卡死就是漏了这一条）。
                          if (!delivered) {
                            delivered = true
                            startStream()
                            return Promise.resolve({ done: false, value: { kind: 'ready' } })
                          }
                          if (queue.length > 0) return Promise.resolve({ done: false, value: queue.shift() })
                          return new Promise((resolve) => waiters.push(resolve))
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
                }
                return original.call(this, direct, scoped, callerCtx, args)
              }

              /**
               * 会话历史页的端点翻译：官方计划页签调 `remote.events({address})`
               * （`session/events`），再用返回的 `cursor` 作为后续翻页的截止点。
               * 旧 Host 只有 `session/page`：它**必带** `throughSeq`，返回的
               * `{records, hasMore}` 里**没有** `cursor`，计划页签缺了它就会报
               * 「无法读取计划」。所以这里补一次 `session/projections` 拿 asOfSeq，
               * 再用 page 读，最后把 `cursor` 补回去。
               *
               * 当前 Host 的 `session/page` 仍保留为 `session/events` 的弃用别名，且同样
               * 返回 `cursor`（`dsh-api-session-controller/lib/index.js`），所以这条翻译
               * 对新旧 Host 都成立。
               */
              if (binding && endpoint === 'session/events') {
                const request = args?.[0] && typeof args[0] === 'object' ? args[0] : {}
                const addressId = typeof request?.address?.sessionId === 'string' ? request.address.sessionId : null
                const askedCut = Number(request?.throughSeq)
                const translate = async () => {
                  // 在 projections 预读前先验证完整父子地址，不能等 page 才发现串机。
                  wireAddress(binding.hostId, request)
                  let throughSeq = Number.isFinite(askedCut) ? askedCut : null
                  if (throughSeq === null) {
                    const projections = await remoteRpc(binding.hostId, 'session/projections', {
                      request: { sessionId: addressId ?? sessionId },
                    })
                    const asOfSeq = Number(projections?.asOfSeq)
                    if (!Number.isFinite(asOfSeq)) throw new Error(tr('error.projectionSeq'))
                    throughSeq = asOfSeq
                  }
                  const page = await remoteRpc(binding.hostId, 'session/page', { request: { ...request, throughSeq } })
                  return {
                    ...page,
                    cursor: Number.isFinite(Number(page?.cursor)) ? Number(page.cursor) : throughSeq,
                  }
                }
                return translate()
                  .then((value) => ({ ok: true, value }))
                  .catch((error) => ({
                    ok: false,
                    error: { code: error?.code ?? 'multihost/rpc-failed', message: String(error?.message ?? error) },
                  }))
              }

              const wireBuilder = endpoint ? REMOTE_NS_ENDPOINTS[endpoint] : null
              if (binding && endpoint === 'models/catalog') {
                // 旧 Host 的端点兼容在宿主半做（先试 `models/catalog`，回退旧名
                // `session/modelCatalog` 并缓存），这里只发一个请求，避免浏览器
                // 控制台出现 404/502。
                return remoteRpc(binding.hostId, 'models/catalog', {})
                  .then((value) => ({ ok: true, value }))
                  .catch((error) => ({
                    ok: false,
                    error: { code: error?.code ?? 'multihost/rpc-failed', message: String(error?.message ?? error) },
                  }))
              }
              if (binding && wireBuilder && endpoint) {
                const wire = wireBuilder(args)
                return remoteRpc(binding.hostId, endpoint, wire)
                  .then((value) => ({ ok: true, value }))
                  .catch((error) => ({
                    ok: false,
                    error: { code: error?.code ?? 'multihost/rpc-failed', message: String(error?.message ?? error) },
                  }))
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
          // 全部就位才算成功：namespace 是逐个 mount 的，早到的先装上，
          // 缺的那些继续由外层轮询补齐（不再「装上两个就收工」）。
          return missing === 0 && patchedCount >= 3
        }
        pollUntil(patchRemoteNamespaceInvoker, '远端 namespace 拦截')
        // 可选 namespace（Office 转换）可能晚于核心就绪：核心一到就停止轮询，
        // 这里 5s 后静默补装一次，缺也不报警（部署没装 Office Kit 时根本没有
        // `officeKit` namespace）。
        const optionalRetry = setTimeout(() => {
          timers.delete(optionalRetry)
          try {
            patchRemoteNamespaceInvoker()
          } catch { /* 不阻塞 */ }
        }, 5000)
        timers.add(optionalRetry)
        onDispose(() => clearTimeout(optionalRetry))
      }
      installClientCompat.install = installClientCompat
      installClientCompat.installClientCompat = installClientCompat
      return installClientCompat
    }

    exports.createCompat = createCompat
    return module.exports
  },
})
