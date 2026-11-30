// lib/agents.js — 只改 AGENTS.md 的 §2「主人」与 §3「本机事实」两段。
// 铁律：备份 → 临时文件 → fsync → rename；写前断言其余字节逐字未变。
import {
  closeSync, copyFileSync, existsSync, fsyncSync, openSync, readFileSync,
  renameSync, statSync, unlinkSync, writeSync,
} from 'node:fs';
import { dirname, join } from 'node:path';

const HEAD_RE = /^##\s+(\d+)\.\s*(.*)$/;

/** 把文本按 `## N. 标题` 切成段，返回 [{num, title, head, end, bodyStart, bodyEnd}]。 */
export function sectionsOf(text) {
  const lines = text.split('\n');
  const heads = [];
  lines.forEach((line, i) => {
    const m = HEAD_RE.exec(line);
    if (m) heads.push({ num: m[1], title: m[2].trim(), head: i });
  });
  return heads.map((h, idx) => {
    const next = heads[idx + 1];
    const end = next ? next.head : lines.length;
    return { ...h, end, bodyStart: h.head + 1, bodyEnd: end };
  });
}

export function findSection(text, num) {
  return sectionsOf(text).find((s) => s.num === String(num)) ?? null;
}

function bodyOf(text, sec) {
  const lines = text.split('\n');
  return lines.slice(sec.bodyStart, sec.bodyEnd).join('\n');
}

/** 用新 body 替换某一段，保留段落标题行本身。 */
export function replaceSectionBody(text, num, body) {
  const sec = findSection(text, num);
  if (!sec) throw new Error(`AGENTS.md 里找不到「## ${num}.」这一段`);
  const lines = text.split('\n');
  const next = [
    ...lines.slice(0, sec.bodyStart),
    ...body.replace(/\s+$/, '').split('\n'),
    '',
    ...lines.slice(sec.bodyEnd),
  ];
  // 段落之间保持恰好一个空行
  return next.join('\n').replace(/\n{3,}/g, '\n\n');
}

/**
 * 断言：除了指定段落（num 列表）的正文，其它文本逐字一致。
 * 这是「一个字节都不许动」的机器检查，不靠人眼。
 */
export function assertOnlySectionsChanged(oldText, newText, nums = ['2', '3']) {
  const strip = (t) => {
    const lines = t.split('\n');
    const keep = [];
    const secs = sectionsOf(t);
    const mutable = new Set();
    for (const s of secs) {
      if (!nums.includes(String(s.num))) continue;
      for (let i = s.bodyStart; i < s.bodyEnd; i += 1) mutable.add(i);
    }
    lines.forEach((line, i) => { if (!mutable.has(i)) keep.push(line); });
    // 收敛空白差异：被替换段落两侧的空行也算可变
    return keep.join('\n').replace(/\n{2,}/g, '\n\n').trim();
  };
  const a = strip(oldText);
  const b = strip(newText);
  if (a !== b) {
    // 找出第一处差异，报出来方便定位
    const al = a.split('\n');
    const bl = b.split('\n');
    let i = 0;
    while (i < al.length && i < bl.length && al[i] === bl[i]) i += 1;
    throw new Error(
      `拒绝写入：改动越界了（第 ${i + 1} 行开始不一致）\n  旧：${(al[i] ?? '(结束)').slice(0, 120)}\n  新：${(bl[i] ?? '(结束)').slice(0, 120)}`,
    );
  }
}

export function readAgents(path) {
  if (!existsSync(path)) throw new Error(`AGENTS.md 不存在：${path}`);
  return readFileSync(path, 'utf8');
}

export function stamp() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

/** 备份到同目录 AGENTS.md.bak-YYYYMMDD-HHMMSS（内容与原文件一致）。 */
export function backupAgents(path) {
  const bak = `${path}.bak-${stamp()}`;
  copyFileSync(path, bak);
  return bak;
}

/**
 * 原子替换：同目录写 .tmp-<pid> → fsync → chmod 保留原权限 → rename。
 * 任何时刻 AGENTS.md 要么是旧全文，要么是新全文，不会是半截。
 */
export function writeAtomic(path, text, mode) {
  const dir = dirname(path);
  const tmp = join(dir, `.${path.split('/').pop()}.tmp-${process.pid}-${Date.now()}`);
  const fd = openSync(tmp, 'w', mode ?? 0o600);
  try {
    writeSync(fd, text, null, 'utf8');
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  try {
    if (mode) statSync(path); // 仅用于存在性确认
  } catch { /* 新文件没有原权限可继承 */ }
  renameSync(tmp, path);
  // rename 成功后目录项也应落盘；尽力而为，失败不影响正确性
  try {
    const dfd = openSync(dir, 'r');
    try { fsyncSync(dfd); } finally { closeSync(dfd); }
  } catch { /* 某些文件系统不支持目录 fsync */ }
  try { unlinkSync(tmp); } catch { /* rename 已移走 */ }
}

/**
 * 一次性更新两段：备份 → 组装 → 断言 → 原子写。
 * sections: { '2': body, '3': body }（只允许 2、3）
 */
export function updateResident(path, sections) {
  const allowed = ['2', '3'];
  const nums = Object.keys(sections);
  const bad = nums.filter((n) => !allowed.includes(String(n)));
  if (bad.length) throw new Error(`只允许改 §2 / §3，收到：${bad.join(', ')}`);
  const oldText = readAgents(path);
  let next = oldText;
  for (const num of allowed) {
    if (sections[num] === undefined) continue;
    next = replaceSectionBody(next, num, String(sections[num]));
  }
  assertOnlySectionsChanged(oldText, next, allowed);
  if (Buffer.byteLength(next, 'utf8') > 64 * 1024) {
    throw new Error(`拒绝写入：结果 ${Buffer.byteLength(next)} 字节，超过 64KB 注入预算`);
  }
  const bak = backupAgents(path);
  const mode = statSync(path).mode & 0o777;
  writeAtomic(path, next, mode);
  return { backup: bak, before: Buffer.byteLength(oldText), after: Buffer.byteLength(next) };
}

/** 只读体检：两段现在的行数与字节。 */
export function residentStats(path) {
  const text = readAgents(path);
  const out = [];
  for (const num of ['2', '3']) {
    const sec = findSection(text, num);
    const body = sec ? bodyOf(text, sec) : '';
    out.push({ num, title: sec?.title ?? '(缺失)', bytes: Buffer.byteLength(body), lines: body.split('\n').length });
  }
  return { total: Buffer.byteLength(text), sections: out };
}
