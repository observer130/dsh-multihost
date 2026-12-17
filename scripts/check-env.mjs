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
