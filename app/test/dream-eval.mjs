// test/dream-eval.mjs — 验收 7：dream 日志写明「合并x / 标记stale y / 新入常驻z」，
// 且前后 active 总数之差 = 合并数 + stale 数。全程在 /tmp 的库副本上跑，不碰真库。
import { cpSync, mkdirSync, rmSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';

const BENCH = '/tmp/dreambench';
const WS = `${BENCH}/ws`;
rmSync(BENCH, { recursive: true, force: true });
mkdirSync(`${WS}/.dsh-meow`, { recursive: true });
cpSync('/home/zgy/.dsh/whale-work/.dsh-meow/memory.db', `${WS}/.dsh-meow/memory.db`);
const dbPath = `${WS}/.dsh-meow/memory.db`;

const { apply } = await import('../lib/index.js');
const defs = new Map();
apply(
  { tools: { get: (n) => defs.get(n), register: (d) => { defs.set(d.name, d); return () => {}; } }, systemPrompt: { section: () => {} }, on: () => {}, },
  { dshHome: '/home/zgy/.dsh', projectDir: '.dsh-meow', workspaces: [WS], dream: { enabled: false } },
);
const exec = { agent: { session: { header: { cwd: WS, id: 'dream-eval' } } } };
const call = (n, a) => Promise.resolve(defs.get(n).execute(a, exec)).then(String);

// 造料：两条几乎重复的 fact + 一条 180 天没动的低重要度 fact
console.log(await call('记住', {
  level: 'fact', content: 'dream 测试：这条与下一条几乎重复，用来验证合并逻辑，内容里塞一些足够长的字避免被长度门槛挡掉。',
  project: 'zgy-server', importance: 2, keywords: 'dream 合并 测试', confirm: true,
}));
console.log(await call('记住', {
  level: 'fact', content: 'dream 测试：这条与上一条几乎重复，用来验证合并逻辑，内容里塞一些足够长的字避免被长度门槛挡掉。',
  project: 'zgy-server', importance: 1, keywords: 'dream 合并 测试', confirm: true,
}));
console.log(await call('记住', {
  level: 'fact', content: '很久以前的一条低重要度事实，应该被 dream 标成 stale。',
  project: 'zgy-server', importance: 1, keywords: '陈旧 过时', confirm: true,
}));

// 把第三条的 updated_at 改到 180 天前
const raw = new DatabaseSync(dbPath);
raw.exec('PRAGMA busy_timeout = 5000');
const old = Date.now() - 180 * 86400000;
const target = raw.prepare("SELECT id FROM fact WHERE content LIKE '很久以前%' ORDER BY created_at DESC LIMIT 1").get();
raw.prepare('UPDATE fact SET updated_at = ? WHERE id = ?').run(old, target.id);
raw.close();

const activeCount = () => {
  const d = new DatabaseSync(dbPath);
  const n = d.prepare("SELECT count(*) c FROM fact WHERE status='active'").get().c;
  d.close();
  return n;
};
console.log('\n--- 预演 ---');
console.log(await call('dream', {}));

const before = activeCount();
console.log('\n--- 落盘 ---');
const out = await call('dream', { confirm: true });
console.log(out);
const after = activeCount();

const d = new DatabaseSync(dbPath);
const log = d.prepare('SELECT run_at, summary, changes FROM dream_log ORDER BY run_at DESC LIMIT 1').get();
d.close();
console.log('\n--- 日志 ---');
console.log('summary:', log?.summary);
const ch = JSON.parse(log?.changes ?? '{}');
console.log(`明细：合并 ${ch.merged?.length} / stale ${ch.staled?.length} / 常驻 ${ch.resident?.length}`);
console.log(`active fact：${before} → ${after}（差 ${before - after}）`);
const expectDiff = (ch.merged?.length ?? 0) + (ch.staled?.length ?? 0);
console.log(`对账：${before - after === expectDiff ? '✅ 差数 = 合并 + stale' : `❌ 差 ${before - after} ≠ ${expectDiff}`}`);
console.log(`日志串是否符合要求（含三项）：${/合并 \d+.*stale \d+.*常驻 \d+/.test(log?.summary ?? '') ? '✅' : '❌'}`);
