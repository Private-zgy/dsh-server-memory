// lib/resident.js — 常驻段（AGENTS.md §2/§3）里的「受管块」。
//
// 设计取舍：主人手写的行一个字都不动，自动生成的内容只活在
//   <!-- memory:auto:begin --> … <!-- memory:auto:end -->
// 之间。块不存在就追加到段尾，存在就只换块内。这样「机器生成」和
// 「主人手写」永远分得清，误覆盖也不可能发生。

export const AUTO_BEGIN = '<!-- memory:auto:begin -->';
export const AUTO_END = '<!-- memory:auto:end -->';
export const AUTO_HINT = '> 以下由 dsh-server-memory v2 从记忆库生成，手改会在下次同步时被覆盖。';

/** 把段落正文拆成「块外」与「块内」。没有块时 found=false、outer=全文。 */
export function splitAuto(body) {
  const text = String(body ?? '');
  const i = text.indexOf(AUTO_BEGIN);
  const j = text.indexOf(AUTO_END);
  if (i < 0 || j < 0 || j < i) return { found: false, outer: text, inner: '' };
  return {
    found: true,
    outer: (text.slice(0, i) + text.slice(j + AUTO_END.length)),
    inner: text.slice(i + AUTO_BEGIN.length, j),
  };
}

/** 用新的块内内容重建段落；outer 原样保留（含空白），只保证块前后各一空行。 */
export function joinAuto(outer, innerLines) {
  const head = String(outer ?? '').replace(/\s+$/, '');
  const block = [AUTO_BEGIN, AUTO_HINT, '', ...innerLines, AUTO_END].join('\n');
  return head.length ? `${head}\n\n${block}` : block;
}

// ---------------------------------------------------------------- 去重
const PUNCT = /[\s·、，。！？；：""''（）()《》【】\[\]{}<>|/\\*#`~!@$%^&+=,.:;?'"-]+/g;

export function normalizeLine(s) {
  return String(s ?? '').toLowerCase().replace(PUNCT, '');
}

/** 中文按 bigram、英文按词切，用于粗糙但够用的相似度。 */
export function gramsOf(s) {
  const t = normalizeLine(s);
  const out = new Set();
  const cjk = t.match(/[\u4e00-\u9fff]+/g) ?? [];
  for (const run of cjk) {
    if (run.length === 1) out.add(run);
    for (let i = 0; i + 1 < run.length; i += 1) out.add(run.slice(i, i + 2));
  }
  for (const w of t.match(/[a-z0-9_.\/-]{2,}/g) ?? []) out.add(w);
  return out;
}

export function similarity(a, b) {
  const ga = gramsOf(a);
  const gb = gramsOf(b);
  if (!ga.size || !gb.size) return 0;
  let hit = 0;
  for (const g of ga) if (gb.has(g)) hit += 1;
  return hit / Math.min(ga.size, gb.size);
}

/**
 * 手写行优先：与块外任一行相似度 ≥ threshold 的条目不再重复生成。
 * 返回 {kept, dropped:[{item, why}]}。
 */
export function dropDuplicates(items, outerText, threshold = 0.5) {
  const handGrams = (String(outerText ?? '').split('\n').map((l) => l.trim()).filter((l) => l && !l.startsWith('#')));
  const kept = [];
  const dropped = [];
  for (const it of items) {
    const text = it.content ?? '';
    let worst = 0;
    let worstLine = '';
    for (const line of handGrams) {
      const sim = similarity(text, line);
      if (sim > worst) { worst = sim; worstLine = line; }
    }
    if (worst >= threshold) dropped.push({ item: it, why: `和手写行重了（${(worst * 100).toFixed(0)}%）：${worstLine.slice(0, 40)}` });
    else kept.push(it);
  }
  return { kept, dropped };
}

/** 段内互相去重：两条内容高度重叠时只留一条（重要度高、更新新的优先）。 */
export function dropInternalDuplicates(items, threshold = 0.6) {
  const sorted = [...items].sort((a, b) => (b.importance ?? 1) - (a.importance ?? 1)
    || String(b.updated_at ?? '').localeCompare(String(a.updated_at ?? '')));
  const kept = [];
  const dropped = [];
  for (const it of sorted) {
    const same = kept.find((k) => similarity(k.content, it.content) >= threshold);
    if (same) dropped.push({ item: it, why: `与已有条目重复（${same.id.slice(0, 8)}）` });
    else kept.push(it);
  }
  return { kept, dropped };
}

// -------------------------------------------------------------- 渲染
const LEVEL_ORDER = ['rules', 'fact', 'lesson', 'topic', 'user', 'soul'];
const LEVEL_CN = { rules: '准则', fact: '事实', lesson: '教训', topic: '来龙去脉', user: '画像', soul: '自我', project: '项目' };

function oneLine(s, max = 160) {
  const t = String(s ?? '').replace(/\s+/g, ' ').trim();
  return t.length > max ? `${t.slice(0, max - 1)}…` : t;
}

/** 条目 → markdown 行（一条一行，带短 id 便于以后 mem_read 定位）。 */
export function renderItems(items, { maxPerLevel = 12 } = {}) {
  const byLevel = new Map();
  for (const it of items) {
    const lv = it.level ?? 'fact';
    if (!byLevel.has(lv)) byLevel.set(lv, []);
    byLevel.get(lv).push(it);
  }
  const out = [];
  for (const lv of LEVEL_ORDER) {
    const list = byLevel.get(lv);
    if (!list || !list.length) continue;
    list.sort((a, b) => (b.importance ?? 1) - (a.importance ?? 1) || (b.updated_at ?? 0) - (a.updated_at ?? 0));
    const shown = list.slice(0, maxPerLevel);
    if (out.length) out.push('');
    out.push(`**${LEVEL_CN[lv] ?? lv}**`);
    for (const it of shown) {
      const shortId = String(it.id ?? '').split('-')[0];
      out.push(`- ${oneLine(it.content)} \`${shortId}\``);
    }
    if (list.length > shown.length) out.push(`- （另有 ${list.length - shown.length} 条同类，用 mem_recall 检索）`);
  }
  return out;
}

/** 块内行数/字节，供体检与日志用。 */
export function blockStats(body) {
  const { found, inner } = splitAuto(body);
  const lines = inner.split('\n').filter((l) => l.trim());
  return { found, lines: lines.length, bytes: Buffer.byteLength(inner, 'utf8') };
}
