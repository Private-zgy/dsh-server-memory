// lib/inject.js — 会话注入：首轮快照 + 压缩后自动补回。
//
// 判定方式只有一条：**看当前 messages 里还在不在本插件那条快照**。
//  - 新会话 → 不在 → 注入（首轮快照）
//  - 上下文被压缩折叠掉 → 不在 → 再注入（压缩后重注入）
// 不需要额外记状态，也不会在每轮重复塞。

export const SNAPSHOT_KIND = 'server-memory';
export const SNAPSHOT_FORM = 'snapshot';

function isSnapshot(msg) {
  const s = msg?.source;
  return Boolean(s && typeof s === 'object' && s.kind === SNAPSHOT_KIND && s.form === SNAPSHOT_FORM);
}

// 快照正文的固定首行。宿主重建 messages 时可能把 source 剥掉（只留 role/content），
// 只认 source 会在「明明还在上下文里」的时候判成没有 → 每轮重复注入。
// 所以再加一道文本判定：只要上下文里还有这一行，就算已经有快照。
export const SNAPSHOT_HEAD = '▸ 记忆快照（长期记忆已接入';

export function hasSnapshot(messages) {
  if (!Array.isArray(messages)) return false;
  return messages.some((m) => {
    if (isSnapshot(m)) return true;
    const role = typeof m?.role === 'string' ? m.role : m?.role?.name;
    if (role !== 'user') return false;
    return textOf(m).includes(SNAPSHOT_HEAD);
  });
}

/**
 * 上下文（surface）里还有没有快照：compaction 折叠会做 surface replace，
 * 被折掉的事件 seq 就从 session.nodes 里消失 —— 那才是真正需要补回的时候。
 * 只看 pre-step 的 messages 是不行的：那是 inbox.claim 的结果，只有本步新输入，
 * 历史全靠 session 拼，于是每轮都判成「没有」→ 每轮重复注入（2026-11-30 实测 5 轮 5 条）。
 */
// 上一次判定的现场，供日志排查（不参与逻辑）。
export const snapDiag = { at: 0, nodesType: '', nodesLen: -1, eventsLen: -1, ours: 0, hit: false };

export function hasLiveSnapshot(session) {
  snapDiag.at = Date.now();
  // Session 自己不带 nodes，模型可见的 seq 序列在它身上的 SurfaceManager 里：
  // dsh-session/lib/index.js:1402 `var Session = class Session` 的 `get surface()` 返回
  // 515 行的 `var SurfaceManager = class`，后者才有 `get nodes()`（607 行）。
  // 只试 session.nodes 会永远拿到 undefined → 每轮都判成「没有快照」（2026-11-30 实测 diag nodesType=undefined）。
  const view = session?.surface ?? session;
  snapDiag.nodesType = view?.nodes === undefined ? 'undefined' : (Array.isArray(view.nodes) ? 'array' : typeof view.nodes);
  snapDiag.nodesLen = Array.isArray(view?.nodes) ? view.nodes.length : -1;
  snapDiag.eventsLen = -1;
  snapDiag.ours = 0;
  snapDiag.hit = false;
  try {
    const nodes = view?.nodes;
    if (!Array.isArray(nodes)) return false;
    const live = new Set(nodes.map(Number));
    const events = typeof session?.ownEvents === 'function' ? session.ownEvents() : (session?.events ?? []);
    const list = Array.isArray(events) ? events : [];
    snapDiag.eventsLen = list.length;
    const base = Number(session?.inheritedEventCount ?? 0);
    for (let i = 0; i < list.length; i += 1) {
      const e = list[i];
      if (e?.type !== 'user/message') continue;
      const msg = e?.data;
      const src = msg?.source;
      // 双重认亲：source 可能被宿主投影剥掉（只剩 role/content），此时靠首行文本兜底。
      const bySrc = src?.kind === SNAPSHOT_KIND && src?.form === SNAPSHOT_FORM;
      const byText = !bySrc && textOf(msg).includes(SNAPSHOT_HEAD);
      if (!bySrc && !byText) continue;
      snapDiag.ours += 1;
      // 事件上的 seq 不一定在，取不到就按 ownEvents 的起点加下标推算（seq = inheritedEventCount + i）。
      const seq = Number.isFinite(Number(e?.seq)) ? Number(e.seq) : base + i;
      if (live.has(seq)) { snapDiag.hit = true; return true; }
    }
  } catch { /* 取不到就退回 inbox 判定 */ }
  return false;
}

function short(s, n = 42) {
  const t = String(s ?? '').replace(/\s+/g, ' ').trim();
  return t.length > n ? `${t.slice(0, n - 1)}…` : t;
}

function when(ts) {
  if (!ts) return '?';
  const d = new Date(Number(ts));
  const p = (x) => String(x).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

/**
 * 首轮快照正文。刻意短：只给「有什么、怎么用、最近动过什么」，
 * 具体内容留给检索，避免每轮烧 context。
 */
export function buildSnapshot({ dbPath, counts, projects, recent, residentStats, levels }) {
  const total = Object.entries(counts).reduce((n, [, c]) => n + (c.active ?? 0), 0);
  const byLevel = levels
    .map((l) => (counts[l]?.active ? `${l} ${counts[l].active}` : null))
    .filter(Boolean)
    .join(' / ');
  const out = [`${SNAPSHOT_HEAD}）`, ''];
  out.push(`库：${dbPath}`);
  out.push(`在册 ${total} 条：${byLevel || '（空）'}`);
  if (projects && projects.length) out.push(`项目：${projects.join(', ')}`);
  if (residentStats) {
    const s2 = residentStats.sections.find((s) => s.num === '2');
    const s3 = residentStats.sections.find((s) => s.num === '3');
    const kb = (n) => `${((Number(n) || 0) / 1024).toFixed(1)}KB`;
    out.push(`常驻段：AGENTS.md ${kb(residentStats.total)}（§2 ${kb(s2?.bytes)}/${s2?.lines ?? 0} 行，§3 ${kb(s3?.bytes)}/${s3?.lines ?? 0} 行）—— 每轮全量注入，不用检索`);
  }
  if (recent && recent.length) {
    out.push('', '最近动过：');
    for (const r of recent) out.push(`- [${r.level}] ${when(r.updated_at)} ${short(r.content)} \`${String(r.id).slice(0, 8)}\``);
  }
  out.push('', '用法：`查`/`mem_recall` 检索（中文 bigram，门槛比 meow 松）；`记住`/`mem_write` 写；`项目全景` 看某项目；`mem_audit` 体检。想写常驻就带 `resident: true`，再 `常驻同步`。');
  return out.join('\n');
}

/** 包成一条 user 消息，复用宿主同款 source 标记。make 由 index.js 传入。 */
export function snapshotMessage(text, make) {
  if (typeof make !== 'function') return null;
  return make({ content: [{ type: 'text', text }], source: { kind: SNAPSHOT_KIND, form: SNAPSHOT_FORM, changes: [] } });
}

/**
 * 把快照插到「本条决策里最后一条属于本步输入」的消息之后，避免打乱既有顺序。
 */
export function spliceSnapshot(decision, incoming, message) {
  const idx = decision.messages.findLastIndex((m) => incoming.includes(m));
  const at = idx < 0 ? decision.messages.length : idx + 1;
  return { ...decision, messages: decision.messages.toSpliced(at, 0, message) };
}

// ---------------------------------------------------------------- 关键词召回注入
export const RECALL_FORM = 'recall';

/** 把「按本轮提问命中的记忆」包成一条 user 消息。 */
export function recallMessage(text, make) {
  if (typeof make !== 'function') return null;
  return make({ content: [{ type: 'text', text }], source: { kind: SNAPSHOT_KIND, form: RECALL_FORM, changes: [] } });
}

/** 取消息里的纯文本（content 可能是字符串，也可能是 [{type:'text',text}] 数组）。 */
export function textOf(msg) {
  if (!msg) return '';
  if (typeof msg.content === 'string') return msg.content;
  if (Array.isArray(msg.content)) {
    return msg.content.map((p) => (typeof p === 'string' ? p : p?.text ?? '')).join('\n');
  }
  return '';
}

function fromUs(msg) {
  const s = msg?.source;
  return Boolean(s && typeof s === 'object' && s.kind === SNAPSHOT_KIND);
}

/** 本轮提问：最后一条「不是本插件发的」user 消息。 */
export function latestUserText(messages) {
  if (!Array.isArray(messages)) return '';
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (fromUs(m)) continue;
    const role = typeof m?.role === 'string' ? m.role : m?.role?.name;
    if (role !== 'user') continue;
    return textOf(m).trim();
  }
  return '';
}

/** 最近若干条消息的文本，用来判断某条记忆是不是已经在上下文里了（去重）。 */
export function recentText(messages, n = 16) {
  if (!Array.isArray(messages)) return '';
  return messages.slice(-n).map(textOf).join('\n');
}

/** 召回注入：拼正文。 */
export function buildRecallText(hits) {
  const out = [`▸ 记忆召回（按本轮提问自动命中）`];
  for (const h of hits) {
    const r = h.row;
    const body = String(r.content ?? '').replace(/\s+/g, ' ').trim();
    // 每条压到 200 字：注入是每轮付的固定成本，正文细节需要时还有 mem_read。
    out.push(`- [${r.level}${r.project && r.project !== '全局' ? ` · ${r.project}` : ''}] ${body.slice(0, 200)} \`${String(r.id).slice(0, 8)}\``);
  }
  out.push('', '（这些是按关键词命中的旧记录，只作参考；与当前结论冲突时以现在的事实为准。）');
  return out.join('\n');
}
