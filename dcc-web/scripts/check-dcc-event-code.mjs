// 前后端 + msg 初始化数据的事件码契约检查：漂移直接让构建失败。
// 独立脚本、零依赖；后端没有 JS 测试框架时也能守住这条最容易静默失效的链路。

import { readFileSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join, resolve } from 'node:path';

const webRoot = fileURLToPath(new URL('..', import.meta.url));
const frontendFile = join(webRoot, 'src/dic/index.ts');
const backendFile = resolve(webRoot, '../dcc-svr/src/utils/alarm_utils.rs');
const migrationFile = resolve(webRoot, '../../msg/msg-svr/migrations/pgsql/20261206000000_dcc_check_event.sql');

function read(path) {
  try {
    return readFileSync(path, 'utf8');
  } catch (error) {
    throw new Error(`读取契约文件失败 ${path}: ${error.message}`);
  }
}

function extract(text, pattern, label) {
  const matched = text.match(pattern);
  if (!matched) throw new Error(`${label} 里找不到事件码常量`);
  return matched[1];
}

const frontendCode = extract(
  read(frontendFile),
  /DCC_BREACH_EVENT_CODE\s*=\s*'([^']+)'/,
  frontendFile,
);
const backendCode = extract(
  read(backendFile),
  /BREACH_EVENT_CODE:\s*&str\s*=\s*"([^"]+)"/,
  backendFile,
);
const migrationCode = extract(
  read(migrationFile),
  /'([^']+)'\s*,\s*true,\s*NULL,\s*NULL,\s*NULL,/,
  migrationFile,
);

if (frontendCode !== backendCode || frontendCode !== migrationCode) {
  throw new Error(
    `dcc 报警事件码不一致：前端=${frontendCode}，后端=${backendCode}，msg 初始化=${migrationCode}`,
  );
}

// 旧事件码必须彻底消失，否则又会有人照着旧页面配目标。
const legacy = /dcc\.check\.breach\.(general|major|severe|urgent)|dcc\.check\.error/;
const files = readdirSync(join(webRoot, 'src'), { recursive: true }).filter(
  (name) => typeof name === 'string' && /\.(ts|tsx)$/.test(name),
);
for (const name of files) {
  const path = join(webRoot, 'src', name);
  const matched = read(path).match(legacy);
  if (matched) throw new Error(`前端仍在使用退役事件码 ${matched[0]}：${path}`);
}

console.log(`dcc 事件码契约通过：${frontendCode}`);
