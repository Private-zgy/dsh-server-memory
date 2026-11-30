// lib/paths.js — where the memory库 and AGENTS.md live.
// No writes here; pure resolution + existence checks.
import { existsSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { homedir } from 'node:os';

export const DEFAULTS = {
  dshHome: process.env.DSH_HOME || join(homedir(), '.dsh'),
  agentsFile: 'AGENTS.md',
  projectDir: '.dsh-meow',
  dbName: 'memory.db',
};

/** 会话工作区：dsh 把 cwd 放在 agent.session.header.cwd。 */
export function workspaceOf(exec) {
  const cwd = exec?.agent?.session?.header?.cwd;
  if (typeof cwd === 'string' && cwd.length > 0) return cwd;
  return null;
}

export function sessionIdOf(exec) {
  const id = exec?.agent?.session?.header?.id ?? exec?.agent?.session?.id;
  return typeof id === 'string' && id.length > 0 ? id : null;
}

/** 归一化路径：统一斜杠、去掉尾斜杠、不跟随大小写（Linux 大小写敏感，保留原样）。 */
export function normPath(p) {
  return String(p ?? '').replace(/\/+/g, '/').replace(/(.)\/+$/, '$1');
}

export function dbPathFor(workspace, projectDir = DEFAULTS.projectDir, dbName = DEFAULTS.dbName) {
  return join(workspace, projectDir, dbName);
}

/**
 * 找到这次调用该用哪个库。
 * 顺序：会话 cwd → config.workspaces 里第一个存在的 → 报错（不创建空库，避免把记忆写进错误的项目）。
 */
export function resolveWorkspace(exec, config = {}) {
  const fromSession = workspaceOf(exec);
  if (fromSession) {
    const p = dbPathFor(fromSession, config.projectDir, config.dbName);
    if (config.createIfMissing === true) return { workspace: fromSession, dbPath: p, created: true };
    if (existsSync(p)) return { workspace: fromSession, dbPath: p, created: false };
    // 会话 cwd 存在但该工作区没库：允许，但要标记，写工具会拒绝在空工作区建库
    return { workspace: fromSession, dbPath: p, created: false, missing: true };
  }
  for (const ws of config.workspaces ?? []) {
    const p = dbPathFor(ws, config.projectDir, config.dbName);
    if (existsSync(p)) return { workspace: ws, dbPath: p, created: false, fallback: true };
  }
  return { workspace: null, dbPath: null, created: false, missing: true };
}

export function agentsPathOf(config = {}) {
  const home = config.dshHome || DEFAULTS.dshHome;
  return resolve(home, config.agentsFile || DEFAULTS.agentsFile);
}

export function fileOk(p) {
  try {
    const st = statSync(p);
    return st.isFile();
  } catch {
    return false;
  }
}
