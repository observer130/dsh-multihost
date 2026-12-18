/**
 * dsh-multihost 宿主半入口。
 *
 * 只做装配：校验配置、注册路由、启动调度器。业务在 peers.js / remote.js。
 */

import { readFileSync } from 'node:fs'

import { failure, CODE } from './codes.js'
import { checkRequest } from './guard.js'
import { LOCAL_HOST_ID } from './identity.js'
import { createPeers } from './peers.js'
import {
  callRemoteBinary,
  callRpc,
  clampLimit,
  disposeAgents,
  exchangeCookie,
  readRawPage,
  readRemoteRoute,
  renameRemoteSession,
} from './remote.js'
import { assetMethods, readAssetTarget } from './assets.js'
import { createCatalogReader } from './catalog.js'
import { isPathInWorkspaces, openVscode, openWeb } from './open.js'
import { markRemoteReading } from './reading.js'
import { openRemoteStream } from './stream.js'
import { createTerminalUpgrade } from './terminal.js'
import { createEventsUpgrade } from './events.js'
import { createControlUpgrade } from './control.js'
import { createFollowUpgrade } from './follow.js'
import { createForgeUpgrade } from './forge.js'
import { createJobsUpgrade } from './jobs.js'
import { isAllowedRpc, isPlainArgs } from './rpc.js'
import { callTimeline, validateTimelineCall } from './timeline.js'

export const name = 'dsh-multihost'
export const inject = ['webServer']

/**
 * 版本号统一取 package.json，避免 `/health` 与发布版本脱节。
 * 读不到就退回 0.0.0，不影响功能。
 */
const VERSION = (() => {
  try {
    const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
    return typeof pkg.version === 'string' && pkg.version ? pkg.version : '0.0.0'
  } catch {
    return '0.0.0'
  }
})()

const PREFIX = '/dsh-multihost/api'
const ACTION_HEADER = 'x-dsh-multihost-action'
const MAX_BODY = 1024 * 1024
// RPC 转发要带图片/文件的 base64（一张图几 MB），走更大的上限；
// 其余路由（改名/添加 host/PATCH）都是小 JSON，维持 MAX_BODY。
const MAX_RPC_BODY = 32 * 1024 * 1024
/**
 * 大负载 RPC 的超时预算：远端收完 base64 还要写附件库、起 turn，默认 8s
 * 会让客户端先判失败，而远端其实已经接受，提交就永远不会结算，界面表现为
 * 「模型输出卡死」。
 */
// commands/execute 也慢：/compact（上下文压缩）是长操作，8s 默认预算不够，
// 宿主 abort 后客户端会收到「This operation was aborted」。
const SLOW_RPC = new Set(['session/prompt', 'fileUploads/upload', 'commands/execute'])
const SLOW_RPC_TIMEOUT_MS = 60000

function normalizeConfig(raw) {
  const probe = Number(raw?.probeIntervalMs)
  const request = Number(raw?.requestTimeoutMs)
  return {
    probeIntervalMs: Number.isFinite(probe) ? Math.min(60000, Math.max(2000, probe)) : 5000,
    requestTimeoutMs: Number.isFinite(request) ? Math.min(30000, Math.max(1000, request)) : 8000,
  }
}

function sendJson(res, status, body) {
  const text = JSON.stringify(body)
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
    'content-length': Buffer.byteLength(text),
  })
  res.end(text)
}

/**
 * 转回远端的状态与正文，并收紧 content-type。
 *
 * `x-multihost-upstream` 是给客户端半用的信号：有这个头说明这是**远端**的回答，
 * 状态与正文已经镜像，客户端直接透传；没有则是插件自己的错误信封。
 * 远端其他响应头（set-cookie 等）一律不透传。
 *
 * 远端 content-type 也不能原样透传：被攻陷或配置错误的远端可以在这两条
 * 资产路由上回 `text/html`，用户顶层打开本插件的 URL 时浏览器会在宿主
 * 同源执行它。白名单路由正常只回 JSON，因此只保留 JSON 类型，其余统一
 * 按纯文本回；官方 deliverables 用 `response.json()` 解析，不看 content-type。
 */
export function sendAsset(res, result) {
  // changes.open 的 POST 成功是 204：不能带 content-length/正文。
  if (result.status === 204 || result.status === 304) {
    res.writeHead(result.status, {
      'cache-control': 'no-store',
      'x-content-type-options': 'nosniff',
      'x-multihost-upstream': String(result.status),
    })
    res.end()
    return
  }
  const raw = String(result.headers?.['content-type'] ?? '').toLowerCase()
  const type = raw.startsWith('application/json') ? 'application/json; charset=utf-8' : 'text/plain; charset=utf-8'
  res.writeHead(result.status, {
    'content-type': type,
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
    'x-multihost-upstream': String(result.status),
    'content-length': Buffer.byteLength(result.body),
  })
  res.end(result.body)
}

function readBody(req, maxBytes = MAX_BODY) {
  return new Promise((resolve, reject) => {
    const chunks = []
    let size = 0
    req.on('data', (chunk) => {
      size += chunk.length
      if (size > maxBytes) {
        reject(Object.assign(new Error('请求体过大'), { code: CODE.BAD_REQUEST }))
        req.destroy()
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => {
      const text = Buffer.concat(chunks).toString('utf8')
      if (!text) return resolve({})
      try {
        resolve(JSON.parse(text))
      } catch {
        reject(Object.assign(new Error('请求体不是合法 JSON'), { code: CODE.BAD_REQUEST }))
      }
    })
    req.on('error', reject)
  })
}

function pathOf(req) {
  try {
    return new URL(req.url ?? '/', 'http://127.0.0.1').pathname
  } catch {
    return '/'
  }
}

export function apply(ctx, rawConfig) {
  const config = normalizeConfig(rawConfig)
  const peers = createPeers({ config, logger: ctx.logger })
  // 模型目录端点由 `session/modelCatalog` 改名为 `models/catalog`，支持范围内的
  // 远端只有新名。宿主半探测一次并缓存，客户端只认一个名字，浏览器也不会因为
  // 404 在控制台留下失败请求；旧名只作异常路径回退（lib/catalog.js）。
  const catalog = createCatalogReader()
  const readHostModelCatalog = (host) => catalog.read(host, { timeoutMs: config.requestTimeoutMs })
  // engines.dsh 已限定 0.3.0+。除下面显式 anonymous 的 /health 外，所有 HTTP
  // 路由与 7 条 WS upgrade 都显式声明 auth:'required'：宿主先做 Host/Origin
  // 栅栏与浏览器 cookie 校验，插件自己的 loopback/同源 guard（lib/guard.js）
  // 仍是第二层。

  const deny = (res, result) => {
    sendJson(res, result.status, failure(CODE.DENIED, result.reason))
  }

  ctx.effect(() => {
    let stopped = false
    peers
      .load()
      .then(() => {
        if (!stopped) peers.start()
      })
      .catch((error) => ctx.logger.warn(`[multihost] 初始化失败：${String(error?.message ?? error)}`))
    return () => {
      stopped = true
      peers.stop()
      disposeAgents()
      catalog.clear()
    }
  }, 'multihost: lifecycle')

  // 安装自检：只回产品名/版本/主机数，不碰数据。
  // 宿主对注册路由默认 auth:'required'（Host/Origin 栅栏 + 浏览器 cookie）；这条
  // 必须显式 anonymous，否则 security-check.sh 与外部探活都拿不到端口探测响应。
  ctx.effect(
    () =>
      ctx.webServer.register({
        kind: 'exact',
        path: `${PREFIX}/health`,
        auth: 'anonymous',
        handler: (req, res) => {
          if (req.method !== 'GET') return sendJson(res, 405, failure(CODE.DENIED, 'method-not-allowed'))
          sendJson(res, 200, { ok: true, product: 'dsh-multihost', version: VERSION, hosts: peers.hostCount() })
        },
      }),
    'multihost: health route',
  )

  ctx.effect(
    () =>
      ctx.webServer.register({
        kind: 'exact',
        path: `${PREFIX}/state`,
        auth: 'required',
        handler: (req, res) => {
          const guard = checkRequest(req, { methods: ['GET'] })
          if (!guard.ok) return deny(res, guard)
          sendJson(res, 200, peers.state())
        },
      }),
    'multihost: state route',
  )

  // 远端会话级路由的转发：官方 ui-deliverables 用普通 fetch 读写
  // `/api/changes.summary` / `/api/changes.diff` / `/api/changes.open`，
  // 参数是**当前会话 id**。
  // 联邦视图里那是远端会话，摘要只存在记录它的 Host 进程里，本机这两条
  // 路由必然 404，「已编辑 N 个文件」卡片因此完全不出现。
  // 官方 `connection.fetch.register` 对同一路径会抛 `already registered`，
  // 插件没法覆盖它们，所以客户端把这几条请求改写到这，由这里带 cookie 转发。
  // `changes.open` 是「在 Host 桌面上打开」动作（POST）：用户在卡片上亲手点才
  // 发生，执行留在所属 Host。
  ctx.effect(
    () =>
      ctx.webServer.register({
        kind: 'exact',
        path: `${PREFIX}/asset`,
        auth: 'required',
        handler: async (req, res) => {
          const guard = checkRequest(req, { methods: ['GET', 'POST'] })
          if (!guard.ok) return deny(res, guard)

          let url
          try {
            url = new URL(req.url ?? '/', 'http://127.0.0.1')
          } catch {
            return sendJson(res, 400, failure(CODE.BAD_REQUEST, '非法请求'))
          }
          const hostId = url.searchParams.get('hostId') ?? ''
          const target = readAssetTarget(url.searchParams.get('path'))
          if (!target.ok) return sendJson(res, 400, failure(CODE.BAD_REQUEST, target.reason))

          // 白名单里只有 changes.open 注册了 POST（打开动作），summary/diff 只读；
          // 转发面按每条路由实际注册的方法逐一限制，别把 POST 顺带放大到三条。
          const method = req.method === 'POST' ? 'POST' : 'GET'
          const targetPathname = new URL(target.value, 'http://127.0.0.1').pathname
          if (!assetMethods(targetPathname).includes(method)) {
            return sendJson(res, 405, failure(CODE.BAD_REQUEST, '该路由不支持该请求方法'))
          }

          const host = peers.getEnabledHost(hostId)
          if (!host) return sendJson(res, 404, failure(CODE.BAD_REQUEST, 'Host 不存在'))

          const timeoutMs = config.requestTimeoutMs
          const generation = peers.captureGeneration(host.id)
          let result = await readRemoteRoute(host, target.value, { timeoutMs, method })
          if (!result.ok && result.code === CODE.AUTH_REQUIRED) {
            // 卡片对同一个 URL 只读一次、结果按 URL 缓存：这里要是放弃，
            // 界面会一直显示「没有改动」直到重载。就地按探活同一套换法重试一次。
            if (generation !== peers.captureGeneration(host.id)) return sendJson(res, 409, failure(CODE.DENIED, 'Host 配置已变化'))
            const exchanged = await exchangeCookie(host, { timeoutMs })
            if (generation !== peers.captureGeneration(host.id)) return sendJson(res, 409, failure(CODE.DENIED, 'Host 配置已变化'))
            if (exchanged.ok) {
              if (!peers.setHostCookie(host.id, exchanged.cookie, generation)) {
                return sendJson(res, 409, failure(CODE.DENIED, 'Host 配置已变化'))
              }
              result = await readRemoteRoute(host, target.value, { timeoutMs, method })
            }
          }
          if (!result.ok) {
            return sendJson(res, result.code === CODE.AUTH_REQUIRED ? 401 : 502, failure(result.code, result.message))
          }
          return sendAsset(res, result)
        },
      }),
    'multihost: asset route',
  )

  // 官方会话头部「…」→「在应用中打开」→ VS Code：官方把远端 cwd 当本机路径
  // POST 到 `/open-in-app/open`，本机路由必然 404。客户端半把 app === 'vscode'
  // 的那一条改写到这，宿主半翻译成 Remote-SSH URI 交给本机 OS。
  // 只读 Host 缓存里的工作区做路径白名单，不接受任意远端路径。
  ctx.effect(
    () =>
      ctx.webServer.register({
        kind: 'exact',
        path: `${PREFIX}/open-vscode`,
        auth: 'required',
        handler: async (req, res) => {
          const guard = checkRequest(req, {
            methods: ['POST'],
            requireJson: true,
            actionHeader: ACTION_HEADER,
          })
          if (!guard.ok) return deny(res, guard)

          let body
          try {
            body = await readBody(req)
          } catch (error) {
            return sendJson(res, 400, failure(CODE.BAD_REQUEST, String(error?.message ?? error)))
          }

          const hostId = String(body?.hostId ?? '')
          const path = String(body?.path ?? '')
          const host = peers.getEnabledHost(hostId)
          if (!host) return sendJson(res, 404, failure(CODE.BAD_REQUEST, 'Host 不存在'))

          const hostState = peers.state().hosts.find((item) => item.hostId === hostId)
          const roots = (hostState?.workspaces ?? [])
            .map((workspace) => workspace?.cwd)
            .filter((cwd) => typeof cwd === 'string' && cwd !== '')
          if (!isPathInWorkspaces(path, roots)) {
            return sendJson(res, 400, failure(CODE.OPEN_BAD_PATH, '路径不属于该 Host 的工作区'))
          }

          // 只把 name/origin 交给打开器，内部 Host 记录里的令牌不出这个作用域。
          const result = await openVscode({ host: { name: host.name, origin: host.origin }, path })
          if (!result.ok) {
            ctx.logger.warn(`[multihost] 远端 VS Code 打开失败 ${hostId}: ${result.code}`)
            const status = result.code === CODE.OPEN_NO_HANDLER || result.code === CODE.OPEN_FAILED ? 502 : 400
            return sendJson(res, status, failure(result.code, result.message))
          }
          return sendJson(res, 200, { ok: true, uri: result.uri })
        },
      }),
    'multihost: open-vscode route',
  )

  // 设置 →「远程主机」的地址：宿主半用内部令牌拼出远端 dsh Web 的登录链接，
  // 交给本机 OS 的外部浏览器。路由只接收 hostId，令牌不出宿主进程；
  // 这是「浏览器不直连远端」的显式例外，内嵌联邦 UI 仍全部走宿主代理。
  ctx.effect(
    () =>
      ctx.webServer.register({
        kind: 'exact',
        path: `${PREFIX}/open-web`,
        auth: 'required',
        handler: async (req, res) => {
          const guard = checkRequest(req, {
            methods: ['POST'],
            requireJson: true,
            actionHeader: ACTION_HEADER,
          })
          if (!guard.ok) return deny(res, guard)

          let body
          try {
            body = await readBody(req)
          } catch (error) {
            return sendJson(res, 400, failure(CODE.BAD_REQUEST, String(error?.message ?? error)))
          }

          const hostId = String(body?.hostId ?? '')
          const host = peers.getEnabledHost(hostId)
          if (!host) return sendJson(res, 404, failure(CODE.BAD_REQUEST, 'Host 不存在'))

          const result = await openWeb({ origin: host.origin, token: host.token })
          if (!result.ok) {
            ctx.logger.warn(`[multihost] 远端 Web 打开失败 ${hostId}: ${result.code}`)
            const status =
              result.code === CODE.AUTH_REQUIRED
                ? 401
                : result.code === CODE.OPEN_NO_HANDLER || result.code === CODE.OPEN_FAILED
                  ? 502
                  : 400
            return sendJson(res, status, failure(result.code, result.message))
          }
          return sendJson(res, 200, { ok: true })
        },
      }),
    'multihost: open-web route',
  )

  ctx.effect(
    () =>
      ctx.webServer.register({
        kind: 'exact',
        path: `${PREFIX}/session`,
        auth: 'required',
        handler: async (req, res) => {
          const guard = checkRequest(req, { methods: ['GET'] })
          if (!guard.ok) return deny(res, guard)

          let url
          try {
            url = new URL(req.url ?? '/', 'http://127.0.0.1')
          } catch {
            return sendJson(res, 400, failure(CODE.BAD_REQUEST, '非法请求'))
          }
          const hostId = url.searchParams.get('hostId') ?? ''
          const sessionId = url.searchParams.get('id') ?? ''
          const raw = url.searchParams.get('raw') === '1'
          const limit = clampLimit(url.searchParams.get('limit'))
          const before = Number(url.searchParams.get('before'))
          const beforeSeq = Number.isFinite(before) && before > 0 ? before : undefined
          // 子代理会话：远端只认父地址（裸 sessionId 直接拒），父 id 与 mode
          // 由客户端从 `session/list` 带过来。
          const parentId = url.searchParams.get('parent') ?? ''
          const subagentMode = url.searchParams.get('mode') ?? ''
          const address = parentId && sessionId
            ? { kind: 'subagent', parentSessionId: parentId, childSessionId: sessionId, mode: subagentMode || 'unknown' }
            : undefined
          if (!hostId || !sessionId) {
            return sendJson(res, 400, failure(CODE.BAD_REQUEST, 'hostId 与 id 必填'))
          }

          try {
            if (hostId === LOCAL_HOST_ID) {
              // 本地会话走原生 ISessions（插件不参与），这条路由只服务远端。
              return sendJson(res, 400, failure(CODE.BAD_REQUEST, '本地会话不走该路由'))
            }
            const host = peers.getEnabledHost(hostId)
            if (!host) return sendJson(res, 404, failure(CODE.BAD_REQUEST, 'Host 不存在'))
            if (!host.cookie?.header) {
              return sendJson(res, 401, failure(CODE.AUTH_REQUIRED, '还没有 cookie，先探活一次'))
            }
            const page = await readRawPage(host, sessionId, limit, {
              beforeSeq,
              address,
              timeoutMs: config.requestTimeoutMs,
            })
            if (!page.ok) {
              return sendJson(res, page.code === CODE.AUTH_REQUIRED ? 401 : 502, failure(page.code, page.message))
            }
            return sendJson(res, 200, {
              ok: true,
              hostId,
              sessionId,
              throughSeq: page.throughSeq,
              hasMore: page.hasMore,
              firstSeq: page.firstSeq,
              records: page.records,
              values: page.values ?? null,
            })
          } catch (error) {
            const raw = String(error?.code ?? '')
            const code = raw === 'AbortError' ? CODE.TIMEOUT : raw.startsWith('gateway/') ? CODE.INCOMPATIBLE : CODE.UNREACHABLE
            return sendJson(res, code === CODE.INCOMPATIBLE ? 400 : 502, failure(code, String(error?.message ?? error)))
          }
        },
      }),
    'multihost: session route',
  )

  // 远端文件变更的 SSE 转发：浏览器 EventSource → 本机路由 → 远端 mux。
  //
  // 为什么要多这一跳：浏览器不能直连远端（cookie 是 host-only），所以经本机
  // 路由转发；guard 再限制回环 + 同源（EventSource 发不了自定义头，只能靠
  // Host/Origin/Sec-Fetch-Site）。
  ctx.effect(
    () =>
      ctx.webServer.register({
        kind: 'exact',
        path: `${PREFIX}/watch`,
        auth: 'required',
        handler: async (req, res) => {
          const guard = checkRequest(req, { methods: ['GET'] })
          if (!guard.ok) return deny(res, guard)

          let url
          try {
            url = new URL(req.url ?? '/', 'http://127.0.0.1')
          } catch {
            return sendJson(res, 400, failure(CODE.BAD_REQUEST, '非法请求'))
          }
          const hostId = url.searchParams.get('hostId') ?? ''
          const sessionId = url.searchParams.get('sessionId') ?? ''
          const path = url.searchParams.get('path') ?? ''
          if (!hostId || !sessionId) {
            return sendJson(res, 400, failure(CODE.BAD_REQUEST, 'hostId 与 sessionId 必填'))
          }
          const host = peers.getEnabledHost(hostId)
          if (!host) return sendJson(res, 404, failure(CODE.BAD_REQUEST, 'Host 不存在'))
          if (!host.cookie?.header) {
            return sendJson(res, 401, failure(CODE.AUTH_REQUIRED, '还没有 cookie，先探活一次'))
          }

          let closed = false
          let stream = null
          let heartbeat = null
          let untrack
          const cleanup = () => {
            if (closed) return
            closed = true
            untrack?.()
            if (heartbeat) clearInterval(heartbeat)
            heartbeat = null
            try {
              stream?.close()
            } catch {
              /* 忽略 */
            }
            stream = null
            try {
              res.end()
            } catch {
              /* 已经断开 */
            }
          }
          req.on('close', cleanup)
          res.on('close', cleanup)
          untrack = peers.trackStream(host.id, cleanup)

          try {
            stream = await openRemoteStream(
              host,
              'workspaceFiles/changes',
              { workspaceFileScopeId: sessionId, path },
              {
                onItem: (value) => {
                  if (closed) return
                  try {
                    res.write(`data: ${JSON.stringify(value)}\n\n`)
                  } catch {
                    cleanup()
                  }
                },
                onError: (error) => {
                  if (closed) return
                  try {
                    res.write(`event: error\ndata: ${JSON.stringify(error)}\n\n`)
                  } catch {
                    /* 忽略 */
                  }
                  cleanup()
                },
              },
            )
          } catch (error) {
            if (closed) return
            const code = String(error?.code ?? '') || CODE.UNREACHABLE
            return sendJson(res, code === CODE.AUTH_REQUIRED ? 401 : 502, failure(code, String(error?.message ?? error)))
          }

          if (closed) {
            try {
              stream.close()
            } catch {
              /* 忽略 */
            }
            return
          }
          res.writeHead(200, {
            'content-type': 'text/event-stream; charset=utf-8',
            'cache-control': 'no-cache, no-transform',
            connection: 'keep-alive',
            'x-accel-buffering': 'no',
          })
          res.write(': connected\n\n')
          heartbeat = setInterval(() => {
            if (closed) return
            try {
              res.write(': ping\n\n')
            } catch {
              cleanup()
            }
          }, 15000)
        },
      }),
    'multihost: watch route',
  )

  // 远端终端：浏览器 ↔ 本机 ↔ 远端 mux 的双工 WS 代理。
  // 官方右侧栏终端不需要自绘，浏览器半只把 terminal namespace 改投到这里；
  // 白名单与虚拟 ID 换裸 ID 都在 lib/terminal.js 里（不做任意帧转发）。
  ctx.effect(
    () =>
      ctx.webServer.registerUpgrade({
        path: `${PREFIX}/terminal`,
        auth: 'required',
        handler: createTerminalUpgrade(peers, config, {
          warn: (message) => ctx.logger.warn(`[multihost] ${message}`),
        }),
      }),
    'multihost: terminal upgrade',
  )

  // 远端转发事件（审批 / 用户问题 / 计划审阅）的传输层。
  // 与终端同一套 upgrade + mux 机制，但只承载远端 `$events` 流。
  ctx.effect(
    () =>
      ctx.webServer.registerUpgrade({
        path: `${PREFIX}/events`,
        auth: 'required',
        handler: createEventsUpgrade(peers, config),
      }),
    'multihost: events upgrade',
  )

  // 会话控制流（`session/control`）：计划审阅 / 用户提问 / 工具审批的投影来源。
  // 单向（远端 → 浏览器），不上行；只承载这一个端点。
  ctx.effect(
    () =>
      ctx.webServer.registerUpgrade({
        path: `${PREFIX}/control`,
        auth: 'required',
        handler: createControlUpgrade(peers, config),
      }),
    'multihost: control upgrade',
  )

  // 会话历史流（`session/follow`）：只保留兼容旧 Host/旧调用方读 opening snapshot。
  // 0.3.0 计划页签已改走 `session/events` 的 cursor 起点 + `session/page` 翻页。
  // 单向（远端 → 浏览器），不上行；只承载这一个端点。
  ctx.effect(
    () =>
      ctx.webServer.registerUpgrade({
        path: `${PREFIX}/follow`,
        auth: 'required',
        handler: createFollowUpgrade(peers, config),
      }),
    'multihost: follow upgrade',
  )

  // 后台任务流（`job/list` / `job/follow`）：会话面板的「后台任务」分栏
  // 与任务输出面板。远端会话的名册只存在远端，官方 `ctx.jobs` 只认本机 Host。
  ctx.effect(
    () =>
      ctx.webServer.registerUpgrade({
        path: `${PREFIX}/jobs`,
        auth: 'required',
        handler: createJobsUpgrade(peers, config),
      }),
    'multihost: jobs upgrade',
  )

  // 远端 forge 面板流（`forgePanel/follow`）：会话面板「环境」卡片的分支 /
  // 工作树 / 变更请求数据源。远端会话不代理这条流，官方 ForgePanel 拿不到
  // 第一帧，环境行会一直显示「状态已停止更新」。
  ctx.effect(
    () =>
      ctx.webServer.registerUpgrade({
        path: `${PREFIX}/forge`,
        auth: 'required',
        handler: createForgeUpgrade(peers, config),
      }),
    'multihost: forge upgrade',
  )

  // 远端会话阅读状态（`sessionStatus/follow`）：已读/未读与官方状态表同步。
  // 与 control 共用只读快照桥，但端点不同，不能混用。
  ctx.effect(
    () =>
      ctx.webServer.registerUpgrade({
        path: `${PREFIX}/status`,
        auth: 'required',
        handler: createControlUpgrade(peers, config, { endpoint: 'sessionStatus/follow' }),
      }),
    'multihost: status upgrade',
  )

  ctx.effect(
    () =>
      ctx.webServer.register({
        kind: 'prefix',
        path: `${PREFIX}/hosts`,
        auth: 'required',
        handler: async (req, res) => {
          const guard = checkRequest(req, {
            methods: ['POST', 'PATCH', 'DELETE'],
            requireJson: true,
            actionHeader: ACTION_HEADER,
          })
          if (!guard.ok) return deny(res, guard)

          const tail = pathOf(req).slice(`${PREFIX}/hosts`.length).replace(/^\/+/, '')
          const parts = tail ? tail.split('/') : []
          const id = parts[0]
          const action = parts[1]
          try {
            // 远端会话改名：/hosts/<id>/sessions/<rawId>/rename
            if (action === 'sessions' && parts[2] && parts[3] === 'rename') {
              if (req.method !== 'POST') return sendJson(res, 405, failure(CODE.DENIED, 'method-not-allowed'))
              const host = peers.getEnabledHost(id)
              if (!host) return sendJson(res, 404, failure(CODE.BAD_REQUEST, 'Host 不存在'))
              if (!host.cookie?.header) return sendJson(res, 401, failure(CODE.AUTH_REQUIRED, '还没有 cookie，先探活一次'))
              const body = await readBody(req)
              const title = String(body?.title ?? '').trim()
              if (!title) return sendJson(res, 400, failure(CODE.BAD_REQUEST, 'title 不能为空'))
              const result = await renameRemoteSession(host, decodeURIComponent(parts[2]), title, {
                timeoutMs: config.requestTimeoutMs,
              })
              if (!result.ok) {
                return sendJson(res, result.code === CODE.AUTH_REQUIRED ? 401 : 502, failure(result.code, result.message))
              }
              return sendJson(res, 200, { ok: true })
            }
            // 远端会话已读/未读：/hosts/<id>/sessions/<rawId>/reading
            //
            // 完成提醒由 Host 的 reading records 驱动。客户端在状态表接管时优先走
            // `sessionStatus/mark`，直连失败或自动标已读时走这条路由：先尝试写远端，
            // 远端没有端点时再更新 peers 里由 `session/page` 推导的兼容记录，避免
            // 只改本机内存导致刷新后未读复活。
            if (action === 'sessions' && parts[2] && parts[3] === 'reading') {
              if (req.method !== 'POST') return sendJson(res, 405, failure(CODE.DENIED, 'method-not-allowed'))
              const host = peers.getEnabledHost(id)
              if (!host) return sendJson(res, 404, failure(CODE.BAD_REQUEST, 'Host 不存在'))
              const body = await readBody(req, 4096)
              const readAction = body?.action
              const type = readAction?.type
              if (type !== 'unread' && type !== 'read' && type !== 'acknowledge') {
                return sendJson(res, 400, failure(CODE.BAD_REQUEST, 'action.type 不合法'))
              }
              const throughTurn = Number(readAction?.throughTurn)
              const remoteAction = {
                type,
                ...(Number.isFinite(throughTurn) ? { throughTurn } : {}),
              }
              const outcome = await markRemoteReading({
                host,
                sessionId: decodeURIComponent(parts[2]),
                action: remoteAction,
                timeoutMs: config.requestTimeoutMs,
                mark: (hostId, rawId, next) => peers.markReading(hostId, rawId, next),
              })
              return sendJson(res, outcome.status, outcome.body)
            }
            // 通用 RPC 转发：/hosts/<id>/rpc { endpoint, args }
            if (action === 'rpc') {
              if (req.method !== 'POST') return sendJson(res, 405, failure(CODE.DENIED, 'method-not-allowed'))
              const body = await readBody(req, MAX_RPC_BODY)
              const endpoint = String(body?.endpoint ?? '')
              const args = body?.args
              // 白名单先于 Host 查找：非法端点连 Host 状态都不该碰
              if (!isAllowedRpc(endpoint)) {
                return sendJson(res, 400, failure(CODE.BAD_REQUEST, `端点不在白名单：${endpoint}`))
              }
              if (!isPlainArgs(args)) {
                return sendJson(res, 400, failure(CODE.BAD_REQUEST, 'args 必须是普通对象'))
              }
              const host = peers.getEnabledHost(id)
              if (!host) return sendJson(res, 404, failure(CODE.BAD_REQUEST, 'Host 不存在'))
              if (!host.cookie?.header) return sendJson(res, 401, failure(CODE.AUTH_REQUIRED, '还没有 cookie，先探活一次'))
              // 大负载端点给更长预算（见 SLOW_RPC 注释）
              const generation = peers.captureGeneration(host.id)
              const binary = endpoint === 'workspaceFiles/readBytes'
              let result
              if (endpoint === 'models/catalog') {
                result = await readHostModelCatalog(host)
              } else if (binary) {
                result = await callRemoteBinary(host, endpoint, args, { timeoutMs: config.requestTimeoutMs })
              } else {
                result = await callRpc(host, endpoint, args, {
                  timeoutMs: SLOW_RPC.has(endpoint) ? SLOW_RPC_TIMEOUT_MS : config.requestTimeoutMs,
                })
              }
              if (!result.ok) {
                // 远端业务码与 RemoteError.details 一并交给前端：官方 UI 用
                // `workspace/sessions-active` 的 details.sessions 显示「有 N 个会话
                // 正在执行任务」，只留 code/message 会退化成通用失败提示。
                const extra = {}
                if (result.remoteCode) extra.remoteCode = result.remoteCode
                if (result.details !== undefined) extra.details = result.details
                return sendJson(
                  res,
                  result.code === CODE.AUTH_REQUIRED ? 401 : 502,
                  failure(result.code, result.message, extra),
                )
              }
              if (binary) {
                // 网关用 multipart 送字节；这里转成 base64 走普通 JSON，
                // 浏览器那半按 path 还原成 Uint8Array（文档预览的图片/PDF）。
                return sendJson(res, 200, {
                  ok: true,
                  value: result.value,
                  attachments: (result.attachments ?? []).map((item) => ({
                    path: item.path,
                    base64: item.bytes.toString('base64'),
                  })),
                })
              }
              // 写操作完成后就地更新快照：否则客户端要等下一轮探活（5s）才看到结果
              peers.applyLocalEcho(host.id, endpoint, args, result.value, generation)
              return sendJson(res, 200, { ok: true, value: result.value })
            }
            // 时间线写通道：/hosts/<id>/timeline { method: 'edit'|'locale', payload }
            //
            // 0.3.0 的实验性时间线插件不走 `/api`，而是用 Connection 命名通道
            // `/timeline`（POST `<channel>/<method>`，信封与 `/api` 相同，但字段是
            // `payload` 而不是 `payload.args`）。远端会话的时间线编辑必须发给会话
            // 所属 Host；浏览器直接发 `/timeline/edit` 只会打到本机 Host 并被判
            // not found。只放行 edit / locale，edit 的 sessionId 还必须属于该 Host。
            if (action === 'timeline') {
              if (req.method !== 'POST') return sendJson(res, 405, failure(CODE.DENIED, 'method-not-allowed'))
              // 导入时间线 JSON 可能超过 1MB，与 RPC 用同一上限
              const body = await readBody(req, MAX_RPC_BODY)
              const method = body?.method
              const payload = body?.payload
              const invalid = validateTimelineCall(method, payload)
              if (invalid) return sendJson(res, 400, failure(CODE.BAD_REQUEST, invalid))
              const host = peers.getEnabledHost(id)
              if (!host) return sendJson(res, 404, failure(CODE.BAD_REQUEST, 'Host 不存在'))
              if (method === 'edit' && !peers.hasSession(host.id, payload.sessionId)) {
                return sendJson(res, 400, failure(CODE.BAD_REQUEST, 'sessionId 不属于该 Host'))
              }
              if (!host.cookie?.header) {
                return sendJson(res, 401, failure(CODE.AUTH_REQUIRED, '还没有 cookie，先探活一次'))
              }
              const timeoutMs = config.requestTimeoutMs
              const generation = peers.captureGeneration(host.id)
              let outcome = await callTimeline(host, method, payload, { timeoutMs })
              if (!outcome.ok && outcome.code === CODE.AUTH_REQUIRED) {
                if (generation !== peers.captureGeneration(host.id)) return sendJson(res, 409, failure(CODE.DENIED, 'Host 配置已变化'))
                const exchanged = await exchangeCookie(host, { timeoutMs })
                if (generation !== peers.captureGeneration(host.id)) return sendJson(res, 409, failure(CODE.DENIED, 'Host 配置已变化'))
                if (exchanged.ok) {
                  if (!peers.setHostCookie(host.id, exchanged.cookie, generation)) {
                    return sendJson(res, 409, failure(CODE.DENIED, 'Host 配置已变化'))
                  }
                  outcome = await callTimeline(host, method, payload, { timeoutMs })
                }
              }
              if (!outcome.ok) {
                return sendJson(
                  res,
                  outcome.code === CODE.AUTH_REQUIRED ? 401 : 502,
                  failure(outcome.code, outcome.message),
                )
              }
              return sendJson(res, 200, { ok: true, result: outcome.result })
            }
            if (!id) {
              if (req.method !== 'POST') return sendJson(res, 405, failure(CODE.DENIED, 'method-not-allowed'))
              const body = await readBody(req)
              const host = await peers.addHost(body)
              return sendJson(res, 200, { ok: true, host, state: peers.state() })
            }
            if (action === 'probe') {
              if (req.method !== 'POST') return sendJson(res, 405, failure(CODE.DENIED, 'method-not-allowed'))
              const state = await peers.probeNow(id)
              if (!state) return sendJson(res, 404, failure(CODE.BAD_REQUEST, 'Host 不存在'))
              return sendJson(res, 200, state)
            }
            if (action) return sendJson(res, 404, failure(CODE.BAD_REQUEST, '未知操作'))

            if (req.method === 'PATCH') {
              const body = await readBody(req)
              const host = await peers.updateHost(id, body)
              if (!host) return sendJson(res, 404, failure(CODE.BAD_REQUEST, 'Host 不存在'))
              return sendJson(res, 200, { ok: true, host, state: peers.state() })
            }
            if (req.method === 'DELETE') {
              const removed = await peers.removeHost(id)
              if (!removed) return sendJson(res, 404, failure(CODE.BAD_REQUEST, 'Host 不存在'))
              catalog.forget(id)
              return sendJson(res, 200, peers.state())
            }
            return sendJson(res, 405, failure(CODE.DENIED, 'method-not-allowed'))
          } catch (error) {
            if (error?.code === 'registry-write-failed') return sendJson(res, 500, failure(error.code, '主机配置保存失败'))
            const code = error?.code === 'duplicate' ? CODE.BAD_REQUEST : (error?.code ?? CODE.BAD_REQUEST)
            return sendJson(res, 400, failure(code, String(error?.message ?? error)))
          }
        },
      }),
    'multihost: hosts route',
  )

  ctx.logger.info(`[multihost] 已加载，探活间隔 ${config.probeIntervalMs}ms`)
}
