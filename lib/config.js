/**
 * 持久化：Host 注册表与快照缓存。
 *
 * 令牌和 cookie 只出现在注册表里，权限 0600；对外一律走 `publicHost()`，
 * 那里没有这两个字段。
 */

import { randomUUID } from 'node:crypto'
import { promises as fs } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'

const REGISTRY_FILE = 'dsh-multihost.json'
const CACHE_FILE = 'dsh-multihost-cache.json'
// 更名前的文件名：只读回退用，不删也不写。
const LEGACY_REGISTRY_FILE = 'dsh-peerbar.json'
const LEGACY_CACHE_FILE = 'dsh-peerbar-cache.json'
const CACHE_VERSION = 1

function dshHome() {
  return process.env.DSH_HOME || join(homedir(), '.dsh')
}

export function registryPath() {
  return join(dshHome(), REGISTRY_FILE)
}

function cachePath() {
  return join(dshHome(), CACHE_FILE)
}

function legacyPath(name) {
  return join(dshHome(), name)
}

/** 读 JSON；文件不存在返回 null，内容坏返回 null（调用方保留旧值，不覆盖）。 */
async function readJson(file) {
  let text
  try {
    text = await fs.readFile(file, 'utf8')
  } catch (error) {
    if (error?.code === 'ENOENT') return null
    throw error
  }
  try {
    return JSON.parse(text)
  } catch {
    return null
  }
}

const writes = new Map()

/** 入队时冻结内容，同一路径按提交顺序替换；不同路径互不阻塞。 */
async function writeJsonAtomic(file, data) {
  const text = `${JSON.stringify(data, null, 2)}\n`
  const previous = writes.get(file) ?? Promise.resolve()
  const pending = previous.catch(() => {}).then(() => replaceFile(file, text))
  writes.set(file, pending)
  try {
    await pending
  } finally {
    if (writes.get(file) === pending) writes.delete(file)
  }
}

async function replaceFile(file, text) {
  await fs.mkdir(dirname(file), { recursive: true, mode: 0o700 })
  const tmp = `${file}.${randomUUID()}.tmp`
  try {
    await fs.writeFile(tmp, text, { mode: 0o600, flag: 'wx' })
    await fs.rename(tmp, file)
  } catch (error) {
    if (error?.code !== 'EEXIST') await fs.rm(tmp, { force: true }).catch(() => {})
    throw error
  }
  await fs.chmod(file, 0o600).catch(() => {})
}

function pickString(value, fallback = '') {
  return typeof value === 'string' ? value : fallback
}

function pickBoolean(value, fallback = false) {
  return typeof value === 'boolean' ? value : fallback
}

/** 校验并补全一条 Host 记录；origin 缺失或为空时返回 null（坏记录直接丢）。 */
function normalizeHost(raw, index = 0) {
  if (raw == null || typeof raw !== 'object') return null
  const origin = pickString(raw.origin).trim()
  if (!origin) return null
  const id = /^h_[0-9a-f]{8}$/.test(pickString(raw.id)) ? raw.id : ''
  const cookie = raw.cookie != null && typeof raw.cookie === 'object' ? raw.cookie : null
  return {
    id: id || null, // 由调用方按 origin 补
    name: pickString(raw.name).trim() || origin,
    origin,
    order: Number.isFinite(raw.order) ? Number(raw.order) : index,
    enabled: pickBoolean(raw.enabled, true),
    tls: {
      allowSelfSigned: pickBoolean(raw.tls?.allowSelfSigned, false),
      caFile: pickString(raw.tls?.caFile) || null,
    },
    token: pickString(raw.token) || '',
    cookie:
      cookie && typeof cookie.header === 'string' && cookie.header
        ? { header: cookie.header, savedAt: Number(cookie.savedAt) || 0 }
        : null,
  }
}

/** 注册表整体归一化；`version` 留着给后续迁移用。 */
function normalizeRegistry(raw) {
  const hosts = Array.isArray(raw?.hosts) ? raw.hosts.map(normalizeHost).filter(Boolean) : []
  return {
    version: Number(raw?.version) || 1,
    hosts,
  }
}

/** 对外可见的 Host：只有布尔位，没有令牌与 cookie 明文。 */
export function publicHost(host) {
  return {
    hostId: host.id,
    name: host.name,
    origin: host.origin,
    order: host.order,
    enabled: host.enabled,
    allowSelfSigned: host.tls?.allowSelfSigned === true,
    hasToken: Boolean(host.token),
    hasCookie: Boolean(host.cookie?.header),
  }
}

export async function readRegistry() {
  let file = registryPath()
  let text
  try {
    text = await fs.readFile(file, 'utf8')
  } catch (error) {
    if (error?.code !== 'ENOENT') throw error
    // 新文件不存在时回退读旧文件名；写盘只写新文件，旧文件留给用户自行清理。
    file = legacyPath(LEGACY_REGISTRY_FILE)
    try {
      text = await fs.readFile(file, 'utf8')
    } catch (inner) {
      if (inner?.code === 'ENOENT') return normalizeRegistry(null)
      throw inner
    }
  }
  let raw
  try {
    raw = JSON.parse(text)
  } catch {
    // 不能把坏文件当「空注册表」再接一次 addHost 覆盖掉：先改名备份，
    // 让用户还能手工找回 Host/令牌；这一轮按空表启动并打一条 warn。
    const backup = `${file}.corrupt-${Date.now()}`
    let backedUp = false
    try {
      await fs.rename(file, backup)
      backedUp = true
    } catch {
      /* 备份失败也不要阻塞启动 */
    }
    return {
      ...normalizeRegistry(null),
      corrupt: true,
      corruptBackup: backedUp ? backup : null,
    }
  }
  return normalizeRegistry(raw)
}

export async function writeRegistry(registry) {
  await writeJsonAtomic(registryPath(), {
    version: registry.version || 1,
    hosts: registry.hosts,
  })
}

/** 缓存：只存摘要，不存正文。 */
function emptyCache() {
  return { version: CACHE_VERSION, savedAt: 0, hosts: {} }
}

export async function readCache() {
  const raw = (await readJson(cachePath())) ?? (await readJson(legacyPath(LEGACY_CACHE_FILE)))
  if (raw == null || typeof raw !== 'object') return emptyCache()
  return {
    version: Number(raw.version) || CACHE_VERSION,
    savedAt: Number(raw.savedAt) || 0,
    hosts: raw.hosts != null && typeof raw.hosts === 'object' ? raw.hosts : {},
  }
}

export async function writeCache(cache) {
  await writeJsonAtomic(cachePath(), {
    version: CACHE_VERSION,
    savedAt: Date.now(),
    hosts: cache.hosts ?? {},
  })
}

/** 缓存条目是否还能用（默认 24h）。 */
export function isCacheFresh(entry, ttlMs = 24 * 60 * 60 * 1000) {
  const fetchedAt = Number(entry?.fetchedAt) || 0
  return fetchedAt > 0 && Date.now() - fetchedAt <= ttlMs
}
