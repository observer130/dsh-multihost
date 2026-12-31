/**
 * 在 Node 里加载客户端半 bundle 的测试辅助模块。
 *
 * 客户端半由 `lib/client.js`（入口）和同目录的 `lib/client.*.js`（chunk）组成：
 * 每个文件顶层只调用 `window.__ModuleLoader__.load({ id, chunk?, deps?, factory })`。
 * 这里按浏览器 loader 的语义在经典脚本作用域里执行它们：先求值所有 chunk 文件，
 * 再求值入口；chunk 工厂只在 `require('./client.x.js')` / `require.async(...)`
 * 真正请求时执行一次，未使用的注册不会提前运行。
 *
 * 默认 `loadClientModule()` 加载仓库的 `lib/client.js` 并返回 `__multihostTest`；
 * 传入 `{ entry, packageId, exposeTestApi: false }` 可加载临时目录里的合成 fixture。
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import vm from 'node:vm'
import { fileURLToPath } from 'node:url'

const DEFAULT_PACKAGE_ID = 'dsh-multihost'
const DEFAULT_ENTRY = fileURLToPath(new URL('../../lib/client.js', import.meta.url))
const CHUNK_FILE_PATTERN = /^client\.[A-Za-z0-9][A-Za-z0-9._-]*\.js$/
const CHUNK_SPECIFIER_PATTERN = /^\.\/client\.[A-Za-z0-9][A-Za-z0-9._-]*\.js$/

// 多个测试文件会并行跑；它们都要临时改 globalThis.window/console。
// 用一条串行链保证同一时刻只有一个文件在执行 chunk/入口 factory。
let loadChain = Promise.resolve()

export function loadClientModule(options = {}) {
  const run = loadChain.then(
    () => loadOnce(options),
    () => loadOnce(options),
  )
  loadChain = run.then(
    () => undefined,
    () => undefined,
  )
  return run
}

function loaderError(message) {
  return new Error(`[client-modules] ${message}`)
}

function describeError(error) {
  if (error instanceof Error) return `${error.name}: ${error.message}`
  return String(error)
}

function normalizeDeps(rawDeps, subject) {
  if (rawDeps === undefined) return []
  if (!Array.isArray(rawDeps)) {
    throw loaderError(`invalid deps of ${subject}: expected an array of ./client.*.js specifiers`)
  }
  const deps = []
  for (const specifier of rawDeps) {
    if (typeof specifier !== 'string' || !CHUNK_SPECIFIER_PATTERN.test(specifier)) {
      throw loaderError(`invalid chunk dependency ${JSON.stringify(specifier)} of ${subject}`)
    }
    const chunk = specifier.slice(2)
    if (!deps.includes(chunk)) deps.push(chunk)
  }
  return deps
}

function createBaselineModules() {
  const react = {
    Fragment: {},
    createElement() {},
    cloneElement() {},
    createContext(defaultValue) {
      const context = { _currentValue: defaultValue, defaultValue }
      context.Provider = context
      context.Consumer = context
      return context
    },
    forwardRef(render) { return render },
    memo(component) { return component },
    isValidElement(value) { return Boolean(value && typeof value === 'object' && 'type' in value) },
    useCallback(fn) { return fn },
    useContext(context) { return context?._currentValue ?? context?.defaultValue },
    useEffect() {},
    useLayoutEffect() {},
    useMemo(factory) { return typeof factory === 'function' ? factory() : undefined },
    useReducer(reducer, initialArg, init) {
      return [typeof init === 'function' ? init(initialArg) : initialArg, () => {}]
    },
    useRef(initial) { return { current: initial } },
    useState(initial) { return [typeof initial === 'function' ? initial() : initial, () => {}] },
    Children: {
      map: (children) => children,
      toArray: (children) => (children == null ? [] : [].concat(children)),
    },
  }
  const jsx = (type, props) => ({ type, props })
  const reactDom = {
    createPortal(children) { return children },
    findDOMNode() { return null },
    flushSync(callback) { return typeof callback === 'function' ? callback() : undefined },
    hydrate() {},
    render() {},
    unmountComponentAtNode() {},
  }
  const reactDomClient = {
    createRoot() { return { render() {}, unmount() {} } },
    hydrateRoot() { return { render() {}, unmount() {} } },
  }
  const primitives = new Proxy({}, {
    get(target, property) {
      if (typeof property !== 'string' || property === 'then' || property === '__esModule') return undefined
      if (!(property in target)) {
        target[property] = function ClientPrimitivesStub() { return null }
      }
      return target[property]
    },
  })
  return {
    react,
    'react/jsx-runtime': { Fragment: react.Fragment, jsx, jsxs: jsx, jsxDEV: jsx },
    'react-dom': reactDom,
    'react-dom/client': reactDomClient,
    '@deepseek-ai/dsh-client-ui-primitives': primitives,
  }
}

async function loadOnce(options) {
  const rawEntry = options.entry ?? DEFAULT_ENTRY
  const entryPath = path.resolve(rawEntry instanceof URL ? fileURLToPath(rawEntry) : rawEntry)
  const packageId = options.packageId ?? DEFAULT_PACKAGE_ID
  const exposeTestApi = options.exposeTestApi ?? options.entry === undefined
  const baselineModules = { ...createBaselineModules(), ...(options.baseline ?? options.modules ?? {}) }
  const directory = path.dirname(entryPath)

  const entries = new Map()
  const chunkTables = new Map()
  const chunkErrors = new Map()
  const loadCache = new Map()
  const materializing = new Set()
  let currentFile = null
  let currentPlacement = null
  let fileRegistrations = []

  const chunkKey = (id, chunk) => `${id}/${chunk}`

  function recordChunkError(id, chunk, error) {
    const key = chunkKey(id, chunk)
    if (!chunkErrors.has(key)) chunkErrors.set(key, error)
  }

  function register(input) {
    if (!input || typeof input !== 'object') {
      throw loaderError('__ModuleLoader__.load expects an object')
    }
    const { id, chunk, deps, factory } = input
    if (typeof id !== 'string' || id.length === 0) {
      throw loaderError('load(...) id must be a non-empty string')
    }
    if (id !== packageId) {
      throw loaderError(
        `load(...) id ${JSON.stringify(id)} does not match expected package ${JSON.stringify(packageId)}`,
      )
    }
    if (typeof factory !== 'function') {
      throw loaderError(`load(...) for ${JSON.stringify(id)} requires a factory function`)
    }
    if (chunk !== undefined && (typeof chunk !== 'string' || !CHUNK_FILE_PATTERN.test(chunk))) {
      throw loaderError(`invalid package-local chunk ${JSON.stringify(chunk)} for ${JSON.stringify(id)}`)
    }
    const name = chunk === undefined ? id : chunkKey(id, chunk)
    const normalizedDeps = normalizeDeps(deps, JSON.stringify(name))

    if (chunk === undefined) {
      if (currentPlacement === 'chunk-file') {
        throw loaderError(`chunk script ${path.basename(currentFile)} may only register chunks`)
      }
      if (entries.has(id)) {
        throw loaderError(`duplicate factory registration for "${id}" (bundle executed twice without invalidate?)`)
      }
      entries.set(id, { id, chunk: undefined, name: id, deps: normalizedDeps, factory, sourceFile: currentFile })
      fileRegistrations.push({ id, chunk: undefined })
      return
    }

    if (currentPlacement === 'entry-file') {
      throw loaderError(
        `entry script ${path.basename(currentFile)} must register the entry, not chunk ${JSON.stringify(chunk)}`,
      )
    }
    let table = chunkTables.get(id)
    if (!table) {
      table = new Map()
      chunkTables.set(id, table)
    }
    const key = chunkKey(id, chunk)
    if (table.has(chunk) || chunkErrors.has(key)) {
      const error = loaderError(
        `duplicate factory registration for "${key}" (bundle executed twice without invalidate?)`,
      )
      chunkErrors.set(key, error)
      throw error
    }
    const registration = { id, chunk, name: key, deps: normalizedDeps, factory, sourceFile: currentFile }
    table.set(chunk, registration)
    fileRegistrations.push({ id, chunk })
  }

  function evaluateChunkScript(filePath) {
    const fileName = path.basename(filePath)
    currentFile = filePath
    currentPlacement = 'chunk-file'
    fileRegistrations = []
    try {
      const source = fs.readFileSync(filePath, 'utf8')
      vm.runInThisContext(source, { filename: filePath })
    } catch (error) {
      const wrapped = loaderError(`chunk script ${fileName} failed to execute: ${describeError(error)}`)
      wrapped.cause = error
      for (const item of fileRegistrations) {
        if (item.chunk !== undefined) recordChunkError(item.id, item.chunk, wrapped)
      }
      // 脚本可能在调用 load 之前就抛错（例如语法错误或 import/export）；
      // 按文件名登记失败，只有入口真正请求这个 chunk 时才报出来。
      if (CHUNK_FILE_PATTERN.test(fileName)) recordChunkError(packageId, fileName, wrapped)
    } finally {
      currentFile = null
      currentPlacement = null
      fileRegistrations = []
    }
  }

  function assertChunkAvailable(id, chunk, seen = new Set()) {
    const key = chunkKey(id, chunk)
    if (seen.has(key)) return undefined
    seen.add(key)
    const recorded = chunkErrors.get(key)
    if (recorded) throw recorded
    const registration = chunkTables.get(id)?.get(chunk)
    if (!registration) {
      throw loaderError(`"${id}" required chunk ${chunk} before it was registered`)
    }
    for (const dependency of registration.deps) {
      try {
        assertChunkAvailable(id, dependency, seen)
      } catch (error) {
        const wrapped = loaderError(
          `"${id}" not loaded because dependency "${id}/${dependency}" failed: ${describeError(error)}`,
        )
        wrapped.cause = error
        throw wrapped
      }
    }
    return registration
  }

  function materializeRegistration(registration) {
    if (loadCache.has(registration.name)) return loadCache.get(registration.name)
    if (materializing.has(registration.name)) {
      throw loaderError(
        `require cycle through "${registration.name}" (factory-form CJS cannot deliver partial exports)`,
      )
    }
    materializing.add(registration.name)
    try {
      const exported = registration.factory(makeRequire(registration.id))
      loadCache.set(registration.name, exported)
      return exported
    } finally {
      materializing.delete(registration.name)
    }
  }

  function materializeEntry(id) {
    const registration = entries.get(id)
    if (!registration) throw loaderError(`no registered entry for "${id}"`)
    for (const dependency of registration.deps) {
      try {
        assertChunkAvailable(id, dependency)
      } catch (error) {
        const wrapped = loaderError(
          `"${id}" not loaded because dependency "${id}/${dependency}" failed: ${describeError(error)}`,
        )
        wrapped.cause = error
        throw wrapped
      }
    }
    return materializeRegistration(registration)
  }

  function materializeChunk(ownerId, chunk) {
    return materializeRegistration(assertChunkAvailable(ownerId, chunk))
  }

  function requireRelative(ownerId, specifier) {
    if (!CHUNK_SPECIFIER_PATTERN.test(specifier)) {
      throw loaderError(`invalid relative chunk request ${JSON.stringify(specifier)}`)
    }
    return materializeChunk(ownerId, specifier.slice(2))
  }

  function requireExternal(specifier) {
    if (Object.prototype.hasOwnProperty.call(baselineModules, specifier)) {
      return baselineModules[specifier]
    }
    throw loaderError(
      `require(${JSON.stringify(specifier)}) missed the module table — not a materialized module, `
      + 'and no registered package factory (a build-time externals drift, or a dynamic dependency that did not arrive)',
    )
  }

  function makeRequire(ownerId) {
    const require = (specifier) => {
      if (typeof specifier !== 'string' || specifier.length === 0) {
        throw loaderError(`require expects a module specifier string, got ${JSON.stringify(specifier)}`)
      }
      if (specifier.startsWith('./')) return requireRelative(ownerId, specifier)
      return requireExternal(specifier)
    }
    require.async = async (specifier, asyncOptions) => {
      if (typeof specifier !== 'string' || specifier.length === 0) {
        throw loaderError(`require.async expects a module specifier string, got ${JSON.stringify(specifier)}`)
      }
      if (!specifier.startsWith('./')) return requireExternal(specifier)
      if (!CHUNK_SPECIFIER_PATTERN.test(specifier)) {
        throw loaderError(`invalid relative chunk request ${JSON.stringify(specifier)}`)
      }
      // 预取提示只做尽力而为的依赖校验；真正要求的是 specifier 自己的注册 deps。
      const hints = normalizeDeps(asyncOptions?.deps, `require.async(${JSON.stringify(specifier)})`)
      for (const hint of hints) {
        try {
          assertChunkAvailable(ownerId, hint)
        } catch {
          // 提示失败但没有被实际依赖时不阻断请求。
        }
      }
      return materializeChunk(ownerId, specifier.slice(2))
    }
    return require
  }

  const previousWindow = globalThis.window
  const previousFlag = globalThis.__MULTIHOST_TEST__
  const previousWarn = console.warn
  const windowObject = {}
  windowObject.__ModuleLoader__ = { load: register }

  globalThis.window = windowObject
  if (exposeTestApi) globalThis.__MULTIHOST_TEST__ = true
  console.warn = () => {}

  try {
    const entrySource = fs.readFileSync(entryPath, 'utf8')
    const chunkFiles = fs.readdirSync(directory, { withFileTypes: true })
      .filter((entry) => entry.isFile() && CHUNK_FILE_PATTERN.test(entry.name))
      .map((entry) => path.join(directory, entry.name))
      .filter((filePath) => path.resolve(filePath) !== entryPath)
      .sort()
    for (const chunkFile of chunkFiles) evaluateChunkScript(chunkFile)

    currentFile = entryPath
    currentPlacement = 'entry-file'
    fileRegistrations = []
    try {
      vm.runInThisContext(entrySource, { filename: entryPath })
    } finally {
      currentFile = null
      currentPlacement = null
      fileRegistrations = []
    }

    const entry = entries.get(packageId)
    assert.ok(entry, `${path.basename(entryPath)} 没有调用 __ModuleLoader__.load`)
    const exported = materializeEntry(packageId)
    if (!exposeTestApi) return exported
    assert.ok(exported && exported.__multihostTest, '测试环境没有暴露 __multihostTest')
    return exported.__multihostTest
  } finally {
    globalThis.window = previousWindow
    if (previousFlag === undefined) delete globalThis.__MULTIHOST_TEST__
    else globalThis.__MULTIHOST_TEST__ = previousFlag
    console.warn = previousWarn
  }
}
