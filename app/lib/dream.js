// lib/dream.js — 空闲自动整理：合并重复、标记过时、挑出该常驻的。
//
// 铁律：**只改状态，不删数据**。合并 = 旧的那条 status 改成 archived 并记下被谁吸收；
// 过时 = status 改成 stale。任何一步都能人手翻回去。
import { similarity } from './resident.js';

const DAY = 86400000;

/**
 * @param {object} store Store 实例
 * @param {object} opts { mergeThreshold, mergeMinLen, staleDays, staleMaxImportance, dryRun }
 * @returns {{merged:Array, staled:Array, resident:Array, before:number, after:number, summary:string}}
 */
export function runDream(store, opts = {}) {
  const mergeThreshold = Number(opts.mergeThreshold ?? 0.72);
  const mergeMinLen = Number(opts.mergeMinLen ?? 24);
  const staleDays = Number(opts.staleDays ?? 120);
  const staleMaxImp = Number(opts.staleMaxImportance ?? 1);
  const dryRun = opts.dryRun === true;
  const now = opts.now ?? Date.now();

  const activeCount = () => Object.values(store.counts()).reduce((n, c) => n + (c.active ?? 0), 0);
  const before = activeCount();

  // 1) 合并重复：同层内两两比，留「重要度高 / 更新更近」的那条
  const merged = [];
  for (const lv of ['fact', 'lesson', 'topic', 'rules', 'project', 'user', 'soul']) {
    if (!store.hasLevel(lv)) continue;
    const rows = store.list(lv, { status: 'active' })
      .filter((r) => String(r.content ?? '').length >= mergeMinLen)
      .sort((a, b) => (b.importance ?? 1) - (a.importance ?? 1) || Number(b.updated_at ?? 0) - Number(a.updated_at ?? 0));
    const kept = [];
    for (const r of rows) {
      const twin = kept.find((k) => similarity(k.content, r.content) >= mergeThreshold);
      if (!twin) { kept.push(r); continue; }
      merged.push({ level: lv, id: r.id, into: twin.id, sim: similarity(twin.content, r.content) });
      if (!dryRun) {
        store.update(lv, r.id, {
          status: 'archived',
          superseded_by: twin.id,
          title: `${r.title ?? ''} [merged→${String(twin.id).slice(0, 8)}]`.trim(),
        });
      }
    }
  }

  // 2) 标记过时：很久没动过、重要度又最低的
  const staled = [];
  const cutoff = now - staleDays * DAY;
  for (const lv of ['fact', 'lesson', 'topic']) {
    if (!store.hasLevel(lv)) continue;
    for (const r of store.list(lv, { status: 'active' })) {
      if ((r.importance ?? 1) > staleMaxImp) continue;
      if (Number(r.updated_at ?? r.created_at ?? now) > cutoff) continue;
      if (r.resident === 1) continue; // 常驻的不许自动降级
      staled.push({ level: lv, id: r.id, ageDays: Math.round((now - Number(r.updated_at ?? now)) / DAY) });
      if (!dryRun) store.update(lv, r.id, { status: 'stale' });
    }
  }

  // 3) 挑出该常驻的：只算「该进 AGENTS.md 的」，项目层不算（它走 项目全景）
  const hostProjects = opts.hostProjects ?? ['zgy-server'];
  const minImp = opts.residentMinImportance ?? 3;
  const inHost = (r) => hostProjects.includes(String(r.project ?? '').trim())
    || (String(r.project ?? '').split(',').map((x) => x.trim()).some((x) => hostProjects.includes(x)));
  const resident = store.allActive()
    .filter((r) => r.level !== 'project')
    .filter((r) => r.resident !== 1)
    .filter((r) => (r.importance ?? 1) >= minImp)
    .filter((r) => (r.level === 'rules' ? true : inHost(r)))
    .map((r) => ({ level: r.level, id: r.id, importance: r.importance, project: r.project ?? '' }));

  const after = dryRun ? before : activeCount();
  const summary = `合并 ${merged.length} / 标记 stale ${staled.length} / 新入常驻 ${resident.length}`;
  return { merged, staled, resident, before, after, summary, dryRun };
}

/** dream 结果写一行日志（表结构与 meow 一致：id/run_at/summary/changes/note）。 */
export function logDream(store, res, note = '') {
  const changes = {
    merged: res.merged,
    staled: res.staled,
    resident: res.resident,
    before: res.before,
    after: res.after,
  };
  store.logDream?.({ summary: res.summary, changes, note });
}
