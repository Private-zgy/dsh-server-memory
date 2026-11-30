#!/usr/bin/env node
// scripts/eval.mjs — 召回回归评测。改打分/门槛前后都跑一遍，别靠手感。
//
// 用法：
//   node scripts/eval.mjs
//   node scripts/eval.mjs --db /path/to/memory.db --golden fixtures/golden.json
//   node scripts/eval.mjs --json          # 只输出 JSON，给 CI 用
//
// 指标：success@1 / success@5 / MRR。门槛写在 golden.json 的 gate 里，
// 不达标退出码 1（可以直接挂进 CI 或 pre-commit）。
import { readFileSync, existsSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, '..');

function argOf(name, fallback) {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : fallback;
}

const dbPath = argOf('db', process.env.DSH_MEMORY_DB
  || '/home/zgy/.dsh/whale-work/.dsh-meow/memory.db');
const goldenPath = argOf('golden', join(ROOT, 'fixtures', 'golden.json'));
const asJson = process.argv.includes('--json');

if (!existsSync(dbPath)) {
  console.error(`记忆库不存在：${dbPath}`);
  process.exit(2);
}

const golden = JSON.parse(readFileSync(goldenPath, 'utf8'));
const { Store } = await import(join(ROOT, 'app', 'lib', 'db.js'));
const { rank } = await import(join(ROOT, 'app', 'lib', 'index.js'));

const store = new Store(dbPath, {});
const rows = store.allActive();
const byId = new Map(rows.map((r) => [String(r.id).slice(0, 8), r]));

// 模拟真实注入决策：rank → 相对门槛 cutoff = max(injectMinScore, best × injectRelCutoff)。
// 评测必须按这条真口径算，否则「rank 有分数」和「会不会真注入」是两件事。
const INJECT_MIN = 10; // 与 lib/index.js 的 recall.injectMinScore 默认值保持一致
const REL_CUTOFF = 0.75;

function injected(q) {
  let hits = rank(rows, q, { topK: 8, injectMinScore: INJECT_MIN });
  if (!hits.length) return [];
  const best = hits[0].score;
  const cutoff = Math.max(INJECT_MIN, best * REL_CUTOFF);
  return hits.filter((h) => h.score >= cutoff).slice(0, 5);
}

const results = [];
let hit1 = 0;
let hit5 = 0;
let mrrSum = 0;

for (const c of golden.cases) {
  const hits = injected(c.q);
  const top = hits.slice(0, 5).map((h) => ({ id8: String(h.row.id).slice(0, 8), score: h.score }));

  let ok = false;
  let rankAt = 0;
  if (c.want) {
    const idx = top.findIndex((h) => h.id8 === c.want);
    if (idx >= 0) { ok = true; rankAt = idx + 1; }
  } else {
    // 负例：前 5 条里一条都不该有（阈值 0 时也要求没有强命中，靠 injectMinScore 兜底）
    ok = top.length === 0;
    if (ok) rankAt = 1;
  }

  if (ok) { hit5 += 1; mrrSum += 1 / rankAt; if (rankAt === 1) hit1 += 1; }
  results.push({
    q: c.q,
    want: c.want ?? '(none)',
    ok,
    rankAt: rankAt || null,
    note: c.note ?? '',
    missing: c.want && !byId.has(c.want) ? '期望条目不在库里（已归档/被删？更新 golden）' : '',
    top: top.map((t) => `${t.id8}:${t.score.toFixed(2)}`),
  });
}

const n = golden.cases.length;
const successAt1 = hit1 / n;
const successAt5 = hit5 / n;
const mrr = mrrSum / n;
const gate = golden.gate ?? { successAt5: 0.85, mrr: 0.75 };
const pass = successAt5 >= gate.successAt5 && mrr >= gate.mrr;

if (asJson) {
  console.log(JSON.stringify({ dbPath, n, successAt1, successAt5, mrr, gate, pass, results }, null, 2));
} else {
  console.log(`库：${dbPath}（active ${rows.length} 条）`);
  console.log(`用例：${n} 条\n`);
  for (const r of results) {
    const flag = r.ok ? '✓' : '✗';
    console.log(`${flag} @${r.rankAt ?? '-'} ${r.q}`);
    if (!r.ok) {
      console.log(`    期望 ${r.want}，实际 ${r.top.join(' ') || '（无命中）'}${r.note ? `｜${r.note}` : ''}`);
      if (r.missing) console.log(`    ⚠ ${r.missing}`);
    }
  }
  console.log('');
  console.log(`success@1 ${(successAt1 * 100).toFixed(1)}%　success@5 ${(successAt5 * 100).toFixed(1)}%　MRR ${mrr.toFixed(3)}`);
  console.log(`门槛：success@5 ≥ ${gate.successAt5}　MRR ≥ ${gate.mrr}　→ ${pass ? '通过' : '不达标'}`);
}

process.exit(pass ? 0 : 1);
