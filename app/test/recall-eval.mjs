// test/recall-eval.mjs — 验收 6：20 个真实提问，看 top3 里有没有正确条目。
// 跑法：node test/recall-eval.mjs
import { apply } from '../lib/index.js';

const defs = new Map();
const ctx = {
  tools: { get: (n) => defs.get(n), register: (d) => { defs.set(d.name, d); return () => {}; } },
  systemPrompt: { section: () => {} },
  on: () => {},
};
apply(ctx, { dshHome: '/home/zgy/.dsh', projectDir: '.dsh-meow', workspaces: ['/home/zgy/.dsh/whale-work'] });
const exec = { agent: { session: { header: { cwd: '/home/zgy/.dsh/whale-work', id: 'eval' } } } };

// 每条：[提问, 正确答案的 id 前缀...]
const CASES = [
  ['restic 备份怎么跑的', ['mx2ukdlz']],
  ['会话视图插件还差什么没验证', ['0mx2p72gk']],
  ['thinking-guard 为什么要改写 block 而不是吞掉 delta', ['0mx2q0t33', '0mx2q0rg9']],
  ['dsh 怎么判断插件真的激活了', ['0mx2qixc8', '0mx2q4t98']],
  ['session 文件解压出来只有几百字节怎么办', ['0mx2qiz87']],
  ['抽帧失败的时候怎么写观看记录', ['0mwxlbgmy']],
  ['养号一天投几个币合适', ['0mwyx67qx', '0mx09nl9z']],
  ['B 站那些大肥鱼账号是怎么回事', ['0mwuz9iwd', '0mwuml1ya']],
  ['小鲸夜班的作息和固定动作', ['0mwnevv2i', '0mx1y3vsl']],
  ['发评论之前要注意什么', ['0mwxel8tz']],
  ['私人日记的正确写法', ['0mwxmcvd0']],
  ['主人说我写得太 AI 太不像人', ['0mwywwvdo']],
  ['notify 为什么不推送', ['0mwz2khx6']],
  ['dsh web 本地监听哪个端口', ['0mx2oxkt6']],
  ['冷启动为什么必须用户先说话', ['0mx2qm5og']],
  ['写集合相似度函数踩了什么坑', ['0mx2q0xfg']],
  ['硬中断流为什么会把会话搞死', ['0mx2qitq3']],
  ['思考退化重复怎么治', ['0mx2q0rg9', '0mx2qj360']],
  ['陌生人在评论区回复我要不要回', ['0mwvyykrb']],
  ['英文碎片检测正则误伤了什么', ['0mx2tt4sf']],
];

let hit = 0;
const times = [];
const misses = [];
for (const [q, expect] of CASES) {
  const t0 = performance.now();
  const out = String(await defs.get('mem_recall').execute({ query: q, maxHits: 3 }, exec));
  const ms = performance.now() - t0;
  times.push(ms);
  const ok = expect.some((e) => out.includes(e));
  if (ok) hit += 1;
  else misses.push({ q, expect, out: out.split('\n').slice(0, 6).join('\n') });
  console.log(`${ok ? '✓' : '✗'} ${ms.toFixed(0).padStart(4)}ms  ${q}`);
  if (!ok) {
    for (const line of out.split('\n').filter((l) => l.startsWith('[')).slice(0, 3)) console.log(`      ${line.slice(0, 110)}`);
  }
}

const sorted = [...times].sort((a, b) => a - b);
const p95 = sorted[Math.floor(sorted.length * 0.95)];
console.log(`\n命中 ${hit}/${CASES.length}`);
console.log(`耗时：中位 ${sorted[Math.floor(sorted.length / 2)].toFixed(0)}ms / p95 ${p95.toFixed(0)}ms / 最大 ${Math.max(...times).toFixed(0)}ms`);
if (misses.length) {
  console.log(`\n没命中 ${misses.length} 条，完整首块：`);
  for (const m of misses) console.log(`\n--- ${m.q}\n期望 ${m.expect.join('/')}\n${m.out}`);
}
process.exitCode = hit >= 15 ? 0 : 1;
