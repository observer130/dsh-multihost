import fs from 'node:fs';

// 先清洗对象再序列化，避免嵌套错误、字符串化请求体和 URL 绕过顶层过滤。
export function safeReport(value, base) {
  const url = new URL(base);
  const secrets = url.searchParams.getAll('token').filter(Boolean);
  function clean(text) {
    for (const secret of secrets) text = text.replaceAll(secret, '[redacted]');
    return text
      .replace(/(https?:\/\/)[^\s/]+@/gi, '$1')
      .replace(/(?:set-cookie|cookie|authorization|[\w-]*token|dsh-auth-[\w-]+)["'\\\s]*(?:[:=]|%3d)[^\r\n]*/gi, '[redacted]');
  }
  return JSON.stringify(value, (key, item) => {
    if (/token|cookie|authorization|dsh-auth-/i.test(key)) return '[redacted]';
    if (typeof item === 'string') return clean(item);
    if (item && typeof item === 'object' && !Array.isArray(item)) {
      return Object.fromEntries(Object.entries(item).map(([name, field]) => [clean(name), field]));
    }
    return item;
  }, 2);
}

export function writeReport(file, base, result, problems) {
  const skipped = Object.keys(result).filter((key) => result[key]?.skipped);
  const failed = ('testSessionCleanup' in result && result.testSessionCleanup?.ok !== true)
    || result.remoteAddWorkspace?.cleanup?.ok === false || result.remoteAddWorkspace?.removed === false;
  const status = failed ? 'cleanup-failed' : problems.length ? 'failed' : skipped.length ? 'passed-with-skips' : 'passed';
  if (failed || problems.length) process.exitCode = 1;
  const report = safeReport({ ...result, base: new URL(base).origin, status, skipped, problems }, base);
  fs.writeFileSync(file, report, { mode: 0o600 });
  console.log(report);
}

export function sessionTarget(workspaceKey, sessionId) {
  const hostId = /^workspace:multihost:([^:]+):ws:.+$/.exec(workspaceKey)?.[1];
  if (!hostId || typeof sessionId !== 'string' || !sessionId || sessionId.startsWith('multihost:')) {
    throw new Error('缺少可信的远端创建回执，无法定位测试会话');
  }
  return { hostId, sessionId, key: `session:multihost:${hostId}:sess:${sessionId}` };
}

export async function withTestSession(target, run, archive, result, problems) {
  try {
    await run(target);
  } finally {
    try {
      result.testSessionCleanup = await archive(target);
    } catch (error) {
      result.testSessionCleanup = { ok: false, error: String(error) };
    }
    if (result.testSessionCleanup?.ok !== true) problems.push('归档远端测试会话失败');
  }
}
