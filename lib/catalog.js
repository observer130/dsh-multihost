/**
 * 远端模型目录端点的读取与缓存。
 *
 * 优先读 `models/catalog`；缺端点时回退 `session/modelCatalog`（代理或路由
 * 未更新的远端）。探到一次就按 Host 记住，下次直接走命中的端点，避免每次
 * 404 都在浏览器控制台留痕。
 */

import { CODE } from './codes.js'
import { callRpc } from './remote.js'

export const CATALOG_ENDPOINT = 'models/catalog'
export const LEGACY_CATALOG_ENDPOINT = 'session/modelCatalog'

/**
 * 端点缺失有两种表现：HTTP 404（NOT_DSH），或网关信封里的 unknown-method
 * （归为 INCOMPATIBLE，但 `remoteCode` 保留原值）。只有这两种才值得换端点
 * 重试；网络错误/认证失败换名字也救不了。
 */
function endpointMissing(result) {
  if (result?.code === CODE.NOT_DSH) return true
  return result?.remoteCode === 'gateway/unknown-method' || result?.remoteCode === 'gateway/not-found'
}

/**
 * @param {object} [options]
 * @param {Map<string, string>} [options.cache] hostId → 端点名。
 * @param {(host: object, endpoint: string, args: object, options: object) => Promise<object>} [options.call]
 *   默认 callRpc；单测可注入。
 */
export function createCatalogReader({ cache = new Map(), call = callRpc } = {}) {
  /**
   * @param {{id: string}} host 已登记 Host。
   * @param {{timeoutMs?: number, signal?: AbortSignal}} [options]
   * @returns {Promise<{ok: boolean, value?: any, code?: string, message?: string}>}
   */
  async function read(host, { timeoutMs = 8000, signal } = {}) {
    const preferred = cache.get(host.id) ?? CATALOG_ENDPOINT
    const options = { timeoutMs, ...(signal ? { signal } : {}) }
    const first = await call(host, preferred, {}, options)
    if (first.ok) {
      cache.set(host.id, preferred)
      return first
    }
    if (!endpointMissing(first)) return first
    if (signal?.aborted) return first
    const fallback = preferred === CATALOG_ENDPOINT ? LEGACY_CATALOG_ENDPOINT : CATALOG_ENDPOINT
    const second = await call(host, fallback, {}, options)
    if (second.ok) cache.set(host.id, fallback)
    return second
  }

  return {
    read,
    /** Host 被删除后忘掉缓存：重新添加时重新探测。 */
    forget(hostId) {
      cache.delete(hostId)
    },
    clear() {
      cache.clear()
    },
  }
}
