import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';

const script = fileURLToPath(new URL('../scripts/check-dsh.mjs', import.meta.url));

test('DSH 探针拒绝缺失的安装目录，不能假绿', () => {
  const result = spawnSync(process.execPath, [script], { env: { ...process.env, DSH_APP: '' }, encoding: 'utf8' });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /DSH_APP/);
});

test('DSH 探针报告 retainScope 签名变化并继续检查其他分片', t => {
  const app = mkdtempSync(join(tmpdir(), 'dsh-contract-'));
  t.after(() => rmSync(app, { recursive: true, force: true }));
  const root = join(app, 'dsh/node_modules/@deepseek-ai');
  mkdirSync(join(root, 'dsh'), { recursive: true });
  writeFileSync(join(root, 'dsh/package.json'), JSON.stringify({ name: '@deepseek-ai/dsh', version: 'fixture' }));
  const dir = join(root, 'dsh-api-session-controller/lib');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'client.js'), `
    window.__ModuleLoader__.load({ id: '@deepseek-ai/dsh-api-session-controller', factory() {
      class Sessions {
        retain() {} retainScope(id, source, facets) {} binding() {} retainInfo() {}
        scope() {} scopeOf() {} sessionOf() {} publishRetention() {}
      }
      return { apply(ctx) { ctx.reflect.provide('sessions', new Sessions()) } }
    } })
  `);
  const result = spawnSync(process.execPath, [script, '--app', app], { encoding: 'utf8' });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /retainScope 应接收四个参数/);
  assert.match(result.stderr, /需复核 dsh-client-ui-slots/);
  assert.match(result.stderr, /需复核 dsh-api-workspace-controller/);
});
