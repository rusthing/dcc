// 报警事件码契约检查：漂移直接让构建失败。
// 独立脚本、零依赖；后端没有 JS 测试框架时也能守住这条最容易静默失效的链路。
//
// 契约只有一条：事件码**逐检查项**生成，`dcc.check.<检查项ID>`。拼接规则必须在
// 后端 `DccAlarmUtils::event_code_of` 里有且只有一处；废弃的共享事件码
// `dcc.check.breach` 不得再出现在前端源码里（历史数据由 msg 的清理迁移处理）。

import { readFileSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join, relative, resolve } from 'node:path';

const webRoot = fileURLToPath(new URL('..', import.meta.url));
const backendRoot = resolve(webRoot, '../dcc-svr/src');
const backendFile = resolve(backendRoot, 'utils/alarm_utils.rs');

function read(path) {
  try {
    return readFileSync(path, 'utf8');
  } catch (error) {
    throw new Error(`读取契约文件失败 ${path}: ${error.message}`);
  }
}

function walk(root) {
  const out = [];
  for (const entry of readdirSync(root, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile()) continue;
    out.push(join(entry.parentPath ?? entry.path, entry.name));
  }
  return out;
}

// ── 1. 后端只有一处拼事件码，且格式就是 dcc.check.<id> ──
const backend = read(backendFile);
if (!backend.includes('format!("dcc.check.{item_id}")')) {
  throw new Error(`后端 ${backendFile} 找不到事件码生成规则 format!("dcc.check.{{item_id}}")`);
}

const backendHits = [];
for (const path of walk(backendRoot)) {
  if (!/\.rs$/.test(path)) continue;
  if (read(path).includes('"dcc.check.')) backendHits.push(relative(backendRoot, path));
}
const expected = ['utils/alarm_utils.rs'];
if (backendHits.sort().join(',') !== expected.join(',')) {
  throw new Error(
    `dcc-svr 里出现多处事件码字面量：${backendHits.join(', ') || '（无）'}；只允许 ${expected.join(', ')}`,
  );
}

// ── 2. 前端不得再出现废弃的共享事件码 ──
for (const path of walk(join(webRoot, 'src'))) {
  if (!/\.(ts|tsx)$/.test(path)) continue;
  const matched = read(path).match(/dcc\.check\.breach/);
  if (matched) throw new Error(`前端仍在使用废弃的共享事件码 ${matched[0]}：${path}`);
}

console.log('dcc 事件码契约通过：逐检查项 dcc.check.<检查项ID>');
