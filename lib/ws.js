/**
 * WebSocket 服务端握手的公共校验与拒绝响应。
 *
 * 本插件有八条 upgrade 路由：`bridge.js` 的 control/status/jobs/follow/forge
 * 与只读流 `/stream`、`terminal.js`、`events.js`。它们都自己写 101，握手规则必须一致，否则会
 * 出现「同一个浏览器能开终端却开不了状态流」这类问题。
 *
 * RFC 6455 §4.2.1 要求：
 *   - `Upgrade: websocket`
 *   - `Connection` 含 `Upgrade`
 *   - `Sec-WebSocket-Version: 13`
 *   - `Sec-WebSocket-Key` 非空
 * 三项升级头缺失回 400；版本不符回 426 并告知支持 13。
 */

import { createHash } from 'node:crypto'

const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11'

/** 逗号分隔的 header token 列表（大小写不敏感） */
function headerTokens(value) {
  return String(value ?? '')
    .toLowerCase()
    .split(',')
    .map((part) => part.trim())
    .filter(Boolean)
}

function reject(status, reason) {
  return { ok: false, status, reason, headers: {} }
}

/**
 * 校验一条 HTTP upgrade 请求，成功时给出 101 应答需要的 accept。
 *
 * @param {import('node:http').IncomingMessage} req
 * @returns {{ ok: true, key: string, accept: string }
 *   | { ok: false, status: number, reason: string, headers: object }}
 */
export function checkWebSocketUpgrade(req) {
  const headers = req?.headers ?? {}
  if (!headerTokens(headers.upgrade).includes('websocket')) {
    return reject(400, 'bad-upgrade')
  }
  if (!headerTokens(headers.connection).includes('upgrade')) {
    return reject(400, 'bad-connection')
  }
  if (String(headers['sec-websocket-version'] ?? '').trim() !== '13') {
    return {
      ok: false,
      status: 426,
      reason: 'unsupported-websocket-version',
      headers: { 'sec-websocket-version': '13' },
    }
  }
  const key = String(headers['sec-websocket-key'] ?? '').trim()
  if (!key) return reject(400, 'bad-websocket-key')
  const accept = createHash('sha1').update(`${key}${WS_GUID}`).digest('base64')
  return { ok: true, key, accept }
}

/**
 * 在原始 socket 上回一个 HTTP 错误并关闭连接。
 *
 * upgrade 被拒时还没有可用的 ServerResponse，只能自己写状态行。
 *
 * @param {import('node:net').Socket} socket
 * @param {number} status
 * @param {string} reason 同时作为状态文案与正文。
 * @param {Record<string, string>} [headers] 额外响应头（如 426 的版本提示）。
 */
export function writeHttpError(socket, status, reason, headers = {}) {
  try {
    const body = `${reason}\n`
    let extra = ''
    for (const [name, value] of Object.entries(headers ?? {})) {
      extra += `${name}: ${value}\r\n`
    }
    socket.write(
      `HTTP/1.1 ${status} ${reason}\r\n`
      + 'content-type: text/plain; charset=utf-8\r\n'
      + `content-length: ${Buffer.byteLength(body)}\r\n`
      + 'connection: close\r\n'
      + extra
      + '\r\n'
      + body,
    )
  } catch {
    /* 对端已断 */
  }
  socket.destroy()
}
