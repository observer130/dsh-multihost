import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

const root = new URL('../', import.meta.url)
const read = (name) => readFileSync(new URL(name, root), 'utf8')
const pkg = JSON.parse(read('package.json'))
const range = pkg.engines?.dsh

/**
 * 宿主兼容性只声明这一处，且必须是范围：钉死版本会让每次 dsh 升级都要改清单和文档。
 */
test('engines.dsh 是范围而非钉死的版本', () => {
  assert.equal(typeof range, 'string', 'engines.dsh 必须声明')
  assert.match(range, /[\^~*]|>=|<=|<|>|\bx\b/, `engines.dsh 必须是 SemVer 范围：${range}`)
})

/**
 * 0.2.3 起宿主才给插件路由兜住鉴权；0.2.1/0.2.2 不再作为本机宿主。
 * 下限用 -0 是为了同时接受 0.2.3 的 alpha/rc 与正式版。
 */
test('engines.dsh 只接受 0.2.3 及以后', () => {
  assert.match(range, />=0\.2\.3-0/, `engines.dsh 下限必须是 0.2.3：${range}`)
  assert.match(range, /<0\.3\.0-0/, `engines.dsh 上限必须停在 0.3 之前：${range}`)
  assert.doesNotMatch(range, /0\.2\.[012]\b/, `engines.dsh 不能再接受 0.2.1/0.2.2：${range}`)
})

/**
 * 文档引用同一个范围，避免又抄一份会随宿主升级过期的版本号。
 *
 * `docs/` 是本地文档目录（.gitignore 里），干净克隆不存在：存在才校验，
 * 不能因为打包/克隆时少一个未跟踪目录就让 `npm test` 变红。
 */
test('文档引用同一个 dsh 范围', () => {
  for (const file of ['README.md', 'README.zh.md', 'AGENTS.md', 'docs/插件开发规范.md']) {
    let text
    try {
      text = read(file)
    } catch (error) {
      if (file.startsWith('docs/') && error?.code === 'ENOENT') continue
      throw error
    }
    assert.ok(text.includes(range), `${file} 没有引用 engines.dsh 的 ${range}`)
  }
})
