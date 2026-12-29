/**
 * 只读远端流 bridge：把一条白名单内的远端 mux 流接到本机浏览器。
 *
 * control / status / jobs / follow / forge 与 `/stream` 这些单向 WS 代理的
 * 差别只有三处：端点、查询参数如何变成 mux payload、拒绝时的原因文案。
 * WebSocket 握手、回环/同源 guard、帧大小限制、ping/pong、关闭收尾完全相同，
 * 集中在这里。
 *
 * 只支持单向（远端 → 浏览器）。浏览器发来的文本帧默认忽略；需要把较大请求
 * 参数延后到升级后发送的流，通过 `deferred` 标记读取第一条文本消息。
 */

import { CODE } from './codes.js'
import { checkRequest } from './guard.js'
import { decodeFrames, encodeServerFrame, encodeServerText, openRemoteStream } from './stream.js'
import { checkWebSocketUpgrade, writeHttpError } from './ws.js'

const OPCODE_TEXT = 0x1
const OPCODE_BINARY = 0x2
const OPCODE_CLOSE = 0x8
const OPCODE_PING = 0x9
const OPCODE_PONG = 0xa
const DEFAULT_MAX_INCOMING_TEXT = 1024 * 1024

/**
 * 生成 upgrade handler。
 *
 * @param {{ getHost: (id: string) => object|null }} peers Host 注册表。
 * @param {{ requestTimeoutMs?: number }} config 插件配置。
 * @param {object} options
 * @param {(url: URL) => { endpoint: string, payload?: object } | null} options.resolveRequest
 *   把查询参数解析成远端 mux 端点与 payload；返回 null 表示拒绝。
 * @param {string} [options.badRequestReason] resolveRequest 返回 null 时的 HTTP reason。
 * @param {(request: object, message: object) => ({ endpoint: string, payload?: object } | null)} [options.applyDeferredRequest]
 *   请求返回 `deferred` 标记时，用浏览器升级后的第一条文本消息补全请求；
 *   返回 null 表示消息不合法，桥会回错误帧并关闭。
 * @returns {(req: import('node:http').IncomingMessage, socket: import('node:net').Socket, head: Buffer) => Promise<void>}
 */
export function createReadonlyStreamUpgrade(peers, config, options) {
  const timeoutMs = Number(config?.requestTimeoutMs) || 8000
  const badRequestReason = String(options?.badRequestReason || 'bad-request')

  return async function readonlyUpgrade(req, socket, head) {
    const guard = checkRequest(req, { methods: ['GET'] })
    if (!guard.ok) return writeHttpError(socket, guard.status ?? 403, guard.reason ?? 'denied')

    let url
    try {
      url = new URL(req.url ?? '/', 'http://127.0.0.1')
    } catch {
      return writeHttpError(socket, 400, 'bad-url')
    }
    const lookup = peers.getEnabledHost ?? peers.getHost
    const host = lookup(url.searchParams.get('hostId') ?? '')
    if (!host) return writeHttpError(socket, 404, 'unknown-host')

    let request
    try {
      request = options.resolveRequest(url)
    } catch {
      request = null
    }
    if (!request || typeof request.endpoint !== 'string' || !request.endpoint) {
      return writeHttpError(socket, 400, badRequestReason)
    }

    const ws = checkWebSocketUpgrade(req)
    if (!ws.ok) return writeHttpError(socket, ws.status, ws.reason, ws.headers)
    socket.setNoDelay?.(true)
    try {
      socket.write(
        'HTTP/1.1 101 Switching Protocols\r\n'
        + 'Upgrade: websocket\r\n'
        + 'Connection: Upgrade\r\n'
        + `Sec-WebSocket-Accept: ${ws.accept}\r\n\r\n`,
      )
    } catch {
      socket.destroy()
      return
    }

    let buffered = Buffer.alloc(0)
    let closed = false
    let stream = null
    let untrack
    let deferTimer = null

    const send = (message) => {
      if (closed) return
      try {
        socket.write(encodeServerText(JSON.stringify(message)))
      } catch {
        /* 交给 close 收尾 */
      }
    }
    const finish = (code, message, { sendEnd = false } = {}) => {
      if (closed) return
      closed = true
      if (deferTimer) clearTimeout(deferTimer)
      deferTimer = null
      untrack?.()
      try {
        stream?.close()
      } catch {
        /* 忽略 */
      }
      stream = null
      if (sendEnd) {
        try {
          socket.write(encodeServerText(JSON.stringify({ type: 'end' })))
        } catch {
          /* 忽略 */
        }
      } else if (message) {
        try {
          socket.write(encodeServerText(JSON.stringify({ type: 'error', error: { code, message } })))
        } catch {
          /* 忽略 */
        }
      }
      try {
        socket.write(encodeServerFrame(OPCODE_CLOSE, Buffer.alloc(0)))
      } catch {
        /* 忽略 */
      }
      socket.destroy()
    }

    const begin = (resolved) => {
      if (closed) return
      if (deferTimer) clearTimeout(deferTimer)
      deferTimer = null
      untrack = peers.trackStream?.(host.id, () => finish(CODE.DENIED, ''))
      void (async () => {
        try {
          stream = await openRemoteStream(host, resolved.endpoint, resolved.payload ?? {}, {
            timeoutMs,
            onItem: (value) => send({ type: 'item', value }),
            onError: (error) => finish(error?.code ?? CODE.UNREACHABLE, String(error?.message ?? error)),
            onEnd: () => finish(CODE.UNREACHABLE, '', { sendEnd: true }),
          })
        } catch (error) {
          finish(error?.code ?? CODE.UNREACHABLE, String(error?.message ?? error))
          return
        }
        if (closed) stream?.close()
      })()
    }

    let pendingDeferred = request.deferred ? request : null
    let started = false
    const handleDeferredMessage = (text) => {
      let message
      try {
        message = JSON.parse(text)
      } catch {
        finish(CODE.BAD_REQUEST, 'deferred-request-invalid')
        return
      }
      let resolved = null
      try {
        resolved = options.applyDeferredRequest?.(pendingDeferred, message) ?? null
      } catch {
        resolved = null
      }
      if (!resolved || typeof resolved.endpoint !== 'string' || !resolved.endpoint) {
        finish(CODE.BAD_REQUEST, 'deferred-request-invalid')
        return
      }
      pendingDeferred = null
      started = true
      begin(resolved)
    }

    const consume = () => {
      let decoded
      try {
        decoded = decodeFrames(buffered)
      } catch (error) {
        finish(CODE.INCOMPATIBLE, String(error?.message ?? error))
        return
      }
      buffered = decoded.rest
      for (const frame of decoded.frames) {
        if (closed) return
        if (frame.opcode === OPCODE_PING) {
          if (!closed) socket.write(encodeServerFrame(OPCODE_PONG, frame.payload))
          continue
        }
        if (frame.opcode === OPCODE_CLOSE) {
          finish(CODE.UNREACHABLE, '')
          return
        }
        if (frame.opcode !== OPCODE_TEXT && frame.opcode !== OPCODE_BINARY) continue
        if (pendingDeferred && !started) {
          if (frame.opcode === OPCODE_TEXT) {
            handleDeferredMessage(frame.payload.toString('utf8'))
          } else {
            finish(CODE.BAD_REQUEST, 'deferred-request-invalid')
          }
          if (closed) return
          continue
        }
        // 其余情况下浏览器不会发消息，收到文本一律忽略（只保留 ping/pong/close）。
      }
    }

    socket.on('data', (chunk) => {
      if (closed) return
      if (Buffer.byteLength(chunk) > DEFAULT_MAX_INCOMING_TEXT) return finish(CODE.DENIED, '帧过大')
      buffered = buffered.length ? Buffer.concat([buffered, chunk]) : chunk
      consume()
    })
    socket.on('error', () => finish(CODE.UNREACHABLE, ''))
    socket.on('close', () => finish(CODE.UNREACHABLE, ''))

    if (head?.length) {
      buffered = head
      consume()
    }
    if (closed) return
    if (pendingDeferred) {
      deferTimer = setTimeout(() => finish(CODE.TIMEOUT, 'deferred-request-timeout'), Math.max(500, timeoutMs))
    } else if (!started) {
      started = true
      begin(request)
    }
  }
}
