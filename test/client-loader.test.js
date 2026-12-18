/**
 * 客户端 chunk loader 的行为测试。
 *
 * fixture 全部写在系统临时目录里，不碰 lib/：覆盖同步 require、显式 deps 校验、
 * 未使用 chunk 不执行、重复/缺失注册报错、baseline require 直通以及经典脚本
 * 对 import/export 的拒绝。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { loadClientModule } from './support/client-module.js'

const PACKAGE_ID = 'fixture-pkg'

function makeFixture(t, files) {
  const directory = mkdtempSync(path.join(tmpdir(), 'dsh-client-loader-'))
  t.after(() => rmSync(directory, { recursive: true, force: true }))
  const entry = path.join(directory, 'client.js')
  const write = (name, source) => writeFileSync(path.join(directory, name), source)
  for (const [name, source] of Object.entries(files)) write(name, source)
  return {
    directory,
    entry,
    write,
    load(options = {}) {
      return loadClientModule({
        entry,
        packageId: PACKAGE_ID,
        exposeTestApi: false,
        ...options,
      })
    },
  }
}

function loaderSource({ chunk, deps, body }) {
  const fields = [
    `id: ${JSON.stringify(PACKAGE_ID)}`,
    chunk === undefined ? '' : `chunk: ${JSON.stringify(chunk)}`,
    deps === undefined ? '' : `deps: ${JSON.stringify(deps)}`,
    `factory: (require) => {\n      const module = { exports: {} }\n      const exports = module.exports\n      ${body}\n      return module.exports\n    }`,
  ].filter(Boolean)
  return `window.__ModuleLoader__.load({\n  ${fields.join(',\n  ')},\n})\n`
}

function entrySource({ deps, body = 'exports.ok = true' } = {}) {
  return loaderSource({ deps, body })
}

function chunkSource(chunk, { deps, body = 'exports.ok = true' } = {}) {
  return loaderSource({ chunk, deps, body })
}

test('同步 require 返回 module.exports，chunk 先于入口求值且工厂只执行一次', async (t) => {
  const fixture = makeFixture(t, {
    'client.js': entrySource({
      deps: ['./client.alpha.js'],
      body: `
        const first = require('./client.alpha.js')
        const second = require('./client.alpha.js')
        exports.same = first === second
        exports.value = first.value
        exports.runs = window.__alphaRuns
        exports.chunksEvaluatedBeforeEntry = window.__alphaEvaluated
      `,
    }),
    'client.alpha.js': `
window.__alphaEvaluated = (window.__alphaEvaluated || 0) + 1
${chunkSource('client.alpha.js', {
      body: `
        window.__alphaRuns = (window.__alphaRuns || 0) + 1
        exports.value = 42
      `,
    })}`,
  })

  const exported = await fixture.load()
  assert.equal(exported.same, true)
  assert.equal(exported.value, 42)
  assert.equal(exported.runs, 1)
  assert.equal(exported.chunksEvaluatedBeforeEntry, 1)
})

test('未使用的 chunk 只注册不执行，缺依赖也不影响入口', async (t) => {
  const fixture = makeFixture(t, {
    'client.js': entrySource({
      body: `
        let value = null
        try { value = require('./client.present.js').value } catch (error) { exports.error = error.message }
        exports.value = value
        exports.unusedRuns = window.__unusedRuns || 0
      `,
    }),
    'client.present.js': chunkSource('client.present.js', { body: "exports.value = 'present'" }),
    'client.unused.js': chunkSource('client.unused.js', {
      body: `
        window.__unusedRuns = (window.__unusedRuns || 0) + 1
        exports.value = 'unused'
      `,
    }),
    'client.needs-missing.js': chunkSource('client.needs-missing.js', {
      deps: ['./client.not-written-yet.js'],
      body: "exports.value = 'broken'",
    }),
  })

  const exported = await fixture.load()
  assert.equal(exported.value, 'present')
  assert.equal(exported.unusedRuns, 0)
  assert.equal('error' in exported, false)
})

test('入口 deps 缺失时在入口工厂运行前失败', async (t) => {
  t.after(() => { delete globalThis.__dshLoaderEntryFactoryRan })
  const fixture = makeFixture(t, {
    'client.js': entrySource({
      deps: ['./client.missing.js'],
      body: 'globalThis.__dshLoaderEntryFactoryRan = true',
    }),
  })

  await assert.rejects(
    fixture.load(),
    /not loaded because dependency "fixture-pkg\/client\.missing\.js" failed.*required chunk client\.missing\.js before it was registered/,
  )
  assert.equal(globalThis.__dshLoaderEntryFactoryRan, undefined)
})

test('chunk 的 deps 沿依赖链校验，失败前不执行工厂', async (t) => {
  t.after(() => { delete globalThis.__dshLoaderChunkFactoryRan })
  const fixture = makeFixture(t, {
    'client.js': entrySource({
      body: "exports.value = require('./client.outer.js').value",
    }),
    'client.outer.js': chunkSource('client.outer.js', {
      deps: ['./client.inner.js'],
      body: `
        globalThis.__dshLoaderChunkFactoryRan = true
        exports.value = 1
      `,
    }),
    'client.inner.js': chunkSource('client.inner.js', {
      deps: ['./client.absent.js'],
      body: 'exports.value = 2',
    }),
  })

  await assert.rejects(
    fixture.load(),
    /dependency "fixture-pkg\/client\.inner\.js" failed[\s\S]*required chunk client\.absent\.js before it was registered/,
  )
  assert.equal(globalThis.__dshLoaderChunkFactoryRan, undefined)
})

test('deps 只接受 ./client.*.js 形式的声明', async (t) => {
  const fixture = makeFixture(t, {
    'client.js': entrySource({
      body: "exports.value = require('./client.bad.js').value",
    }),
    'client.bad.js': chunkSource('client.bad.js', {
      deps: ['react'],
      body: 'exports.value = 1',
    }),
  })

  await assert.rejects(
    fixture.load(),
    /chunk script client\.bad\.js failed to execute.*invalid chunk dependency "react"/,
  )
})

test('重复注册同一个 chunk 会被拒绝', async (t) => {
  const fixture = makeFixture(t, {
    'client.js': entrySource({
      deps: ['./client.alpha.js'],
      body: "exports.value = require('./client.alpha.js').value",
    }),
    'client.alpha.js': chunkSource('client.alpha.js', { body: "exports.value = 'alpha'" }),
    'client.duplicate.js': chunkSource('client.alpha.js', { body: "exports.value = 'duplicate'" }),
  })

  await assert.rejects(
    fixture.load(),
    /duplicate factory registration for "fixture-pkg\/client\.alpha\.js"/,
  )
})

test('未知的同步 require 给出明确错误', async (t) => {
  const missingChunk = makeFixture(t, {
    'client.js': entrySource({
      body: "exports.value = require('./client.absent.js').value",
    }),
  })
  await assert.rejects(
    missingChunk.load(),
    /"fixture-pkg" required chunk client\.absent\.js before it was registered/,
  )

  const invalidChunk = makeFixture(t, {
    'client.js': entrySource({
      body: "exports.value = require('./not-a-chunk.js').value",
    }),
  })
  await assert.rejects(invalidChunk.load(), /invalid relative chunk request "\.\/not-a-chunk\.js"/)

  const unknownExternal = makeFixture(t, {
    'client.js': entrySource({
      body: "exports.value = require('left-pad').version",
    }),
  })
  await assert.rejects(unknownExternal.load(), /require\("left-pad"\) missed the module table/)
})

test('baseline 包通过 require(name) 命中测试 stub，而不是 chunk', async (t) => {
  const fixture = makeFixture(t, {
    'client.js': entrySource({
      body: `
        const React = require('react')
        const ReactDOM = require('react-dom')
        const jsxRuntime = require('react/jsx-runtime')
        const primitives = require('@deepseek-ai/dsh-client-ui-primitives')
        exports.createElement = typeof React.createElement
        exports.fragment = Boolean(React.Fragment)
        exports.useState = typeof React.useState
        exports.render = typeof ReactDOM.render
        exports.jsx = typeof jsxRuntime.jsx
        exports.component = typeof primitives.ExampleButton
        exports.sameReact = require('react') === React
        exports.reactChunkRuns = window.__reactChunkRuns || 0
      `,
    }),
    'client.react.js': chunkSource('client.react.js', {
      body: `
        window.__reactChunkRuns = (window.__reactChunkRuns || 0) + 1
        exports.value = 'not-baseline'
      `,
    }),
  })

  const exported = await fixture.load()
  assert.equal(exported.createElement, 'function')
  assert.equal(exported.fragment, true)
  assert.equal(exported.useState, 'function')
  assert.equal(exported.render, 'function')
  assert.equal(exported.jsx, 'function')
  assert.equal(exported.component, 'function')
  assert.equal(exported.sameReact, true)
  assert.equal(exported.reactChunkRuns, 0)
})

test('require.async 复用 module.exports，工厂不重复执行，缺失时报错', async (t) => {
  const fixture = makeFixture(t, {
    'client.js': entrySource({
      body: `
        const lazyPromise = require.async('./client.lazy.js')
        const direct = require('./client.lazy.js')
        exports.lazyPromise = lazyPromise
        exports.direct = direct
        exports.runs = window.__lazyRuns || 0
        exports.missing = require.async('./client.absent.js').then(
          () => 'unexpected',
          (error) => error.message,
        )
        exports.invalidHint = require.async('./client.lazy.js', { deps: ['react'] }).then(
          () => 'unexpected',
          (error) => error.message,
        )
      `,
    }),
    'client.lazy.js': chunkSource('client.lazy.js', {
      body: `
        window.__lazyRuns = (window.__lazyRuns || 0) + 1
        exports.value = 'lazy'
      `,
    }),
  })

  const exported = await fixture.load()
  const lazy = await exported.lazyPromise
  assert.equal(lazy.value, 'lazy')
  assert.equal(lazy, exported.direct)
  assert.equal(exported.runs, 1)
  assert.match(await exported.missing, /required chunk client\.absent\.js before it was registered/)
  assert.match(await exported.invalidHint, /invalid chunk dependency "react"/)
})

test('每次加载重新扫描 chunk 目录：缺失报错，补齐后可拾取', async (t) => {
  const fixture = makeFixture(t, {
    'client.js': entrySource({
      body: `
        try {
          exports.value = require('./client.added.js').value
        } catch (error) {
          exports.error = error.message
        }
      `,
    }),
  })

  const first = await fixture.load()
  assert.equal(first.value, undefined)
  assert.match(first.error, /required chunk client\.added\.js before it was registered/)

  fixture.write('client.added.js', chunkSource('client.added.js', { body: 'exports.value = 77' }))
  const second = await fixture.load()
  assert.equal(second.value, 77)
  assert.equal('error' in second, false)
})

test('import/export 语法按经典脚本拒绝', async (t) => {
  const entryImport = makeFixture(t, {
    'client.js': `import value from './client.esm.js'\n${entrySource({ body: 'exports.value = value' })}`,
  })
  await assert.rejects(
    entryImport.load(),
    /Cannot use import statement|Unexpected token 'import'|SyntaxError/,
  )

  const chunkExport = makeFixture(t, {
    'client.js': entrySource({
      body: "exports.value = require('./client.esm.js').value",
    }),
    'client.esm.js': `export const value = 1\n${chunkSource('client.esm.js', { body: 'exports.value = 2' })}`,
  })
  await assert.rejects(chunkExport.load(), /Unexpected token 'export'|SyntaxError/)
})
