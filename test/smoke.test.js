import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'

/**
 * 冒烟：真实 import 全部宿主半模块。
 *
 * `node --check` 只查语法，查不出「import 的导出名不存在」；要等到运行时才出错，
 * 表现为插件整个不激活、侧栏退回官方树。这条测试在 CI 里就能拦住。
 */
test('宿主半模块可被真实导入，导出齐全', async () => {
  const index = await import('../lib/index.js')
  assert.equal(typeof index.apply, 'function')

  const remote = await import('../lib/remote.js')
  for (const name of [
    'buildEnvelope',
    'exchangeCookie',
    'callRemote',
    'callRpc',
    'listSessions',
    'clampLimit',
    'buildPageRequest',
    'readRawPage',
    'renameRemoteSession',
    'probePage',
    'disposeAgents',
    'agentFor',
    'classifyNetworkError',
  ]) {
    assert.equal(typeof remote[name], 'function', `remote.js 缺少导出 ${name}`)
  }

  const stream = await import('../lib/stream.js')
  for (const name of ['readWorkspaceBaseline', 'encodeFrame', 'encodeTextFrame', 'decodeFrames']) {
    assert.equal(typeof stream[name], 'function', `stream.js 缺少导出 ${name}`)
  }

  const rpc = await import('../lib/rpc.js')
  assert.equal(typeof rpc.isAllowedRpc, 'function')
  assert.equal(typeof rpc.isPlainArgs, 'function')

  const peers = await import('../lib/peers.js')
  assert.equal(typeof peers.createPeers, 'function')

  const config = await import('../lib/config.js')
  for (const name of ['readRegistry', 'writeRegistry', 'readCache', 'writeCache']) {
    assert.equal(typeof config[name], 'function', `config.js 缺少导出 ${name}`)
  }

  const guard = await import('../lib/guard.js')
  assert.equal(typeof guard.checkRequest, 'function')

  const identity = await import('../lib/identity.js')
  assert.equal(typeof identity.groupSessions, 'function')

  const ws = await import('../lib/ws.js')
  for (const name of ['checkWebSocketUpgrade', 'writeHttpError']) {
    assert.equal(typeof ws[name], 'function', `ws.js 缺少导出 ${name}`)
  }
})

/**
 * 把 /session 路由真跑一遍（假 ctx + 假 req/res）。
 *
 * 回归背景：清理时曾误删 `import { LOCAL_HOST_ID }`，模块能导入，但路由一执行就
 * 抛 ReferenceError，服务端 502、客户端显示「原生渲染失败」。只做 import 检查抓不到
 * 函数体内的引用，所以这里真的调用一次处理器。
 */
test('session 路由处理器可执行，不抛引用错误', async () => {
  const { apply } = await import('../lib/index.js')
  const routes = []
  const upgrades = []
  const ctx = {
    logger: { info() {}, warn() {} },
    effect(fn) {
      fn()
      return () => {}
    },
    webServer: {
      register(route) {
        routes.push(route)
        return () => {}
      },
      registerUpgrade(route) {
        upgrades.push(route)
        return () => {}
      },
    },
    sessionController: { async list() { return { items: [] } } },
  }
  apply(ctx, { probeIntervalMs: 60000 })

  // 宿主准入是第一层：除 health 外，每个 HTTP/WS 入口都必须显式
  // `auth: 'required'`，避免以后新增路由漏写、退回只有插件 guard 单层。
  for (const route of [...routes, ...upgrades]) {
    const expected = route.path === '/dsh-multihost/api/health' ? 'anonymous' : 'required'
    assert.equal(route.auth, expected, `${route.path} 的 auth 必须是 ${expected}`)
  }

  const sessionRoute = routes.find((r) => r.path === '/dsh-multihost/api/session')
  assert.ok(sessionRoute, '没有注册 /session 路由')
  // 八条 WS 代理都要在：终端、$events、session/control、session/follow、jobs、forge、status、只读流桥
  for (const path of [
    '/dsh-multihost/api/terminal',
    '/dsh-multihost/api/events',
    '/dsh-multihost/api/control',
    '/dsh-multihost/api/follow',
    '/dsh-multihost/api/jobs',
    '/dsh-multihost/api/forge',
    '/dsh-multihost/api/status',
    '/dsh-multihost/api/stream',
  ]) {
    assert.ok(upgrades.some((route) => route.path === path), `没有注册 ${path} upgrade`)
  }

  const call = (url) =>
    new Promise((resolve, reject) => {
      const req = {
        method: 'GET',
        url,
        headers: { host: '127.0.0.1:0', origin: 'http://127.0.0.1:0' },
        socket: { remoteAddress: '127.0.0.1' },
        on(event, fn) {
          if (event === 'data' || event === 'end') fn()
        },
      }
      const res = {
        statusCode: 0,
        body: '',
        setHeader() {},
        writeHead(code) {
          this.statusCode = code
        },
        end(chunk) {
          this.body = String(chunk ?? '')
          resolve(this)
        },
      }
      Promise.resolve(sessionRoute.handler(req, res)).catch(reject)
    })

  // 本机分支：必须走 LOCAL_HOST_ID 比较（回归：这里曾抛 ReferenceError）
  const local = await call('/dsh-multihost/api/session?hostId=local&id=x&limit=5')
  assert.ok([200, 400, 502].includes(local.statusCode), `本机 session 路由状态异常: ${local.statusCode}`)

  // 不存在的 Host：走远端分支的查找
  const missing = await call('/dsh-multihost/api/session?hostId=h_nope&id=x&limit=5')
  assert.equal(missing.statusCode, 404)
})

/**
 * /hosts/<id>/rpc 路由真跑一遍：白名单拒绝必须在转发前返回 400，
 * 未知 Host 返回 404。防止「白名单形同虚设 / 路由引用错误」回归。
 */
test('rpc 路由处理器可执行，白名单生效', async () => {
  const { apply } = await import('../lib/index.js')
  const routes = []
  const ctx = {
    logger: { info() {}, warn() {} },
    effect(fn) {
      fn()
      return () => {}
    },
    webServer: {
      register(route) {
        routes.push(route)
        return () => {}
      },
      registerUpgrade(route) {
        
        return () => {}
      },
    },
    sessionController: { async list() { return { items: [] } } },
  }
  apply(ctx, { probeIntervalMs: 60000 })

  const hostsRoute = routes.find((r) => r.path === '/dsh-multihost/api/hosts' && r.kind === 'prefix')
  assert.ok(hostsRoute, '没有注册 /hosts 前缀路由')

  const post = (url, body) =>
    new Promise((resolve, reject) => {
      const chunks = [Buffer.from(JSON.stringify(body))]
      const req = {
        method: 'POST',
        url,
        headers: {
          host: '127.0.0.1:0',
          origin: 'http://127.0.0.1:0',
          'x-dsh-multihost-action': '1',
          'content-type': 'application/json',
        },
        socket: { remoteAddress: '127.0.0.1' },
        on(event, fn) {
          if (event === 'data') fn(chunks[0])
          if (event === 'end') fn()
        },
        destroy() {},
      }
      const res = {
        statusCode: 0,
        body: '',
        setHeader() {},
        writeHead(code) {
          this.statusCode = code
        },
        end(chunk) {
          this.body = String(chunk ?? '')
          resolve(this)
        },
      }
      Promise.resolve(hostsRoute.handler(req, res)).catch(reject)
    })

  // 白名单外端点：400（且不会去碰远端）
  const denied = await post('/dsh-multihost/api/hosts/h_nope/rpc', { endpoint: 'workspace/follow', args: {} })
  assert.equal(denied.statusCode, 400, `流式端点应被白名单拒绝: ${denied.statusCode}`)
  assert.match(denied.body, /白名单/)

  const denied2 = await post('/dsh-multihost/api/hosts/h_nope/rpc', { endpoint: 'settings/mutate', args: {} })
  assert.equal(denied2.statusCode, 400)

  // 白名单内但 Host 不存在：404
  const missing = await post('/dsh-multihost/api/hosts/h_nope/rpc', { endpoint: 'session/prompt', args: {} })
  assert.equal(missing.statusCode, 404)

  // 无 body 的写请求也必须能过 guard（客户端 delete / probe 都不带 body）。
  // 这里只验证「不是 415」：Host 不存在时应走到业务分支并返回 404。
  const noBody = (method, url) =>
    new Promise((resolve, reject) => {
      const req = {
        method,
        url,
        headers: {
          host: '127.0.0.1:0',
          origin: 'http://127.0.0.1:0',
          'x-dsh-multihost-action': '1',
          'content-type': 'application/json',
        },
        socket: { remoteAddress: '127.0.0.1' },
        on(event, fn) {
          if (event === 'end') fn()
        },
        destroy() {},
      }
      const res = {
        statusCode: 0,
        body: '',
        setHeader() {},
        writeHead(code) {
          this.statusCode = code
        },
        end(chunk) {
          this.body = String(chunk ?? '')
          resolve(this)
        },
      }
      Promise.resolve(hostsRoute.handler(req, res)).catch(reject)
    })

  const deleted = await noBody('DELETE', '/dsh-multihost/api/hosts/h_nope')
  assert.equal(deleted.statusCode, 404, `无 body 的 DELETE 被 guard 拦下: ${deleted.body}`)
  const probed = await noBody('POST', '/dsh-multihost/api/hosts/h_nope/probe')
  assert.equal(probed.statusCode, 404, `无 body 的 probe 被 guard 拦下: ${probed.body}`)
})

/**
 * `/health` 的 version 必须来自 package.json。
 * 之前版本号写死在代码里，包升级后仍报旧版本，排查时极易误判。
 */
test('health 版本与 package.json 一致', async () => {
  const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
  const { apply } = await import('../lib/index.js')
  const routes = []
  const ctx = {
    logger: { info() {}, warn() {} },
    effect(fn) {
      fn()
      return () => {}
    },
    webServer: {
      register(route) {
        routes.push(route)
        return () => {}
      },
      registerUpgrade(route) {
        
        return () => {}
      },
    },
    sessionController: { async list() { return { items: [] } } },
  }
  apply(ctx, { probeIntervalMs: 60000 })

  const health = routes.find((r) => r.path === '/dsh-multihost/api/health')
  assert.ok(health, '没有注册 /health 路由')

  const res = await new Promise((resolve, reject) => {
    const req = {
      method: 'GET',
      url: '/dsh-multihost/api/health',
      headers: { host: '127.0.0.1:0', origin: 'http://127.0.0.1:0' },
      socket: { remoteAddress: '127.0.0.1' },
      on() {},
    }
    const out = {
      statusCode: 0,
      body: '',
      setHeader() {},
      writeHead(code) {
        this.statusCode = code
      },
      end(chunk) {
        this.body = String(chunk ?? '')
        resolve(this)
      },
    }
    Promise.resolve(health.handler(req, out)).catch(reject)
  })

  assert.equal(res.statusCode, 200)
  assert.equal(JSON.parse(res.body).version, pkg.version)
})
