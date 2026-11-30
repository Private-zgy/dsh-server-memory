// scripts/lib/harness.mjs — 测试脚手架：所有 scripts/*.mjs 共用这一套。
//
// 规范（写新测试脚本照这个来）：
//   1. 只用 `test(名字, fn)` 注册用例，别自己 console.log 结果；
//   2. 断言只用 assert / eq / contains / near —— 失败信息写「期望 vs 实际」；
//   3. 用例之间不许有顺序依赖，各自准备自己的数据（临时库放 mkdtemp 里）；
//   4. 脚本最后一行 `await done()`，它负责打印、汇总、设置退出码；
//   5. 支持 `--json`（给 CI）与 `--filter=子串`（只跑名字匹配的用例）。
//
// 退出码：0 全过 / 1 有用例失败 / 2 环境问题（库不存在之类）。
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const JSON_MODE = process.argv.includes('--json');
const filterArg = process.argv.find((a) => a.startsWith('--filter='));
const FILTER = filterArg ? filterArg.slice('--filter='.length) : '';

const cases = [];
let currentGroup = '';

/** 分组标题（可选，只为输出好看）。 */
export function group(name) {
  currentGroup = name;
}

/** 注册一个用例。fn 可以是 async，抛错即失败。 */
export function test(name, fn) {
  cases.push({ group: currentGroup, name, fn });
}

export function assert(cond, msg = '断言失败') {
  if (!cond) throw new Error(msg);
}

export function eq(actual, expected, msg = '') {
  const a = JSON.stringify(actual);
  const e = JSON.stringify(expected);
  if (a !== e) throw new Error(`${msg ? `${msg}：` : ''}期望 ${e}，实际 ${a}`);
}

export function near(actual, expected, tol = 0.01, msg = '') {
  if (Math.abs(Number(actual) - Number(expected)) > tol) {
    throw new Error(`${msg ? `${msg}：` : ''}期望 ${expected}±${tol}，实际 ${actual}`);
  }
}

export function contains(haystack, needle, msg = '') {
  if (!String(haystack).includes(needle)) {
    throw new Error(`${msg ? `${msg}：` : ''}期望包含「${needle}」，实际正文 ${String(haystack).slice(0, 160)}`);
  }
}

export function notContains(haystack, needle, msg = '') {
  if (String(haystack).includes(needle)) {
    throw new Error(`${msg ? `${msg}：` : ''}不该包含「${needle}」`);
  }
}

/** 临时目录 + 自动清理，给需要建库/建文件的用例用。 */
export function tempDir(prefix = 'sm-') {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  return {
    dir,
    path: (...p) => join(dir, ...p),
    cleanup: () => { try { rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ } },
  };
}

/** 跑完所有用例、打印、设置退出码。脚本末尾 await 它。 */
export async function done(title = '') {
  const t0 = Date.now();
  const results = [];
  for (const c of cases) {
    if (FILTER && !c.name.includes(FILTER) && !c.group.includes(FILTER)) continue;
    const started = Date.now();
    try {
      await c.fn();
      results.push({ group: c.group, name: c.name, ok: true, ms: Date.now() - started });
    } catch (err) {
      results.push({ group: c.group, name: c.name, ok: false, ms: Date.now() - started, err: String(err?.message ?? err) });
    }
  }

  const failed = results.filter((r) => !r.ok);
  const total = results.length;

  if (JSON_MODE) {
    console.log(JSON.stringify({ title, total, failed: failed.length, ms: Date.now() - t0, results }, null, 2));
  } else {
    if (title) console.log(`\n▸ ${title}`);
    let lastGroup = null;
    for (const r of results) {
      if (r.group !== lastGroup) {
        console.log(`\n[${r.group || '默认'}]`);
        lastGroup = r.group;
      }
      console.log(`  ${r.ok ? '✓' : '✗'} ${r.name}${r.ok ? '' : `\n      ${r.err}`}`);
    }
    console.log('');
    console.log(`${total - failed.length}/${total} 通过　${Date.now() - t0}ms`);
    if (failed.length) console.log(`失败 ${failed.length} 条`);
  }

  process.exit(failed.length ? 1 : 0);
}
