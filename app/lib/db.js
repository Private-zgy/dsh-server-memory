// lib/db.js — 直接读写 .dsh-meow/memory.db（meow-memory 的七层 schema）。
// 不迁移、不改列名；只在必要时 ALTER TABLE ADD COLUMN（M5 之前不用）。
import { DatabaseSync } from 'node:sqlite';
import { randomUUID } from 'node:crypto';
import { existsSync, statSync } from 'node:fs';

export const LEVELS = ['soul', 'user', 'project', 'fact', 'lesson', 'topic', 'rules'];

/**
 * 七层的归属判据（与 meow 原 schema 一致，不改列）。
 * 写记忆前先照这张表问一句「这条改的是我怎么做 / 主人是谁 / 现在什么样 / 过去发生过什么」，
 * 放错层的代价是：该常驻的没常驻、该召回的召不回。
 */
export const LEVEL_META = {
  soul: {
    label: '身份底色', purpose: '我是谁、语气根（几乎不改）',
    project: false, sub: [], example: '叫小肥鱼、称主人、先结论后细节的语气锚点',
  },
  user: {
    label: '主人画像', purpose: '他喜欢什么、反感什么、会怎么提要求',
    project: false, sub: [], example: '反感重复试错、要真实数字、界面上手就能懂',
  },
  project: {
    label: '项目档案', purpose: '某个项目的来龙去脉与进度',
    project: true,
    sub: ['overview', 'structure', 'decisions', 'quotes', 'ops', 'todo'],
    example: 'overview 是什么 / decisions 为什么这么定 / todo 还没做什么',
  },
  fact: {
    label: '现在的事实', purpose: '端口、路径、配置值、当前形态',
    project: true, sub: [], example: '折叠条 704px、门槛 10、反思阈值 12 步',
  },
  lesson: {
    label: '踩过的坑', purpose: '错误、纠正、以及最后怎么解决的（corrected 标记）',
    project: true, sub: [], example: 'ctx 挂自造属性导致整插件不激活',
  },
  topic: {
    label: '来龙去脉', purpose: '决策理由、历史脉络（为什么当初这么选）',
    project: true, sub: [], example: '为什么反思改双通道、为什么不用向量库',
  },
  rules: {
    label: '行为准则', purpose: '以后该怎么做（可执行、可检查）',
    project: true, sub: [], example: '重启前先 arm 便条；改插件先读参考实现',
  },
};

/** 某层的一句话说明，给工具描述和报错用。 */
export function levelHint(level) {
  const m = LEVEL_META[level];
  if (!m) return `未知层级（可选：${LEVELS.join(' / ')}）`;
  return `${level}＝${m.label}：${m.purpose}${m.sub.length ? `（子类 ${m.sub.join('/')}）` : ''}`;
}

/** 七层总览，一行一层，给面板与 mem_audit 用。 */
export function levelTable() {
  return LEVELS.map((l) => ({
    level: l,
    ...LEVEL_META[l],
  }));
}
export const LEVEL_LABEL = {
  soul: 'soul', user: 'user', project: 'project',
  fact: 'fact', lesson: 'lesson', topic: 'topic', rules: 'rules',
};
/** 表里一定有、且含义统一的列。 */
const BASE_COLS = [
  'id', 'title', 'content', 'importance', 'keywords', 'status',
  'source_session', 'hit_count', 'created_at', 'updated_at', 'last_accessed_at',
];

/** meow 的全局标记是字符串「全局」（不是 NULL），且 project 可能是逗号多值。 */
export const GLOBAL_PROJECT = '全局';

export function normalizeProject(p) {
  const s = String(p ?? '').trim();
  if (s === '' || s === 'global' || s === 'GLOBAL') return GLOBAL_PROJECT;
  return s;
}

export function isGlobalProject(p) {
  return normalizeProject(p) === GLOBAL_PROJECT;
}

/** 严格归属：project 字段里真正含该项目名（不含全局、不含空）。 */
export function projectOwns(field, want) {
  const f = String(field ?? '').trim();
  if (f === '' || isGlobalProject(f)) return false;
  return f.split(',').map((x) => x.trim()).includes(normalizeProject(want));
}

/** 条目归属是否覆盖 want：全局条目对任何项目都算，多值按逗号拆开比。 */
export function projectMatches(field, want) {
  const w = normalizeProject(want);
  const f = String(field ?? '').trim();
  if (f === '' || isGlobalProject(f)) return true;
  if (w === GLOBAL_PROJECT) return true; // 查「全局」时也把项目条目带出来，方便总览
  return f.split(',').map((x) => x.trim()).includes(w);
}

export function assertLevel(level) {
  if (!LEVELS.includes(level)) {
    throw new Error(`未知记忆层「${level}」，只能是 ${LEVELS.join(' / ')}`);
  }
  return level;
}

export function newId() {
  return `${Date.now().toString(36)}-${randomUUID().replace(/-/g, '').slice(0, 24)}`;
}

export function parseKeywords(raw) {
  if (Array.isArray(raw)) return raw.filter((x) => typeof x === 'string' && x.trim()).map((x) => x.trim());
  if (typeof raw !== 'string' || raw.trim() === '') return [];
  try {
    const v = JSON.parse(raw);
    if (Array.isArray(v)) return v.filter((x) => typeof x === 'string' && x.trim()).map((x) => x.trim());
  } catch { /* fall through: 逗号串 */ }
  return raw.split(/[,，\s]+/).map((x) => x.trim()).filter(Boolean);
}

export class Store {
  constructor(dbPath, opts = {}) {
    this.dbPath = dbPath;
    this.busyTimeout = Number(opts.busyTimeout ?? 5000);
    this.db = null;
    this.ino = null;
    this.cols = new Map();
  }

  open() {
    if (!existsSync(this.dbPath)) throw new Error(`记忆库不存在：${this.dbPath}`);
    const st = statSync(this.dbPath);
    if (this.db && this.ino === st.ino) return this.db;
    this.close();
    const db = new DatabaseSync(this.dbPath);
    db.exec(`PRAGMA busy_timeout = ${this.busyTimeout};`);
    db.exec('PRAGMA journal_mode = WAL;');
    db.exec('PRAGMA synchronous = NORMAL;');
    this.db = db;
    this.ino = st.ino;
    this.cols.clear();
    return db;
  }

  close() {
    if (this.db) {
      try { this.db.close(); } catch { /* already closed */ }
    }
    this.db = null;
    this.ino = null;
  }

  /** 某张表真实存在的列（缓存），用来避免给旧库写它没有的列。 */
  columns(level) {
    if (this.cols.has(level)) return this.cols.get(level);
    const rows = this.open().prepare(`PRAGMA table_info(${assertLevel(level)})`).all();
    const set = new Set(rows.map((r) => r.name));
    this.cols.set(level, set);
    return set;
  }

  /**
   * 按需加列（只 ADD COLUMN，不改不删）。superseded_by 用来记「这条被哪条取代了」，
   * 比单纯 status='archived' 多说一句因果，翻旧条目时不会只剩一句「已归档」。
   */
  ensureColumn(level, name, type = 'TEXT') {
    const L = assertLevel(level);
    if (this.columns(L).has(name)) return false;
    this.open().exec(`ALTER TABLE ${L} ADD COLUMN ${name} ${type}`);
    this.cols.get(L).add(name);
    return true;
  }

  /** 给所有层补齐 superseded_by（幂等，老库也能跑）。 */
  ensureSchema() {
    const added = [];
    for (const l of LEVELS) {
      if (!this.hasLevel(l)) continue;
      try { if (this.ensureColumn(l, 'superseded_by')) added.push(l); } catch { /* 库可能只读 */ }
    }
    return added;
  }

  hasLevel(level) {
    try {
      return this.columns(level).size > 0;
    } catch {
      return false;
    }
  }

  counts() {
    const out = {};
    for (const l of LEVELS) {
      if (!this.hasLevel(l)) continue;
      const r = this.open().prepare(`SELECT status, COUNT(*) AS c FROM ${l} GROUP BY status`).all();
      out[l] = Object.fromEntries(r.map((x) => [x.status, x.c]));
    }
    return out;
  }

  /**
   * 作用域分布：按 project 字段统计 active 条数（跨层汇总）。
   * 空 project 与「全局」合并成一条「全局」，方便面板直接显示「全局 N · 各项目 M」。
   * levelOf 也一并给出——面板要能点进去看。
   */
  projectCounts() {
    const out = new Map();
    for (const l of LEVELS) {
      if (!this.hasLevel(l)) continue;
      let rows = [];
      try {
        rows = this.open().prepare(`SELECT project, COUNT(*) AS c FROM ${l} WHERE status = 'active' GROUP BY project`).all();
      } catch { continue; }
      for (const r of rows) {
        const raw = r.project === null || r.project === undefined ? '' : String(r.project).trim();
        const names = !raw || raw === GLOBAL_PROJECT ? [GLOBAL_PROJECT] : raw.split(',').map((x) => x.trim()).filter(Boolean);
        for (const n of names) {
          const cur = out.get(n) ?? { project: n, count: 0, levels: {} };
          cur.count += r.c;
          cur.levels[l] = (cur.levels[l] ?? 0) + r.c;
          out.set(n, cur);
        }
      }
    }
    return [...out.values()].sort((a, b) => (b.project === GLOBAL_PROJECT ? -1 : a.project === GLOBAL_PROJECT ? 1 : b.count - a.count));
  }

  /**
   * 列条目。status 默认只看 active；传 'all' 看全部。
   * project 过滤：'*' 不过滤。
   */
  list(level, opts = {}) {
    const L = assertLevel(level);
    const status = opts.status ?? 'active';
    const where = [];
    const args = [];
    if (status !== 'all' && status !== 'any') { where.push('status = ?'); args.push(status); }
    const sql = `SELECT * FROM ${L}${where.length ? ` WHERE ${where.join(' AND ')}` : ''} ORDER BY importance DESC, updated_at DESC`;
    let rows = this.open().prepare(sql).all(...args).map((r) => this.#shape(L, r));
    // project 过滤在 JS 侧做：库里既有「全局」字符串，也有 `dsh,thinking-guard` 多值
    if (opts.project && opts.project !== '*') {
      const match = opts.strictProject ? projectOwns : projectMatches;
      rows = rows.filter((r) => match(r.project, opts.project));
    }
    if (opts.limit) rows = rows.slice(0, Number(opts.limit));
    return rows;
  }

  get(level, id) {
    const L = assertLevel(level);
    const row = this.open().prepare(`SELECT * FROM ${L} WHERE id = ?`).get(String(id));
    return row ? this.#shape(L, row) : null;
  }

  /** 按 id 在所有层里找。 */
  getAny(id) {
    for (const l of LEVELS) {
      if (!this.hasLevel(l)) continue;
      const r = this.get(l, id);
      if (r) return r;
    }
    return null;
  }

  #shape(level, row) {
    const r = { ...row, level };
    r.keywords = parseKeywords(row.keywords);
    if (r.project === undefined) r.project = null;
    return r;
  }

  insert(level, row) {
    const L = assertLevel(level);
    const cols = this.columns(L);
    const now = Date.now();
    const full = {
      id: row.id ?? newId(),
      title: row.title ?? '',
      content: row.content ?? '',
      importance: Number.isFinite(Number(row.importance)) ? Math.round(Number(row.importance)) : 1,
      keywords: JSON.stringify(parseKeywords(row.keywords)),
      status: row.status ?? 'active',
      source_session: row.source_session ?? null,
      hit_count: 0,
      created_at: row.created_at ?? now,
      updated_at: row.updated_at ?? now,
      last_accessed_at: row.last_accessed_at ?? null,
      project: row.project ?? (L === 'project' ? '未分类' : null),
      subcategory: row.subcategory ?? null,
      corrected: row.corrected ? 1 : 0,
      goal: row.goal ?? null,
      resident: row.resident ? 1 : 0,
      superseded_by: row.superseded_by ?? null,
    };
    if (L === 'project' && !full.project) full.project = '未分类';
    const use = Object.keys(full).filter((k) => cols.has(k) && full[k] !== undefined);
    const sql = `INSERT INTO ${L} (${use.join(',')}) VALUES (${use.map(() => '?').join(',')})`;
    this.open().prepare(sql).run(...use.map((k) => full[k]));
    return this.get(L, full.id);
  }

  update(level, id, patch = {}) {
    const L = assertLevel(level);
    const cols = this.columns(L);
    const sets = [];
    const args = [];
    const assign = (k, v) => {
      if (!cols.has(k)) return;
      sets.push(`${k} = ?`);
      args.push(v);
    };
    if (patch.content !== undefined) assign('content', String(patch.content));
    if (patch.title !== undefined) assign('title', String(patch.title ?? ''));
    if (patch.importance !== undefined) assign('importance', Math.round(Number(patch.importance)));
    if (patch.keywords !== undefined) assign('keywords', JSON.stringify(parseKeywords(patch.keywords)));
    if (patch.status !== undefined) assign('status', String(patch.status));
    if (patch.project !== undefined) assign('project', patch.project);
    if (patch.subcategory !== undefined) assign('subcategory', patch.subcategory);
    if (patch.goal !== undefined) assign('goal', patch.goal);
    if (patch.corrected !== undefined) assign('corrected', patch.corrected ? 1 : 0);
    if (patch.last_accessed_at !== undefined) assign('last_accessed_at', patch.last_accessed_at);
    if (patch.resident !== undefined) assign('resident', patch.resident ? 1 : 0);
    if (patch.superseded_by !== undefined) assign('superseded_by', patch.superseded_by);
    assign('updated_at', patch.updated_at ?? Date.now());
    if (sets.length === 0) return this.get(L, id);
    const sql = `UPDATE ${L} SET ${sets.join(', ')} WHERE id = ?`;
    this.open().prepare(sql).run(...args, String(id));
    return this.get(L, id);
  }

  bumpHit(level, id) {
    const L = assertLevel(level);
    this.open().prepare(`UPDATE ${L} SET hit_count = hit_count + 1, last_accessed_at = ? WHERE id = ?`)
      .run(Date.now(), String(id));
  }

  /** 项目名清单（project 层 + 其它层出现过的），供快照与导引用。 */
  projectNames() {
    const out = new Set();
    for (const l of LEVELS) {
      if (!this.hasLevel(l) || !this.columns(l).has('project')) continue;
      for (const r of this.open().prepare(`SELECT DISTINCT project FROM ${l} WHERE status = 'active' AND project IS NOT NULL`).all()) {
        const v = String(r.project ?? '').trim();
        if (!v || v === GLOBAL_PROJECT) continue;
        for (const p of v.split(',')) { const t = p.trim(); if (t && t !== GLOBAL_PROJECT) out.add(t); }
      }
    }
    return [...out].sort();
  }

  /** 最近更新 N 条（跨层）。 */
  recent(limit = 5) {
    const rows = [];
    for (const l of LEVELS) {
      if (!this.hasLevel(l)) continue;
      for (const r of this.open().prepare(`SELECT * FROM ${l} WHERE status = 'active' ORDER BY updated_at DESC LIMIT ?`).all(Number(limit))) {
        rows.push(this.#shape(l, r));
      }
    }
    rows.sort((a, b) => Number(b.updated_at ?? 0) - Number(a.updated_at ?? 0));
    return rows.slice(0, Number(limit));
  }

  /** 标了 resident 的条目（要进常驻段的）。 */
  residentItems() {
    const out = [];
    for (const l of LEVELS) {
      if (!this.hasLevel(l) || !this.columns(l).has('resident')) continue;
      const rows = this.open().prepare(`SELECT * FROM ${l} WHERE resident = 1 AND status = 'active'`).all()
        .map((r) => this.#shape(l, r));
      out.push(...rows);
    }
    return out;
  }

  /** 全层扫描，供检索与 dream 用。 */
  allActive(opts = {}) {
    const out = [];
    for (const l of LEVELS) {
      if (!this.hasLevel(l)) continue;
      out.push(...this.list(l, { status: opts.status ?? 'active', project: opts.project }));
    }
    return out;
  }

  /** 写入对话归档日志（dream_log 已有表，只复用不改结构）。 */
  logDream({ summary, changes, note }) {
    try {
      this.open().prepare('INSERT INTO dream_log (run_at, summary, changes, note) VALUES (?, ?, ?, ?)')
        .run(Date.now(), summary ?? null, changes ? JSON.stringify(changes) : null, note ?? null);
      return true;
    } catch {
      return false;
    }
  }
}
