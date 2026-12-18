import assert from 'node:assert/strict';
import { readFile, readdir } from 'node:fs/promises';
import test from 'node:test';
import { runInNewContext } from 'node:vm';

const lib = new URL('../lib/', import.meta.url);

async function loadCore(options) {
  let registration;
  const window = { __ModuleLoader__: { load(value) { registration = value; } } };
  runInNewContext(await readFile(new URL('client.core.js', lib), 'utf8'), { window });
  return registration.factory().createCore(options);
}

test('客户端中英文词典覆盖所有静态翻译调用，且占位符一致', async () => {
  const { zh, en } = await loadCore();
  assert.deepEqual(Object.keys(zh).sort(), Object.keys(en).sort());
  const params = text => (text.match(/\{\w+\}/g) ?? []).sort();
  for (const key of Object.keys(zh)) {
    assert.ok(zh[key].trim() && en[key].trim(), key);
    assert.deepEqual(params(zh[key]), params(en[key]), key);
    assert.doesNotMatch(en[key], /\p{Script=Han}/u, key);
  }
  for (const name of await readdir(lib)) {
    if (!/^client(?:\..+)?\.js$/.test(name)) continue;
    const source = await readFile(new URL(name, lib), 'utf8');
    for (const [, key] of source.matchAll(/\btr\(['"]([^'"]+)['"]/g)) {
      assert.ok(Object.hasOwn(zh, key), `${name}: ${key}`);
    }
  }
});

test('切换语言后上传失败和只读流提示使用当前语言，保留协议端点', async () => {
  class FileReader {
    readAsDataURL() { this.onerror(); }
  }
  const core = await loadCore({ window: { FileReader } });
  const { tr, fileToBase64 } = core;
  const params = { endpoint: 'job/follow' };
  core.setTranslate(key => core.en[key]);
  await assert.rejects(fileToBase64({}), /Failed to read the file for upload/);
  assert.match(tr('error.readOnlyStream', params), /job\/follow is a read-only stream/);
  core.setTranslate(key => core.zh[key]);
  await assert.rejects(fileToBase64({}), /读取待上传文件失败/);
  assert.match(tr('error.readOnlyStream', params), /job\/follow 是只读流/);
});
