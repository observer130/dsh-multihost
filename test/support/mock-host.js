/**
 * 假远端 dsh：给 `node --test` 用的最小契约服务器。
 *
 * 只实现插件真正调用的几层：
 *   GET  /                     → 带 dsh 标记的页面（probePage）
 *   GET  /connect?token=       → 302 + Set-Cookie（exchangeCookie）
 *   POST /api/<endpoint>       → 网关信封 `{ result: { ok, value } }`
 *   POST /timeline/<method>    → Connection 命名通道信封 `{ type, rpcId, method, payload }`
 *                                 → `{ type: 'server-response', rpcId, result }`
 *   GET  /api/remote.mux       → WebSocket 升级 + 第一帧 baseline（readWorkspaceBaseline）
 *
 * 目的不是复刻 dsh，而是锁住「信封 / cookie / 分页 / baseline」这几条**跨机契约**：
 * 远端升级后字段一变，这里会先失败，而不是等真机 ui-check 偶发失败才发现。
 *
 * 零依赖：只 import `node:*` 与 `lib/stream.js` 的帧解码。
 */

import http from 'node:http'
import { createHash } from 'node:crypto'
import { decodeFrames } from '../../lib/stream.js'

const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11'
const MAX_BODY_BYTES = 1024 * 1024

/** 构造一条服务端帧（不加掩码）。 */
function serverFrame(opcode, payload, { fin = true } = {}) {
  const body = Buffer.isBuffer(payload) ? payload : Buffer.from(String(payload), 'utf8')
  const length = body.length
  let header
  if (length < 126) {
    header = Buffer.alloc(2)
    header[1] = length
  } else if (length < 65536) {
    header = Buffer.alloc(4)
    header[1] = 126
    header.writeUInt16BE(length, 2)
  } else {
    header = Buffer.alloc(10)
    header[1] = 127
    header.writeBigUInt64BE(BigInt(length), 2)
  }
  header[0] = (fin ? 0x80 : 0) | (opcode & 0x0f)
  return Buffer.concat([header, body])
}

function sendJson(res, status, value) {
  const body = JSON.stringify(value)
  res.writeHead(status, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) })
  res.end(body)
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = []
    let size = 0
    req.on('data', (chunk) => {
      size += chunk.length
      if (size > MAX_BODY_BYTES) {
        reject(new Error('body too large'))
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')))
    req.on('error', reject)
  })
}

/** 一条会话列表项，结构与 `session/list` 的 items 对齐。 */
export function sessionItem({ id = 's1', title = '会话', cwd = '/work/a', updatedAt = 1, running = false, projections = {} } = {}) {
  return {
    sessionId: id,
    cwd,
    updatedAt,
    running,
    projections: { values: { title, ...projections } },
  }
}

/**
 * 起一个假远端。
 *
 * @param {object} [options]
 * @param {string} [options.token] 合法启动令牌。
 * @param {Array<object>} [options.items] `session/list` 返回的 items。
 * @param {Array<object>} [options.workspaces] baseline 的注册工作区。
 * @param {Array<object>} [options.environments] baseline 的工作区环境。
 * @param {string[]} [options.archivedSessionIds]
 * @param {string[]} [options.pinnedSessionIds]
 * @param {number} [options.asOfSeq] `session/projections` 的 asOfSeq，默认 120。
 * @param {boolean} [options.baselineError] mux 首帧改发 error 帧。
 * @param {boolean} [options.streamEnd] 普通流首帧之后发正常结束帧 `{ type: 'end' }`。
 * @param {boolean} [options.changesEnd] `workspaceFiles/changes` 的 change 帧之后发正常结束帧。
 * @param {boolean} [options.compatError] `models/catalog` 返回 gateway 错误。
 * @param {boolean} [options.rejectApi] `/api/*` 一律 403。
 * @param {string} [options.pageBody] `/` 的响应体，默认带 dsh 字样。
 * @param {string} [options.pageType] `/` 的 content-type。
 * @param {number} [options.listStatus] `session/list` 的 HTTP 状态，默认 200。
 * @param {object} [options.listValue] 覆盖 `session/list` 的 value。
 * @param {object} [options.archiveAllError] `workspace/archiveAllSessions` 返回的
 *   `RemoteError` 形状 `{ code, message, details? }`。
 * @param {string[]} [options.newlyArchivedSessionIds] 批量归档成功时的「本次新归档 id」。
 * @param {object} [options.timelineError] `/timeline/*` 返回的 `RemoteError` 形状
 *   `{ code, message, details? }`（放在 `result` 里，HTTP 仍 200，与 dsh 一致）。
 * @param {object} [options.timelineResult] 覆盖 `/timeline/*` 成功时的 `result`。
 * @param {number} [options.timelineStatus] `/timeline/*` 的 HTTP 错误状态（模拟网关/传输失败）。
 * @param {boolean} [options.rejectTimeline] `/timeline/*` 一律 403（模拟 Host/Origin 拒绝）。
 * @param {(ctx: object) => boolean|Promise<boolean>} [options.handle] 先于内置路由的钩子；返回 true 表示已处理。
 * @returns {Promise<object>} 服务器句柄。
 */
export async function createMockHost(options = {}) {
  const token = options.token ?? 'test-token'
  const cookieName = 'dsh-auth-mock'
  /** 已发出的 cookie 一律接受：真实 dsh 允许多条连接各自的 cookie 并存。 */
  const issued = new Set()
  let serial = 0
  let expired = false
  let closed = false

  const calls = {
    connect: 0,
    api: [],
    timeline: [],
    mux: 0,
    pages: [],
  }

  const items = options.items ?? [sessionItem({ id: 's1' }), sessionItem({ id: 's2', title: '第二个会话' })]
  const workspaces =
    options.workspaces ?? [
      { workspaceId: 'ws-a', path: '/work/a', title: 'a', sessionIds: ['s1', 's2'] },
    ]
  const asOfSeq = Number.isFinite(options.asOfSeq) ? options.asOfSeq : 120

  /** 每个会话默认生成 asOfSeq 条记录（seq 1..asOfSeq），分页逻辑在下面实现。 */
  function recordsFor(sessionId) {
    if (Array.isArray(options.records?.[sessionId])) return options.records[sessionId]
    return Array.from({ length: asOfSeq }, (_, index) => ({
      event: { seq: index + 1, type: 'message', sessionId },
      message: { text: `m${index + 1}` },
    }))
  }

  function cookieValueOf(req) {
    const raw = String(req.headers.cookie ?? '')
    for (const part of raw.split(';')) {
      const [name, value] = part.trim().split('=')
      if (name === cookieName) return value
    }
    return null
  }

  function authorized(req) {
    if (expired) return false
    const value = cookieValueOf(req)
    return value !== null && issued.has(value)
  }

  const server = http.createServer(async (req, res) => {
    if (closed) return
    let url
    try {
      url = new URL(req.url ?? '/', 'http://mock')
    } catch {
      res.writeHead(400).end()
      return
    }

    if (options.handle) {
      const handled = await options.handle({ req, res, url, calls, mock })
      if (handled) return
    }

    // 1) 探活页面：必须带 dsh 标记，否则 probePage 判定端口被占用
    if (req.method === 'GET' && url.pathname === '/') {
      const body = options.pageBody ?? '<!doctype html><title>dsh</title><div>dsh web</div>'
      res.writeHead(200, {
        'content-type': options.pageType ?? 'text/html; charset=utf-8',
        'content-length': Buffer.byteLength(body),
      })
      res.end(body)
      return
    }

    // 2) 换 cookie
    if (req.method === 'GET' && url.pathname === '/connect') {
      calls.connect += 1
      if (url.searchParams.get('token') !== token) {
        res.writeHead(401, { 'content-type': 'text/plain' }).end('invalid token')
        return
      }
      expired = false
      serial += 1
      const value = `mock-${serial}`
      issued.add(value)
      res.writeHead(302, {
        location: '/',
        'set-cookie': `${cookieName}=${value}; Path=/; HttpOnly; SameSite=Strict`,
      })
      res.end()
      return
    }

    // 3) 流式通道：先做 WebSocket 握手，等 open 帧后回一帧 baseline
    if (url.pathname === '/api/remote.mux') {
      return // 由 upgrade 事件处理
    }

    // 3.5) Connection 命名通道：`POST /timeline/<method>`（时间线写通道）。
    // 信封结构：`{ type:'client-request', rpcId, method, payload }`，
    // 响应：`{ type:'server-response', rpcId, result }`；result 是 `{ok,value}` 或 `{ok:false,error}`。
    if (req.method === 'POST' && url.pathname.startsWith('/timeline/')) {
      const method = url.pathname.slice('/timeline/'.length)
      if (options.rejectTimeline) {
        res.writeHead(403, { 'content-type': 'text/plain' }).end('origin not trusted')
        return
      }
      if (options.timelineStatus && options.timelineStatus >= 400) {
        res.writeHead(options.timelineStatus, { 'content-type': 'text/plain' }).end('timeline failed')
        return
      }
      if (!authorized(req)) {
        res.writeHead(401, { 'content-type': 'text/plain' }).end('unauthorized')
        return
      }
      let body
      try {
        body = JSON.parse(await readBody(req))
      } catch {
        res.writeHead(400, { 'content-type': 'text/plain' }).end('bad json')
        return
      }
      const badEnvelope =
        body?.type !== 'client-request' || body?.method !== method || !('payload' in (body ?? {}))
      calls.timeline.push({ method, payload: body?.payload, envelope: body, badEnvelope })
      if (badEnvelope) {
        res.writeHead(400, { 'content-type': 'text/plain' }).end('bad envelope')
        return
      }
      const result = options.timelineError
        ? { ok: false, error: options.timelineError }
        : options.timelineResult ?? { ok: true, value: { accepted: true } }
      sendJson(res, 200, { type: 'server-response', rpcId: body.rpcId, result })
      return
    }

    // 4) RPC 信封
    if (req.method === 'POST' && url.pathname.startsWith('/api/')) {
      const endpoint = url.pathname.slice('/api/'.length)
      if (options.rejectApi) {
        res.writeHead(403, { 'content-type': 'text/plain' }).end('origin not trusted')
        return
      }
      if (!authorized(req)) {
        res.writeHead(401, { 'content-type': 'text/plain' }).end('unauthorized')
        return
      }
      let body
      try {
        body = JSON.parse(await readBody(req))
      } catch {
        res.writeHead(400, { 'content-type': 'text/plain' }).end('bad json')
        return
      }
      const badEnvelope =
        body?.type !== 'client-request' || body?.method !== endpoint || typeof body?.payload?.args !== 'object'
      calls.api.push({ endpoint, args: body?.payload?.args, envelope: body, badEnvelope })
      if (badEnvelope) {
        res.writeHead(400, { 'content-type': 'text/plain' }).end('bad envelope')
        return
      }
      const args = body.payload.args

      if (endpoint === 'session/list') {
        if (options.listStatus && options.listStatus >= 400) {
          res.writeHead(options.listStatus, { 'content-type': 'text/plain' }).end('list failed')
          return
        }
        const value = options.listValue ?? { items, asOfSeq }
        sendJson(res, 200, { result: { ok: true, value } })
        return
      }

      if (endpoint === 'session/projections') {
        const sessionId = args?.request?.sessionId
        // 联合返回；可选项模拟迁移中（无 asOfSeq）与缺失。
        if (options.projectionsMode === 'migration') {
          sendJson(res, 200, {
            result: { ok: true, value: { kind: 'migration-required', values: { sessionId, title: '远端会话' } } },
          })
          return
        }
        if (options.projectionsMode === 'null') {
          sendJson(res, 200, { result: { ok: true, value: null } })
          return
        }
        sendJson(res, 200, {
          result: { ok: true, value: { kind: 'sequenced', asOfSeq, values: { sessionId, title: '远端会话' } } },
        })
        return
      }

      if (endpoint === 'session/events') {
        const request = args?.request ?? {}
        calls.pages.push(request)
        const all = recordsFor(request?.address?.sessionId ?? 's1')
        const hasThrough = Number.isFinite(request.throughSeq)
        const through = hasThrough ? request.throughSeq : Number.MAX_SAFE_INTEGER
        const before = Number.isFinite(request.beforeSeq) ? request.beforeSeq : Number.MAX_SAFE_INTEGER
        const limit = Number.isFinite(request.maxMessages) ? request.maxMessages : 200
        const eligible = all.filter((record) => {
          const seq = Number(record?.event?.seq)
          return Number.isFinite(seq) && seq <= through && seq < before
        })
        const records = eligible.slice(-limit)
        const first = Number(records[0]?.event?.seq ?? Infinity)
        const hasMore = eligible.some((record) => Number(record?.event?.seq) < first)
        const logEnd = Math.max(0, ...all.map((r) => Number(r?.event?.seq) || 0))
        sendJson(res, 200, {
          result: { ok: true, value: { records, hasMore, cursor: hasThrough ? through : logEnd } },
        })
        return
      }

      if (endpoint === 'models/catalog' || endpoint === 'session/modelCatalog') {
        if (options.compatError) {
          sendJson(res, 200, {
            result: { ok: false, error: { code: 'gateway/unknown-method', message: 'no such method' } },
          })
          return
        }
        sendJson(res, 200, { result: { ok: true, value: { models: [{ id: 'mock-model' }] } } })
        return
      }

      if (endpoint === 'workspace/archiveAllSessions') {
        if (options.archiveAllError) {
          sendJson(res, 200, { result: { ok: false, error: options.archiveAllError } })
          return
        }
        sendJson(res, 200, {
          result: {
            ok: true,
            value: {
              archivedSessionIds: options.archivedSessionIds ?? [],
              newlyArchivedSessionIds: options.newlyArchivedSessionIds ?? [],
            },
          },
        })
        return
      }

      sendJson(res, 404, { error: { code: 'gateway/not-found', message: `unknown endpoint ${endpoint}` } })
      return
    }

    res.writeHead(404, { 'content-type': 'text/plain' }).end('not found')
  })

  server.on('upgrade', (req, socket, head) => {
    if (closed) {
      socket.destroy()
      return
    }
    const url = new URL(req.url ?? '/', 'http://mock')
    if (url.pathname !== '/api/remote.mux') {
      socket.destroy()
      return
    }
    calls.mux += 1
    if (!authorized(req)) {
      socket.end('HTTP/1.1 401 Unauthorized\r\ncontent-length: 0\r\n\r\n')
      return
    }
    const key = String(req.headers['sec-websocket-key'] ?? '')
    const accept = createHash('sha1').update(`${key}${WS_GUID}`).digest('base64')
    socket.write(
      [
        'HTTP/1.1 101 Switching Protocols',
        'Upgrade: websocket',
        'Connection: Upgrade',
        `Sec-WebSocket-Accept: ${accept}`,
        '',
        '',
      ].join('\r\n'),
    )

    let buffered = head?.length ? Buffer.from(head) : Buffer.alloc(0)
    let opened = false

    const consume = () => {
      let decoded
      try {
        decoded = decodeFrames(buffered)
      } catch {
        socket.destroy()
        return
      }
      buffered = decoded.rest
      for (const frame of decoded.frames) {
        if (frame.opcode === 0x8) {
          socket.end()
          return
        }
        if (frame.opcode !== 0x1) continue
        let message
        try {
          message = JSON.parse(frame.payload.toString('utf8'))
        } catch {
          continue
        }
        if (message?.type !== 'open' || opened) continue
        opened = true
        calls.open = message
        if (message.endpoint === 'workspaceFiles/changes') {
          // 通用流：先 ready，再按 options.changes 逐个发 change 帧，保持连接
          socket.write(serverFrame(0x1, JSON.stringify({ type: 'item', streamId: message.streamId, value: { kind: 'ready' } })))
          const changes = Array.isArray(options.changes) ? options.changes : []
          changes.forEach((value, index) => {
            setTimeout(() => {
              if (closed) return
              try {
                socket.write(serverFrame(0x1, JSON.stringify({ type: 'item', streamId: message.streamId, value })))
              } catch {
                /* 已断开 */
              }
            }, 30 * (index + 1))
          })
          if (options.changesEnd === true) {
            setTimeout(() => {
              if (closed) return
              try {
                socket.write(serverFrame(0x1, JSON.stringify({ type: 'end', streamId: message.streamId })))
              } catch {
                /* 已断开 */
              }
            }, 30 * (changes.length + 1))
          }
          continue
        }
        if (options.baselineError) {
          socket.write(
            serverFrame(
              0x1,
              JSON.stringify({
                type: 'error',
                streamId: message.streamId,
                error: { code: 'gateway/unsupported', message: 'baseline unavailable' },
              }),
            ),
          )
          return
        }
        socket.write(
          serverFrame(
            0x1,
            JSON.stringify({
              type: 'item',
              streamId: message.streamId,
              value: {
                type: 'baseline',
                value: {
                  items: workspaces,
                  environments: options.environments ?? [],
                  archivedSessionIds: options.archivedSessionIds ?? [],
                  pinnedSessionIds: options.pinnedSessionIds ?? [],
                },
              },
            }),
          ),
        )
        if (options.streamEnd === true) {
          setTimeout(() => {
            if (closed) return
            try {
              socket.write(serverFrame(0x1, JSON.stringify({ type: 'end', streamId: message.streamId })))
            } catch {
              /* 已断开 */
            }
          }, 20)
        }
      }
    }

    socket.on('data', (chunk) => {
      buffered = buffered.length ? Buffer.concat([buffered, chunk]) : chunk
      consume()
    })
    socket.on('error', () => {})
    if (buffered.length) consume()
  })

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address()
  const origin = `http://127.0.0.1:${port}`

  const mock = {
    origin,
    token,
    calls,
    /** 直接给 probeHost / callRemote 用的 host 描述（无 cookie）。 */
    host(extra = {}) {
      return { origin, token, tls: {}, ...extra }
    },
    /** 让已发出去的 cookie 全部失效，模拟 30 天到期/远端重启。 */
    expireCookie() {
      expired = true
      issued.clear()
    },
    /** 已发出的 cookie 值（断言用）。 */
    issuedCookies() {
      return [...issued]
    },
    async close() {
      if (closed) return
      closed = true
      await new Promise((resolve) => {
        server.close(resolve)
        server.closeAllConnections?.()
      })
    },
  }

  return mock
}
