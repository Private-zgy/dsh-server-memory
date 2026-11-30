#!/usr/bin/env node
// scripts/eval.mjs — 召回回归评测。改打分/门槛前后都跑一遍，别靠手感。
//
// 用法：
//   node scripts/eval.mjs                 # 全跑（默认真库）
//   node scripts/eval.mjs --db <路径>      # 换库
//   node scripts/eval.mjs --golden <路径>  # 换用例集
//   node scripts/eval.mjs --json          # 给 CI
//   node scripts/eval.mjs --filter=反思    # 只跑名字含「反思」的
//
// 口径（与线上注入完全一致）：rank(topK 8, injectMinScore) → cutoff = max(门槛, 最优×0.75) → 前 N 条。
// 正例要求 want 落在这批里，负例要求这批为空。
import { readFileSync, existsSync } from 'node:fs';
import { join, dirname, basename } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test, group, assert, done } from './lib/harness.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, '..');

function argOf(name, fallback) {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : fallback;
}

const dbPath = argOf('db', process.env.DSH_MEMORY_DB || '/home/zgy/.dsh/whale-work/.dsh-meow/memory.db');
const goldenPath = argOf('golden', join(ROOT, 'fixtures', 'golden.json'));

if (!existsSync(dbPath)) {
  console.error(`记忆库不存在：${dbPath}`);
  process.exit(2);
}

const golden = JSON.parse(readFileSync(goldenPath, 'utf8'));
const { Store } = await import(join(ROOT, 'app', 'lib', 'db.js'));
const { rank, queryTokens } = await import(join(ROOT, 'app', 'lib', 'index.js'));

// 与 lib/index.js 默认值保持一致；这里故意写死，避免「改了默认值测试跟着飘」
const INJECT_MIN = 5;
// 核心词闸与线上一致：query 最重的 token 至少命中 2 个（见 lib/index.js 的 minCoreHits 注释）
const MIN_CORE_HITS = 2;
// 短问句（有效词 ≤ 4 个）只要求命中 1 个核心词 —— 和 lib/index.js 的闸口保持一致，
// 否则测试口径与线上口径不同，「还是会闪烁」这类短句会被测试判成「没召回」。
const realTokens = (...a) => [...queryTokens(...a)];
const coreGateOf = (q) => (realTokens(q).length <= 4 ? 1 : MIN_CORE_HITS);
const minScoreOf = (q) => (realTokens(q).length <= 4 ? INJECT_MIN * 1.6 : INJECT_MIN);
const REL_CUTOFF = 0.75;
const TOPK = 8;

const store = new Store(dbPath, {});
const rows = store.allActive();
const byId = new Map(rows.map((r) => [String(r.id).slice(0, 8), r]));

if (!rows.length) {
  console.error(`库里没有 active 记忆：${dbPath}`);
  process.exit(2);
}

function injected(q) {
  const hits = rank(rows, q, { topK: TOPK, injectMinScore: 0 })
    .filter((h) => (h.coreHits ?? 0) >= coreGateOf(q));
  if (!hits.length) return [];
  const cutoff = Math.max(minScoreOf(q), hits[0].score * REL_CUTOFF);
  return hits.filter((h) => h.score >= cutoff);
}

const gate = golden.gate ?? { successAt5: 0.85, mrr: 0.75 };
const stats = { n: 0, hit1: 0, hit5: 0, mrrSum: 0, missing: [] };

group(`召回回归（库 ${basename(dbPath)} · active ${rows.length} 条）`);

for (const c of golden.cases) {
  const label = c.want ? `${c.q}` : `负例：${c.q}`;
  test(label, () => {
    stats.n += 1;
    const got = injected(c.q);
    const top = got.slice(0, 5);
    if (c.want) {
      if (!byId.has(c.want)) stats.missing.push(c.want);
      const idx = top.findIndex((h) => String(h.row.id).slice(0, 8) === c.want);
      assert(idx >= 0, `期望 ${c.want}，实际 ${top.map((h) => `${String(h.row.id).slice(0, 8)}:${h.score.toFixed(1)}`).join(' ') || '（未达门槛，不注入）'}`);
      stats.hit5 += 1;
      stats.mrrSum += 1 / (idx + 1);
      if (idx === 0) stats.hit1 += 1;
    } else {
      assert(top.length === 0, `负例不该注入，实际 ${top.map((h) => `${String(h.row.id).slice(0, 8)}:${h.score.toFixed(1)}`).join(' ')}`);
      // 负例也计入分母：通过率天然包含「该空的确实空」
      stats.hit5 += 1;
      stats.hit1 += 1;
      stats.mrrSum += 1;
    }
  });
}

// 汇总门槛单独一条用例：这样 --json 里也能看到 pass/fail
test(`门禁：success@5 ≥ ${gate.successAt5} 且 MRR ≥ ${gate.mrr}`, () => {
  const s5 = stats.n ? stats.hit5 / stats.n : 0;
  const mrr = stats.n ? stats.mrrSum / stats.n : 0;
  const detail = `success@1 ${(stats.hit1 / stats.n * 100).toFixed(1)}%　success@5 ${(s5 * 100).toFixed(1)}%　MRR ${mrr.toFixed(3)}`;
  if (stats.missing.length) {
    console.log(`  ⚠ 用例里的期望 id 不在库中（已归档？更新 golden）：${[...new Set(stats.missing)].join(', ')}`);
  }
  assert(s5 >= gate.successAt5, `${detail}｜success@5 低于 ${gate.successAt5}`);
  assert(mrr >= gate.mrr, `${detail}｜MRR 低于 ${gate.mrr}`);
  console.log(`  ${detail}`);
});

await done('召回回归');
