/**
 * dsh-multihost — 客户端共享基础 chunk（client.core.js）。
 *
 * chunk 入口：window.__ModuleLoader__.load({ id: 'dsh-multihost', chunk: 'client.core.js', factory(require) })
 * 工厂不 require 任何外部模块、无顶层副作用，只导出 createCore。
 *
 * createCore(options = {}) 由入口调用一次，把返回对象传给其他 chunk 共享；
 * 每个实例内的翻译函数、service 查找器与会话请求闭包都是单例状态。
 *
 * 接受的依赖（均可省略）：
 *   window          window 兼容对象；用于 localStorage、fetch 默认值与 FileReader（默认 globalThis）
 *   document        保留给入口统一传参；core 不触碰 DOM
 *   fetchImpl       自定义 fetch（默认在调用时动态取 window.fetch，保证运行时 patch 生效）
 *   translate       初始翻译函数（默认 key => key）
 *   serviceLookup   初始 service 查找函数（默认 () => null）
 *
 * 返回的 API：
 *   常量     NS, API, BUILD, STYLE_ID, OFFLINE_STYLE_ID, CSS,
 *            REMOTE_READ_ENDPOINTS, REMOTE_QUIET_ENDPOINTS
 *   文案     zh, en, tr(key, params),
 *            setTranslate(fn) / setServiceLookup(fn)（返回旧函数便于恢复）,
 *            lookupService(name)
 *   身份     virtualSessionId(hostId, rawId), rawSessionId(hostId, id),
 *            virtualEnvironmentId(hostId, rawId), parseVirtualEnvironmentId(id),
 *            virtualizeProjectionValues(hostId, values), wireAddress(hostId, value)
 *   传输     request(path, options), remoteFetch(hostId, path, options, { retried }),
 *            remoteRpc(hostId, endpoint, args)
 *   错误     remoteFailureResult(error, fallback), asNamedRemoteError(error, name, operation)
 *   存储     readStorage(key, fallback = null, unavailable = fallback), writeStorage(key, value),
 *            removeStorage(key)
 *   字节     applyBytesAtPath(target, path, base64), base64ToBytes(base64),
 *            fileToBase64(file)
 */

window.__ModuleLoader__.load({
  id: 'dsh-multihost',
  chunk: 'client.core.js',
  factory(require) {
    const module = { exports: {} }
    const exports = module.exports

    // 联邦层的会话主键必须包含 Host；只有跨越远端协议边界时才还原 raw id。
    const virtualSessionId = (hostId, rawId) => `multihost:${hostId}:sess:${rawId}`
    function rawSessionId(hostId, id) {
      if (typeof id !== 'string' || !id.startsWith('multihost:')) return id
      const prefix = `multihost:${hostId}:sess:`
      if (!hostId || !id.startsWith(prefix)) throw new Error('Session belongs to another host')
      const raw = id.slice(prefix.length)
      if (!raw || raw.startsWith('multihost:')) throw new Error('Invalid virtual session ID')
      return raw
    }

    // 工作区环境 id 也做虚拟化：不同 Host 的 environmentId 会撞。
    const virtualEnvironmentId = (hostId, rawId) => `multihost:${hostId}:env:${rawId}`
    function parseVirtualEnvironmentId(id) {
      const match = /^multihost:([^:]+):env:(.+)$/.exec(String(id ?? ''))
      if (!match || !match[2] || match[2].startsWith('multihost:')) return null
      return { hostId: match[1], rawId: match[2] }
    }

    /**
     * 投影值里的跨会话引用改写成联邦虚拟 ID。
     *
     * 官方 UI 按 `id` 在 `sessions.list.byId` / `projectionsBySession` 里查会话：
     * 子代理目录项（`subagentCatalog[].id`）、侧聊列表（`sideConversations`）、
     * 分叉谱系（`forkLineage.sourceSessionId`）都必须与联邦行的虚拟 ID 一致。
     * 已经虚拟化的值保持不变，因此可反复调用。
     *
     * @param {string} hostId 所属 Host。
     * @param {object} values 单会话投影值表。
     * @returns {object} 转换后的值表；无需改动时返回原对象。
     */
    function virtualizeProjectionValues(hostId, values) {
      if (!hostId || !values || typeof values !== 'object' || Array.isArray(values)) return values
      const sessionRef = (id) => {
        if (typeof id !== 'string' || !id) return id
        return id.startsWith('multihost:') ? id : virtualSessionId(hostId, id)
      }
      let next = null
      const replace = (key, value) => {
        if (next === null) next = { ...values }
        next[key] = value
      }
      if (Array.isArray(values.subagentCatalog)) {
        let changed = false
        const entries = values.subagentCatalog.map((entry) => {
          if (!entry || typeof entry !== 'object' || typeof entry.id !== 'string') return entry
          // 外部执行没有本地子会话行，id 只用作名称回退，不参与摘要查找。
          if (entry.mode === 'external') return entry
          const id = sessionRef(entry.id)
          if (id === entry.id) return entry
          changed = true
          return { ...entry, id }
        })
        if (changed) replace('subagentCatalog', entries)
      }
      if (Array.isArray(values.sideConversations)) {
        let changed = false
        const ids = values.sideConversations.map((id) => {
          const nextId = sessionRef(id)
          if (nextId !== id) changed = true
          return nextId
        })
        if (changed) replace('sideConversations', ids)
      }
      const lineage = values.forkLineage
      if (lineage && typeof lineage === 'object' && typeof lineage.sourceSessionId === 'string') {
        const sourceSessionId = sessionRef(lineage.sourceSessionId)
        if (sourceSessionId !== lineage.sourceSessionId) {
          replace('forkLineage', { ...lineage, sourceSessionId })
        }
      }
      return next ?? values
    }

    // 只处理协议地址字段，不扫描消息、文件、工具参数或时间线内容。
    function wireAddress(hostId, value) {
      if (!value || typeof value !== 'object') return value
      const wire = { ...value }
      for (const key of ['sessionId', 'parentSessionId', 'childSessionId', 'beforeSessionId', 'agentId', 'workspaceFileScopeId']) {
        if (typeof value[key] === 'string') wire[key] = rawSessionId(hostId, value[key])
      }
      for (const key of ['request', 'address']) {
        if (value[key] && typeof value[key] === 'object') wire[key] = wireAddress(hostId, value[key])
      }
      return wire
    }

    const NS = 'dsh-multihost'
    const API = '/dsh-multihost/api'
    const BUILD = '2026-11-24-ui'
    const STYLE_ID = 'dsh-multihost-style'
    /** 离线主机行的动态样式表 id（规则由 federation/UI 按 /state 生成）。 */
    const OFFLINE_STYLE_ID = 'dshp-host-offline'

    const zh = {
      'host.remote': '远端',
      'error.fetchUnavailable': '浏览器不支持 fetch 请求',
      'error.rename': 'sessions.rename 不可用',
      'error.localDirectory': '本机目录服务不可用',
      'error.localPicker': '本机目录选择不可用',
      'error.localQueue': '本地会话没有 updateQueue',
      'error.sessionId': '远端没有返回 sessionId',
      'error.forkMissing': '分支会话没有出现在远端快照里',
      'error.sessionMissing': '远端会话没有出现在列表里',
      'error.uploadRead': '读取待上传文件失败',
      'error.uploadCancelled': '上传已取消',
      'error.hostId': '远端会话没有 hostId',
      'error.unsupported': '远端暂不支持此操作',
      'error.attachmentRef': '附件引用无效',
      'error.attachmentData': '远端附件响应缺 attachment/data',
      'error.attachmentDecode': '附件 base64 解码失败',
      'error.sessionBody': '远端会话正文加载失败',
      'error.reading': '远端未返回有效的阅读状态',
      'error.cancelled': '远端取消了请求',
      'error.disconnected': '远端事件流已断开',
      'error.unloaded': '插件卸载',
      'error.timeline': '时间线请求失败',
      'error.terminalStream': '远端终端流失败',
      'error.terminalClosed': '远端终端流已结束',
      'error.historyStream': '远端会话历史流失败',
      'error.jobStream': '远端后台任务流失败',
      'error.forgeStream': '远端 forge 面板流失败',
      'error.streamFailed': '远端 {endpoint} 流失败',
      'error.readOnlyStream': 'multihost: {endpoint} 是只读流，不支持上行',
      'error.streamConsumed': 'multihost: {endpoint} 流只允许一个消费者',
      'error.searchTimeout': '搜索来源超时',
      'error.searchFailed': '搜索失败',
      'error.searchIncomplete': '搜索流没有返回结果',
      'tree.addWorkspace': '添加工作区',
      'picker.title': '选择工作区目录',
      'picker.folderTitle': '添加文件夹',
      'picker.remoteFolderHint': '在 {host} 上选择文件夹',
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
      'state.port-in-use': '端口被占用',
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
      'host.remote': 'Remote',
      'error.fetchUnavailable': 'The browser does not support fetch requests',
      'error.rename': 'sessions.rename is unavailable',
      'error.localDirectory': 'The local directory service is unavailable',
      'error.localPicker': 'The local directory picker is unavailable',
      'error.localQueue': 'The local session does not support updateQueue',
      'error.sessionId': 'The remote host did not return a sessionId',
      'error.forkMissing': 'The forked session is missing from the remote snapshot',
      'error.sessionMissing': 'The remote session did not appear in the list',
      'error.uploadRead': 'Failed to read the file for upload',
      'error.uploadCancelled': 'Upload cancelled',
      'error.hostId': 'The remote session has no hostId',
      'error.unsupported': 'This operation is not supported on remote hosts yet',
      'error.attachmentRef': 'Invalid attachment reference',
      'error.attachmentData': 'The remote attachment response is missing attachment/data',
      'error.attachmentDecode': 'Failed to decode the base64 attachment',
      'error.sessionBody': 'Failed to load the remote conversation',
      'error.reading': 'The remote host did not return a valid read status',
      'error.cancelled': 'The remote host cancelled the request',
      'error.disconnected': 'The remote event stream disconnected',
      'error.unloaded': 'Plugin unloaded',
      'error.timeline': 'Timeline request failed',
      'error.terminalStream': 'The remote terminal stream failed',
      'error.terminalClosed': 'The remote terminal stream has ended',
      'error.historyStream': 'The remote session history stream failed',
      'error.jobStream': 'The remote background job stream failed',
      'error.forgeStream': 'The remote forge panel stream failed',
      'error.streamFailed': 'Remote {endpoint} stream failed',
      'error.readOnlyStream': 'multihost: {endpoint} is a read-only stream and cannot accept input',
      'error.streamConsumed': 'multihost: {endpoint} stream has one consumer',
      'error.searchTimeout': 'Search source timed out',
      'error.searchFailed': 'Search failed',
      'error.searchIncomplete': 'Search stream ended without a result',
      'tree.addWorkspace': 'Add workspace',
      'picker.title': 'Choose a workspace folder',
      'picker.folderTitle': 'Add folder',
      'picker.remoteFolderHint': 'Choose a folder on {host}',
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
      'state.port-in-use': 'Port in use',
      'state.not-dsh': 'Not dsh',
      'state.incompatible': 'Incompatible',
      'state.timeout': 'Timeout',
      'state.disabled': 'Disabled',
      'empty.hosts': 'No remote hosts registered yet',
      'msg.badOrigin': 'Invalid origin, e.g. https://dsh.example.com:3080',
      'msg.added': 'Added, probing…',
      'msg.openWebNoToken': 'Configure an access token first',
    }

    /**
     * 只读端点：不触发「写后同步」（浏览目录时每点一次都探活太重）。
     * 其余端点由宿主半在 RPC 成功后回写快照（peers.applyLocalEcho），
     * 客户端只需重拉 `/state`。
     */
    const REMOTE_READ_ENDPOINTS = new Set([
      'directoryPicker/list',
      // 模型目录读端点（`models/catalog`，异常时回退 `session/modelCatalog`），都不能触发写后同步
      'session/modelCatalog',
      'models/catalog',
      // 每次渲染一张远端图片都会读一次，绝不能触发写后同步
      'session/attachment',
    ])

    // 改名已经由宿主半就地回写快照；立刻探活反而可能抢在远端列表投影之前
    // 用旧标题覆盖回写（fork 后标题偶尔停在源会话名）。留给下一轮 5s 探活对账。
    const REMOTE_QUIET_ENDPOINTS = new Set(['session/rename'])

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
     * 创建共享的客户端基础实例。DOM 样式注入与业务状态不在这里。
     */
    function createCore(options = {}) {
      const win = options.window ?? globalThis

      let translate = typeof options.translate === 'function' ? options.translate : (key) => key
      /** 入口注入的 service 查找器：模块级组件（设置分区）也要拿 uiWorkspace。 */
      let serviceLookup = typeof options.serviceLookup === 'function' ? options.serviceLookup : () => null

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

      function setTranslate(next) {
        const previous = translate
        translate = typeof next === 'function' ? next : (key) => key
        return previous
      }

      function setServiceLookup(next) {
        const previous = serviceLookup
        serviceLookup = typeof next === 'function' ? next : () => null
        return previous
      }

      function lookupService(name) {
        return typeof serviceLookup === 'function' ? serviceLookup(name) : null
      }

      // 默认在每次调用时动态解析 fetch，保留运行时 patch window.fetch 的行为。
      const transportFetch = typeof options.fetchImpl === 'function'
        ? options.fetchImpl
        : (...args) => {
            const fetchFn = win && typeof win.fetch === 'function' ? win.fetch : globalThis.fetch
            if (typeof fetchFn !== 'function') throw new TypeError(tr('error.fetchUnavailable'))
            return fetchFn(...args)
          }

      async function request(path, options = {}) {
        // 宿主半的 /hosts 路由对**所有**变更方法都要求 JSON + 自定义头
        // （guard 只看 headers，不看 body 是否存在）。因此这里按 method 判断，
        // 不能按 body 判断：DELETE / probe 这类没有 body 的写请求同样要带头，
        // 否则会被 415 json-required 挡下（删除主机、401 自愈都踩过）。
        const method = String(options.method ?? 'GET').toUpperCase()
        const mutation = method !== 'GET' && method !== 'HEAD'
        const response = await transportFetch(`${API}${path}`, {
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

      /** 远端写操作（走白名单 RPC 代理），返回 `value`；失败抛错。signal 取消本次调用。 */
      async function remoteRpc(hostId, endpoint, args, signal) {
        const result = await remoteFetch(hostId, `/hosts/${encodeURIComponent(hostId)}/rpc`, {
          method: 'POST',
          body: JSON.stringify({ endpoint, args: wireAddress(hostId, args ?? {}) }),
          ...(signal ? { signal } : {}),
        })
        return result?.value
      }

      /**
       * localStorage 读写助手：隐私模式/配额或存储不可用时静默降级。
       * fallback 用于键不存在；unavailable 用于存储不可用/抛错（默认同 fallback），
       * 便于原 fail-closed 语义保留「键不存在」与「读取抛错」的区别。
       */
      function readStorage(key, fallback = null, unavailable = fallback) {
        let value
        try {
          value = win.localStorage?.getItem(key)
        } catch {
          return unavailable
        }
        return value == null ? fallback : value
      }

      function writeStorage(key, value) {
        try {
          win.localStorage?.setItem(key, String(value))
          return true
        } catch {
          return false
        }
      }

      function removeStorage(key) {
        try {
          win.localStorage?.removeItem(key)
          return true
        } catch {
          return false
        }
      }

      /**
       * File → base64（去掉 data URL 前缀）。
       *
       * 远端 `fileUploads/upload` 收 base64 而不是 multipart；官方 composer 的
       * 上传服务收的是 File，所以这里做一次转换。
       */
      function fileToBase64(file) {
        return new Promise((resolve, reject) => {
          const Reader = (win && win.FileReader) || globalThis.FileReader
          const reader = new Reader()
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
       * 把插件宿主半返回的错误对象还原成官方 `RemoteResult` 失败形状。
       * 宿主半把远端业务码放在 `remoteCode`（`code` 是本地错误码）；官方
       * 预览/文件/工作区对话框按 `error.code` 精确分支。
       */
      function remoteFailureResult(error, fallback = 'multihost/rpc-failed') {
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
      }

      /**
       * 把远端业务拒绝按官方错误类重新包装。`gateway/*` 是协议/连接层
       * 错误，不伪装成业务拒绝；错误类按 `name` 判定，跨 bundle 不共享类身份。
       */
      function asNamedRemoteError(error, name, operation) {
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
      }

      return {
        // 常量
        NS,
        API,
        BUILD,
        STYLE_ID,
        OFFLINE_STYLE_ID,
        CSS,
        REMOTE_READ_ENDPOINTS,
        REMOTE_QUIET_ENDPOINTS,
        // 文案与服务查找
        zh,
        en,
        tr,
        setTranslate,
        setServiceLookup,
        lookupService,
        // 虚拟/裸 ID 与协议地址
        virtualSessionId,
        rawSessionId,
        virtualEnvironmentId,
        parseVirtualEnvironmentId,
        virtualizeProjectionValues,
        wireAddress,
        // 远端错误
        remoteFailureResult,
        asNamedRemoteError,
        // 同源传输
        request,
        remoteFetch,
        remoteRpc,
        // 浏览器存储
        readStorage,
        writeStorage,
        removeStorage,
        // 字节处理
        applyBytesAtPath,
        base64ToBytes,
        fileToBase64,
      }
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

    // 一次同步安装对应一份还原栈。每次改写都保留原属性描述符，继承方法卸载时
    // 删除覆盖；后装插件已接管的方法不回写。安装失败时只回滚本次安装。
    function installPatch(register, install) {
      const undo = []
      const defer = (fn) => undo.push(fn)
      const restore = () => {
        for (const fn of undo.splice(0).reverse()) {
          try { fn() } catch (error) { console.warn('[multihost] 补丁还原失败', error) }
        }
      }
      const set = (target, key, value) => {
        const before = Object.getOwnPropertyDescriptor(target, key)
        if (!Reflect.set(target, key, value)) throw new TypeError(`无法安装补丁 ${key}`)
        defer(() => {
          if (target[key] !== value) return
          if (before) Object.defineProperty(target, key, before)
          else delete target[key]
        })
      }
      try {
        install({ set, defer, restore })
        register(restore)
      } catch (error) {
        restore()
        throw error
      }
      return true
    }

    exports.installPatch = installPatch
    exports.createCore = createCore
    return module.exports
  },
})
