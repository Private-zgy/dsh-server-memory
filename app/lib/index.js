// dsh-server-memory v2 — 一个插件同时管「常驻段」与「档案」。
// M1：连 .dsh-meow/memory.db（复用 meow schema，不迁移）+ 工具读写 + AGENTS.md 安全写。
// M2 起叠加：首轮快照、关键词召回、dream、压缩重注入。
import { existsSync, statSync } from 'node:fs';
import { Store, LEVELS, LEVEL_META, levelHint, levelTable, parseKeywords, normalizeProject, projectMatches, GLOBAL_PROJECT } from './db.js';
import { agentsPathOf, resolveWorkspace, workspaceOf, sessionIdOf, DEFAULTS, fileOk, dbPathFor } from './paths.js';
import { residentStats, updateResident, readAgents, sectionsOf } from './agents.js';
import { splitAuto, joinAuto, dropDuplicates, dropInternalDuplicates, renderItems, blockStats, similarity } from './resident.js';
import { findSection } from './agents.js';
import {
  buildSnapshot, buildRecallText, buildReplayText, hasLiveSnapshot, hasSnapshot, latestUserText, recallMessage, replayMessage,
  recentText, snapDiag, snapshotMessage, spliceSnapshot, textOf,
  hasLiveForm,
} from './inject.js';
import { runDream, logDream } from './dream.js';
import { assertClean, redactText, guardSummary, scanText } from './guard.js';
import { registerApi } from './api.js';
import { runLint, CODES } from './lint.js';
import {
  statePathOf, readState, writeState, hasReflect, reflectMessage, buildReflectText,
  JUDGE_SYSTEM, judgeMessages, parseVerdict, buildReflectTaskText, reflectTaskMessage, scanTurnEvents,
} from './reflect.js';
import { applyOverlay } from './config-store.js';

const APP_DIR = '/mnt/data/apps/deepseek-harness/app';

async function loadDefineTool() {
  try {
    const mod = await import('@deepseek-ai/dsh-tools');
    if (typeof mod.defineTool === 'function') return mod.defineTool;
  } catch { /* fall through */ }
  const mod = await import(`file://${APP_DIR}/node_modules/@deepseek-ai/dsh-tools/lib/index.js`);
  if (typeof mod.defineTool !== 'function') throw new Error('defineTool not found in @deepseek-ai/dsh-tools');
  return mod.defineTool;
}

const defineTool = await loadDefineTool();

async function loadCreateUserMessage() {
  const candidates = [
    '@deepseek-ai/dsh-llm',
    `file://${APP_DIR}/node_modules/@deepseek-ai/dsh-llm/lib/index.js`,
  ];
  for (const spec of candidates) {
    try {
      const mod = await import(spec);
      if (typeof mod.createUserMessage === 'function') return mod.createUserMessage;
    } catch { /* next */ }
  }
  return undefined;
}

const createUserMessage = await loadCreateUserMessage();

const TEXT_OUTPUT = () => ({
  schema: { type: 'string' },
  render: (_args, value) => [{ type: 'text', text: value == null ? '' : String(value) }],
});

// ---------------------------------------------------------------- config

function configOf(raw = {}) {
  return {
    dshHome: raw.dshHome ?? DEFAULTS.dshHome,
    projectDir: raw.projectDir ?? DEFAULTS.projectDir,
    dbName: raw.dbName ?? DEFAULTS.dbName,
    workspaces: raw.workspaces ?? [],
    recall: {
      minHits: Number(raw.recall?.minHits ?? 1),
      minCoverage: Number(raw.recall?.minCoverage ?? 0),
      topK: Number(raw.recall?.topK ?? 8),
      halfLifeDays: Number(raw.recall?.halfLifeDays ?? 120),
      importanceBoost: Number(raw.recall?.importanceBoost ?? 0.18),
      includeArchived: Boolean(raw.recall?.includeArchived ?? false),
      injectEnabled: raw.recall?.injectEnabled ?? true,
      injectTopK: Number(raw.recall?.injectTopK ?? 2),
      // 每轮注入的字符预算：宁可少塞一条，也别把上下文撑满。一条记忆正文通常 200–400 字。
      injectBudgetChars: Number(raw.recall?.injectBudgetChars ?? 900),
      // 要点模式：每条只注入一句要点 + id8，正文按需 mem_read（3 条 744 字 → 约 240 字）
      briefMode: raw.recall?.briefMode ?? true,
      briefChars: Number(raw.recall?.briefChars ?? 60),
      // 绝对门槛：2026-11-30 用 158 条真库标定——15 条正例 top1 最低 21.64，
      // 3 条负例最高 7.79，中间是空档，取 10 落在空档里（分数尺度是 BM25+长度归一后
      // 的绝对值，加新特征时这个数要重标；标定方法就是 scripts/eval.mjs 跑正负例分布）。
      injectMinScore: Number(raw.recall?.injectMinScore ?? 5),
    // 核心词闸：query 里最"重"的那几个 token 至少要命中 2 个，否则就是蹭词面。
    // 标定依据（166 条真库）：该召回的口语提问 best 8.1~21.5 core≥2，
    // 噪声（明天会下雨吗 8.02 / 晚上吃什么 4.53 / 这个字怎么读 4.27）全是 core=1 —— 分数分不开，core 能分开。
    minCoreHits: Number(raw.recall?.minCoreHits ?? 2),
      // 作用域：true=按「全局 + 当前项目」排序（别的项目降权），false=老行为（不分作用域）
      projectScope: raw.recall?.projectScope ?? true,
      // 会话级：本会话写过、被压缩挤掉的记忆回放几条（关掉就不回放）
      replayEnabled: raw.recall?.replayEnabled ?? true,
      replayMax: Number(raw.recall?.replayMax ?? 3),
      crossProjectFactor: Number(raw.recall?.crossProjectFactor ?? 0.45),
      // 会话作用域：同会话写的条目加权、别的会话的乘折扣（不清零，长期事实仍要跨会话用）。
      // 主人 2026-12-01 09:47 报「新开会话召回的是别的会话的内容」，就是这条没接。
      sessionScope: raw.recall?.sessionScope ?? true,
      sameSessionFactor: Number(raw.recall?.sameSessionFactor ?? 1.15),
      crossSessionFactor: Number(raw.recall?.crossSessionFactor ?? 0.55),
      // 新会话头一轮不召回：首轮只有一句开场白，召回出来的必然是别的会话的过程细节，
      // 只会把模型带偏；从第二轮起再按正常流程召回。
      skipFirstTurn: raw.recall?.skipFirstTurn ?? true,
      // 相对门槛：低于「本轮回合最高分 × 该比例」的条目一律不注入。
      // 绝对门槛挡不住「全都很低分但都过线」的情况，相对门槛才是防噪声注入的那道闸。
      injectRelCutoff: Number(raw.recall?.injectRelCutoff ?? 0.75),
    },
    resident: {
      maxBytes: Number(raw.resident?.maxBytes ?? 64 * 1024),
      autoWrite: raw.resident?.autoWrite ?? true,
      hostProjects: raw.resident?.hostProjects ?? ['zgy-server'],
      minImportance: Number(raw.resident?.minImportance ?? 3),
      dedupeThreshold: Number(raw.resident?.dedupeThreshold ?? 0.5),
      maxPerLevel: Number(raw.resident?.maxPerLevel ?? 12),
    },
    // ---- 安全边界（主人 2026-11-30 22:59 要求「安全边界需要指定」）
    // 边界是显式的：拦什么写在 lib/guard.js 的规则表里，放行哪条写在 allowRules 里。
    // 想临时放行某条误伤规则：配置 guard.allowRules = ['kv-secret']。
    guard: {
      enabled: raw.guard?.enabled ?? true,
      maxChars: Number(raw.guard?.maxChars ?? 8000),
      allowRules: Array.isArray(raw.guard?.allowRules) ? raw.guard.allowRules.map(String) : [],
      blockOnGarbled: raw.guard?.blockOnGarbled ?? true,
    },
    write: {
      // 自动合并：新建时若库里有够像的条目（同层），直接并进去而不是新增
      autoMerge: raw.write?.autoMerge ?? true,
      autoMergeSim: Number(raw.write?.autoMergeSim ?? 0.6),
    },
    dream: {
      enabled: raw.dream?.enabled ?? true,
      idleMinutes: Number(raw.dream?.idleMinutes ?? 180),
      // 只在非高峰时段整理（本地小时；start > end 视为跨午夜；start === end 视为全天）
      // 默认 0:00–8:00 —— DeepSeek 闲时价窗口，白天整理纯烧钱。
      windowStart: Number(raw.dream?.windowStart ?? 0),
      windowEnd: Number(raw.dream?.windowEnd ?? 8),
      // 同一个夜间窗口只整理一次：整理本身幂等，跑第二遍没东西可合，
      // 白烧 token（主人 2026-11-30 20:05 问「会不会一直合并」后的加固）。
      oncePerWindow: raw.dream?.oncePerWindow ?? true,
      checkMinutes: Number(raw.dream?.checkMinutes ?? 5),
      mergeThreshold: Number(raw.dream?.mergeThreshold ?? 0.72),
      staleDays: Number(raw.dream?.staleDays ?? 120),
      staleMaxImportance: Number(raw.dream?.staleMaxImportance ?? 1),
      syncResident: raw.dream?.syncResident ?? true,
    },
    reflect: {
      enabled: raw.reflect?.enabled ?? true,
      // 'model' = 每轮结束问模型（默认）；'interval' = 老的按小时；'both' = 两者都要
      mode: String(raw.reflect?.mode ?? 'model'),
      hours: Number(raw.reflect?.hours ?? 6),
      minTurns: Number(raw.reflect?.minTurns ?? 2),
      // 模型判断的前置筛：本轮至少这么多步工具调用、文本至少这么长，才值得花一次判断
      minToolSteps: Number(raw.reflect?.minToolSteps ?? 2),
      minChars: Number(raw.reflect?.minChars ?? 40),
      judgeMaxTokens: Number(raw.reflect?.judgeMaxTokens ?? 256),
      judgeTimeoutMs: Number(raw.reflect?.judgeTimeoutMs ?? 8000),
      // 同一会话两次反思的最小间隔（分钟）。主人 2026-11-30 19:36 要求「反思要有阈值，
      // 不能每轮都反思」——原来归零导致 19:28/19:32/19:35/19:36 连排四次，太吵。
      quietMinutes: Number(raw.reflect?.quietMinutes ?? 30),
      // 同一个会话里，距上次反思至少要跨过这么多个 turn，不足就整轮不做反思。
      minTurnsBetween: Number(raw.reflect?.minTurnsBetween ?? 2),
      // 硬阈值：一轮里工具步数到这么多才「干完活自动反思」。
      // 7 → 12：7 步太容易到，几乎每轮都过线，等于没有阈值。
      autoToolSteps: Number(raw.reflect?.autoToolSteps ?? 12),
      // 自动通道还要看本轮体量：正文去掉空白后少于这么多字，说明这轮就是问一句答一句，
      // 没什么可记的，不值得花一次反思（模型判断通道仍可覆盖）。
      autoMinChars: Number(raw.reflect?.autoMinChars ?? 600),
    },
    log: raw.log ?? true,
  };
}

// ------------------------------------------------------------- store cache

const stores = new Map();

// 运行态（面板/胶囊用）：本进程从什么时候起、每个会话最后一次注入都发生了什么。
// 纯内存，重启即清零——「有没有在跑」问的就是这个。
const RUNTIME_MAX = 40;
export const runtime = { bootAt: Date.now(), lastAt: 0, sessions: new Map(), reflect: { injectedAt: 0, writtenAt: 0, lastWhy: '' } };

// 反思「投递中 / 已完成」的对外状态：胶囊靠它显示 ▸ 进行中… / ▸ 已完成，
// 与 meow 的 notice.reflect.running / notice.reflect.done 一个观感。
function markReflectInjected(why) {
  runtime.reflect = { injectedAt: Date.now(), writtenAt: 0, lastWhy: why || '' };
}
export function markMemoryWritten(level) {
  const r = runtime.reflect ?? {};
  if (!r.injectedAt) return;
  runtime.reflect = { ...r, writtenAt: Date.now(), writtenLevel: level ?? '' };
}

/**
 * 本会话写过的记忆 id 账本（对齐喵记忆的 inject.writtenSection）：
 * 只记 id + 层级 + 时间，正文永远回库现读——这样别人改过、归档过，回放时看到的都是最新状态。
 * 存在 state 文件里，按会话 id 分桶，每桶最多 40 条。
 */
const WRITTEN_MAX = 40;

export function noteWritten(cfg, sid, level, id) {
  if (!cfg || !sid || !level || !id) return;
  const path = statePathOf(cfg);
  const st = readState(path);
  const map = st.written && typeof st.written === 'object' && !Array.isArray(st.written) ? st.written : {};
  const list = Array.isArray(map[sid]) ? map[sid] : [];
  if (list.some((e) => e && e.id === id)) return;
  list.push({ level, id, at: Date.now() });
  map[sid] = list.slice(-WRITTEN_MAX);
  // 桶太多说明历史会话堆着，留最近 30 个会话的账本
  const keys = Object.keys(map);
  if (keys.length > 30) for (const k of keys.slice(0, keys.length - 30)) delete map[k];
  writeState(path, { ...st, written: map });
}

/**
 * 写入前的近重复扫描：全库 active 里跟这段正文相似度 ≥ thr 的前 limit 条。
 * 喵记忆的 memory_remember 会直接合并；我们不做自动合并（合并是不可逆的，
 * 万一两条其实是一个概念的两种说法就被吃掉了），只把结果摊给调用方看，
 * 由它决定改用 mem_update。
 */
export function nearDup(store, content, { thr = 0.55, limit = 3 } = {}) {
  const text = String(content ?? '').trim();
  if (text.length < 24) return [];
  const out = [];
  for (const lv of LEVELS) {
    if (!store.hasLevel(lv)) continue;
    let rows = [];
    try { rows = store.list(lv, { status: 'active' }); } catch { continue; }
    for (const r of rows) {
      const sim = similarity(text, String(r.content ?? ''));
      if (sim >= thr) out.push({ level: lv, row: r, sim });
    }
  }
  out.sort((a, b) => b.sim - a.sim);
  return out.slice(0, limit);
}

/**
 * 自动合并：把新正文追加到已存在的近重复条目尾部，不再新建。
 * 铁律同 dream——**不丢数据**：旧正文原样保留，新正文另起一段附在后面；
 * 若新正文整段已经被旧正文包含，就只碰 updated_at，正文不动。
 */
export function autoMergeInto(store, level, row, content) {
  const old = String(row?.content ?? '');
  const add = String(content ?? '').trim();
  if (!old || !add) return null;
  if (old.includes(add)) {
    try { store.update(level, row.id, { keywords: parseKeywords(`${(row.keywords ?? []).join(',')}`) }); } catch { /* 只更新关键词失败也无所谓 */ }
    return { row, merged: false };
  }
  const next = `${old}\n\n${add}`;
  try {
    const updated = store.update(level, row.id, { content: next });
    return { row: updated ?? row, merged: true };
  } catch { return null; }
}

function nearDupNote(list) {
  if (!list || !list.length) return '';
  const lines = list.map((h) => `  · ${(h.sim * 100).toFixed(0)}% [${h.level}] ${String(h.row.id).slice(0, 8)} ${snippet(h.row.content, 90)}`);
  return ['库里已有高度相近的条目（写之前先看一眼，能改就别新增）：', ...lines].join('\n');
}

export function writtenOf(cfg, sid) {
  if (!cfg || !sid) return [];
  try {
    const map = readState(statePathOf(cfg)).written;
    const list = map && Array.isArray(map[sid]) ? map[sid] : [];
    return list.filter((e) => e && e.id && e.level);
  } catch { return []; }
}

function noteSession(key, rec) {
  if (!key) return;
  runtime.lastAt = Date.now();
  const prev = runtime.sessions.get(key) ?? { first: Date.now(), turns: 0 };
  runtime.sessions.set(key, { ...prev, ...rec, at: runtime.lastAt, turns: (prev.turns ?? 0) + 1 });
  if (runtime.sessions.size > RUNTIME_MAX) {
    const oldest = runtime.sessions.keys().next().value;
    if (oldest !== undefined && oldest !== key) runtime.sessions.delete(oldest);
  }
}

/**
 * 当前会话「正对哪个项目」：拿工作区路径的末段（以及整条路径）去和库里的项目名比对，
 * 命中就返回项目名，命中不到返回 null（=只按全局口径注入）。
 * 喵记忆记的是 currentProject（由 mem_remember 的 project 参数更新），
 * 我们这里更保守：靠路径判，判不出就当没有项目域，不瞎猜。
 */
/**
 * 非高峰时段判定：只在窗口内整理记忆。
 * start === end 视为全天；start > end 视为跨午夜（比如 22 → 6）。
 * 时间取本地时区（宿主 TZ=Asia/Shanghai），不用 UTC 免得差 8 小时。
 */
export function inDreamWindowOf(dream, now = new Date()) {
  const start = Number(dream?.windowStart);
  const end = Number(dream?.windowEnd);
  if (!Number.isFinite(start) || !Number.isFinite(end)) return true;
  if (start === end) return true;
  const h = now.getHours() + now.getMinutes() / 60;
  return start < end ? h >= start && h < end : h >= start || h < end;
}

export function projectOfWorkspace(store, workspace, query = '') {
  if (!store) return null;
  let names = [];
  try { names = store.projectNames(); } catch { return null; }
  const real = names.filter((n) => n && n !== '全局');
  if (!real.length) return null;
  // 一、工作区路径能直接对上项目名（最硬）：/mnt/data/apps/dsh-server-memory → dsh-server-memory
  const base = String(workspace ?? '').replace(/[\\/]+$/, '').split(/[\\/]/).pop() ?? '';
  const lowerBase = base.toLowerCase();
  const lowerWs = String(workspace ?? '').toLowerCase();
  if (lowerBase) {
    for (const n of real) {
      const ln = String(n).toLowerCase();
      if (ln === lowerBase || lowerBase.includes(ln) || ln.includes(lowerBase)) return n;
      if (lowerWs.includes(`/${ln}`)) return n;
    }
  }
  // 二、路径判不出（比如工作区叫 whale-work），就看这句话里点了哪个项目名。
  //     长名优先，避免 javbox 被 dsh 这种短名抢走。
  const q = String(query ?? '').toLowerCase();
  if (q) {
    const sorted = [...real].sort((a, b) => String(b).length - String(a).length);
    for (const n of sorted) {
      const ln = String(n).toLowerCase();
      if (ln.length >= 3 && q.includes(ln)) return n;
    }
  }
  return null;
}

function storeFor(cfg, exec) {
  const res = resolveWorkspace(exec, cfg);
  if (!res.dbPath) throw new Error('找不到记忆库：会话没有 cwd，config.workspaces 也没有可用的库');
  if (!existsSync(res.dbPath)) {
    throw new Error(`记忆库不存在：${res.dbPath}（v2 不会自动建空库，避免写错项目）`);
  }
  let st = stores.get(res.dbPath);
  if (!st) {
    st = new Store(res.dbPath, {});
    // 老库补一列 superseded_by（取代链），只 ADD COLUMN，不动旧数据
    try {
      const added = st.ensureSchema();
      if (added.length && cfg.log) console.log(`[server-memory] 补列 superseded_by：${added.join(', ')}`);
    } catch (err) {
      if (cfg.log) console.warn('[server-memory] 补列失败（不影响读写）：', err?.message ?? err);
    }
    stores.set(res.dbPath, st);
  }
  return { store: st, workspace: res.workspace, dbPath: res.dbPath };
}

// ------------------------------------------------------------- tokenize

const STOP_CJK = new Set([
  '这个', '那个', '可以', '如果', '因为', '所以', '就是', '已经', '现在', '我们', '你们', '他们',
  '什么', '的话', '一个', '不是', '没有', '还是', '但是', '而且', '这样', '那样', '时候', '东西',
  '地方', '问题', '一下', '怎么', '为什么', '是不是', '有没有', '多少', '哪些', '这里', '那里',
  '好像', '这么', '那么', '只是', '只有', '才有', '一直', '回复', '一句', '两句',
  // A不A 疑问式（「番茄炒蛋要不要放糖」命中过「别只问『要不要做』」那条记忆）：
  // 这类组合是句式骨架，不是词，留着就会把无关条目顶上来。
  '要不', '不要', '会不', '有没', '可不', '该不', '对不', '行不', '好不',
  // 时间与寒暄（2026-12-01 加）：这些词在记忆正文里到处都是（我写记忆必带日期），
  // 文档频率落在「中等」区间，会被当成核心词 → 「今天天气怎么样」这种问候
  // 能刷到 25.8 分直接注入。它们对「该不该召回某条记忆」没有区分度。
  '今天', '明天', '昨天', '后天', '前天', '刚才', '等会', '稍后', '最近',
  '什么时候', '怎么样', '看看', '帮我', '是不是', '能不能', '还需', '需要问',
  '天气', '下雨', '吃什么', '好吃', '好听', '推荐',
]);

// 短语加成专用：含这些虚字的中文片段（「才回复」「回复我」「我一句」）跨过了词边界，
// 3–4 字窗口一滑就滑出来，整段出现在别条正文里纯属巧合，不算「短语命中」。
const VIRTUAL_CJK = new Set([
  ...'的了是我你他她它这在有不个么什怎样才就都也还和与及或对把被从让给但而所以因为如果',
  ...'一二三四五六七八九十吗呢吧啊哦呀嘛着过很太更最再又',
]);

// 单字虚词：只影响 query 侧（文档侧仍然保留，否则正文里的「的」会把词切碎）
const STOP_SINGLE_CJK = new Set([...'的了着过吗呢吧啊哦呀嘛是我你他她它这那和与及或在对把被从让给但而就都也还很太更最再又才个不有没怎样天']);

const CJK_RE = /[\u4e00-\u9fa5]+/g;
const ASCII_RE = /[a-z0-9][a-z0-9_.\-/]{1,}/g;
// 中英/中数混排的交界（「太ai」「渲染390」），bigram 切词会把它切断，这里单独补
const MIX_RE = /[\u4e00-\u9fa5][a-z0-9]{1,20}|[a-z0-9]{1,20}[\u4e00-\u9fa5]/g;

function mixedTokens(s) {
  const out = new Set();
  // 先去掉空白：「太 AI」这种带空格写法也要能配上「太ai」
  for (const m of s.replace(/\s+/g, '').match(MIX_RE) ?? []) out.add(m);
  return out;
}

/** query 侧 token：英文整词 + 中文 bigram + 中英混排交界（去停用词）。 */
export function queryTokens(text) {
  const out = new Set();
  const s = String(text ?? '').toLowerCase();
  for (const w of s.match(ASCII_RE) ?? []) out.add(w);
  for (const run of s.match(CJK_RE) ?? []) {
    // 单字查询（「币」「帧」）要能命中，但单字虚词（的/了/我/你）不能——
    // 否则「的了是我你」这种纯虚词 query 会在长正文里凑出 5 条命中。
    if (run.length === 1) { if (!STOP_SINGLE_CJK.has(run)) out.add(run); continue; }
    if (run.length === 2) { if (!STOP_CJK.has(run)) out.add(run); continue; }
    for (let i = 0; i + 2 <= run.length; i += 1) {
      const bg = run.slice(i, i + 2);
      // 只要 bigram 里有任何一个是虚字就丢掉（原来要求两个都是）：
      // 「气怎」「么样」这种跨词碎片含一个虚字就纯属巧合，留着会把
      // 「今天天气怎么样」顶上 12 分并注入两条无关记忆（2026-12-01 实测）。
      const anyVirtual = STOP_SINGLE_CJK.has(bg[0]) || STOP_SINGLE_CJK.has(bg[1]);
      if (!STOP_CJK.has(bg) && !anyVirtual) out.add(bg);
    }
  }
  for (const t of mixedTokens(s)) out.add(t);
  return out;
}

/** 文档侧 token：同规则，但保留全部（停用词只在 query 侧剔除）。 */
function docTokens(text) {
  const out = new Set();
  const s = String(text ?? '').toLowerCase();
  for (const w of s.match(ASCII_RE) ?? []) out.add(w);
  for (const run of s.match(CJK_RE) ?? []) {
    if (run.length === 1) { out.add(run); continue; }
    if (run.length === 2) { out.add(run); continue; }
    for (let i = 0; i + 2 <= run.length; i += 1) out.add(run.slice(i, i + 2));
  }
  for (const t of mixedTokens(s)) out.add(t);
  return out;
}

// ------------------------------------------------------------- scoring

/** 打分：IDF 加权命中 + 覆盖度 + 重要度 + 时间衰减。门槛全部可配。 */
/**
 * 会话作用域：同会话写的条目加权、别的会话乘折扣（不清零 —— 长期事实仍要跨会话用）。
 * 主人 2026-12-01 09:47 报「新开会话召回的是别的会话的内容，会让我混乱」。
 * 抽成独立函数是为了能单测（原来内联在注入段里，冒烟只能看结构）。
 */
export function applySessionScope(ranked, curSid, recallCfg = {}) {
  if (recallCfg.sessionScope === false) return ranked;
  const sid = String(curSid ?? '');
  if (!sid || !Array.isArray(ranked) || !ranked.length) return ranked;
  const cross = Number(recallCfg.crossSessionFactor ?? 0.55);
  const same = Number(recallCfg.sameSessionFactor ?? 1.15);
  for (const h of ranked) {
    const src = String((h.row && h.row.source_session) ?? '');
    // 没记来源的（老条目、手写常驻）当作中性，不打折
    if (!src) { h.sessionFactor = 1; continue; }
    h.sessionFactor = src === sid ? same : cross;
    h.score *= h.sessionFactor;
  }
  ranked.sort((a, b) => b.score - a.score);
  return ranked;
}

export function rank(rows, query, opts = {}) {
  const q = [...queryTokens(query)];
  if (q.length === 0 || rows.length === 0) return [];
  const N = rows.length;
  const docs = rows.map((r) => {
    const kwText = (r.keywords ?? []).join(' ');
    const hay = `${r.title ?? ''} ${r.content ?? ''} ${kwText}`;
    // keywords 是人工挑的语义中心（8–13 个），命中它比命中正文里散落的 bigram 可信得多，
    // 所以单独留一份 token 集用来加权重。
    return { row: r, toks: docTokens(hay), kws: docTokens(kwText), hay: hay.toLowerCase() };
  });
  const df = new Map();
  for (const d of docs) for (const t of d.toks) df.set(t, (df.get(t) ?? 0) + 1);
  const idf = (t) => Math.log(1 + (N - (df.get(t) ?? 0) + 0.5) / ((df.get(t) ?? 0) + 0.5));

  // BM25 的长度归一：长条目天然命中更多 bigram，不压一下就会把短小精准的条目埋掉。
  // 没有 tf（我们只算有没有这个 token），所以只留 1/(1 + b*(dl/avgdl - 1)) 这一项。
  const avgLen = docs.reduce((n, d) => n + d.toks.size, 0) / Math.max(1, docs.length) || 1;
  const LEN_B = 0.5;
  const lenNorm = (dl) => 1 / Math.max(0.35, 1 + LEN_B * (dl / avgLen - 1));
  // 核心 token：按 IDF 降序取前 8 个。长问句里一半 bigram 是「什么/还是」这类噪声，
  // 它们参与 coverage 会让真正对口的那条被稀释。
  // 2026-12-01 修：原来只按 IDF 降序取 8 个，长问句里被罕见的bigram（「三十分钟」「吗而不」）
  // 占满，真正的主语（「反思」「召回」）因为库里高频、IDF 低，反而排不进去 →
  // coreHits 永远 1 → 被 minCoreHits=2 全灭 → 日志里每轮 best=0.0（看着像插件死了）。
  // 改成「词频 × IDF」：同一个词在问句里出现多次就说明它是主语；名额也随问句长度放大。
  // queryTokens 返回的是 Set，已经去重，所以词频必须回原串上数：
  // 一个词在同一句话里出现 3 次，它就是这句话的主语。
  const rawQ = String(query ?? '');
  const occurrences = (t) => {
    if (!t) return 1;
    let n = 0;
    let i = rawQ.indexOf(t);
    while (i !== -1) { n += 1; i = rawQ.indexOf(t, i + t.length); }
    return Math.max(1, n);
  };
  // 选「核心词」的正解不是 IDF 最高（那是罕见长尾 bigram，「候会」「三十分」，
  // 只在一条记忆里出现过，命中它等于没命中），也不是词频（中文问句里主题词通常只出现一次）。
  // 用「文档频率落在中等区间」：太罕见 = 噪声，太普遍（df 接近全库）= 泛词。
  // 目标是 N 的 8% 左右，按 log 距离取最近的前 8 个。
  const targetDf = Math.max(2, N * 0.08);
  const coreScore = (t) => {
    let df = 0;
    for (const d of docs) if (d.toks.has(t)) df += 1;
    if (df < 2) return Number.NEGATIVE_INFINITY;
    return -Math.abs(Math.log(df / targetDf));
  };
  const core = new Set([...q].sort((a, b) => coreScore(b) - coreScore(a)).slice(0, Math.min(8, q.length)));

  // 短语：bigram 会把「召回算法」拆成「召回/回算/算法」，散到别的条目上去。
  // 这里补一层 3–4 字片段，整段出现在正文里就额外加分（上限 3 个，防长句刷分）。
  const phrases = (() => {
    const out = new Set();
    const s2 = String(query ?? '').toLowerCase();
    for (const run of s2.match(CJK_RE) ?? []) {
      for (let L = 3; L <= Math.min(4, run.length); L += 1) {
        for (let i = 0; i + L <= run.length; i += 1) {
          const p = run.slice(i, i + L);
          if (STOP_CJK.has(p)) continue;
          // 片段里只要有虚字，就当作跨词噪声丢掉（「召回算法」「记忆反思」这类实词片段会留下）
          if ([...p].some((c) => VIRTUAL_CJK.has(c))) continue;
          out.add(p);
        }
      }
      if (out.size > 60) break;
    }
    return [...out];
  })();

  const now = opts.now ?? Date.now();
  const halfLife = Math.max(1, Number(opts.halfLifeDays ?? 120)) * 86400000;
  const minHits = Math.max(0, Number(opts.minHits ?? 1));
  const minCov = Math.max(0, Number(opts.minCoverage ?? 0));

  // 「还差什么 / 有什么没做」这类问法，答案通常在待办条目里，给它一点加成
  const asksTodo = /待办|未验证|待验证|没验|还没|未做|还差|下一步|剩下/.test(String(query ?? ''));
  const isTodo = (r) => r.subcategory === 'todo' || /待办|未验证|待验证|TODO|下一步/.test(String(r.content ?? ''));

  const scored = [];
  for (const d of docs) {
    let hits = 0;
    let coreHits = 0;
    let sum = 0;
    const matched = [];
    for (const t of q) {
      const present = d.toks.has(t) || (t.length >= 3 && d.hay.includes(t));
      if (!present) continue;
      hits += 1;
      if (core.has(t)) coreHits += 1;
      matched.push(t);
      sum += idf(t);
    }
    if (hits < minHits) continue;
    const coverage = hits / q.length;
    if (coverage < minCov) continue;
    // keywords 命中：同一 token 在 keywords 里出现，额外加 60% 的分。
    let kwSum = 0;
    for (const t of matched) if (d.kws.has(t)) kwSum += idf(t) * 0.6;
    const imp = 1 + (Math.max(1, d.row.importance ?? 1) - 1) * Number(opts.importanceBoost ?? 0.18);
    const ts = d.row.updated_at ?? d.row.created_at ?? now;
    const age = Math.max(0, now - ts);
    const rec = 1 + 0.35 * Math.exp(-age / halfLife);
    const titleHit = d.row.title && q.some((t) => String(d.row.title).toLowerCase().includes(t));
    // 长查询会把 coverage 稀释得太狠（「…还差什么没验证」里一半是无意义 bigram），
    // 用 sqrt 压一压，既保留「命中的多更可信」，也不至于一条精准的长条目被埋掉。
    const todoBoost = asksTodo && isTodo(d.row) ? 1.6 : 1;
    // 一个核心词都没命中 → 只是蹭到了停用词级别的巧合，打折而不是直接丢（宁可选错也别漏）。
    // 一个核心词（IDF 前 8）都没命中 = 只蹭到了虚词级 bigram。0.55 时这类条目还能摸到
    // 3.5 的门槛（实测「效果好像不理想…」把「隔几天才回一句」顶上 3.45），压到 0.4 才真沉下去。
    const coreFactor = coreHits > 0 ? 1 : 0.4;
    let phraseHits = 0;
    for (const p of phrases) {
      if (d.hay.includes(p)) phraseHits += 1;
      if (phraseHits >= 3) break;
    }
    const score = (sum + kwSum + phraseHits * 1.2) * lenNorm(d.toks.size)
      * Math.sqrt(coverage) * imp * rec * (titleHit ? 1.2 : 1) * todoBoost * coreFactor;
    scored.push({ row: d.row, score, hits, coreHits, phraseHits, coverage, matched });
  }
  scored.sort((a, b) => b.score - a.score);
  return scored;
}

function snippet(content, limit = 140) {
  const s = String(content ?? '').replace(/\s+/g, ' ').trim();
  return s.length > limit ? `${s.slice(0, limit)}…` : s;
}

function whenOf(ts) {
  if (!ts) return '-';
  const d = new Date(Number(ts));
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

// ------------------------------------------------------------- tool text

function fmtRecall(query, hits, opts) {
  if (hits.length === 0) {
    return `mem_recall: 「${query}」没命中。已扫 ${opts.scanned} 条 active（门槛 minHits=${opts.minHits}，可调）。`;
  }
  const lines = [`mem_recall: 「${query}」命中 ${hits.length} / ${opts.scanned} 条（按分排序）`, ''];
  for (const h of hits) {
    const r = h.row;
    lines.push(`[${r.level}${r.project ? ` : ${r.project}` : ''}] [${r.id}] score=${h.score.toFixed(2)} hits=${h.hits}/${h.coverage === 1 ? 'all' : `${Math.round(h.coverage * 100)}%`} ${whenOf(r.updated_at)}`);
    lines.push(`  ${snippet(r.content, 200)}`);
    if (r.keywords?.length) lines.push(`  kw: ${r.keywords.join(' / ')}`);
  }
  return lines.join('\n');
}

function fmtRow(r) {
  return [
    `id: ${r.id}`,
    `level: ${r.level}${r.project ? `   project: ${r.project}` : ''}${r.subcategory ? `   sub: ${r.subcategory}` : ''}`,
    `title: ${r.title || '(空)'}`,
    `importance: ${r.importance}   status: ${r.status}   hit: ${r.hit_count}`,
    `keywords: ${(r.keywords ?? []).join(', ') || '(空)'}`,
    `updated: ${whenOf(r.updated_at)}   created: ${whenOf(r.created_at)}`,
    `content:\n${r.content}`,
  ].join('\n');
}

// ---------------------------------------------------------------- plugin

export const name = 'server-memory';
export const inject = ['tools', 'systemPrompt'];

export function apply(ctx, rawConfig = {}) {
  const cfg = configOf(rawConfig);
  const agentsPath = agentsPathOf(cfg);

  // 面板可改的那部分配置存在 ~/.dsh/server-memory.config.json（overlay），
  // 每轮 pre-step 先 stat 一次，文件变了就就地合进 cfg —— 调门槛不用重启 dsh。
  const cfgCache = { mtime: -1 };
  const refreshCfg = () => {
    try {
      const res = applyOverlay(cfg, cfgCache);
      cfgCache.mtime = res.mtime;
      if (res.changed && cfg.log) {
        console.log(`[server-memory] 配置热加载：${(res.applied || []).join(', ') || '（无覆盖）'}`);
      }
    } catch { /* overlay 坏了就用默认值，不影响主流程 */ }
  };
  refreshCfg();

  const register = (def) => {
    try {
      if (typeof ctx.tools.get === 'function' && ctx.tools.get(def.name)) {
        console.log(`[server-memory] 工具 ${def.name} 已被占用，跳过注册（meow 还开着？）`);
        return false;
      }
      ctx.tools.register(def);
      registered += 1;
      return true;
    } catch (err) {
      console.log(`[server-memory] 注册 ${def.name} 失败：${err instanceof Error ? err.message : err}`);
      return false;
    }
  };

  // ---------------------------------------------------------- mem_recall
  let registered = 0;
  if (cfg.log) {
    try {
      console.warn(`[server-memory] v2 启动：dshHome=${cfg.dshHome} projectDir=${cfg.projectDir} `
        + `workspaces=[${cfg.workspaces.join(', ')}] recall=minHits${cfg.recall.minHits}/cov${cfg.recall.minCoverage}/top${cfg.recall.topK} `
        + `dream=${cfg.dream.enabled ? `on(${cfg.dream.idleMinutes}min, window ${cfg.dream.windowStart}:00-${cfg.dream.windowEnd}:00)` : 'off'} `
        + `autoMerge=${cfg.write?.autoMerge === false ? 'off' : `on(${cfg.write?.autoMergeSim ?? 0.6})`}`);
    } catch { /* 日志失败不影响功能 */ }
  }

  register(defineTool({
    name: 'mem_recall',
    description: '在记忆库里按关键词检索（中文 bigram + IDF + 重要度 + 时间衰减，门槛可配，默认比 meow 宽松）。',
    parameters: {
      query: { type: 'string', required: true, description: '检索词或整句话。中文按 bigram 拆，英文按词。' },
      maxHits: { type: 'number', description: `最多返回几条（默认 ${cfg.recall.topK}）` },
      level: { type: 'string', description: `限定层级，逗号分隔：${LEVELS.join('/')}` },
      project: { type: 'string', description: '限定项目；不传=全部' },
      status: { type: 'string', enum: ['active', 'all', 'archived', 'stale'], description: '默认 active' },
    },
    output: TEXT_OUTPUT(),
    isConcurrencySafe: () => true,
    async execute(args, exec) {
      const { store } = storeFor(cfg, exec);
      const levels = args.level
        ? String(args.level).split(/[,，\s]+/).map((s) => s.trim()).filter((s) => LEVELS.includes(s))
        : LEVELS;
      const status = args.status ?? 'active';
      const rows = [];
      for (const l of levels) {
        if (!store.hasLevel(l)) continue;
        rows.push(...store.list(l, { status, project: args.project }));
      }
      const hits = rank(rows, args.query, {
        ...cfg.recall,
        minHits: Number(args.minHits ?? cfg.recall.minHits),
        minCoverage: Number(args.minCoverage ?? cfg.recall.minCoverage),
      }).slice(0, Number(args.maxHits ?? cfg.recall.topK));
      for (const h of hits) store.bumpHit(h.row.level, h.row.id);
      return fmtRecall(args.query, hits, { scanned: rows.length, minHits: cfg.recall.minHits });
    },
  }));

  // ----------------------------------------------------------- mem_write
  register(defineTool({
    name: 'mem_write',
    description: '写入记忆库（默认只预演，confirm=true 才落盘）。层级二选一：soul 身份 / user 主人画像 / project 项目档案 / fact 现在的事实 / lesson 踩过的坑 / topic 来龙去脉 / rules 行为准则。',
    parameters: {
      level: { type: 'string', description: `层级（优先于 file）：${LEVELS.map((l) => levelHint(l)).join('；')}` },
      file: { type: 'string', description: '层级旧叫法，等同 level（也给就以 level 为准）' },
      content: { type: 'string', required: true, description: '记忆正文' },
      title: { type: 'string', description: '短标题' },
      importance: { type: 'number', description: '重要度 1-4，默认 2' },
      keywords: { type: 'string', description: '关键词，逗号分隔（不传则从正文提取）' },
      project: { type: 'string', description: '项目名；全局填「全局」' },
      subcategory: { type: 'string', enum: ['overview', 'structure', 'decisions', 'quotes', 'ops', 'todo'], description: 'project 层子类' },
      id: { type: 'string', description: '给了就更新这条（等同 mem_update）' },
      resident: { type: 'boolean', description: 'true 表示这条也要进 AGENTS.md 常驻段（下次同步生效）' },
      confirm: { type: 'boolean', description: 'true 才真正落盘' },
    },
    output: TEXT_OUTPUT(),
    async execute(args, exec) {
      const rawLevel = args.level ?? args.file;
      if (!rawLevel) return `mem_write: 要给层级。可选——${LEVELS.map((l) => levelHint(l)).join('\n')}`;
      const level = normalizeLevel(rawLevel);
      if (args.level && args.file && normalizeLevel(args.file) !== level) {
        return `mem_write: level=${args.level} 与 file=${args.file} 冲突，以 level 为准（${level}）。`;
      }
      const { store, dbPath } = storeFor(cfg, exec);
      const content = String(args.content ?? '').trim();
      // 写入守卫：密钥/注入话术/外泄路径一律拦，别让记忆变成注入面。
      // 用返回文本而不是抛错——宿主会把异常包成模板化的工具失败，主人看不清原因。
      if (cfg.guard.enabled !== false) {
        try {
          assertClean(content, {
            field: '正文',
            maxChars: cfg.guard.maxChars,
            allowRules: cfg.guard.allowRules,
            blockOnGarbled: cfg.guard.blockOnGarbled,
          });
        } catch (err) { return String(err?.message ?? err); }
      }
      if (!content) return 'mem_write: content 为空，什么都没做。';
      const keywords = parseKeywords(args.keywords ?? autoKeywords(content));
      const importance = clampInt(args.importance ?? 2, 1, 4);
      const project = normalizeProject(args.project ?? GLOBAL_PROJECT);

      if (args.id) {
        const existing = store.get(level, args.id);
        if (!existing) return `mem_write: ${level} 里没有 id=${args.id}`;
        if (args.confirm !== true) {
          return [`mem_write 预演（未落盘）— 更新 ${level}/${args.id}`, `新正文：`, indent(content.slice(0, 600)), '', '确认后带 confirm: true 重调。'].join('\n');
        }
        const next = store.update(level, args.id, { content, title: args.title, importance, keywords, project, subcategory: args.subcategory, resident: args.resident });
        noteWritten(cfg, sessionIdOf(exec), level, args.id);
        return `已更新 ${level}/${args.id}（${dbPath}）→ ${next.content.length} 字。`;
      }

      if (args.confirm !== true) {
        return [
          'mem_write 预演（未落盘）— 需要 confirm: true',
          `库：${dbPath}`,
          `层级：${level}   重要度：${importance}   项目：${project}   常驻：${args.resident === true ? '是' : '否'}`,
          `关键词（${keywords.length}）：${keywords.join(' / ')}`,
          '正文：',
          indent(content.slice(0, 600)),
          '',
          '确认无误就再调一次，带 confirm: true。',
          nearDupNote(nearDup(store, content)),
        ].filter(Boolean).join('\n');
      }
      // 自动合并（主人 2026-11-30 19:56 拍板「可以，自动合并」）：
      // 先看库里有没有够像的，够像就并进去，不新建——库里堆三条同义记忆是最贵的浪费。
      if (cfg.write?.autoMerge !== false) {
        const twin = nearDup(store, content, { thr: Number(cfg.write?.autoMergeSim ?? 0.6), limit: 1 })
          .filter((h) => h.level === level)[0];
        if (twin) {
          const res = autoMergeInto(store, level, twin.row, content);
          if (res) {
            noteWritten(cfg, sessionIdOf(exec), level, res.row.id);
            return [
              `${res.merged ? '已自动合并' : '已有完全相同内容，未重复写入'} → ${level}/${res.row.id.slice(0, 8)}（${Math.round(twin.sim * 100)}% 相似）`,
              `旧条目：${snippet(twin.row.content, 100)}`,
              res.merged ? `新正文已追加到末尾，现在 ${res.row.content.length} 字。` : '正文未变。',
              '要拆开就 mem_read 看全文再 mem_update 改。',
            ].join('\n');
          }
        }
      }
      const row = store.insert(level, {
        content, title: args.title ?? '', importance, keywords, project,
        subcategory: args.subcategory ?? null,
        resident: args.resident === true,
        source_session: sessionIdOf(exec),
      });
      markMemoryWritten(level);
      noteWritten(cfg, sessionIdOf(exec), level, row.id);
      return `✅ 已写入 ${level}/${row.id}（${dbPath}）  关键词：${row.keywords.join(' / ')}`;
    },
  }));

  // ----------------------------------------------------------- mem_audit
  register(defineTool({
    name: 'mem_audit',
    description: '对账：各层条数与状态分布、库内失效绝对路径、AGENTS.md §2/§3 体积、以及常驻段是否超预算。只读。',
    parameters: {
      fix: { type: 'boolean', description: '预留：true 时把失效路径标出来（当前只报告）' },
    },
    output: TEXT_OUTPUT(),
    isConcurrencySafe: () => true,
    async execute(_args, exec) {
      const { store, dbPath } = storeFor(cfg, exec);
      const counts = store.counts();
      const lines = ['mem_audit — 记忆体检', '', `库：${dbPath}`, ''];
      lines.push('| 层 | active | archived | stale |');
      lines.push('|---|---|---|---|');
      let totalActive = 0;
      for (const l of LEVELS) {
        const c = counts[l];
        if (!c) continue;
        totalActive += c.active ?? 0;
        lines.push(`| ${l} | ${c.active ?? 0} | ${c.archived ?? 0} | ${c.stale ?? 0} |`);
      }
      lines.push(`\n合计 active：${totalActive}`);

      // 路径对账
      const rows = store.allActive();
      const HIST = /(旧路径|旧目录|曾经|以前|原路径|已删|已归档|已停用|不存在|反面教材|错了|写错|搬)/;
      const bad = [];
      for (const r of rows) {
        if (HIST.test(r.content)) continue;
        for (const m of r.content.match(/\/(?:mnt|home|etc|opt|usr|var|srv|root)\/[A-Za-z0-9_.\-/]+/g) ?? []) {
          const p = m.replace(/[.,;:)\]]+$/, '').replace(/\/+$/, '');
          if (p.length <= 6) continue;
          try {
            statSync(p);
          } catch (err) {
            if (err && (err.code === 'EACCES' || err.code === 'EPERM')) continue;
            bad.push({ id: r.id, level: r.level, path: p });
          }
        }
      }
      lines.push('');
      if (bad.length === 0) lines.push('库内绝对路径全部对得上 ✓');
      else {
        lines.push(`失效路径 ${bad.length} 处（去重 ${new Set(bad.map((b) => b.path)).size} 个）：`);
        const seen = new Set();
        for (const b of bad) {
          if (seen.has(b.path)) continue;
          seen.add(b.path);
          lines.push(`  ✗ ${b.path}   ← ${b.level}/${b.id}`);
          if (seen.size >= 40) break;
        }
      }

      // AGENTS.md 体检
      lines.push('');
      if (fileOk(agentsPath)) {
        const st = residentStats(agentsPath);
        lines.push(`AGENTS.md：${(st.total / 1024).toFixed(1)} KB（预算 64 KB）`);
        for (const s of st.sections) {
          lines.push(`  §${s.num} ${s.title}：${(s.bytes / 1024).toFixed(1)} KB / ${s.lines} 行`);
        }
        lines.push(`  常驻段合计：${((st.sections.reduce((a, s) => a + s.bytes, 0)) / 1024).toFixed(1)} KB`);
      } else {
        lines.push(`AGENTS.md 不在：${agentsPath}`);
      }
      return lines.join('\n');
    },
  }));

  // ------------------------------------------------- 记住 / 查 / 改 / 全景
  // 短 id → 唯一条目（找不到 / 撞车都给清楚的话，别猜）
  function locate(store, raw) {
    const want = String(raw ?? '').trim();
    if (!want) return { err: '没给 id' };
    for (const lv of LEVELS) {
      if (!store.hasLevel(lv)) continue;
      const exact = store.get(lv, want);
      if (exact) return { level: lv, row: exact };
    }
    // 短码常被复制丢掉前导 0（真 id 形如 0mx2v5xim-…），先补 0 再试，最后才退到「包含」
    const tries = [want, want.startsWith('0') ? want.slice(1) : `0${want}`];
    let hits = [];
    for (const w of tries) {
      for (const lv of LEVELS) {
        if (!store.hasLevel(lv)) continue;
        for (const r of store.list(lv, { status: 'all' })) {
          if (String(r.id).startsWith(w)) hits.push({ level: lv, row: r });
        }
      }
      if (hits.length) break;
    }
    if (!hits.length) {
      for (const lv of LEVELS) {
        if (!store.hasLevel(lv)) continue;
        for (const r of store.list(lv, { status: 'all' })) {
          if (String(r.id).includes(want)) hits.push({ level: lv, row: r });
        }
      }
    }
    if (hits.length === 1) return hits[0];
    if (hits.length === 0) return { err: `找不到 id 以「${want}」开头的条目` };
    return { err: `id 前缀「${want}」匹配到 ${hits.length} 条，请写长一点：${hits.slice(0, 5).map((h) => h.row.id.slice(0, 12)).join(', ')}` };
  }

  register(defineTool({
    name: 'mem_read',
    description: '按 id 读一条记忆的全文（支持短 id 前缀，含 title/keywords/重要性/状态/时间等元数据）。',
    parameters: { id: { type: 'string', required: true, description: '完整 id 或短前缀' } },
    output: TEXT_OUTPUT(),
    async execute(args, exec) {
      const { store: st } = storeFor(cfg, exec);
      const found = locate(st, args.id);
      if (found.err) return `没读到：${found.err}`;
      const { level, row } = found;
      const out = [
        `【${level}】${row.id}`,
        `标题：${row.title || '（无）'}`,
        `重要性：${row.importance ?? 1}　状态：${row.status}　项目：${row.project ?? '（未标）'}${row.subcategory ? `　子类：${row.subcategory}` : ''}`,
        `关键词：${parseKeywords(row.keywords).join(' / ') || '（无）'}`,
        `创建：${whenOf(row.created_at)}　更新：${whenOf(row.updated_at)}　命中：${row.hit_count ?? 0} 次`,
      ];
      if (level === 'project') out.push(`子类：${row.subcategory ?? '-'}　goal：${row.goal ?? '-'}`);
      if (level === 'lesson') out.push(`被纠正：${row.corrected ? '是' : '否'}`);
      if (row.superseded_by) {
        const into = locate(st, String(row.superseded_by));
        out.push(`已被取代：${String(row.superseded_by).slice(0, 8)}${into?.row ? `（${into.level} · ${snippet(into.row.content, 60)}）` : ''}`);
      }
      out.push('', String(row.content ?? ''));
      return out.join('\n');
    },
  }));

  register(defineTool({
    name: 'mem_find_similar',
    description: '按 id 找内容相似的条目（bigram 余弦），用于查重、找冲突、判断是否已有近似记录。',
    parameters: {
      id: { type: 'string', required: true, description: '基准条目 id（完整或短前缀）' },
      k: { type: 'number', description: '返回条数，默认 5' },
      threshold: { type: 'number', description: '相似度下限，默认 0.3' },
    },
    output: TEXT_OUTPUT(),
    async execute(args, exec) {
      const { store: st } = storeFor(cfg, exec);
      const found = locate(st, args.id);
      if (found.err) return `没找到基准条目：${found.err}`;
      const base = found.row;
      const k = Math.max(1, Number(args.k ?? 5));
      const thr = Number(args.threshold ?? 0.3);
      const scored = [];
      for (const lv of LEVELS) {
        if (!st.hasLevel(lv)) continue;
        for (const r of st.list(lv, { status: 'all' })) {
          if (r.id === base.id) continue;
          const sim = similarity(String(base.content ?? ''), String(r.content ?? ''));
          if (sim >= thr) scored.push({ level: lv, row: r, sim });
        }
      }
      scored.sort((a, b) => b.sim - a.sim);
      if (!scored.length) return `基准 ${base.id.slice(0, 8)} 没找到相似度 ≥ ${thr} 的条目。`;
      const out = [`与 ${base.id.slice(0, 8)}（${found.level}）相似的 ${Math.min(k, scored.length)} 条：`];
      for (const h of scored.slice(0, k)) {
        out.push(`· ${(h.sim * 100).toFixed(0)}% [${h.level}/${h.row.status}] ${h.row.id.slice(0, 8)} ${snippet(h.row.content, 110)}`);
      }
      if (scored.length >= k) out.push(`（还有 ${scored.length - k} 条未列，可加 k）`);
      return out.join('\n');
    },
  }));

  register(defineTool({
    name: 'mem_forget',
    description: '把一条记忆标成已归档（archived，等于删除：仍留在库内可翻回，但默认不参与召回）。',
    parameters: {
      id: { type: 'string', required: true, description: '完整 id 或短前缀' },
      confirm: { type: 'boolean', description: 'true 才真改，默认只预演' },
    },
    output: TEXT_OUTPUT(),
    async execute(args, exec) {
      const { store: st } = storeFor(cfg, exec);
      const found = locate(st, args.id);
      if (found.err) return `没找到：${found.err}`;
      const { level, row } = found;
      if (args.confirm !== true) return `预演：将把 ${level}/${row.id.slice(0, 8)} 标成 archived（${snippet(row.content, 60)}）；加 confirm: true 落盘。`;
      st.update(level, row.id, { status: 'archived' });
      markMemoryWritten(level);
      return `已归档 ${level}/${row.id.slice(0, 8)}（可随时改回 active）。`;
    },
  }));

  register(defineTool({
    name: 'mem_remember',
    description: '写一条记忆到库里（同 mem_write confirm=true）。层级判据：改我怎么做→rules；改现在什么样→fact；改主人是谁→user；过去发生过什么→lesson/topic；某项目档案→project。',
    parameters: {
      content: { type: 'string', required: true, description: '要记住的内容' },
      project: { type: 'string', description: '项目名；不传填「全局」' },
      importance: { type: 'number', description: '1-4' },
      keywords: { type: 'string', description: '逗号分隔；不传自动提取' },
      level: { type: 'string', description: `默认 fact。${LEVELS.map((l) => levelHint(l)).join('；')}` },
    },
    output: TEXT_OUTPUT(),
    async execute(args, exec) {
      const level = normalizeLevel(args.level ?? 'fact');
      const { store, dbPath } = storeFor(cfg, exec);
      const content = String(args.content ?? '').trim();
      // 写入守卫：密钥/注入话术/外泄路径一律拦，别让记忆变成注入面。
      // 用返回文本而不是抛错——宿主会把异常包成模板化的工具失败，主人看不清原因。
      if (cfg.guard.enabled !== false) {
        try {
          assertClean(content, {
            field: '正文',
            maxChars: cfg.guard.maxChars,
            allowRules: cfg.guard.allowRules,
            blockOnGarbled: cfg.guard.blockOnGarbled,
          });
        } catch (err) { return String(err?.message ?? err); }
      }
      if (!content) return '记住: content 为空。';
      const keywords = parseKeywords(args.keywords ?? autoKeywords(content));
      if (cfg.write?.autoMerge !== false) {
        const twin = nearDup(store, content, { thr: Number(cfg.write?.autoMergeSim ?? 0.6), limit: 1 })
          .filter((h) => h.level === level)[0];
        if (twin) {
          const res = autoMergeInto(store, level, twin.row, content);
          if (res) {
            noteWritten(cfg, sessionIdOf(exec), level, res.row.id);
            return `${res.merged ? '已自动合并' : '已有完全相同内容，未重复写入'} → ${level}/${res.row.id.slice(0, 8)}（${Math.round(twin.sim * 100)}% 相似，${res.row.content.length} 字）`;
          }
        }
      }
      const row = store.insert(level, {
        content,
        importance: clampInt(args.importance ?? 2, 1, 4),
        keywords,
        project: normalizeProject(args.project ?? GLOBAL_PROJECT),
        source_session: sessionIdOf(exec),
      });
      noteWritten(cfg, sessionIdOf(exec), level, row.id);
      const dup = nearDup(store, content).filter((h) => h.row.id !== row.id);
      return [`已记住 ${level}/${row.id}（${dbPath}）  关键词：${row.keywords.join(' / ')}`, nearDupNote(dup)].filter(Boolean).join('\n');
    },
  }));

  register(defineTool({
    name: 'mem_search',
    description: '查记忆（同 mem_recall，输出更短）。',
    parameters: {
      query: { type: 'string', required: true, description: '关键词/整句' },
      k: { type: 'number', description: '条数，默认 5' },
    },
    output: TEXT_OUTPUT(),
    isConcurrencySafe: () => true,
    async execute(args, exec) {
      const { store } = storeFor(cfg, exec);
      const rows = store.allActive();
      const hits = rank(rows, args.query, cfg.recall).slice(0, Number(args.k ?? 5));
      for (const h of hits) store.bumpHit(h.row.level, h.row.id);
      if (!hits.length) return `查「${args.query}」：空（扫了 ${rows.length} 条）。`;
      return hits.map((h) => `• [${h.row.level}] ${h.row.id}  s=${h.score.toFixed(1)}\n  ${snippet(h.row.content, 160)}`).join('\n');
    },
  }));

  register(defineTool({
    name: 'mem_update',
    description: '改已有记忆（content/importance/keywords/project/status 任选）。id 必填。',
    parameters: {
      id: { type: 'string', required: true, description: '记忆 id' },
      content: { type: 'string', description: '新正文' },
      importance: { type: 'number' },
      keywords: { type: 'string' },
      project: { type: 'string' },
      status: { type: 'string', enum: ['active', 'stale', 'archived'] },
    },
    output: TEXT_OUTPUT(),
    async execute(args, exec) {
      const { store } = storeFor(cfg, exec);
      const row = store.getAny(args.id);
      if (!row) return `改: 没有 id=${args.id}`;
      const next = store.update(row.level, row.id, {
        content: args.content,
        importance: args.importance,
        keywords: args.keywords,
        project: args.project === undefined ? undefined : normalizeProject(args.project),
        status: args.status,
      });
      markMemoryWritten(next.level);
      return `已改 ${next.level}/${next.id}`;
    },
  }));

  register(defineTool({
    name: 'mem_project',
    description: '按项目列出各子类记忆（overview/structure/decisions/quotes/ops/todo），带 id 与时间。',
    parameters: {
      project: { type: 'string', required: true, description: '项目名' },
      includeArchived: { type: 'boolean', description: 'true 连归档一起看' },
    },
    output: TEXT_OUTPUT(),
    isConcurrencySafe: () => true,
    async execute(args, exec) {
      const { store } = storeFor(cfg, exec);
      const status = args.includeArchived ? 'all' : 'active';
      const rows = store.list('project', { status, project: args.project, strictProject: true });
      // 同名项目也会散落在 fact/lesson/topic/rules 里，一并带出来（只列头，不喧宾夺主）
      const loose = [];
      for (const lv of ['rule', 'rules', 'fact', 'lesson', 'topic', 'user', 'soul']) {
        const L = normalizeLevel(lv);
        if (!L || L === 'project') continue;
        if (loose.some((x) => x.level === L)) continue;
        for (const r of store.list(L, { status, project: args.project, strictProject: true })) loose.push({ ...r, level: L });
      }
      loose.sort((a, b) => (b.updated_at ?? 0) - (a.updated_at ?? 0));
      if (!rows.length && !loose.length) return `项目全景「${args.project}」：空。`;
      const order = ['overview', 'structure', 'decisions', 'quotes', 'ops', 'todo', '(其他)'];
      const groups = new Map(order.map((k) => [k, []]));
      for (const r of rows) {
        const key = order.includes(r.subcategory) ? r.subcategory : '(其他)';
        groups.get(key).push(r);
      }
      const out = [`项目全景「${args.project}」：${rows.length} 条 + 散条 ${loose.length} 条`, ''];
      for (const [key, list] of groups) {
        if (!list.length) continue;
        out.push(`■ ${key}（${list.length}）`);
        list.sort((a, b) => (a.updated_at ?? 0) - (b.updated_at ?? 0));
        for (const r of list) {
          out.push(`  [${r.id}] ${whenOf(r.updated_at)} imp=${r.importance}  ${snippet(r.content, 180)}`);
        }
        out.push('');
      }
      if (loose.length) {
        out.push(`■ 其他表里同项目（${loose.length}）`);
        for (const r of loose) {
          out.push(`  [${r.level} ${r.id}] ${whenOf(r.updated_at)} imp=${r.importance}  ${snippet(r.content, 160)}`);
        }
        out.push('');
      }
      return out.join('\n');
    },
  }));


  // ------------------------------------------------------- 常驻段（§2/§3）
  // 块外：主人手写，一字不动；块内：从库生成。两段各自去重、各自渲染。
  function residentPlan(store) {
    const minImp = cfg.resident.minImportance;
    const sec2 = [
      ...store.list('rules', { project: GLOBAL_PROJECT }).filter((r) => (r.importance ?? 1) >= minImp),
      ...store.list('user'),
      ...store.list('soul'),
    ];
    const sec3 = [];
    for (const lv of ['fact', 'lesson', 'topic']) {
      for (const p of cfg.resident.hostProjects) {
        for (const r of store.list(lv, { project: p, strictProject: true })) {
          if (!sec3.some((x) => x.id === r.id)) sec3.push(r);
        }
      }
    }
    // 显式 resident=1 的补进来（rules/user/soul 进 §2，其余进 §3）
    for (const r of store.residentItems()) {
      const toSec2 = ['rules', 'user', 'soul'].includes(r.level);
      const target = toSec2 ? sec2 : sec3;
      if (!target.some((x) => x.id === r.id)) target.push(r);
    }
    return { '2': sec2, '3': sec3 };
  }

  function bodyOfSection(text, num) {
    const sec = findSection(text, num);
    if (!sec) throw new Error(`AGENTS.md 里找不到「## ${num}.」`);
    return text.split('\n').slice(sec.bodyStart, sec.bodyEnd).join('\n');
  }

  /** 算出两段的新正文（不落盘）。 */
  function computeResident(store, path) {
    const text = readAgents(path);
    const plan = residentPlan(store);
    const bodies = {};
    const parts = [];
    for (const num of ['2', '3']) {
      const body = bodyOfSection(text, num);
      const { outer, found } = splitAuto(body);
      const inner = dropInternalDuplicates(plan[num], 0.5);
      const { kept, dropped } = dropDuplicates(inner.kept, outer, cfg.resident.dedupeThreshold);
      dropped.push(...inner.dropped);
      const next = joinAuto(outer, renderItems(kept, { maxPerLevel: cfg.resident.maxPerLevel }));
      bodies[num] = next;
      parts.push({
        num, candidates: plan[num].length, kept: kept.length, dropped,
        before: Buffer.byteLength(body, 'utf8'), after: Buffer.byteLength(next, 'utf8'),
        hadBlock: found, block: blockStats(next),
      });
    }
    return { bodies, parts, text };
  }

  function fmtResident(parts, extra = '') {
    const out = [`常驻段同步${extra}`, ''];
    for (const p of parts) {
      out.push(`§${p.num}：候选 ${p.candidates} → 写入 ${p.kept} 条（块内 ${p.block.lines} 行）  ${p.before} → ${p.after} 字节${p.hadBlock ? '' : '（新建块）'}`);
      for (const d of p.dropped.slice(0, 6)) out.push(`  · 跳过：${d.why}`);
      if (p.dropped.length > 6) out.push(`  · 另有 ${p.dropped.length - 6} 条跳过`);
    }
    return out.join('\n');
  }

  // ---------------------------------------------------------- mem_lint
  register(defineTool({
    name: 'mem_lint',
    description: '记忆规范体检：抓没关键词/正文截断/项目名对不上/放错层/重复/重要度越界，给出每条该改什么。只读。',
    parameters: {
      level: { type: 'string', description: `只看一层：${LEVELS.join('/')}` },
      limit: { type: 'number', description: '最多列几条（默认 40）' },
      dupThreshold: { type: 'number', description: '判重相似度（默认 0.85）' },
    },
    output: TEXT_OUTPUT(),
    isConcurrencySafe: () => true,
    async execute(args, exec) {
      const { store, dbPath } = storeFor(cfg, exec);
      const res = runLint(store, {
        level: args.level ? String(args.level) : undefined,
        limit: Math.max(1, Math.min(200, Number(args.limit) || 40)),
        dupThreshold: Number(args.dupThreshold) || 0.85,
      });
      const lines = [`mem_lint — 扫描 ${res.scanned} 条（${res.projects.length} 个项目）`, `库：${dbPath}`];
      if (!res.total) {
        lines.push('', '没有规范问题。');
        return lines.join('\n');
      }
      lines.push(`问题条目 ${res.total} 条：` + Object.entries(res.codes).map(([c, n]) => `${CODES[c]?.label ?? c} ${n}`).join(' / '));
      lines.push('');
      let cur = '';
      for (const it of res.items) {
        if (it.level !== cur) { cur = it.level; lines.push(`【${cur}】`); }
        const brief = String(it.title || '').slice(0, 40) || '(无标题)';
        lines.push(`- ${it.id.slice(0, 10)} ${brief}`);
        for (const is of it.issues) {
          lines.push(`    ${is.code}${is.msg ? `（${is.msg}）` : ''} → ${CODES[is.code]?.fix ?? ''}`);
        }
      }
      if (res.total > res.items.length) lines.push(`…还有 ${res.total - res.items.length} 条没列，limit 调大。`);
      return lines.join('\n');
    },
  }));

  register(defineTool({
    name: 'mem_resident_sync',
    description: '把库里该常驻的条目渲染进 AGENTS.md §2/§3 的 auto 块（手写内容不动；默认预演）。',
    parameters: {
      confirm: { type: 'boolean', description: 'true 才真正写 AGENTS.md（先备份再原子替换）' },
    },
    output: TEXT_OUTPUT(),
    async execute(args, exec) {
      const { store } = storeFor(cfg, exec);
      const path = agentsPathOf(cfg);
      const { bodies, parts } = computeResident(store, path);
      if (args.confirm !== true) return `${fmtResident(parts, '（预演，未落盘）')}\n\n确认带 confirm: true。`;
      const res = updateResident(path, bodies);
      return `${fmtResident(parts, '（已落盘）')}\n备份：${res.backup}\nAGENTS.md：${res.before} → ${res.after} 字节`;
    },
  }));

  // --------------------------------------------------- 首轮快照 / 压缩补回
  const lastSnapshotTurn = new Map();

  // 自动反思：隔 reflect.hours 小时，在该会话下一轮里塞三行提示。
  // 判定条件全在 state 文件里（lastReflectAt），不占库、不新增表。
  function maybeReflect(decision, agent, payload, appendMsg) {
    const turn = payload.turn ?? 0;
    if (turn < cfg.reflect.minTurns) return decision;
    if (hasReflect(decision.messages)) return decision;
    const path = statePathOf(cfg);
    const state = readState(path);
    const last = Number(state.lastReflectAt ?? 0);
    // 只有看起来像毫秒时间戳的值才认；0、缺失、秒级旧值一律当「从没反思过」。
    const known = Number.isFinite(last) && last > 1e12;
    const gap = known ? Date.now() - last : 0;
    // 面板上按了「立即反思一次」→ state.force=true，这一轮就注入，不看间隔。
    const forced = state.force === true;
    // mode=model 时，时间不再是触发条件（触发改由 turn-stopping 里的模型判断）；这里只剩手动 force。
    if (!forced && cfg.reflect.mode !== 'interval' && cfg.reflect.mode !== 'both') return decision;
    if (!forced && known && gap < cfg.reflect.hours * 3600e3) return decision;
    try {
      const { store } = storeFor(cfg, { agent });
      const counts = store.counts();
      const levels = {};
      let total = 0;
      for (const l of LEVELS) {
        const n = counts[l]?.active ?? 0;
        if (n) levels[l] = n;
        total += n;
      }
      let lastDream = '';
      try {
        // 只认我们自己写的（meow 的老记录长这样：`window dream done: ... groups=3`）
        lastDream = store.db.prepare("SELECT summary FROM dream_log WHERE summary LIKE '%合并%' ORDER BY run_at DESC LIMIT 1").get()?.summary ?? '';
      } catch { /* 没有 dream_log 就算了 */ }
      // forced（面板「立即反思一次」）与模型判断走同一套三段式文本，
      // 免得手动触发出来的是另一种格式——主人要的是跟喵记忆一样的那封信。
      let projects = [];
      try { projects = store.projectNames(); } catch { /* 没有 project 表就算了 */ }
      const text = readState(path)?.force === true
        ? buildReflectTaskText({ total, levels, lastDream, why: '', forced: true, projects })
        : buildReflectText({ hours: known ? gap / 3600e3 : 0, total, levels, lastDream, forced });
      const msg = readState(path)?.force === true
        ? reflectTaskMessage(text, createUserMessage)
        : reflectMessage(text, createUserMessage);
      if (!msg) return decision;
      writeState(path, { ...state, force: false, lastReflectAt: Date.now(), lastReflectSession: agent.id ?? agent.session?.header?.id ?? null });
      // 注意：appendMsg 只把消息塞进「这一步」的输入，不落盘，客户端根本看不到，
      // 折叠条也就永远不出现。手动触发（force）走 followup，跟 turn-stopping 那条路一样
      // 开一个新轮次，消息才会变成会话里的一行。
      // 手动触发不能在 pre-step 里 followup：宿主只在 turn-stopping 阶段受理 followup，
      // pre-step 里调是静默失败的（2026-11-30 实测：日志打了「已排反思 turn」，
      // 会话里却连一条 reflect-task 都没落盘）。改成把正文挂到模块级标记上，
      // 等本轮的 turn-stopping 走跟自动反思完全相同的落盘路径。
      if (forced) {
        pendingReflect = text;
        if (cfg.log) console.log('[server-memory] 手动触发反思：等本轮结束落盘');
        return decision;
      }
      if (cfg.log) console.log(`[server-memory] 注入记忆反思提示（距上次 ${Math.round((gap || 0) / 3600e3)}h）`);
      return appendMsg(msg);
    } catch (err) {
      if (cfg.log) console.warn('[server-memory] 反思提示跳过：', err?.message ?? err);
      return decision;
    }
  }

  // 手动触发（面板「立即反思一次」）的正文暂存：pre-step 里写、turn-stopping 里用。
  let pendingReflect = '';

  ctx.on('agent/pre-step', async (payload, next) => {
    refreshCfg();
    const decision = await next();
    touch();
    if (!decision || decision.kind !== 'enter') return decision;
    try {
      const agent = payload.agent;
      if (!agent) return decision;
      const live = storeFor(cfg, { agent });
      const liveStore = live.store;
      const key = agent.id ?? agent.session?.header?.id ?? 'unknown';
      const turn = payload.turn ?? 0;
      try {
        const ms = payload.modelSelection;
        if (ms?.provider && ms?.model) lastModel.set(key, { provider: String(ms.provider), model: String(ms.model) });
      } catch { /* 没有模型选择就算了，routeOf 会退回 requestHeader */ }
      const marks = { recall: 0, reflect: false, snapshot: false, replay: 0 };
      const finish = (m) => {
        noteSession(key, { turn, workspace: live.workspace, dbPath: live.dbPath, ...marks });
        return m;
      };

      let out = decision;
      const incoming = payload.messages ?? [];
      const appendMsg = (m) => (m ? spliceSnapshot(out, incoming, m) : out);

      // ---- 一、按本轮提问召回（每条用户消息最多注入一次）
      if (cfg.recall.injectEnabled) {
        const q = latestUserText(out.messages ?? incoming);
        const turnKey = `${agent.id ?? agent.session?.header?.id ?? 'unknown'}#${payload.turn ?? 0}`;
        // 新会话第一轮不召回：首轮只有一句开场白，召回来的必然是别的会话的过程细节，
        // 主人 2026-12-01 09:47 说的「会让我混乱」就是这个。第二轮起恢复正常。
        // 只认轮次号：turn 从 0 开始，后续是 1/2/3…；不要用「有没有快照」判断，
        // 因为快照就在本函数前面几步刚注入，永远判成「不是首轮」。
        const firstTurn = Number(payload.turn ?? 0) === 0;
        if (cfg.recall.skipFirstTurn && firstTurn) {
          if (cfg.log) console.log('[server-memory] 新会话第一轮，跳过召回');
        } else if (q.length >= 2 && lastRecallTurn.get(turnKey) !== 'done') {
          lastRecallTurn.set(turnKey, 'done');
          const ranked = rank(liveStore.allActive(), q, cfg.recall);
          const curProject = cfg.recall.projectScope === false ? null : projectOfWorkspace(liveStore, live.workspace, q);
          const scopeFactor = Number(cfg.recall.crossProjectFactor ?? 0.45);
          // 作用域：全局（project=全局/空）对任何会话平等；当前项目满分；
          // 别的项目不是丢掉而是乘 crossProjectFactor（默认 0.45）——
          // 跨项目经验有时恰好有用，但不能盖过本项目和全局的。
          if (curProject) {
            for (const h of ranked) {
              const p = h.row.project;
              const inScope = !p || p === GLOBAL_PROJECT || projectMatches(p, curProject);
              h.scopeFactor = inScope ? 1 : scopeFactor;
              h.score *= h.scopeFactor;
            }
            ranked.sort((a, b) => b.score - a.score);
          }
          // 会话作用域：每条记忆都记着 source_session（写入时那个会话的 id）。
          // 主人 2026-12-01 09:47 报「新开会话召回的是别的会话的内容，会让我混乱」——
          // 库里的过程细节（这次改了什么、踩了什么坑）对新会话只是噪音，
          // 所以同会话的加权、跨会话的乘一个折扣；折扣而不是清零，是因为
          // 长期事实和偏好本来就该跨会话用。
          applySessionScope(ranked, String(agent.session?.header?.id ?? ''), cfg.recall);
          // 核心词闸要随问句长度自适应：短问句（「还是会闪烁」）有效词总共就一两个，
          // 硬要命中 2 个等于把短问句全判死 —— 主人 00:48 那句一条都没召回就是这个。
          // 长问句仍要求 2 个，挡住「蹭一个泛词就进来」的噪声。
          const qn = [...queryTokens(q)].length;
          const shortQ = qn <= 4;
          const coreGate = shortQ ? Math.min(1, Number(cfg.recall.minCoreHits ?? 0)) : Number(cfg.recall.minCoreHits ?? 0);
          // 短问句把核心词闸放宽到 1，可信度就跟着降：分数门槛相应提到 1.6 倍（5 → 8）。
          // 实测「明天下会下雨吗」这类噪声 7.79 分，正例「还是会闪烁」17.3 分，
          // 8 分正好把它们分开；不抬这一档，放宽后的短句闸会把天气类问句全放进来。
          const minScore = shortQ ? cfg.recall.injectMinScore * 1.6 : cfg.recall.injectMinScore;
          let hits = ranked
            .filter((h) => (coreGate <= 0 || (h.coreHits ?? 0) >= coreGate))
            .filter((h) => h.score >= minScore)
            .slice(0, cfg.recall.injectTopK);
          // 去重：我们的注入文本里带 `id8` 尾巴，按 id 判重比按正文前 24 字可靠得多
          // （摘要/压缩会改写正文开头，但 id8 不会变）。
          const best = hits.length ? hits[0].score : 0;
          const cutoff = Math.max(minScore, best * cfg.recall.injectRelCutoff);
          hits = hits.filter((h) => h.score >= cutoff);
          const seen = recentText(out.messages, 24);
          const fresh = hits.filter((h) => {
            const id8 = String(h.row.id ?? '').slice(0, 8);
            if (id8 && seen.includes('`' + id8)) return false;
            return !seen.includes(String(h.row.content ?? '').slice(0, 24));
          });
          // 按预算贪心取：分数最高的必进，后面装不下就停，不再固定 injectTopK 条。
          const picked = [];
          let used = 0;
          for (const h of fresh) {
            if (picked.length >= cfg.recall.injectTopK) break;
            const cost = String(h.row.content ?? '').length + 48;
            if (picked.length > 0 && used + cost > cfg.recall.injectBudgetChars) break;
            if (picked.length === 0 && cost > cfg.recall.injectBudgetChars * 2) break;
            picked.push(h);
            used += cost;
          }
          if (!picked.length && cfg.log) {
            const top = hits.length ? `${hits[0].score.toFixed(1)} core=${hits[0].coreHits ?? 0}` : '无候选';
            console.log(`[server-memory] 本轮没召回：q="${q.slice(0, 30)}" 候选 ${ranked.length} best=${best.toFixed(1)} cutoff=${cutoff.toFixed(1)} top=${top}`);
          }
          if (picked.length) {
            marks.recall = picked.length;
            // 成功也要留一行：只有失败打日志时，主人问「召回到底有没有在工作」我答不上来（2026-12-01 踩过）。
            if (cfg.log) console.log(`[server-memory] 召回 ${picked.length} 条：q="${q.slice(0, 30)}" top=${picked[0].score.toFixed(1)} core=${picked[0].coreHits ?? 0}`);
            out = appendMsg(recallMessage(buildRecallText(picked, {
              brief: cfg.recall.briefMode !== false,
              briefChars: cfg.recall.briefChars,
            }), createUserMessage));
          }
        }
      }

      // ---- 一·五、本会话写过、但已被压缩挤掉的记忆，补回来
      // 判据不用压缩事件（宿主没给），直接看上下文里还认不认得出 id8 尾巴：
      // 认得出 = 还在，别重复塞；认不出 = 被挤掉了，回库现读补一条。
      if (cfg.recall.injectEnabled && cfg.recall.replayEnabled !== false) {
        const sidRep = agent.session?.header?.id ?? '';
        const wrote = writtenOf(cfg, sidRep);
        // 和快照同款坑：pre-step 的 messages 只有本步新输入，hay 里永远看不到历史，
        // 于是每步都判成「已看不见」而重注入一次（2026-11-30 实测 2 分钟 14 次）。
        // 真正的判据是「model 可见面上还有没有一条 replay」。
        const replayOnSurface = hasLiveForm(agent.session, 'replay', '▸ 记忆回放（');
        if (wrote.length && !replayOnSurface) {
          const hay = (out.messages ?? incoming).map(textOf).join('\n');
          const gone = wrote.filter((e) => !hay.includes(String(e.id).slice(0, 8)));
          const rows = gone.slice(-Number(cfg.recall.replayMax ?? 3))
            .map((e) => liveStore.get(e.level, e.id))
            .filter((r) => r && String(r.status ?? 'active') === 'active');
          if (rows.length) {
            const msg = replayMessage(buildReplayText(rows), createUserMessage);
            if (msg) {
              out = appendMsg(msg);
              marks.replay = rows.length;
              if (cfg.log) console.log(`[server-memory] 回放本会话写过的 ${rows.length} 条记忆（上下文里已看不到）`);
            }
          }
        }
      }

      // ---- 二、自动反思（隔 N 小时一次，替 meow 的 memory-reflect）
      if (cfg.reflect.enabled) {
        const before = out.messages?.length ?? 0;
        out = maybeReflect(out, agent, payload, appendMsg);
        if ((out.messages?.length ?? 0) > before) marks.reflect = true;
      }

      // ---- 三、首轮快照 / 压缩后补回
      // 两道判定：本步 inbox 里有没有（防同一批重复）、上下文 surface 里还有没有（真正的真相）。
      if (hasSnapshot(out.messages) || hasLiveSnapshot(agent.session)) {
        if (cfg.log) console.log('[server-memory] 上下文里已有快照，跳过注入');
        return finish(out);
      }
      if (lastSnapshotTurn.get(key) === turn) return finish(out); // 同轮只试一次
      lastSnapshotTurn.set(key, turn);
      const { store, dbPath } = storeFor(cfg, { agent });
      const path = agentsPathOf(cfg);
      const text = buildSnapshot({
        dbPath,
        counts: store.counts(),
        projects: store.projectNames(),
        recent: store.recent(3),
        residentStats: fileOk(path) ? residentStats(path) : null,
        levels: LEVELS,
      });
      const msg = snapshotMessage(text, createUserMessage);
      if (msg) {
        marks.snapshot = true;
        out = appendMsg(msg);
        if (cfg.log) {
          // 判定现场一起打出来：万一还是每轮重复注入，看 diag 就知道是 nodes 不是数组、
          // 还是快照那条已被 fold 掉（ours>0 但 hit=false）。
          console.log(`[server-memory] 注入记忆快照（第 ${turn} 轮，上下文 ${out.messages?.length ?? 0} 条）diag=${JSON.stringify(snapDiag)}`);
        }
      }
      return finish(out);
    } catch (err) {
      if (cfg.log) console.warn('[server-memory] 快照注入跳过：', err?.message ?? err);
      return decision;
    }
  });

  // ------------------------------------------------------------- dream
  function dreamConfig() {
    return {
      enabled: cfg.dream.enabled,
      idleMinutes: cfg.dream.idleMinutes,
      checkMinutes: cfg.dream.checkMinutes,
      mergeThreshold: cfg.dream.mergeThreshold,
      staleDays: cfg.dream.staleDays,
      staleMaxImportance: cfg.dream.staleMaxImportance,
    };
  }

  function doDream(store, { dryRun = false, note = '' } = {}) {
    const res = runDream(store, { ...dreamConfig(), hostProjects: cfg.resident.hostProjects, dryRun });
    if (!dryRun) logDream(store, res, note);
    return res;
  }

  register(defineTool({
    name: 'dream',
    description: '整理记忆库：合并重复条目 / 标记久未动的过时条目 / 挑出该常驻的。默认只预演。',
    parameters: {
      confirm: { type: 'boolean', description: 'true 才真改状态（合并=归档旧条，过时=stale）' },
      syncResident: { type: 'boolean', description: 'true 顺带把常驻段同步进 AGENTS.md' },
    },
    output: TEXT_OUTPUT(),
    async execute(args, exec) {
      const { store } = storeFor(cfg, exec);
      const res = doDream(store, { dryRun: args.confirm !== true, note: '手动 dream' });
      const out = [`dream${args.confirm === true ? '（已落盘）' : '（预演）'}：${res.summary}`];
      out.push(`在册 active：${res.before} → ${res.after}（差 ${res.before - res.after}，应等于合并 ${res.merged.length} + stale ${res.staled.length}）`);
      for (const m of res.merged.slice(0, 8)) out.push(`  · 合并 ${m.level}/${m.id.slice(0, 8)} → ${m.into.slice(0, 8)}（${(m.sim * 100).toFixed(0)}%）`);
      for (const t of res.staled.slice(0, 8)) out.push(`  · 过时 ${t.level}/${t.id.slice(0, 8)}（${t.ageDays} 天没动）`);
      for (const r of res.resident.slice(0, 8)) out.push(`  · 可常驻 ${r.level}/${r.id.slice(0, 8)}（imp=${r.importance}）`);
      if (args.confirm === true && args.syncResident === true) {
        const path = agentsPathOf(cfg);
        const { bodies, parts } = computeResident(store, path);
        const wr = updateResident(path, bodies);
        out.push('', fmtResident(parts, '（dream 后同步）'), `备份：${wr.backup}`);
      }
      return out.join('\n');
    },
  }));

  // 非高峰时段判定：主人 2026-11-30 要求「非高峰期定时整理记忆」，
  // 白天整理既打扰又贵（DeepSeek 闲时价窗口之外按原价算）。
  // 注意：不要往 ctx 上挂自定义属性——Cordis 的 ctx 是 Proxy，
  // 写未 provide 的键会抛 "cannot set property ... without provide"，
  // 而且是**整个插件 entry 不激活**（工具、注入、定时器全没了），
  // 2026-11-30 20:00 就这么翻过一次车。
  const inDreamWindow = (now = new Date()) => inDreamWindowOf(cfg.dream, now);
  // 窗口归属日：跨夜窗口（如 22→6）里凌晨那半边算前一天，避免同一个夜里被当成两天各跑一次。
  const dreamWindowKey = (now = new Date()) => {
    const d = new Date(now);
    if (Number(cfg.dream.windowStart) > Number(cfg.dream.windowEnd) && d.getHours() < Number(cfg.dream.windowEnd)) {
      d.setDate(d.getDate() - 1);
    }
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  };
  const dreamStatePath = statePathOf(cfg);
  let lastDreamWindow = String(readState(dreamStatePath).lastDreamWindow ?? '');

  // 空闲自动整理：每 checkMinutes 看一次「多久没人说话」，够久了就整理一次
  const lastRecallTurn = new Map();
  let lastActivity = Date.now();
  let dreamRunning = false;
  const touch = () => { lastActivity = Date.now(); };
  if (cfg.dream.enabled) {
    const timer = setInterval(async () => {
      if (dreamRunning) return;
      const idle = Date.now() - lastActivity;
      if (idle < cfg.dream.idleMinutes * 60000) return;
      if (!inDreamWindow()) return;
      const wkey = dreamWindowKey();
      if (cfg.dream.oncePerWindow !== false && lastDreamWindow === wkey) return;
      dreamRunning = true;
      try {
        const live = cfg.workspaces.filter((w) => existsSync(dbPathFor(w, cfg.projectDir, cfg.dbName)));
        if (live.length === 0) return;
        // 每个工作区一个库，各自整理各自的
        for (const ws of live) {
          const dbp = dbPathFor(ws, cfg.projectDir, cfg.dbName);
          try {
            const store = new Store(dbp, {});
            const res = doDream(store, { note: `空闲 ${Math.round(idle / 60000)} 分钟自动整理` });
            if (cfg.log) console.warn(`[server-memory] dream ${ws}：${res.summary}`);
          } catch (err) {
            if (cfg.log) console.warn(`[server-memory] dream ${ws} 失败：`, err?.message ?? err);
          }
        }
        lastActivity = Date.now();
        lastDreamWindow = wkey;
        try { writeState(dreamStatePath, { ...readState(dreamStatePath), lastDreamWindow: wkey }); } catch { /* 记账失败不影响整理 */ }
      } catch (err) {
        if (cfg.log) console.warn('[server-memory] dream 失败：', err?.message ?? err);
      } finally {
        dreamRunning = false;
      }
    }, Math.max(1, cfg.dream.checkMinutes) * 60000);
    timer.unref?.();
  }

  // ------------------------------------------------------------- prompt
  ctx.systemPrompt.section({
    name: 'tool:server_memory',
    order: 2350,
    text: '本机记忆工具（v2，读写 `.dsh-meow/memory.db`）：`mem_recall` 检索（中文 bigram + IDF，门槛已放宽）；`mem_write` 写入（默认预演，`confirm: true` 落盘）；`mem_audit` 体检（各层条数 / 失效路径 / AGENTS.md 体积）。'
      + '语义工具：`mem_remember`（记住，带 level/project/importance/resident）、`mem_search`（查）、`mem_update`（改）、`mem_project`（项目全景）、`mem_resident_sync`（常驻同步，默认预演）、`dream`（空闲整理，默认预演）。'
      + '还有 `mem_read`（按 id 读全文）、`mem_find_similar`（查重）、`mem_forget`（归档，默认预演）、`mem_lint`（规范体检：没关键词 / 截断 / 项目名对不上 / 放错层 / 重复）。'
      + '常驻段（~/.dsh/AGENTS.md 的 §2/§3）由本插件维护，别手改那两段的 auto 块。'
      + '面板：设置 → 记忆库（条数 / 常驻段原文 / 实时召回 / 规范体检 / dream 记录），最下面「配置」可直接调召回门槛与 dream 频率，保存即生效、不用重启。',
  });

  // ------------------------------------------- 每轮结束：由模型判断要不要反思
  // 主人 m01285 的要求：「每轮结束由模型判断是否需要记忆反思，而不是按时间」。
  // 流程分两段，便宜的先来：
  //   ① 本地粗筛——本轮有没有真的干活（非记忆类工具调用 ≥ minToolSteps、文本够长）、
  //      本轮自己有没有已经写过库、距离上次反思是否超过 quietMinutes；
  //   ② 花一次极小请求（maxTokens≈24、只让它吐一行 YES|理由 或 NO）问模型。
  // YES 就用 agent.followup() 排一个独立反思 turn——和 meow 一样是真 turn，会真的调工具写库。
  let llmService = null;
  try {
    ctx.inject(['llm'], (llmCtx) => { llmService = llmCtx?.llm ?? null; });
  } catch (err) {
    console.warn('[server-memory] llm 服务不可用，模型判断停用：', err?.message ?? err);
  }

  const lastModel = new Map(); // agentId → {provider, model}，pre-step 里顺手记下
  const lastJudge = new Map(); // agentId → {at, need, why, sent}

  function routeOf(agent) {
    try {
      const header = agent?.session?.requestHeader?.();
      const provider = header?.config?.provider;
      const model = header?.config?.model;
      if (typeof provider === 'string' && provider && typeof model === 'string' && model) return { provider, model };
    } catch { /* 取不到就退回缓存的 modelSelection */ }
    return lastModel.get(agent?.id ?? agent?.session?.header?.id ?? '') ?? null;
  }

  async function askModel(agent, turnText, signal) {
    const route = routeOf(agent);
    if (!route || typeof llmService?.stream !== 'function') return null;
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(new Error('judge timeout')), cfg.reflect.judgeTimeoutMs);
    if (typeof timer.unref === 'function') timer.unref();
    const relay = () => { try { ac.abort(signal?.reason); } catch { /* ignore */ } };
    try { signal?.addEventListener?.('abort', relay, { once: true }); } catch { /* ignore */ }
    try {
      const stream = llmService.stream({
        provider: route.provider,
        model: route.model,
        system: JUDGE_SYSTEM,
        messages: judgeMessages(turnText),
        temperature: 0,
        maxTokens: cfg.reflect.judgeMaxTokens,
        sessionId: agent?.session?.id ?? agent?.session?.header?.id,
        purpose: 'server-memory-judge',
        signal: ac.signal,
      });
      let text = '';
      let failed = '';
      for await (const chunk of stream) {
        if (chunk?.type === 'text-delta') text += chunk.text ?? '';
        else if (chunk?.type === 'finish' && chunk.reason?.kind && chunk.reason.kind !== 'stop') {
          failed = `${chunk.reason.kind}:${chunk.reason.failure?.code ?? ''}`;
        }
        if (text.length > 240) break;
      }
      // finish 不等于 stop 也别急着判死：max-tokens 截断时模型往往已经吐出 YES/NO，
      // 只要正文能解析就用解析结果（之前这里直接返回 NO，导致永远不反思）。
      const verdict = parseVerdict(text);
      if (verdict && verdict.need) return { ...verdict, raw: failed ? `${verdict.raw} (finish ${failed})` : verdict.raw };
      if (failed) return { need: false, why: '', raw: `finish ${failed} text=${text.slice(0, 60)}` };
      return verdict;
    } finally {
      clearTimeout(timer);
      try { signal?.removeEventListener?.('abort', relay); } catch { /* ignore */ }
    }
  }

  ctx.on('agent/turn-stopping', async (payload) => {
    if (!cfg.reflect.enabled) return;
    if (cfg.reflect.mode !== 'model' && cfg.reflect.mode !== 'both') return;
    try {
      refreshCfg();
      const agent = payload?.agent;
      if (!agent) return;
      // 手动触发的正文优先：它是主人按的按钮，不该被冷却/阈值挡掉。
      if (pendingReflect) {
        const text = pendingReflect;
        pendingReflect = '';
        const msg = reflectTaskMessage(text, createUserMessage);
        if (msg && typeof agent.followup === 'function') {
          agent.followup(msg);
          writeState(statePathOf(cfg), { ...readState(statePathOf(cfg)), lastReflectAt: Date.now(), lastReflectTurn: Number(payload?.turn) || 0 });
          if (cfg.log) console.log('[server-memory] 手动触发反思：已落盘，折叠条随本轮出现');
        }
        return;
      }
      const key = agent.id ?? agent.session?.header?.id ?? 'unknown';
      const events = typeof agent.session?.ownEvents === 'function' ? agent.session.ownEvents() : (agent.session?.events ?? []);
      const scan = scanTurnEvents(Array.isArray(events) ? events : []);
      // 本地粗筛。注意两点与旧实现不同：
      //  a) 本轮自己写过记忆（wroteMemory）不再跳过 —— 喵记忆写完照旧反思一遍，
      //     它的任务是「回头查漏、补改旧条目」，不是「第一次写」。跳过会让主人觉得插件死了。
      //  b) 工具步数够多就不问模型，直接反思（喵记忆的 consecutiveToolSteps 阈值）。
      if (scan.sawOurs) {
        if (cfg.log) console.log('[server-memory] 本轮已在反思中，跳过');
        return;
      }
      if (scan.text.replace(/\s+/g, '').length < cfg.reflect.minChars) return;
      // 冷却要跨进程活：lastJudge 是内存 Map，重启就清空，于是「刚反思完 + 重启」
      // 会立刻再来一次（2026-11-30 实测 23:26 反思过，23:35 重启，23:49 又来一条，
      // 主人看到的就是两个挨着的折叠条）。所以再拿 state.lastReflectAt 兜一道。
      // 冷却只在「同一个会话」里算：state.lastReflectAt 是全局一份，
      // 不分会话会把 A 会话的反思时间用在 B 会话上（2026-11-30 修）。
      const stCool = readState(statePathOf(cfg));
      const lastAt = Number(stCool.lastReflectAt ?? 0);
      const sameSession = String(stCool.lastReflectSession ?? '') === String(key);
      const cooledAt = sameSession && Number.isFinite(lastAt) && lastAt > 1e12 ? lastAt : 0;
      const prev = lastJudge.get(key);
      const prevAt = Math.max(prev && Number(prev.at) ? Number(prev.at) : 0, cooledAt);
      // 强信号豁免：这一轮主人明确在纠正我、定规矩、说「记住」——这种最该记，
      // 不该被「刚反思过」挡住（主人 2026-11-30 亲自提的场景：反思完十分钟干完一件事，
      // 之后又冒出重要信息，不能等到冷却结束才记）。
      const strongSignal = /(记住|以后都|以后别|不要再|别再|不是这样|你错了|纠正|必须|约定|规矩|定个规则)/.test(String(scan.text ?? '').slice(-800));
      if (prevAt && !strongSignal && Date.now() - prevAt < cfg.reflect.quietMinutes * 60000) {
        if (cfg.log) console.log(`[server-memory] 冷却中（${Math.round((Date.now() - prevAt) / 60000)} / ${cfg.reflect.quietMinutes} 分钟），跳过`);
        return;
      }
      if (strongSignal && prevAt && Date.now() - prevAt < cfg.reflect.quietMinutes * 60000 && cfg.log) {
        console.log('[server-memory] 本轮有强信号（纠正/定规矩），跳过冷却直接判断');
      }
      // 轮次间隔：同一个会话里不能连着几轮反复反思。
      const stPrev = readState(statePathOf(cfg));
      const curTurn = Number(payload?.turn);
      const prevTurn = Number(stPrev.lastReflectTurn);
      // `curTurn > prevTurn` 这一条不能省：重启后 turn 计数从头开始，state 里还留着上次的大数，
      // 差值变成负数（实测「距上次反思只隔 -53 轮」），`< minTurnsBetween` 永真 → 反思永久失效。
      if (Number.isFinite(curTurn) && Number.isFinite(prevTurn) && curTurn > prevTurn && curTurn - prevTurn < cfg.reflect.minTurnsBetween) {
        if (cfg.log) console.log(`[server-memory] 距上次反思只隔 ${curTurn - prevTurn} 轮（阈值 ${cfg.reflect.minTurnsBetween}），跳过`);
        return;
      }
      const bodyChars = scan.text.replace(/\s+/g, '').length;
      const auto = scan.toolSteps >= cfg.reflect.autoToolSteps && bodyChars >= cfg.reflect.autoMinChars;
      if (!auto && scan.toolSteps < cfg.reflect.minToolSteps) return;
      // 走模型判断通道时也要求本轮有点体量，一句话的往返不值得花一次判断
      if (!auto && bodyChars < cfg.reflect.autoMinChars) return;
      const verdict = auto
        ? { need: true, why: `本轮 ${scan.toolSteps} 步工具，按阈值自动反思`, raw: 'AUTO' }
        : await askModel(agent, scan.text, payload?.signal);
      if (!verdict) return;
      const rec = { at: Date.now(), need: verdict.need, why: verdict.why, raw: verdict.raw.slice(0, 80), sent: false };
      if (verdict.need) {
        const { store } = storeFor(cfg, { agent });
        const counts = store.counts();
        const levels = {};
        let total = 0;
        for (const l of LEVELS) { const n = counts[l]?.active ?? 0; if (n) levels[l] = n; total += n; }
        let lastDream = '';
        try {
          lastDream = store.db.prepare("SELECT summary FROM dream_log WHERE summary LIKE '%合并%' ORDER BY run_at DESC LIMIT 1").get()?.summary ?? '';
        } catch { /* 没有 dream_log 就算了 */ }
        let projects = [];
        try { projects = store.projectNames(); } catch { /* 没 project 表就算了 */ }
        const text = buildReflectTaskText({
          total, levels, lastDream, why: verdict.why, projects,
          trigger: verdict.raw === 'AUTO'
            ? `阈值触发：本轮 ${scan.toolSteps} 步工具 ≥ ${cfg.reflect.autoToolSteps}`
            : `模型判断：${verdict.why}`,
          mode: scan.wroteMemory ? 'check' : 'full',
        });
        const msg = reflectTaskMessage(text, createUserMessage);
        if (msg) {
          agent.followup(msg);
          markReflectInjected(verdict.why);
          rec.sent = true;
          const path = statePathOf(cfg);
          writeState(path, { ...readState(path), lastReflectAt: Date.now(), lastReflectSession: key, lastReflectWhy: verdict.why, lastReflectTurn: Number.isFinite(curTurn) ? curTurn : readState(path).lastReflectTurn });
          if (cfg.log) console.log(`[server-memory] ${verdict.raw === 'AUTO' ? '阈值触发' : '模型判断'}要反思（${verdict.why || '无理由'}）→ 已排反思 turn`);
        }
      } else if (cfg.log) {
        console.log(`[server-memory] 模型判断不用反思（${verdict.raw.slice(0, 40)}）`);
      }
      lastJudge.set(key, rec);
      runtime.lastJudge = rec;
    } catch (err) {
      if (cfg.log) console.warn('[server-memory] 反思判断跳过：', err?.message ?? err);
    }
  });

  // -------------------------------------------------------------- 面板接口
  // 只读 HTTP，走宿主 webServer；没有这个服务就安静跳过（插件其余功能照常）。
  // webServer 是可选依赖：CLI 模式下没有它，插件其余功能照常。
  // 必须用 ctx.inject 等它激活，直接 ctx.get 在这一步还是 undefined。
  try {
    ctx.inject(['webServer'], (webCtx) => {
      const disposeApi = registerApi(webCtx, { cfg, rank, log: (m) => console.warn(String(m)), cfgCache, runtime });
      if (typeof webCtx.effect === 'function') webCtx.effect(() => disposeApi);
    });
  } catch (err) {
    console.warn('[server-memory] 面板接口挂载失败：', err?.message ?? err);
  }

  if (cfg.log) console.warn(`[server-memory] 工具已注册 ${registered} 个`);
}

// ------------------------------------------------------------- utilities

function normalizeLevel(raw) {
  const map = {
    lesson: 'lesson', lessons: 'lesson',
    fact: 'fact', facts: 'fact',
    topic: 'topic', topics: 'topic',
    rules: 'rules', rule: 'rules',
    project: 'project',
    soul: 'soul',
    user: 'user',
  };
  const k = String(raw ?? '').trim().toLowerCase();
  if (!map[k]) throw new Error(`未知层级「${raw}」，可选：${LEVELS.join('/')}`);
  return map[k];
}

function clampInt(v, lo, hi) {
  const n = Math.round(Number(v));
  if (!Number.isFinite(n)) return lo;
  return Math.min(hi, Math.max(lo, n));
}

/** 自动提关键词：中文高频 bigram + 英文长词 + 编号。 */
export function autoKeywords(content, limit = 12) {
  const s = String(content ?? '');
  const freq = new Map();
  for (const run of s.toLowerCase().match(CJK_RE) ?? []) {
    if (run.length === 2) { if (!STOP_CJK.has(run)) freq.set(run, (freq.get(run) ?? 0) + 1); continue; }
    for (let i = 0; i + 2 <= run.length; i += 1) {
      const bg = run.slice(i, i + 2);
      if (STOP_CJK.has(bg)) continue;
      freq.set(bg, (freq.get(bg) ?? 0) + 1);
    }
  }
  const ascii = [...new Set((s.match(/[A-Za-z0-9][A-Za-z0-9_.\-/]{2,}/g) ?? []).map((x) => x.toLowerCase()))];
  const top = [...freq.entries()].sort((a, b) => b[1] - a[1]).slice(0, limit).map(([w]) => w);
  return [...new Set([...ascii.slice(0, 4), ...top])].slice(0, limit);
}

function indent(text) {
  return String(text).split('\n').map((l) => `  │ ${l}`).join('\n');
}
