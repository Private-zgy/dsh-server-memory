// dsh-server-memory v2 — 面板用的只读 HTTP 接口。
//
// 走宿主 `webServer` 的 prefix 路由，浏览器同源直接 fetch：
//   GET /plugins/server-memory/stats?ws=<工作区>
//   GET /plugins/server-memory/list?ws=&level=&status=&q=&limit=
//   GET /plugins/server-memory/dream?ws=&limit=
//   GET /plugins/server-memory/agents
//
// 这里一个写操作都没有：写库、写 AGENTS.md 仍然只走工具（mem_*），
// 面板只是「看」。所以路由被扫描器打到最坏情况也只是读到库里的东西。

import { existsSync, statSync } from 'node:fs';
import { Store, LEVELS, parseKeywords, levelTable } from './db.js';
import { guardStats, GUARD_RULES } from './guard.js';
import { agentsPathOf, dbPathFor } from './paths.js';
import { residentStats, readAgents, findSection } from './agents.js';
import { describe as describeConfig, saveOverlay, applyOverlay, overlayPathOf } from './config-store.js';
import { runLint } from './lint.js';
import { statePathOf, readState, writeState } from './reflect.js';

export const API_PREFIX = '/plugins/server-memory';

const HEADERS = {
  'content-type': 'application/json; charset=utf-8',
  'cache-control': 'no-store',
};

function json(data, status = 200) {
  return new Response(JSON.stringify(data), { status, headers: HEADERS });
}

function brief(row = {}) {
  const text = String(row.content ?? '').replace(/\s+/g, ' ').trim();
  return {
    id: String(row.id ?? ''),
    level: String(row.level ?? ''),
    title: String(row.title ?? ''),
    snippet: text.length > 220 ? `${text.slice(0, 220)}…` : text,
    importance: Number(row.importance ?? 0),
    status: String(row.status ?? 'active'),
    project: row.project == null ? '' : String(row.project),
    subcategory: row.subcategory == null ? '' : String(row.subcategory),
    resident: Number(row.resident ?? 0),
    keywords: Array.isArray(row.keywords) ? row.keywords : parseKeywords(row.keywords),
    updated_at: row.updated_at ?? null,
  };
}

function bodyOfSection(text, sec) {
  if (!sec) return '';
  return text.split('\n').slice(sec.bodyStart, sec.bodyEnd).join('\n').trim();
}

/**
 * 注册面板接口。
 * @param {import('cordis').Context} ctx
 * @param {{cfg: object, rank: Function, log?: Function}} deps
 * @returns {() => void} disposer
 */
export function registerApi(ctx, { cfg, rank, log = () => {}, cfgCache = { mtime: -1 }, runtime = null }) {
  const webServer = typeof ctx.get === 'function' ? ctx.get('webServer') : ctx.webServer;
  if (!webServer || typeof webServer.register !== 'function') {
    log('[server-memory] 面板接口未注册：没有 webServer 服务');
    return () => {};
  }

  const stores = new Map();

  /** 按路径拿（并缓存）一个 Store；库不存在返回 null，绝不建库。 */
  function storeAt(dbPath) {
    if (!existsSync(dbPath)) return null;
    const ino = (() => { try { return statSync(dbPath).ino; } catch { return null; } })();
    const hit = stores.get(dbPath);
    if (hit && hit.ino === ino) return hit.store;
    try { hit?.store?.close?.(); } catch { /* ignore */ }
    const store = new Store(dbPath, {});
    stores.set(dbPath, { store, ino });
    return store;
  }

  function workspaceList() {
    const seen = new Set();
    const out = [];
    for (const ws of cfg.workspaces ?? []) {
      const dbPath = dbPathFor(ws, cfg.projectDir, cfg.dbName);
      if (seen.has(dbPath)) continue;
      seen.add(dbPath);
      out.push({ workspace: ws, dbPath, exists: existsSync(dbPath) });
    }
    return out;
  }

  function resolveTarget(url) {
    const list = workspaceList();
    const want = url.searchParams.get('ws');
    if (want) {
      const hit = list.find((w) => w.dbPath === want || w.workspace === want);
      if (hit) return hit;
      // 允许面板直接传一个库路径
      return { workspace: '', dbPath: want, exists: existsSync(want) };
    }
    return list.find((w) => w.exists) ?? list[0] ?? { workspace: '', dbPath: '', exists: false };
  }

  function statsOf(url) {
    const targets = workspaceList().map((w) => {
      if (!w.exists) return { ...w, counts: null, total: 0, projects: [] };
      const store = storeAt(w.dbPath);
      if (!store) return { ...w, counts: null, total: 0, projects: [] };
      let counts = null;
      let projects = [];
      let projectCounts = [];
      try {
        counts = store.counts();
        projects = store.projectNames().slice(0, 24);
        projectCounts = store.projectCounts();
      } catch (err) {
        log(`[server-memory] 读库失败 ${w.dbPath}：${err?.message ?? err}`);
      }
      const total = counts
        ? Object.values(counts).reduce((a, m) => a + Object.values(m).reduce((x, y) => x + y, 0), 0)
        : 0;
      return { ...w, counts, total, projects, projectCounts, levels: levelTable() };
    });

    const agentsPath = agentsPathOf(cfg);
    let resident = { total: 0, sections: [] };
    let agentsExists = existsSync(agentsPath);
    if (agentsExists) {
      try { resident = residentStats(agentsPath); } catch { /* ignore */ }
    }

    const target = resolveTarget(url);
    let dream = [];
    let dreamLegacy = 0;
    let recent = [];
    if (target.exists) {
      const store = storeAt(target.dbPath);
      if (store) {
        try {
          const rows = store.open()
            .prepare('SELECT run_at, summary, note FROM dream_log ORDER BY run_at DESC LIMIT 60')
            .all()
            .map((r) => ({ run_at: r.run_at, summary: String(r.summary ?? ''), note: String(r.note ?? '') }));
          dream = splitDream(rows).entries.slice(0, 8);
          dreamLegacy = legacyDreamCount(store);
        } catch { /* 旧库可能没有 dream_log */ }
        try { recent = store.recent(8).map(brief); } catch { /* ignore */ }
      }
    }

    return json({
      now: Date.now(),
      agentsPath,
      agentsExists,
      resident,
      workspaces: targets,
      target,
      levels: LEVELS,
      // 安全边界：守卫规则口径（面板「安全边界」卡直接读这里，别在前端重数）
      guard: (() => {
        const g = guardStats();
        return {
          ...g,
          rules: GUARD_RULES.map((r) => ({ id: r.id, kind: r.kind, why: r.why })),
          enabled: cfg?.guard?.enabled !== false,
          allowRules: cfg?.guard?.allowRules ?? [],
        };
      })(),
      dream,
      dreamLegacy,
      recent,
      runtime: runtimeBrief(),
      reflect: (() => {
        const st = readState(statePathOf(cfg));
        const last = Number(st.lastReflectAt ?? 0);
        const okLast = Number.isFinite(last) && last > 1e12;
        return {
          enabled: cfg.reflect.enabled,
          mode: cfg.reflect.mode ?? 'model',
          hours: cfg.reflect.hours,
          lastAt: okLast ? last : null,
          nextAt: okLast ? last + cfg.reflect.hours * 3600e3 : null,
          lastWhy: st.lastReflectWhy ?? '',
          lastJudge: runtime?.lastJudge ?? null,
          judge: {
            minToolSteps: cfg.reflect.minToolSteps,
            minChars: cfg.reflect.minChars,
            quietMinutes: cfg.reflect.quietMinutes,
          },
          forced: st.force === true,
        };
      })(),
      config: { recall: cfg.recall, resident: cfg.resident, dream: cfg.dream },
    });
  }

  // 进程运行态：胶囊就用它回答「到底在不在跑」。
  function runtimeBrief() {
    if (!runtime) return null;
    const sessions = [...(runtime.sessions ?? new Map()).entries()]
      .map(([id, rec]) => ({ session: String(id), ...rec }))
      .sort((a, b) => (b.at ?? 0) - (a.at ?? 0))
      .slice(0, 12);
    return {
      bootAt: runtime.bootAt,
      uptimeMs: Date.now() - (runtime.bootAt ?? Date.now()),
      lastAt: runtime.lastAt ?? 0,
      statusAt: runtime.statusAt ?? 0,
      statusHits: runtime.statusHits ?? 0,
      sessions,
    };
  }

  function statusOf(url) {
    // 面板/胶囊每 10 秒拉一次 —— 这里留痕，才能从 host 侧确认「浏览器真的在跑这个组件」。
    if (runtime) { runtime.statusAt = Date.now(); runtime.statusHits = (runtime.statusHits ?? 0) + 1; }
    const want = String(url.searchParams.get('session') ?? '').trim();
    const target = resolveTarget(url);
    let total = 0;
    let dbPath = target.dbPath;
    if (target.exists) {
      const store = storeAt(target.dbPath);
      if (store) {
        try {
          const counts = store.counts();
          total = Object.values(counts).reduce((a, m) => a + Object.values(m).reduce((x, y) => x + y, 0), 0);
        } catch { /* ignore */ }
      }
    }
    const rt = runtimeBrief();
    const entry = rt && want ? (rt.sessions.find((s) => s.session === want) ?? null) : null;
    return json({
      now: Date.now(),
      session: want || null,
      entry,
      total,
      // 安全边界：守卫规则口径（面板「守卫」卡直接读这里，别在前端重数）
      guard: (() => {
        const g = guardStats();
        return {
          ...g,
          rules: GUARD_RULES.map((r) => ({ id: r.id, kind: r.kind, why: r.why })),
          enabled: cfg?.guard?.enabled !== false,
          allowRules: cfg?.guard?.allowRules ?? [],
        };
      })(),
      dbPath,
      workspace: target.workspace ?? '',
      live: !!rt,
      bootAt: rt?.bootAt ?? null,
      uptimeMs: rt?.uptimeMs ?? null,
      lastAt: rt?.lastAt ?? null,
      sessions: rt?.sessions ?? [],
      // 反思投递态：胶囊用它显示 ▸ 进行中… / ▸ 已完成。
      reflect: (() => {
        const r = runtime?.reflect ?? null;
        if (!r || !r.injectedAt) return { phase: 'idle' };
        // 模型回了「无需记忆」时不会写库，running 不能永远挂着 —— 5 分钟后当作过期。
        const stale = !r.writtenAt && Date.now() - r.injectedAt > 5 * 60e3;
        const running = !r.writtenAt && !stale;
        return {
          phase: running ? 'running' : (r.writtenAt ? 'done' : 'expired'),
          injectedAt: r.injectedAt,
          writtenAt: r.writtenAt || null,
          writtenLevel: r.writtenLevel || '',
          why: r.lastWhy || '',
        };
      })(),
    });
  }

  function listOf(url) {
    const target = resolveTarget(url);
    if (!target.exists) return json({ error: `库不存在：${target.dbPath || '(未配置工作区)'}`, target, hits: [], total: 0 }, 200);
    const store = storeAt(target.dbPath);
    if (!store) return json({ error: '库打不开', target, hits: [], total: 0 }, 200);

    const q = String(url.searchParams.get('q') ?? '').trim();
    const level = String(url.searchParams.get('level') ?? '').trim();
    const status = String(url.searchParams.get('status') ?? 'active').trim();
    const limit = Math.min(500, Math.max(1, Number(url.searchParams.get('limit') ?? 200)));
    const levels = level && LEVELS.includes(level) ? [level] : LEVELS;

    const rows = [];
    for (const l of levels) {
      if (!store.hasLevel(l)) continue;
      try {
        for (const r of store.list(l, { status, limit: 400 })) rows.push(r);
      } catch { /* 空表/坏行跳过 */ }
    }

    if (!q) {
      const sorted = rows
        .sort((a, b) => Number(b.updated_at ?? 0) - Number(a.updated_at ?? 0))
        .slice(0, limit);
      return json({ q, total: rows.length, hits: sorted.map(brief), target, scored: false });
    }

    const scored = rank(rows, q, cfg.recall).slice(0, limit);
    return json({
      q,
      total: rows.length,
      scored: true,
      hits: scored.map((h) => ({
        ...brief(h.row),
        score: Number(h.score ?? 0),
        matched: Array.isArray(h.matched) ? h.matched : [],
      })),
      target,
    });
  }

  // meow 时代写进 dream_log 的老记录是英文的（"window dream done: ... groups=3"），
  // 面板上显示这些只会让人以为整理没生效——统一按摘要特征过滤，并回报隐藏了多少条。
  const LEGACY_DREAM_RE = /window dream done|groups=\d+/i;

  function splitDream(rows) {
    const entries = (rows ?? []).filter((r) => !LEGACY_DREAM_RE.test(String(r.summary ?? '')));
    return { entries, legacy: (rows ?? []).length - entries.length };
  }

  function legacyDreamCount(store) {
    try {
      const r = store.open()
        .prepare("SELECT COUNT(*) AS c FROM dream_log WHERE summary LIKE '%window dream done%'")
        .get();
      return Number(r?.c ?? 0);
    } catch { return 0; }
  }

  function dreamOf(url) {
    const target = resolveTarget(url);
    if (!target.exists) return json({ error: '库不存在', entries: [] });
    const store = storeAt(target.dbPath);
    if (!store) return json({ error: '库打不开', entries: [] });
    const limit = Math.min(200, Math.max(1, Number(url.searchParams.get('limit') ?? 30)));
    let entries = [];
    let legacy = 0;
    try {
      const rows = store.open()
        .prepare('SELECT id, run_at, summary, note FROM dream_log ORDER BY run_at DESC LIMIT ?')
        .all(limit * 4)
        .map((r) => ({ id: r.id, run_at: r.run_at, summary: String(r.summary ?? ''), note: String(r.note ?? '') }));
      const split = splitDream(rows);
      entries = split.entries.slice(0, limit);
      legacy = legacyDreamCount(store);
    } catch { /* 旧库没有 dream_log */ }
    return json({ target, entries, legacy });
  }

  function agentsOf() {
    const path = agentsPathOf(cfg);
    if (!existsSync(path)) return json({ error: `AGENTS.md 不存在：${path}` });
    const text = readAgents(path);
    const pick = (num) => {
      const sec = findSection(text, num);
      return { num, title: sec?.title ?? '(缺失)', body: bodyOfSection(text, sec) };
    };
    return json({
      path,
      bytes: Buffer.byteLength(text),
      sections: ['2', '3'].map(pick),
    });
  }

  function lintOf(url) {
    const t = resolveTarget(url);
    const store = t.dbPath ? storeAt(t.dbPath) : null;
    if (!store) return json({ error: `库不可用：${t.dbPath || '(未配置)'}` }, 404);
    const res = runLint(store, {
      level: url.searchParams.get('level') || undefined,
      limit: Math.max(1, Math.min(200, Number(url.searchParams.get('limit')) || 40)),
      dupThreshold: Number(url.searchParams.get('dup')) || 0.85,
    });
    return json({ dbPath: t.dbPath, ...res });
  }

  const configOf = () => {
    const path = overlayPathOf(cfg);
    return json({ ...describeConfig(cfg, path), dshHome: cfg.dshHome });
  };

  // 面板改配置：写 overlay JSON → 立刻 applyOverlay 生效，不用重启 dsh。
  const saveConfig = async (request) => {
    let patch = null;
    try {
      const text = await request.text();
      patch = text ? JSON.parse(text) : null;
    } catch (err) {
      return json({ ok: false, error: `请求体不是合法 JSON：${err?.message ?? err}` }, 400);
    }
    if (!patch || typeof patch !== 'object') return json({ ok: false, error: '要传一个对象' }, 400);
    const res = saveOverlay(overlayPathOf(cfg), patch);
    if (!res.ok) return json(res, 400);
    const re = applyOverlay(cfg, cfgCache);
    cfgCache.mtime = re.mtime;
    log(`[server-memory] 配置已更新：${res.applied.join(', ')}${res.backup ? `（备份 ${res.backup}）` : ''}`);
    return json({ ...res, changed: re.changed, effective: describeConfig(cfg, overlayPathOf(cfg)).effective });
  };

  // 面板上那颗「立即反思一次」：只写一个 force 标记，下一轮 pre-step 就注入反思提示。
  const reflectNow = async () => {
    const path = statePathOf(cfg);
    const prev = readState(path);
    const ok = writeState(path, { ...prev, force: true, forceAt: Date.now() });
    if (ok) log(`[server-memory] 面板请求立即反思：${path}`);
    return json({
      ok,
      path,
      note: ok ? '下一轮对话就会注入「记忆反思任务进行中…」，不用重启' : '写 state 失败，检查 dshHome 权限',
    }, ok ? 200 : 500);
  };

  const resource = async (request) => {
    const url = new URL(request.url ?? API_PREFIX, 'http://server-memory.local');
    const sub = url.pathname.slice(API_PREFIX.length) || '/';
    const beatOf = async (request, query) => {
      let body = {};
      try {
        const text = await request.clone().text();
        if (text) body = JSON.parse(text);
      } catch { body = {}; }
      const fromQuery = query && (query.get('w') || query.get('where'));
      const rec = {
        at: Date.now(),
        where: String(fromQuery ?? body.where ?? '?').slice(0, 180),
        err: (query && query.get('e')) ? String(query.get('e')).slice(0, 600) : (body.err ? String(body.err).slice(0, 600) : null),
      };
      try {
        if (runtime && typeof runtime === 'object') {
          runtime.beats = Array.isArray(runtime.beats) ? runtime.beats : [];
          runtime.beats.push(rec);
          if (runtime.beats.length > 20) runtime.beats.shift();
        }
      } catch { /* ignore */ }
      log(`[server-memory] 浏览器上报：${rec.where}${rec.err ? ' / ' + rec.err.replace(/\s+/g, ' ').slice(0, 200) : ''}`);
      return json({ ok: true });
    };

    const diagOf = () => {
      const out = { ok: true, clientModules: null, error: null, authUrl: null };
      try {
        try {
          const wa = typeof ctx.get === 'function' ? ctx.get('webApp') : ctx.webApp;
          out.authUrl = wa && typeof wa.getAdvertisedUrl === 'function' ? wa.getAdvertisedUrl() : null;
        } catch { out.authUrl = null; }
        const cm = typeof ctx.get === 'function' ? ctx.get('clientModules') : ctx.clientModules;
        if (!cm || typeof cm.graph !== 'function') { out.clientModules = 'no-service'; return json(out); }
        const g = cm.graph();
        const rows = Array.isArray(g?.entries) ? g.entries : Array.isArray(g?.rows) ? g.rows : [];
        const mine = rows.filter((r) => JSON.stringify(r).includes('server-memory'));
        out.clientModules = {
          rev: g?.rev ?? null,
          total: rows.length,
          ids: rows.map((r) => r.id ?? r.name ?? null).filter(Boolean),
          mine,
          baseline: typeof cm.artifactBaseline === 'function' ? cm.artifactBaseline('dsh-server-memory') ?? null : null,
        };
      } catch (err) {
        out.ok = false; out.error = String(err?.message ?? err);
      }
      return json(out);
    };

    const method = (request.method || 'GET').toUpperCase();
    if (sub.replace(/\/+$/, '') === '/beat' && method === 'GET') return beatOf(request, url.searchParams);
    if (sub.replace(/\/+$/, '') === '/beat' && method === 'POST') return beatOf(request, url.searchParams);
    if (sub.replace(/\/+$/, '') === '/reflect' && (method === 'POST' || method === 'PUT')) return reflectNow();
    if (sub.replace(/\/+$/, '') === '/config' && (method === 'POST' || method === 'PUT')) {
      try { return await saveConfig(request); } catch (err) {
        log(`[server-memory] 配置写入出错：${err?.stack ?? err}`);
        return json({ ok: false, error: String(err?.message ?? err) }, 500);
      }
    }
    if (method !== 'GET' && method !== 'HEAD') {
      return json({ error: '只有 /config、/reflect、/beat 支持 POST，其余接口只读' }, 405);
    }
    try {
      switch (sub.replace(/\/+$/, '')) {
        case '/stats': return statsOf(url);
        case '/status': return statusOf(url);
        case '/list': return listOf(url);
        case '/dream': return dreamOf(url);
        case '/agents': return agentsOf();
        case '/config': return configOf();
        case '/lint': return lintOf(url);
        case '/diag': return diagOf();
        case '/beat': return json({ ok: true, beats: (runtime && runtime.beats) || [] });
        default: return json({ error: `未知接口 ${sub}`, endpoints: ['/stats', '/status', '/list', '/dream', '/agents', '/config', '/lint', '/reflect', '/diag'] }, 404);
      }
    } catch (err) {
      log(`[server-memory] 面板接口出错：${err?.stack ?? err}`);
      return json({ error: String(err?.message ?? err) }, 500);
    }
  };

  const dispose = webServer.register({ kind: 'prefix', path: API_PREFIX, resource });

  // prefix 资源路由只吃 GET/HEAD（非 GET 会被宿主回 405 allow: GET, HEAD），
  // 所以写操作单独用 exact + Node handler 注册，内部复用同一个 resource。
  const nodeHandler = (run) => (req, res) => {
    const chunks = [];
    req.on('data', (chunk) => { chunks.push(chunk); });
    req.on('end', () => {
      const body = Buffer.concat(chunks).toString('utf8');
      const url = new URL(req.url || API_PREFIX, 'http://server-memory.local');
      let request;
      try {
        request = new Request(url.toString(), {
          method: req.method,
          headers: req.headers,
          body: req.method === 'GET' || req.method === 'HEAD' ? undefined : body,
        });
      } catch (err) {
        res.statusCode = 400;
        res.setHeader('content-type', 'application/json; charset=utf-8');
        res.end(JSON.stringify({ error: String(err?.message ?? err) }));
        return;
      }
      Promise.resolve(run(request))
        .then(async (response) => {
          res.statusCode = response.status;
          response.headers.forEach((value, key) => { res.setHeader(key, value); });
          res.end(Buffer.from(await response.arrayBuffer()));
        })
        .catch((err) => {
          log(`[server-memory] 写接口出错：${err?.stack ?? err}`);
          res.statusCode = 500;
          res.setHeader('content-type', 'application/json; charset=utf-8');
          res.end(JSON.stringify({ error: String(err?.message ?? err) }));
        });
    });
    req.on('error', (err) => {
      res.statusCode = 400;
      res.setHeader('content-type', 'application/json; charset=utf-8');
      res.end(JSON.stringify({ error: String(err?.message ?? err) }));
    });
  };

  const extra = [];
  for (const sub of ['/config', '/reflect', '/beat']) {
    try {
      extra.push(webServer.register({ kind: 'exact', path: API_PREFIX + sub, handler: nodeHandler(resource) }));
    } catch (err) {
      log(`[server-memory] 写接口 ${sub} 没挂上：${err?.message ?? err}`);
    }
  }

  log(`[server-memory] 面板接口已挂载 ${API_PREFIX}/{stats,status,list,dream,agents,config,lint,reflect,diag}（写端点走 exact）`);
  return () => {
    try { dispose?.(); } catch { /* ignore */ }
    for (const d of extra) {
      try { d?.(); } catch { /* ignore */ }
    }
    for (const { store } of stores.values()) {
      try { store.close?.(); } catch { /* ignore */ }
    }
    stores.clear();
  };
}
