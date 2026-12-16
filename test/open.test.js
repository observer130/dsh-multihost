import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'

import {
  buildWebUrl,
  buildVscodeUri,
  isPathInWorkspaces,
  normalizeRemotePath,
  openBrowserCommandFor,
  openCommandFor,
  openUri,
  openVscode,
  openWeb,
  resolveSshTarget,
  scrubOpenEnv,
} from '../lib/open.js'
import { CODE } from '../lib/codes.js'

/** 记录 spawn 入参，并按脚本异步发 error / exit 的假 child。 */
function fakeSpawn(record, behavior = {}) {
  return (command, args, options) => {
    record.push({ command, args, options })
    const child = new EventEmitter()
    child.unref = () => {
      record.unrefed = true
    }
    queueMicrotask(() => {
      if (behavior.error) child.emit('error', behavior.error)
      else if (behavior.exitCode !== undefined) child.emit('exit', behavior.exitCode, behavior.signal ?? null)
    })
    return child
  }
}

test('resolveSshTarget: 主机名优先，非法时退回 origin 主机名', () => {
  assert.equal(resolveSshTarget({ name: 'host-a', origin: 'https://192.0.2.50:3080' }), 'host-a')
  assert.equal(resolveSshTarget({ name: 'user@host-a', origin: 'https://192.0.2.50:3080' }), 'user@host-a')
  assert.equal(resolveSshTarget({ name: 'a@b@c', origin: 'https://192.0.2.50:3080' }), '192.0.2.50')
  assert.equal(resolveSshTarget({ name: 'host-a@', origin: 'https://192.0.2.50:3080' }), '192.0.2.50')
  assert.equal(resolveSshTarget({ name: '办公室 host-a', origin: 'https://192.0.2.50:3080' }), '192.0.2.50')
  assert.equal(resolveSshTarget({ name: '-oProxyCommand=calc', origin: 'https://192.0.2.5:3080' }), '192.0.2.5')
  assert.equal(resolveSshTarget({ name: '', origin: 'not a url' }), null)
  assert.equal(resolveSshTarget({ name: '主机:2222', origin: 'https://[::1]:3080' }), null)
})

test('normalizeRemotePath: 只接受规范的远端绝对 POSIX 路径', () => {
  assert.equal(normalizeRemotePath('/srv/workspace'), '/srv/workspace')
  assert.equal(normalizeRemotePath('/srv/workspace/'), '/srv/workspace')
  assert.equal(normalizeRemotePath('/'), '/')
  assert.equal(normalizeRemotePath(' /srv/workspace '), '/srv/workspace')
  for (const bad of ['', 'relative/path', '/srv/../etc', '/srv//workspace', '/srv/./workspace', '/srv/\\workspace', '/srv/\u0000x', '/a\\b']) {
    assert.equal(normalizeRemotePath(bad), null, bad)
  }
})

test('buildVscodeUri: 逐段编码，保留路径分隔符', () => {
  assert.equal(
    buildVscodeUri('host-a', '/srv/workspace'),
    'vscode://vscode-remote/ssh-remote+host-a/srv/workspace',
  )
  assert.equal(
    buildVscodeUri('user@host-a', '/srv/my project#1'),
    'vscode://vscode-remote/ssh-remote+user@host-a/srv/my%20project%231',
  )
  assert.equal(
    buildVscodeUri('host-a', '/srv/中文/项目'),
    'vscode://vscode-remote/ssh-remote+host-a/srv/%E4%B8%AD%E6%96%87/%E9%A1%B9%E7%9B%AE',
  )
  assert.equal(buildVscodeUri('-bad', '/srv/workspace'), null)
  assert.equal(buildVscodeUri('host-a', '/srv/../etc'), null)
})

test('isPathInWorkspaces: 根、子目录通过，前缀碰撞与非规范路径拒绝', () => {
  const roots = ['/srv/workspace', '/srv/repo/']
  assert.equal(isPathInWorkspaces('/srv/workspace', roots), true)
  assert.equal(isPathInWorkspaces('/srv/workspace/sub', roots), true)
  assert.equal(isPathInWorkspaces('/srv/repo', roots), true)
  assert.equal(isPathInWorkspaces('/srv/workspace-eval', roots), false)
  assert.equal(isPathInWorkspaces('/srv/workspace/../other', roots), false)
  assert.equal(isPathInWorkspaces('/srv/workspace', ['/']), true)
})

test('scrubOpenEnv: 保留桌面环境，去掉 harness/Electron 标记', () => {
  const env = scrubOpenEnv({
    PATH: '/usr/bin',
    DISPLAY: ':0',
    SSH_AUTH_SOCK: '/run/ssh.sock',
    DSH_TOKEN: 'secret',
    ELECTRON_RUN_AS_NODE: '1',
    NODE_OPTIONS: '--inspect',
    EMPTY: undefined,
  })
  assert.deepEqual(env, { PATH: '/usr/bin', DISPLAY: ':0', SSH_AUTH_SOCK: '/run/ssh.sock' })
})

test('openCommandFor: 三平台打开器，只接受 vscode://', () => {
  assert.deepEqual(openCommandFor('linux', 'vscode://x'), { command: 'xdg-open', args: ['vscode://x'] })
  assert.deepEqual(openCommandFor('darwin', 'vscode://x'), { command: 'open', args: ['vscode://x'] })
  assert.deepEqual(openCommandFor('win32', 'vscode://x'), {
    command: 'rundll32.exe',
    args: ['url.dll,FileProtocolHandler', 'vscode://x'],
  })
  assert.equal(openCommandFor('linux', 'https://evil'), null)
  assert.equal(openCommandFor('freebsd', 'vscode://x'), null)
})

test('openUri: 启动成功、非零退出、找不到打开器', async () => {
  {
    const record = []
    const result = await openUri('vscode://vscode-remote/ssh-remote+host-a/srv/workspace', {
      platform: 'linux',
      watchMs: 50,
      spawnImpl: fakeSpawn(record, { exitCode: 0 }),
      env: { PATH: '/usr/bin', DSH_TOKEN: 'secret' },
    })
    assert.deepEqual(result, { ok: true })
    assert.equal(record.length, 1)
    assert.equal(record[0].command, 'xdg-open')
    assert.deepEqual(record[0].args, ['vscode://vscode-remote/ssh-remote+host-a/srv/workspace'])
    assert.equal(record[0].options.detached, true)
    assert.equal(record[0].options.env.DSH_TOKEN, undefined)
    assert.equal(record.unrefed, true)
  }
  {
    const record = []
    const result = await openUri('vscode://x', {
      platform: 'linux',
      watchMs: 50,
      spawnImpl: fakeSpawn(record, { exitCode: 3 }),
    })
    assert.equal(result.ok, false)
    assert.equal(result.code, CODE.OPEN_FAILED)
  }
  {
    const record = []
    const error = Object.assign(new Error('spawn xdg-open ENOENT'), { code: 'ENOENT' })
    const result = await openUri('vscode://x', {
      platform: 'linux',
      watchMs: 50,
      spawnImpl: fakeSpawn(record, { error }),
    })
    assert.equal(result.ok, false)
    assert.equal(result.code, CODE.OPEN_NO_HANDLER)
  }
  {
    const result = await openUri('vscode://x', {
      platform: 'linux',
      watchMs: 10,
      spawnImpl: fakeSpawn([]),
    })
    assert.deepEqual(result, { ok: true })
  }
})

test('buildWebUrl: 只接受 origin + 非空 token，令牌按查询参数编码', () => {
  assert.equal(
    buildWebUrl({ origin: 'https://192.0.2.50:3080', token: 'a+b/c=' }),
    'https://192.0.2.50:3080/?token=a%2Bb%2Fc%3D',
  )
  assert.equal(buildWebUrl({ origin: 'http://host-a', token: 't' }), 'http://host-a/?token=t')
  assert.equal(buildWebUrl({ origin: 'https://host-a', token: '' }), null)
  assert.equal(buildWebUrl({ origin: 'https://host-a' }), null)
  assert.equal(buildWebUrl({ origin: 'ftp://host-a', token: 't' }), null)
  assert.equal(buildWebUrl({ origin: 'https://host-a/base', token: 't' }), null)
  assert.equal(buildWebUrl({ origin: 'https://host-a/?x=1', token: 't' }), null)
  assert.equal(buildWebUrl({ origin: 'https://user@host-a', token: 't' }), null)
  assert.equal(buildWebUrl({ origin: 'not a url', token: 't' }), null)
})

test('openBrowserCommandFor: 三平台打开器，只接受 http/https', () => {
  assert.deepEqual(openBrowserCommandFor('linux', 'https://host-a:3080/?token=t'), {
    command: 'xdg-open',
    args: ['https://host-a:3080/?token=t'],
  })
  assert.deepEqual(openBrowserCommandFor('darwin', 'http://host-a'), {
    command: 'open',
    args: ['http://host-a'],
  })
  assert.deepEqual(openBrowserCommandFor('win32', 'https://host-a'), {
    command: 'rundll32.exe',
    args: ['url.dll,FileProtocolHandler', 'https://host-a'],
  })
  assert.equal(openBrowserCommandFor('linux', 'file:///srv/workspace'), null)
  assert.equal(openBrowserCommandFor('linux', 'vscode://x'), null)
  assert.equal(openBrowserCommandFor('linux', 'not a url'), null)
  assert.equal(openBrowserCommandFor('freebsd', 'https://host-a'), null)
})

test('openWeb: 交给浏览器但结果不携带令牌；无令牌/坏地址不启动进程', async () => {
  {
    const record = []
    const result = await openWeb({
      origin: 'https://host-a:3080',
      token: 'secret',
      platform: 'linux',
      watchMs: 50,
      spawnImpl: fakeSpawn(record, { exitCode: 0 }),
    })
    assert.deepEqual(result, { ok: true })
    assert.deepEqual(record[0].args, ['https://host-a:3080/?token=secret'])
    assert.equal(JSON.stringify(result).includes('secret'), false)
  }
  {
    const record = []
    const result = await openWeb({
      origin: 'https://host-a:3080',
      token: '',
      platform: 'linux',
      spawnImpl: fakeSpawn(record, { exitCode: 0 }),
    })
    assert.equal(result.ok, false)
    assert.equal(result.code, CODE.AUTH_REQUIRED)
    assert.equal(record.length, 0)
  }
  {
    const record = []
    const result = await openWeb({
      origin: 'https://host-a/base',
      token: 'secret',
      platform: 'linux',
      spawnImpl: fakeSpawn(record, { exitCode: 0 }),
    })
    assert.equal(result.ok, false)
    assert.equal(result.code, CODE.BAD_REQUEST)
    assert.equal(record.length, 0)
  }
  {
    const record = []
    const error = Object.assign(new Error('spawn xdg-open ENOENT'), { code: 'ENOENT' })
    const result = await openWeb({
      origin: 'https://host-a:3080',
      token: 'secret',
      platform: 'linux',
      watchMs: 50,
      spawnImpl: fakeSpawn(record, { error }),
    })
    assert.equal(result.code, CODE.OPEN_NO_HANDLER)
    assert.equal(JSON.stringify(result).includes('secret'), false)
  }
})

test('openVscode: 目标/路径校验通过后交给 OS，返回 URI', async () => {
  const record = []
  const result = await openVscode({
    host: { name: 'host-a', origin: 'https://192.0.2.50:3080' },
    path: '/srv/workspace',
    platform: 'linux',
    watchMs: 50,
    spawnImpl: fakeSpawn(record, { exitCode: 0 }),
  })
  assert.equal(result.ok, true)
  assert.equal(result.uri, 'vscode://vscode-remote/ssh-remote+host-a/srv/workspace')
  assert.deepEqual(record[0].args, [result.uri])
})

test('openVscode: 无目标 / 非法路径不启动进程', async () => {
  const record = []
  const spawnImpl = fakeSpawn(record, { exitCode: 0 })
  const noTarget = await openVscode({ host: { name: '办公室', origin: 'nope' }, path: '/srv/workspace', spawnImpl })
  assert.equal(noTarget.ok, false)
  assert.equal(noTarget.code, CODE.OPEN_NO_TARGET)
  const badPath = await openVscode({ host: { name: 'host-a' }, path: 'relative', spawnImpl })
  assert.equal(badPath.ok, false)
  assert.equal(badPath.code, CODE.OPEN_BAD_PATH)
  assert.equal(record.length, 0)
})
