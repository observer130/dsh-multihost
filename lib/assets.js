/**
 * 远端会话级的普通 HTTP 路由白名单。
 *
 * 官方 `@deepseek-ai/dsh-client-ui-deliverables` 不用 RPC，而是用普通 `fetch`
 * 读写按会话寻址的三条路由：
 *
 *   GET  /api/changes.summary?sessionId=<id>&seq=<n>          本轮改动摘要
 *   GET  /api/changes.diff?sessionId=<id>&seq=<n>&index=<n>   单个文件的对比
 *   POST /api/changes.open?sessionId=<id>&seq=<n>&index=<n>   在 Host 桌面上打开该文件
 *        （同一条路由的 GET 返回 Host 注册的打开应用列表）
 *
 * 摘要与对比只存在**记录它的那个 Host 进程**里（`ctx.workspaceChanges`），
 * 所以联邦视图里看远端会话时，本机这两条路由必然 404，官方「已编辑 N 个文件」
 * 卡片于是完全不出现。`connection.fetch.register` 对同一路径会抛
 * `already registered`（见 lib/index.js 的 asset 路由注释），插件没法覆盖它们，
 * 只能由宿主半按 Host 转发。
 *
 * `changes.open` 是用户在改动卡片上亲手点「打开」才发生的动作，效果留在
 * 所属 Host（与终端、任务终止同属用户显式触发的跨机动作）；转发面仍然只有
 * 这张表，不接受任意路径。
 */

const ASSET_METHODS = Object.freeze({
  '/api/changes.summary': ['GET'],
  '/api/changes.diff': ['GET'],
  '/api/changes.open': ['GET', 'POST'],
  '/api/present.open': ['GET', 'POST'],
})

export const ASSET_PATHS = new Set(Object.keys(ASSET_METHODS))

/**
 * 该 pathname 允许的 HTTP 方法；白名单之外返回空数组。
 *
 * 白名单里只有 `changes.open` 注册了 POST（用户亲手点「打开」的动作），
 * 摘要与对比是只读 GET。转发面按每条路由实际注册的方法逐一限制，
 * 不因为三条路由共用一个入口就都放行 POST。
 *
 * @param {string} pathname
 * @returns {string[]}
 */
export function assetMethods(pathname) {
  return ASSET_METHODS[pathname] ?? []
}

// 浏览器给的 path 是 pathname + search，正常不到 200 字符；留足余量挡住垃圾输入。
const MAX_TARGET_LENGTH = 2048
const PROBE_ORIGIN = 'http://multihost.invalid'

/**
 * 校验客户端给的 `?path=`。
 *
 * 只接受「本站内的 pathname + search」：绝对 URL、协议相对地址、别的 origin、
 * 白名单之外的路径、带 hash 的都拒。返回值直接拼到 `host.origin` 后面用。
 *
 * @param {unknown} raw
 * @returns {{ ok: true, value: string } | { ok: false, reason: string }}
 */
export function readAssetTarget(raw) {
  if (typeof raw !== 'string' || raw === '' || raw.length > MAX_TARGET_LENGTH) {
    return { ok: false, reason: 'bad-path' }
  }
  // 显式挡掉协议相对与绝对地址：`new URL` 会把它们解析成别的 origin，
  // 下面虽然也会拒，但先拒一步读起来更清楚。
  if (!raw.startsWith('/') || raw.startsWith('//')) return { ok: false, reason: 'bad-path' }
  let url
  try {
    url = new URL(raw, PROBE_ORIGIN)
  } catch {
    return { ok: false, reason: 'bad-path' }
  }
  if (url.origin !== PROBE_ORIGIN) return { ok: false, reason: 'bad-path' }
  if (url.hash !== '') return { ok: false, reason: 'bad-path' }
  if (!ASSET_PATHS.has(url.pathname)) return { ok: false, reason: 'path-not-allowed' }
  return { ok: true, value: `${url.pathname}${url.search}` }
}
