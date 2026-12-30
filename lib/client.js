/**
 * dsh-multihost — 客户端半协调器 / __ModuleLoader__ 入口。
 *
 * 业务实现分属同目录 chunk：
 *   client.core.js        共享身份/文案/传输/存储/字节基础
 *   client.federation.js  共享 /state feed、主机状态、联邦快照/投影、工作区分组
 *   client.control.js     阅读/完成状态、远端状态覆盖、控制桥与帧
 *   client.bindings.js    远端 binding、会话槽位、联邦写操作
 *   client.ui.js          样式、目录/工作区选择器与设置页
 *   client.proxy.js       资源、VS Code 与时间线代理
 *   client.compat.js      官方 service 形状的兼容补丁
 *
 * 这里只做 chunk 装配与生命周期接线：创建共享实例、注册 state processor、
 * 安装代理/slot/兼容补丁、启动/停止 feed 与控制桥，并保留入口级服务映射
 * （rename/archive/pin/fork/远端目录/工作区/callRemoteRpc）与模型目录新鲜度接线。
 *
 * 客户端半只做数据投影/替换：`conversation.hero.workspace`（工作区选择器）、
 * `settings.section`（远程主机登记 / 探活 / 令牌）及其图标、远端完成点，
 * 以及四个 `directoryFlow`。卡片上只给红/绿/黄状态点 +
 * 「在线/离线/需要令牌」徽标，不出现「凭据」字样。
 *
 * 侧栏**不注册** `sidebar.workspaces`：远端数据投影进官方 `workspaces.list` /
 * `sessions.list`，官方树原样渲染（契约以本机 `@deepseek-ai/*` 包为准）。
 *
 * 远端会话**不注册自己的 main 面板**：点行时合成 SessionBinding 注册进 ISessions，
 * 再调官方 `uiWorkspace.openSession(rawId)`；中栏、composer、模型座全部复用原生。
 *
 * 本机数据一律走 slot 传入的 `useWorkspaces` / `useSessions`，不另拉接口；
 * 远端数据走同源 `/dsh-multihost/api/*`。
 */

window.__ModuleLoader__.load({
  id: 'dsh-multihost',
  deps: [
    './client.core.js',
    './client.federation.js',
    './client.control.js',
    './client.bindings.js',
    './client.ui.js',
    './client.proxy.js',
    './client.compat.js',
  ],
  factory: (require) => {
    const module = { exports: {} }
    const exports = module.exports

    const { createCore, installPatch } = require('./client.core.js')
    const { createProxy } = require('./client.proxy.js')
    const { createFederation } = require('./client.federation.js')
    const { createControl } = require('./client.control.js')
    const { createBindings } = require('./client.bindings.js')
    const { createUi } = require('./client.ui.js')
    const { createCompat } = require('./client.compat.js')

    // 官方组件（Markdown、图标、按钮）与官方 CSS 类名；不可用时降级。
    const React = require('react')
    let primitives = null
    try {
      primitives = require('@deepseek-ai/dsh-client-ui-primitives')
    } catch (error) {
      console.warn('[multihost] primitives 不可用，正文回退纯文本', error)
    }

    // 共享基础实例：只创建一次，以 deps.core 传给所有 chunk。
    const core = createCore()

    // 与 core 的 lookupService 同语义：ctx.get(name) 优先，其次 ctx[name]。
    const lookUpService = (ctx, name) => {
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

    // federation ↔ bindings 互相回调（prune/notify），bindings 稍后创建，调用时动态解析。
    let bindings = null
    // 工作区编辑对话框的宿主上下文：bindings 打开对话框时写入，client.ui 的
    // 目录流与 client.compat 的文件夹检查读取；同一个对象，避免跨 chunk 复制状态。
    const workspaceFlowContext = { editHost: null, editWorkspaceId: null }
    const federation = createFederation({
      core,
      getService: lookUpService,
      getRemoteBinding: (id) => bindings?.getRemoteBinding(id),
      notifySessionList: (ctx) => bindings?.notifySessionList(ctx),
    })

    const controlDeps = { core, federation, React, primitives }
    const control = createControl(controlDeps)
    bindings = createBindings({ core, federation, control, workspaceFlowContext })
    // federation 与 bindings 在调用时动态读取；先建 control 再回填共享 deps。
    controlDeps.bindings = bindings

    // /state 成功后的共享处理器：先同步远端阅读状态，再刷新会话摘要。
    federation.addStateProcessor(control.syncRemoteReading)
    federation.addStateProcessor(bindings.syncRemoteSummaries)

    const ui = createUi({ core, federation, bindings, React, primitives })
    const proxy = createProxy({ core, federation, bindings })

    // 工厂共享单例：重复 apply 不能叠加同一组全局补丁。提前登记清理，
    // 同步安装抛错时也立即撤销，不依赖 Cordis 回收失败的上下文。
    let active = false
    function apply(ctx) {
      if (active) return
      active = true
      const disposers = federation.restores
      const timers = new Set()
      let disposed = false
      const dispose = () => {
        if (disposed) return
        disposed = true
        workspaceFlowContext.editHost = null
        workspaceFlowContext.editWorkspaceId = null
        for (const timer of timers) clearInterval(timer)
        timers.clear()
        for (const fn of disposers.splice(0).reverse()) {
          try {
            fn()
          } catch (error) {
            console.warn('[multihost] 卸载清理失败', error)
          }
        }
        for (const binding of [...bindings.remoteBindings.values()]) {
          try {
            binding.dispose?.()
          } catch (error) {
            console.warn('[multihost] 远端绑定释放失败', error)
          }
        }
        bindings.remoteBindings.clear()
        control.clearRemoteReading()
        active = false
      }
      try {
        ctx.effect(() => dispose, 'multihost: patches')
        install(ctx, timers, disposers)
      } catch (error) {
        dispose()
        throw error
      }
    }

    function install(ctx, timers, disposers) {
      console.info('[multihost] client build', core.BUILD)

      // 模型目录按「当前主视图 Host」取数：官方 ModelCatalogDirectory 调的是
      // `models/catalog`，它没有 sessionId。
      // `catalogLoadHost` 只在官方目录 load() 期间置位，避免设置页读本机模型
      // 配置时被误路由到远端。
      let catalogLoadHost = null
      const onDispose = (fn) => {
        if (typeof fn === 'function') disposers.push(fn)
      }
      /**
       * 服务可能晚于插件就绪：轮询直到 patch 成功，最多 15s。
       * 定时器登记在 timers 里，卸载时统一清掉，不把「等 service」的 interval
       * 留到页面生命周期之外。
       */
      const pollUntil = (patch, label) => {
        let done = false
        try {
          done = patch()
        } catch (error) {
          console.warn(`[multihost] ${label} 安装失败`, error)
        }
        if (done) return
        let tries = 0
        const timer = setInterval(() => {
          tries += 1
          let installed = false
          try {
            installed = patch()
          } catch (error) {
            console.warn(`[multihost] ${label} 安装失败`, error)
          }
          if (installed || tries >= 60) {
            clearInterval(timer)
            timers.delete(timer)
            if (!installed && tries >= 60) console.warn(`[multihost] ${label} 服务一直没就绪`)
          }
        }, 250)
        timers.add(timer)
      }

      // 样式：installStyles 自带 ctx.effect('multihost: styles') 与离线视觉清理，
      // 这里不再包一层 ctx.effect。
      ui.installStyles(ctx)

      // 主机行：离线时点它给提示，右键不弹工作区菜单（委托监听）。
      ctx.effect(() => federation.installHostRowDelegates(), 'multihost: host row delegates')

      // 官方交付物卡片 / review 页签按会话读本机路由；远端会话改走宿主半转发。
      // 两层 fetch 必须按安装的逆序释放，不能依赖宿主各 effect 的清理顺序。
      installPatch(onDispose, ({ defer }) => {
        const asset = proxy.installRemoteAssetProxy()
        if (asset) defer(asset)
        const vscode = proxy.installVscodeOpenProxy(ctx)
        if (vscode) defer(vscode)
      })

      // 时间线写通道（/timeline）：远端会话的编辑转发给会话所属 Host。
      // connection 服务可能晚于插件就绪（且只有启用时间线插件时才会被调用），
      // 用 pollUntil 等它出现；装上之后本机时间线/其他 RPC 通道完全不受影响。
      pollUntil(() => {
        const restore = proxy.installTimelineProxy(ctx)
        onDispose(restore)
        return Boolean(restore)
      }, 'timeline proxy')

      ctx.effect(() => ctx.locale.register(core.NS, { zh: core.zh, en: core.en }), 'multihost: dictionaries')
      try {
        core.setTranslate(ctx.locale.bind(core.NS))
      } catch {
        core.setTranslate((key) => core.zh[key] ?? core.en[key] ?? key)
      }

      const serviceOf = (name) => {
        try {
          if (typeof ctx.get === 'function') {
            const found = ctx.get(name)
            if (found) return found
          }
          return ctx[name] ?? null
        } catch {
          return null
        }
      }
      core.setServiceLookup(serviceOf)

      /**
       * 客户端私有兼容层。
       *
       * 这些 patch 依赖官方未公开的 store / service 形状，集中在这里，
       * 便于按 dsh 版本审计和整体卸载；apply 其余部分只做装配。
       */
      const installClientCompat = createCompat({
        core,
        federation,
        bindings,
        ctx,
        serviceOf,
        onDispose,
        pollUntil,
        timers,
        getCatalogLoadHost: () => catalogLoadHost,
        workspaceFlowContext,
      })
      installClientCompat()

      // 官方模型目录是页面级单例（dsh-client-ui-model-selection 的
      // ModelCatalogDirectory）：load() 一旦 ready 就不再请求 modelCatalog。
      // 单 Host 时没影响；联邦后同一份目录会被所有 Host 复用——切到另一台
      // 会话仍显示上一台的模型，远端改了模型配置（或重启后目录变了）也不会
      // 刷新，点旧条目就报 session/model-unavailable。这里在官方 load() 前按
      // 「当前主视图 Host + 新鲜度」作废目录，让它重新走一次
      // remote.models.catalog()（路由见上面的 namespace 拦截；端点回退在宿主半完成）。
      const CATALOG_TTL_MS = 10_000
      let catalogOwner = { host: null, at: 0 }
      const installModelCatalogFreshness = () => {
        const modelDirectories = serviceOf('modelDirectories')
        const catalog = modelDirectories?.catalog
        if (!catalog || typeof catalog.load !== 'function' || typeof catalog.invalidate !== 'function') return false
        if (catalog.__multihostHostScoped) return true
        const originalLoad = catalog.load
        const originalInvalidate = catalog.invalidate
        const patched = function load(...args) {
          // sessions 可能晚于 modelDirectories 就绪，每次现取，别把 null 固化。
          const host = serviceOf('sessions')?.__multihostActiveHost ?? null
          if (catalogOwner.host !== host || Date.now() - catalogOwner.at >= CATALOG_TTL_MS) {
            try {
              originalInvalidate.call(this)
            } catch { /* 官方目录形状变了：按原实现走，最坏退化成未接管 */ }
            catalogOwner = { host, at: Date.now() }
          }
          // 官方 load() 内部同步调 `remote.models.catalog()`；只在这段时间把
          // catalog 请求指向主视图 Host，设置页的同一端点仍读本机。
          const previous = catalogLoadHost
          catalogLoadHost = host
          try {
            return originalLoad.apply(this, args)
          } finally {
            catalogLoadHost = previous
          }
        }
        return installPatch(onDispose, ({ set, defer }) => {
          set(catalog, 'load', patched)
          set(catalog, '__multihostHostScoped', true)
          defer(() => { catalogOwner = { host: null, at: 0 } })
        })
      }
      pollUntil(installModelCatalogFreshness, '模型目录按 Host 刷新')

      // 联邦模式：官方 store 的读路径补丁 + 单一 /state 轮询。
      // 官方侧栏不会挂载 usePeerState，因此由这里的共享 feed 统一拉取；
      // 组件/控制流只订阅，不再各起 interval。
      const stopStateFeed = federation.startStateFeed()
      onDispose(stopStateFeed)
      pollUntil(() => federation.installFederatedWorkspaces(ctx), '官方工作区快照')
      pollUntil(() => {
        const sessions = bindings.installRemoteSessions(ctx)
        onDispose(sessions?.__multihostRestore)
        return Boolean(sessions)
      }, 'ISessions 联邦补丁')
      pollUntil(() => bindings.installRemoteConversationUiFilter(ctx, onDispose), '远端会话原生 UI 过滤')
      pollUntil(() => control.installRemoteStatusOverlay(ctx, onDispose), '远端会话状态表')
      control.installRemoteCompletionSlot(ctx)

      // 官方在渲染后会按当前工作区清掉过期的折叠键，所以等一拍再写；
      // 同一轮里的多次刷新只保留最后一次，避免连写。
      let collapseTimer = null
      // 只有当前会话/分组形态变化时才“补展开”一次；否则会每 5s 覆盖用户手动收起。
      let lastKeepKey = ''
      let lastShapeKey = ''
      const scheduleAutoCollapse = () => {
        if (collapseTimer !== null) clearTimeout(collapseTimer)
        collapseTimer = setTimeout(() => {
          collapseTimer = null
          const uiWorkspace = serviceOf('uiWorkspace')
          const current = uiWorkspace?.selection?.getSnapshot?.()?.sessionId
          const keep = federation.keepGroupsForCurrent(federation.federated.workspaces, current)
          const keepKey = [...keep].sort().join('\n')
          const shapeKey = federation.federated.workspaces.map((workspace) => workspace.workspaceId).filter(Boolean).join('\n')
          const expandKeep = keepKey !== lastKeepKey || shapeKey !== lastShapeKey
          lastKeepKey = keepKey
          lastShapeKey = shapeKey
          federation.collapseRemoteGroups(
            uiWorkspace,
            serviceOf('workspaces'),
            federation.federated.workspaces.map((workspace) => workspace.workspaceId),
            false,
            keep,
            expandKeep,
          )
        }, 250)
      }
      onDispose(() => {
        if (collapseTimer !== null) clearTimeout(collapseTimer)
      })
      const stopFederatedState = federation.subscribeStateFeed((state, error) => {
        if (!state || error) return
        federation.syncFederation(ctx, state)
        scheduleAutoCollapse()
      })
      onDispose(stopFederatedState)

      // 主机分组依赖官方「分组方式 = 按工作区树」：开关打开时确保树模式；
      // 用户在视图选项里切走时把开关写回关，投影立刻退回平铺（真实路径）。
      pollUntil(() => {
        const view = serviceOf('uiWorkspace')?.view
        if (typeof view?.setGroupBy !== 'function') return false
        if (!view.__multihostHostGroupHook) {
          const original = view.setGroupBy
          const patched = function setGroupBy(mode, ...rest) {
            if (mode === 'workspace-tree') {
              const wasEnabled = federation.readHostGroupsEnabled()
              federation.writeHostGroupsEnabled(true)
              // 从平铺切回来时投影要立刻重建，否则最多要等下一轮 5s 探活。
              if (!wasEnabled) window.dispatchEvent(new CustomEvent('multihost:refresh'))
            } else if (federation.readHostGroupsEnabled()) {
              federation.writeHostGroupsEnabled(false)
              window.dispatchEvent(new CustomEvent('multihost:refresh'))
            }
            return original.call(this, mode, ...rest)
          }
          installPatch(onDispose, ({ set }) => {
            set(view, 'setGroupBy', patched)
            set(view, '__multihostHostGroupHook', true)
          })
        }
        if (federation.readHostGroupsEnabled()) view.setGroupBy('workspace-tree')
        return true
      }, '主机分组视图模式')

      // 原生写操作一律走官方服务，不自己维护一份状态
      const callOn = (service, method, ...args) => {
        const target = serviceOf(service)
        if (!target?.[method]) {
          console.warn(`[multihost] ${service}.${method} 不可用`)
          return undefined
        }
        return target[method](...args)
      }

      // 远端写操作统一走 /hosts/<id>/rpc 白名单代理
      /**
       * 远端写操作后同步状态。
       *
       * 验收反馈：「改标题 / 归档 / 删工作区点了要等 5s 以上」。根因是 `/state`
       * 的内容来自 5s 一轮的探活快照，重拉拿到的还是旧数据。
       *
       * 现在宿主半在 RPC 成功后已就地回写快照（peers.applyLocalEcho），所以这里
       * 只需要立刻重拉 `/state`；探活丢到后台做（把归档集合等基线信息对齐，
       * 不阻塞用户看到结果）。
       */
      const syncHostStateAfterWrite = (hostId) => {
        window.dispatchEvent(new CustomEvent('multihost:refresh'))
        // 必须带 body：请求封装只会给「有 body」的请求加 content-type 与
        // x-dsh-multihost-action，缺了会被 guard 判 415
        void core.remoteFetch(hostId, `/hosts/${encodeURIComponent(hostId)}/probe`, {
          method: 'POST',
          body: '{}',
        }).catch(() => {})
      }

      // 只读端点不该触发写后同步（浏览目录时每点一次都探活太重）
      // —— 常量在 core（绑定里的 rpc 也要用）

      const callRemoteRpc = async (hostId, endpoint, args) => {
        const value = await core.remoteRpc(hostId, endpoint, args)
        if (!core.REMOTE_READ_ENDPOINTS.has(endpoint) && !core.REMOTE_QUIET_ENDPOINTS.has(endpoint)) {
          syncHostStateAfterWrite(hostId)
        }
        return value
      }

      // 联邦模式下官方侧栏的菜单/新建/拖拽都会落到本机服务上，必须在它们
      // 拿到远端 id 时改投——否则会拿远端 cwd 在本机建会话、把远端 sessionId
      // 写进本机归档集合。服务可能晚于插件就绪，所以继续用 pollUntil。
      pollUntil(() => bindings.installFederatedActions(ctx, callRemoteRpc), '联邦写操作代理')
      const stopControl = control.startControlBridge(ctx)
      onDispose(stopControl)

      const services = {
        // 官方 ISessions 没有 list-service 级的 rename；正确入口是
        // `binding(id).session.rename(title)`（ui-workspace 也走
        // `sessions.using(...)` 拿引用后调它）。用 `using` 还能保证引用在
        // 异步改名期间保持有效。
        renameSession: async (sessionId, title) => {
          const sessions = serviceOf('sessions')
          if (typeof sessions?.using === 'function') {
            return sessions.using(sessionId, { source: 'workspaceOperation' }, (reference) =>
              reference.binding.session.rename(title),
            )
          }
          const binding = sessions?.binding?.(sessionId)
          if (binding?.session?.rename) return binding.session.rename(title)
          throw new Error(core.tr('error.rename'))
        },
        renameWorkspace: (workspaceId, title) => callOn('workspaces', 'rename', workspaceId, title),
        deleteWorkspace: (workspaceId) => callOn('workspaces', 'delete', workspaceId),
        archiveSession: (sessionId) => callOn('workspaces', 'archiveSession', sessionId),
        unarchiveSession: (sessionId) => callOn('workspaces', 'unarchiveSession', sessionId),
        pinSession: (sessionId) => callOn('workspaces', 'pinSession', sessionId),
        unpinSession: (sessionId) => callOn('workspaces', 'unpinSession', sessionId),
        // 拖拽排序：本机与远端是同一组语义（workspace/insertBefore、insertSessionBefore）
        insertBefore: (workspaceId, beforeWorkspaceId) =>
          callOn('workspaces', 'insertBefore', workspaceId, beforeWorkspaceId),
        insertSessionBefore: (workspaceId, sessionId, beforeSessionId) =>
          callOn('workspaces', 'insertSessionBefore', workspaceId, sessionId, beforeSessionId),
        insertRemoteWorkspaceBefore: (hostId, workspaceId, beforeWorkspaceId) =>
          callRemoteRpc(hostId, 'workspace/insertBefore', { request: { workspaceId, beforeWorkspaceId } }),
        insertRemoteSessionBefore: (hostId, workspaceId, sessionId, beforeSessionId) =>
          callRemoteRpc(hostId, 'workspace/insertSessionBefore', {
            request: { workspaceId, sessionId, beforeSessionId },
          }),
        // 官方 fork 在 ISessions 上；uiWorkspace.forkSession 只是它的一层 UI 包装
        // （带标题递增与 onCreated），直接调前者更稳定。
        forkSession: (sessionId) =>
          serviceOf('sessions')?.fork({ sessionId, increaseTitle: true, allowMigration: false }),
        copySessionId: async (sessionId) => {
          await navigator.clipboard.writeText(sessionId)
        },
        renameRemoteSession: (hostId, sessionId, title) =>
          core.request(`/hosts/${encodeURIComponent(hostId)}/sessions/${encodeURIComponent(core.rawSessionId(hostId, sessionId))}/rename`, {
            method: 'POST',
            body: JSON.stringify({ title }),
          }),
        // 远端会话管理：置顶/取消置顶/归档/取消归档/分支。
        pinRemoteSession: (hostId, sessionId) =>
          callRemoteRpc(hostId, 'workspace/pinSession', { request: { sessionId } }),
        unpinRemoteSession: (hostId, sessionId) =>
          callRemoteRpc(hostId, 'workspace/unpinSession', { request: { sessionId } }),
        archiveRemoteSession: (hostId, sessionId) =>
          callRemoteRpc(hostId, 'workspace/archiveSession', { request: { sessionId, stopActivity: true } }),
        unarchiveRemoteSession: (hostId, sessionId) =>
          callRemoteRpc(hostId, 'workspace/unarchiveSession', { request: { sessionId } }),
        forkRemoteSession: (hostId, sessionId) =>
          callRemoteRpc(hostId, 'session/fork', { request: { sessionId } }),
        // 远端工作区与目录：改名/删除/新建会话、目录浏览/新建工作区。
        renameRemoteWorkspace: (hostId, workspaceId, title) =>
          callRemoteRpc(hostId, 'workspace/rename', { request: { workspaceId, title } }),
        deleteRemoteWorkspace: (hostId, workspaceId) =>
          callRemoteRpc(hostId, 'workspace/delete', { request: { workspaceId } }),
        createRemoteSession: (hostId, workspaceId) =>
          callRemoteRpc(hostId, 'session/create', { request: { workspaceId } }),
        // 目录浏览：本机走官方 uiWorkspace，远端走只读 directoryPicker/list
        listLocalDir: (path) => {
          const uiWorkspace = serviceOf('uiWorkspace')
          if (!uiWorkspace?.listDirectory) throw new Error(core.tr('error.localDirectory'))
          return uiWorkspace.listDirectory(path)
        },
        listRemoteDir: (hostId, path) =>
          callRemoteRpc(hostId, 'directoryPicker/list', path ? { path } : {}),
        // 桌面端合成的 picker 是 native 能力（没有 list）：直接弹系统目录对话框
        pickLocalDir: async () => {
          const desktop = globalThis.__DSH_DIRECTORY_PICKER__
          if (desktop?.pick) return desktop.pick()
          const uiWorkspace = serviceOf('uiWorkspace')
          if (!uiWorkspace?.pickDirectory) throw new Error(core.tr('error.localPicker'))
          return uiWorkspace.pickDirectory()
        },
        // 官方 `createWorkspace` 契约：入参是 `{ path }`（ui-workspace 的
        // WorkspacePickFlow 就按这个形状调）。这里再包一层 `{ path }` 会把
        // 路径变成 `{path:{path:…}}`，远端回 `wire field "request" failed
        // boundary validation`——新会话下拉里「添加工作区」就是这么坏的。
        createLocalWorkspace: (input) => callOn('workspaces', 'create', input),
        // 工作区编辑对话框「添加文件夹」目录流按最近检查的主机选目录。
        workspaceFlowContext,
        createRemoteWorkspace: (hostId, path) =>
          callRemoteRpc(hostId, 'workspace/create', { request: { path } }),
      }

      // 0/0b/2) 官方座位注册：目录流 → 工作区选择器 → 设置分区 → 设置图标。
      // 顺序、try/catch 与 console 前缀日志在 client.ui.js 内保持原样。
      ui.registerSlots(ctx, services)

      console.info('[multihost] client applied', {
        uiWorkspace: Boolean(serviceOf('uiWorkspace')),
        layout: Boolean(serviceOf('layout')),
        sessions: Boolean(serviceOf('sessions')),
        workspaces: Boolean(serviceOf('workspaces')),
      })
    }

    exports.apply = apply
    exports.inject = ['slots', 'locale']
    // 仅测试环境暴露纯函数；正常 bundle 加载时 globalThis.__MULTIHOST_TEST__ 不存在。
    if (globalThis.__MULTIHOST_TEST__) {
      exports.__multihostTest = {
        federationSnapshot: federation.federationSnapshot,
        wireAddress: core.wireAddress,
        applyControlFrame: control.applyControlFrame,
        federatedProjections: control.federatedProjections,
        buildListSetPayload: bindings.testHelpers.buildListSetPayload,
        pruneStaleBindings: federation.pruneStaleBindings,
        keepGroupsForCurrent: federation.keepGroupsForCurrent,
        retryDelayFor: control.retryDelayFor,
        admittedQueueRequestIds: control.admittedQueueRequestIds,
        lastTurnLifecycle: control.lastTurnLifecycle,
        hasWaitingQueue: control.hasWaitingQueue,
        mergeSummaryPatch: control.mergeSummaryPatch,
        sameIdSet: federation.sameIdSet,
        sameFederation: federation.sameFederation,
        remotePendingKindOf: control.remotePendingKindOf,
        mergeRemoteStatusEntries: control.mergeRemoteStatusEntries,
        applyRemoteStatusFrame: control.applyRemoteStatusFrame,
        remoteStatusRecord: control.remoteStatusRecord,
        remoteStatusByHostSnapshot: control.remoteStatusByHostSnapshot,
        shouldRetryWithoutAgentPreset: bindings.testHelpers.shouldRetryWithoutAgentPreset,
        asWorkspaceArchiveError: bindings.testHelpers.asWorkspaceArchiveError,
        findReusableBlank: bindings.testHelpers.findReusableBlank,
        applyBytesAtPath: bindings.testHelpers.applyBytesAtPath,
        groupWorkspacePicks: ui.groupWorkspacePicks,
        notifySessionList: bindings.testHelpers.notifySessionList,
        createRemoteBinding: bindings.testHelpers.createRemoteBinding,
        attachmentRequest: bindings.testHelpers.attachmentRequest,
        filterRemoteSessionSlotEntries: bindings.testHelpers.filterRemoteSessionSlotEntries,
        planTimelineCall: proxy.planTimelineCall,
        startStateFeed: federation.startStateFeed,
        startControlBridge: control.startControlBridge,
      }
    }
    return module.exports
  },
})
