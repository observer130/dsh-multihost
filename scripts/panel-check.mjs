#!/usr/bin/env node
/**
 * 派生面板自检：远端文档预览、自动化任务页、会话面板与子代理。
 *
 *   node scripts/panel-check.mjs            # 用 $DSH_TEST_OUT/pb-web.log（默认 .tmp/）里的实例
 *   node scripts/panel-check.mjs --base <url>
 *
 * 与 ui-check 分开：这几项依赖远端数据（有交付物的会话、真实任务、带子代理的
 * 会话），不是每个环境都齐；缺数据时记为 skipped，不算失败。
 *
 * 产物：.tmp/panel-check.json、panel-preview.png（DSH_TEST_OUT 可覆盖）
 * 退出码：0 通过（含 skipped）；1 有断言失败或页面报错。
 */
import fs from 'node:fs'
import path from 'node:path'
import { OUT, chromePath, classifyConsoleErrors, loadPuppeteer } from './check-env.mjs'

const puppeteer = loadPuppeteer()
fs.mkdirSync(OUT, { recursive: true })

function readBase() {
  const index = process.argv.indexOf('--base')
  if (index !== -1 && process.argv[index + 1]) return process.argv[index + 1]
  const log = path.join(OUT, 'pb-web.log')
  const match = fs.readFileSync(log, 'utf8').match(/http:\/\/[\d.]+:\d+\/\?token=\S+/)
  if (!match) throw new Error('日志里没有带 token 的 URL')
  return match[0]
}

const base = readBase()
const problems = []
const result = { preview: null, schedule: null }
const browser = await puppeteer.launch({
  executablePath: chromePath(),
  headless: 'new',
  args: ['--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage'],
})

try {
  const page = await browser.newPage()
  await page.setViewport({ width: 1440, height: 900 })
  const consoleErrors = []
  // 与 ui-check 同口径：记录插件路由的失败响应体，供收尾时区分远端业务拒绝与真故障。
  const apiErrors = []
  page.on('console', (message) => {
    if (message.type() === 'error' && !/Immer|status of 404/.test(message.text())) consoleErrors.push(message.text())
  })
  page.on('pageerror', (error) => consoleErrors.push(String(error)))
  page.on('response', async (response) => {
    const url = response.url()
    if (!url.includes('/dsh-multihost/') || response.status() < 400) return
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

  await page.goto(base, { waitUntil: 'networkidle2', timeout: 40000 })
  // 没有影子树（`.dshp-root` 是旧版影子树的类名），等官方工作区行出现即可
  await page.waitForFunction(() => document.querySelectorAll('[data-row-key^="workspace:"]').length > 0, {
    timeout: 30000,
  })
  await new Promise((resolve) => setTimeout(resolve, 6000))

  // 找一条带交付物、且在侧栏可见的远端会话
  const candidates = await page.evaluate(async () => {
    const state = await (await fetch('/dsh-multihost/api/state', { credentials: 'same-origin' })).json()
    const hosts = (state.hosts ?? []).filter((host) => host.status === 'online')
    const found = []
    for (const host of hosts) {
      for (const workspace of host.workspaces ?? []) {
        for (const session of (workspace.sessions ?? []).slice(0, 8)) {
          if (session.archived === true || !session.title) continue
          const url = `/dsh-multihost/api/session?hostId=${encodeURIComponent(host.hostId)}&id=${encodeURIComponent(session.rawId)}&limit=200&raw=1`
          const raw = await (await fetch(url, { credentials: 'same-origin' })).json()
          const hasDeliverable = (raw.records ?? []).some((record) => record.event?.type === 'deliverables/presented')
          if (hasDeliverable) {
            found.push({ title: session.title, hostId: host.hostId, rawId: session.rawId, cwd: workspace.cwd ?? null })
          }
        }
      }
    }
    return found
  })
  // 展开所有工作区组。主机分组开着时是两层：先展开主机行，子工作区行才出现，
  // 所以要跑几趟（每趟只点当前 DOM 里的折叠行）。
  for (let pass = 0; pass < 3; pass += 1) {
    await page.evaluate(() => {
      for (const row of document.querySelectorAll('[data-row-key^="workspace:"]')) {
        if (row.getAttribute('aria-expanded') !== 'true') row.click()
      }
    })
    await new Promise((resolve) => setTimeout(resolve, 900))
  }

  const statFile = (entry, file) =>
    page
      .evaluate(
        async ([hostId, sessionId, path]) => {
          const response = await fetch(`/dsh-multihost/api/hosts/${encodeURIComponent(hostId)}/rpc`, {
            method: 'POST',
            credentials: 'same-origin',
            headers: { 'content-type': 'application/json', 'x-dsh-multihost-action': '1' },
            body: JSON.stringify({ endpoint: 'workspaceFiles/stat', args: { workspaceFileScopeId: sessionId, path } }),
          })
          const payload = await response.json().catch(() => null)
          return { ok: response.ok && payload?.ok === true, status: response.status }
        },
        [entry.hostId, entry.rawId, file],
      )
      .catch(() => ({ ok: false }))

  // 逐个候选会话试：打开 → 收集正文里的文件引用 → stat 挑一个真能读到的 → 点开。
  // 交付物卡片可能指向已删除的路径，那是数据问题：换下一个候选，而不是判插件失败。
  let openedTitle = null
  let previewDone = false
  const tried = []
  for (const entry of candidates) {
    if (previewDone) break
    const clicked = await page.evaluate((wanted) => {
      const prefix = wanted.slice(0, 12)
      const row = [...document.querySelectorAll('[data-row-key^="session:"]')].find((node) => {
        const text = (node.innerText ?? '').replace(/\s+/g, ' ').trim()
        return text !== '' && (text.includes(prefix) || wanted.includes(text.slice(0, 12)))
      })
      if (!row) return false
      row.click()
      return true
    }, entry.title)
    if (!clicked) continue
    await new Promise((resolve) => setTimeout(resolve, 2600))
    const crumb = await page.evaluate(() => document.querySelector('[class*="crumbCurrent"]')?.textContent?.trim() ?? null)
    if (!crumb) continue
    openedTitle = crumb

    const files = await page.evaluate(() =>
      [...document.querySelectorAll('button')]
        .map((item) => (item.innerText ?? '').trim())
        .filter((text) => text.length > 0 && text.length < 80 && /\.(md|markdown|py|ts|js|json|jsonl|txt|yaml|yml|csv)$/i.test(text))
        .slice(0, 8),
    )
    if (files.length === 0) {
      tried.push({ title: entry.title, reason: '正文里没有文件引用' })
      continue
    }

    let readable = null
    for (const file of files) {
      if ((await statFile(entry, file)).ok) {
        readable = file
        break
      }
    }
    if (!readable) {
      tried.push({ title: entry.title, candidates: files, reason: '引用的文件在远端都读不到' })
      continue
    }

    await page.evaluate((text) => {
      const node = [...document.querySelectorAll('button')].find((item) => (item.innerText ?? '').trim() === text)
      node?.click()
    }, readable)
    await new Promise((resolve) => setTimeout(resolve, 3500))
    const preview = await page.evaluate(() => {
      const tabs = [...document.querySelectorAll('[data-dockkit-tab]')].map((node) => (node.textContent ?? '').trim())
      const text = document.body.innerText ?? ''
      return { tabs, tail: text.slice(-600) }
    })
    // 预览页签的标题是文件名（不带目录），正文里的引用可能带 `docs/` 前缀。
    const base = readable.split('/').pop()
    const opened = preview.tabs.some((tab) => tab.includes(base))
    const failed = /无法读取|读取失败|不存在|EISDIR|permission denied/i.test(preview.tail.slice(-260))
    result.preview = {
      title: entry.title,
      openedTitle,
      mention: readable,
      cwd: entry.cwd ?? null,
      opened,
      failed,
      tabs: preview.tabs,
    }
    await page.screenshot({ path: path.join(OUT, 'panel-preview.png') })
    if (!opened) problems.push(`点击「${readable}」后预览标签页没有打开`)
    if (failed) problems.push(`「${readable}」预览显示读取失败`)
    previewDone = true
  }

  if (!previewDone) {
    result.preview = {
      skipped: true,
      reason: candidates.length === 0
        ? '没有可在侧栏打开的交付物会话（可能都已归档）'
        : '候选会话引用的文件在远端都读不到（数据问题，不是插件失败）',
      tried,
    }
  }

  // 定时任务：面板只显示本机任务，用官方信封读本机 catalog，有任务就核对标题
  const tasks = await page.evaluate(async () => {
    try {
      const response = await fetch('/api/schedule/catalog', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          type: 'client-request',
          rpcId: `panel-check-${Date.now()}`,
          method: 'schedule/catalog',
          payload: { args: {} },
        }),
      })
      const envelope = await response.json()
      const result = envelope?.result
      if (result?.ok !== true) return { ok: false, status: response.status }
      const records = Array.isArray(result.value) ? result.value : []
      return { ok: true, tasks: records.map((item) => item.title).filter(Boolean) }
    } catch {
      return { ok: false, status: 0 }
    }
  })
  if (!tasks.ok) {
    result.schedule = { skipped: true, reason: `本机 catalog 读取失败（HTTP ${tasks.status}）` }
  } else if (tasks.tasks.length === 0) {
    result.schedule = { skipped: true, reason: '当前没有本机定时任务' }
  } else {
    await page.evaluate(() => {
      [...document.querySelectorAll('button[aria-label]')]
        .find((button) => button.getAttribute('aria-label') === '自动化任务')?.click()
    })
    await new Promise((resolve) => setTimeout(resolve, 2500))
    // 「自动化任务」页默认只看「已开启」，夹具里的任务可能早已投递完
    // （status=inactive），不点「全部」是看不到的；这不是插件的数据问题。
    const filter = await page.evaluate(() => {
      const all = [...document.querySelectorAll('button, [role="tab"], [role="radio"]')].find(
        (node) => (node.textContent ?? '').trim() === '全部',
      )
      if (!all) return 'none'
      all.click()
      return 'all'
    })
    await new Promise((resolve) => setTimeout(resolve, 1200))
    const listed = await page.evaluate((titles) => {
      const text = document.body.innerText ?? ''
      return titles.filter((title) => text.includes(title))
    }, tasks.tasks.slice(0, 3))
    result.schedule = { total: tasks.tasks.length, filter, listed }
    if (listed.length === 0) problems.push('「自动化任务」页没有列出本机任务')
  }

  // 会话面板：子代理、后台任务、共享任务放在 conversation.session.panel.section
  // 里；这里按当前 DOM 断言环境和子代理分栏，子代理行仍要能点开子会话。
  const panelFixture = await page.evaluate(async () => {
    const state = await (await fetch('/dsh-multihost/api/state', { credentials: 'same-origin' })).json()
    for (const host of state.hosts ?? []) {
      if (host.status !== 'online') continue
      const byParent = new Map()
      for (const child of host.subagents ?? []) {
        if (!byParent.has(child.parentId)) byParent.set(child.parentId, [])
        byParent.get(child.parentId).push(child)
      }
      for (const [parentId, children] of byParent) {
        const inWorkspace = (host.workspaces ?? []).some((workspace) =>
          (workspace.sessions ?? []).some((session) => session.rawId === parentId && session.archived !== true),
        )
        if (!inWorkspace) continue
        return {
          hostId: host.hostId,
          hostName: host.name,
          parentId,
          children: children.map((child) => ({ id: child.rawId, title: child.title ?? '' })),
        }
      }
    }
    return null
  })

  if (!panelFixture) {
    result.subagents = { skipped: true, reason: '当前没有「子会话在侧栏可见」的远端主机数据' }
  } else {
    for (let pass = 0; pass < 3; pass += 1) {
      await page.evaluate(() => {
        for (const row of document.querySelectorAll('[data-row-key^="workspace:"]')) {
          if (row.getAttribute('aria-expanded') !== 'true') row.click()
        }
      })
      await new Promise((resolve) => setTimeout(resolve, 600))
    }
    const opened = await page.evaluate((parentId) => {
      const row = document.querySelector(`[data-row-key="session:${parentId}"]`)
      row?.click()
      return Boolean(row)
    }, panelFixture.parentId)

    if (!opened) {
      result.subagents = { skipped: true, reason: '父会话在侧栏里点不到（可能被折叠或被过滤）' }
    } else {
      // 等会话打开、标题栏挂载完成；刚点完行时面板开关可能还 disabled。
      await new Promise((resolve) => setTimeout(resolve, 2200))
      const toggled = await page.evaluate(() => {
        const toggle = document.querySelector('[data-session-panel-toggle]')
        if (!toggle) return false
        if (toggle.getAttribute('aria-expanded') !== 'true') toggle.click()
        return true
      })
      if (!toggled) {
        result.subagents = { opened: true, panel: false }
        problems.push('打开远端会话后找不到会话面板开关')
      } else {
        // 面板停靠/浮层有 160ms 进出动画；等它稳定再读分栏，否则可能读到
        // 正在消失的旧 DOM，截图后就对不上了。
        await new Promise((resolve) => setTimeout(resolve, 700))
        const expanded = await page.evaluate(() =>
          document.querySelector('[data-session-panel-toggle]')?.getAttribute('aria-expanded'),
        )
        if (expanded !== 'true') {
          await page.evaluate(() => document.querySelector('[data-session-panel-toggle]')?.click())
          await new Promise((resolve) => setTimeout(resolve, 700))
        }
        let panel = null
        for (let i = 0; i < 40; i += 1) {
          panel = await page.evaluate(() => {
            const sections = [...document.querySelectorAll('[data-session-panel-section]')].map((section) => ({
              id: section.getAttribute('data-session-panel-section'),
              text: (section.innerText ?? '').replace(/\s+/g, ' ').trim(),
            }))
            const sub = document.querySelector('[data-session-panel-section="subagents"]')
            const rows = sub
              ? [
                // 子代理列表走通用「活动」列表，行是 [data-activity-row]
                ...sub.querySelectorAll('[data-session-panel-activities="subagents"] [data-activity-row]'),
                // 旧版 tree 结构
                ...sub.querySelectorAll('[data-subagents-section] [role="treeitem"], [data-subagents-section] button'),
              ]
                .map((node) => (node.innerText ?? node.getAttribute('aria-label') ?? '').replace(/\s+/g, ' ').trim())
                .filter(Boolean)
              : []
            return { sections, rows }
          })
          if (panel.sections.length > 0) break
          await new Promise((resolve) => setTimeout(resolve, 400))
        }
        const sections = panel?.sections ?? []
        const ids = sections.map((section) => section.id)
        const jobSection = sections.find((section) => section.id === 'background-jobs')
        await page.screenshot({ path: path.join(OUT, 'panel-subagents.png') })

        if (!ids.includes('environment')) problems.push('会话面板缺少「环境」分栏')
        if (ids.includes('multihost-host')) problems.push('会话面板不应出现私加的「远端主机」分栏')
        if (!ids.includes('subagents')) {
          problems.push('打开带子代理的远端会话后，会话面板没有「子智能体」分栏')
        } else if (!panel.rows.length) {
          problems.push('「子智能体」分栏里没有任何行')
        }

        let childOpened = null
        let clicked = false
        if (panel?.rows.length) {
          const before = await page.evaluate(() => document.title)
          const beforeHeader = await page.evaluate(
            () => (document.querySelector('[data-slot="conversation.header"]')?.innerText ?? '').replace(/\s+/g, ' ').trim(),
          )
          const clickResult = await page.evaluate(() => {
            const section = document.querySelector('[data-session-panel-section="subagents"]')
            const activities = section?.querySelector('[data-session-panel-activities="subagents"] [data-activity-row] button')
            const trees = [...(section?.querySelectorAll('[role="tree"]') ?? [])]
            const tree = trees.find((node) => node.getAttribute('aria-label') === '子智能体会话')
            const target = activities ?? tree?.querySelector('[role="treeitem"]')
            target?.click()
            return {
              clicked: Boolean(target),
              section: Boolean(section),
              via: activities ? 'activity' : tree ? 'tree' : 'none',
              trees: trees.map((node) => node.getAttribute('aria-label')),
            }
          })
          clicked = clickResult.clicked
          if (clicked) {
            await new Promise((resolve) => setTimeout(resolve, 3500))
            childOpened = await page.evaluate(([previous, previousHeader]) => {
              const header = (document.querySelector('[data-slot="conversation.header"]')?.innerText ?? '').replace(/\s+/g, ' ').trim()
              const breadcrumb = [...document.querySelectorAll('[class*="crumb"]')]
                .map((node) => (node.textContent ?? '').trim()).join(' / ')
              return {
                title: document.title,
                header,
                changed: document.title !== previous,
                // 子会话在主视图里会同时改标题和 conversation.header 面包屑
                navigated: document.title !== previous || (header !== '' && header !== previousHeader),
                breadcrumb,
              }
            }, [before, beforeHeader])
          }
        }
        result.subagents = {
          host: panelFixture.hostName,
          opened: true,
          panel: true,
          clicked,
          sections: sections.map((section) => ({ id: section.id, text: section.text.slice(0, 160) })),
          rows: (panel?.rows ?? []).map((text) => text.slice(0, 160)),
          jobSection: jobSection ? jobSection.text.slice(0, 160) : null,
          childOpened,
        }
        if (childOpened && !childOpened.navigated) problems.push('点子代理行后没有打开子会话（标题与面包屑都没变）')
        await page.screenshot({ path: path.join(OUT, 'panel-subagents-child.png') })
      }
    }
  }

  const { realErrors, knownWarnings } = classifyConsoleErrors(consoleErrors, apiErrors)
  result.consoleErrors = realErrors
  result.knownWarnings = knownWarnings
  result.apiErrors = apiErrors
  if (realErrors.length) problems.push(`页面报错 ${realErrors.length} 条`)
  result.problems = problems
  fs.writeFileSync(path.join(OUT, 'panel-check.json'), JSON.stringify(result, null, 2))
  console.log(JSON.stringify(result, null, 2))
  if (problems.length) {
    console.error('\n断言失败：')
    for (const problem of problems) console.error(' -', problem)
    process.exitCode = 1
  } else {
    console.log('\n面板自检通过')
  }
} finally {
  await browser.close()
}
