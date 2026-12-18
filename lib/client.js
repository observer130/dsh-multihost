/**
 * dsh-multihost — 客户端半。
 *
 * 客户端半只做数据投影/替换：`conversation.hero.workspace`（工作区选择器）、
 * `settings.section`（远程主机登记 / 探活 / 令牌）及其图标、远端完成点，
 * 以及两个 `directoryFlow`。卡片上只给红/绿/黄状态点 +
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
  factory: (require) => {
    const module = { exports: {} }
    const exports = module.exports
    const React = require('react')

    // 联邦层的会话主键必须包含 Host；只有跨越远端协议边界时才还原 raw id。
    const virtualSessionId = (hostId, rawId) => `multihost:${hostId}:sess:${rawId}`
    function rawSessionId(hostId, id) {
      if (typeof id !== 'string' || !/^multihost:[^:]+:sess:/.test(id)) return id
      const prefix = `multihost:${hostId}:sess:`
      if (!id.startsWith(prefix)) throw new Error('Session belongs to another host')
      return id.slice(prefix.length)
    }

    // 只处理协议地址字段，不扫描消息、文件、工具参数或时间线内容。
    function wireAddress(hostId, value) {
      if (!value || typeof value !== 'object') return value
      const wire = { ...value }
      for (const key of ['sessionId', 'parentSessionId', 'childSessionId', 'agentId', 'workspaceFileScopeId']) {
        if (typeof value[key] === 'string') wire[key] = rawSessionId(hostId, value[key])
      }
      for (const key of ['request', 'address']) {
        if (value[key] && typeof value[key] === 'object') wire[key] = wireAddress(hostId, value[key])
      }
      return wire
    }

    // 官方组件（Markdown、图标、按钮）与官方 CSS 类名；不可用时降级。
    let primitives = null
    try {
      primitives = require('@deepseek-ai/dsh-client-ui-primitives')
    } catch (error) {
      console.warn('[multihost] primitives 不可用，正文回退纯文本', error)
    }

    function prim(name, props) {
      const Component = primitives?.[name]
      return Component ? React.createElement(Component, props) : null
    }

    const NS = 'dsh-multihost'
    const API = '/dsh-multihost/api'
    const BUILD = '2026-11-24-ui'
    const STYLE_ID = 'dsh-multihost-style'


    //#region 文案

    const zh = {
      'tree.addWorkspace': '添加工作区',
      'picker.title': '选择工作区目录',
      'picker.local': '本机',
      'picker.home': '主目录',
      'picker.loading': '正在读取…',
      'picker.empty': '没有子目录',
      'picker.truncated': '目录过多，仅显示前一部分',
      'picker.showHidden': '显示隐藏文件',
      'picker.remoteHint': '在 {host} 上创建工作区',
      'picker.remoteCreated': '已在 {host} 上添加工作区',
      'picker.pathPlaceholder': '输入目录路径，回车跳转',
      'picker.pathUnreadable': '这个路径打不开（不存在或没有权限）',
      'picker.nativeHint': '当前平台使用系统目录对话框，无法在应用内浏览本机目录。',
      'picker.pickFolder': '选择目录…',
      'picker.createFailed': '创建工作区失败',
      'host.local': '本机',
      'notice.hostGroup': '这是主机分组行：展开它，在里面的工作区里建会话',
      'tree.offline': '{host} 离线',
      'status.completed': '已完成，未读',
      'status.failed': '执行失败，未读',
      'session.untitled': '未命名',
      'session.new': '新会话',
      'section.peers': '远程主机',
      'section.addHost': '添加远程主机',
      'field.name': '名称',
      'field.origin': '地址',
      'field.token': '访问令牌',
      'field.tokenHint': '远端 dsh 启动时打印的 ?token= 后面的那串；只在换 cookie 时用一次。',
      'field.tokenPlaceholder': '粘贴远端打印的令牌',
      'field.insecure': '跳过证书校验（仅内网自签）',
      'field.enabled': '启用',
      'action.add': '添加',
      'action.save': '保存',
      'action.cancel': '取消',
      'action.open': '打开',
      'action.openWeb': '在浏览器中打开',
      'action.delete': '删除',
      'action.confirmDelete': '确认删除',
      'action.probe': '刷新',
      'action.showToken': '令牌',
      'tree.ungrouped': '未分组',
      'notice.remoteBrowser': '「{url}」是远端 {host} 上的本地地址，本机打不开；已复制，请在远端浏览器打开',
      'notice.remoteBrowserBlank': '浏览器面板在本机渲染，显示不了 {host} 上的页面；请在远端启动服务后用可直连地址打开（本插件不做端口转发）',
      'notice.remoteBinaryPreview': 'Office（Word/PPT）预览暂不支持；文本、Markdown、图片与 PDF 已可用',
      'notice.remoteUnsupported': '这个操作还没有跨主机代理（{host}）；目前支持新建会话、改名、归档与置顶',
      'notice.syntheticWorkspace': '这是按目录合成的工作区，远端没有对应实体，不能改名或删除；会话全部归档后它会自动消失',
      'terminal.failed': '远端终端连接失败（{hint}）',
      'terminal.hintOnline': '本机插件 {version} 在线；请检查该 Host 的探活与登录状态',
      'terminal.hintMissing': '本机插件路由返回 HTTP {status}，宿主半可能未加载，请重启 DSH Desktop',
      'terminal.hintUnreachable': '访问不到本机插件路由',
      'action.rename': '重命名',
      'state.online': '在线',
      'state.auth-required': '需要令牌',
      'state.unreachable': '离线',
      'state.tls-error': '证书不受信',
      'state.not-dsh': '不是 dsh',
      'state.incompatible': '版本不兼容',
      'state.timeout': '超时',
      'state.disabled': '已停用',
      'empty.hosts': '还没有登记任何远程主机',
      'msg.badOrigin': '地址格式不对，示例：https://dsh.example.com:3080',
      'msg.added': '已添加，正在探活',
      'msg.openWebNoToken': '先配置访问令牌',
    }

    const en = {
      'tree.addWorkspace': 'Add workspace',
      'picker.title': 'Choose a workspace folder',
      'picker.local': 'This machine',
      'picker.home': 'Home',
      'picker.loading': 'Loading…',
      'picker.empty': 'No subfolders',
      'picker.truncated': 'Too many folders; only the beginning is shown',
      'picker.showHidden': 'Show hidden files',
      'picker.remoteHint': 'Create the workspace on {host}',
      'picker.remoteCreated': 'Workspace added on {host}',
      'picker.pathPlaceholder': 'Type a folder path and press Enter',
      'picker.pathUnreadable': 'Cannot open this path (missing or no permission)',
      'picker.nativeHint': 'This platform uses the system folder dialog; in-app browsing of local folders is unavailable.',
      'picker.pickFolder': 'Choose folder…',
      'picker.createFailed': 'Could not create the workspace',
      'host.local': 'This machine',
      'notice.hostGroup': 'This is a host group row: expand it and create the session inside one of its workspaces',
      'tree.offline': '{host} is offline',
      'status.completed': 'Completed, unread',
      'status.failed': 'Failed, unread',
      'session.untitled': 'Untitled',
      'session.new': 'New session',
      'section.peers': 'Remote hosts',
      'section.addHost': 'Add a remote host',
      'field.name': 'Name',
      'field.origin': 'Origin',
      'field.token': 'Access token',
      'field.tokenHint': 'The part after ?token= in the URL the remote dsh printed. Used once to exchange for a cookie.',
      'field.tokenPlaceholder': 'Paste the token printed by the remote',
      'field.insecure': 'Skip certificate check (self-signed LAN only)',
      'field.enabled': 'Enabled',
      'action.add': 'Add',
      'action.save': 'Save',
      'action.cancel': 'Cancel',
      'action.open': 'Open',
      'action.openWeb': 'Open in browser',
      'action.confirmDelete': 'Confirm',
      'action.probe': 'Refresh',
      'action.showToken': 'Token',
      'tree.ungrouped': 'Ungrouped',
      'notice.remoteBrowser': '"{url}" is a local address on {host} and cannot open here; copied — open it in a browser on that machine',
      'notice.remoteBrowserBlank': 'The browser panel renders locally and cannot show pages on {host}. Start the service there and open an address this machine can reach (no port forwarding).',
      'notice.remoteBinaryPreview': 'Office (Word/PPT) preview is not supported yet; text, Markdown, images and PDF work.',
      'notice.remoteUnsupported': 'This action is not proxied across hosts yet ({host}); new session, rename, archive and pin are supported.',
      'notice.syntheticWorkspace': 'This workspace is synthesized from a directory and has no entity on the remote: it cannot be renamed or deleted, and disappears once its sessions are archived.',
      'terminal.failed': 'Remote terminal connection failed ({hint})',
      'terminal.hintOnline': 'local plugin {version} is online; check that host’s probe and sign-in state',
      'terminal.hintMissing': 'local plugin routes returned HTTP {status}; the host half may not be loaded — restart DSH Desktop',
      'terminal.hintUnreachable': 'cannot reach the local plugin routes',
      'action.rename': 'Rename',
      'action.delete': 'Delete',
      'state.online': 'Online',
      'state.auth-required': 'Token required',
      'state.unreachable': 'Offline',
      'state.tls-error': 'Untrusted certificate',
      'state.not-dsh': 'Not dsh',
      'state.incompatible': 'Incompatible',
      'state.timeout': 'Timeout',
      'state.disabled': 'Disabled',
      'empty.hosts': 'No remote hosts registered yet',
      'msg.badOrigin': 'Invalid origin, e.g. https://dsh.example.com:3080',
      'msg.added': 'Added, probing…',
      'msg.openWebNoToken': 'Configure an access token first',
    }

    let translate = (key) => key
    /** apply() 里注入的 service 查找器：模块级组件（设置分区）也要拿 uiWorkspace。 */
    let serviceLookup = () => null

    function tr(key, params) {
      let text
      try {
        text = translate(key)
      } catch {
        text = key
      }
      if (typeof text !== 'string' || text === key) text = zh[key] ?? en[key] ?? key
      if (!params) return text
      return text.replace(/\{(\w+)\}/g, (match, name) => (name in params ? String(params[name]) : match))
    }

    //#endregion

    //#region 数据

    async function request(path, options = {}) {
      // 宿主半的 /hosts 路由对**所有**变更方法都要求 JSON + 自定义头
      // （guard 只看 headers，不看 body 是否存在）。因此这里按 method 判断，
      // 不能按 body 判断：DELETE / probe 这类没有 body 的写请求同样要带头，
      // 否则会被 415 json-required 挡下（删除主机、401 自愈都踩过）。
      const method = String(options.method ?? 'GET').toUpperCase()
      const mutation = method !== 'GET' && method !== 'HEAD'
      const response = await fetch(`${API}${path}`, {
        credentials: 'same-origin',
        cache: 'no-store',
        ...options,
        headers: {
          ...(mutation ? { 'content-type': 'application/json', 'x-dsh-multihost-action': '1' } : {}),
          ...(options.headers ?? {}),
        },
      })
      let payload = null
      try {
        payload = await response.json()
      } catch {
        payload = null
      }
      if (!response.ok || payload?.ok === false) {
        const message = payload?.message || `HTTP ${response.status}`
        throw Object.assign(new Error(message), {
          code: payload?.code,
          ...(payload?.remoteCode ? { remoteCode: payload.remoteCode } : {}),
          ...(payload?.details !== undefined ? { details: payload.details } : {}),
        })
      }
      return payload
    }

    /**
     * 带 cookie 自愈的远端取数口。
     *
     * cookie 过期时宿主半返回 `auth-required`，用户点「发送/归档」会瞬间看到失败
     * （虽然 5s 探活随后会自愈）。这里捕获该码后先**立刻探活换 cookie**再重试一次，
     * 仍失败才把错误交给调用方。只重试一次，避免放大请求。
     */
    async function remoteFetch(hostId, path, options = {}, { retried = false } = {}) {
      try {
        return await request(path, options)
      } catch (error) {
        if (!retried && error?.code === 'auth-required' && hostId) {
          try {
            // 宿主半的探活遇到 AUTH_REQUIRED 会自动 exchangeCookie
            await request(`/hosts/${encodeURIComponent(hostId)}/probe`, { method: 'POST' })
          } catch {
            /* 探活失败就按原错误抛，别把探活的错盖掉真正原因 */
          }
          return remoteFetch(hostId, path, options, { retried: true })
        }
        throw error
      }
    }

    /**
     * 只读端点：不触发「写后同步」（浏览目录时每点一次都探活太重）。
     * 其余端点由宿主半在 RPC 成功后回写快照（peers.applyLocalEcho），
     * 客户端只需重拉 `/state`。
     */
    const REMOTE_READ_ENDPOINTS = new Set([
      'directoryPicker/list',
      // 模型目录读端点；旧名 `session/modelCatalog` 仅用于异常回退，都不能触发写后同步
      'session/modelCatalog',
      'models/catalog',
      // 每次渲染一张远端图片都会读一次，绝不能触发写后同步
      'session/attachment',
    ])

    // 改名已经由宿主半就地回写快照；立刻探活反而可能抢在远端列表投影之前
    // 用旧标题覆盖回写（fork 后标题偶尔停在源会话名）。留给下一轮 5s 探活对账。
    const REMOTE_QUIET_ENDPOINTS = new Set(['session/rename'])

    /** 远端写操作（走白名单 RPC 代理），返回 `value`；失败抛错 */
    async function remoteRpc(hostId, endpoint, args) {
      const result = await remoteFetch(hostId, `/hosts/${encodeURIComponent(hostId)}/rpc`, {
        method: 'POST',
        body: JSON.stringify({ endpoint, args: wireAddress(hostId, args ?? {}) }),
      })
      return result?.value
    }

    /**
     * 远端会话标题对账。
     *
     * 主视图标题 / 文档标题读的是 `binding.summary`，它只在 openRemote 时构造一次；
     * `/state` 刷新拿到新名字后如果不回写，标题会停在打开时的旧名，必须重开会话。
     * 这里按 rawId 找到对应 binding，把最新标题写回去。
     */
    const remoteBindings = new Map()

    /**
     * 远端会话的完成/失败记录（官方 reading 记录的联邦版）。
     *
     * 宿主半在探活时从远端 `session/page` 的最后一个 `turn/end` 推导记录，并把
     * 它挂在 `/state` 的会话行上。当前官方 `uiSession.sessionStatus` 由
     * `dsh-client-ui-session-status` 提供，`installRemoteStatusOverlay` 会把远端
     * 记录合进官方状态表；这里既是合并的数据源，也供官方行首插槽后备——状态表
     * 补丁没装上时，仍用 `sidebar.session.row.leading` 画一个和原生一致的
     * StateDot。running 仍由官方行自己渲染，插槽只在 idle 行出现。
     *
     * 记录只存在内存里，刷新后由 `/state` 重新灌入。
     */
    let remoteReading = new Map()
    const remoteReadingListeners = new Set()
    // 官方 list 快照的合并缓存键。只在合成 binding 的 mainView 归属变化时
    // 失效：每次 retain/release 都失效会让 useSessions 在引用切换期间反复
    // 重渲染，官方会把仍在用的 reference 当成已释放。
    let sessionListVersion = null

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
      if (!record) throw new Error('远端未返回有效的阅读状态')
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
        // 旧 Host 没有该端点时退回插件自己的兼容记录。
        await sendRemoteReading(entry, action)
      } catch (error) {
        console.warn('[multihost] 远端已读状态同步失败', error)
      }
    }

    function isRemoteSessionViewing(rawId) {
      try {
        const uiSession = typeof serviceLookup === 'function' ? serviceLookup('uiSession') : null
        return uiSession?.current?.value?.key === rawId
      } catch {
        return false
      }
    }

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
            })
          }
        }
      }
    }

    //#region 共享 /state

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
          syncRemoteReading(state)
          syncRemoteSummaries(state)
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
     * `/state` → 官方快照形状。
     *
     * 分组开着时主机行本身就是来源，工作区标题只写名字（第二行没有位置放
     * 「· 主机名」这种后缀）；用户把分组方式切到平铺时节点会退化成一列，
     * 那时才补「· host 名」，否则两台机器上的同名工作区无法区分。
     */
    function federationSnapshot(state) {
      const workspaces = []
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
              ...(typeof workspace.cwd === 'string' && workspace.cwd ? { cwd: workspace.cwd } : {}),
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
                || (remoteBindings.get(virtualSessionId(host.hostId, session.rawId))?.retention?.info?.retainedBy?.mainView ?? 0) > 0),
          )
          if (!registered && !visible) continue
          const name = workspace.name ?? tr('tree.ungrouped')
          // 远端「未分组」桶（workspaceId 为 null 的合成组）：
          // - 分组模式下挂到主机根下面（path 是 `host-a:/未分组`），否则会画在顶层，
          //   和「本机 / 远端主机」并排，看不出这些会话属于哪台机器；
          // - 不设 createdAt：官方用它决定要不要画悬停卡，缺省就不画，
          //   免得暴露 `host-a:/未分组` 这种只为嵌套而造的伪路径。
          const ungrouped = workspace.ungrouped === true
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
                    typeof workspace.createdAt === 'string' ? workspace.createdAt : new Date(0).toISOString(),
                }),
            __multihostHostId: host.hostId,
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
      return { workspaces, sessions, archivedSessionIds, pinnedSessionIds }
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
      const sessions = typeof ctx?.get === 'function' ? ctx.get('sessions') : ctx?.sessions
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
        if (a.path !== b.path || a.createdAt !== b.createdAt) return false
        if (a.sessionIds.join('\n') !== b.sessionIds.join('\n')) return false
      }
      for (const [id, row] of next.sessions) {
        const other = current.sessions.get(id)
        if (!other) return false
        if (other.title !== row.title || other.displayTitle !== row.displayTitle) return false
        if (other.running !== row.running || other.updatedAt !== row.updatedAt) return false
        // blank 影响官方中栏的空态/首次提交判定；它变化时也必须让 list 失效。
        if (other.blank !== row.blank) return false
        // 子代理行的 token 数/耗时一直在变：不比较就会冻在首次投影的值上。
        if (row.__multihostSubagent && other.projectionSig !== row.projectionSig) return false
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
        const workspaces = typeof ctx?.get === 'function' ? ctx.get('workspaces') : ctx?.workspaces
        workspaces?.model?.invalidate?.()
      } catch (error) {
        console.warn('[multihost] 通知官方工作区 store 失败', error)
      }
      try {
        const sessions = typeof ctx?.get === 'function' ? ctx.get('sessions') : ctx?.sessions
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
      const workspaces = typeof ctx?.get === 'function' ? ctx.get('workspaces') : ctx?.workspaces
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
      model.buildSnapshot = wrapped
      model.__multihostFederated = true
      federationRestores.push(() => {
        if (model.buildSnapshot !== wrapped) return
        model.buildSnapshot = original
        delete model.__multihostFederated
        model.invalidate?.()
      })
      model.invalidate?.()
      return true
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

    /**
     * 远端会话投影：`session/control` 的 baseline/projection 帧落在这里。
     * 键是远端 sessionId，值是投影表（`userQuestions` / `inbox` / `plan` / `subagentCatalog`…）。
     */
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

    /** 会话归属：联邦快照优先，其次 `/state` 的 reading 记录；未知返回 null。 */
    function remoteStatusOwnerOf(sessionId) {
      return federated.sessions.get(sessionId)?.__multihostHostId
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
        runningOf: (sessionId) => federated.sessions.get(sessionId)?.running === true,
        hasSession: (sessionId) => federated.sessions.has(sessionId),
      })
      remoteStatusCache = { base, version: remoteStatusVersion, value }
      return value
    }

    /**
     * 把远端 reading/status 合进官方 `uiSession.sessionStatus` 快照。
     * 官方行首点读这张表；补丁装不上时，由 `RemoteCompletionDot` 在行首插槽后备。
     */
    function installRemoteStatusOverlay(ctx, registerDispose) {
      // `ctx.get` 读服务不需要 inject；直接读 `uiSession.sessionStatus`
      // 会触发 Cordis 的 inject 门（cannot get property ... without inject）。
      const status = typeof ctx?.get === 'function' ? ctx.get('uiSession.sessionStatus') : null
      if (!status || typeof status.getSnapshot !== 'function' || typeof status.subscribe !== 'function') return false
      if (status.__multihostPatched) return true
      if (typeof status.mark !== 'function') return false
      const originalGetSnapshot = status.getSnapshot.bind(status)
      const originalSubscribe = status.subscribe.bind(status)
      const originalMark = status.mark.bind(status)
      status.getSnapshot = () => mergeRemoteStatus(originalGetSnapshot())
      status.subscribe = (listener) => {
        const off = originalSubscribe(listener)
        remoteStatusListeners.add(listener)
        return () => {
          off()
          remoteStatusListeners.delete(listener)
        }
      }
      status.mark = async (sessionId, unread) => {
        const hostId = federated.sessions.get(sessionId)?.__multihostHostId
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
      status.__multihostPatched = true
      console.info('[multihost] 远端会话状态表已接管')
      registerDispose?.(() => {
        if (status.getSnapshot !== undefined) status.getSnapshot = originalGetSnapshot
        status.subscribe = originalSubscribe
        status.mark = originalMark
        delete status.__multihostPatched
      })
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
    /** 联邦补丁的还原函数：卸载插件时必须把官方 store/服务恢复原样。 */
    const federationRestores = []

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
          federatedProjections.set(virtualSessionId(hostId, sessionId), { ...(block.values ?? {}) })
        }
      } else if (frame.type === 'projection') {
        const sessionId = frame.sessionId && virtualSessionId(hostId, frame.sessionId)
        if (typeof sessionId !== 'string' || !sessionId) return
        // 远端 `session/control` 的 projection 帧是**批量**的：
        // `{type:'projection', sessionId, seq, changes:[{key, val}, …]}`；
        // 这里同时兼容旧的单键 `{key, value}` 形状。只认单键会把批量增量帧
        // 整帧丢掉，投影只能等 1s 轮询刷新，控制流就白建了。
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
          next[change.key] = change.val
        }
        federatedProjections.set(sessionId, next)
      } else {
        return
      }
      syncRemotePending()
      // 已打开的会话立刻更新 binding 的投影面；未打开的等打开时 seed。
      for (const [sessionId, binding] of remoteBindings) {
        const values = federatedProjections.get(sessionId)
        if (values && typeof binding.seedProjections === 'function') binding.seedProjections(values)
      }
      try {
        const sessions = typeof ctx?.get === 'function' ? ctx.get('sessions') : ctx?.sessions
        if (sessions?.__multihostVersion) sessions.__multihostVersion.n += 1
        notifySessionList(ctx)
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
            activeRequests.get(`${hostId}:${frame.eventId}`)?.abort(new Error('远端取消了请求'))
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
          // 0.3.0-rc.1 网关在新 `$events` 客户端连上时会把所有 pending 事件重投一遍；
          // 若旧代际的处理器不中止，旧卡片的 `answerQuestion` 会一直悬着，用户提交
          // 新卡片后 PendingInteractionDomain 回退显示旧卡（表现为“对话框不消失”）。
          for (const [key, controller] of socketRequests) {
            if (activeRequests.get(key) === controller) activeRequests.delete(key)
            if (!controller.signal.aborted) controller.abort(new Error('远端事件流已断开'))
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
        if (disposed || document.visibilityState === 'hidden') return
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

      const unsubscribeState = subscribeStateFeed((state, error) => {
        if (!state || error) return
        sync(state)
      })
      return () => {
        disposed = true
        unsubscribeState()
        for (const pending of retries.values()) clearTimeout(pending)
        retries.clear()
        for (const controller of activeRequests.values()) controller.abort(new Error('插件卸载'))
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
      if (!error || error.name === 'WorkspaceArchiveError') return error
      const remoteCode = typeof error.remoteCode === 'string' ? error.remoteCode : ''
      // gateway/* 是协议/连接层错误，不是远端业务拒绝，保持原样让官方走通用失败。
      if (!remoteCode || remoteCode.startsWith('gateway/')) return error
      const rpcError = { code: remoteCode, message: error.message ?? '' }
      if (error.details !== undefined) rpcError.details = error.details
      return Object.assign(new Error(error.message || remoteCode), {
        name: 'WorkspaceArchiveError',
        rpcError,
      })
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

      const viewOf = (workspaceId) => federated.workspaces.find((item) => item.workspaceId === workspaceId)
      const hostOfSession = (sessionId) => federated.sessions.get(sessionId)?.__multihostHostId
      const refresh = () => {
        // 写后立即刷新；共享 feed 的订阅者负责 syncFederation。
        void refreshStateFeed({ force: true })
      }
      const hostNameOf = (view) => hostStatus.get(view?.__multihostHostId)?.name ?? view?.title ?? '远端'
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
        target[name] = patched
        federationRestores.push(() => {
          if (target[name] === patched) target[name] = original
        })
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
                throw new Error('本地会话没有 updateQueue')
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
        if (!childId) throw new Error('远端没有返回 sessionId')
        if (!(await waitForFederatedSession(childId))) {
          // 子会话已经在 Host 上创建成功；这里不能因为 `/state` 晚一拍就抛错，
          // 否则官方 `forkAt` 的 catch 会把“打开子会话”整段跳过。
          if (!ensureFederatedChildRow(hostId, childId, sourceId, sourceTitle)) {
            throw new Error('分支会话没有出现在远端快照里')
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
      wrap(workspaces, 'rename', ([workspaceId, title]) => {
        const view = viewOf(workspaceId)
        if (!view) return undefined
        if (isHostRootView(view)) return rejectHostRoot()
        if (!view.__multihostRawWorkspaceId) return rejectSynthetic()
        return remote(view.__multihostHostId, 'workspace/rename', {
          request: { workspaceId: view.__multihostRawWorkspaceId, title },
        })
      })
      wrap(workspaces, 'delete', ([workspaceId]) => {
        const view = viewOf(workspaceId)
        if (!view) return undefined
        if (isHostRootView(view)) return rejectHostRoot()
        if (!view.__multihostRawWorkspaceId) return rejectSynthetic()
        return remote(view.__multihostHostId, 'workspace/delete', {
          request: { workspaceId: view.__multihostRawWorkspaceId },
        })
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
              if (typeof id !== 'string' || !id) throw new Error('远端没有返回 sessionId')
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
              throw new Error('远端会话没有出现在列表里')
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
        uiWorkspace.openWorkspace = patchedOpenWorkspace
        federationRestores.push(() => {
          if (uiWorkspace.openWorkspace === patchedOpenWorkspace) uiWorkspace.openWorkspace = originalOpenWorkspace
        })
      }

      workspaces.__multihostFedActions = true
      federationRestores.push(() => {
        delete workspaces.__multihostFedActions
      })
      return true
    }
    //#endregion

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
        reader.onerror = () => reject(reader.error ?? new Error('读取待上传文件失败'))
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
      let projectionValues = values ?? null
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
      const rpc = async (endpoint, args) => {
        if (!hostId) return { ok: false, error: { code: 'multihost/no-host', message: '远端会话没有 hostId' } }
        try {
          const value = await remoteRpc(hostId, endpoint, args)
          // 宿主半已在 RPC 成功后回写快照（applyLocalEcho）：广播让侧栏立刻
          // 反映 running 点 / 最近活动排序 / 改名，不必等 5s 探活
          if (!REMOTE_READ_ENDPOINTS.has(endpoint)) {
            window.dispatchEvent(new CustomEvent('multihost:refresh'))
          }
          return { ok: true, value }
        } catch (error) {
          return { ok: false, error: { code: error?.code ?? 'multihost/rpc-failed', message: String(error?.message ?? error) } }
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
          if (admitted.has(requestId)) scheduleObservedRetirement(requestId)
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
        settlements.delete(requestId)
        // 官方契约：带附件的发送会 await onRetire 的结算（reason==='observed' 才算成功）
        try {
          settlement?.onRetire?.({ reason, requestId })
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
        })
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
      const readOnlyFail = () => ({ ok: false, error: { code: 'multihost/unsupported', message: '远端暂不支持此操作' } })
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
          return { ok: false, error: { code: 'multihost/bad-attachment', message: '附件引用无效' } }
        }
        const result = await rpc('session/attachment', { request })
        if (!result.ok) return result
        const attachment = result.value?.attachment
        const encoded = typeof result.value?.data === 'string' ? result.value.data : ''
        if (!attachment?.attachmentId || !encoded) {
          return { ok: false, error: { code: 'multihost/bad-attachment', message: '远端附件响应缺 attachment/data' } }
        }
        try {
          return { ok: true, value: { attachment, data: base64ToBytes(encoded) } }
        } catch {
          return { ok: false, error: { code: 'multihost/bad-attachment', message: '附件 base64 解码失败' } }
        }
      }
      const session = {
        sessionId,
        projections,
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
        const message = String(error?.message ?? error ?? '远端会话正文加载失败')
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
        const merged = mergeSummaryPatch(current, patch, sessionSnapshot)
        const { summary: next, changed, retitled, snapshotPatch } = merged
        const hasSnapshotPatch = Object.keys(snapshotPatch).length > 0
        if (!changed && !hasSnapshotPatch) return
        if (changed) {
          self.summary = next
          patchListRow(ctx, sessionId, {
            title: next.title,
            displayTitle: next.displayTitle,
            updatedAt: next.updatedAt,
            blank: next.blank,
          })
          // `getSnapshot` 的合成行按 versionRef + base 引用做缓存；只换 summary
          // 不递增版本号，订阅者拿到的仍是旧缓存 → 面包屑不同步。先递增版本号，
          // 再按 forceSelect 的方式 set 一次，让 useSessions 的订阅者重算。
          // 只在标题真的变了时做：running/updatedAt 的变化用不着重算面包屑，
          // 频繁 set 会放大官方 store 的 Immer 噪声。
          if (retitled) {
            const sessions = typeof ctx?.get === 'function' ? ctx.get('sessions') : ctx?.sessions
            if (sessions?.__multihostVersion) sessions.__multihostVersion.n += 1
            notifySessionList(ctx)
          }
        }
        // 快照侧的两条规则（blank 只降不升 / running 只补开）独立于 summary 是否
        // 变化：远端 running 被误清后，/state 报的 running=true 常与 summary 已有值
        // 相同，早退会把补开一起吞掉，界面一直停在空闲。
        if (hasSnapshotPatch && sessionSnapshot) {
          sessionSnapshot = { ...sessionSnapshot, ...snapshotPatch }
          publishSession()
        }
        if (!changed) return
        // store 通知链路在远端绑定下不可靠（useSessions 的内部订阅拿不到），
        // 直接把浏览器标题也同步一次；只在确实是当前主视图时改。
        if ((counts.mainView ?? 0) > 0) {
          patchDocumentTitle(next.title)
          // 主视图面包屑读的是 uiSession 的主视图投影，通知一下让订阅者重算
          try {
            const uiSession = typeof ctx?.get === 'function' ? ctx.get('uiSession') : ctx?.uiSession
            if (typeof uiSession?.publishMain === 'function') uiSession.publishMain()
          } catch {
            /* 不阻塞 */
          }
        }
        publishSession()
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
      const marker = {}
      slots.__multihostSessionUiFilter = marker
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
      const hadOwnEntries = Object.prototype.hasOwnProperty.call(core, 'entries')
      const hadOwnEntriesOfSlot = Object.prototype.hasOwnProperty.call(core, 'entriesOfSlot')
      const patchedEntries = function entries(key) {
        const list = originalEntries.call(this, key)
        return filterRemoteSessionSlotEntries(list, isRemoteMain(), isSessionScoped(key))
      }
      const patchedEntriesOfSlot = function entriesOfSlot(key) {
        const list = originalEntriesOfSlot.call(this, key)
        return filterRemoteSessionSlotEntries(list, isRemoteMain(), isSessionScoped(key))
      }
      core.entries = patchedEntries
      core.entriesOfSlot = patchedEntriesOfSlot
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
      let lastRemote = isRemoteMain()
      const unsubscribe = current.subscribe(() => {
        const remote = isRemoteMain()
        if (remote === lastRemote) return
        lastRemote = remote
        bumpSessionSlots()
      })
      bumpSessionSlots()
      onDispose(() => {
        try {
          unsubscribe?.()
        } catch { /* 已卸载 */ }
        if (slots.__multihostSessionUiFilter === marker) delete slots.__multihostSessionUiFilter
        if (core.entries === patchedEntries) {
          if (hadOwnEntries) core.entries = originalEntries
          else delete core.entries
        }
        if (core.entriesOfSlot === patchedEntriesOfSlot) {
          if (hadOwnEntriesOfSlot) core.entriesOfSlot = originalEntriesOfSlot
          else delete core.entriesOfSlot
        }
        try {
          for (const [key, record] of core.records) {
            if (SESSION_SLOT_SCOPES.has(record.spec?.scope)) core.markDirty(key, record)
          }
          core.flush()
        } catch { /* 卸载阶段尽力还原 */ }
      })
      console.info('[multihost] 远端会话原生 UI 过滤已装')
      return true
    }

    /** 把远端绑定注册进 ISessions（在原型方法上包一层查找，不动内部 store） */
    function installRemoteSessions(ctx) {
      const sessions = typeof ctx.get === 'function' ? ctx.get('sessions') : ctx.sessions
      if (!sessions) return null
      const registry = sessions.__multihostRegistry ?? new Map()
      sessions.__multihostRegistry = registry
      const versionRef = sessions.__multihostVersion ?? { n: 0 }
      const restores = sessions.__multihostRestores ?? (sessions.__multihostRestores = [])
      const restoreMethod = (target, name, original, patched) => {
        if (target[name] !== patched) return
        if (original === undefined) delete target[name]
        else target[name] = original
      }
      /** 当前主视图的会话 id：供浏览器降级等「按会话归属」的入口使用。 */
      const markActiveSession = (id) => {
        if (typeof id === 'string' && id) sessions.__multihostActiveSession = id
      }
      sessions.__multihostVersion = versionRef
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
      sessions.__multihostRelease = releaseRegistry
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
          proto.retain = function retain(target, options) {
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
          const patchedRetain = proto.retain
          restores.push(() => restoreMethod(proto, 'retain', originalRetain, patchedRetain))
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
          proto.retainScope = function retainScope(id, source, facets, connected) {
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
          const patchedRetainScope = proto.retainScope
          restores.push(() => restoreMethod(proto, 'retainScope', originalRetainScope, patchedRetainScope))
        }
        if (typeof originalBinding === 'function') {
          proto.binding = function binding(id) {
            const fromRegistry = this.__multihostRegistry?.get(id)
            const result = fromRegistry ?? originalBinding.call(this, id)
            return result
          }
          const patchedBinding = proto.binding
          restores.push(() => restoreMethod(proto, 'binding', originalBinding, patchedBinding))
        }
        if (typeof originalRetainInfo === 'function') {
          proto.retainInfo = function retainInfo(id) {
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
          const patchedRetainInfo = proto.retainInfo
          restores.push(() => restoreMethod(proto, 'retainInfo', originalRetainInfo, patchedRetainInfo))
        }
        if (typeof originalScope === 'function') {
          proto.scope = function scope(id) {
            return this.__multihostRegistry?.get(id)?.ctx ?? originalScope.call(this, id)
          }
          const patchedScope = proto.scope
          restores.push(() => restoreMethod(proto, 'scope', originalScope, patchedScope))
        }
        if (typeof originalScopeOf === 'function') {
          // waterfall 处理器用 scopeOf(owner) 反查会话；远端 owner 走登记表。
          proto.scopeOf = function scopeOf(source) {
            const remote = agentTargets.get(source) ?? scopeMarker(source)
            if (typeof remote === 'string') return remote
            return originalScopeOf.call(this, source)
          }
          const patchedScopeOf = proto.scopeOf
          restores.push(() => restoreMethod(proto, 'scopeOf', originalScopeOf, patchedScopeOf))
        }
        if (typeof originalSessionOf === 'function') {
          proto.sessionOf = function sessionOf(ctx) {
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
          const patchedSessionOf = proto.sessionOf
          restores.push(() => restoreMethod(proto, 'sessionOf', originalSessionOf, patchedSessionOf))
        }
        if (typeof originalPublishRetention === 'function') {
          // publishRetention 会把 retentionSnapshot 的返回写回 list.set。对远端
          // 会话它拿到的是冻结的 EMPTY_RETAIN_INFO，会把我们的行覆盖掉；而且
          // list.set 收到含合成行的合并快照后，下游 Immer 订阅者会报错。远端行
          // 由 getSnapshot 合并注入，不需要也不允许写回真 store；本机会话不能
          // 跳过，否则本地 retainedBy 订阅者会停在旧值。
          proto.publishRetention = function publishRetention(id) {
            if (id != null && this.__multihostRegistry?.has(id)) return
            return originalPublishRetention.call(this, id)
          }
          const patchedPublishRetention = proto.publishRetention
          restores.push(() => restoreMethod(proto, 'publishRetention', originalPublishRetention, patchedPublishRetention))
        }
        proto.__multihostPatched = true
        restores.push(() => {
          delete proto.__multihostPatched
        })
      }
      // 远端行通过 getSnapshot 合并注入，不写真 store：真 store（Immer）看到
      // 合成行会触发 "Immer minified error nr:2"，订阅者整个崩掉。
      // publishRetention 已在 proto 上被拦掉，但 list.set 仍可能收到含合成行的
      // 合并快照，这里在写入前把合成行剥掉。
      const listObj = sessions.list
      if (listObj && typeof listObj.set === 'function' && !listObj.__multihostSetPatched) {
        const originalSet = listObj.set
        const originalGetForSet = listObj.getSnapshot
        listObj.set = function set(next) {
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
        const patchedSet = listObj.set
        listObj.__multihostSetPatched = true
        restores.push(() => {
          if (listObj.set !== patchedSet) return
          listObj.set = originalSet
          delete listObj.__multihostSetPatched
        })
      }
      if (listObj && typeof listObj.getSnapshot === 'function' && !listObj.__multihostPatched) {
        const originalGet = listObj.getSnapshot
        let cachedBase = null
        let cachedVer = -1
        let cachedMerged = null
        listObj.getSnapshot = function getSnapshot() {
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
            merged.byId[id] = row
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
        const patchedGetSnapshot = listObj.getSnapshot
        listObj.__multihostPatched = true
        restores.push(() => {
          if (listObj.getSnapshot !== patchedGetSnapshot) return
          listObj.getSnapshot = originalGet
          delete listObj.__multihostPatched
        })
      }
      const restore = () => {
        for (const fn of restores.splice(0).reverse()) {
          try {
            fn()
          } catch (error) {
            console.warn('[multihost] 还原 ISessions 补丁失败', error)
          }
        }
        registry.clear()
        sessionListVersion = null
        delete sessions.__multihostRegistry
        delete sessions.__multihostVersion
        delete sessions.__multihostRelease
        delete sessions.__multihostActiveSession
        delete sessions.__multihostActiveHost
        if (sessions.__multihostRestore === restore) {
          delete sessions.__multihostRestore
          delete sessions.__multihostRestores
        }
      }
      if (typeof sessions.__multihostRestore !== 'function') sessions.__multihostRestore = restore
      return sessions
    }

    //#region 样式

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

    //#endregion

    //#region 小工具

    function statusColor(status) {
      if (status === 'online') return 'var(--dsw-alias-state-success-primary, #2ea043)'
      if (status === 'auth-required') return 'var(--dsw-alias-state-warn-primary, #d29922)'
      if (status === 'disabled') return 'var(--dsw-alias-label-tertiary, #8b949e)'
      return 'var(--dsw-alias-state-error-primary, #cf222e)'
    }

    function statusLabel(status) {
      return tr(`state.${status}`)
    }

    const PICKER_ADD_WORKSPACE = '::add-workspace'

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
     * @returns {Array<{hostId:string,title:string,rows:Array<object>}>}
     */
    function groupWorkspacePicks(items, grouped) {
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
          : root.title || hostStatus.get(hostId)?.name || hostId
        ensure(hostId, title)
      }
      for (const row of rows) {
        const hostId = typeof row.__multihostHostId === 'string' && row.__multihostHostId ? row.__multihostHostId : 'local'
        const fallback = hostId === 'local' ? tr('host.local') : hostStatus.get(hostId)?.name || hostId
        ensure(hostId, fallback).rows.push(row)
      }
      return order.filter((group) => group.rows.length > 0)
    }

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
     * 设置页里只剩下目录选择器复用的两个内联样式；其余外观全走注入的
     * `dshp-set-*` / `dshp-host-*` 类名，跟着 `--dsw-*` token 走浅色/深色主题。
     */
    const styles = {
      smallButton: { font: 'inherit', fontSize: 12, lineHeight: 1.4, color: 'inherit', background: 'transparent', border: '1px solid rgba(128,128,128,0.32)', borderRadius: 6, padding: '3px 9px', cursor: 'pointer', whiteSpace: 'nowrap', flex: '0 0 auto' },
      muted: { opacity: 0.55, fontSize: 11 },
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

    const EMPTY_HOST_FORM = { name: '', origin: '', token: '', allowSelfSigned: false }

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
    const ASSET_PROXY_PATHS = new Set(['/api/changes.summary', '/api/changes.diff', '/api/changes.open'])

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

    const OPEN_IN_APP_OPEN_ROUTE = '/open-in-app/open'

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
              message: typeof response?.message === 'string' && response.message ? response.message.slice(0, 300) : '时间线请求失败',
            },
          }
        } catch (error) {
          return {
            ok: false,
            error: {
              code: typeof error?.code === 'string' && error.code ? error.code : 'multihost/timeline-failed',
              message: String(error?.message ?? error ?? '时间线请求失败').slice(0, 300),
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

    function apply(ctx) {
      console.info('[multihost] client build', BUILD)

      // 模型目录按「当前主视图 Host」取数：官方 ModelCatalogDirectory 调的是
      // `models/catalog`（不是旧名 `session/modelCatalog`），而它没有 sessionId。
      // `catalogLoadHost` 只在官方目录 load() 期间置位，避免设置页读本机模型
      // 配置时被误路由到远端。
      let catalogLoadHost = null
      // 应用级资源账本：补丁、轮询定时器、样式、远端绑定都必须能在卸载时
      // 还原/释放，否则重载插件会留下残留的全局拦截（第二次 apply 还会因为
      // `__multihostPatched` 直接跳过安装）。
      const disposers = []
      const timers = new Set()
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

      ctx.effect(() => {
        injectStyles()
        return () => {
          document.getElementById(STYLE_ID)?.remove()
          // 离线主机的图标规则是按 /state 动态生成的，跟着插件一起撤。
          document.getElementById(OFFLINE_STYLE_ID)?.remove()
          offlineHostsKey = null
        }
      }, 'multihost: styles')

      // 主机行：离线时点它给提示，右键不弹工作区菜单（委托监听）。
      ctx.effect(() => installHostRowDelegates(), 'multihost: host row delegates')

      // 官方交付物卡片 / review 页签按会话读本机路由；远端会话改走宿主半转发。
      ctx.effect(() => {
        const restore = installRemoteAssetProxy()
        return () => restore?.()
      }, 'multihost: asset proxy')

      // 官方会话头部/菜单的「在应用中打开 → VS Code」：远端 cwd 交给本机
      // VS Code 的 Remote-SSH URI handler。只改这一条请求，其他 app 不动。
      ctx.effect(() => {
        const restore = installVscodeOpenProxy(ctx)
        return () => restore?.()
      }, 'multihost: vscode open proxy')

      // 时间线写通道（/timeline）：远端会话的编辑转发给会话所属 Host。
      // connection 服务可能晚于插件就绪（且只有启用时间线插件时才会被调用），
      // 用 pollUntil 等它出现；装上之后本机时间线/其他 RPC 通道完全不受影响。
      ctx.effect(() => {
        let restore = null
        pollUntil(() => {
          restore = installTimelineProxy(ctx)
          return Boolean(restore)
        }, 'timeline proxy')
        return () => {
          restore?.()
          restore = null
        }
      }, 'multihost: timeline proxy')

      ctx.effect(() => () => {
        for (const timer of timers) clearInterval(timer)
        timers.clear()
        for (const fn of disposers.splice(0).reverse()) {
          try {
            fn()
          } catch (error) {
            console.warn('[multihost] 卸载清理失败', error)
          }
        }
        try {
          const sessions = typeof ctx.get === 'function' ? ctx.get('sessions') : ctx.sessions
          sessions?.__multihostRestore?.()
        } catch (error) {
          console.warn('[multihost] 还原 ISessions 补丁失败', error)
        }
        for (const restore of federationRestores.splice(0).reverse()) {
          try {
            restore()
          } catch (error) {
            console.warn('[multihost] 还原联邦补丁失败', error)
          }
        }
        for (const binding of [...remoteBindings.values()]) {
          try {
            binding.dispose?.()
          } catch (error) {
            console.warn('[multihost] 远端绑定释放失败', error)
          }
        }
        remoteBindings.clear()
        remoteReading.clear()
      }, 'multihost: patches')

      ctx.effect(() => ctx.locale.register(NS, { zh, en }), 'multihost: dictionaries')
      try {
        translate = ctx.locale.bind(NS)
      } catch {
        translate = (key) => zh[key] ?? en[key] ?? key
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
      serviceLookup = serviceOf

      /**
       * 客户端私有兼容层。
       *
       * 这些 patch 依赖官方未公开的 store / service 形状，集中在这里，
       * 便于按 dsh 版本审计和整体卸载；apply 其余部分只做装配。
       */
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
            const binding = sessionId ? remoteBindings.get(sessionId) : null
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
          right.openTab = patched
          right.__multihostBrowserGuard = true
          onDispose(() => {
            if (right.openTab === patched) right.openTab = original
            delete right.__multihostBrowserGuard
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
            const binding = remoteBindings.get(sessionId)
            if (!binding) return original.call(this, sessionId, file, name, signal, onProgress)
            const aborted = () => ({ ok: false, error: { code: 'multihost/aborted', message: '上传已取消' } })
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
          service.upload = patched
          service.__multihostUpload = true
          onDispose(() => {
            if (service.upload === patched) service.upload = original
            delete service.__multihostUpload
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
                close(Object.assign(new Error(String(message.error?.message ?? '远端终端流失败')), {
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
              if (done) throw new Error('远端终端流已结束')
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
              if (consumed) throw new Error(`multihost: ${endpoint} stream has one consumer`)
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
            failureMessage: '远端会话历史流失败',
            failureCode: 'multihost/follow-failed',
            uplinkMessage: 'multihost: session/follow 是只读流，不支持上行',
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
            failureMessage: '远端后台任务流失败',
            failureCode: 'multihost/jobs-failed',
            uplinkMessage: 'multihost: 后台任务流是只读的，不支持上行',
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
            failureMessage: '远端 forge 面板流失败',
            failureCode: 'multihost/forge-failed',
            uplinkMessage: 'multihost: forge 面板流是只读的，不支持上行',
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
              const sessionId =
                typeof args?.[0] === 'string'
                  ? args[0]
                  : typeof args?.[0]?.sessionId === 'string'
                    ? args[0].sessionId
                    : typeof args?.[0]?.address?.sessionId === 'string'
                      ? args[0].address.sessionId
                      : typeof args?.[0]?.childSessionId === 'string'
                        ? args[0].childSessionId
                        : null
              let binding = sessionId ? remoteBindings.get(sessionId) : null
              if (!binding && sessionId) {
                // 子代理选模型等入口拿得到 childSessionId，但父面板不一定已经
                // retain 过子会话；联邦行本身带 hostId，足够做一次远端 RPC。
                const info = federated.sessions.get(sessionId)
                if (info?.__multihostHostId) binding = { hostId: info.__multihostHostId }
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
              if (endpoint === 'models/catalog' && catalogLoadHost) {
                binding = { hostId: catalogLoadHost }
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
                return createRemoteFollowStream(binding.hostId, wireAddress(binding.hostId, args?.[0] ?? {}))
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
                  ?? federated.sessions.get(typeof request?.sessionId === 'string' ? request.sessionId : '')?.__multihostHostId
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
                      throw new Error(`multihost: ${endpoint} 是远端只读流的占位实现，不支持上行`)
                    },
                    end: () => {},
                    dispose: () => {
                      disposed = true
                      closeSource()
                      finish()
                    },
                    [Symbol.asyncIterator]() {
                      if (consumed) throw new Error(`multihost: ${endpoint} stream has one consumer`)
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
                  let throughSeq = Number.isFinite(askedCut) ? askedCut : null
                  if (throughSeq === null) {
                    const projections = await remoteRpc(binding.hostId, 'session/projections', {
                      request: { sessionId: addressId ?? sessionId },
                    })
                    const asOfSeq = Number(projections?.asOfSeq)
                    if (!Number.isFinite(asOfSeq)) throw new Error('远端 session/projections 没有给出 asOfSeq')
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
            service.invokeRemote = patched
            service.__multihostInvoker = true
            onDispose(() => {
              if (service.invokeRemote === patched) service.invokeRemote = original
              delete service.__multihostInvoker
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

      installClientCompat()

      // 官方模型目录是页面级单例（dsh-client-ui-model-selection 的
      // ModelCatalogDirectory）：load() 一旦 ready 就不再请求 modelCatalog。
      // 单 Host 时没影响；联邦后同一份目录会被所有 Host 复用——切到另一台
      // 会话仍显示上一台的模型，远端改了模型配置（或重启后目录变了）也不会
      // 刷新，点旧条目就报 session/model-unavailable。这里在官方 load() 前按
      // 「当前主视图 Host + 新鲜度」作废目录，让它重新走一次
      // remote.models.catalog()（路由见上面的 namespace 拦截；旧 Host 的端点
      // 兼容在宿主半完成）。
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
        catalog.load = patched
        catalog.__multihostHostScoped = true
        onDispose(() => {
          if (catalog.load === patched) catalog.load = originalLoad
          delete catalog.__multihostHostScoped
          catalogOwner = { host: null, at: 0 }
        })
        return true
      }
      pollUntil(installModelCatalogFreshness, '模型目录按 Host 刷新')

      // 联邦模式：官方 store 的读路径补丁 + 单一 /state 轮询。
      // 官方侧栏不会挂载 usePeerState，因此由这里的共享 feed 统一拉取；
      // 组件/控制流只订阅，不再各起 interval。
      const stopStateFeed = startStateFeed()
      onDispose(stopStateFeed)
      pollUntil(() => installFederatedWorkspaces(ctx), '官方工作区快照')
      pollUntil(() => Boolean(installRemoteSessions(ctx)), 'ISessions 联邦补丁')
      pollUntil(() => installRemoteConversationUiFilter(ctx, onDispose), '远端会话原生 UI 过滤')
      pollUntil(() => installRemoteStatusOverlay(ctx, onDispose), '远端会话状态表')
      installRemoteCompletionSlot(ctx)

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
          const keep = keepGroupsForCurrent(federated.workspaces, current)
          const keepKey = [...keep].sort().join('\n')
          const shapeKey = federated.workspaces.map((workspace) => workspace.workspaceId).filter(Boolean).join('\n')
          const expandKeep = keepKey !== lastKeepKey || shapeKey !== lastShapeKey
          lastKeepKey = keepKey
          lastShapeKey = shapeKey
          collapseRemoteGroups(
            uiWorkspace,
            serviceOf('workspaces'),
            federated.workspaces.map((workspace) => workspace.workspaceId),
            false,
            keep,
            expandKeep,
          )
        }, 250)
      }
      onDispose(() => {
        if (collapseTimer !== null) clearTimeout(collapseTimer)
      })
      const stopFederatedState = subscribeStateFeed((state, error) => {
        if (!state || error) return
        syncFederation(ctx, state)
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
              const wasEnabled = readHostGroupsEnabled()
              writeHostGroupsEnabled(true)
              // 从平铺切回来时投影要立刻重建，否则最多要等下一轮 5s 探活。
              if (!wasEnabled) window.dispatchEvent(new CustomEvent('multihost:refresh'))
            } else if (readHostGroupsEnabled()) {
              writeHostGroupsEnabled(false)
              window.dispatchEvent(new CustomEvent('multihost:refresh'))
            }
            return original.call(this, mode, ...rest)
          }
          view.setGroupBy = patched
          view.__multihostHostGroupHook = true
          onDispose(() => {
            if (view.setGroupBy === patched) view.setGroupBy = original
            delete view.__multihostHostGroupHook
          })
        }
        if (readHostGroupsEnabled()) view.setGroupBy('workspace-tree')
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
        void remoteFetch(hostId, `/hosts/${encodeURIComponent(hostId)}/probe`, {
          method: 'POST',
          body: '{}',
        }).catch(() => {})
      }

      // 只读端点不该触发写后同步（浏览目录时每点一次都探活太重）
      // —— 常量在模块级（绑定里的 rpc 也要用）

      const callRemoteRpc = async (hostId, endpoint, args) => {
        const value = await remoteRpc(hostId, endpoint, args)
        if (!REMOTE_READ_ENDPOINTS.has(endpoint) && !REMOTE_QUIET_ENDPOINTS.has(endpoint)) {
          syncHostStateAfterWrite(hostId)
        }
        return value
      }

      // 联邦模式下官方侧栏的菜单/新建/拖拽都会落到本机服务上，必须在它们
      // 拿到远端 id 时改投——否则会拿远端 cwd 在本机建会话、把远端 sessionId
      // 写进本机归档集合。服务可能晚于插件就绪，所以继续用 pollUntil。
      pollUntil(() => installFederatedActions(ctx, callRemoteRpc), '联邦写操作代理')
      const stopControl = startControlBridge(ctx)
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
          throw new Error('sessions.rename 不可用')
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
          request(`/hosts/${encodeURIComponent(hostId)}/sessions/${encodeURIComponent(rawSessionId(hostId, sessionId))}/rename`, {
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
          if (!uiWorkspace?.listDirectory) throw new Error('本机目录服务不可用')
          return uiWorkspace.listDirectory(path)
        },
        listRemoteDir: (hostId, path) =>
          callRemoteRpc(hostId, 'directoryPicker/list', path ? { path } : {}),
        // 桌面端合成的 picker 是 native 能力（没有 list）：直接弹系统目录对话框
        pickLocalDir: async () => {
          const desktop = globalThis.__DSH_DIRECTORY_PICKER__
          if (desktop?.pick) return desktop.pick()
          const uiWorkspace = serviceOf('uiWorkspace')
          if (!uiWorkspace?.pickDirectory) throw new Error('本机目录选择不可用')
          return uiWorkspace.pickDirectory()
        },
        // 官方 `createWorkspace` 契约：入参是 `{ path }`（ui-workspace 的
        // WorkspacePickFlow 就按这个形状调）。这里再包一层 `{ path }` 会把
        // 路径变成 `{path:{path:…}}`，远端回 `wire field "request" failed
        // boundary validation`——新会话下拉里「添加工作区」就是这么坏的。
        createLocalWorkspace: (input) => callOn('workspaces', 'create', input),
        createRemoteWorkspace: (hostId, path) =>
          callRemoteRpc(hostId, 'workspace/create', { request: { path } }),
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
      const hostNameOf = (hostId) => hostStatus.get(hostId)?.name ?? hostId
      const OfficialDirectoryFlow = (props) => {
        if (!props?.open) return null
        return React.createElement(WorkspaceAddDialog, {
          open: true,
          onClose: () => props.onCancel?.(),
          listLocal: (path) => services.listLocalDir(path),
          listRemote: (hostId, path) => services.listRemoteDir(hostId, path),
          pickLocal: () => services.pickLocalDir(),
          createRemote: (hostId, path) => services.createRemoteWorkspace(hostId, path),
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
      for (const hole of ['sidebar.workspaces.directoryFlow', 'conversation.hero.workspace.directoryFlow']) {
        ctx.slots.inject(hole, () => {
          try {
            return ctx.slots.register({ name: hole, priority: -1 }, OfficialDirectoryFlow)
          } catch (error) {
            console.error(`[multihost] ${hole} 注册失败`, error)
            return undefined
          }
        })
      }

      // 0b) 新会话「选择工作区」下拉：官方 picker 会把合成 hostroot 当
      // 普通工作区列出来。这里顶替同一个 single 座位，但只换数据展示：
      // hostroot 变成不可点的 label，真实工作区缩进在主机标题下。
      // 仍用官方 Menu；「添加工作区」复用本插件的 WorkspaceAddDialog。
      ctx.slots.inject('conversation.hero.workspace', () => {
        try {
          return ctx.slots.register(
            {
              name: 'conversation.hero.workspace',
              priority: -1,
              locale: NS,
              // 官方 picker 通过 inject 拿 createWorkspace；替换后仍需它建
              // 本机工作区。远端创建由 WorkspaceAddDialog 自己走 RPC。
              inject: () => ({
                createWorkspace: services.createLocalWorkspace,
                multihostServices: services,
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

      // 2) 设置分区（同样在 inject 回调里自己包 try-catch）
      ctx.slots.inject('settings.section', () => {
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

      // 设置导航图标：settings.section.icon 按 section id 匹配，官方设置页以
      // `only: row.id` 渲染该座位（见 dsh-client-ui-settings-general）。
      ctx.slots.inject('settings.section.icon', () => {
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
        federationSnapshot,
        wireAddress,
        buildListSetPayload,
        pruneStaleBindings,
        keepGroupsForCurrent,
        retryDelayFor,
        admittedQueueRequestIds,
        lastTurnLifecycle,
        hasWaitingQueue,
        mergeSummaryPatch,
        sameIdSet,
        sameFederation,
        remotePendingKindOf,
        mergeRemoteStatusEntries,
        applyRemoteStatusFrame,
        remoteStatusRecord,
        remoteStatusByHostSnapshot,
        shouldRetryWithoutAgentPreset,
        asWorkspaceArchiveError,
        findReusableBlank,
        applyBytesAtPath,
        groupWorkspacePicks,
        notifySessionList,
        createRemoteBinding,
        attachmentRequest,
        filterRemoteSessionSlotEntries,
        planTimelineCall,
        startStateFeed,
        startControlBridge,
      }
    }
    return module.exports
  },
})
