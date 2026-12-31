/**
 * 远端 dsh 的读取通道。
 *
 * 两步：
 *   1. `GET /connect?token=…&interactions=none` 换一个绑定 origin 的 API cookie
 *   2. `POST /api/<endpoint>`，body 是 Connection 的 RPC 信封
 *
 * 只用 node:http/https，不依赖 undici：需要按 Host 设置的 `rejectUnauthorized`
 * 与 `ca`，全局 fetch 给不了。
 */

import http from 'node:http'
import https from 'node:https'
import { readFile } from 'node:fs/promises'
import { randomUUID } from 'node:crypto'
import { CODE } from './codes.js'

const MAX_BODY_BYTES = 8 * 1024 * 1024

const TLS_ERROR_CODES = new Set([
  'UNABLE_TO_VERIFY_LEAF_SIGNATURE',
  'SELF_SIGNED_CERT_IN_CHAIN',
  'DEPTH_ZERO_SELF_SIGNED_CERT',
  'CERT_HAS_EXPIRED',
  'CERT_NOT_YET_VALID',
  'CERT_UNTRUSTED',
  'UNABLE_TO_GET_ISSUER_CERT_LOCALLY',
  'ERR_TLS_CERT_ALTNAME_INVALID',
])

/** 把远端响应/网络错误归到 dsh-multihost 的错误码。 */
export function classifyNetworkError(error) {
  const code = String(error?.code ?? '')
  if (TLS_ERROR_CODES.has(code)) return CODE.TLS_ERROR
  if (code === 'ETIMEDOUT' || code === 'ERR_CANCELED' || code === 'ABORT_ERR') return CODE.TIMEOUT
  return CODE.UNREACHABLE
}

class RemoteError extends Error {
  constructor(code, message) {
    super(message)
    this.code = code
  }
}

const agentCache = new Map()
const caCache = new Map()

export function agentFor(url, host) {
  const allowSelfSigned = host?.tls?.allowSelfSigned === true
  const caFile = host?.tls?.caFile || null
  if (!allowSelfSigned && !caFile) return undefined // 默认 agent 即可
  const key = `${url.protocol}//${allowSelfSigned ? 'insecure' : 'ca'}:${caFile ?? ''}`
  const cached = agentCache.get(key)
  if (cached) return cached
  const Agent = url.protocol === 'https:' ? https.Agent : http.Agent
  const options = { keepAlive: true }
  if (url.protocol === 'https:') {
    if (allowSelfSigned) options.rejectUnauthorized = false
    if (caFile && caCache.has(caFile)) options.ca = caCache.get(caFile)
  }
  const agent = new Agent(options)
  agentCache.set(key, agent)
  return agent
}

async function primeCa(host) {
  const caFile = host?.tls?.caFile
  if (!caFile || caCache.has(caFile)) return
  try {
    caCache.set(caFile, await readFile(caFile, 'utf8'))
  } catch (error) {
    throw new RemoteError(CODE.TLS_ERROR, `读取 CA 文件失败：${caFile}（${String(error?.code ?? error)}）`)
  }
}

/** 发一个请求，返回 `{ status, headers, body }`；网络层错误抛 RemoteError。 */
function request(urlString, { method = 'GET', headers = {}, body = null, host, timeoutMs = 8000, raw = false, signal } = {}) {
  return new Promise((resolve, reject) => {
    let url
    try {
      url = new URL(urlString)
    } catch {
      reject(new RemoteError(CODE.BAD_REQUEST, `非法地址：${urlString}`))
      return
    }
    const transport = url.protocol === 'https:' ? https : url.protocol === 'http:' ? http : null
    if (!transport) {
      reject(new RemoteError(CODE.BAD_REQUEST, `只支持 http(s)：${urlString}`))
      return
    }
    const payload = body == null ? null : Buffer.from(typeof body === 'string' ? body : JSON.stringify(body))
    const finalHeaders = { ...headers }
    if (payload) finalHeaders['content-length'] = String(payload.length)

    const req = transport.request(
      url,
      {
        method,
        headers: finalHeaders,
        agent: agentFor(url, host),
        timeout: timeoutMs,
        ...(signal ? { signal } : {}),
      },
      (res) => {
        const chunks = []
        let size = 0
        res.on('data', (chunk) => {
          size += chunk.length
          if (size > MAX_BODY_BYTES) {
            req.destroy(new RemoteError(CODE.INCOMPATIBLE, '远端响应过大'))
            return
          }
          chunks.push(chunk)
        })
        res.on('end', () => {
          const buffer = Buffer.concat(chunks)
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: raw ? buffer : buffer.toString('utf8'),
          })
        })
      },
    )

    req.on('timeout', () => {
      const error = new Error('request timeout')
      error.code = 'ETIMEDOUT'
      req.destroy(error)
    })
    req.on('error', (error) => {
      if (error instanceof RemoteError) reject(error)
      else reject(new RemoteError(classifyNetworkError(error), `${error?.code ?? 'error'}: ${error?.message ?? ''}`.trim()))
    })
    if (payload) req.write(payload)
    req.end()
  })
}

/** Connection 的 RPC 信封；`method` 必须等于路径尾部。 */
export function buildEnvelope(endpoint, args = {}, rpcId = randomUUID()) {
  return { type: 'client-request', rpcId, method: endpoint, payload: { args } }
}

function firstSetCookie(headers) {
  const raw = headers?.['set-cookie']
  const list = Array.isArray(raw) ? raw : typeof raw === 'string' ? [raw] : []
  for (const item of list) {
    const pair = String(item).split(';')[0].trim()
    if (pair.includes('=')) return pair
  }
  return null
}

/** 用启动令牌换 API cookie。 */
export async function exchangeCookie(host, { timeoutMs = 8000, interactions = 'none' } = {}) {
  const token = String(host?.token ?? '')
  if (!token) return { ok: false, code: CODE.AUTH_REQUIRED, message: '没有配置令牌' }
  await primeCa(host)
  const mode = interactions === 'answer' ? 'answer' : 'none'
  const url = `${host.origin}/connect?token=${encodeURIComponent(token)}&interactions=${mode}`
  let res
  try {
    res = await request(url, { host, timeoutMs })
  } catch (error) {
    return { ok: false, code: error.code ?? CODE.UNREACHABLE, message: error.message }
  }
  if (res.status === 401 || res.status === 403) {
    return { ok: false, code: CODE.AUTH_REQUIRED, message: '令牌无效或已过期' }
  }
  if (res.status >= 400) {
    return { ok: false, code: CODE.INCOMPATIBLE, message: `换 cookie 失败：HTTP ${res.status}` }
  }
  const header = firstSetCookie(res.headers)
  if (!header) {
    return { ok: false, code: CODE.INCOMPATIBLE, message: '远端没有下发 cookie' }
  }
  return { ok: true, cookie: { header, savedAt: Date.now() } }
}

const GATEWAY_BAD_REQUEST = new Set([
  'gateway/bad-request',
  'gateway/arguments-invalid',
  'gateway/input-invalid',
  'gateway/interactions-forbidden',
])

/**
 * 把 Remote 的错误码归到本地错误码：
 * - 请求形状/交互模式错误 → bad-request（不是版本不兼容）
 * - 取消 → timeout（和 AbortError 一样按可重试处理）
 * - 其余 gateway/* → incompatible（远端 API 与插件期待的不一致）
 * - 非 gateway（session/not-found 等）→ remote-error（保留远端语义）
 */
export function classifyGatewayError(code) {
  const value = String(code ?? '')
  if (value === 'gateway/cancelled') return CODE.TIMEOUT
  if (GATEWAY_BAD_REQUEST.has(value)) return CODE.BAD_REQUEST
  if (value.startsWith('gateway/')) return CODE.INCOMPATIBLE
  return value ? CODE.REMOTE_ERROR : CODE.INCOMPATIBLE
}

/** 远端 `RemoteError.details` 只透传已解析且不超过这个字符数的对象。 */
const MAX_ERROR_DETAILS_CHARS = 4096

/**
 * 远端 `RemoteError.details` 是官方的结构化附加字段（例如
 * `workspace/sessions-active` 的 `{workspaceId, sessions}`，官方 UI 用它显示
 * 「有 N 个会话正在执行任务」）。只对业务码（非 `gateway/*`）透传，并限制大小，
 * 避免协议层内部细节或超大负载被带进浏览器。
 */
function errorDetailsOf(result, code) {
  if (!code || code.startsWith('gateway/')) return undefined
  const details = result?.error?.details
  if (details === undefined || details === null) return undefined
  try {
    if (JSON.stringify(details).length > MAX_ERROR_DETAILS_CHARS) return undefined
  } catch {
    return undefined
  }
  return details
}

/** 把网关失败结果归一化成插件信封；业务码与 details 一并保留供前端还原语义。 */
export function errorFromGateway(result) {
  const code = String(result?.error?.code ?? '')
  const details = errorDetailsOf(result, code)
  return {
    ok: false,
    code: classifyGatewayError(code),
    ...(code ? { remoteCode: code } : {}),
    ...(details !== undefined ? { details } : {}),
    message: result?.error?.message || code || '远端返回失败',
  }
}

/** 调一个 Remote 端点。cookie 失效由调用方决定是否重换。 */
export async function callRemote(host, endpoint, args = {}, { timeoutMs = 8000, cookie: cookieOverride = null, signal } = {}) {
  const rawCookie = cookieOverride ?? host?.cookie?.header
  // 调用方可能传 cookie 对象（stream 里叫 `issued.cookie`）而不是 header 字符串
  const cookie = typeof rawCookie === 'string' ? rawCookie : rawCookie?.header ?? null
  if (!cookie) return { ok: false, code: CODE.AUTH_REQUIRED, message: '还没有 cookie' }
  await primeCa(host)
  const body = buildEnvelope(endpoint, args)
  let res
  try {
    res = await request(`${host.origin}/api/${endpoint}`, {
      method: 'POST',
      host,
      timeoutMs,
      headers: { 'content-type': 'application/json', cookie },
      body,
      ...(signal ? { signal } : {}),
    })
  } catch (error) {
    return { ok: false, code: error.code ?? CODE.UNREACHABLE, message: error.message }
  }
  if (res.status === 401) return { ok: false, code: CODE.AUTH_REQUIRED, message: 'cookie 已失效' }
  if (res.status === 403) {
    return { ok: false, code: CODE.INCOMPATIBLE, message: '远端拒绝请求：Host/Origin 不在信任列表内' }
  }
  if (res.status === 404) return { ok: false, code: CODE.NOT_DSH, message: '远端没有该端点' }
  if (res.status >= 400) {
    return { ok: false, code: CODE.INCOMPATIBLE, message: `HTTP ${res.status}` }
  }
  let parsed
  try {
    parsed = JSON.parse(res.body)
  } catch {
    return { ok: false, code: CODE.NOT_DSH, message: '响应不是 JSON' }
  }
  const result = parsed?.result
  if (result == null || typeof result !== 'object') {
    return { ok: false, code: CODE.INCOMPATIBLE, message: '响应缺少 result' }
  }
  if (result.ok !== true) return errorFromGateway(result)
  return { ok: true, value: result.value }
}

/** 读全部会话摘要（`session/list` 一次返回，不分页）。 */
export async function listSessions(host, options = {}) {
  return callRemote(host, 'session/list', { _request: {} }, options)
}

/**
 * 单页消息上限。
 * 官方 `session/events` 允许到 500；我们取 200 —— 首屏能覆盖绝大多数会话，
 * 又不会让一次响应过大（每条事件可能带完整 content）。
 */
export const MAX_PAGE_LIMIT = 200

/** 把 limit 限制在 1..MAX_PAGE_LIMIT；非正数或非法值回退到 `fallback`。 */
export function clampLimit(value, fallback = 20, max = MAX_PAGE_LIMIT) {
  const n = Math.floor(Number(value))
  if (!Number.isFinite(n) || n <= 0) return fallback
  return Math.min(max, n)
}

/**
 * 构造 `session/events` 的 request（纯函数，便于单测翻页语义）。
 * - 首屏：不带 beforeSeq，取「截至 throughSeq 的最新一页」。
 * - 翻页：`beforeSeq` 是排他上界，并带 turnWindow 让远端在 Turn 边界收页。
 */
export function buildPageRequest({ sessionId, throughSeq, limit = MAX_PAGE_LIMIT, beforeSeq, address }) {
  const request = {
    // 子代理会话必须带父地址，裸 `{kind:'session'}` 会被远端拒绝
    // （`subagent Sessions require their durable parent address`）。
    address: address ?? { kind: 'session', sessionId },
    throughSeq,
    maxMessages: limit,
  }
  if (Number.isFinite(beforeSeq) && beforeSeq > 0) {
    request.beforeSeq = beforeSeq
    // minMessages 不得超过 maxMessages（远端会校验）
    request.turnWindow = { minMessages: Math.min(limit, 50), minTurns: 2 }
  }
  return request
}

/**
 * 读原始会话记录（供客户端送入原生 Conversation 管线）。
 *
 * `beforeSeq` 是**向上翻页的排他上界**（返回 seq < beforeSeq 的历史），
 * 不是增量游标——增量靠轮询 + seq 比对（见 client.js 的 poll）。
 */
export async function readRawPage(host, sessionId, limit = MAX_PAGE_LIMIT, options = {}) {
  const { beforeSeq, address, ...rest } = options
  const projections = await callRemote(host, 'session/projections', { request: { sessionId } }, rest)
  if (!projections.ok) return projections
  // session/projections 返回联合：{kind:'sequenced', asOfSeq, values}
  // / {kind:'migration-required', values} / null。只有 sequenced 带可比对的
  // asOfSeq；迁移中或缺失时让 session/events 自己在日志末端取页，仍可读历史。
  const projectionValue = projections.value
  let throughSeq = null
  let values = null
  if (projectionValue && typeof projectionValue === 'object') {
    values = projectionValue.values ?? null
    const kind = typeof projectionValue.kind === 'string' ? projectionValue.kind : 'sequenced'
    if (kind === 'sequenced') {
      const asOf = Number(projectionValue.asOfSeq)
      if (Number.isFinite(asOf)) throughSeq = asOf
    }
  }
  const request = buildPageRequest({
    sessionId,
    ...(throughSeq === null ? {} : { throughSeq }),
    limit,
    beforeSeq,
    address,
  })
  // `session/events` 返回一页历史，并带 `cursor` 标明这次读取的截止 seq。
  const page = await callRemote(host, 'session/events', { request }, rest)
  if (!page.ok) return page
  const records = page.value?.records ?? []
  const cursor = Number(page.value?.cursor)
  return {
    ok: true,
    throughSeq: Number.isFinite(cursor) ? cursor : throughSeq,
    hasMore: page.value?.hasMore === true,
    // 本页最早的 seq（无记录时为 null），客户端据此向上翻页
    firstSeq: records.reduce((min, record) => {
      const seq = Number(record?.event?.seq)
      if (!Number.isFinite(seq)) return min
      return min === null ? seq : Math.min(min, seq)
    }, null),
    records,
    values,
  }
}

/** 远端会话改名（`session/rename`）。 */
export async function renameRemoteSession(host, sessionId, title, options = {}) {
  return callRemote(host, 'session/rename', { request: { sessionId, title } }, options)
}

/**
 * 通用 RPC 转发（白名单由调用方把持，见 rpc.js）。
 * args 形状按端点而定：多数是 `{ request: {...} }`，模型目录（`models/catalog`）是 `{}`。
 */
export async function callRpc(host, endpoint, args, options = {}) {
  return callRemote(host, endpoint, args ?? {}, options)
}

/**
 * 向远端 Connection 的自定义命名通道发一条普通 RPC（不走 `/api`，也不走 mux）。
 *
 * 插件可以 `connection.rpc.handle(channel, handler)` 注册自己的通道
 * （例如时间线插件的 `/timeline`）：浏览器 POST `<channel>/<endpoint>`，正文是
 * `{ type: 'client-request', rpcId, method, payload }`，响应是
 * `{ type: 'server-response', rpcId, result }`。这条路由同样由宿主鉴权（cookie），
 * 所以和 `/api` 一样由宿主半带 cookie 转发；`result` 原样交回调用方（时间线客户端
 * 自己按 `result.ok` / `result.error` 处理）。
 *
 * @param {object} host 注册表里的 Host（`origin` + `cookie`）
 * @param {string} channel 通道名，形如 `/timeline`
 * @param {string} endpoint 通道方法名，如 `edit` / `locale`
 * @param {*} payload 原样放进信封的 `payload` 字段
 * @param {{ timeoutMs?: number, cookie?: string | null }} [options]
 * @returns {Promise<{ ok: true, result: object }
 *   | { ok: false, code: string, message: string }>}
 */
export async function callRemoteChannel(
  host,
  channel,
  endpoint,
  payload,
  { timeoutMs = 8000, cookie: cookieOverride = null } = {},
) {
  const rawCookie = cookieOverride ?? host?.cookie?.header
  const cookie = typeof rawCookie === 'string' ? rawCookie : rawCookie?.header ?? null
  if (!cookie) return { ok: false, code: CODE.AUTH_REQUIRED, message: '还没有 cookie' }
  const rpcId = randomUUID()
  await primeCa(host)
  let res
  try {
    res = await request(`${host.origin}${channel}/${endpoint}`, {
      method: 'POST',
      host,
      timeoutMs,
      headers: { 'content-type': 'application/json', accept: 'application/json', cookie },
      body: { type: 'client-request', rpcId, method: endpoint, payload },
    })
  } catch (error) {
    return { ok: false, code: error.code ?? CODE.UNREACHABLE, message: error.message }
  }
  if (res.status === 401) return { ok: false, code: CODE.AUTH_REQUIRED, message: 'cookie 已失效' }
  if (res.status === 403) {
    return { ok: false, code: CODE.INCOMPATIBLE, message: '远端拒绝请求：Host/Origin 不在信任列表内' }
  }
  if (res.status === 404) return { ok: false, code: CODE.INCOMPATIBLE, message: '远端没有该通道或插件未启用' }
  if (res.status === 415) return { ok: false, code: CODE.INCOMPATIBLE, message: '远端不接受该通道的请求格式' }
  if (res.status >= 400) return { ok: false, code: CODE.INCOMPATIBLE, message: `HTTP ${res.status}` }
  let parsed
  try {
    parsed = JSON.parse(res.body)
  } catch {
    return { ok: false, code: CODE.INCOMPATIBLE, message: '通道响应不是 JSON' }
  }
  if (parsed?.type !== 'server-response') {
    return { ok: false, code: CODE.INCOMPATIBLE, message: '通道响应缺少 server-response' }
  }
  if (parsed.rpcId !== rpcId) {
    return { ok: false, code: CODE.INCOMPATIBLE, message: '通道响应 rpcId 不匹配' }
  }
  const result = parsed.result
  if (result == null || typeof result !== 'object') {
    return { ok: false, code: CODE.INCOMPATIBLE, message: '通道响应缺少 result' }
  }
  return { ok: true, result }
}

/**
 * 发一条远端的**普通** `/api/...` 路由，原样带回状态与正文。
 *
 * 与 {@link callRemote} 的区别：那条走 RPC 信封（`POST /api/<ns>/<method>`），
 * 这条走 dsh 的普通路由（`/api/changes.summary` 之类，参数在 query 里）。
 * 路径白名单由调用方把持（见 lib/assets.js），这里只管带 cookie 发出去。
 *
 * @param {object} host 注册表里的 Host（`origin` + `cookie.header`）
 * @param {string} pathAndQuery 形如 `/api/changes.summary?sessionId=…&seq=…`
 * @param {{ timeoutMs?: number, cookie?: string | null, method?: string }} [options]
 *   `method` 默认 GET；白名单里的 `changes.open` 用 POST 触发打开动作。
 * @returns {Promise<{ ok: true, status: number, headers: object, body: string }
 *   | { ok: false, code: string, message: string }>}
 */
export async function readRemoteRoute(
  host,
  pathAndQuery,
  { timeoutMs = 8000, cookie: cookieOverride = null, method = 'GET' } = {},
) {
  const rawCookie = cookieOverride ?? host?.cookie?.header
  const cookie = typeof rawCookie === 'string' ? rawCookie : rawCookie?.header ?? null
  if (!cookie) return { ok: false, code: CODE.AUTH_REQUIRED, message: '还没有 cookie' }
  await primeCa(host)
  let res
  try {
    res = await request(`${host.origin}${pathAndQuery}`, {
      method,
      host,
      timeoutMs,
      headers: { cookie, accept: 'application/json' },
    })
  } catch (error) {
    return { ok: false, code: error.code ?? CODE.UNREACHABLE, message: error.message }
  }
  if (res.status === 401) return { ok: false, code: CODE.AUTH_REQUIRED, message: 'cookie 已失效' }
  if (res.status === 403) {
    return { ok: false, code: CODE.INCOMPATIBLE, message: '远端拒绝请求：Host/Origin 不在信任列表内' }
  }
  // 404/409 这类是远端自己的回答，原样交回去（卡片据此「没有摘要」而不是报错）。
  return { ok: true, status: res.status, headers: res.headers, body: res.body }
}

/**
 * 解析 `multipart/form-data`（只覆盖网关的二进制结果载体）。
 *
 * 网关把 `Uint8Array` 从 JSON 里摘出来放进独立 part（`dsh-client-connection/lib/index.js`
 * 的 `fullResponse`：`metadata` + `bytes-N`），这里按 boundary 切开，
 * 返回 `{ name, body }` 列表，供调用方按 `attachments[].part` 取字节。
 *
 * @param {Buffer} buffer 完整响应体。
 * @param {string} boundary boundary 值（不含前缀 `--`）。
 * @returns {Array<{ name: string, body: Buffer }>}
 */
export function parseMultipart(buffer, boundary) {
  const parts = []
  if (!Buffer.isBuffer(buffer) || typeof boundary !== 'string' || !boundary) return parts
  const delimiter = Buffer.from(`--${boundary}`)
  let index = buffer.indexOf(delimiter)
  while (index !== -1) {
    let cursor = index + delimiter.length
    if (buffer[cursor] === 0x2d && buffer[cursor + 1] === 0x2d) break // 结束标记 --boundary--
    if (buffer[cursor] === 0x0d && buffer[cursor + 1] === 0x0a) cursor += 2
    const next = buffer.indexOf(delimiter, cursor)
    if (next === -1) break
    let end = next
    if (end >= 2 && buffer[end - 2] === 0x0d && buffer[end - 1] === 0x0a) end -= 2
    const part = buffer.subarray(cursor, end)
    const split = part.indexOf('\r\n\r\n')
    if (split !== -1) {
      const headers = part.subarray(0, split).toString('utf8')
      parts.push({
        name: /name="([^"]*)"/.exec(headers)?.[1] ?? '',
        body: part.subarray(split + 4),
      })
    }
    index = next
  }
  return parts
}

/**
 * 调一个结果是二进制附件的 Remote 端点（`workspaceFiles/readBytes` 等）。
 *
 * 与 `callRemote` 的区别：响应是 `multipart/form-data`，字节在独立 part 里；
 * 返回的 `value` 仍带占位（`data: null`），`attachments` 给出 `{ path, bytes }`，
 * 由调用方决定怎么送回浏览器（本插件转 base64）。
 */
export async function callRemoteBinary(host, endpoint, args = {}, { timeoutMs = 8000, signal } = {}) {
  const cookie = host?.cookie?.header
  if (!cookie) return { ok: false, code: CODE.AUTH_REQUIRED, message: '还没有 cookie' }
  await primeCa(host)
  const body = buildEnvelope(endpoint, args)
  let res
  try {
    res = await request(`${host.origin}/api/${endpoint}`, {
      method: 'POST',
      host,
      timeoutMs,
      raw: true,
      headers: { 'content-type': 'application/json', cookie },
      body,
      ...(signal ? { signal } : {}),
    })
  } catch (error) {
    return { ok: false, code: error.code ?? CODE.UNREACHABLE, message: error.message }
  }
  if (res.status === 401) return { ok: false, code: CODE.AUTH_REQUIRED, message: 'cookie 已失效' }
  if (res.status === 403) return { ok: false, code: CODE.INCOMPATIBLE, message: '远端拒绝请求：Host/Origin 不在信任列表内' }
  if (res.status === 404) return { ok: false, code: CODE.NOT_DSH, message: '远端没有该端点' }
  if (res.status >= 400) return { ok: false, code: CODE.INCOMPATIBLE, message: `HTTP ${res.status}` }
  const type = String(res.headers['content-type'] ?? '')
  const match = /boundary=(?:"([^"]+)"|([^;]+))/i.exec(type)
  const boundary = match?.[1] ?? match?.[2]?.trim()
  if (!boundary) return { ok: false, code: CODE.NOT_DSH, message: '二进制端点没有返回 multipart' }
  const parts = parseMultipart(res.body, boundary)
  const metadata = parts.find((part) => part.name === 'metadata')
  if (!metadata) return { ok: false, code: CODE.INCOMPATIBLE, message: 'multipart 缺少 metadata' }
  let parsed
  try {
    parsed = JSON.parse(metadata.body.toString('utf8'))
  } catch {
    return { ok: false, code: CODE.NOT_DSH, message: 'multipart metadata 不是 JSON' }
  }
  const result = parsed?.result
  if (result == null || typeof result !== 'object') return { ok: false, code: CODE.INCOMPATIBLE, message: '响应缺少 result' }
  if (result.ok !== true) return errorFromGateway(result)
  const attachments = []
  for (const attachment of Array.isArray(parsed.attachments) ? parsed.attachments : []) {
    if (!Array.isArray(attachment?.path) || typeof attachment.part !== 'string') continue
    const part = parts.find((item) => item.name === attachment.part)
    if (!part) continue
    attachments.push({ path: attachment.path.map(String), bytes: part.body })
  }
  return { ok: true, value: result.value, attachments }
}

/**
 * 页面探测：确认「是 dsh」。401 是 dsh 的登录门，不是故障。
 * 端口上响应了 HTTP 但对端不像 dsh 时归为 PORT_IN_USE：插件只能从网络层观察，
 * 无法区分「其他服务占着端口」和「dsh 自身初始化失败」，对用户而言都是端口被占用。
 * 返回 `{ ok, needsAuth }`；网络/TLS 错误抛给调用方归类。
 */
export async function probePage(host, { timeoutMs = 8000 } = {}) {
  await primeCa(host)
  const res = await request(`${host.origin}/`, { host, timeoutMs })
  const body = res.body.slice(0, 400)
  // 首页/登录页首屏 400 字节内可命中 `--dsw-*` token 或其他 dsh 标记。
  const looksDsh = /dsh web authentication required|deepseek-harness|dsh-device-pairing|--dsw-|\bdsh\b/i.test(body)
  if (res.status === 401 || res.status === 403) {
    return looksDsh
      ? { ok: true, needsAuth: true }
      : { ok: false, code: CODE.PORT_IN_USE, message: `端口被占用：HTTP ${res.status} 响应不像 dsh` }
  }
  if (res.status === 0 || res.status >= 500) {
    return { ok: false, code: CODE.UNREACHABLE, message: `HTTP ${res.status}` }
  }
  if (!looksDsh) {
    return { ok: false, code: CODE.PORT_IN_USE, message: `端口被占用：HTTP ${res.status} 响应不像 dsh` }
  }
  return { ok: true, needsAuth: false }
}

/** 释放 keep-alive 连接（插件卸载时调用）。 */
export function disposeAgents() {
  for (const agent of agentCache.values()) agent.destroy()
  agentCache.clear()
  caCache.clear()
}
