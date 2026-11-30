// 记忆库体检：把「规范」写成可跑出来的清单，而不是贴在墙上的口号。
//
// 七层语义（沿用 meow，不改）：
//   soul  身份/底色       user  主人画像      project 项目档案
//   fact  当前就是这样     lesson 踩过的坑     topic 来龙去脉   rules 不许违反
// 一条记忆放错层，就是「将来搜不到」或「每轮都塞进来」——lint 专门抓这个。
import { LEVELS, parseKeywords, isGlobalProject, normalizeProject } from './db.js';
import { similarity } from './resident.js';

const MAX_KEYWORDS = 13;
const MAX_CONTENT = 1200;
const LONG_TITLE = 120;

export const CODES = {
  no_keywords: { sev: 'warn', label: '没有关键词', fix: '补 8–13 个检索词，否则永远搜不到它' },
  too_many_keywords: { sev: 'info', label: '关键词超过 13 个', fix: '砍到 13 个以内，多了会稀释命中' },
  empty_content: { sev: 'error', label: '正文是空的', fix: '补内容或标 archived' },
  content_long: { sev: 'info', label: '正文过长', fix: '长于 1200 字就拆成 topic + 若干 fact' },
  truncated: { sev: 'warn', label: '正文像是被截断', fix: '「…」或 [...] 结尾 → 补全，否则等于残片' },
  no_title: { sev: 'info', label: 'project 条目没标题', fix: 'project 层靠 title 分类，补一行' },
  long_title: { sev: 'info', label: '标题过长', fix: `压到 ${LONG_TITLE} 字内，细节放进正文` },
  bad_project: { sev: 'error', label: '项目名对不上', fix: '改写成库里已存在的项目名，或填「全局」' },
  bad_importance: { sev: 'error', label: '重要度越界', fix: '只允许 1–4' },
  duplicate: { sev: 'warn', label: '和另一条几乎重复', fix: '合并成一条，旧的标 archived' },
  cross_level: { sev: 'info', label: '放错层了（疑似）', fix: '「以后要这么做」→ rules；「当时为什么」→ topic' },
};

// 只认强信号，且只看开头 80 字：fact 里随口一个「必须」不算规矩。
const CROSS_HINTS = [
  { re: /^(以后|下次|一律|禁止|不许|别再|务必|切记)|(必须|不要)再/, want: 'rules', why: '读起来是规矩，却不在 rules 层' },
  { re: /^(当时|原因是|为什么要)|(决策|权衡|之所以|因为.*所以)/, want: 'topic', why: '读起来是来龙去脉，却不在 topic 层' },
];

function textOf(row) {
  return `${row.title ?? ''}\n${row.content ?? ''}`;
}

/**
 * @returns {{items: Array, codes: Object, total: number, projects: string[]}}
 * items: [{level, id, title, issues: [{code, sev, msg}]}]
 */
export function runLint(store, opts = {}) {
  const { level: onlyLevel, limit = 200, dupThreshold = 0.85, status = 'active' } = opts;
  const projects = store.projectNames();
  const levels = onlyLevel ? LEVELS.filter((l) => l === onlyLevel) : LEVELS;
  const items = [];
  const codeCount = {};
  const byLevel = {};
  let scanned = 0;

  for (const level of levels) {
    const rows = store.list(level, { status, limit: 5000 });
    byLevel[level] = rows.length;
    const pool = [];

    for (const row of rows) {
      scanned += 1;
      const issues = [];
      const kws = parseKeywords(row.keywords);
      const content = String(row.content ?? '');
      const title = String(row.title ?? '');

      if (!kws.length) issues.push({ code: 'no_keywords' });
      else if (kws.length > MAX_KEYWORDS) issues.push({ code: 'too_many_keywords', msg: `${kws.length} 个` });
      if (!content.trim()) issues.push({ code: 'empty_content' });
      if (content.length > MAX_CONTENT) issues.push({ code: 'content_long', msg: `${content.length} 字` });
      if (/(…|\.\.\.|\[\.\.\.\]|\[…\])$/.test(content.trim())) issues.push({ code: 'truncated' });
      if (!title.trim() && level === 'project') issues.push({ code: 'no_title' });
      if (title.length > LONG_TITLE) issues.push({ code: 'long_title', msg: `${title.length} 字` });
      const imp = Number(row.importance ?? 2);
      if (!Number.isFinite(imp) || imp < 1 || imp > 4) issues.push({ code: 'bad_importance', msg: String(row.importance) });

      const proj = normalizeProject(row.project ?? row.goal);
      if (level !== 'project' && proj && !isGlobalProject(proj)) {
        const names = proj.split(/[,，、\s]+/).filter(Boolean);
        const unknown = names.filter((n) => !projects.includes(n));
        if (unknown.length) issues.push({ code: 'bad_project', msg: unknown.join(',') });
      }

      // 层放错的粗判：只看 rules/topic 之外的两层，避免噪音
      if (level === 'fact' || level === 'lesson' || level === 'topic') {
        const head = textOf(row).slice(0, 80);
        const hit = CROSS_HINTS.find((h) => h.want !== level && h.re.test(head));
        if (hit) issues.push({ code: 'cross_level', msg: `${hit.why}（建议 ${hit.want}）` });
      }

      if (issues.length) {
        items.push({ level, id: row.id, title: title.slice(0, 60), issues });
        for (const it of issues) codeCount[it.code] = (codeCount[it.code] || 0) + 1;
      }
      pool.push({ id: row.id, text: textOf(row).slice(0, 600), title: title.slice(0, 40) });
    }

    // 层内查重：只比前 600 字，够用且快
    for (let i = 0; i < pool.length; i += 1) {
      for (let j = i + 1; j < pool.length; j += 1) {
        const sim = similarity(pool[i].text, pool[j].text);
        if (sim < dupThreshold) continue;
        const hit = items.find((x) => x.id === pool[j].id);
        const entry = hit || { level, id: pool[j].id, title: pool[j].title, issues: [] };
        entry.issues.push({ code: 'duplicate', msg: `与 ${pool[i].id.slice(0, 10)} 相似度 ${sim.toFixed(2)}` });
        if (!hit) items.push(entry);
        codeCount.duplicate = (codeCount.duplicate || 0) + 1;
      }
    }
  }

  items.sort((a, b) => {
    const rank = (x) => (x.issues.some((i) => i.code === 'empty_content' || i.code === 'bad_project') ? 0 : 1);
    return rank(a) - rank(b) || a.level.localeCompare(b.level);
  });

  return {
    scanned,
    byLevel,
    total: items.length,
    codes: codeCount,
    projects,
    items: items.slice(0, limit),
    legend: CODES,
  };
}
