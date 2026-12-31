import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { checkPack, expectedFiles } from '../scripts/check-pack.mjs';

test('发布清单兼容两种 npm 格式，拒绝丢失分片、空文件、重复项和调试产物', () => {
  const { name, version } = JSON.parse(readFileSync(new URL('../package.json', import.meta.url)));
  const files = [...expectedFiles()].map(path => ({ path, size: 1 }));
  const pkg = { name, version, files };
  assert.equal(checkPack([pkg]), files.length);
  assert.equal(checkPack({ [name]: pkg }), files.length);
  const verify = files => checkPack([{ ...pkg, files }]);
  assert.throws(() => verify(files.filter(f => f.path !== 'lib/client.core.js')), /缺少.*client.core.js/);
  assert.throws(() => verify([...files, files[0]]), /重复/);
  assert.throws(() => verify([...files, { path: 'lib/debug.js', size: 1 }]), /未批准/);
  assert.throws(() => verify([{ ...files[0], size: 0 }]), /空文件/);
});
