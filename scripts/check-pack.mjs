import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { resolve } from 'node:path';
import { runInNewContext } from 'node:vm';

const root = fileURLToPath(new URL('../', import.meta.url));
const read = path => readFileSync(resolve(root, path), 'utf8');
const manifest = JSON.parse(read('package.json'));

// 仅允许入口可达的宿主模块、显式声明的分片和已审阅的静态资源。
export function expectedFiles() {
  const paths = new Set(['package.json', 'README.md', 'README.zh.md', 'LICENSE',
    'cordis.patch.yml', 'assets/icon.png', 'assets/icon-180.png',
    'assets/screenshot-1.png', 'assets/screenshot-2.png']);
  function visit(path) {
    if (paths.has(path)) return;
    if (!/^lib\/[\w.-]+\.js$/.test(path)) throw new Error(`非法模块路径：${path}`);
    paths.add(path);
    const source = read(path);
    if (path.startsWith('lib/client.')) {
      let definition;
      runInNewContext(source, { window: { __ModuleLoader__: { load(value) { definition = value; } } } }, { timeout: 1000 });
      if (definition?.id !== manifest.name || typeof definition.factory !== 'function') throw new Error(`分片注册异常：${path}`);
      for (const dep of definition.deps ?? []) {
        if (!/^\.\/client\.[\w.-]+\.js$/.test(dep)) throw new Error(`非法依赖：${dep}`);
        visit(`lib/${dep.slice(2)}`);
      }
    } else {
      // 宿主约定同目录静态 ESM；不把 JSDoc 中的类型引用算作运行时依赖。
      for (const match of source.matchAll(/(?:\bfrom|^import)\s*['"]\.\/([\w.-]+\.js)['"]/gm)) visit(`lib/${match[1]}`);
    }
  }
  visit('lib/index.js');
  visit('lib/client.js');
  return paths;
}

export function checkPack(output) {
  // npm 旧版返回数组，新版按包名索引。
  const [pkg, ...extra] = Object.values(output);
  if (extra.length || pkg?.name !== manifest.name || pkg.version !== manifest.version) throw new Error('打包身份或版本异常');
  const missing = expectedFiles();
  for (const { path, size } of pkg.files) {
    if (!missing.delete(path)) throw new Error(`未批准或重复的发布文件：${path}`);
    if (!(size > 0)) throw new Error(`空文件：${path}`);
    if (!path.endsWith('.png') && /[?&]token=[\w.%~-]{8,}|-----BEGIN (?:[A-Z]+ )?PRIVATE KEY-----/i.test(read(path))) {
      throw new Error(`疑似凭据：${path}`);
    }
  }
  if (missing.size) throw new Error(`发布包缺少：${[...missing].join(', ')}`);
  return pkg.files.length;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = ['pack', '--dry-run', '--ignore-scripts', '--json'];
  const cli = process.env.npm_execpath;
  const output = execFileSync(cli ? process.execPath : 'npm', cli ? [cli, ...args] : args, { cwd: root, encoding: 'utf8' });
  console.info(`发布清单校验通过：${checkPack(JSON.parse(output))} 个文件`);
}
