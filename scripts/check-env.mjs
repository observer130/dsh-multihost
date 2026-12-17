import path from 'node:path'
import fs from 'node:fs'
import { createRequire } from 'node:module'

const require = createRequire(import.meta.url)

export const ROOT = path.resolve(import.meta.dirname, '..')
export const OUT = process.env.DSH_TEST_OUT ?? path.join(ROOT, '.tmp')

/** 读取 puppeteer-core：默认按包名加载，可用 DSH_TEST_PUPPETEER 指定包目录。 */
export function loadPuppeteer() {
  const spec = process.env.DSH_TEST_PUPPETEER ?? 'puppeteer-core'
  try {
    return require(spec)
  } catch (error) {
    throw new Error(`找不到 ${spec}：安装 puppeteer-core，或用 DSH_TEST_PUPPETEER 指向已安装的包目录`, {
      cause: error,
    })
  }
}

/** 找 Chrome/Chromium：优先用 DSH_TEST_CHROME，其次在 PATH 里找常见命令。 */
export function chromePath() {
  const configured = process.env.DSH_TEST_CHROME
  if (configured) return configured
  const dirs = (process.env.PATH ?? '').split(path.delimiter).filter(Boolean)
  const exts = process.platform === 'win32' ? ['.exe', '.cmd', '.bat', ''] : ['']
  for (const name of ['google-chrome-stable', 'google-chrome', 'chromium', 'chromium-browser', 'chrome']) {
    for (const dir of dirs) {
      for (const ext of exts) {
        const candidate = path.join(dir, `${name}${ext}`)
        try {
          if (fs.statSync(candidate).isFile()) return candidate
        } catch {
          /* 继续找下一个 */
        }
      }
    }
  }
  throw new Error('找不到 Chrome/Chromium：安装浏览器，或用 DSH_TEST_CHROME 指向可执行文件')
}

/**
 * 远端业务拒绝（`remoteCode` 存在且不是 `gateway/*`）是远端数据/状态问题：
 * `/hosts/<id>/rpc` 按契约把它映射成 502 信封，浏览器只在控制台留一条不含端点的
 * `Failed to load resource: ... status of 502`。页面代码已按错误码走完降级分支，
 * 这类 502 不应把自检判失败；插件/传输级 502（无 `remoteCode` 或 `gateway/*`）仍算错误。
 */
export function classifyConsoleErrors(consoleErrors, apiErrors, knownNoise = []) {
  const knownWarnings = []
  const rest = []
  for (const text of consoleErrors) {
    if (knownNoise.some((pattern) => pattern.test(text))) knownWarnings.push(text)
    else rest.push(text)
  }
  const business = apiErrors.filter((item) => {
    if (item?.status !== 502) return false
    let payload
    try {
      payload = JSON.parse(item.body ?? '')
    } catch {
      return false
    }
    const remoteCode = payload?.remoteCode
    return typeof remoteCode === 'string' && remoteCode !== '' && !remoteCode.startsWith('gateway/')
  })
  let matched = 0
  const realErrors = []
  for (const text of rest) {
    // 每条 502 控制台错误都对应一条被 responses 捕获的 rpc 失败；认领完业务拒绝后，
    // 多出来的 502 仍按页面错误上报。
    if (matched < business.length && /status of 502\b/.test(text)) {
      const response = business[matched]
      matched += 1
      let remoteCode = ''
      try {
        remoteCode = JSON.parse(response.body ?? '')?.remoteCode ?? ''
      } catch {
        /* 上面已校验过 */
      }
      knownWarnings.push(`远端业务拒绝 ${remoteCode}（${response.endpoint || response.url}）→ /rpc 502`)
    } else {
      realErrors.push(text)
    }
  }
  return { realErrors, knownWarnings }
}
