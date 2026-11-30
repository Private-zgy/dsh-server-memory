// 面板可改的运行时配置：一份 JSON overlay，改完热生效，不必重写 profile 的 cordis.patch.yml。
//
// 为什么单独存一份而不是改 patch：
//   1. patch 是 YAML，手写序列化容易把主人的注释和顺序搞乱；
//   2. patch 改动要重启 dsh，而调召回门槛是「试着调到顺手」的活，必须能立刻见效；
//   3. 分层清楚：patch 定「库在哪、装不装」（部署级），overlay 定「门槛多松、dream 多勤」（调参级）。
//
// 只认白名单键 + 范围 clamp：面板传什么都不能把插件弄坏。
import { existsSync, readFileSync, statSync, writeFileSync, fsyncSync, openSync, closeSync, renameSync, copyFileSync, mkdirSync } from 'node:fs';
import { join, dirname } from 'node:path';

export const OVERLAY_NAME = 'server-memory.config.json';

// 面板据此渲染控件；服务端据此校验。两边共用一份，不会跑偏。
export const SPEC = {
  recall: {
    minHits: { type: 'number', min: 1, max: 5, step: 1, label: '最少命中词数', hint: '默认 1（meow 是 2，中文常配不上）' },
    minCoverage: { type: 'number', min: 0, max: 1, step: 0.05, label: '最少覆盖率', hint: '查询词被覆盖的比例，默认 0' },
    topK: { type: 'number', min: 1, max: 30, step: 1, label: '返回条数', hint: 'mem_recall 默认取几条' },
    halfLifeDays: { type: 'number', min: 1, max: 3650, step: 1, label: '时间衰减半衰期(天)', hint: '越大越不看新旧' },
    importanceBoost: { type: 'number', min: 0, max: 2, step: 0.02, label: '重要度权重', hint: '0 = 不看 importance' },
    includeArchived: { type: 'boolean', label: '连归档一起搜', hint: '默认只搜 active' },
    injectEnabled: { type: 'boolean', label: '自动召回注入', hint: '按本轮提问自动塞命中条目' },
    injectTopK: { type: 'number', min: 0, max: 5, step: 1, label: '自动注入条数', hint: '默认 2' },
    injectMinScore: { type: 'number', min: 0, max: 50, step: 0.5, label: '自动注入分数线', hint: '低于它的不进上下文' },
  },
  resident: {
    autoWrite: { type: 'boolean', label: '允许写常驻段', hint: '关掉则常驻同步只预演' },
    minImportance: { type: 'number', min: 1, max: 4, step: 1, label: '进常驻的最低重要度', hint: '默认 3' },
    maxPerLevel: { type: 'number', min: 1, max: 50, step: 1, label: '每层最多几条', hint: '防常驻段膨胀' },
    dedupeThreshold: { type: 'number', min: 0, max: 1, step: 0.05, label: '去重相似度', hint: '与手写行这么像就不进 auto 块' },
    maxBytes: { type: 'number', min: 4096, max: 65536, step: 1024, label: '常驻段字节上限', hint: '宿主的注入预算 64KB' },
  },
  reflect: {
    enabled: { type: 'boolean', label: '自动反思', hint: '关掉就完全不自省，只能面板手动触发' },
    mode: { type: 'enum', values: ['model', 'interval', 'both'], label: '触发方式', hint: 'model=每轮结束由模型判断（默认）；interval=按小时；both=两者' },
    hours: { type: 'number', min: 1, max: 168, step: 1, label: '兜底间隔（小时）', hint: '仅 interval/both 用' },
    minTurns: { type: 'number', min: 1, max: 20, step: 1, label: '至少几轮后才提示', hint: '默认 2，免得一上来就唠叨' },
    minToolSteps: { type: 'number', min: 1, max: 50, step: 1, label: '粗筛：至少几步工具调用', hint: '低于它连模型都不问，省 token' },
    minChars: { type: 'number', min: 0, max: 2000, step: 10, label: '粗筛：正文至少多长', hint: '字符数，默认 40（太严会永远不触发）' },
    quietMinutes: { type: 'number', min: 1, max: 1440, step: 1, label: '同会话最短间隔（分钟）', hint: '默认 10，防连着刷' },
    judgeMaxTokens: { type: 'number', min: 16, max: 2000, step: 16, label: '判断请求的 maxTokens', hint: '默认 256；太小会被 max-tokens 截断成「不用反思」' },
    judgeTimeoutMs: { type: 'number', min: 1000, max: 60000, step: 500, label: '判断超时(ms)', hint: '超时就当不用反思' },
  },
  dream: {
    enabled: { type: 'boolean', label: '空闲自动整理', hint: '合并重复 / 标记过时' },
    idleMinutes: { type: 'number', min: 5, max: 10080, step: 5, label: '空闲多少分钟才整理', hint: '默认 180' },
    checkMinutes: { type: 'number', min: 1, max: 240, step: 1, label: '多久检查一次', hint: '默认 5' },
    mergeThreshold: { type: 'number', min: 0.3, max: 1, step: 0.02, label: '合并相似度阈值', hint: '默认 0.72，调低更激进' },
    staleDays: { type: 'number', min: 1, max: 3650, step: 1, label: '多少天没动算过时', hint: '默认 120' },
    staleMaxImportance: { type: 'number', min: 1, max: 4, step: 1, label: '过时判定的重要度上限', hint: '只标 imp ≤ 这个值的' },
    syncResident: { type: 'boolean', label: '整理后同步常驻段', hint: '顺手把该常驻的写进 AGENTS.md' },
  },
};

export function overlayPathOf(cfg) {
  return join(cfg.dshHome || process.env.DSH_HOME || '.dsh', OVERLAY_NAME);
}

function clampNumber(v, spec) {
  let n = Number(v);
  if (!Number.isFinite(n)) return null;
  if (spec.min !== undefined) n = Math.max(spec.min, n);
  if (spec.max !== undefined) n = Math.min(spec.max, n);
  if (spec.step && spec.step >= 1) n = Math.round(n);
  else n = Math.round(n * 1000) / 1000;
  return n;
}

/** 白名单过滤 + 类型校验 + 范围 clamp。返回 {value, applied, rejected}。 */
export function sanitize(patch) {
  const value = {};
  const applied = [];
  const rejected = [];
  if (!patch || typeof patch !== 'object') return { value, applied, rejected: ['整体不是对象'] };
  for (const [group, fields] of Object.entries(SPEC)) {
    const src = patch[group];
    if (src === undefined) continue;
    if (!src || typeof src !== 'object') { rejected.push(`${group}：不是对象`); continue; }
    const kept = {};
    for (const [key, raw] of Object.entries(src)) {
      const spec = fields[key];
      if (!spec) { rejected.push(`${group}.${key}：不认识的键`); continue; }
      if (spec.type === 'boolean') {
        if (typeof raw !== 'boolean') { rejected.push(`${group}.${key}：要 true/false`); continue; }
        kept[key] = raw;
        applied.push(`${group}.${key}`);
      } else if (spec.type === 'enum') {
        const v = String(raw ?? '').trim();
        if (!spec.values.includes(v)) { rejected.push(`${group}.${key}：只认 ${spec.values.join('/')}`); continue; }
        kept[key] = v;
        applied.push(`${group}.${key}`);
      } else {
        const n = clampNumber(raw, spec);
        if (n === null) { rejected.push(`${group}.${key}：不是数字`); continue; }
        kept[key] = n;
        applied.push(`${group}.${key}`);
      }
    }
    if (Object.keys(kept).length) value[group] = kept;
  }
  return { value, applied, rejected };
}

function deepMerge(target, patch) {
  for (const [k, v] of Object.entries(patch)) {
    if (v && typeof v === 'object' && !Array.isArray(v)) {
      target[k] = deepMerge({ ...(target[k] || {}) }, v);
    } else {
      target[k] = v;
    }
  }
  return target;
}

export function readOverlay(path) {
  try {
    if (!existsSync(path)) return { data: {}, mtime: 0, exists: false };
    const st = statSync(path);
    const raw = readFileSync(path, 'utf8');
    if (!raw.trim()) return { data: {}, mtime: st.mtimeMs, exists: true };
    return { data: JSON.parse(raw), mtime: st.mtimeMs, exists: true, bytes: st.size };
  } catch (err) {
    return { data: {}, mtime: 0, exists: true, error: err instanceof Error ? err.message : String(err) };
  }
}

/** 原子写：临时文件 + fsync + rename。先备份旧文件。 */
export function saveOverlay(path, patch, now = Date.now()) {
  const { value, applied, rejected } = sanitize(patch);
  if (!applied.length) return { ok: false, applied, rejected, reason: '没有任何合法键可写' };
  const cur = readOverlay(path);
  const merged = deepMerge({ ...(cur.data || {}) }, value);
  const text = `${JSON.stringify({ ...merged, _savedAt: new Date(now).toISOString() }, null, 2)}\n`;
  let backup = null;
  try {
    mkdirSync(dirname(path), { recursive: true });
    if (existsSync(path)) {
      const stamp = new Date(now).toISOString().replace(/[-:T]/g, '').slice(0, 14);
      backup = `${path}.bak-${stamp}`;
      copyFileSync(path, backup);
    }
    const tmp = `${path}.tmp-${process.pid}-${now}`;
    const fd = openSync(tmp, 'w', 0o600);
    try { writeFileSync(fd, text, 'utf8'); fsyncSync(fd); } finally { closeSync(fd); }
    renameSync(tmp, path);
    return { ok: true, applied, rejected, backup, path, value };
  } catch (err) {
    return { ok: false, applied, rejected, reason: err instanceof Error ? err.message : String(err) };
  }
}

/**
 * 把 overlay 合进 cfg（就地改）。带 mtime 缓存：文件没动就一条 stat 的开销。
 * 认不出的键直接丢掉，绝不因为写错一个键就让插件崩。
 */
export function applyOverlay(cfg, cache = { mtime: -1 }) {
  const path = overlayPathOf(cfg);
  let mtime = 0;
  try { mtime = existsSync(path) ? statSync(path).mtimeMs : 0; } catch { mtime = 0; }
  if (mtime === cache.mtime) return { changed: false, path, mtime, cache };
  const res = readOverlay(path);
  const { value } = sanitize(res.data || {});
  deepMerge(cfg, value);
  return { changed: true, path, mtime, applied: Object.keys(value), error: res.error, cache: { mtime } };
}

/** 面板展示用：当前生效值 + 哪些来自 overlay。 */
export function describe(cfg, path) {
  const res = readOverlay(path);
  const { value } = sanitize(res.data || {});
  const effective = {};
  const origin = {};
  for (const [group, fields] of Object.entries(SPEC)) {
    effective[group] = {};
    origin[group] = {};
    for (const key of Object.keys(fields)) {
      effective[group][key] = cfg[group]?.[key];
      origin[group][key] = value[group] && key in value[group] ? 'overlay' : 'default';
    }
  }
  return { path, exists: res.exists, bytes: res.bytes || 0, error: res.error, effective, origin, overlay: value, spec: SPEC };
}
