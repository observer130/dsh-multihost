import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { sessionTarget, withTestSession, safeReport } from '../scripts/check-report.mjs';

const base = 'http://localhost:3000/?token=secretA';

test('报告脱敏覆盖嵌套头、字符串化响应、异常和裸登录值', () => {
  const report = safeReport({
    headers: { 'Set-Cookie': ['secretB'], Authorization: 'Bearer secretC' },
    errors: [base, 'secretA', 'Cookie: dsh-auth-x=secretD; other=secretE', '?token=secretF', '{"token":"secretG"}'],
    nested: { value: 'dsh-auth-sample=secretH' },
  }, base);
  assert.doesNotMatch(report, /secret/);
  assert.equal(JSON.parse(report).errors.length, 5);
});

test('只用目标主机的裸创建回执定位会话，拒绝重复包装及跨主机地址', () => {
  const key = 'workspace:multihost:h1:ws:abc';
  assert.deepEqual(sessionTarget(key, 'raw'), { hostId: 'h1', sessionId: 'raw', key: 'session:multihost:h1:sess:raw' });
  for (const invalid of [null, '', 'multihost:h2:sess:raw', 'multihost:h1:sess:raw']) assert.throws(() => sessionTarget(key, invalid));
  assert.throws(() => sessionTarget('workspace:local', 'raw'));
});

test('会话用例异常仍执行一次归档，保留原始失败与清理失败', async () => {
  for (const archive of [() => ({ ok: false }), () => { throw new Error('offline'); }]) {
    const result = {}, problems = [];
    let count = 0;
    await assert.rejects(withTestSession({ sessionId: 'raw' }, () => { throw new Error('composer'); }, (target) => {
      count++;
      assert.equal(target.sessionId, 'raw');
      return archive();
    }, result, problems), /composer/);
    assert.equal(count, 1);
    assert.equal(result.testSessionCleanup.ok, false);
    assert.equal(problems.length, 1);
  }
});

test('报告文件与控制台同源脱敏，清理失败和普通失败均非零退出', () => {
  for (const [result, problems, status, code] of [
    [{}, [], 'passed', 0], [{ preview: { skipped: true } }, [], 'passed-with-skips', 0],
    [{}, ['failed secretA'], 'failed', 1], [{ testSessionCleanup: { ok: false } }, [], 'cleanup-failed', 1],
    [{ remoteAddWorkspace: { removed: false } }, [], 'cleanup-failed', 1],
  ]) {
    const script = `import fs from 'node:fs';
      import { writeReport } from '${new URL('../scripts/check-report.mjs', import.meta.url)}';
      fs.writeFileSync = (_, report) => process.stderr.write(report);
      writeReport('mock', '${base}', ${JSON.stringify(result)}, ${JSON.stringify(problems)});`;
    const child = spawnSync(process.execPath, ['--input-type=module', '-e', script], { encoding: 'utf8' });
    assert.equal(child.status, code);
    assert.equal(child.stdout.trim(), child.stderr);
    assert.doesNotMatch(child.stdout, /secretA/);
    assert.equal(JSON.parse(child.stdout).status, status);
    assert.equal(JSON.parse(child.stdout).base, new URL(base).origin);
  }
});
