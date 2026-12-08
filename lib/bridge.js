/**
 * 只读远端流 bridge：把一条白名单内的远端 mux 流接到本机浏览器。
 *
 * control / status / jobs / follow 这四条 WS 代理的差别只有三处：
 * 端点、查询参数如何变成 mux payload、拒绝时的原因文案。WebSocket 握手、
 * 回环/同源 guard、帧大小限制、ping/pong、关闭收尾完全相同，集中在这里，
 * 避免四份实现各自漂移。
 *
 * 只支持单向（远端 → 浏览器）；浏览器发来的文本帧一律忽略。
 */

import { createHash } from 'node:crypto'

import { CODE } from './codes.js'
import { checkRequest } from './guard.js'
import { decodeFrames, encodeServerFrame, encodeServerText, openRemoteStream } from './stream.js'

const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11'
const OPCODE_TEXT = 0x1
const OPCODE_BINARY = 0x2
const OPCODE_CLOSE = 0x8
const OPCODE_PING = 0x9
const OPCODE_PONG = 0xa
const DEFAULT_MAX_INCOMING_TEXT = 1024 * 1024

function writeHttpError(socket, status, reason) {
  try {
    const body = `${reason}\n`
    socket.write(
      `HTTP/1.1 ${status} ${reason}\r\n`
      + 'content-type: text/plain; charset=utf-8\r\n'
      + `content-length: ${Buffer.byteLength(body)}\r\n`
      + 'connection: close\r\n\r\n'
      + body,
    )
  } catch {
    /* 对端已断 */
  }
  socket.destroy()
}

/**
 * 生成 upgrade handler。
 *
 * @param {{ getHost: (id: string) => object|null }} peers Host 注册表。
 * @param {{ requestTimeoutMs?: number }} config 插件配置。
 * @param {object} options
 * @param {(url: URL) => { endpoint: string, payload?: object } | null} options.resolveRequest
 *   把查询参数解析成远端 mux 端点与 payload；返回 null 表示拒绝。
 * @param {string} [options.badRequestReason] resolveRequest 返回 null 时的 HTTP reason。
 * @param {number} [options.maxIncomingText] 浏览器上行帧上限。
 * @param {'none'|'answer'} [options.interactions] mux 流交互模式，只读流默认 none。
 * @returns {(req: import('node:http').IncomingMessage, socket: import('node:net').Socket, head: Buffer) => Promise<void>}
 */
export function createReadonlyStreamUpgrade(peers, config, options) {
  const timeoutMs = Number(config?.requestTimeoutMs) || 8000
  const maxIncomingText = Number(options?.maxIncomingText) || DEFAULT_MAX_INCOMING_TEXT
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
    const host = peers.getHost(url.searchParams.get('hostId') ?? '')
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

    const key = req?.headers?.['sec-websocket-key']
    if (typeof key !== 'string' || key.length === 0) return writeHttpError(socket, 400, 'bad-websocket-key')
    const accept = createHash('sha1').update(`${key}${WS_GUID}`).digest('base64')
    socket.setNoDelay?.(true)
    try {
      socket.write(
        'HTTP/1.1 101 Switching Protocols\r\n'
        + 'Upgrade: websocket\r\n'
        + 'Connection: Upgrade\r\n'
        + `Sec-WebSocket-Accept: ${accept}\r\n\r\n`,
      )
    } catch {
      socket.destroy()
      return
    }

    let buffered = Buffer.alloc(0)
    let closed = false
    let stream = null

    const send = (message) => {
      if (closed) return
      try {
        socket.write(encodeServerText(JSON.stringify(message)))
      } catch {
        /* 交给 close 收尾 */
      }
    }
    const finish = (code, message) => {
      if (closed) return
      closed = true
      try {
        stream?.close()
      } catch {
        /* 忽略 */
      }
      stream = null
      if (message) {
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

    try {
      stream = await openRemoteStream(host, request.endpoint, request.payload ?? {}, {
        timeoutMs,
        interactions: options?.interactions ?? 'none',
        onItem: (value) => send({ type: 'item', value }),
        onError: (error) => finish(error?.code ?? CODE.UNREACHABLE, String(error?.message ?? error)),
      })
    } catch (error) {
      return finish(error?.code ?? CODE.UNREACHABLE, String(error?.message ?? error))
    }
    if (closed) {
      stream?.close()
      return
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
        // 单向流：浏览器不会发消息，收到文本一律忽略（只保留 ping/pong/close）。
        if (frame.opcode !== OPCODE_TEXT && frame.opcode !== OPCODE_BINARY) continue
      }
    }

    socket.on('data', (chunk) => {
      if (closed) return
      if (Buffer.byteLength(chunk) > maxIncomingText) return finish(CODE.DENIED, '帧过大')
      buffered = buffered.length ? Buffer.concat([buffered, chunk]) : chunk
      consume()
    })
    socket.on('error', () => finish(CODE.UNREACHABLE, ''))
    socket.on('close', () => finish(CODE.UNREACHABLE, ''))

    if (head?.length) {
      buffered = head
      consume()
    }
  }
}
