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
 * 插件按 0.4.0-rc.1 起的宿主契约编写（session/events、Workspace 环境、
 * workspaceFiles 坐标、worktreeUi 与只读流桥）；下限接受 0.4.0 的 alpha/rc
 * 与正式版，不设上限——宿主补丁/次版本升级不该让插件在安装校验上失效。
 */
test('engines.dsh 接受 0.4.0（含预发布）及以后', () => {
  assert.match(range, />=0\.4\.0-0/, `engines.dsh 下限必须是 0.4.0-0：${range}`)
  assert.doesNotMatch(range, /0\.3\./, `engines.dsh 不能再接受 0.3.x：${range}`)
  assert.doesNotMatch(range, /</, `engines.dsh 不应设上限：${range}`)
})

/**
 * 文档引用同一个范围，避免又抄一份会随宿主升级过期的版本号。
 */
test('文档引用同一个 dsh 范围', () => {
  for (const file of ['README.md', 'README.zh.md', 'AGENTS.md', 'docs/插件开发规范.md']) {
    const text = read(file)
    assert.ok(text.includes(range), `${file} 没有引用 engines.dsh 的 ${range}`)
  }
})

test('docs/ 索引列出全部开发文档', () => {
  const index = read('docs/README.md')
  for (const file of ['意图.md', '架构.md', '插件开发规范.md', '发布流程.md', '远端终端.md']) {
    assert.ok(index.includes(`](${file})`), `docs/README.md 缺少对 ${file} 的链接`)
  }
})
