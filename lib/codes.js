/**
 * 错误码与 Host 状态。宿主半与客户端半共用同一套字符串，
 * 前端按 code 决定文案与重试策略，不做字符串猜测。
 */

export const CODE = Object.freeze({
  /** 连接被拒、DNS 失败、路由不可达 */
  UNREACHABLE: 'unreachable',
  /** TLS 校验失败（自签、过期、域名不匹配） */
  TLS_ERROR: 'tls-error',
  /** 是 dsh，但 cookie 缺失或已失效，需要重贴令牌 */
  AUTH_REQUIRED: 'auth-required',
  /** 端口有 HTTP 响应，但不是 dsh（更可能是被其他服务占用） */
  PORT_IN_USE: 'port-in-use',
  /** 有响应，但不是 dsh */
  NOT_DSH: 'not-dsh',
  /** 是 dsh，但 Remote 协议对不上（gateway/* 错误或字段缺失） */
  INCOMPATIBLE: 'incompatible',
  /** 远端已响应，但业务调用失败（如 session/not-found），不是协议不兼容 */
  REMOTE_ERROR: 'remote-error',
  /** 超时 */
  TIMEOUT: 'timeout',
  /** 本机接口收到非法参数 */
  BAD_REQUEST: 'bad-request',
  /** 本机接口来源/方法不被允许 */
  DENIED: 'denied',
  /** 远端工作区打不开：Host 没有可用的 SSH 目标 */
  OPEN_NO_TARGET: 'open/no-target',
  /** 远端工作区打不开：本机没有 vscode:// handler，或打开器启动失败 */
  OPEN_NO_HANDLER: 'open/no-handler',
  /** 远端工作区打不开：路径不是规范的远端绝对路径 */
  OPEN_BAD_PATH: 'open/bad-path',
  /** 远端工作区打不开：打开器非零退出 */
  OPEN_FAILED: 'open/failed',
})

export const STATUS = Object.freeze({
  ONLINE: 'online',
  AUTH_REQUIRED: 'auth-required',
  UNREACHABLE: 'unreachable',
  TLS_ERROR: 'tls-error',
  PORT_IN_USE: 'port-in-use',
  NOT_DSH: 'not-dsh',
  INCOMPATIBLE: 'incompatible',
  TIMEOUT: 'timeout',
  /** 用户停用，不探活 */
  DISABLED: 'disabled',
})

const STATUS_BY_CODE = Object.freeze({
  [CODE.UNREACHABLE]: STATUS.UNREACHABLE,
  [CODE.TLS_ERROR]: STATUS.TLS_ERROR,
  [CODE.AUTH_REQUIRED]: STATUS.AUTH_REQUIRED,
  [CODE.PORT_IN_USE]: STATUS.PORT_IN_USE,
  [CODE.NOT_DSH]: STATUS.NOT_DSH,
  [CODE.INCOMPATIBLE]: STATUS.INCOMPATIBLE,
  [CODE.TIMEOUT]: STATUS.TIMEOUT,
})

/** 失败响应体，前后端共用。 */
export function failure(code, message, extra = {}) {
  return { ok: false, code, message, ...extra }
}

/** 错误码 → Host 状态。`bad-request` / `denied` / `remote-error` 不是 Host 状态。 */
export function statusForCode(code) {
  return STATUS_BY_CODE[code] ?? STATUS.UNREACHABLE
}
