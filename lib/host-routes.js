/** 宿主 HTTP 业务路由：捕获请求代际，跨异步边界后重新确认访问权。 */
import { CODE, failure } from './codes.js'
import { LOCAL_HOST_ID, parseVirtualId } from './identity.js'
import { isAllowedRpc, isPlainArgs } from './rpc.js'
import { callTimeline, validateTimelineCall } from './timeline.js'
import { markRemoteReading } from './reading.js'
import {
  callRemoteBinary, callRpc, clampLimit, exchangeCookie, readRawPage, readRemoteRoute, renameRemoteSession,
} from './remote.js'

// RPC 图片和时间线导入可超过普通 JSON 的 1 MiB 上限。
const MAX_RPC_BODY = 32 * 1024 * 1024
// 上传、启动 turn 与 /compact 等长操作需要单独的超时预算。
const SLOW_RPC = new Set(['session/prompt', 'fileUploads/upload', 'commands/execute'])
const SLOW_RPC_TIMEOUT_MS = 60000

/** 裸地址原样保留；联邦地址严格校验所属主机及种类，拒绝嵌套前缀。 */
export function wireId(hostId, value, kind = 'sess') {
  if (typeof value !== 'string' || !value.startsWith('multihost:')) return value
  const address = parseVirtualId(value)
  if (!address || address.kind !== kind || address.hostId !== hostId || address.rawId.startsWith('multihost:')) return null
  return address.rawId
}

// 只处理约定的寻址层，不递归进入消息、工具参数、附件、时间线内容。
function rpcAddress(id, args) {
  if (!args) return args
  const wire = { ...args }
  const layers = [wire]
  for (const key of ['request', 'address']) {
    if (args[key] && isPlainArgs(args[key])) layers.push(wire[key] = { ...args[key] })
  }
  if (wire.request?.address && isPlainArgs(wire.request.address)) {
    layers.push(wire.request.address = { ...wire.request.address })
  }
  for (const layer of layers) {
    for (const key of ['sessionId', 'parentSessionId', 'childSessionId', 'beforeSessionId', 'agentId', 'workspaceFileScopeId', 'workspaceId', 'beforeWorkspaceId']) {
      if (typeof layer[key] !== 'string') continue
      const raw = wireId(id, layer[key], key === 'workspaceId' || key === 'beforeWorkspaceId' ? 'ws' : 'sess')
      if (raw === null) return null
      layer[key] = raw
    }
  }
  return wire
}

export function createHostRoutes({ peers, config, catalog, readBody, sendJson, sendAsset,
  call = callRpc, exchange = exchangeCookie, readAsset = readRemoteRoute }) {
  const timeoutMs = config.requestTimeoutMs
  const badRequest = (res, message) => sendJson(res, 400, failure(CODE.BAD_REQUEST, message))
  const stale = (res) => sendJson(res, 409, failure(CODE.DENIED, 'Host 配置已变化'))
  const unauthorized = (res) => sendJson(res, 401, failure(CODE.AUTH_REQUIRED, '还没有 cookie，先探活一次'))
  const failed = (res, result, extra) => sendJson(res, result.code === CODE.AUTH_REQUIRED ? 401 : 502,
    failure(result.code, result.message, extra))

  // generation 在读请求体前捕获，避免旧请求在同地址重新登记时改发给新主机。
  function withHost(res, id, generation, run) {
    if (!generation) return sendJson(res, 404, failure(CODE.BAD_REQUEST, 'Host 不存在'))
    const current = () => peers.captureGeneration(id) === generation
    const host = peers.getEnabledHost(id)
    if (!host || !current()) return stale(res)
    return run({ host, generation, current })
  }

  // 仅资产与时间线在宿主侧换 Cookie；通用 RPC 的重试由客户端负责，避免重复写。
  async function withAuthRetry(res, context, call, respond) {
    const { host, generation, current } = context
    let result = await call()
    if (!current()) return stale(res)
    if (!result.ok && result.code === CODE.AUTH_REQUIRED) {
      const exchanged = await exchange(host, { timeoutMs })
      if (!current()) return stale(res)
      if (exchanged.ok) {
        if (!peers.setHostCookie(host.id, exchanged.cookie, generation)) return stale(res)
        result = await call()
        if (!current()) return stale(res)
      }
    }
    return result.ok ? respond(result) : failed(res, result)
  }

  function asset(res, id, path, method) {
    const target = new URL(path, 'http://127.0.0.1')
    const ids = target.searchParams.getAll('sessionId')
    const raw = wireId(id, ids[0])
    if (ids.length > 1 || raw === null) return badRequest(res, 'sessionId 不属于该 Host')
    if (raw !== ids[0]) {
      target.searchParams.set('sessionId', raw)
      path = `${target.pathname}${target.search}`
    }
    return withHost(res, id, peers.captureGeneration(id), context => withAuthRetry(res, context,
      () => readAsset(context.host, path, { timeoutMs, method }), result => sendAsset(res, result)))
  }

  function session(res, params) {
    const id = params.get('hostId')
    const sessionId = wireId(id, params.get('id'))
    if (!id || !sessionId) return badRequest(res, 'hostId 与 id 必填')
    if (id === LOCAL_HOST_ID) return badRequest(res, '本地会话不走该路由')
    const limit = clampLimit(params.get('limit'))
    const before = Number(params.get('before'))
    const beforeSeq = Number.isFinite(before) && before > 0 ? before : undefined
    const parent = wireId(id, params.get('parent') ?? '')
    if (parent === null) return badRequest(res, 'parent 不属于该 Host')
    const address = parent
      ? { kind: 'subagent', parentSessionId: parent, childSessionId: sessionId, mode: params.get('mode') || 'unknown' }
      : undefined
    return withHost(res, id, peers.captureGeneration(id), async ({ host, current }) => {
      if (!host.cookie?.header) return unauthorized(res)
      const page = await readRawPage(host, sessionId, limit, { beforeSeq, address, timeoutMs })
      if (!current()) return stale(res)
      if (!page.ok) return failed(res, page)
      return sendJson(res, 200, {
        ok: true, hostId: id, sessionId, throughSeq: page.throughSeq, hasMore: page.hasMore,
        firstSeq: page.firstSeq, records: page.records, values: page.values ?? null,
      })
    })
  }

  async function rpc(res, { host, generation, current }, endpoint, args, signal) {
    if (signal?.aborted) return
    if (!host.cookie?.header) return unauthorized(res)
    const binary = endpoint === 'workspaceFiles/readBytes'
    let result
    if (endpoint === 'models/catalog') result = await catalog.read(host, { timeoutMs, signal })
    else if (binary) result = await callRemoteBinary(host, endpoint, args, { timeoutMs, signal })
    else result = await call(host, endpoint, args, {
      timeoutMs: SLOW_RPC.has(endpoint) ? SLOW_RPC_TIMEOUT_MS : timeoutMs,
      signal,
    })
    if (signal?.aborted) return
    if (!current()) return stale(res)
    if (!result.ok) {
      // 保留官方批量归档等业务错误的结构化信息。
      const extra = {}
      if (result.remoteCode) extra.remoteCode = result.remoteCode
      if (result.details !== undefined) extra.details = result.details
      return failed(res, result, extra)
    }
    if (binary) {
      const attachments = (result.attachments ?? []).map(item => ({ path: item.path, base64: item.bytes.toString('base64') }))
      return sendJson(res, 200, { ok: true, value: result.value, attachments })
    }
    peers.applyLocalEcho(host.id, endpoint, args, result.value, generation)
    return sendJson(res, 200, { ok: true, value: result.value })
  }

  async function post(req, res, [id, action, encodedId, operation]) {
    if (req.method !== 'POST') return sendJson(res, 405, failure(CODE.DENIED, 'method-not-allowed'))
    const generation = peers.captureGeneration(id)
    if (action === 'rpc') {
      const body = await readBody(req, MAX_RPC_BODY)
      const endpoint = String(body?.endpoint ?? '')
      if (!isAllowedRpc(endpoint)) return badRequest(res, `端点不在白名单：${endpoint}`)
      if (!isPlainArgs(body?.args)) return badRequest(res, 'args 必须是普通对象')
      const args = rpcAddress(id, body.args)
      if (args === null) return badRequest(res, '地址不属于该 Host')
      const controller = new AbortController()
      if (res?.destroyed) controller.abort()
      const onClose = () => {
        if (!res?.writableEnded) controller.abort()
      }
      if (res && typeof res.on === 'function') res.on('close', onClose)
      try {
        return await withHost(res, id, generation, context => rpc(res, context, endpoint, args, controller.signal))
      } finally {
        if (res && typeof res.off === 'function') res.off('close', onClose)
      }
    }
    if (action === 'timeline') {
      const body = await readBody(req, MAX_RPC_BODY)
      const method = body?.method
      const payload = method === 'edit' && body?.payload && isPlainArgs(body.payload)
        ? { ...body.payload, sessionId: wireId(id, body.payload.sessionId) } : body?.payload
      const invalid = validateTimelineCall(method, payload)
      if (invalid) return badRequest(res, invalid)
      return withHost(res, id, generation, context => {
        const { host } = context
        if (method === 'edit' && !peers.hasSession(id, payload.sessionId)) return badRequest(res, 'sessionId 不属于该 Host')
        if (!host.cookie?.header) return unauthorized(res)
        return withAuthRetry(res, context, () => callTimeline(host, method, payload, { timeoutMs }),
          outcome => sendJson(res, 200, { ok: true, result: outcome.result }))
      })
    }
    if (action !== 'sessions' || !encodedId || !['rename', 'reading'].includes(operation)) {
      return sendJson(res, 404, failure(CODE.BAD_REQUEST, '未知操作'))
    }
    const sessionId = wireId(id, decodeURIComponent(encodedId))
    if (!sessionId) return badRequest(res, 'sessionId 不属于该 Host')
    const body = await readBody(req, operation === 'reading' ? 4096 : undefined)
    return withHost(res, id, generation, async ({ host, current }) => {
      if (operation === 'rename') {
        if (!host.cookie?.header) return unauthorized(res)
        const title = String(body?.title ?? '').trim()
        if (!title) return badRequest(res, 'title 不能为空')
        const result = await renameRemoteSession(host, sessionId, title, { timeoutMs })
        if (!current()) return stale(res)
        if (!result.ok) return failed(res, result)
        peers.applyLocalEcho(id, 'session/rename', { request: { sessionId, title } }, result.value, generation)
        return sendJson(res, 200, { ok: true })
      }
      const type = body?.action?.type
      if (!['unread', 'read', 'acknowledge'].includes(type)) return badRequest(res, 'action.type 不合法')
      const throughTurn = Number(body.action.throughTurn)
      const outcome = await markRemoteReading({
        host, sessionId, timeoutMs, call,
        action: { type, ...(Number.isFinite(throughTurn) ? { throughTurn } : {}) },
        mark: (hostId, rawId, next) => peers.markReading(hostId, rawId, next, generation),
      })
      if (!current()) return stale(res)
      return sendJson(res, outcome.status, outcome.body)
    })
  }

  return { asset, session, post }
}
