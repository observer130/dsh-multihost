/**
 * dsh-multihost — 客户端 UI 层 chunk：样式、目录/工作区选择器、设置页、
 * 官方 slot 注册，以及本机 fetch / Connection RPC 的远端代理。
 *
 * 只由入口以工厂方式装配；模块加载时不产生任何 DOM/监听器/定时器/请求副作用。
 *
 * 用法：
 *   const { createUi } = require('./client.ui.js')
 *   const ui = createUi({ core, federation, bindings, primitives, ... })
 *
 * 依赖（createUi(deps = {})；可扁平传入，也接受 deps.core / deps.federation /
 * deps.bindings 聚合对象；同名扁平项优先）：
 *   React / primitives                  可选；缺省时在 createUi 内 require('react') 与
 *                                       baseline external `@deepseek-ai/dsh-client-ui-primitives`
 *                                       （primitives 失败时降级为纯文本）
 *   tr(key, params?)                    客户端文案；缺省回退 key
 *   request(path, options?)             宿主路由请求（设置页 `/hosts` 增删改/探活/open-web）
 *   remoteFetch(hostId, path, options?) 远端 RPC 代理（时间线写转发）
 *   refreshStateFeed({ force }?)        settings.reload（deps.federation 亦提供）
 *   usePeerState()                      控制器（WorkspaceAddDialog/设置页）
 *   showNotice(message)                 浮层提示（deps.federation 亦提供）
 *   rawSessionId(hostId, id)            虚拟会话 id → 裸 id（资源代理）
 *   wireAddress(hostId, value)          协议地址字段 → 裸 id（时间线转发）
 *   readHostGroupsEnabled()             工作区分组开关（选择器；deps.federation 亦提供）
 *   isHostRootView(view)                合成 hostroot 行判断（deps.federation 亦提供）
 *   hostStatus (Map) 或 getHostStatus() 主机状态；也接受 deps.federation.hostStatus
 *   federated (对象) 或 getFederated()  联邦快照只读对象（sessions）；也接受
 *                                       deps.federation.federated
 *   stateFeed (对象) 或 getStateFeed()  /state feed（读 value.hosts）；也接受
 *                                       deps.federation.stateFeed
 *   remoteBindings (Map) / getRemoteBinding(id) / deps.bindings.*：远端 binding 归属
 *   resetOfflineHosts()                 可选；installStyles 卸载时默认清理离线主机样式
 *                                       （deps.federation.resetOfflineHosts）
 *   services 或 getServices()           槽位注册所需服务集合；也可由 register* 第二参传入：
 *                                       listLocalDir, listRemoteDir, pickLocalDir,
 *                                       createLocalWorkspace, createRemoteWorkspace
 *   ctx                                 由 install* / register* 调用时显式传入
 *
 * 返回 API：
 *   组件：GroupedWorkspacePicker, WorkspaceAddDialog, PeersSection, HostCard,
 *         AddHostDialog, createOfficialDirectoryFlow(services), OfficialDirectoryFlow
 *   辅助：statusColor(status), statusLabel(status), groupWorkspacePicks(items, grouped),
 *         usePeerStateForSettings(), hostNameOf(hostId), planTimelineCall(...),
 *         injectStyles(), installStyles(ctx, { onCleanup }?)
 *   代理安装（返回还原函数或 null）：installRemoteAssetProxy(),
 *         installVscodeOpenProxy(ctx), installTimelineProxy(ctx)
 *   槽位注册（注册/disposer 返回值；内部逐条保留原 try/catch 与日志）：
 *         registerDirectoryFlows(ctx, services), registerWorkspacePicker(ctx, services),
 *         registerSettingsSection(ctx), registerSettingsIcon(ctx),
 *         registerSlots(ctx, services)（按原顺序注册全部）
 *   常量：NS, API, STYLE_ID, OFFLINE_STYLE_ID, PICKER_ADD_WORKSPACE, EMPTY_HOST_FORM,
 *         styles, CSS, ASSET_PROXY_PATHS, OPEN_IN_APP_OPEN_ROUTE, TIMELINE_CHANNEL
 *
 * 时间线代理的安装由入口按原 `pollUntil(..., 'timeline proxy')` 调度；本 chunk 不建定时器。
 */
window.__ModuleLoader__.load({
  id: 'dsh-multihost',
  chunk: 'client.ui.js',
  deps: ['./client.core.js'],
  factory(require) {
    const module = { exports: {} }
    const exports = module.exports
    const core = require('./client.core.js')

    const NS = 'dsh-multihost'
    const API = '/dsh-multihost/api'
    const STYLE_ID = 'dsh-multihost-style'
    /** 离线主机行的动态样式表 id（由 federation 的 applyOfflineHosts 生成）。 */
    const OFFLINE_STYLE_ID = 'dshp-host-offline'
    const PICKER_ADD_WORKSPACE = '::add-workspace'
    const ASSET_PROXY_PATHS = new Set(['/api/changes.summary', '/api/changes.diff', '/api/changes.open'])
    const OPEN_IN_APP_OPEN_ROUTE = '/open-in-app/open'
    const TIMELINE_CHANNEL = '/timeline'
    const EMPTY_HOST_FORM = { name: '', origin: '', token: '', allowSelfSigned: false }

    /**
     * 设置页里只剩下目录选择器复用的两个内联样式；其余外观全走注入的
     * `dshp-set-*` / `dshp-host-*` 类名，跟着 `--dsw-*` token 走浅色/深色主题。
     */
    const styles = {
      smallButton: { font: 'inherit', fontSize: 12, lineHeight: 1.4, color: 'inherit', background: 'transparent', border: '1px solid rgba(128,128,128,0.32)', borderRadius: 6, padding: '3px 9px', cursor: 'pointer', whiteSpace: 'nowrap', flex: '0 0 auto' },
      muted: { opacity: 0.55, fontSize: 11 },
    }

    const CSS = `
.dshp-completion-dot { display:inline-flex; align-items:center; justify-content:center; width:16px; height:16px; flex:none; }
.dshp-btn { font:inherit; font-size:12px; line-height:1.4; color:var(--dsw-alias-label-secondary, inherit); background:transparent; border:.5px solid var(--dsw-alias-border-l4, rgba(128,128,128,.32)); border-radius:var(--dsw-radius-sm, 6px); height:24px; padding:0 10px; display:inline-flex; align-items:center; justify-content:center; cursor:pointer; white-space:nowrap; }
.dshp-btn:hover { background:var(--dsw-alias-interactive-bg-hover, rgba(128,128,128,.1)); }
.dshp-btn:disabled { opacity:.5; cursor:default; }
.dshp-btn:disabled:hover { background:transparent; }
.dshp-btn-primary, .dshp-btn-primary:hover { color:#fff; background:var(--dsw-alias-state-business-primary, #2f81f7); border-color:var(--dsw-alias-state-business-primary, #2f81f7); }
.dshp-btn-primary:hover:not(:disabled) { filter:brightness(1.06); }
.dshp-btn-danger { color:var(--dsw-alias-state-error-primary, #cf222e); border-color:color-mix(in srgb, var(--dsw-alias-state-error-primary, #cf222e) 45%, transparent); }
.dshp-btn-danger:hover:not(:disabled) { background:color-mix(in srgb, var(--dsw-alias-state-error-primary, #cf222e) 10%, transparent); }
.dshp-btnArmed, .dshp-btnArmed:hover:not(:disabled) { background:color-mix(in srgb, var(--dsw-alias-state-error-primary, #cf222e) 14%, transparent); }
/* ------------------------------------------------------------------
 * 自绘图标（mask + currentColor，跟着主题色走）：
 *   --dshp-icon-cloud   = 云（远端主机 / 设置里的「远程主机」）
 *   --dshp-icon-cloud-off = 云 + 斜杠（远端主机离线）
 *   --dshp-icon-display = 显示器（本机）
 * 官方图标都是硬编码的 react 组件，插件只能替换 svg 或挂伪元素。
 * ------------------------------------------------------------------ */
:root {
  --dshp-icon-cloud: url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='none' stroke='%23000' stroke-width='2.1' stroke-linecap='round' stroke-linejoin='round'%3E%3Cpath d='M17.5 19H9a7 7 0 1 1 6.71-9h1.79a4.5 4.5 0 1 1 0 9Z'/%3E%3C/svg%3E");
  --dshp-icon-cloud-off: url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='none' stroke='%23000' stroke-width='2.1' stroke-linecap='round' stroke-linejoin='round'%3E%3Cpath d='M17.5 19H9a7 7 0 1 1 6.71-9h1.79a4.5 4.5 0 1 1 0 9Z'/%3E%3Cline x1='4.5' y1='19.5' x2='19.5' y2='4.5'/%3E%3C/svg%3E");
  --dshp-icon-display: url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='none' stroke='%23000' stroke-width='1.8' stroke-linecap='round' stroke-linejoin='round'%3E%3Crect width='20' height='14' x='2' y='3' rx='2'/%3E%3Cline x1='8' x2='16' y1='21' y2='21'/%3E%3Cline x1='12' x2='12' y1='17' y2='21'/%3E%3C/svg%3E");
}

/* ------------------------------------------------------------------
 * 主机分组行：官方 projectRow 只有「文件夹」一种图标，主机行和工作区行
 * 同形会被当成同一类东西（都是目录）。这里只换图标本身——官方 slot 里
 * 那个 svg——不动行结构：靠 data-row-key（「workspace:<workspaceId>」）
 * 定位，远端主机用云、本机用显示器。hover 时官方把 folder 换成折叠箭头
 * 的行为不变（display:none 加在同一个 span 上，伪元素一起消失）。
 * ------------------------------------------------------------------ */
[data-row-key^="workspace:multihost:"][data-row-key$=":hostroot"] { --dshp-host-icon: var(--dshp-icon-cloud); }
/* 本机根的覆盖：选择器要和上面那条同权重（两条属性选择器），否则被云图标盖掉。 */
[data-row-key^="workspace:multihost:"][data-row-key="workspace:multihost:local:hostroot"] { --dshp-host-icon: var(--dshp-icon-display); }
[data-row-key^="workspace:multihost:"][data-row-key$=":hostroot"] > span:first-child > svg { display:none; }
[data-row-key^="workspace:multihost:"][data-row-key$=":hostroot"] > span:first-child::after { content:''; display:block; width:16px; height:16px; background-color:currentColor; -webkit-mask:var(--dshp-host-icon) center / 16px 16px no-repeat; mask:var(--dshp-host-icon) center / 16px 16px no-repeat; }
/* 主机行不是工作区：hover 出来的「…」菜单（重命名 / 在文件夹中显示 / 删除）
   和「新会话」对合成行都是死的，藏掉，别让它看起来能操作。官方 .rowActions
   平时 display:none、hover 才 inline-flex；按钮没了容器宽度为 0，标题不跳。
   右键菜单同样不弹，见 installHostRowDelegates()。 */
[data-row-key^="workspace:multihost:"][data-row-key$=":hostroot"] button { display:none; }

/* ------------------------------------------------------------------
 * 设置 →「远程主机」。一列、两行卡片、按钮走 dsw token（浅色/深色都对）。
 * ------------------------------------------------------------------ */
.dshp-set { display:flex; flex-direction:column; gap:12px; max-width:640px; color:var(--dsw-alias-label-primary); font-size:13px; line-height:1.5; }
.dshp-set-head { display:flex; align-items:center; gap:10px; min-height:26px; }
.dshp-set-title { margin:0; font-size:15px; font-weight:600; line-height:22px; }
/* 「添加」跟在卡片下方、和卡片左边缘对齐：列表才是主体，动作放它后面。 */
.dshp-set-actions { display:flex; align-items:center; gap:8px; padding-top:2px; }
.dshp-set-banner { border:.5px solid var(--dsw-alias-state-error-primary, #cf222e); background:color-mix(in srgb, var(--dsw-alias-state-error-primary, #cf222e) 10%, transparent); border-radius:8px; padding:6px 10px; font-size:12px; }
.dshp-set-error { color:var(--dsw-alias-state-error-primary, #cf222e); font-size:12px; }
.dshp-set-ok { color:var(--dsw-alias-label-tertiary); font-size:12px; }
.dshp-set-empty { color:var(--dsw-alias-label-tertiary); padding:16px 0 4px; }
.dshp-host-list { display:flex; flex-direction:column; gap:8px; }
.dshp-host { display:flex; flex-direction:column; gap:8px; border:.5px solid var(--dsw-alias-border-l3, rgba(128,128,128,.26)); border-radius:10px; padding:10px 12px; background:var(--dsw-alias-bg-l1, rgba(128,128,128,.03)); }
.dshp-host-top { display:flex; align-items:center; gap:8px; min-width:0; }
.dshp-host-dot { width:8px; height:8px; border-radius:999px; flex:none; }
.dshp-host-name { font:inherit; font-weight:600; color:var(--dsw-alias-label-primary); background:none; border:0; padding:0; cursor:pointer; flex:none; max-width:40%; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
.dshp-host-name:hover { color:var(--dsw-alias-state-business-primary, #2f81f7); }
.dshp-host-origin { font:inherit; font-family:var(--ds-font-family-code, ui-monospace, monospace); font-size:11px; color:var(--dsw-alias-state-business-primary, #2f81f7); background:none; border:0; padding:0; cursor:pointer; text-align:left; text-decoration:underline; text-underline-offset:2px; text-decoration-color:color-mix(in srgb, currentColor 45%, transparent); overflow:hidden; text-overflow:ellipsis; white-space:nowrap; min-width:0; }
.dshp-host-origin:hover:not(:disabled) { text-decoration-color:currentColor; }
.dshp-host-origin:disabled { color:var(--dsw-alias-label-tertiary); text-decoration:none; cursor:default; opacity:.65; }
.dshp-host-badge { margin-left:auto; flex:none; font-size:11px; line-height:16px; padding:0 7px; border:.5px solid currentColor; border-radius:999px; }
.dshp-host-bottom { display:flex; align-items:center; gap:10px; min-width:0; color:var(--dsw-alias-label-tertiary); font-size:12px; }
.dshp-host-latency { flex:none; font-variant-numeric:tabular-nums; }
.dshp-host-actions { margin-left:auto; display:flex; align-items:center; gap:6px; flex:none; }
.dshp-check { display:inline-flex; align-items:center; gap:5px; cursor:pointer; font-size:12px; line-height:16px; }
.dshp-form { display:flex; flex-direction:column; gap:12px; min-width:0; }
.dshp-formRow { display:grid; grid-template-columns:1fr 1fr; gap:12px; }
.dshp-field { display:flex; flex-direction:column; gap:4px; min-width:0; }
.dshp-field > label { font-size:12px; color:var(--dsw-alias-label-secondary); }
.dshp-field-hint { font-size:11px; line-height:16px; color:var(--dsw-alias-label-tertiary); }
.dshp-formError { font-size:12px; color:var(--dsw-alias-state-error-primary, #cf222e); }
.dshp-input { font:inherit; font-size:13px; line-height:20px; color:var(--dsw-alias-label-primary); background:var(--dsw-alias-bg-l1, transparent); border:.5px solid var(--dsw-alias-border-l4, rgba(128,128,128,.36)); border-radius:var(--dsw-radius-sm, 6px); padding:5px 9px; width:100%; min-width:0; box-sizing:border-box; outline:none; }
.dshp-input:focus { border-color:var(--dsw-alias-state-business-primary, #2f81f7); }
/* 新会话工作区下拉：主机标题下的真实工作区缩进，避免和主机标签混成同级。 */
.dshp-pickerWorkspaceLabel { display:inline-block; padding-left:18px; }

`

    function injectStyles() {
      if (typeof document === 'undefined' || document.getElementById(STYLE_ID)) return
      const style = document.createElement('style')
      style.id = STYLE_ID
      style.textContent = CSS
      document.head.appendChild(style)
    }

    function statusColor(status) {
      if (status === 'online') return 'var(--dsw-alias-state-success-primary, #2ea043)'
      if (status === 'auth-required') return 'var(--dsw-alias-state-warn-primary, #d29922)'
      if (status === 'disabled') return 'var(--dsw-alias-label-tertiary, #8b949e)'
      return 'var(--dsw-alias-state-error-primary, #cf222e)'
    }

    /**
     * 把官方 workspace 快照拆成「主机标题 + 其下工作区」。
     *
     * 主机分组模式下，`federationSnapshot` 会额外投影出 `本机`/远端主机
     * 这样的 hostroot 行。它们不是工作区：侧栏靠路径前缀把它们当父节点，
     * 但新会话下拉是平铺菜单，如果不在这里拦掉，官方 picker 会把 hostroot
     * 当成可选工作区，选中后落到该 Host 的默认/其他工作区。
     *
     * 这里只做纯数据整理，返回的 `rows` 永远不含 hostroot。`grouped=false`
     * （用户把官方分组方式切到平铺）时返回一个无标题组，调用方按普通列表渲染。
     *
     * @param {Array<object>} items 官方 `useWorkspaces().items`
     * @param {boolean} grouped 是否按主机分组
     * @param {{ tr?: Function, hostStatus?: { get: Function }, isHostRootView?: Function }} [env]
     *        createUi 返回的绑定版本会传入依赖；直接调用时使用默认文案/hostroot 判断
     * @returns {Array<{hostId:string,title:string,rows:Array<object>}>}
     */
    function groupWorkspacePicksFor(items, grouped, env = {}) {
      const tr = typeof env.tr === 'function' ? env.tr : (key) => key
      const hostStatus = env.hostStatus
      const isHostRootView = typeof env.isHostRootView === 'function'
        ? env.isHostRootView
        : (view) => view?.__multihostHostRoot === true || view?.__multihostLocalRoot === true
      const rows = []
      const roots = []
      for (const item of Array.isArray(items) ? items : []) {
        if (!item || typeof item.workspaceId !== 'string') continue
        if (isHostRootView(item)) roots.push(item)
        else rows.push(item)
      }
      if (!grouped) return [{ hostId: '', title: '', rows }]

      const order = []
      const groups = new Map()
      const ensure = (hostId, title) => {
        let group = groups.get(hostId)
        if (!group) {
          group = { hostId, title, rows: [] }
          groups.set(hostId, group)
          order.push(group)
        } else if (!group.title && title) {
          group.title = title
        }
        return group
      }

      // 先按 hostroot 的顺序建组（本机根在数组最前；远端根在该主机工作区
      // 之后才 push，所以不能靠遍历 items 的自然顺序把标题放在子行前面）。
      for (const root of roots) {
        const hostId = typeof root.__multihostHostId === 'string' && root.__multihostHostId ? root.__multihostHostId : 'local'
        const title = root.__multihostLocalRoot
          ? tr('host.local')
          : root.title || hostStatus?.get(hostId)?.name || hostId
        ensure(hostId, title)
      }
      for (const row of rows) {
        const hostId = typeof row.__multihostHostId === 'string' && row.__multihostHostId ? row.__multihostHostId : 'local'
        const fallback = hostId === 'local' ? tr('host.local') : hostStatus?.get(hostId)?.name || hostId
        ensure(hostId, fallback).rows.push(row)
      }
      return order.filter((group) => group.rows.length > 0)
    }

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

    /**
     * 装配 UI 层。所有跨 chunk 依赖显式注入，组件/视图状态只留在各自闭包内。
     *
     * @param {object} [deps]
     * @returns {object} 见文件头「返回 API」
     */
    function createUi(deps = {}) {
      const coreDeps = deps.core && typeof deps.core === 'object' ? deps.core : core
      const federation = deps.federation && typeof deps.federation === 'object' ? deps.federation : null
      const bindings = deps.bindings && typeof deps.bindings === 'object' ? deps.bindings : null
      const rawDep = (name) => {
        if (deps[name] !== undefined) return deps[name]
        if (federation && federation[name] !== undefined) return federation[name]
        if (bindings && bindings[name] !== undefined) return bindings[name]
        if (coreDeps && coreDeps[name] !== undefined) return coreDeps[name]
        return undefined
      }
      const dep = (...names) => {
        for (const name of names) {
          const value = rawDep(name)
          if (value !== undefined) return value
        }
        return undefined
      }
      const fn = (name, fallback, ...aliases) => {
        const value = dep(name, ...aliases)
        return typeof value === 'function' ? value : fallback
      }
      const missing = (name) => () => {
        throw new Error(`[multihost] client.ui 缺少依赖 ${name}`)
      }

      const React = dep('React') ?? require('react')
      let primitives = dep('primitives')
      if (primitives === undefined) {
        try {
          primitives = require('@deepseek-ai/dsh-client-ui-primitives')
        } catch (error) {
          primitives = null
          console.warn('[multihost] primitives 不可用，正文回退纯文本', error)
        }
      }
      function prim(name, props) {
        const Component = primitives?.[name]
        return Component ? React.createElement(Component, props) : null
      }

      const tr = fn('tr', (key) => key)
      const request = fn('request', missing('request'))
      const remoteFetch = fn('remoteFetch', missing('remoteFetch'))
      const refreshStateFeed = fn('refreshStateFeed', missing('refreshStateFeed'))
      const usePeerState = fn('usePeerState', missing('usePeerState'))
      const showNotice = fn('showNotice', missing('showNotice'))
      const rawSessionId = fn('rawSessionId', missing('rawSessionId'))
      const wireAddress = fn('wireAddress', missing('wireAddress'))
      const readHostGroupsEnabled = fn('readHostGroupsEnabled', missing('readHostGroupsEnabled'))
      const isHostRootView = fn('isHostRootView', missing('isHostRootView'))
      const resetOfflineHosts = fn('resetOfflineHosts', null)

      // 跨块状态只读引用：既接受稳定对象，也接受返回当前值的 getter。
      const stateValue = (...names) => {
        const value = dep(...names)
        if (typeof value === 'function') return value
        if (value && typeof value === 'object') return () => value
        return null
      }
      const hostStatusState = stateValue('hostStatus', 'getHostStatus') ?? missing('hostStatus')
      const federatedState = stateValue('federated', 'getFederated') ?? missing('federated')
      const stateFeedState = stateValue('stateFeed', 'getStateFeed') ?? missing('stateFeed')
      const remoteBindingsState = stateValue('remoteBindings', 'getRemoteBindings')
      const getRemoteBinding = fn('getRemoteBinding', (id) => {
        const map = remoteBindingsState?.()
        return map && typeof map.get === 'function' ? map.get(id) : undefined
      })
      const remoteBindings = {
        get: (id) => getRemoteBinding(id),
      }
      const hostStatus = {
        get: (id) => hostStatusState().get(id),
      }
      const federated = {
        get sessions() { return federatedState().sessions },
        get workspaces() { return federatedState().workspaces },
        get archivedSessionIds() { return federatedState().archivedSessionIds },
        get pinnedSessionIds() { return federatedState().pinnedSessionIds },
      }
      const stateFeed = {
        get value() { return stateFeedState().value },
      }

      function statusLabel(status) {
        return tr(`state.${status}`)
      }

      function groupWorkspacePicks(items, grouped) {
        return groupWorkspacePicksFor(items, grouped, { tr, hostStatus, isHostRootView })
      }

      const resolveServices = (explicit) => {
        if (explicit && typeof explicit === 'object') return explicit
        if (deps.services && typeof deps.services === 'object') return deps.services
        if (typeof deps.getServices === 'function') return deps.getServices()
        const configured = dep('services')
        if (typeof configured === 'function') return configured()
        if (configured && typeof configured === 'object') return configured
        return null
      }
      const requireServices = (explicit) => {
        const services = resolveServices(explicit)
        if (!services) {
          throw new Error('[multihost] client.ui 缺少 services（目录/工作区选择器需要 listLocalDir/listRemoteDir/pickLocalDir/createLocalWorkspace/createRemoteWorkspace）')
        }
        return services
      }

      //#region 工作区选择器与添加对话框
      /**
       * 新会话页「选择工作区」下拉。
       *
       * 官方 `WorkspacePicker` 把 `workspaces.list` 的每一项都当可选项，合成
       * hostroot 也不例外。这里替换官方 picker（single/root 座位，priority -1），
       * 保留官方 Menu 组件与菜单形态，只改数据：
       *   - hostroot 变成 `{type:'label'}` 标题，不可点；
       *   - 真实工作区缩进显示在标题下；
       *   - 「添加工作区」直接复用本插件的 WorkspaceAddDialog（带本机/远端切换）。
       *
       * 不声明 `conversation.hero.workspace.directoryFlow`：官方 entry 的声明
       * 仍然生效，重复声明会 hard error；而且 slot 只给「自己声明 children」的
       * entry 注入 `renderSlot`，影子 entry 拿不到，所以这里直接渲染对话框。
       */
      function GroupedWorkspacePicker(props) {
        const { open, anchorRef, selectedId, onPick, onClose, useWorkspaces } = props
        const { createWorkspace, multihostServices } = props
        const Menu = primitives?.Menu
        // owner 没给 anchorRef 时留一个空 ref：Menu 只在拿到元素后才定位，
        // 空 ref 等价于官方 picker 的 absentAnchor，菜单不出现在错误位置。
        const absentAnchor = React.useRef(null)
        const snapshot = useWorkspaces((state) => state)
        const items = Array.isArray(snapshot?.items) ? snapshot.items : []
        const [flowOpen, setFlowOpen] = React.useState(false)
        const [picking, setPicking] = React.useState(false)
        const flowBusy = flowOpen || picking
        const grouped = readHostGroupsEnabled()
        const groups = React.useMemo(() => groupWorkspacePicks(items, grouped), [items, grouped])
        const rows = groups.flatMap((group) => group.rows)
        const addEntry = {
          id: PICKER_ADD_WORKSPACE,
          label: tr('tree.addWorkspace'),
          icon: prim('IconPlusOutlineRegular'),
          disabled: flowBusy,
        }
        const pinAdd = rows.length > 0
        const addOnly = rows.length === 0

        const openDirectoryFlow = React.useCallback(() => {
          onClose?.()
          setFlowOpen(true)
        }, [onClose])

        // 没有任何工作区时，官方行为是直接弹目录选择器，而不是留一个空菜单。
        React.useEffect(() => {
          if (open && addOnly && !flowBusy) openDirectoryFlow()
        }, [open, addOnly, flowBusy, openDirectoryFlow])

        const menuItems = React.useMemo(() => {
          if (!pinAdd) return []
          const entries = []
          for (const group of groups) {
            if (group.title) {
              entries.push({
                type: 'label',
                id: `${PICKER_ADD_WORKSPACE}:host:${group.hostId}`,
                text: group.title,
              })
            }
            for (const row of group.rows) {
              const title = typeof row.title === 'string' && row.title ? row.title : row.workspaceId
              entries.push({
                id: row.workspaceId,
                // 有主机标题时给文字加左内边距；icon 仍由 Menu 画在行首，
                // 视觉上工作区明显从属于上面的主机标签。
                label: group.title
                  ? React.createElement('span', { className: 'dshp-pickerWorkspaceLabel' }, title)
                  : title,
                icon: prim('IconFolderCloseRegular'),
                disabled: flowBusy,
              })
            }
          }
          return entries
        }, [groups, pinAdd, flowBusy])

        const adoptDirectory = async (path) => {
          if (typeof createWorkspace !== 'function') {
            setFlowOpen(false)
            showNotice(tr('picker.createFailed'))
            return
          }
          setPicking(true)
          try {
            const workspace = await createWorkspace({ path })
            const workspaceId = workspace?.workspaceId
            setFlowOpen(false)
            if (typeof workspaceId === 'string' && workspaceId) onPick?.(workspaceId)
            else showNotice(tr('picker.createFailed'))
          } catch (error) {
            setFlowOpen(false)
            showNotice(error instanceof Error && error.message ? error.message : tr('picker.createFailed'))
          } finally {
            setPicking(false)
          }
        }

        const menu = Menu
          ? React.createElement(Menu, {
              open: open && pinAdd && !flowBusy && menuItems.length > 0,
              anchor: null,
              items: menuItems,
              ...(pinAdd ? { footer: [addEntry] } : {}),
              selectedId,
              onSelect: (id) => {
                if (id === PICKER_ADD_WORKSPACE) {
                  openDirectoryFlow()
                  return
                }
                onPick?.(id)
              },
              onClose,
              side: 'bottom',
              portal: true,
              // primitives Menu 接收锚点元素的 ref，由 Menu 自己写 CSS anchor-name
              // 定位（Menu.tsx 里见 anchorRef），不再接收 getAnchorRect。
              anchorRef: anchorRef ?? absentAnchor,
            })
          : null

        const dialog = flowOpen
          ? React.createElement(WorkspaceAddDialog, {
              open: true,
              onClose: () => setFlowOpen(false),
              listLocal: (path) => multihostServices.listLocalDir(path),
              listRemote: (hostId, path) => multihostServices.listRemoteDir(hostId, path),
              pickLocal: () => multihostServices.pickLocalDir(),
              createRemote: (hostId, path) => multihostServices.createRemoteWorkspace(hostId, path),
              onLocalPick: (path) => adoptDirectory(path),
              onRemoteCreated: (hostId) => {
                setFlowOpen(false)
                const hostName = hostStatus.get(hostId)?.name ?? hostId
                showNotice(tr('picker.remoteCreated', { host: hostName }))
                window.dispatchEvent(new CustomEvent('multihost:refresh'))
              },
            })
          : null

        return React.createElement(React.Fragment, null, menu, dialog)
      }

      /**
       * 「添加工作区」目录选择器（本机 / 远端共用）。
       *
       * 官方这套目录流只认本机（`ctx.uiWorkspace.listDirectory`），远端工作区因此
       * 没有入口。这里顶替新会话页的 `conversation.hero.workspace.directoryFlow`
       * 座位，在同一个对话框里加主机切换：
       *
       * - 本机：走官方 `listDirectory`，选中后交回 owner（`onPicked`）建工作区；
       * - 远端：走 RPC 白名单里的只读 `directoryPicker/list`，选中后用幂等的
       *   `workspace/create {path}` 在远端注册，完成后广播 `multihost:refresh`。
       *
       * 侧栏标题栏的「＋」也用同一个组件（本机分支自己建工作区）。
       */
      function WorkspaceAddDialog(props) {
        const { open, onClose, onLocalPick, onRemoteCreated, createRemote } = props
        // 回调走 ref：父组件每 5s 轮询 /state 会重渲染，内联箭头函数每次都是新 identity。
        // 如果 loadAt 的依赖里带它们，effect 就会重跑 → 远端浏览「几秒后闪回主目录」。
        const apiRef = React.useRef(props)
        apiRef.current = props

        const { state } = usePeerState()
        const hosts = state?.hosts ?? []
        const [hostId, setHostId] = React.useState('local')
        const [listing, setListing] = React.useState(null)
        const [loading, setLoading] = React.useState(false)
        const [error, setError] = React.useState('')
        const [showHidden, setShowHidden] = React.useState(false)
        // 路径可直接编辑（官方对话框也有「编辑路径」）：远端主机上逐级点目录太慢，
        // 内网里直接粘 `~/Projects/xxx` 更快。
        const [pathDraft, setPathDraft] = React.useState('')
        const [busy, setBusy] = React.useState(false)
        // 桌面端合成的目录选择器是 native 能力，没有 list：本机改为「系统对话框选目录」
        const [nativeLocal, setNativeLocal] = React.useState(false)

        const loadAt = React.useCallback(
          async (path) => {
            setLoading(true)
            setError('')
            try {
              const value = hostId === 'local' ? await apiRef.current.listLocal(path) : await apiRef.current.listRemote(hostId, path)
              setListing(value ?? null)
              setNativeLocal(false)
              return value ?? null
            } catch (cause) {
              const message = String(cause?.message ?? cause)
              setListing(null)
              // native picker 没有 list 能力：不是错误，切到「系统对话框」模式
              if (hostId === 'local' && /browse capability|directory-picker\/unavailable/i.test(message)) {
                setNativeLocal(true)
                setError('')
              } else {
                setError(message)
              }
              return null
            } finally {
              setLoading(false)
            }
          },
          [hostId],
        )

        React.useEffect(() => {
          if (!open) return
          setListing(null)
          void loadAt(undefined)
        }, [open, hostId, loadAt])

        // 路径框跟随实际列出的目录（主机/面包屑/回车跳转都算）。
        React.useEffect(() => {
          setPathDraft(listing?.path ?? '')
        }, [listing?.path])

        if (!open) return null
        const Modal = primitives?.Modal
        const Button = primitives?.Button
        if (!Modal || !Button) return null

        const remote = hostId !== 'local'
        const entries = (listing?.entries ?? []).filter((entry) => showHidden || !entry.hidden)
        const confirm = async () => {
          if (busy) return
          const typed = pathDraft.trim()
          let target = typeof listing?.path === 'string' ? listing.path : ''
          if (!typed && !target) return
          setBusy(true)
          setError('')
          try {
            // 输入框里写了路径但还没跳转（没按回车、或回车被焦点吞掉）时，
            // 不能拿「当前列出的目录」去登记：那会把上一个目录悄悄注册成工作区
            // （实测踩过：输入 /tmp，结果注册了用户主目录）。先真的列出来再建。
            if (typed && typed !== target) {
              const loaded = await loadAt(typed)
              target = typeof loaded?.path === 'string' ? loaded.path : ''
              if (!target) throw new Error(tr('picker.pathUnreadable'))
            }
            if (!target) throw new Error(tr('picker.pathUnreadable'))
            if (!remote) {
              await onLocalPick?.(target)
              return
            }
            await createRemote(hostId, target)
            onRemoteCreated?.(hostId, target)
          } catch (cause) {
            setError(String(cause?.message ?? cause))
          } finally {
            setBusy(false)
          }
        }

        /** native 能力下没有列表：直接拉系统目录对话框 */
        const pickLocal = async () => {
          if (busy) return
          setBusy(true)
          setError('')
          try {
            const path = await apiRef.current.pickLocal?.()
            if (path) await onLocalPick?.(path)
          } catch (cause) {
            setError(String(cause?.message ?? cause))
          } finally {
            setBusy(false)
          }
        }

        const hostTab = (id, label, disabled) =>
          React.createElement(
            'button',
            {
              key: id,
              type: 'button',
              disabled: disabled || busy,
              onClick: () => setHostId(id),
              style: {
                ...styles.smallButton,
                padding: '4px 10px',
                borderRadius: 999,
                border: '1px solid var(--dsw-alias-border-l4)',
                background: hostId === id ? 'var(--dsw-alias-interactive-bg-hover)' : 'transparent',
                color: hostId === id ? 'var(--dsw-alias-label-primary)' : 'var(--dsw-alias-label-secondary)',
                fontWeight: hostId === id ? 600 : 400,
                cursor: disabled ? 'not-allowed' : 'pointer',
                opacity: disabled ? 0.5 : 1,
              },
            },
            label,
          )

        const crumb = (path, label, key) =>
          React.createElement(
            'button',
            {
              key,
              type: 'button',
              disabled: busy,
              onClick: () => void loadAt(path),
              style: {
                border: 'none',
                background: 'transparent',
                color: 'var(--dsw-alias-label-secondary)',
                cursor: 'pointer',
                padding: '2px 4px',
                borderRadius: 4,
                fontSize: 12,
                whiteSpace: 'nowrap',
              },
            },
            label,
          )

        const row = (entry) =>
          React.createElement(
            'button',
            {
              key: entry.path,
              type: 'button',
              disabled: busy,
              onClick: () => void loadAt(entry.path),
              style: {
                display: 'flex',
                alignItems: 'center',
                gap: 8,
                width: '100%',
                padding: '7px 8px',
                border: 'none',
                borderRadius: 6,
                background: 'transparent',
                color: 'var(--dsw-alias-label-primary)',
                cursor: 'pointer',
                textAlign: 'left',
                fontSize: 13,
              },
              onMouseEnter: (event) => {
                event.currentTarget.style.background = 'var(--dsw-alias-interactive-bg-hover)'
              },
              onMouseLeave: (event) => {
                event.currentTarget.style.background = 'transparent'
              },
            },
            prim('IconFolderCloseRegular', { size: 16 }),
            React.createElement('span', { style: { overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } }, entry.name),
            React.createElement('span', { style: { marginLeft: 'auto', color: 'var(--dsw-alias-label-tertiary)' } }, '›'),
          )

        const localNative = !remote && nativeLocal
        const browserBody = localNative
          ? React.createElement(
              'div',
              { style: { display: 'flex', flexDirection: 'column', gap: 14, padding: '18px 8px', minHeight: 120, justifyContent: 'center', alignItems: 'flex-start' } },
              React.createElement(
                'div',
                { style: { fontSize: 12, lineHeight: '18px', color: 'var(--dsw-alias-label-secondary)' } },
                tr('picker.nativeHint'),
              ),
              React.createElement(Button, { variant: 'primary', disabled: busy, onClick: () => void pickLocal() }, tr('picker.pickFolder')),
            )
          : React.createElement(
              React.Fragment,
              null,
              React.createElement('input', {
                className: 'dshp-pathInput',
                'data-path': typeof listing?.path === 'string' ? listing.path : '',
                style: {
                  width: '100%',
                  boxSizing: 'border-box',
                  height: 30,
                  padding: '0 8px',
                  borderRadius: 6,
                  border: '1px solid var(--dsw-alias-border-l4)',
                  background: 'transparent',
                  color: 'var(--dsw-alias-label-primary)',
                  font: '13px/20px system-ui, sans-serif',
                  outline: 'none',
                },
                value: pathDraft,
                placeholder: tr('picker.pathPlaceholder'),
                disabled: busy,
                spellCheck: false,
                onChange: (event) => setPathDraft(event.target.value),
                onKeyDown: (event) => {
                  if (event.key !== 'Enter') return
                  event.preventDefault()
                  // 用输入框当前值而不是 state：快速输入后立刻回车时，state 可能还没提交。
                  const next = String(event.currentTarget.value ?? '').trim()
                  if (next) void loadAt(next)
                },
              }),
              React.createElement(
                'div',
                {
                  style: {
                    display: 'flex',
                    alignItems: 'center',
                    gap: 2,
                    overflowX: 'auto',
                    paddingBottom: 4,
                    borderBottom: '1px solid var(--dsw-alias-border-l4)',
                  },
                },
                listing?.home ? crumb(listing.home, tr('picker.home'), 'home') : null,
                ...(listing?.crumbs ?? [])
                  .filter((item) => item.path !== listing?.home)
                  .map((item, index) => crumb(item.path, item.name, `crumb-${index}`)),
              ),
              React.createElement(
                'div',
                { style: { flex: 1, minHeight: 200, maxHeight: 320, overflowY: 'auto', display: 'flex', flexDirection: 'column', gap: 1 } },
                loading
                  ? React.createElement('div', { style: { ...styles.muted, padding: 8 } }, tr('picker.loading'))
                  : entries.length > 0
                    ? entries.map(row)
                    : React.createElement('div', { style: { ...styles.muted, padding: 8 } }, tr('picker.empty')),
              ),
              listing?.truncated ? React.createElement('div', { style: { ...styles.muted, fontSize: 12 } }, tr('picker.truncated')) : null,
            )

        return React.createElement(
          Modal,
          {
            open: true,
            onClose: () => {
              if (!busy) onClose?.()
            },
            closeLabel: tr('action.cancel'),
            title: tr('picker.title'),
            description: remote ? tr('picker.remoteHint', { host: hosts.find((h) => h.hostId === hostId)?.name ?? '' }) : undefined,
            footer: React.createElement(
              React.Fragment,
              null,
              localNative
                ? null
                : React.createElement(
                    'label',
                    { style: { marginRight: 'auto', display: 'flex', alignItems: 'center', gap: 6, fontSize: 12, color: 'var(--dsw-alias-label-secondary)' } },
                    React.createElement('input', {
                      type: 'checkbox',
                      checked: showHidden,
                      disabled: busy,
                      onChange: (event) => setShowHidden(event.target.checked),
                    }),
                    tr('picker.showHidden'),
                  ),
              React.createElement(Button, { variant: 'outline', disabled: busy, onClick: onClose }, tr('action.cancel')),
              localNative
                ? null
                : React.createElement(
                    Button,
                    { variant: 'primary', disabled: busy || loading || !listing?.path, onClick: () => void confirm() },
                    tr('action.open'),
                  ),
            ),
          },
          React.createElement(
            'div',
            { style: { display: 'flex', flexDirection: 'column', gap: 10, minHeight: localNative ? 150 : 320 } },
            React.createElement(
              'div',
              { style: { display: 'flex', gap: 6, flexWrap: 'wrap' } },
              hostTab('local', tr('picker.local'), false),
              ...hosts.map((host) => hostTab(host.hostId, host.name, host.status !== 'online')),
            ),
            browserBody,
            error
              ? React.createElement('div', { style: { color: 'var(--dsw-alias-state-error-primary)', fontSize: 12, wordBreak: 'break-word' } }, error)
              : null,
          ),
        )
      }

      //#region 设置分区

      function usePeerStateForSettings() {
        const { state, error } = usePeerState()
        return { state, error, reload: () => refreshStateFeed({ force: true }) }
      }

      /**
       * 一台已登记主机。
       *
       * 两行：第一行身份（状态点 / 名称 / 地址 / 状态徽标），第二行操作
       * （启用、延迟、刷新、令牌、删除）。顺序就是登记顺序，没有排序按钮；
       * 改名仍然是「点名称 → 输入 + 保存/取消」。
       */
      function HostCard({
        host,
        pending,
        editing,
        confirming,
        renaming,
        nameDraft,
        tokenDraft,
        onNameDraft,
        onToggleRename,
        onSaveName,
        onTokenDraft,
        onProbe,
        onOpenWeb,
        onRemove,
        onToggleEdit,
        onSaveToken,
        onToggleEnabled,
      }) {
        const status = host.status ?? 'unreachable'
        const tone = statusColor(status)
        const identity = renaming
          ? React.createElement(
              React.Fragment,
              null,
              React.createElement(
                'div',
                { className: 'dshp-host-top' },
                React.createElement('span', { className: 'dshp-host-dot', style: { background: tone } }),
                React.createElement('input', {
                  className: 'dshp-input',
                  value: nameDraft,
                  autoFocus: true,
                  disabled: pending,
                  onChange: (event) => onNameDraft(event.target.value),
                  onKeyDown: (event) => {
                    if (event.key === 'Enter') onSaveName()
                    if (event.key === 'Escape') onToggleRename()
                  },
                }),
                React.createElement('button', { className: 'dshp-btn dshp-btn-primary', disabled: pending || !nameDraft.trim(), onClick: onSaveName }, tr('action.save')),
                React.createElement('button', { className: 'dshp-btn', disabled: pending, onClick: onToggleRename }, tr('action.cancel')),
              ),
            )
          : React.createElement(
              'div',
              { className: 'dshp-host-top' },
              React.createElement('span', { className: 'dshp-host-dot', style: { background: tone } }),
              React.createElement('button', { type: 'button', className: 'dshp-host-name', title: tr('action.rename'), onClick: onToggleRename }, host.name),
              React.createElement(
                'button',
                {
                  type: 'button',
                  className: 'dshp-host-origin',
                  title: host.hasToken
                    ? `${host.origin} — ${tr('action.openWeb')}`
                    : `${host.origin} — ${tr('msg.openWebNoToken')}`,
                  disabled: pending || !host.hasToken,
                  onClick: () => onOpenWeb(host),
                },
                host.origin,
              ),
              React.createElement('span', { className: 'dshp-host-badge', style: { color: tone } }, statusLabel(status)),
            )

        return React.createElement(
          'div',
          { className: 'dshp-host', 'data-host-id': host.hostId },
          identity,
          React.createElement(
            'div',
            { className: 'dshp-host-bottom' },
            React.createElement(
              'label',
              { className: 'dshp-check' },
              React.createElement('input', { type: 'checkbox', checked: host.enabled !== false, disabled: pending, onChange: onToggleEnabled }),
              tr('field.enabled'),
            ),
            host.status === 'online' && host.latencyMs ? React.createElement('span', { className: 'dshp-host-latency' }, `${host.latencyMs}ms`) : null,
            React.createElement(
              'div',
              { className: 'dshp-host-actions' },
              React.createElement('button', { type: 'button', className: 'dshp-btn', disabled: pending, onClick: onProbe }, tr('action.probe')),
              React.createElement('button', { type: 'button', className: 'dshp-btn', disabled: pending, onClick: onToggleEdit }, tr('action.showToken')),
              React.createElement(
                'button',
                {
                  type: 'button',
                  className: confirming ? 'dshp-btn dshp-btn-danger dshp-btnArmed' : 'dshp-btn dshp-btn-danger',
                  disabled: pending,
                  onClick: onRemove,
                },
                confirming ? tr('action.confirmDelete') : tr('action.delete'),
              ),
            ),
          ),
          editing
            ? React.createElement(
                'div',
                { className: 'dshp-host-top' },
                React.createElement('input', {
                  className: 'dshp-input',
                  type: 'password',
                  autoFocus: true,
                  disabled: pending,
                  placeholder: tr('field.tokenPlaceholder'),
                  value: tokenDraft,
                  onChange: (event) => onTokenDraft(event.target.value),
                  onKeyDown: (event) => {
                    if (event.key === 'Enter' && tokenDraft) onSaveToken()
                  },
                }),
                React.createElement('button', { className: 'dshp-btn dshp-btn-primary', disabled: pending || !tokenDraft, onClick: onSaveToken }, tr('action.save')),
                React.createElement('button', { className: 'dshp-btn', disabled: pending, onClick: onToggleEdit }, tr('action.cancel')),
              )
            : null,
        )
      }

      /**
       * 「添加」按钮弹出的登记窗口。
       *
       * 三个字段就够：名字（可空，默认用地址）、地址、令牌。令牌下面那行小字是
       * 唯一保留的说明——它解释令牌从哪来，不是营销文案。
       */
      function AddHostDialog({ form, error, pending, onChange, onSubmit, onClose }) {
        const Modal = primitives?.Modal
        const Button = primitives?.Button
        if (!Modal || !Button) return null
        const field = (label, input) =>
          React.createElement('div', { className: 'dshp-field' }, React.createElement('label', null, label), input)
        return React.createElement(
          Modal,
          {
            open: true,
            onClose: () => {
              if (!pending) onClose()
            },
            closeLabel: tr('action.cancel'),
            title: tr('section.addHost'),
            footer: React.createElement(
              React.Fragment,
              null,
              React.createElement(Button, { variant: 'outline', disabled: pending, onClick: onClose }, tr('action.cancel')),
              React.createElement(
                Button,
                { variant: 'primary', disabled: pending || !form.origin.trim(), onClick: onSubmit },
                tr('action.add'),
              ),
            ),
          },
          React.createElement(
            'form',
            {
              className: 'dshp-form',
              onSubmit: (event) => {
                event.preventDefault()
                if (!pending && form.origin.trim()) onSubmit()
              },
            },
            error ? React.createElement('div', { className: 'dshp-formError' }, error) : null,
            React.createElement(
              'div',
              { className: 'dshp-formRow' },
              field(
                tr('field.name'),
                React.createElement('input', {
                  className: 'dshp-input',
                  'data-modal-autofocus': true,
                  value: form.name,
                  placeholder: 'my-host',
                  disabled: pending,
                  onChange: (event) => onChange({ ...form, name: event.target.value }),
                }),
              ),
              field(
                tr('field.origin'),
                React.createElement('input', {
                  className: 'dshp-input',
                  value: form.origin,
                  placeholder: 'https://dsh.example.com:3080',
                  spellCheck: false,
                  disabled: pending,
                  onChange: (event) => onChange({ ...form, origin: event.target.value }),
                }),
              ),
            ),
            field(
              tr('field.token'),
              React.createElement('input', {
                className: 'dshp-input',
                type: 'password',
                value: form.token,
                placeholder: tr('field.tokenPlaceholder'),
                disabled: pending,
                onChange: (event) => onChange({ ...form, token: event.target.value }),
              }),
            ),
            React.createElement('span', { className: 'dshp-field-hint' }, tr('field.tokenHint')),
            React.createElement(
              'label',
              { className: 'dshp-check' },
              React.createElement('input', {
                type: 'checkbox',
                checked: form.allowSelfSigned,
                disabled: pending,
                onChange: (event) => onChange({ ...form, allowSelfSigned: event.target.checked }),
              }),
              tr('field.insecure'),
            ),
          ),
        )
      }

      /**
       * 设置 →「远程主机」。
       *
       * 一列：标题、已登记主机卡片、「添加」。分组/侧栏相关的选项都不在这里了
       * ——主机分组是投影的默认形态，探头去官方视图选项里管。
       */
      function PeersSection() {
        const { state, error, reload } = usePeerStateForSettings()
        const [adding, setAdding] = React.useState(false)
        const [form, setForm] = React.useState(EMPTY_HOST_FORM)
        const [addError, setAddError] = React.useState(null)
        const [message, setMessage] = React.useState(null)
        const [pending, setPending] = React.useState(false)
        const [editing, setEditing] = React.useState(null)
        const [confirming, setConfirming] = React.useState(null)
        const [renaming, setRenaming] = React.useState(null)
        const [nameDraft, setNameDraft] = React.useState('')
        const [tokenDraft, setTokenDraft] = React.useState('')

        const hosts = state?.hosts ?? []

        // 「确认删除」和顶部提示都自己消失：不用再点一次，也不会留一条隔夜消息。
        React.useEffect(() => {
          if (!confirming) return undefined
          const timer = setTimeout(() => setConfirming(null), 4000)
          return () => clearTimeout(timer)
        }, [confirming])
        React.useEffect(() => {
          if (!message) return undefined
          const timer = setTimeout(() => setMessage(null), 4000)
          return () => clearTimeout(timer)
        }, [message])

        const openAdd = () => {
          setForm(EMPTY_HOST_FORM)
          setAddError(null)
          setAdding(true)
        }

        const closeAdd = () => {
          if (pending) return
          setAdding(false)
          setAddError(null)
        }

        const addHost = async () => {
          setPending(true)
          setAddError(null)
          try {
            await request('/hosts', { method: 'POST', body: JSON.stringify(form) })
            setAdding(false)
            setForm(EMPTY_HOST_FORM)
            setMessage({ kind: 'ok', text: tr('msg.added') })
            reload()
          } catch (cause) {
            const text = cause.code === 'bad-request' && /origin/i.test(cause.message) ? tr('msg.badOrigin') : cause.message
            setAddError(text)
          } finally {
            setPending(false)
          }
        }

        const remove = async (id) => {
          setPending(true)
          try {
            await request(`/hosts/${id}`, { method: 'DELETE' })
            reload()
          } catch (cause) {
            setMessage({ kind: 'error', text: cause.message })
          } finally {
            setPending(false)
          }
        }

        const probe = async (id) => {
          setPending(true)
          try {
            await request(`/hosts/${id}/probe`, { method: 'POST', body: '{}' })
            reload()
          } catch (cause) {
            setMessage({ kind: 'error', text: cause.message })
          } finally {
            setPending(false)
          }
        }

        const saveToken = async (id) => {
          setPending(true)
          try {
            await request(`/hosts/${id}`, { method: 'PATCH', body: JSON.stringify({ token: tokenDraft }) })
            setEditing(null)
            setTokenDraft('')
            reload()
          } catch (cause) {
            setMessage({ kind: 'error', text: cause.message })
          } finally {
            setPending(false)
          }
        }

        const toggleRename = (host) => {
          if (renaming === host.hostId) {
            setRenaming(null)
            return
          }
          setRenaming(host.hostId)
          setNameDraft(host.name)
        }

        const saveName = async (host) => {
          setPending(true)
          try {
            await request(`/hosts/${host.hostId}`, {
              method: 'PATCH',
              body: JSON.stringify({ name: nameDraft.trim() }),
            })
            setRenaming(null)
            reload()
          } catch (cause) {
            setMessage({ kind: 'error', text: cause.message })
          } finally {
            setPending(false)
          }
        }

        const toggleEnabled = async (host) => {
          setPending(true)
          try {
            await request(`/hosts/${host.hostId}`, { method: 'PATCH', body: JSON.stringify({ enabled: host.enabled === false }) })
            reload()
          } catch (cause) {
            setMessage({ kind: 'error', text: cause.message })
          } finally {
            setPending(false)
          }
        }

        const openWeb = async (host) => {
          setPending(true)
          try {
            await request('/open-web', { method: 'POST', body: JSON.stringify({ hostId: host.hostId }) })
          } catch (cause) {
            setMessage({ kind: 'error', text: cause.message })
          } finally {
            setPending(false)
          }
        }

        return React.createElement(
          'div',
          { className: 'dshp-set' },
          React.createElement(
            'div',
            { className: 'dshp-set-head' },
            React.createElement('h1', { className: 'dshp-set-title' }, tr('section.peers')),
          ),
          error ? React.createElement('div', { className: 'dshp-set-banner' }, error.message) : null,
          message ? React.createElement('div', { className: message.kind === 'error' ? 'dshp-set-error' : 'dshp-set-ok' }, message.text) : null,
          hosts.length === 0
            ? React.createElement('div', { className: 'dshp-set-empty' }, tr('empty.hosts'))
            : React.createElement(
                'div',
                { className: 'dshp-host-list' },
                hosts.map((host) =>
                  React.createElement(HostCard, {
                    key: host.hostId,
                    host,
                    pending,
                    editing: editing === host.hostId,
                    confirming: confirming === host.hostId,
                    renaming: renaming === host.hostId,
                    nameDraft,
                    tokenDraft,
                    onNameDraft: setNameDraft,
                    onToggleRename: () => toggleRename(host),
                    onSaveName: () => saveName(host),
                    onTokenDraft: setTokenDraft,
                    onProbe: () => probe(host.hostId),
                    onOpenWeb: () => openWeb(host),
                    onToggleEnabled: () => toggleEnabled(host),
                    onRemove: () => {
                      if (confirming !== host.hostId) {
                        setConfirming(host.hostId)
                        return
                      }
                      setConfirming(null)
                      void remove(host.hostId)
                    },
                    onToggleEdit: () => {
                      setEditing(editing === host.hostId ? null : host.hostId)
                      setTokenDraft('')
                    },
                    onSaveToken: () => saveToken(host.hostId),
                  }),
                ),
              ),
          React.createElement(
            'div',
            { className: 'dshp-set-actions' },
            React.createElement('button', { type: 'button', className: 'dshp-btn dshp-btn-primary', onClick: openAdd }, tr('action.add')),
          ),
          adding
            ? React.createElement(AddHostDialog, {
                form,
                error: addError,
                pending,
                onChange: setForm,
                onSubmit: addHost,
                onClose: closeAdd,
              })
            : null,
        )
      }

      //#endregion

      //#region 本地代理
      /**
       * 远端会话的交付物路由转发。
       *
       * 官方 `@deepseek-ai/dsh-client-ui-deliverables` 用普通 `fetch` 读写**按会话
       * 寻址**的路由来画「已编辑 N 个文件」卡片与 review 页签：
       *
       *   GET  /api/changes.summary?sessionId=…&seq=…
       *   GET  /api/changes.diff?sessionId=…&seq=…&index=…
       *   GET  /api/changes.open?…     （列出 Host 可用的打开应用）
       *   POST /api/changes.open?…     （在 Host 桌面上打开该文件）
       *
       * 摘要与对比只存在记录它的 Host 进程里（`ctx.workspaceChanges`），联邦视图里
       * 这些请求指向远端会话，本机路由只能 404 —— 卡片于是完全不出现。官方
       * `connection.fetch.register` 对同一路径会抛 `already registered`，插件覆盖不了，
       * 只能在 fetch 这一层改写：会话属于远端时改走宿主半 `/api/asset`，由宿主半
       * 带 cookie 去问 owning Host，再把远端的 status / body / content-type 原样回给浏览器。
       *
       * 改动面严格受限：只认这三条 pathname、只认本机 origin、只认 `federated.sessions`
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
          // 官方调用形状是 `(string | URL, init)`：三条路由的参数都在 query 里，
          // POST `changes.open` 也没有正文和自定义头，所以只转发 method/body/signal。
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

      //#endregion

      const hostNameOf = (hostId) => hostStatus.get(hostId)?.name ?? hostId

      function createOfficialDirectoryFlow(services) {
        const svc = requireServices(services)
        return function OfficialDirectoryFlow(props) {
          if (!props?.open) return null
          return React.createElement(WorkspaceAddDialog, {
            open: true,
            onClose: () => props.onCancel?.(),
            listLocal: (path) => svc.listLocalDir(path),
            listRemote: (hostId, path) => svc.listRemoteDir(hostId, path),
            pickLocal: () => svc.pickLocalDir(),
            createRemote: (hostId, path) => svc.createRemoteWorkspace(hostId, path),
            onLocalPick: async (path) => {
              props.onPicked?.(path)
            },
            onRemoteCreated: (hostId, path) => {
              props.onCancel?.()
              showNotice(tr('picker.remoteCreated', { host: hostNameOf(hostId) ?? hostId }))
              console.info('[multihost] 已在远端添加工作区', { hostId, path })
            },
          })
        }
      }

      let officialFlow = null
      let officialFlowServices = null
      function OfficialDirectoryFlow(props) {
        const services = requireServices()
        if (!officialFlow || officialFlowServices !== services) {
          officialFlow = createOfficialDirectoryFlow(services)
          officialFlowServices = services
        }
        return officialFlow(props)
      }

      function installStyles(ctx, options = {}) {
        const cleanup = options.onCleanup ?? options.cleanupOfflineHosts
        return ctx.effect(() => {
          injectStyles()
          return () => {
            document.getElementById(STYLE_ID)?.remove()
            if (typeof cleanup === 'function') cleanup()
            else if (typeof resetOfflineHosts === 'function') resetOfflineHosts()
          }
        }, 'multihost: styles')
      }

      // 0) 「添加工作区」目录流：官方座位，换成带主机选择的对话框
      //
      // 官方 `sidebar.workspaces.directoryFlow` / `conversation.hero.workspace.directoryFlow`
      // 是 single 座位，本来就是给目录选择器留的可替换口（官方自带 browse/native
      // 两种）。这里顶替它：
      //   - 本机：选中后交回 owner 的 `onPicked(path)`，官方照旧建工作区并开会话；
      //   - 远端：只读 `directoryPicker/list` 浏览目录，选中后用幂等的
      //     `workspace/create {path}` 在远端注册，然后关掉对话框（官方没有
      //     「在远端建工作区」的概念，不能把远端路径交给它的本机 create）。
      // 两个座位用同一个组件，避免「侧栏能加远端、新会话页不能」。
      function registerDirectoryFlows(ctx, services) {
        const flow = createOfficialDirectoryFlow(requireServices(services))
        const disposers = []
        for (const hole of ['sidebar.workspaces.directoryFlow', 'conversation.hero.workspace.directoryFlow']) {
          disposers.push(ctx.slots.inject(hole, () => {
            try {
              return ctx.slots.register({ name: hole, priority: -1 }, flow)
            } catch (error) {
              console.error(`[multihost] ${hole} 注册失败`, error)
              return undefined
            }
          }))
        }
        return disposers
      }

      // 0b) 新会话「选择工作区」下拉：官方 picker 会把合成 hostroot 当
      // 普通工作区列出来。这里顶替同一个 single 座位，但只换数据展示：
      // hostroot 变成不可点的 label，真实工作区缩进在主机标题下。
      // 仍用官方 Menu；「添加工作区」复用本插件的 WorkspaceAddDialog。
      function registerWorkspacePicker(ctx, services) {
        const svc = requireServices(services)
        return ctx.slots.inject('conversation.hero.workspace', () => {
          try {
            return ctx.slots.register(
              {
                name: 'conversation.hero.workspace',
                priority: -1,
                locale: NS,
                // 官方 picker 通过 inject 拿 createWorkspace；替换后仍需它建
                // 本机工作区。远端创建由 WorkspaceAddDialog 自己走 RPC。
                inject: () => ({
                  createWorkspace: svc.createLocalWorkspace,
                  multihostServices: svc,
                }),
                // 不声明 children：官方 WorkspacePicker entry 的
                // `conversation.hero.workspace.directoryFlow` 声明仍然生效；
                // 重复声明同一个 single child 会抛 already declared。
              },
              GroupedWorkspacePicker,
            )
          } catch (error) {
            console.error('[multihost] conversation.hero.workspace 注册失败', error)
            return undefined
          }
        })
      }

      // 2) 设置分区（同样在 inject 回调里自己包 try-catch）
      function registerSettingsSection(ctx) {
        return ctx.slots.inject('settings.section', () => {
          try {
            return ctx.slots.register(
              { name: 'settings.section', id: 'peers', order: 900, locale: NS, label: () => tr('section.peers') },
              PeersSection,
            )
          } catch (error) {
            console.error('[multihost] settings.section 注册失败', error)
            return undefined
          }
        })
      }

      // 设置导航图标：settings.section.icon 按 section id 匹配，官方设置页以
      // `only: row.id` 渲染该座位（见 dsh-client-ui-settings-general）。
      function registerSettingsIcon(ctx) {
        return ctx.slots.inject('settings.section.icon', () => {
          try {
            return ctx.slots.register(
              { name: 'settings.section.icon', id: 'peers', locale: NS },
              (props) => prim('IconGlobeOutlineRegular', { size: props?.size ?? 16 }),
            )
          } catch (error) {
            console.error('[multihost] settings.section.icon 注册失败', error)
            return undefined
          }
        })
      }

      function registerSlots(ctx, services) {
        const svc = requireServices(services)
        return {
          directoryFlows: registerDirectoryFlows(ctx, svc),
          workspacePicker: registerWorkspacePicker(ctx, svc),
          settingsSection: registerSettingsSection(ctx),
          settingsIcon: registerSettingsIcon(ctx),
        }
      }

      return {
        // 组件
        GroupedWorkspacePicker,
        WorkspaceAddDialog,
        PeersSection,
        HostCard,
        AddHostDialog,
        createOfficialDirectoryFlow,
        OfficialDirectoryFlow,
        // 辅助
        statusColor,
        statusLabel,
        groupWorkspacePicks,
        usePeerStateForSettings,
        hostNameOf,
        planTimelineCall,
        injectStyles,
        installStyles,
        // 本地代理安装
        installRemoteAssetProxy,
        installVscodeOpenProxy,
        installTimelineProxy,
        // 槽位注册
        registerDirectoryFlows,
        registerWorkspacePicker,
        registerSettingsSection,
        registerSettingsIcon,
        registerSlots,
        // 常量
        NS,
        API,
        STYLE_ID,
        OFFLINE_STYLE_ID,
        PICKER_ADD_WORKSPACE,
        EMPTY_HOST_FORM,
        styles,
        CSS,
        ASSET_PROXY_PATHS,
        OPEN_IN_APP_OPEN_ROUTE,
        TIMELINE_CHANNEL,
      }
    }

    exports.createUi = createUi
    return module.exports
  },
})
