#!/usr/bin/env node
/**
 * UI 自检：官方侧栏里是否出现远端组、点开远端会话后官方中栏是否渲染远端正文。
 *
 * 用法：
 *   node scripts/ui-check.mjs            # 发布前全量：含远端新建会话 + 发消息（≤180s）
 *   node scripts/ui-check.mjs --quick    # 日常：只验树与打开会话（约 40s）
 *   node scripts/ui-check.mjs --base <url> [--quick] [--cdp <browser-url>]
 *
 * 产物默认在 .tmp/（DSH_TEST_OUT 可覆盖）：ui-1-sidebar.png、ui-0c-picker.png、
 *       ui-0d-picker-add.png、ui-1b-hosts-expanded.png、ui-0-add-workspace.png、
 *       ui-0b-add-workspace-remote.png、ui-2-remote-expanded.png、ui-3-remote-session.png、
 *       ui-3b-new-session-hero.png、ui-4-remote-new.png、ui-5-remote-prompt.png、
 *       ui-5b-remote-stopped.png、ui-6-remote-terminal.png、ui-7-plan-preview.png、
 *       ui-8-remote-workspace.png、ui-8-debug.png、ui-9-grouping-off.png、
 *       ui-10-settings.png、ui-10b-add-host.png、ui-11-changes-card.png、
 *       ui-12-schedule.png、ui-13-local-workspace.png、ui-check.json
 * 退出码：0 通过；1 有断言失败或页面报错
 */
import fs from 'node:fs'
import path from 'node:path'
import { OUT, chromePath, classifyConsoleErrors, loadPuppeteer } from './check-env.mjs'

const puppeteer = loadPuppeteer()
fs.mkdirSync(OUT, { recursive: true })

// 这些噪声与功能无关，统一忽略：Immer / client-store 的报错多是合成 retention
// 订阅的已知噪声，404 多是 favicon。`sidebar.workspaces` 单槽冲突来自旧影子树实现，
// 当前版本不注册该位置；保留该模式仅为容忍旧 profile / 缓存页面。
const KNOWN_NOISE = [
  /\[Immer\]/,
  /\[client-store\] subscriber failed/,
  /Failed to load resource: the server responded with a status of 404/,
  /single slot "sidebar\.workspaces" already has a registration/,
]

function readBase() {
  const index = process.argv.indexOf('--base')
  if (index !== -1 && process.argv[index + 1]) return process.argv[index + 1]
  const log = path.join(OUT, 'pb-web.log')
  if (!fs.existsSync(log)) throw new Error(`没有 --base，也找不到 ${log}`)
  const match = fs.readFileSync(log, 'utf8').match(/http:\/\/[\d.]+:\d+\/\?token=\S+/)
  if (!match) throw new Error('日志里没有带 token 的 URL')
  return match[0]
}

const problems = []
const base = readBase()
const QUICK = process.argv.includes('--quick')
const cdpIndex = process.argv.indexOf('--cdp')
const cdpUrl = cdpIndex !== -1 ? process.argv[cdpIndex + 1] : null
const browser = cdpUrl
  ? await puppeteer.connect({ browserURL: cdpUrl, defaultViewport: null })
  : await puppeteer.launch({
      executablePath: chromePath(),
      headless: 'new',
      args: ['--no-sandbox', '--disable-gpu', '--hide-scrollbars', '--font-render-hinting=none'],
    })

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

/** 轮询直到 predicate 返回真值或超时。 */
async function until(label, predicate, timeoutMs = 20000, intervalMs = 250) {
  const started = Date.now()
  for (;;) {
    const value = await predicate()
    if (value) return value
    if (Date.now() - started > timeoutMs) throw new Error(`等待超时：${label}`)
    await sleep(intervalMs)
  }
}

try {
  const page = await browser.newPage()
  await page.setViewport({ width: 1440, height: 900, deviceScaleFactor: 1 })

  // 记录插件 RPC 的实际结果：发送、新建这类断言不能依赖 innerText，
  // 因为官方滚动容器里的正文不一定出现在 body.innerText 里。
  await page.evaluateOnNewDocument(() => {
    const original = window.fetch
    window.__DSH_PB_REQUESTS__ = []
    window.fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input?.url ?? ''
      const response = await original(input, init)
      if (init && init.method === 'POST' && url.includes('/dsh-multihost/api/')) {
        response
          .clone()
          .json()
          .then((payload) => window.__DSH_PB_REQUESTS__.push({ url, body: String(init.body ?? ''), payload }))
          .catch(() => {})
      }
      return response
    }
  })

  // 桌面端的本机目录走系统对话框（Electron 预加载注入 `__DSH_DIRECTORY_PICKER__`）。
  // 无头实例里给一个固定返回，才能走到「本机 → 选择目录…」的真实分支，覆盖
  // `createWorkspace({ path })` 的调用形状（参数曾被多包一层，远端会回
  // `wire field "request" failed boundary validation`）。
  const LOCAL_PICK_DIR = path.join(OUT, 'ui-local-ws')
  fs.mkdirSync(LOCAL_PICK_DIR, { recursive: true })
  await page.evaluateOnNewDocument((dir) => {
    window.__DSH_DIRECTORY_PICKER__ = { pick: async () => dir }
  }, LOCAL_PICK_DIR)

  const consoleErrors = []
  page.on('console', (message) => {
    if (message.type() === 'error') consoleErrors.push(message.text())
  })
  page.on('pageerror', (error) => consoleErrors.push(String(error)))

  // 本机「添加工作区」的请求结果：桌面端走系统对话框后由官方
  // `workspace/create` 建行，用响应判定（行可能是已有的，重复跑不会新出现）。
  const localCreateCalls = []
  page.on('response', (response) => {
    if (!response.url().includes('/api/workspace/create')) return
    response
      .json()
      .then((payload) => localCreateCalls.push({ status: response.status(), ok: payload?.result?.ok === true }))
      .catch(() => localCreateCalls.push({ status: response.status(), ok: false }))
  })

  // 交付物卡片的两条按会话路由：远端会话必须走 /dsh-multihost/api/asset 转发，
  // 直接打本机 /api/changes.* 只会 404（卡片就不出现）。§10 用这两份记录断言。
  const assetProxies = []
  const directChanges = []
  const rpcCalls = []
  page.on('response', (response) => {
    const url = response.url()
    if (url.includes('/dsh-multihost/api/hosts/')) {
      let endpoint = ''
      try {
        endpoint = (response.request().postData() ?? '').match(/"endpoint":"([^"]+)"/)?.[1] ?? ''
      } catch {
        /* 忽略 */
      }
      if (endpoint) rpcCalls.push({ status: response.status(), endpoint })
      return
    }
    if (url.includes('/dsh-multihost/api/asset')) {
      let target = ''
      try {
        target = new URL(url).searchParams.get('path') ?? ''
      } catch {
        /* 忽略 */
      }
      assetProxies.push({ status: response.status(), target })
      return
    }
    if (url.includes('/api/changes.')) directChanges.push({ status: response.status(), url: url.replace(/^https?:\/\/[^/]+/, '') })
  })

  // 插件自己的路由失败要留证据：console 里通常只有一行「Failed to load resource」，
  // 看不出是哪个端点、为什么。失败时把响应 body 一并发到 ui-check.json。
  const apiErrors = []
  page.on('response', async (response) => {
    const url = response.url()
    if (!url.includes('/dsh-multihost/') || response.status() < 400) return
    // §11 会主动打一次 `/dsh-multihost/api/schedule` 确认这条合并路由已下线，
    // 它的 404 是预期结果，不该混进失败证据里。
    if (/\/dsh-multihost\/api\/schedule$/.test(url)) return
    let body = ''
    try {
      body = (await response.text()).slice(0, 400)
    } catch {
      /* 忽略 */
    }
    let endpoint = ''
    try {
      endpoint = (response.request().postData() ?? '').match(/"endpoint":"([^"]+)"/)?.[1] ?? ''
    } catch {
      /* 忽略 */
    }
    apiErrors.push({ status: response.status(), url: url.replace(/^https?:\/\/[^/]+/, ''), endpoint, body })
  })

  // 远端会话恢复后会维持长连接（SSE/事件流），networkidle 可能永远不到达；
  // 改用 DOM 就绪，后面的显式 until 负责等待真实 UI 出现。
  await page.goto(base, { waitUntil: 'domcontentloaded', timeout: 40000 })
  // 先等官方树异步画出本机工作区。
  await until('侧栏出现工作区行', () => page.evaluate(() => document.querySelectorAll('[data-row-key^="workspace:"]').length > 0), 30000)
  // 远端组要等第一轮 /state（5s 内）投影进 store，这里多留 1s 余量。
  await sleep(6000)

  /** 从页面里读 Host 名单与状态（同源请求 `/state`）。 */
  const hosts = await page.evaluate(async () => {
    try {
      const response = await fetch('/dsh-multihost/api/state', { credentials: 'same-origin' })
      const payload = await response.json()
      return (payload?.hosts ?? [])
        .filter((host) => typeof host?.hostId === 'string' && typeof host?.name === 'string' && host.name)
        .map((host) => ({
          hostId: host.hostId,
          name: host.name,
          status: typeof host.status === 'string' ? host.status : null,
          cached: Array.isArray(host.workspaces) ? host.workspaces.length : 0,
          // 侧栏里有没有主机行：已登记且未停用就一定画，离线、零缓存也留标签
          // （回归：重启后缓存过期时整行消失过）。
          hasRow: host.enabled !== false,
        }))
    } catch {
      return []
    }
  })
  const hostNames = hosts.map((host) => host.name)
  if (hostNames.length === 0) problems.push('没有读到任何 Host（/state.hosts 为空）')
  // 离线主机侧栏只剩主机名标签（不能展开）；远端会话相关断言只能挑在线的那台。
  const onlineHostNames = hosts.filter((host) => host.status === 'online').map((host) => host.name)
  const offlineHosts = hosts.filter((host) => host.status !== 'online' && host.hasRow)
  if (onlineHostNames.length === 0) problems.push('没有一台在线 Host，远端会话路径没法验证（先把一台恢复在线）')

  const readTree = () =>
    page.evaluate(async (hostList) => {
      const byId = new Map(hostList.map((host) => [host.hostId, host.name]))
      // 远端会话行用远端裸 id（session:<rawId>），key 里没有 hostId。
      // 从 /state 的 workspaces[].sessions[].rawId 建反查表；不能用 DOM 祖先，
      // 官方侧栏是扁平虚拟列表，会话行不一定嵌在 workspace 行内部。
      const hostBySession = new Map()
      try {
        const state = await fetch('/dsh-multihost/api/state', { credentials: 'same-origin' }).then((response) => response.json())
        for (const host of state?.hosts ?? []) {
          for (const workspace of host.workspaces ?? []) {
            for (const session of workspace.sessions ?? []) {
              if (typeof session?.rawId === 'string') hostBySession.set(session.rawId, host.hostId)
            }
          }
        }
      } catch {
        /* 反查失败只影响 host 标记，不影响其它断言 */
      }
      // 归属从 `data-row-key` 读：主机行已经承担来源显示，工作区标题里不带
      // 「· 主机名」。合成行 key 是 `workspace:multihost:<hostId>:…`，
      // 本机真工作区是 `workspace:<官方 id>`（不带前缀）。
      const rows = [...document.querySelectorAll('[data-row-key^="workspace:"], [data-row-key^="session:"]')]
      const groups = []
      const sessions = []
      for (const row of rows) {
        const text = (row.innerText ?? '').replace(/\s+/g, ' ').trim()
        const key = row.getAttribute('data-row-key') ?? ''
        const isGroup = key.startsWith('workspace:')
        // 主机根的 key 以 `:hostroot` 结尾（后面没有冒号），工作区/会话是 `:ws:`/`:sess:`
        const match = /^(?:workspace|session):multihost:([^:]+):(hostroot|ws|sess)(?::|$)/.exec(key)
        let hostId = match ? match[1] : null
        if (!isGroup && !hostId) {
          hostId = hostBySession.get(key.slice('session:'.length)) ?? null
        }
        const entry = {
          key,
          text,
          hostId,
          host: hostId && hostId !== 'local' ? byId.get(hostId) ?? hostId : null,
          isHostRow: match ? match[2] === 'hostroot' : false,
          expanded: row.getAttribute('aria-expanded'),
          // 官方「按工作区树」靠这个 CSS 变量做缩进：主机行 0px，子工作区 12px
          indent: getComputedStyle(row).getPropertyValue('--dsh-workspace-indent').trim(),
          selected: /selected|selectedRow/i.test(row.className) || row.getAttribute('aria-selected') === 'true',
        }
        if (isGroup) groups.push(entry)
        else sessions.push(entry)
      }
      return {
        groups,
        sessions,
        // 影子树的类名不该再出现（出现说明回退到了自绘）
        shadowRows: document.querySelectorAll('.dshp-sessionRow').length,
        composer: Boolean(document.querySelector('textarea, [contenteditable="true"]')),
        body: (document.body.innerText ?? '').slice(0, 4000),
      }
    }, hosts)

  // ---- 1) 树的结构：主机分组默认开启 ----
  // 官方树支持任意层级，主机层是投影出来的：远端路径带 `主机:` 前缀、每台主机一个
  // 合成父工作区（本机用 `/`）。所以加载后顶层应该只有主机行：本机一行，
  // 加上每台未停用的远端主机。
  const tree = await readTree()
  const hostRowTexts = ['本机', ...hostNames]
  const isHostRow = (row) => row.isHostRow === true
  const hostRows = tree.groups.filter(isHostRow)
  // 本机根若正是当前会话所在组，会按 keep 规则保持展开；只有远端组必须默认
  // 收起，所以这里不能把本机工作区/会话算进「未收起」的断言。
  const workspaceRowsAtLoad = tree.groups.filter(
    (row) => !isHostRow(row) && row.hostId && row.hostId !== 'local',
  )
  const remoteSessionsAtLoad = tree.sessions.filter((row) => row.hostId && row.hostId !== 'local')
  const first = {
    hostNames,
    hostRows: hostRows.map((row) => row.text),
    workspaceRowsAtLoad: workspaceRowsAtLoad.map((row) => row.text),
    shadowRows: tree.shadowRows,
  }
  await page.screenshot({ path: path.join(OUT, 'ui-1-sidebar.png') })

  // ---- 0c) 新会话工作区下拉：主机标签只做不可选标题，工作区缩进在其下 ----
  const pickerButton = await page.evaluate(() => {
    const buttons = [...document.querySelectorAll('button,[role="button"]')].filter(
      (node) => node.getAttribute('aria-label') === '选择工作区',
    )
    const button = buttons[buttons.length - 1]
    if (!button) return false
    button.click()
    return true
  })
  if (!pickerButton) problems.push('页面里没有「选择工作区」按钮')
  await sleep(800)
  const picker = await page.evaluate((names) => {
    const menu = [...document.querySelectorAll('[role="menu"]')].pop()
    if (!menu) return null
    const entries = [...menu.querySelectorAll('[role="menuitem"],[role="presentation"]')]
      .filter((node) => !node.querySelector('[role="menuitem"]'))
      .map((node) => {
        const label = node.querySelector('.dshp-pickerWorkspaceLabel')
        return {
          role: node.getAttribute('role'),
          text: (node.textContent ?? '').trim(),
          indent: label ? getComputedStyle(label).paddingLeft : null,
        }
      })
    return {
      entries,
      hostAsItem: entries
        .filter((entry) => entry.role === 'menuitem' && names.includes(entry.text))
        .map((entry) => entry.text),
      hostLabels: entries
        .filter((entry) => entry.role === 'presentation' && names.includes(entry.text))
        .map((entry) => entry.text),
      indented: entries.filter((entry) => entry.role === 'menuitem' && entry.indent === '18px').length,
      add: entries.some((entry) => entry.role === 'menuitem' && entry.text === '添加工作区'),
      hosts: names,
    }
  }, ['本机', ...onlineHostNames])
  first.picker = picker
  await page.screenshot({ path: path.join(OUT, 'ui-0c-picker.png') })
  let pickerAdd = null
  let pickerAddClicked = false
  if (picker?.add) {
    pickerAddClicked = await page.evaluate(() => {
      const menu = [...document.querySelectorAll('[role="menu"]')].pop()
      const item = [...(menu?.querySelectorAll('[role="menuitem"]') ?? [])].find(
        (node) => (node.textContent ?? '').trim() === '添加工作区',
      )
      if (!item) return false
      item.click()
      return true
    })
    if (pickerAddClicked) {
      pickerAdd = await until(
        '下拉里的添加工作区对话框',
        () =>
          page.evaluate((names) => {
            // 本机目录选择器在桌面/有显示环境里是 native 能力（没有 pathInput，
            // 只有提示 + 「选择目录…」按钮），所以按对话框本身而不是输入框识别。
            const dialog = [...document.querySelectorAll('[role="dialog"]')].find((node) =>
              /选择工作区目录/.test(node.innerText ?? ''),
            )
            if (!dialog) return null
            const text = dialog.innerText ?? ''
            return {
              local: text.includes('本机'),
              hosts: names.filter((name) => text.includes(name)),
              hasInput: Boolean(dialog.querySelector('.dshp-pathInput')),
            }
          }, hostNames),
        8000,
      ).catch(() => null)
      await sleep(500)
      await page.screenshot({ path: path.join(OUT, 'ui-0d-picker-add.png') })
      await page.evaluate(() => {
        const dialog = [...document.querySelectorAll('[role="dialog"]')].find((node) =>
          /选择工作区目录/.test(node.innerText ?? ''),
        )
        const cancel = [...(dialog?.querySelectorAll('button') ?? [])].find(
          (node) => node.offsetParent !== null && (node.innerText ?? '').trim() === '取消',
        )
        cancel?.click()
      })
      await until(
        '下拉添加对话框关闭',
        () =>
          page.evaluate(
            () =>
              ![...document.querySelectorAll('[role="dialog"]')].some((node) =>
                /选择工作区目录/.test(node.innerText ?? ''),
              ),
          ),
        5000,
      ).catch(() => false)
    }
  }
  first.pickerAdd = pickerAdd
  await page.keyboard.press('Escape')
  await sleep(300)
  const pickerClosed = await page.evaluate(() => !document.querySelector('[role="menu"]'))
  if (!picker) {
    problems.push('新会话工作区下拉没有打开（[role=menu] 不存在）')
  } else {
    for (const name of first.picker.hosts) {
      if (!picker.hostLabels.includes(name)) problems.push(`工作区下拉缺少主机标题「${name}」`)
    }
    if (picker.hostAsItem.length > 0) {
      problems.push(`主机标签仍被当成可选取工作区：${picker.hostAsItem.join('、')}`)
    }
    if (picker.indented === 0) problems.push('工作区行没有按主机标题缩进（.dshp-pickerWorkspaceLabel padding-left 不是 18px）')
    if (!picker.add) problems.push('工作区下拉缺少「添加工作区」')
    if (picker.add && !pickerAddClicked) problems.push('工作区下拉的「添加工作区」点不开')
    if (pickerAdd && !pickerAdd.local) problems.push('下拉添加工作区对话框缺少「本机」')
    if (pickerAdd) {
      const missing = hostNames.filter((name) => !pickerAdd.hosts.includes(name))
      if (missing.length > 0) problems.push(`下拉添加工作区对话框缺少主机：${missing.join('、')}`)
    }
    if (!pickerClosed) problems.push('工作区下拉按 Escape 后没有关闭')
  }

  if (tree.shadowRows > 0) problems.push(`仍出现影子树行（.dshp-sessionRow × ${tree.shadowRows}），说明没有走官方侧栏`)
  const expectedHostRows = hosts.filter((host) => host.hasRow).length + 1
  if (hostRows.length !== expectedHostRows) {
    problems.push(`主机行应为「本机 + ${expectedHostRows - 1} 台」（已停用的主机不画行），实际 ${hostRows.length} 行（${hostRows.map((row) => row.text).join('、')}）`)
  }
  if (hostRows[0]?.text !== '本机') problems.push('主机行第一行不是「本机」')
  if (workspaceRowsAtLoad.length > 0) {
    problems.push(`分组默认收起时不该出现远端工作区行（出现 ${workspaceRowsAtLoad.length} 行：${workspaceRowsAtLoad.map((row) => row.text).slice(0, 4).join('、')}）`)
  }
  if (remoteSessionsAtLoad.length > 0) problems.push('远端组默认收起时不该出现远端会话行')

  // 展开所有主机行：工作区行要出现在各自主机下面（缩进 12px）
  const expandHost = async (label) => {
    const ok = await page.evaluate((text) => {
      const row = [...document.querySelectorAll('[data-row-key^="workspace:"]')].find(
        (node) => (node.innerText ?? '').replace(/\s+/g, ' ').trim() === text,
      )
      if (!row) return false
      if (row.getAttribute('aria-expanded') === 'true') return true
      row.click()
      return true
    }, label)
    if (ok) await sleep(700)
    return ok
  }
  const expectedHostLabels = new Set(['本机', ...hosts.filter((host) => host.hasRow).map((host) => host.name)])
  for (const label of hostRowTexts) {
    if (!(await expandHost(label)) && expectedHostLabels.has(label)) problems.push(`侧栏没有主机行「${label}」`)
  }
  await sleep(900)

  const expandedTree = await readTree()
  const remoteGroups = expandedTree.groups.filter((group) => !isHostRow(group) && group.hostId && group.hostId !== 'local')
  const localGroups = expandedTree.groups.filter((group) => !isHostRow(group) && !group.hostId)
  first.localGroups = localGroups.map((group) => group.text)
  first.remoteGroups = remoteGroups.map((group) => group.text)
  first.childIndent = {
    host: hostRows[0]?.indent ?? null,
    local: localGroups[0]?.indent ?? null,
    remote: remoteGroups[0]?.indent ?? null,
  }
  await page.screenshot({ path: path.join(OUT, 'ui-1b-hosts-expanded.png') })

  if (localGroups.length === 0) problems.push('展开「本机」后没有本机工作区行')
  if (remoteGroups.length === 0) problems.push('展开远端主机后没有远端工作区行（行 key 应以 workspace:multihost:<hostId>:ws: 开头）')
  if (first.childIndent.remote !== '12px') problems.push(`子工作区行缩进应为 12px，实际 ${first.childIndent.remote}`)
  if (first.childIndent.host !== '0px') problems.push(`主机行缩进应为 0px，实际 ${first.childIndent.host}`)

  const hostsSeen = new Set(remoteGroups.map((group) => group.hostId))
  if (onlineHostNames.length > 1 && hostsSeen.size < onlineHostNames.length) {
    problems.push(`只有 ${hostsSeen.size}/${onlineHostNames.length} 台在线 Host 出现在侧栏（${[...hostsSeen].join('、')}）`)
  }

  // 远端「未分组」必须嵌在它所属的主机行下面（缩进 12px），不能画成顶层行：
  // 顶层会和「本机 / 远端主机」同级，多台主机的同名分组也分不清来源。
  const ungroupedRows = expandedTree.groups.filter(
    (group) => !isHostRow(group) && group.text === '未分组' && group.hostId && group.hostId !== 'local',
  )
  first.ungroupedRows = ungroupedRows.map((group) => ({ host: group.host, indent: group.indent, key: group.key }))
  for (const row of ungroupedRows) {
    if (row.indent !== '12px') {
      problems.push(`「未分组」没有嵌在主机行下（${row.host ?? '?'} 的缩进是 ${row.indent}）`)
    }
  }

  // 离线主机：只留主机名标签——不展开子工作区、图标加斜杠、点它给「离线」提示。
  first.offlineHosts = []
  const hostRowState = (name) =>
    page.evaluate((label) => {
      const node = [...document.querySelectorAll('[data-row-key^="workspace:"]')].find(
        (row) => (row.innerText ?? '').replace(/\s+/g, ' ').trim() === label,
      )
      if (!node) return null
      const span = node.querySelector('span')
      const after = span ? getComputedStyle(span, '::after') : null
      const image = after ? after.maskImage || after.webkitMaskImage || '' : ''
      return { slash: /y1='19\.5'/.test(image), color: getComputedStyle(node).color }
    }, name)
  for (const host of offlineHosts) {
    const children = expandedTree.groups.filter((group) => !isHostRow(group) && group.hostId === host.hostId)
    const icon = await hostRowState(host.name)
    first.offlineHosts.push({ name: host.name, status: host.status, children: children.map((g) => g.text), icon })
    if (children.length > 0) {
      problems.push(`离线主机「${host.name}」仍展开了 ${children.length} 个工作区行（应只剩主机名标签）`)
    }
    if (!icon) problems.push(`侧栏找不到离线主机行「${host.name}」`)
    else if (!icon.slash) problems.push(`离线主机「${host.name}」的图标没有断线斜杠`)
  }
  if (offlineHosts.length > 0) {
    const probe = offlineHosts[0]
    await page.evaluate((label) => {
      const node = [...document.querySelectorAll('[data-row-key^="workspace:"]')].find(
        (row) => (row.innerText ?? '').replace(/\s+/g, ' ').trim() === label,
      )
      node?.click()
    }, probe.name)
    await sleep(900)
    const notice = await page.evaluate(() => document.getElementById('dshp-notice')?.textContent ?? null)
    const childrenAfter = (await readTree()).groups.filter((group) => !isHostRow(group) && group.hostId === probe.hostId)
    first.offlineClick = { host: probe.name, notice, children: childrenAfter.length }
    if (!/离线/.test(notice ?? '')) problems.push(`点离线主机「${probe.name}」没有「离线」提示（notice=${notice}）`)
    if (childrenAfter.length > 0) problems.push(`点离线主机「${probe.name}」后冒出了工作区行`)
  }

  // 主机行不是真工作区：hover 出来的「…」菜单（重命名 / 在文件夹中显示 / 删除）
  // 和「新会话」都不该渲染，右键也不该弹菜单。
  //
  // 不靠 hover 判断：headless Chrome 报 (hover: none)，官方
  // `@media (hover:hover){.projectRow:hover .rowActions{…}}` 不生效，而
  // `@media (hover:none)` 又让展开行的 .rowActions 常显，结果没有参考价值。
  // 可靠的是按钮自身的 computed display：官方从不设 none，只有主机行规则会压成 none。
  const rowActionsOf = (key) =>
    page.evaluate((rowKey) => {
      const row = document.querySelector(`[data-row-key="${rowKey}"]`)
      if (!row) return null
      const actions = [...row.querySelectorAll('span')].find((node) => /rowActions/.test(node.className))
      return {
        actions: actions ? getComputedStyle(actions).display : null,
        width: actions ? Math.round(actions.getBoundingClientRect().width) : null,
        buttons: [...row.querySelectorAll('button')].map((node) => ({
          label: node.getAttribute('aria-label'),
          display: getComputedStyle(node).display,
        })),
      }
    }, key)

  const hostRowKey = hostRows[0]?.key
  const hostActions = hostRowKey ? await rowActionsOf(hostRowKey) : null
  first.hostActions = hostActions
  if (!hostActions) problems.push('找不到主机行，没法验证「…」/「新建会话」是否已隐藏')
  else {
    const shown = hostActions.buttons.filter((button) => button.display !== 'none')
    if (hostActions.buttons.length === 0) problems.push('主机行上一个操作按钮都没有（官方行结构变了？）')
    if (shown.length > 0) problems.push(`主机行仍渲染操作按钮：${JSON.stringify(shown.map((button) => button.label))}`)
    if (hostActions.width) problems.push(`主机行的操作区仍占位 ${hostActions.width}px（标题会被挤动）`)
  }

  // 反向对照：真工作区行的按钮照旧（别把规则写成全局了）
  const workspaceRowKey = remoteGroups[0]?.key
  const workspaceActions = workspaceRowKey ? await rowActionsOf(workspaceRowKey) : null
  first.workspaceActions = workspaceActions
  if (!workspaceActions) problems.push('找不到远端工作区行，没法对照工作区按钮是否还在')
  else {
    const shown = workspaceActions.buttons.filter((button) => button.display !== 'none')
    if (workspaceActions.buttons.length === 0) problems.push('远端工作区行没有操作按钮（官方行结构变了？）')
    else if (shown.length === 0) problems.push('远端工作区行的按钮也被藏了（主机行规则写宽了？）')
  }

  // 右键：主机行不弹工作区菜单，真工作区行照旧弹（对照，证明检测手段有效）
  const rightClickMenu = async (key) => {
    await page.evaluate((rowKey) => {
      const row = document.querySelector(`[data-row-key="${rowKey}"]`)
      row?.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 120, clientY: 220 }))
    }, key)
    await sleep(600)
    return page.evaluate(() => {
      const menus = [...document.querySelectorAll('[role="menu"]')].filter((node) => node.getClientRects().length > 0)
      return {
        open: menus.length,
        text: menus
          .map((node) => (node.textContent ?? '').replace(/\s+/g, ' ').trim())
          .join(' | ')
          .slice(0, 160),
      }
    })
  }
  const hostMenu = hostRowKey ? await rightClickMenu(hostRowKey) : null
  first.hostContextMenu = hostMenu
  if (!hostMenu) problems.push('找不到主机行，没法验证右键菜单')
  else if (hostMenu.open > 0) problems.push(`右键主机行仍弹出工作区菜单：${hostMenu.text}`)
  await page.keyboard.press('Escape').catch(() => {})

  const workspaceMenu = workspaceRowKey ? await rightClickMenu(workspaceRowKey) : null
  first.workspaceContextMenu = workspaceMenu
  if (!workspaceMenu || workspaceMenu.open === 0) {
    problems.push('右键远端工作区行没有弹出菜单（对照失效，主机行右键的断言不可信）')
  }
  await page.keyboard.press('Escape').catch(() => {})
  await sleep(400)

  // 回归：按目录合成、又没有正式会话的空组不该出现（验收时出现过空的「未分组」组）
  const emptySynthetic = await page.evaluate(async () => {
    try {
      const state = await fetch('/dsh-multihost/api/state', { credentials: 'same-origin' }).then((response) => response.json())
      const leaked = []
      for (const host of state?.hosts ?? []) {
        for (const workspace of host.workspaces ?? []) {
          if (typeof workspace.workspaceId === 'string' && workspace.workspaceId) continue
          const formal = (workspace.sessions ?? []).filter((session) => session.archived !== true && session.blank !== true)
          if (formal.length > 0) continue
          const title = workspace.name ?? '未分组'
          // 按虚拟 workspace id 精确查行。不能退回「正文里有这个标题」：多台主机
          // 都有「未分组」桶时，别的机器的行会让空桶误判成泄漏。
          const key = typeof workspace.id === 'string' && workspace.id ? `workspace:${workspace.id}` : null
          const shown = key ? Boolean(document.querySelector(`[data-row-key="${CSS.escape(key)}"]`)) : false
          if (shown) leaked.push(`${title}（${workspace.cwd ?? '无路径'}）`)
        }
      }
      return leaked
    } catch {
      return []
    }
  })
  first.emptySyntheticLeaked = emptySynthetic
  if (emptySynthetic.length > 0) {
    problems.push(`空的合成工作区出现在了侧栏：${emptySynthetic.join('、')}`)
  }

  // ---- 1b) 远端工作区组默认收起 ----
  // 主机展开后，子工作区（会话组）应全部收起；插件只在新组第一次出现时写一次
  // 折叠状态（`uiWorkspace.view.setGroupExpanded`），用户手动展开后重载要保留。
  const readRemoteRows = () =>
    page.evaluate(() =>
      [...document.querySelectorAll('[data-row-key^="workspace:"]')]
        .map((row) => ({
          key: row.getAttribute('data-row-key') ?? '',
          text: (row.innerText ?? '').replace(/\s+/g, ' ').trim(),
          expanded: row.getAttribute('aria-expanded'),
        }))
        .filter((row) => {
          const match = /^workspace:multihost:([^:]+):ws:/.exec(row.key)
          return Boolean(match) && match[1] !== 'local'
        }),
    )

  const collapsed = await until(
    '远端工作区组默认收起',
    () =>
      readRemoteRows().then((remote) => {
        const expandable = remote.filter((row) => row.expanded !== null)
        if (expandable.length === 0) return null
        if (!expandable.every((row) => row.expanded === 'false')) return null
        return { remote: remote.length, expandable: expandable.length }
      }),
    15000,
  ).catch(() => null)
  first.autoCollapse = collapsed
  if (remoteGroups.length > 0 && !collapsed) problems.push('远端工作区组没有默认收起（15s 内仍展开）')

  // ---- 1c) 「添加工作区」对话框：主机选择 + 远端目录浏览 ----
  const addButton = await page.evaluate(() => {
    const buttons = [...document.querySelectorAll('button[aria-label]')].filter(
      (node) => node.offsetParent !== null && (node.getAttribute('aria-label') ?? '').includes('工作区'),
    )
    const button = buttons.find((node) => node.closest('[class*="headerActions"]')) ?? buttons[0]
    if (!button) return false
    button.click()
    return true
  })
  first.addWorkspaceButton = addButton
  if (!addButton) problems.push('侧栏找不到「添加工作区」按钮')
  const addDialog = addButton
    ? await until(
        '添加工作区对话框',
        () =>
          page.evaluate((names) => {
            // 同上：本机 native 模式没有输入框；切到远端后才有 pathInput。
            const dialog = [...document.querySelectorAll('[role="dialog"]')].find((node) =>
              /选择工作区目录/.test(node.innerText ?? ''),
            )
            if (!dialog) return null
            const text = dialog.innerText ?? ''
            return {
              local: text.includes('本机'),
              hosts: names.filter((name) => text.includes(name)),
              path: dialog.querySelector('.dshp-pathInput')?.value ?? null,
            }
          }, hostNames),
        15000,
      ).catch(() => null)
    : null
  first.addWorkspaceDialog = addDialog
  if (addButton && !addDialog) problems.push('「添加工作区」没有弹出接管的目录对话框')
  if (addDialog && !addDialog.local) problems.push('目录对话框缺少「本机」主机标签')
  if (addDialog) {
    const missing = hostNames.filter((name) => !addDialog.hosts.includes(name))
    if (missing.length > 0) problems.push(`目录对话框缺少远程主机标签：${missing.join('、')}`)
    await sleep(600) // 等 Modal 的入场动画结束，否则截图是半透明的
    await page.screenshot({ path: path.join(OUT, 'ui-0-add-workspace.png') })

    // 切到第一台远端主机：只读取远端目录，截图后取消（真正的写入在 §8）。
    const switched = await page.evaluate((name) => {
      const chip = [...document.querySelectorAll('button')].find(
        (node) => node.offsetParent !== null && (node.innerText ?? '').trim() === name,
      )
      if (!chip) return false
      chip.click()
      return true
    }, hostNames[0])
    const remoteListing = switched
      ? await until(
          `${hostNames[0]} 目录列表`,
          () =>
            page.evaluate(() => {
              const input = document.querySelector('.dshp-pathInput')
              if (!input?.value) return null
              const text = document.body.innerText ?? ''
              if (text.includes('正在读取…')) return null
              return { path: input.value, home: text.includes('主目录') }
            }),
          20000,
        ).catch(() => null)
      : null
    first.addWorkspaceRemoteListing = remoteListing
    if (switched && !remoteListing) problems.push(`切到 ${hostNames[0]} 后没有列出远端目录`)
    if (remoteListing) {
      await sleep(400)
      await page.screenshot({ path: path.join(OUT, 'ui-0b-add-workspace-remote.png') })
    }
    await page.evaluate(() => {
      const dialogScope = [...document.querySelectorAll('[role="dialog"]')].find((node) =>
        /选择工作区目录/.test(node.innerText ?? ''),
      )
      const cancel = [...(dialogScope?.querySelectorAll('button') ?? [])].find(
        (node) => node.offsetParent !== null && (node.innerText ?? '').trim() === '取消',
      )
      cancel?.click()
    })
    const closed = await until(
      '目录对话框关闭',
      () =>
        page.evaluate(
          () =>
            ![...document.querySelectorAll('[role="dialog"]')].some((node) =>
              /选择工作区目录/.test(node.innerText ?? ''),
            ),
        ),
      10000,
    ).catch(() => false)
    if (!closed) problems.push('目录对话框点取消后没有关闭')
  }

  // ---- 2) 展开一个**有会话**的远端组 ----
  // 不能假设 remoteGroups[0] 有会话：注册过但空着的工作区也会出组。
  let firstRemoteKey = remoteGroups[0]?.key
  let remoteSessions = []
  for (const group of remoteGroups) {
    const opened = await page.evaluate((key) => {
      const row = document.querySelector(`[data-row-key="${key}"]`)
      if (!row) return false
      if (row.getAttribute('aria-expanded') === 'false') row.click()
      return true
    }, group.key)
    if (!opened) continue
    await sleep(700)
    const expanded = await readTree()
    // 只取远端主机下的会话：本机根可能因「当前会话不收起」保持展开，
    // 不能把本机会话当成远端会话点开（会点到空白的「新会话」）。
    remoteSessions = expanded.sessions.filter((session) => session.hostId && session.hostId !== 'local')
    if (remoteSessions.length > 0) {
      firstRemoteKey = group.key
      break
    }
  }
  first.remoteSessionRows = remoteSessions.length
  await page.screenshot({ path: path.join(OUT, 'ui-2-remote-expanded.png') })
  if (remoteGroups.length > 0 && remoteSessions.length === 0) {
    problems.push('展开远端组后没有任何远端会话行')
  }

  // ---- 3) 点开远端会话，官方中栏 ----
  const targetSession = remoteSessions[0]
  let remoteCompatError = null
  if (targetSession) {
    remoteCompatError = await page.evaluate(async (hostId) => {
      const state = await fetch('/dsh-multihost/api/state', { credentials: 'same-origin' }).then((response) => response.json())
      return (state.hosts ?? []).find((host) => host.hostId === hostId)?.compatError ?? null
    }, targetSession.hostId).catch(() => null)
    first.remoteCompatError = remoteCompatError
    first.openedSession = targetSession.text
    const hit = await page.evaluate((key) => {
      const row = document.querySelector(`[data-row-key="${key}"]`)
      if (!row) return 'missing'
      row.click()
      return 'clicked'
    }, targetSession.key)
    first.openClick = hit
    // 会话视图的标志是「对话 / 轨迹」页签；正文再过一小会儿 hydrate 进来。
    const sessionOpened = await until(
      '中栏切到会话视图',
      () =>
        page.evaluate(() => ({
          ok: Boolean(document.querySelector('textarea, [contenteditable="true"]')) && /轨迹/.test(document.body.innerText ?? ''),
        })).then((state) => state.ok),
      20000,
    ).catch(() => false)
    first.sessionViewOpened = sessionOpened
    if (!sessionOpened) problems.push('点开远端会话后中栏没有切到会话视图（20s）')
    const hydrated = await until(
      '远端会话正文',
      // 正文节点优先认稳定数据属性：`conversation.chat.node` 槽位、`data-chat-flow-kind`、
      // `data-chat-turn`；CSS Module 类名带构建期哈希（如 `HhqTxW_markdown`），
      // 旧类名匹配 `[class*="markdown" i]` / `[class*="message" i]` 只作兼容回退。
      () => page.evaluate(
        () => document.querySelectorAll([
          '[data-slot="conversation.chat.node"]',
          '[data-chat-flow-kind]',
          '[data-chat-turn]',
          '[class*="markdown" i]',
          '[class*="message" i]',
        ].join(',')).length > 0,
      ),
      20000,
    ).catch(() => false)
    first.sessionHydrated = hydrated
    if (sessionOpened && !hydrated) problems.push('远端会话正文没有 hydrate 出来（20s）')
    const opened = await page.evaluate(() => ({
      composer: Boolean(document.querySelector('textarea, [contenteditable="true"]')),
      markdown: document.querySelectorAll('[class*="markdown" i]').length,
      bodyLength: (document.body.innerText ?? '').length,
      body: (document.body.innerText ?? '').slice(-1500),
      tabs: [...document.querySelectorAll('[role="tab"]')]
        .filter((node) => node.offsetParent !== null)
        .map((node) => (node.innerText ?? '').trim()),
      thirdPartySurface: Boolean(document.querySelector('[data-bili-surface]')),
    }))
    first.openedBodyLength = opened.bodyLength
    first.openedBodyTail = opened.body.slice(-400)
    first.remoteSessionTabs = opened.tabs
    if (!opened.composer) problems.push('远端会话打开后没有 composer')
    // 远端主视图只还原 dsh 官方 UI：本机装的第三方插件（如 billion-context）
    // 不能把自己的会话页签带进远端会话。
    if (opened.tabs.includes('上下文')) {
      problems.push('远端会话页签出现了本地第三方插件的「上下文」')
    }
    if (opened.thirdPartySurface) {
      problems.push('远端会话被本地第三方插件标记成了插件页面（data-bili-surface）')
    }


    // 标题栏的「xx 模式」：官方 AgentPresetLabel 读
    // `sessions.byId[id].projectionValues.agentPreset`。远端行的投影值必须
    // 同时挂到行上（只写 projectionsBySession 不够），否则标签静默消失。
    if (targetSession.hostId) {
      const preset = await page.evaluate(
        async ([hostId, rawId]) => {
          const response = await fetch(`/dsh-multihost/api/hosts/${encodeURIComponent(hostId)}/rpc`, {
            method: 'POST',
            credentials: 'same-origin',
            headers: { 'content-type': 'application/json', 'x-dsh-multihost-action': '1' },
            body: JSON.stringify({ endpoint: 'session/projections', args: { request: { sessionId: rawId } } }),
          })
          const payload = await response.json().catch(() => null)
          return typeof payload?.value?.values?.agentPreset === 'string' ? payload.value.values.agentPreset : null
        },
        [targetSession.hostId, targetSession.key.replace(/^session:/, '')],
      ).catch(() => null)
      first.agentPreset = preset
      if (preset === 'standard') {
        const visible = await page.evaluate(() => (document.body.innerText ?? '').includes('标准模式'))
        first.agentPresetVisible = visible
        if (!visible) problems.push('远端会话标题栏没有渲染「标准模式」（投影值没挂到会话行上）')
      }
    }
    await page.screenshot({ path: path.join(OUT, 'ui-3-remote-session.png') })

    // ---- 3a) 官方标题栏「更多操作 → 在应用中打开 → VS Code」 ----
    // 官方菜单/按钮不变，只把 app === 'vscode' 的远端请求改写成 Remote-SSH URI。
    // dev-server 必须带 shim 启动：
    //   DSH_TEST_SHIMS=1 scripts/dev-server.sh
    // shim 的 xdg-open 只记录 URI，不真的弹 VS Code。
    const shimUriFile = path.join(OUT, 'open-vscode-uri.txt')
    if (process.env.DSH_TEST_SHIMS === '1') {
      fs.rmSync(shimUriFile, { force: true })
      const rawId = targetSession.key.replace(/^session:/, '')
      const expected = await page.evaluate(async (id) => {
        const state = await fetch('/dsh-multihost/api/state', { credentials: 'same-origin' }).then((response) => response.json())
        for (const host of state.hosts ?? []) {
          for (const workspace of host.workspaces ?? []) {
            if ((workspace.sessions ?? []).some((session) => session.rawId === id)) {
              return { hostName: host.name, cwd: workspace.cwd }
            }
          }
        }
        return null
      }, rawId)
      const headerMenu = await page.evaluate(() => {
        const button = document.querySelector('button[aria-label="更多操作"]')
        if (!button) return false
        button.click()
        return true
      })
      const menuHas = (label) => page.evaluate((text) => {
        const nodes = [...document.querySelectorAll('[role="menuitem"], button')]
        return nodes.some((item) => (item.innerText ?? '').includes(text) && item.getClientRects().length > 0)
      }, label)
      const clickMenu = (label) => page.evaluate((text) => {
        const nodes = [...document.querySelectorAll('[role="menuitem"], button')]
        const node = nodes.find((item) => (item.innerText ?? '').includes(text) && item.getClientRects().length > 0)
        if (!node) return false
        node.click()
        return true
      }, label)
      let openWith = false
      if (headerMenu) {
        const appeared = await until('标题栏菜单出现「在应用中打开」', () => menuHas('在应用中打开'), 3000).catch(() => false)
        if (appeared) openWith = await clickMenu('在应用中打开')
      }
      let vscode = false
      if (openWith) {
        const appeared = await until('「在应用中打开」子菜单出现 VS Code', () => menuHas('VS Code'), 3000).catch(() => false)
        if (appeared) vscode = await clickMenu('VS Code')
      }
      const call = vscode
        ? await until(
            'open-vscode 请求',
            () => page.evaluate(() => (window.__DSH_PB_REQUESTS__ ?? []).find((item) => item.url.includes('/open-vscode'))),
            5000,
          ).catch(() => null)
        : null
      const uri = fs.existsSync(shimUriFile) ? fs.readFileSync(shimUriFile, 'utf8').trim() : ''
      first.vscodeOpen = { headerMenu, openWith, vscode, expected, call, uri }
      if (!headerMenu) problems.push('远端会话标题栏找不到「更多操作」按钮')
      if (headerMenu && !openWith) problems.push('标题栏菜单里找不到「在应用中打开」')
      if (openWith && !vscode) problems.push('「在应用中打开」子菜单里找不到 VS Code')
      if (vscode && !call) problems.push('点 VS Code 后没有发出 /dsh-multihost/api/open-vscode 请求')
      if (call && call.payload?.ok !== true) problems.push('open-vscode 响应不是 ok')
      if (!uri) problems.push('VS Code 项没有落到宿主半的 xdg-open shim')
      else if (!uri.startsWith('vscode://vscode-remote/ssh-remote+')) problems.push(`open-vscode URI 形状不对：${uri}`)
      else if (expected?.cwd && !uri.includes(expected.cwd)) problems.push(`open-vscode URI 不含会话 cwd：${uri}`)
    } else {
      first.vscodeOpen = { skipped: 'DSH_TEST_SHIMS != 1' }
    }


    // ---- 3b) 远端工作区里点「新会话」：应像本机一样回到起始页 ----
    // 远端空白会话也要让官方看到 blank=true，否则中栏直接落进一个空对话，
    // 用户会以为「新会话」没有生效（回归：远端会话的 blank 曾被强行置 false）。
    if (remoteCompatError) {
      // 探活报出 compatError 时不跑写断言（契约不兼容先跳过）。
      first.newSessionSkipped = remoteCompatError
      first.newSessionClicked = false
    } else {
      const clickedNew = await page.evaluate(() => {
        const button = [...document.querySelectorAll('button')].find((node) => (node.innerText ?? '').replace(/\s+/g, '') === '新会话')
        if (!button) return false
        button.click()
        return true
      })
      first.newSessionClicked = clickedNew
      if (!clickedNew) problems.push('侧栏找不到「新会话」按钮')
      if (clickedNew) {
        const hero = await until(
          '远端工作区的新会话回到起始页',
          () => page.evaluate(() => document.querySelector('[data-phase]')?.getAttribute('data-phase') === 'hero'),
          15000,
        ).catch(() => false)
        const heroText = await page.evaluate(() => (document.body.innerText ?? '').includes('探索未至之境'))
        first.newSessionHero = { hero, heroText }
        if (!hero) problems.push('在远端工作区点「新会话」后没有回到起始页（中栏仍是空对话）')
        if (!heroText) problems.push('远端工作区的新会话没有渲染起始页（缺「探索未至之境」）')
        await page.screenshot({ path: path.join(OUT, 'ui-3b-new-session-hero.png') })
        // 回到原会话，后面的章节照旧
        await page.evaluate((key) => document.querySelector(`[data-row-key="${key}"]`)?.click(), targetSession.key)
        await sleep(2500)
      }
    }
  }

  // ---- 4) 本机会话没有回归：展开本机组，点它新出现的会话行 ----
  const localGroupKey = localGroups[0]?.key
  let localSessionOpened = null
  if (localGroupKey) {
    const before = await page.evaluate(() => [...document.querySelectorAll('[data-row-key^="session:"]')].map((row) => row.getAttribute('data-row-key')))
    await page.evaluate((key) => document.querySelector(`[data-row-key="${key}"]`)?.click(), localGroupKey)
    await sleep(1500)
    localSessionOpened = await page.evaluate((seen) => {
      const row = [...document.querySelectorAll('[data-row-key^="session:"]')].find(
        (node) => !seen.includes(node.getAttribute('data-row-key')),
      )
      if (!row) return null
      row.click()
      return row.innerText.trim()
    }, before)
    await sleep(2500)
    const localView = await page.evaluate(() => ({
      body: (document.body.innerText ?? '').slice(0, 2000),
      tabs: [...document.querySelectorAll('[role="tab"]')]
        .filter((node) => node.offsetParent !== null)
        .map((node) => (node.innerText ?? '').trim()),
    }))
    const localBody = localView.body
    first.localSessionOpened = localSessionOpened
    first.localBodyLength = localBody.length
    first.localSessionTabs = localView.tabs
    if (localSessionOpened && localBody.length < 200) problems.push('打开本机会话后页面内容异常')
    if (localView.tabs.includes('上下文')) first.localThirdPartyTabsVisible = true
  } else {
    problems.push('找不到本机工作区行')
  }

  // ---- 5) 全量：远端新建会话 + 发消息（证明写操作在远端） ----
  if (!QUICK && firstRemoteKey && !remoteCompatError) {
    const beforeKeys = await page.evaluate(() => [...document.querySelectorAll('[data-row-key^="session:"]')].map((row) => row.getAttribute('data-row-key')))
    const made = await page.evaluate((key) => {
      const row = document.querySelector(`[data-row-key="${key}"]`)
      row?.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }))
      const button = row?.querySelector('button[aria-label*="新建会话"]')
      if (!button) return false
      button.click()
      return true
    }, firstRemoteKey)
    first.remoteCreateClicked = made
    if (!made) problems.push('远端组上没有「新建会话」按钮')
    if (made) {
      // 新会话必须出现在**这个远端组**下（出现在本机组说明拿远端 cwd 建了本地会话）
      const created = await until(
        '远端新会话出现在该组下',
        () =>
          page.evaluate(
            ([key, seen]) => {
              const row = [...document.querySelectorAll('[data-row-key^="session:"]')].find(
                (node) => !seen.includes(node.getAttribute('data-row-key')),
              )
              if (!row) return null
              const group = row.closest('[data-row-key^="workspace:"]')
              return {
                key: row.getAttribute('data-row-key'),
                text: row.innerText.replace(/\s+/g, ' ').trim(),
                groupKey: group?.getAttribute('data-row-key') ?? null,
              }
            },
            [firstRemoteKey, beforeKeys],
          ).catch(() => null),
        20000,
      ).catch(() => false)
      first.remoteCreated = created
      if (!created) {
        problems.push(
          `在远端组新建会话后，组里没有出现新会话行（插件路由失败：${JSON.stringify(apiErrors.slice(-2))}）`,
        )
      }
      await page.screenshot({ path: path.join(OUT, 'ui-4-remote-new.png') })

      // 会话视图起来 + composer 可写。刚建的远端会话是空白会话：官方中栏
      // 会停在起始页（hero），此时没有「轨迹」页签——这和本机新会话一致，
      // 不能拿页签当唯一判据。
      const viewReady = await until(
        '新会话视图',
        () =>
          page.evaluate(() => {
            const phase = document.querySelector('[data-phase]')?.getAttribute('data-phase')
            return phase === 'hero' || /轨迹/.test(document.body.innerText ?? '')
          }),
        15000,
      ).catch(() => false)
      first.newSessionPhase = await page
        .evaluate(() => document.querySelector('[data-phase]')?.getAttribute('data-phase') ?? null)
        .catch(() => null)
      if (!viewReady) problems.push('远端新会话没有在中栏打开（既没有起始页也没有会话页签）')

      const box = await page.$('textarea, [contenteditable="true"]')
      if (!box) {
        problems.push('远端新会话没有 composer')
      } else {
        await box.click()
        await page.keyboard.type('只回复两个字：收到')
        await page.keyboard.press('Enter')
        const sent = await until(
          '远端接受 session/prompt',
          () =>
            page.evaluate(() =>
              (window.__DSH_PB_REQUESTS__ ?? []).some(
                (entry) => /session\/prompt/.test(entry.body ?? '') && entry.payload?.ok === true,
              ),
            ),
          20000,
        ).catch(() => false)
        first.promptSent = Boolean(sent)
        if (!sent) problems.push('发送后中栏没有出现用户消息')
        await sleep(4000)
        await page.screenshot({ path: path.join(OUT, 'ui-5-remote-prompt.png') })

        // 等第一条回复彻底结束再发「停止」用例。否则第二条会排在队列里：点停止
        // 只停掉第一轮，队列里的 bash 任务接着开跑，running 20s 不归零（假失败）。
        // 只关心本节自己建的那条会话：同一台 Host 上可能有用户正在跑的会话，
        // 全 Host 判 running 会把它当成「停止没生效」而假失败。
        const createdRawId = created.key.replace(/^session:/, '')
        const readRunning = () =>
          page.evaluate(
            async ([hostId, sessionId]) => {
              const payload = await fetch('/dsh-multihost/api/state', { credentials: 'same-origin' }).then((response) => response.json())
              const host = (payload?.hosts ?? []).find((item) => item.hostId === hostId)
              const running = []
              for (const workspace of host?.workspaces ?? []) {
                for (const session of workspace.sessions ?? []) {
                  if (session.running === true && (session.rawId ?? session.id) === sessionId) running.push(session.rawId ?? session.id)
                }
              }
              return running
            },
            [/^workspace:multihost:([^:]+):ws:/.exec(firstRemoteKey)?.[1] ?? '', createdRawId],
          )
        // 120s：远端模型忙（429 / 排队）时一句话也可能跑一分多钟，60s 会误判。
        const firstTurnIdle = await until('第一条回复结束', async () => (await readRunning()).length === 0, 120000).catch(
          () => false,
        )
        first.firstTurnSettled = Boolean(firstTurnIdle)
        if (!firstTurnIdle) {
          first.firstTurnRunning = await readRunning().catch(() => [])
          problems.push(`第一条回复 120s 没结束，停止用例可能测到队列里的下一轮（running: ${JSON.stringify(first.firstTurnRunning)}）`)
        }

        // 停止按钮：官方 `conversation.cancel()` 先 `sessions.scopeOf(this.ctx)` 解析
        // 会话作用域，再 `binding(id).session.cancel()`。远端 binding 没有作用域时这句
        // 抛错，而官方 `stop(sessionId)` 把它 `.catch(() => {})` 吞掉——表现是「点停止
        // 毫无反应，一个请求都不发」。这里发一条要跑一分钟的 bash 任务，点停止，
        // 要求真的发出 session/cancel 且远端 running 归零。
        const stopTurn = await page.evaluate(() => {
          const box = document.querySelector('textarea, [contenteditable="true"]')
          if (!box) return false
          box.focus()
          return true
        })
        if (stopTurn) {
          await page.keyboard.type('请用 bash 工具执行一条命令：for i in $(seq 1 60); do echo $i; sleep 1; done')
          await page.keyboard.press('Enter')
        }
        const stopButton = stopTurn
          ? await until(
              '远端运行中出现「停止」按钮',
              () =>
                page.evaluate(() => {
                  const button = [...document.querySelectorAll('button')].find((node) =>
                    (node.getAttribute('aria-label') ?? '').includes('停止'),
                  )
                  return button && !button.disabled ? button.getAttribute('aria-label') : null
                }),
              45000,
            ).catch(() => null)
          : null
        first.stopButton = stopButton
        if (stopButton) {
          await page.evaluate(() => {
            const button = [...document.querySelectorAll('button')].find((node) =>
              (node.getAttribute('aria-label') ?? '').includes('停止'),
            )
            button?.click()
          })
          const cancelCall = await until(
            '点停止后发出 session/cancel',
            () => rpcCalls.some((call) => call.endpoint === 'session/cancel' && call.status < 400),
            15000,
          ).catch(() => false)
          first.stopCancelCall = Boolean(cancelCall)
          if (!cancelCall) {
            problems.push(`点「停止」后没有发出 session/cancel（RPC 记录：${JSON.stringify(rpcCalls.slice(-4))}）`)
          }
          // 停止后远端 running 必须归零（/state 是宿主半的权威快照）
          const stopped = await until('停止后远端 running 归零', async () => (await readRunning()).length === 0, 20000).catch(
            () => false,
          )
          first.stopSettled = Boolean(stopped)
          if (!stopped) {
            first.stopStillRunning = await readRunning().catch(() => [])
            problems.push(`点「停止」后远端仍有会话处于 running（${JSON.stringify(first.stopStillRunning)}）`)
          }
          await sleep(600)
          await page.screenshot({ path: path.join(OUT, 'ui-5b-remote-stopped.png') })
        }

        // 清理：归档这次测试会话（远端），别在列表里堆空白会话
        if (created) {
          const cleanup = await page.evaluate(
            async ([sessionKey, groupKey]) => {
              const sessionId = sessionKey.replace(/^session:/, '')
              const match = /^workspace:multihost:([^:]+):ws:/.exec(groupKey ?? '')
              const hostId = match?.[1]
              if (!hostId) return { hostId: null, ok: false }
              const response = await fetch(`/dsh-multihost/api/hosts/${encodeURIComponent(hostId)}/rpc`, {
                method: 'POST',
                credentials: 'same-origin',
                headers: { 'content-type': 'application/json', 'x-dsh-multihost-action': '1' },
                body: JSON.stringify({
                  endpoint: 'workspace/archiveSession',
                  args: { request: { sessionId, stopActivity: true } },
                }),
              })
              const payload = await response.json().catch(() => null)
              return { hostId, ok: response.ok && payload?.ok !== false }
            },
            [created.key, firstRemoteKey],
          ).catch((error) => ({ ok: false, error: String(error) }))
          first.testSessionCleanup = cleanup
        }
      }
    }
  }

  // ---- 6) 远端终端（官方右侧栏 + 插件 WS 代理） ----
  if (targetSession) {
    // 回到那条远端会话（可能已被上一阶段切走或折叠）
    await page.evaluate((key) => {
      const group = document.querySelector(`[data-row-key="${key}"]`)
      if (group && group.getAttribute('aria-expanded') !== 'true') group.click()
    }, firstRemoteKey)
    await sleep(800)
    await page.evaluate((key) => document.querySelector(`[data-row-key="${key}"]`)?.click(), targetSession.key)
    await sleep(2000)
    await page.evaluate(() => {
      const open = [...document.querySelectorAll('button[aria-label]')].find((button) =>
        /打开右侧边栏|展开右侧边栏/.test(button.getAttribute('aria-label') || ''),
      )
      open?.click()
    })
    await sleep(1200)
    await page.evaluate(() => {
      document.querySelector('[data-sidebar-right-guide-entry="terminal"]')?.click()
    })
    await sleep(1500)
    await page.evaluate(() => {
      const button = document.querySelector('button[aria-label="选择 Shell"], button[aria-label="Select shell"]')
      button?.click()
    })
    await sleep(900)
    await page.evaluate(() => {
      const item = [...document.querySelectorAll('[role="menuitem"], [role="option"]')].find((node) => /bash/i.test(node.textContent || ''))
      item?.click()
    })
    const terminalReady = await until(
      '右侧栏终端出现 xterm',
      () => page.evaluate(() => Boolean(document.querySelector('.xterm-screen, .xterm'))),
      20000,
    ).catch(() => false)
    first.terminalPanel = Boolean(terminalReady)
    if (!terminalReady) {
      problems.push('远端会话的右侧栏终端没有出现 xterm')
    } else {
      const center = await page.evaluate(() => {
        const node = document.querySelector('.xterm-screen, .xterm')
        const rect = node.getBoundingClientRect()
        return { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 }
      })
      await page.mouse.click(center.x, center.y)
      await sleep(300)
      await page.keyboard.type('echo PBCHK-$((6*7))')
      await page.keyboard.press('Enter')
      await sleep(2500)
      const screen = await page.evaluate(() => document.querySelector('.xterm-screen, .xterm')?.innerText ?? '')
      first.terminalScreen = screen.slice(-160)
      await page.screenshot({ path: path.join(OUT, 'ui-6-remote-terminal.png') })
      if (!screen.includes('PBCHK-42')) problems.push(`远端终端没有回显 PBCHK-42：${screen.slice(-120)}`)

      // 清理：关掉这次自检创建的终端。不关的话远端会攒到 per-session 上限
      // （`Session terminal limit reached`），下一轮自检就打不开 xterm 了。
      const closed = await page.evaluate(async (groupKey) => {
        const recorded = (window.__DSH_PB_REQUESTS__ ?? []).filter(
          (entry) => /terminal\/create/.test(entry.body ?? '') && entry.payload?.ok === true,
        )
        const last = recorded.at(-1)
        const id = last?.payload?.value?.id
        const created = /"agentId":"([^"]+)"/.exec(last?.body ?? '')?.[1]
        if (!id || !created) return { ok: false, reason: '没有找到 terminal/create 的记录' }
        const hostId = /^workspace:multihost:([^:]+):ws:/.exec(groupKey ?? '')?.[1]
        if (!hostId) return { ok: false, reason: '没有解析出 hostId' }
        const response = await fetch(`/dsh-multihost/api/hosts/${encodeURIComponent(hostId)}/rpc`, {
          method: 'POST',
          credentials: 'same-origin',
          headers: { 'content-type': 'application/json', 'x-dsh-multihost-action': '1' },
          body: JSON.stringify({ endpoint: 'terminal/close', args: { agentId: created, id } }),
        })
        const payload = await response.json().catch(() => null)
        return { ok: payload?.ok === true, id }
      }, firstRemoteKey).catch((error) => ({ ok: false, reason: String(error) }))
      first.terminalClosed = closed
    }
  }

  // ---- 7) 计划预览：远端 session/follow 的 opening snapshot + session/page ----
  // 用远端已归档的「计划桥测试」会话：先解档 → 点开 → 点计划卡片 → 右侧栏应出现全文。
  // 只读远端历史，唯一的写入是解档/回档这条测试会话（与新建会话同级）。
  if (!QUICK) {
    const planTarget = await page.evaluate(async () => {
      const state = await fetch('/dsh-multihost/api/state', { credentials: 'same-origin' }).then((response) => response.json())
      for (const host of state?.hosts ?? []) {
        for (const workspace of host.workspaces ?? []) {
          for (const session of workspace.sessions ?? []) {
            if (!/计划桥测试/.test(session.title ?? '')) continue
            return {
              hostId: host.hostId,
              hostName: host.name,
              rawId: session.rawId,
              title: session.title,
              hostRowKey: `workspace:multihost:${host.hostId}:hostroot`,
              workspaceKey: `workspace:${workspace.id ?? ''}`,
              workspaceTitle: workspace.name ?? '未分组',
            }
          }
        }
      }
      return null
    })
    first.planPreview = { target: planTarget }

    const setArchived = (target, archived) =>
      page.evaluate(
        async ([hostId, sessionId, archive]) => {
          const response = await fetch(`/dsh-multihost/api/hosts/${encodeURIComponent(hostId)}/rpc`, {
            method: 'POST',
            credentials: 'same-origin',
            headers: { 'content-type': 'application/json', 'x-dsh-multihost-action': '1' },
            body: JSON.stringify({
              endpoint: archive ? 'workspace/archiveSession' : 'workspace/unarchiveSession',
              args: { request: { sessionId, ...(archive ? { stopActivity: true } : {}) } },
            }),
          })
          const payload = await response.json().catch(() => null)
          return response.ok && payload?.ok !== false
        },
        [target.hostId, target.rawId, archived],
      )

    if (!planTarget) {
      first.planPreview.skipped = '没有「计划桥测试」会话（找不到计划夹具）'
    } else {
      const unarchived = await setArchived(planTarget, false)
      first.planPreview.unarchived = unarchived
      if (!unarchived) problems.push('解档计划夹具会话失败（远端 workspace/unarchiveSession 被拒）')

      // 展开目标组，等 /state 把归档集刷新过来（行才会出现）
      const planRow = await until(
        '计划夹具会话出现在侧栏',
        async () => {
          await page.evaluate(([hostKey, workspaceKey]) => {
            for (const key of [hostKey, workspaceKey]) {
              const row = document.querySelector(`[data-row-key="${CSS.escape(key)}"]`)
              if (row && row.getAttribute('aria-expanded') !== 'true') row.click()
            }
          }, [planTarget.hostRowKey, planTarget.workspaceKey])
          return page.evaluate(
            (key) => {
              const row = document.querySelector(`[data-row-key="${key}"]`)
              if (!row) return null
              row.click()
              return row.innerText.replace(/\s+/g, ' ').trim()
            },
            `session:${planTarget.rawId}`,
          )
        },
        25000,
      ).catch(() => false)
      first.planPreview.rowAppeared = planRow

      if (!planRow) {
        problems.push(`解档后「${planTarget.title}」没有出现在侧栏（25s）`)
      } else {
        // 计划卡片由官方 ui-plan 从 tool/call(exit_plan_mode) 派生
        const card = await until(
          '计划卡片出现',
          () =>
            page.evaluate(() => {
              const node = document.querySelector('[data-plan-card]')
              if (!node) return null
              return { callId: node.getAttribute('data-plan-card'), title: (node.innerText ?? '').replace(/\s+/g, ' ').trim() }
            }),
          25000,
        ).catch(() => false)
        first.planPreview.card = card
        if (!card) {
          problems.push('远端会话里没有渲染出计划卡片（[data-plan-card] 未出现）')
        } else {
          await page.evaluate(() => document.querySelector('[data-plan-card]')?.click())
          // 官方页签先显示「正在读取计划…」，读成功后换成计划正文。
          // 注意 until 只认「真值」：读到正文或明确失败之前一律返回 null，
          // 否则第一轮（还在 loading）就会被当成最终状态。
          const loaded = await until(
            '计划全文',
            () =>
              page.evaluate(() => {
                const text = document.body.innerText ?? ''
                const hasBody = text.includes('恰好一行说明文字')
                const failed = text.includes('无法读取计划')
                if (!hasBody && !failed) return null
                return {
                  loading: text.includes('正在读取计划'),
                  failed,
                  // 夹具计划正文里的一句，卡片标题里没有
                  hasBody,
                  tabs: [...document.querySelectorAll('[data-dockkit-tab]')].map((node) => (node.textContent ?? '').trim()),
                }
              }),
            25000,
          ).catch(() => false)
          first.planPreview.loaded = loaded
          await page.screenshot({ path: path.join(OUT, 'ui-7-plan-preview.png') })
          if (!loaded) {
            problems.push('点击计划卡片后计划预览没有加载出来（25s）')
          } else {
            if (loaded.failed) problems.push('计划预览显示「无法读取计划」')
            if (!loaded.hasBody) problems.push('计划预览没有出现正文（可能仍停在「正在读取计划…」）')
            if (loaded.hasBody && loaded.loading) {
              // 正文已出，但页面上还留着 loading 文案 → 说明换了另一个页签，记录但不判失败
              first.planPreview.loadingLeftover = true
            }
          }
        }
      }

      // 回档，别把夹具会话留在列表里
      first.planPreview.rearchived = await setArchived(planTarget, true)
      if (!first.planPreview.rearchived) problems.push('回档计划夹具会话失败')
    }
  }

  // ---- 8) 在远端目录上添加工作区 ----
  // 选一个远端已存在、但还没登记成工作区的目录：在对话框里选主机 → 输入路径 →
  // 打开 → 远端 `workspace/create` → 侧栏出现该工作区行（按投影出来的行 key
  // 精确匹配，不靠标题文本）→ 用 `workspace/delete` 清掉。只注册/注销目录，
  // 不写任何文件。
  if (!QUICK) {
    // 候选目录必须已存在且尚未登记；可用 DSH_TEST_REMOTE_CWD 指定。
    const candidates = [...new Set([process.env.DSH_TEST_REMOTE_CWD, '/tmp'].filter(Boolean))]
    const target = await page.evaluate(async (paths) => {
      const state = await fetch('/dsh-multihost/api/state', { credentials: 'same-origin' }).then((response) => response.json())
      for (const host of state?.hosts ?? []) {
        if (host.status !== 'online') continue
        const used = new Set((host.workspaces ?? []).map((workspace) => workspace.cwd))
        const path = paths.find((candidate) => !used.has(candidate))
        if (path) return { hostId: host.hostId, hostName: host.name, path }
      }
      return null
    }, candidates)
    first.remoteAddWorkspace = { target }
    // 登记前的工作区集合：万一对话框把别的目录也登记了（旧版出过这种问题），
    // 清理时能一并处理。
    const workspacesBefore = await page.evaluate(async () => {
      try {
        const state = await (await fetch('/dsh-multihost/api/state', { credentials: 'same-origin' })).json()
        const map = {}
        for (const host of state?.hosts ?? []) {
          map[host.hostId] = (host.workspaces ?? [])
            .filter((workspace) => typeof workspace.workspaceId === 'string' && workspace.workspaceId)
            .map((workspace) => ({ workspaceId: workspace.workspaceId, cwd: workspace.cwd }))
        }
        return map
      } catch {
        return {}
      }
    })

    const findWorkspace = () =>
      page.evaluate(async ({ hostId, path }) => {
        const state = await fetch('/dsh-multihost/api/state', { credentials: 'same-origin' }).then((response) => response.json())
        const host = (state?.hosts ?? []).find((entry) => entry.hostId === hostId)
        const workspace = (host?.workspaces ?? []).find((entry) => entry.cwd === path)
        return workspace
          ? {
              workspaceId: workspace.workspaceId,
              cwd: workspace.cwd,
              title: workspace.name,
              rowKey: `workspace:${workspace.id ?? ''}`,
            }
          : null
      }, target)

    /**
     * 清理这次自检登记的远端工作区。
     *
     * 除了目标路径，还要收拾「意外多出来的」：对话框出过把父目录当成目标登记
     * 的问题，只按 cwd 找目标会漏掉它，让远端留下一条工作区登记（还会改变
     * 侧栏的目录层级）。
     */
    const remove = async () => {
      const found = await findWorkspace().catch(() => null)
      const extra = await page.evaluate(async (before) => {
        try {
          const state = await (await fetch('/dsh-multihost/api/state', { credentials: 'same-origin' })).json()
          const removed = []
          for (const host of state?.hosts ?? []) {
            const known = new Set((before[host.hostId] ?? []).map((workspace) => workspace.workspaceId))
            for (const workspace of host.workspaces ?? []) {
              if (typeof workspace.workspaceId !== 'string' || !workspace.workspaceId) continue
              if (known.has(workspace.workspaceId)) continue
              if (
                workspace.cwd === target.path
              ) {
                removed.push({ cwd: workspace.cwd, skipped: '由目标清理处理' })
                continue
              }
              const response = await fetch(`/dsh-multihost/api/hosts/${encodeURIComponent(host.hostId)}/rpc`, {
                method: 'POST',
                credentials: 'same-origin',
                headers: { 'content-type': 'application/json', 'x-dsh-multihost-action': '1' },
                body: JSON.stringify({ endpoint: 'workspace/delete', args: { request: { workspaceId: workspace.workspaceId } } }),
              })
              const payload = await response.json().catch(() => null)
              removed.push({ cwd: workspace.cwd, ok: response.ok && payload?.ok !== false })
            }
          }
          return removed
        } catch {
          return []
        }
      }, workspacesBefore).catch(() => [])
      const stray = (extra ?? []).filter((entry) => entry.skipped === undefined)
      if (stray.length > 0) {
        problems.push(`自检意外登记了其它目录并已清理：${stray.map((entry) => entry.cwd).join('、')}`)
      }
      if (!found?.workspaceId) return { ok: true, skipped: '没有登记（无需清理）', stray }
      const removed = await page.evaluate(async ({ hostId, workspaceId }) => {
        const response = await fetch(`/dsh-multihost/api/hosts/${encodeURIComponent(hostId)}/rpc`, {
          method: 'POST',
          credentials: 'same-origin',
          headers: { 'content-type': 'application/json', 'x-dsh-multihost-action': '1' },
          body: JSON.stringify({ endpoint: 'workspace/delete', args: { request: { workspaceId } } }),
        })
        const payload = await response.json().catch(() => null)
        return payload?.ok === true
      }, { hostId: target.hostId, workspaceId: found.workspaceId })
      return { ok: removed === true, workspaceId: found.workspaceId, stray }
    }

    if (!target) {
      first.remoteAddWorkspace.skipped = '没有可用的远端候选目录（都已被登记成工作区）'
    } else {
      try {
        const opened = await page.evaluate(() => {
          const buttons = [...document.querySelectorAll('button[aria-label]')].filter(
            (node) => node.offsetParent !== null && (node.getAttribute('aria-label') ?? '').includes('工作区'),
          )
          const button = buttons.find((node) => node.closest('[class*="headerActions"]')) ?? buttons[0]
          button?.click()
          return Boolean(button)
        })
        if (!opened) throw new Error('找不到「添加工作区」按钮')
        // 桌面端的本机选择器走原生系统对话框：对话框先渲染「系统对话框」分支，
        // 路径框只在非原生分支里，所以先切到远端主机再等路径框。
        await until(
          '对话框打开',
          () => page.evaluate(() => (document.body.innerText ?? '').includes('选择工作区目录')),
          15000,
        )
        // Modal 入场动画的第一帧里子树还没布局（offsetParent 为 null），按几何尺寸
        // 判断可见性并轮询点击，避免「标签明明在屏幕上却找不到」。
        const chipClicked = await until(
          `主机标签 ${target.hostName}`,
          () =>
            page.evaluate((name) => {
              const chip = [...document.querySelectorAll('button')].find((node) => {
                if ((node.innerText ?? '').trim() !== name) return false
                const rect = node.getBoundingClientRect()
                return rect.width > 0 && rect.height > 0
              })
              if (!chip) return null
              chip.click()
              return true
            }, target.hostName),
          15000,
        ).catch(() => false)
        if (!chipClicked) throw new Error(`对话框里找不到主机标签 ${target.hostName}`)
        await until(
          '路径框',
          () =>
            page.evaluate(() => {
              const input = document.querySelector('.dshp-pathInput')
              if (!input) return null
              const rect = input.getBoundingClientRect()
              return rect.width > 0 && rect.height > 0 ? true : null
            }),
          15000,
        )
        // 直接在页面里写值 + 发回车：三击选中在无头浏览器里不可靠（会把路径
        // 拼成错误路径），键盘焦点也可能被 Modal 的 focus trap 拿走。
        await page.evaluate((path) => {
          const input = document.querySelector('.dshp-pathInput')
          if (!input) return
          const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set
          setter.call(input, path)
          input.dispatchEvent(new Event('input', { bubbles: true }))
          input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
        }, target.path)
        // 只看 input.value 不够：值变了但目录没跳过去（回车被吞），此时点「打开」
        // 会登记**上一个**目录（实测把父目录当成目标目录注册过）。要等
        // 列表真正落到目标路径（组件把 listing.path 写在 data-path 上）。
        const listed = await until(
          `列出 ${target.path}`,
          () =>
            page.evaluate((path) => {
              const input = document.querySelector('.dshp-pathInput')
              if (!input || input.value !== path) return null
              if (input.dataset.path !== path) return null
              if ((document.body.innerText ?? '').includes('正在读取…')) return null
              return { path }
            }, target.path),
          20000,
        ).catch(() => null)
        if (!listed) {
          throw new Error(`输入路径后没有列出 ${target.path}（路径框的值与已列出目录不一致）`)
        }
        // 只在对话框里找按钮：计划页签自己也有一个「打开」，先到先得会点错。
        const confirmed = await page.evaluate(() => {
          const input = document.querySelector('.dshp-pathInput')
          const scope = input?.closest('[role="dialog"]') ?? input?.parentElement
          if (!scope) return false
          const open = [...scope.querySelectorAll('button')].find(
            (node) => node.offsetParent !== null && (node.innerText ?? '').trim() === '打开',
          )
          open?.click()
          return Boolean(open)
        })
        if (!confirmed) throw new Error('对话框里找不到「打开」按钮')
        const registered = await until('远端登记新工作区', findWorkspace, 30000)
        first.remoteAddWorkspace.registered = registered
        const appeared = await until(
          '侧栏出现新工作区组',
          () =>
            page.evaluate((expected) => {
              return document.querySelector(`[data-row-key="${CSS.escape(expected)}"]`) ? true : null
            }, registered.rowKey),
          25000,
        )
          .then(() => true)
          .catch(() => false)
        first.remoteAddWorkspace.appeared = appeared
        if (!appeared) problems.push(`在 ${target.hostName} 上添加工作区后侧栏没有出现「${registered.title}」`)
        await sleep(400)
        await page.screenshot({ path: path.join(OUT, 'ui-8-remote-workspace.png') })
      } catch (error) {
        first.remoteAddWorkspace.error = String(error?.message ?? error)
        first.remoteAddWorkspace.dialog = await page
          .evaluate(() => {
            const input = document.querySelector('.dshp-pathInput')
            const scope = input?.closest('[role="dialog"]')
            return scope ? (scope.innerText ?? '').slice(0, 400) : null
          })
          .catch(() => null)
        await page.screenshot({ path: path.join(OUT, 'ui-8-debug.png') }).catch(() => {})
        problems.push(`远端添加工作区失败：${first.remoteAddWorkspace.error}`)
      } finally {
        const removed = await remove().catch((error) => ({ ok: false, reason: String(error) }))
        first.remoteAddWorkspace.cleanup = removed
        if (removed.ok !== true) problems.push('清理远端测试工作区失败（远端可能残留一条工作区登记）')
        const unregistered = await until('远端登记已删除', async () => ((await findWorkspace().catch(() => null)) ? null : true), 25000)
          .then(() => true)
          .catch(() => false)
        first.remoteAddWorkspace.removed = unregistered
        if (!unregistered) problems.push('测试工作区没有从 /state 里消失')
        if (first.remoteAddWorkspace.registered) {
          const rowGone = await until(
            '侧栏移除测试工作区',
            () =>
              page.evaluate((expected) => {
                return document.querySelector(`[data-row-key="${CSS.escape(expected)}"]`) ? null : true
              }, first.remoteAddWorkspace.registered.rowKey),
            25000,
          )
            .then(() => true)
            .catch(() => false)
          first.remoteAddWorkspace.rowGone = rowGone
          if (!rowGone) problems.push('测试工作区注销后侧栏行没有消失')
        }
      }
    }
  }

  // ---- 9) 折叠迁移 + 分组方式联动 ----
  // 9a 一次性迁移：展开一个远端工作区组 → 官方记住 → 清插件标记重载 → 又被收起。
  // 9b 视图选项切到「按工作区」→ 分组自动退场、行回到平铺（真实路径 + 主机后缀）。
  // 9c 切回「按工作区树」→ 主机行回来。
  // 9d 设置页「远程主机」：没有侧栏块、没有排序按钮；「添加」开一个登记窗口。
  const probe = await page.evaluate(() => {
    const row = [...document.querySelectorAll('[data-row-key^="workspace:"]')].find((node) => {
      const match = /^workspace:multihost:([^:]+):ws:/.exec(node.getAttribute('data-row-key') ?? '')
      return Boolean(match) && match[1] !== 'local' && node.getAttribute('aria-expanded') !== null
    })
    if (!row) return null
    const key = row.getAttribute('data-row-key') ?? ''
    row.click()
    return { key, workspaceId: key.replace(/^workspace:/, '') }
  })
  first.migrationProbe = probe
  if (probe) {
    await sleep(900)
    const persisted = await page.evaluate((workspaceId) => {
      const raw = localStorage.getItem('dsh.workspace.view.v5') ?? ''
      return { hasKey: raw.includes(workspaceId), rawLength: raw.length }
    }, probe.workspaceId)
    first.autoCollapsePersisted = persisted
    if (!persisted.hasKey) problems.push('展开远端组后官方没有把折叠状态写进 localStorage（迁移无法验证）')
    await page.evaluate(() => {
      localStorage.removeItem('dsh-multihost.collapsedRemote.v1')
      localStorage.removeItem('dsh-multihost.collapsedRemote.migrated.v1')
    })
    await page.reload({ waitUntil: 'domcontentloaded', timeout: 40000 })
    await until(
      '重载后出现主机行',
      () => page.evaluate(() => document.querySelectorAll('[data-row-key^="workspace:"]').length > 0),
      30000,
    )
    await sleep(6000)
    for (const name of ['本机', ...hostNames]) {
      if (!(await expandHost(name))) problems.push(`重载后找不到主机行「${name}」`)
    }
    await sleep(1000)
    // 当前会话所在组按 keep 规则会保持展开；迁移断言只要求「探针组」
    // 在它不是当前会话组时重新收起。
    const probeState = await until(
      '重载后读取探针组折叠状态',
      () =>
        page.evaluate((key) => {
          const row = document.querySelector(`[data-row-key="${key}"]`)
          return row ? row.getAttribute('aria-expanded') : null
        }, probe.key),
      15000,
    ).catch(() => null)
    const currentWorkspaceId = await page.evaluate(async () => {
      const selected = [...document.querySelectorAll('[data-row-key^="session:"]')].find(
        (row) => /selected|selectedRow/i.test(row.className) || row.getAttribute('aria-selected') === 'true',
      )
      const selectedId = selected?.getAttribute('data-row-key')?.replace(/^session:/, '') ?? null
      if (!selectedId) return null
      try {
        const state = await fetch('/dsh-multihost/api/state', { credentials: 'same-origin' }).then((response) => response.json())
        for (const host of state?.hosts ?? []) {
          for (const workspace of host.workspaces ?? []) {
            // 远端会话在官方 store 与侧栏行里用虚拟 ID；状态里同时有 `id`（虚拟）和
            // `rawId`（裸 ID）。只用 rawId 比较会把当前远端会话组误判成「非当前组」。
            if ((workspace.sessions ?? []).some((session) => session.id === selectedId || session.rawId === selectedId)) {
              return workspace.workspaceId ?? null
            }
          }
        }
      } catch {
        /* 读不到就按非当前组处理 */
      }
      return null
    })
    const probeRawId = probe.workspaceId.replace(/^multihost:[^:]+:ws:/, '')
    const keepExpanded = currentWorkspaceId !== null && currentWorkspaceId === probeRawId
    const reCollapsed = keepExpanded ? probeState === 'true' : probeState === 'false'
    first.autoCollapseAfterReload = { probeState, currentWorkspaceId, keepExpanded, passed: reCollapsed }
    if (!reCollapsed) {
      problems.push(
        keepExpanded
          ? `重载后当前会话所在远端组没有保持展开（${probeState}）`
          : `重载后迁移没有把已展开的远端组收起来（${probeState}）`,
      )
    }
  } else {
    problems.push('找不到任何远端工作区行（迁移无法验证）')
  }

  // 9b 视图选项 → 按工作区：分组自动退场，行回到平铺（真实路径 + 主机后缀）
  const openViewOptions = async () => {
    const opened = await page.evaluate(() => {
      const button = [...document.querySelectorAll('button[aria-label]')].find(
        (node) => node.getAttribute('aria-label') === '视图选项',
      )
      if (!button) return false
      button.click()
      return true
    })
    if (!opened) problems.push('找不到「视图选项」按钮')
    await sleep(700)
  }
  const clickViewOption = async (label) => {
    const point = await page.evaluate((text) => {
      const nodes = [...document.querySelectorAll('*')].filter(
        (node) => (node.innerText ?? '').trim() === text && node.children.length === 0 && node.offsetParent !== null,
      )
      const node = nodes[0]
      if (!node) return null
      const rect = node.getBoundingClientRect()
      return { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 }
    }, label)
    if (!point) {
      problems.push(`视图选项里找不到「${label}」`)
      return false
    }
    await page.mouse.click(point.x, point.y)
    return true
  }

  await openViewOptions()
  await clickViewOption('按工作区')
  await sleep(2200)
  const flat = await page.evaluate(() => ({
    flag: localStorage.getItem('dsh-multihost.hostGroups.v2'),
    rows: [...document.querySelectorAll('[data-row-key^="workspace:"]')].map((row) => ({
      key: row.getAttribute('data-row-key') ?? '',
      text: (row.innerText ?? '').replace(/\s+/g, ' ').trim(),
    })),
  }))
  const flatHostRows = flat.rows.filter((row) => row.key.endsWith(':hostroot'))
  first.groupingOff = { flag: flat.flag, rowCount: flat.rows.length, hostRows: flatHostRows.map((row) => row.text) }
  if (flat.flag !== '0') problems.push(`切到「按工作区」后分组标记没有自动写回关（flag=${flat.flag}）`)
  if (flatHostRows.length > 0) problems.push(`平铺后仍出现主机行：${flatHostRows.map((row) => row.text).join('、')}`)
  // 期望值不能拿 §1 抓的 localGroups/remoteGroups：官方侧栏是虚拟列表，
  // 那时滚到屏幕外的组没进 DOM，而且远端工作区可能在自检过程中新增/消失。
  // 改成和 /state 对账，但按客户端同一条「可见」规则过滤：注册工作区全画；
  // 「未分组」桶只有存在可见会话（未归档且非空白）时才画。
  const stateWorkspaceCount = await page.evaluate(async () => {
    try {
      const state = await (await fetch('/dsh-multihost/api/state', { credentials: 'same-origin' })).json()
      let count = 0
      for (const host of state?.hosts ?? []) {
        if (host.status !== 'online') continue
        for (const workspace of host.workspaces ?? []) {
          if (typeof workspace.workspaceId === 'string' && workspace.workspaceId !== '') {
            count += 1
            continue
          }
          const visible = (workspace.sessions ?? []).some(
            (session) => session.archived !== true && session.blank !== true,
          )
          if (visible) count += 1
        }
      }
      return count
    } catch {
      return null
    }
  })
  const flatRemoteAll = flat.rows.filter((row) => /^workspace:multihost:[^:]+:ws:/.test(row.key) && !/:local:/.test(row.key))
  first.flatCounts = { rows: flat.rows.length, remote: flatRemoteAll.length, stateRemote: stateWorkspaceCount }
  if (typeof stateWorkspaceCount === 'number' && flatRemoteAll.length !== stateWorkspaceCount) {
    problems.push(`平铺后远端工作区行应为 ${stateWorkspaceCount}，实际 ${flatRemoteAll.length}`)
  }
  if (flat.rows.length <= flatRemoteAll.length) problems.push('平铺后没有出现本机工作区行')
  // 平铺时远端工作区标题要带「· 主机名」：没有主机行，后缀是唯一来源
  const flatRemote = flatRemoteAll
  const flatMissingSuffix = flatRemote.filter((row) => !hostNames.some((name) => row.text.endsWith(` · ${name}`)))
  first.flatSuffix = { remote: flatRemote.length, missing: flatMissingSuffix.map((row) => row.text) }
  if (flatRemote.length > 0 && flatMissingSuffix.length > 0) {
    problems.push(`平铺时远端工作区标题缺少「· 主机名」后缀：${flatMissingSuffix.map((row) => row.text).join('、')}`)
  }
  await page.screenshot({ path: path.join(OUT, 'ui-9-grouping-off.png') })

  // 9c 切回「按工作区树」：主机行回来（设置的投影只在这个分组方式下成立）
  await openViewOptions()
  await clickViewOption('按工作区树')
  await sleep(2600)
  const regrouped = await page.evaluate(() => ({
    flag: localStorage.getItem('dsh-multihost.hostGroups.v2'),
    hostRows: [...document.querySelectorAll('[data-row-key^="workspace:"]')]
      .filter((row) => (row.getAttribute('data-row-key') ?? '').endsWith(':hostroot'))
      .map((row) => (row.innerText ?? '').replace(/\s+/g, ' ').trim()),
  }))
  first.groupingOn = regrouped
  if (regrouped.flag !== '1') problems.push(`切回「按工作区树」后分组标记没有恢复（flag=${regrouped.flag}）`)
  if (regrouped.hostRows.length !== hostNames.length + 1) {
    problems.push(`切回分组后主机行应为 ${hostNames.length + 1} 行，实际 ${regrouped.hostRows.length}`)
  }

  // 9d 设置页「远程主机」：没有侧栏块、没有排序按钮，「添加」开登记窗口
  await page.evaluate(() => {
    ;[...document.querySelectorAll('button[aria-label]')]
      .find((node) => node.getAttribute('aria-label') === '账号菜单')
      ?.click()
  })
  await sleep(700)
  await page.evaluate(() => {
    ;[...document.querySelectorAll('[role="menuitem"], button')]
      .find((node) => (node.innerText ?? '').trim() === '设置' && node.offsetParent !== null)
      ?.click()
  })
  await sleep(1200)
  await page.evaluate(() => {
    ;[...document.querySelectorAll('button, [role="menuitem"], div')]
      .find((node) => (node.innerText ?? '').trim() === '远程主机' && node.offsetParent !== null)
      ?.click()
  })
  await sleep(900)
  const settingsPage = await page.evaluate(() => {
    const panel = document.querySelector('.dshp-set')
    if (!panel) return null
    const text = panel.innerText ?? ''
    return {
      title: (panel.querySelector('.dshp-set-title')?.innerText ?? '').trim(),
      text: text.replace(/\s+/g, ' ').trim().slice(0, 600),
      hosts: [...panel.querySelectorAll('.dshp-host')].map((card) => ({
        name: card.querySelector('.dshp-host-name')?.innerText?.trim() ?? null,
        origin: card.querySelector('.dshp-host-origin')?.innerText?.trim() ?? null,
        status: card.querySelector('.dshp-host-badge')?.innerText?.trim() ?? null,
        buttons: [...card.querySelectorAll('.dshp-host-actions button')].map((node) => (node.innerText ?? '').trim()),
      })),
      // 旧版遗留的侧栏块与排序按钮不能再出现
      hasSidebarHeading: text.includes('侧栏') || text.includes('按主机分组') || text.includes('收起全部远端工作区'),
      hasMoveButtons: [...panel.querySelectorAll('button')].some((node) => /^[↑↓]$/.test((node.innerText ?? '').trim())),
      addButtons: [...panel.querySelectorAll('button')].filter((node) => (node.innerText ?? '').trim() === '添加').length,
      // build 号页脚已移除；「添加」按钮要位于最后一张卡片下方，并与卡片左边缘对齐
      hasBuildText: /build\s+\d{4}-/.test(text),
      // 凭据文案已按用户反馈整体移除：只留红/绿/黄状态点 + 在线/离线/需要令牌徽标
      credentialText: /凭据|cookie/i.test(text),
      // 旧版另有 `title="cookie ✓"` 的调试悬浮文案，属性值不在 innerText 里，需要单独查
      credentialTitle: [...panel.querySelectorAll('[title]')].some((node) => /cookie|凭据/i.test(node.getAttribute('title') ?? '')),
      addBelowCards: (() => {
        const add = [...panel.querySelectorAll('button')].find((node) => (node.innerText ?? '').trim() === '添加')
        const cards = [...panel.querySelectorAll('.dshp-host')]
        if (!add || cards.length === 0) return null
        const last = cards.at(-1).getBoundingClientRect()
        const rect = add.getBoundingClientRect()
        return { below: rect.top >= last.bottom, alignedLeft: Math.abs(rect.left - cards[0].getBoundingClientRect().left) <= 1 }
      })(),
      // 设置导航里我们那条：图标走 settings.section.icon，不再改 DOM。
      navIcon: (() => {
        const button = [...document.querySelectorAll('nav button')]
          .find((node) => (node.textContent ?? '').trim() === '远程主机')
        if (!button) return null
        const svg = button.querySelector('svg')
        return {
          label: (button.innerText ?? '').trim(),
          icon: svg?.getAttribute('data-icon') ?? null,
        }
      })(),
      flag: localStorage.getItem('dsh-multihost.hostGroups.v2'),
    }
  })
  first.settingsPage = settingsPage
  if (!settingsPage) {
    problems.push('设置页找不到「远程主机」内容（.dshp-set 未渲染）')
  } else {
    // 状态徽标只用固定文案：离线一律叫「离线」（验收反馈：不该出现「连不上」）
    const STATE_LABELS = new Set(['在线', '离线', '需要令牌', '证书不受信', '不是 dsh', '版本不兼容', '超时', '已停用'])
    for (const host of settingsPage.hosts ?? []) {
      if (host.status && !STATE_LABELS.has(host.status)) {
        problems.push(`主机「${host.name}」的状态文案是「${host.status}」，不在 在线/离线/需要令牌/证书不受信/不是 dsh/版本不兼容/超时/已停用 之内`)
      }
    }
    if (settingsPage.hasSidebarHeading) problems.push('设置页仍出现「侧栏 / 按主机分组 / 收起全部远端工作区」字样（应整体移除）')
    if (settingsPage.hasMoveButtons) problems.push('设置页主机卡片仍有「上移/下移」按钮（应移除）')
    if (settingsPage.addButtons !== 1) problems.push(`设置页「添加」按钮应只有 1 个，实际 ${settingsPage.addButtons}`)
    if (settingsPage.hasBuildText) problems.push('设置页仍显示 build 号（应移除）')
    if (settingsPage.credentialText || settingsPage.credentialTitle) problems.push('设置页仍出现「凭据 / cookie」文案（应只留 在线/离线/需要令牌 徽标）')
    if (settingsPage.addBelowCards && !settingsPage.addBelowCards.below) {
      problems.push('「添加」按钮没有放在卡片下方')
    }
    if (settingsPage.addBelowCards && !settingsPage.addBelowCards.alignedLeft) {
      problems.push('「添加」按钮没有和卡片左边缘对齐')
    }
    if (!settingsPage.navIcon) problems.push('设置导航里找不到「远程主机」那条')
    else if (!/globe/i.test(settingsPage.navIcon.icon ?? '')) {
      problems.push(`设置导航「远程主机」没有用 settings.section.icon 的 globe 图标（实际 ${settingsPage.navIcon.icon}）`)
    }
    if (settingsPage.hosts.length !== hostNames.length) {
      problems.push(`设置页应列出 ${hostNames.length} 台主机，实际 ${settingsPage.hosts.length}`)
    }
    for (const card of settingsPage.hosts) {
      for (const label of ['刷新', '令牌', '删除']) {
        if (!card.buttons.includes(label)) problems.push(`主机卡片「${card.name}」缺少按钮「${label}」（${card.buttons.join('/')}）`)
      }
    }
  }
  await page.screenshot({ path: path.join(OUT, 'ui-10-settings.png') })

  // 「添加」→ 登记窗口（只验证表单出现，不真的登记，避免污染注册表）
  const addHostClick = await page.evaluate(() => {
    const button = [...document.querySelectorAll('.dshp-set button')].find((node) => (node.innerText ?? '').trim() === '添加')
    if (!button) return false
    button.click()
    return true
  })
  await sleep(800)
  const addHostForm = await page.evaluate(() => {
    const form = document.querySelector('.dshp-form')
    if (!form) return null
    const scope = form.closest('[role="dialog"]') ?? document
    return {
      fields: [...form.querySelectorAll('.dshp-field > label')].map((node) => (node.innerText ?? '').trim()),
      inputs: form.querySelectorAll('input').length,
      footer: [...scope.querySelectorAll('button')].map((node) => (node.innerText ?? '').trim()).slice(0, 8),
      // 「跳过证书校验」曾继承对话框的 14px，比旁边 12px 的字段标签大一号
      // （回归：两处字号要一致）
      checkFont: (() => {
        const label = form.querySelector('.dshp-check')
        if (!label) return null
        const fieldLabel = form.querySelector('.dshp-field > label')
        return {
          check: parseFloat(getComputedStyle(label).fontSize),
          field: fieldLabel ? parseFloat(getComputedStyle(fieldLabel).fontSize) : null,
        }
      })(),
      // 页面主体不应该还留着旧的内联表单
      inlineFormVisible: Boolean(document.querySelector('.dshp-set > form')),
    }
  })
  first.settingsAddDialog = { opened: addHostClick, form: addHostForm }
  if (!addHostClick) problems.push('设置页点「添加」没有反应')
  if (!addHostForm) problems.push('「添加」之后没有弹出登记窗口（.dshp-form 未出现）')
  else {
    if (addHostForm.fields.join('/') !== '名称/地址/访问令牌') {
      problems.push(`登记窗口字段应为 名称/地址/访问令牌，实际 ${addHostForm.fields.join('/')}`)
    }
    if (!addHostForm.footer.includes('添加')) problems.push(`登记窗口底部没有「添加」按钮（${addHostForm.footer.join('/')}）`)
    if (addHostForm.inlineFormVisible) problems.push('设置页仍保留内联的「添加」表单块')
    if (addHostForm.checkFont) {
      const { check, field } = addHostForm.checkFont
      if (!(check <= 12.5)) problems.push(`「跳过证书校验」字号 ${check}px 偏大（应与字段标签同为 12px）`)
      if (field !== null && Math.abs(check - field) > 0.5) {
        problems.push(`「跳过证书校验」字号 ${check}px 与字段标签 ${field}px 不一致`)
      }
    }
  }
  await page.screenshot({ path: path.join(OUT, 'ui-10b-add-host.png') })
  // 关闭设置浮层：一次 Escape 只关得掉「添加主机」弹窗，设置页本身还开着。
  // 不关就往下走，后面点会话行虽然能用 JS 点穿，但截图/正文都会被浮层盖住。
  for (let attempt = 0; attempt < 4; attempt += 1) {
    const openDialogs = await page.evaluate(() => document.querySelectorAll('[role="dialog"]').length)
    if (openDialogs === 0) break
    await page.keyboard.press('Escape')
    await sleep(400)
    const still = await page.evaluate(() => document.querySelectorAll('[role="dialog"]').length)
    if (still > 0) {
      await page.evaluate(() => {
        const dialog = document.querySelector('[role="dialog"]')
        const close = dialog?.querySelector('button[aria-label*="关闭"], button[aria-label*="Close"]')
        close?.click()
      })
      await sleep(300)
    }
  }
  if (await page.evaluate(() => document.querySelectorAll('[role="dialog"]').length)) {
    problems.push('设置浮层没有关掉（§10 开始前）')
  }

  // 10 远端会话的「已编辑 N 个文件」卡片（官方 ui-deliverables）
  //    卡片用普通 fetch 读 `/api/changes.summary?sessionId=…&seq=…`，摘要只存在
  //    记录它的那个 Host 进程里。联邦视图里那个会话属于远端，本机路由只能 404，
  //    所以插件把它改写到 `/dsh-multihost/api/asset` 转发。这里：
  //      1) 找一条**真带 `workspace/changes` 宣告**的远端会话（没有就记 skipped）；
  //      2) 先确认远端摘要还活着（Host 重启就没了，那是既定行为，记 skipped）；
  //      3) 打开它，断言卡片出现、转发 200、没有任何直连 `/api/changes.*`。
  const changesFixture = await page.evaluate(async () => {
    const state = await (await fetch('/dsh-multihost/api/state', { credentials: 'same-origin' })).json()
    const candidates = []
    for (const host of state.hosts ?? []) {
      if (host.enabled !== true || host.status !== 'online') continue
      for (const workspace of host.workspaces ?? []) {
        for (const session of (workspace.sessions ?? []).slice(0, 3)) {
          if (session.archived === true) continue
          candidates.push({
            hostId: host.hostId,
            hostName: host.name,
            workspaceId: workspace.id ?? '',
            workspaceTitle: workspace.name ?? '',
            sessionId: session.rawId,
          })
        }
      }
    }
    const probe = (candidate) =>
      new Promise((resolve) => {
        let settled = false
        let socket
        const finish = (value) => {
          if (settled) return
          settled = true
          clearTimeout(timer)
          try {
            socket?.close()
          } catch {
            /* 忽略 */
          }
          resolve(value)
        }
        const timer = setTimeout(() => finish(null), 3000)
        try {
          const scheme = location.protocol === 'https:' ? 'wss:' : 'ws:'
          const query = new URLSearchParams({ hostId: candidate.hostId, sessionId: candidate.sessionId })
          socket = new WebSocket(`${scheme}//${location.host}/dsh-multihost/api/follow?${query.toString()}`)
        } catch {
          finish(null)
          return
        }
        socket.addEventListener('message', (event) => {
          let message
          try {
            message = JSON.parse(event.data)
          } catch {
            return
          }
          const value = message?.value
          if (message?.type !== 'item' || value?.type !== 'snapshot' || !Array.isArray(value.records)) return
          const index = value.records.findIndex((item) => (item?.event?.type ?? item?.type) === 'workspace/changes')
          if (index < 0) return finish(null)
          const record = value.records[index]
          finish({
            ...candidate,
            seq: record.event?.seq ?? record.seq ?? null,
            // 官方对话是虚拟滚动：改动卡片只有在**靠近尾部**的那一轮才会被渲染。
            // 记录太靠前时打开会话看不到卡片，不是转发失败。
            recent: index >= value.records.length - 100,
          })
        })
        socket.addEventListener('error', () => finish(null))
      })
    let fallback = null
    for (const candidate of candidates.slice(0, 8)) {
      const found = await probe(candidate)
      if (!found) continue
      if (found.recent) return found
      if (!fallback) fallback = found
    }
    return fallback
  })

  if (!changesFixture) {
    first.changesCard = { skipped: '远端没有带 workspace/changes 宣告的会话' }
  } else if (changesFixture.recent === false) {
    // 只有很靠前的改动记录：虚拟滚动不会渲染那一轮，卡片自然看不到。
    first.changesCard = { skipped: '带改动的轮次不在会话尾部（虚拟滚动不渲染，换一条会话才能验）' }
  } else {
    const summaryProbe = await page.evaluate(async (fixture) => {
      const path = `/api/changes.summary?sessionId=${encodeURIComponent(fixture.sessionId)}&seq=${fixture.seq}`
      const url = `/dsh-multihost/api/asset?hostId=${encodeURIComponent(fixture.hostId)}&path=${encodeURIComponent(path)}`
      const response = await fetch(url, { credentials: 'same-origin' })
      const body = await response.text()
      let summary = null
      try {
        summary = JSON.parse(body)
      } catch {
        /* 下面按形状不合格处理 */
      }
      // 官方 `isChangesSummary` 的必填项（turn/cwd/files）；0.3.0 之前的旧格式摘要
      // 可能没有 cwd（0.2.x 如此），官方客户端会按 missing 处理，卡片本来就不会渲染。
      // 这不是转发的回归，和 HTTP 404 一样记 skipped。
      const cardShape = Boolean(
        summary
          && Number.isSafeInteger(summary.turn)
          && typeof summary.cwd === 'string'
          && Array.isArray(summary.files),
      )
      return { status: response.status, upstream: response.headers.get('x-multihost-upstream'), cardShape }
    }, changesFixture)

    if (summaryProbe.status !== 200) {
      first.changesCard = { skipped: `远端摘要已不可读（HTTP ${summaryProbe.status}）` }
    } else if (summaryProbe.cardShape !== true) {
      first.changesCard = { skipped: '远端摘要缺官方卡片必填字段（turn/cwd/files），官方客户端按 missing 处理' }
    } else {
      // 先展开该会话所属主机与工作区（行 key 是投影出来的虚拟 id），再点中那条会话
      const expandRow = async (rowKey) => {
        const clicked = await page.evaluate((key) => {
          const row = document.querySelector(`[data-row-key="${CSS.escape(key)}"]`)
          if (!row) return false
          if (row.getAttribute('aria-expanded') !== 'true') row.click()
          return true
        }, rowKey)
        await sleep(700)
        return clicked
      }
      const hostRowKey = `workspace:multihost:${changesFixture.hostId}:hostroot`
      if (!(await expandRow(hostRowKey))) problems.push('§10 找不到 owning Host 的主机行（无法展开工作区）')
      if (!(await expandRow(`workspace:${changesFixture.workspaceId}`))) {
        problems.push('§10 找不到该会话所在的工作区行（无法展开会话）')
      }
      await sleep(200)
      const clicked = await page.evaluate(
        (id) => {
          const row = document.querySelector(`[data-row-key="session:${id}"]`)
          row?.click()
          return Boolean(row)
        },
        changesFixture.sessionId,
      )
      if (!clicked) problems.push('侧栏里找不到带改动记录的远端会话行（§10 无法打开）')
      const cardShown = clicked
        ? await until(
            '远端会话里出现改动文件卡片',
            async () => page.evaluate(() => /已编辑\s*\d+\s*个文件/.test(document.body.innerText)),
            25000,
          ).catch(() => false)
        : false
      await page.screenshot({ path: path.join(OUT, 'ui-11-changes-card.png') })
      const forwarded = assetProxies.filter((item) => item.status === 200 && item.target.startsWith('/api/changes.summary'))
      if (!cardShown) problems.push('远端会话没有渲染出「已编辑 N 个文件」卡片（摘要没转发成功？）')
      if (forwarded.length === 0) problems.push('改动摘要没有走 /dsh-multihost/api/asset 转发（仍是直连 /api/changes.summary）')
      // 只认「这条远端会话」的直连失败：本机会话的摘要随 Host 重启消失，
      // 那是官方的既定行为（卡片不出现），不是本节的回归。
      const directHits = directChanges.filter(
        (item) => item.status >= 400 && item.url.includes(encodeURIComponent(changesFixture.sessionId)),
      )
      if (directHits.length > 0) problems.push(`仍有直连 /api/changes.* 的失败请求：${JSON.stringify(directHits.slice(0, 2))}`)
      // 同一轮顺带核对回复下的 👍/👎：messageFeedback 走远端 RPC，不转发就会
      // 在本机读不到远端会话的反馈，评分条下方显示「反馈状态加载失败」。
      // 反馈状态是懒加载的（首次 focus 或悬停评分按钮才读），所以这里主动 focus 一下。
      const feedbackFocused = await page.evaluate(() => {
        const button = [...document.querySelectorAll('button[aria-label]')].find(
          (node) => node.getAttribute('aria-label') === '好的回答',
        )
        if (!button) return false
        button.focus()
        button.dispatchEvent(new PointerEvent('pointerover', { bubbles: true }))
        return true
      })
      await sleep(1500)
      const feedback = await page.evaluate(() => ({
        failed: (document.body.innerText ?? '').includes('反馈状态加载失败'),
        buttons: document.querySelectorAll('[aria-label="好的回答"]').length,
      }))
      const feedbackCalls = rpcCalls.filter((item) => item.endpoint.startsWith('messageFeedback/'))
      if (feedback.failed) problems.push('远端会话里出现「反馈状态加载失败」（messageFeedback 没有转发）')
      if (feedbackCalls.some((item) => item.status >= 400)) {
        problems.push(`messageFeedback 转发失败：${JSON.stringify(feedbackCalls.filter((item) => item.status >= 400).slice(0, 2))}`)
      }
      if (feedbackFocused && !feedbackCalls.some((item) => item.endpoint === 'messageFeedback/list' && item.status === 200)) {
        problems.push('远端会话的反馈状态没有经 messageFeedback/list 读到（RPC 里没有成功的 list）')
      }
      first.changesCard = {
        host: changesFixture.hostName,
        sessionId: changesFixture.sessionId,
        seq: changesFixture.seq,
        shown: Boolean(cardShown),
        forwarded: forwarded.length,
        directHits: directHits.length,
        feedback: {
          focused: feedbackFocused,
          failed: feedback.failed,
          calls: feedbackCalls.length,
          buttons: feedback.buttons,
        },
      }
    }
  }

  // ---- §11 自动化任务面板：只显示本机任务，远端任务不进入 ----
  // 「自动化任务」是全局跨会话视图，和「插件」页一样只应显示本机的东西：
  // 远端任务混进来会被当成本机任务操作（改期/删除会打到别的机器上）。
  // 这里用官方信封独立读本机 catalog，核对 ① 面板能列出本机任务；
  // ② 插件不提供合并路由。
  {
    // 前面的设置页收尾只按了一次 Escape（关的是「添加主机」弹窗），设置浮层
    // 可能还盖在页面上；重载一次得到干净页面再切到自动化任务页。
    await page.goto(base, { waitUntil: 'domcontentloaded', timeout: 40000 })
    await until(
      '重载后侧栏出现工作区行',
      () => page.evaluate(() => document.querySelectorAll('[data-row-key^="workspace:"]').length > 0),
      30000,
    ).catch(() => {})
    await sleep(1500)
    const local = await page.evaluate(async () => {
      try {
        const response = await fetch('/api/schedule/catalog', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            type: 'client-request',
            rpcId: `ui-check-${Date.now()}`,
            method: 'schedule/catalog',
            payload: { args: {} },
          }),
        })
        const envelope = await response.json()
        const result = envelope?.result
        if (result?.ok !== true) return { ok: false, ids: [], titles: [] }
        const records = Array.isArray(result.value) ? result.value : []
        return {
          ok: true,
          ids: records.map((record) => record?.id).filter((id) => typeof id === 'string'),
          titles: records.map((record) => record?.title).filter((title) => typeof title === 'string' && title),
        }
      } catch {
        return { ok: false, ids: [], titles: [] }
      }
    })
    const mergedRoute = await page.evaluate(() =>
      fetch('/dsh-multihost/api/schedule', { credentials: 'same-origin' })
        .then((response) => response.status)
        .catch(() => 0),
    )
    if (mergedRoute !== 404) {
      problems.push(`插件仍在合并远端定时任务（/dsh-multihost/api/schedule 返回 ${mergedRoute}，应为 404）`)
    }

    const opened = await page.evaluate(() => {
      const button = [...document.querySelectorAll('button,a,[role="button"]')].find(
        (node) => node.textContent?.trim() === '自动化任务',
      )
      if (!button) return false
      button.click()
      return true
    })
    if (!opened) problems.push('侧栏找不到「自动化任务」入口（§11）')
    await until(
      '自动化任务页出现标题',
      () => page.evaluate(() => (document.body.innerText ?? '').includes('已开启')),
      10000,
    ).catch(() => problems.push('「自动化任务」页没有渲染出来（§11）'))
    await sleep(1200)
    // 夹具里的任务可能已经投递完/结束（status=ended；0.3.0 状态为 active|paused|ended），
    // 默认的「已开启」看不到它，点「全部」再断言——这不是插件的数据问题。
    await page.evaluate(() => {
      const all = [...document.querySelectorAll('button, [role="tab"], [role="radio"]')].find(
        (node) => (node.textContent ?? '').trim() === '全部',
      )
      all?.click()
    })
    await sleep(1000)
    const text = await page.evaluate(() => document.body.innerText ?? '')
    const missing = local.titles.filter((title) => !text.includes(title))
    if (missing.length > 0 && local.ok) {
      problems.push(`「自动化任务」面板看不到本机任务：${missing.join('、')}`)
    }
    await page.screenshot({ path: path.join(OUT, 'ui-12-schedule.png') })
    first.schedulePanel = {
      localCatalogReadable: local.ok,
      local: local.ids.length,
      mergedRouteStatus: mergedRoute,
      missingFromPanel: missing.length,
    }
  }

  // ---- 12) 本机添加工作区：走新会话下拉的「添加工作区」 ----
  // 这条路径和侧栏「+」不同：它由本插件的 picker → adoptDirectory →
  // `createWorkspace({ path })` 完成。历史上这里把 path 多包了一层，边界
  // 校验直接拒绝，表现为「本机添加工作区失败」。
  // 当前中栏可能停在远端会话；先切回本机会话，避免「新会话」落进远端工作区。
  const localTree = await readTree()
  const localTarget = localTree.sessions.find((row) => !row.hostId || row.hostId === 'local')
  if (localTarget) {
    await page.evaluate((key) => document.querySelector(`[data-row-key="${key}"]`)?.click(), localTarget.key)
    await sleep(2000)
  }
  await page.evaluate(() => {
    const button = [...document.querySelectorAll('button')].find((node) => (node.innerText ?? '').replace(/\s+/g, '') === '新会话')
    button?.click()
  })
  const heroReady = await until(
    '新会话起始页',
    () => page.evaluate(() => document.querySelector('[data-phase]')?.getAttribute('data-phase') === 'hero'),
    15000,
  ).catch(() => false)
  if (!heroReady) {
    first.localAddWorkspace = { skipped: true, reason: '没回到起始页，无法打开工作区下拉' }
  } else {
    const openedPicker = await page.evaluate(() => {
      const label = document.querySelector('[class*="workspaceLabel"]')
      const button = label?.closest('button')
      button?.click()
      return Boolean(button)
    })
    await sleep(800)
    const clickedAdd = await page.evaluate(() => {
      const node = [...document.querySelectorAll('button,[role="menuitem"]')].find((entry) =>
        /添加工作区/.test(entry.innerText ?? ''),
      )
      node?.click()
      return Boolean(node)
    })
    await sleep(1000)
    const hasNativePick = await page.evaluate(() =>
      [...document.querySelectorAll('button')].some((node) => (node.innerText ?? '').trim() === '选择目录…'),
    )
    if (!openedPicker || !clickedAdd || !hasNativePick) {
      first.localAddWorkspace = { openedPicker, clickedAdd, hasNativePick }
      problems.push('新会话工作区下拉里打不开「添加工作区 / 选择目录…」')
    } else {
      const callsBefore = localCreateCalls.length
      const beforeRowKeys = await page.evaluate(() =>
        [...document.querySelectorAll('[data-row-key^="workspace:"]')].map((row) => row.getAttribute('data-row-key')),
      )
      await page.evaluate(() => {
        const node = [...document.querySelectorAll('button')].find((entry) => (entry.innerText ?? '').trim() === '选择目录…')
        node?.click()
      })
      // 目录是同一个：工作区已存在时 `workspace/create` 返回 created:false，
      // 侧栏不会「新出现」一行——所以同时接受「已有行」与「新行」。
      const row = await until(
        '本机工作区出现在侧栏',
        () =>
          page.evaluate(
            (seen) =>
              [...document.querySelectorAll('[data-row-key^="workspace:"]')]
                .map((entry) => ({
                  key: entry.getAttribute('data-row-key'),
                  text: (entry.innerText ?? '').replace(/\s+/g, ' ').trim(),
                  isNew: !seen.includes(entry.getAttribute('data-row-key')),
                }))
                .find((entry) => entry.text.includes('ui-local-ws')) ?? null,
            beforeRowKeys,
          ),
        20000,
      ).catch(() => null)
      const okCall = await until(
        'workspace/create 返回成功',
        () => localCreateCalls.slice(callsBefore).some((call) => call.ok === true),
        20000,
      ).catch(() => false)
      first.localAddWorkspace = { row, ok: Boolean(okCall), calls: localCreateCalls.slice(callsBefore) }
      if (!okCall) problems.push('本机「添加工作区」的 workspace/create 没有返回成功')
      if (!row) problems.push('本机目录没有被添加成工作区（新会话下拉 → 添加工作区 → 选择目录…）')
      await page.screenshot({ path: path.join(OUT, 'ui-13-local-workspace.png') })
    }
  }

  // ---- 收尾 ----
  const { realErrors, knownWarnings } = classifyConsoleErrors(consoleErrors, apiErrors, KNOWN_NOISE)
  const result = { base, mode: QUICK ? 'quick' : 'full', ...first, apiErrors, consoleErrors: realErrors, knownWarnings }
  fs.writeFileSync(path.join(OUT, 'ui-check.json'), JSON.stringify(result, null, 2))
  console.log(JSON.stringify(result, null, 2))
  if (realErrors.length) problems.push(`页面报错 ${realErrors.length} 条`)

  if (problems.length) {
    console.error('\n断言失败：')
    for (const problem of problems) console.error(' -', problem)
    process.exitCode = 1
  } else {
    console.log('\n全部断言通过')
  }
} finally {
  await browser.close()
}
