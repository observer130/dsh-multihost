/** 同源资源、VS Code 和时间线代理。入口负责安装、重试和逆序还原。 */
window.__ModuleLoader__.load({
  id: 'dsh-multihost',
  chunk: 'client.proxy.js',
  deps: ['./client.core.js'],
  factory(require) {
    const ASSET_PROXY_PATHS = new Set([
      '/api/changes.summary',
      '/api/changes.diff',
      '/api/changes.open',
      '/api/present.open',
    ])
    const OPEN_IN_APP_OPEN_ROUTE = '/open-in-app/open'
    const TIMELINE_CHANNEL = '/timeline'

    /**
     * 决定一次 Connection RPC 调用该走哪条路（纯函数，便于单测）。
     *
     * 时间线插件只发两种调用：
     *   - `/timeline` + `edit`：`payload.sessionId` 是远端会话时走宿主半转发；
     *     本机会话（没命中远端绑定）返回 null，交给原生实现。
     *   - `/timeline` + `locale`：本机照常更新，同时尽力广播给所有在线远端。
     * 其他通道、其他方法、畸形 payload 一律返回 null（不拦截）。
     *
     * @param {string} channel
     * @param {string} method
     * @param {*} payload
     * @param {{ hostOfSession?: (sessionId: string) => string | null | undefined, onlineHostIds?: string[] }} [env]
     * @returns {{ kind: 'edit', hostId: string } | { kind: 'locale', hostIds: string[] } | null}
     */
    function planTimelineCall(channel, method, payload, { hostOfSession, onlineHostIds } = {}) {
      if (channel !== TIMELINE_CHANNEL) return null
      if (method === 'edit') {
        if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return null
        const sessionId = payload.sessionId
        if (typeof sessionId !== 'string' || !sessionId) return null
        const hostId = typeof hostOfSession === 'function' ? hostOfSession(sessionId) : null
        return typeof hostId === 'string' && hostId ? { kind: 'edit', hostId } : null
      }
      if (method === 'locale') {
        const hostIds = Array.isArray(onlineHostIds)
          ? [...new Set(onlineHostIds.filter((id) => typeof id === 'string' && id))]
          : []
        return { kind: 'locale', hostIds }
      }
      return null
    }

    function createProxy({ core, federation, bindings }) {
      const { API, rawSessionId, wireAddress, remoteFetch, tr } = core
      const { federated, stateFeed } = federation
      const { remoteBindings } = bindings

      /**
       * 远端会话的交付物路由转发。
       *
       * 交付物与声明文件卡片用普通 `fetch` 读写**按会话寻址**的路由来画
       * 「已编辑 N 个文件」卡片、review 页签和声明文件打开入口：
       *
       *   GET  /api/changes.summary?sessionId=…&seq=…
       *   GET  /api/changes.diff?sessionId=…&seq=…&index=…
       *   GET  /api/changes.open?…     （列出 Host 可用的打开应用）
       *   POST /api/changes.open?…     （在 Host 桌面上打开该文件）
       *   GET  /api/present.open?…     （列出 Host 可用的打开应用）
       *   POST /api/present.open?…     （在 Host 桌面上打开声明文件）
       *
       * 摘要与对比只存在记录它的 Host 进程里（`ctx.workspaceChanges`），联邦视图里
       * 这些请求指向远端会话，本机路由只能 404 —— 卡片于是完全不出现。官方
       * `connection.fetch.register` 对同一路径会抛 `already registered`，插件覆盖不了，
       * 只能在 fetch 这一层改写：会话属于远端时改走宿主半 `/api/asset`，由宿主半
       * 带 cookie 去问 owning Host，再把远端的 status / body / content-type 原样回给浏览器。
       *
       * 改动面严格受限：只认这四个 pathname、只认本机 origin、只认 `federated.sessions`
       * 里带 `__multihostHostId` 的会话；其余请求一律原样交回原生 fetch。
       */

      /** 安装 fetch 改写；返回还原函数（已经装过则返回 null）。 */
      function installRemoteAssetProxy() {
        if (typeof window === 'undefined' || typeof window.fetch !== 'function') return null
        if (window.__multihostAssetProxy) return null
        const rawFetch = window.fetch
        const hostOf = (id) => federated.sessions.get(id)?.__multihostHostId
        const transport = async function multihostAssetFetch(input, init) {
          let url
          try {
            const raw = typeof input === 'string' ? input : input instanceof URL ? input.href : input?.url
            url = new URL(String(raw ?? ''), location.href)
          } catch {
            return rawFetch.call(window, input, init)
          }
          if (url.origin !== location.origin || !ASSET_PROXY_PATHS.has(url.pathname)) {
            return rawFetch.call(window, input, init)
          }
          const sessionId = url.searchParams.get('sessionId') ?? ''
          const hostId = sessionId ? hostOf(sessionId) : null
          if (!hostId) return rawFetch.call(window, input, init)
          url.searchParams.set('sessionId', rawSessionId(hostId, sessionId))
          const target = `${url.pathname}${url.search}`
          const proxied = `${API}/asset?hostId=${encodeURIComponent(hostId)}&path=${encodeURIComponent(target)}`
          // 官方调用形状是 `(string | URL, init)`：这几条路由的参数都在 query 里，
          // POST 打开动作也没有正文和自定义头，所以只转发 method/body/signal。
          // `Request` 输入目前官方不用；真遇到时 method/signal 仍按它取，body 无法
          // 安全重放，不转发。
          const request = typeof Request !== 'undefined' && input instanceof Request ? input : null
          const response = await rawFetch.call(window, proxied, {
            credentials: 'same-origin',
            method: init?.method ?? request?.method ?? 'GET',
            ...(init?.body === undefined ? {} : { body: init.body }),
            signal: init?.signal ?? request?.signal ?? undefined,
          })
          // 宿主半 `/api/asset` 已经把远端的 status / body / content-type 原样镜像回来
          // （204/205/304 也不带正文），浏览器侧直接透传即可；没有 `x-multihost-upstream`
          // 的响应是插件自己的错误信封（Host 不存在 / 白名单拒绝），官方同样按失败处理。
          //
          // 这里刻意不重建 Response：`new Response(body, { status: 204 })` 会抛
          // TypeError（null-body 状态码禁止带正文），官方 deliverables 的 try/catch
          // 会把它当成「打开失败」——远端其实已经打开，卡片却报错。
          return response
        }
        window.fetch = transport
        window.__multihostAssetProxy = transport
        return () => {
          if (window.__multihostAssetProxy !== transport) return
          if (window.fetch === transport) window.fetch = rawFetch
          delete window.__multihostAssetProxy
        }
      }

      /**
       * 官方 open-in-app 的远端 VS Code 项。
       *
       * 官方会话头部「…」→「在应用中打开」→ VS Code（以及会话菜单、文件页签里的
       * 同一入口）最终都发 `POST open-in-app/open { app, path }`，path 是会话
       * cwd。远端 cwd 不是本机路径，官方路由只会 404；这里只改写
       * `app === 'vscode'` 且 path 正好是**当前主视图远端会话** cwd 的那一条，
       * 交给宿主半打开 Remote-SSH URI。其他 app、本机会话、其他路径一律放行。
       */
      function installVscodeOpenProxy(ctx) {
        if (typeof window === 'undefined' || typeof window.fetch !== 'function') return null
        if (window.__multihostVscodeOpenProxy) return null
        const rawFetch = window.fetch
        const sessionsOf = () => (typeof ctx?.get === 'function' ? ctx.get('sessions') : ctx?.sessions)

        const activeRemote = (path) => {
          try {
            const byId = sessionsOf()?.list?.getSnapshot?.()?.byId ?? {}
            const retained = Object.values(byId).filter((row) => (row?.retainedBy?.mainView ?? 0) > 0)
            const row = retained.find((item) => item?.cwd === path)
            if (!row) return null
            const hostId =
              row.__multihostHostId
              ?? federated.sessions.get(row.id)?.__multihostHostId
              ?? remoteBindings.get(row.id)?.hostId
            return typeof hostId === 'string' && hostId ? { hostId, path: row.cwd } : null
          } catch {
            return null
          }
        }

        const transport = async function multihostVscodeOpenFetch(input, init) {
          let url
          try {
            const raw = typeof input === 'string' ? input : input instanceof URL ? input.href : input?.url
            url = new URL(String(raw ?? ''), location.href)
          } catch {
            return rawFetch.call(window, input, init)
          }
          if (url.origin !== location.origin || url.pathname !== OPEN_IN_APP_OPEN_ROUTE) {
            return rawFetch.call(window, input, init)
          }
          if (String(init?.method ?? '').toUpperCase() !== 'POST') {
            return rawFetch.call(window, input, init)
          }
          let body
          try {
            body = typeof init?.body === 'string' ? JSON.parse(init.body) : null
          } catch {
            return rawFetch.call(window, input, init)
          }
          if (!body || body.app !== 'vscode' || body.action !== undefined || typeof body.path !== 'string') {
            return rawFetch.call(window, input, init)
          }
          const target = activeRemote(body.path)
          if (!target) return rawFetch.call(window, input, init)

          const response = await rawFetch.call(window, `${API}/open-vscode`, {
            method: 'POST',
            headers: {
              'content-type': 'application/json',
              'x-dsh-multihost-action': 'open-vscode',
            },
            credentials: 'same-origin',
            body: JSON.stringify({ hostId: target.hostId, path: target.path }),
            signal: init?.signal ?? input?.signal ?? undefined,
          })
          if (!response.ok) {
            response
              .clone()
              .json()
              .then((payload) => {
                if (payload && typeof payload.code === 'string') {
                  console.warn(
                    `[multihost] 远端 VS Code 打开失败：${payload.code}${payload.message ? ` ${payload.message}` : ''}`,
                  )
                }
              })
              .catch(() => {})
            return response
          }
          return new Response(JSON.stringify({ ok: true }), {
            status: 200,
            headers: { 'content-type': 'application/json; charset=utf-8' },
          })
        }
        window.fetch = transport
        window.__multihostVscodeOpenProxy = transport
        return () => {
          if (window.__multihostVscodeOpenProxy !== transport) return
          if (window.fetch === transport) window.fetch = rawFetch
          delete window.__multihostVscodeOpenProxy
        }
      }

      /**
       * 时间线写通道的客户端代理：把远端会话的 `/timeline/edit` 改投宿主半，
       * 再把结果原样交回时间线客户端；`/timeline/locale` 先走本机，再 best-effort
       * 广播给在线远端。
       *
       * 时间线客户端（@deepseek-ai/dsh-timeline）直接调 `connection.rpc.call('/timeline',
       * 'edit'|'locale', payload, signal)`。这个命名通道只挂在各 Host 自身：不拦截时
       * 远端会话的编辑会发到本机 Host，时间线服务按 sessionId 查不到（not found），
       * 打开任务树/暂停继续/导入导出都会失败。读路径不需要它（走 session/control 投影）。
       *
       * 只替换 `connection.rpc.call` 这一个方法，其余通道原样交回原实现。
       *
       * @param {object} ctx 插件根上下文
       * @returns {(() => void) | null} 还原函数；未安装返回 null
       */
      function installTimelineProxy(ctx) {
        if (typeof window === 'undefined') return null
        if (window.__multihostTimelineProxy) return null
        const connection = typeof ctx?.get === 'function' ? ctx.get('connection') : ctx?.connection
        const rpc = connection?.rpc
        if (!rpc || typeof rpc.call !== 'function') return null
        const originalCall = rpc.call
        const hostOfSession = (sessionId) =>
          remoteBindings.get(sessionId)?.hostId
          ?? federated.sessions.get(sessionId)?.__multihostHostId
          ?? null
        const onlineHostIds = () =>
          (stateFeed.value?.hosts ?? []).map((host) => host?.hostId).filter((id) => typeof id === 'string' && id)

        /**
         * 宿主半返回 `{ok:true, result}` 或失败信封；这里统一折算成时间线客户端期待的
         * `{ok:true,value}` / `{ok:false,error:{code,message}}`。
         */
        const forwardTimeline = async (hostId, payload, signal) => {
          try {
            const response = await remoteFetch(hostId, `/hosts/${encodeURIComponent(hostId)}/timeline`, {
              method: 'POST',
              body: JSON.stringify({ ...payload, payload: wireAddress(hostId, payload.payload) }),
              signal,
            })
            if (response && response.ok === true && response.result && typeof response.result === 'object') {
              return response.result
            }
            return {
              ok: false,
              error: {
                code: typeof response?.code === 'string' && response.code ? response.code : 'multihost/timeline-failed',
                message: typeof response?.message === 'string' && response.message ? response.message.slice(0, 300) : tr('error.timeline'),
              },
            }
          } catch (error) {
            return {
              ok: false,
              error: {
                code: typeof error?.code === 'string' && error.code ? error.code : 'multihost/timeline-failed',
                message: String(error?.message ?? error ?? tr('error.timeline')).slice(0, 300),
              },
            }
          }
        }

        const call = function multihostTimelineCall(channel, method, payload, signal) {
          let plan = null
          try {
            plan = planTimelineCall(channel, method, payload, { hostOfSession, onlineHostIds: onlineHostIds() })
          } catch {
            plan = null
          }
          if (plan?.kind === 'edit') {
            return forwardTimeline(plan.hostId, { method, payload }, signal)
          }
          // locale 或本机/非时间线调用：先走原生路径；locale 额外把语言同步给在线远端
          // （时间线服务按 Host 缓存浏览器语言；失败不影响本机结果）。
          const local = originalCall.call(rpc, channel, method, payload, signal)
          if (plan?.kind === 'locale' && plan.hostIds.length > 0) {
            for (const hostId of plan.hostIds) {
              void forwardTimeline(hostId, { method, payload }, signal).catch(() => {})
            }
          }
          return local
        }
        rpc.call = call
        window.__multihostTimelineProxy = call
        return () => {
          if (window.__multihostTimelineProxy !== call) return
          if (rpc.call === call) rpc.call = originalCall
          delete window.__multihostTimelineProxy
        }
      }

      return { installRemoteAssetProxy, installVscodeOpenProxy, installTimelineProxy, planTimelineCall }
    }

    return { createProxy }
  },
})
