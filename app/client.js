// dsh-server-memory v2 — 面板客户端（设置页里的一张卡片）。
//
// 只读：所有数据走同源 GET /plugins/server-memory/*（host 侧 lib/api.js）。
// 样式全部内联 + 主题 token，不注入全局 CSS、不碰 document.body。
window.__ModuleLoader__.load({
  id: 'dsh-server-memory',
  factory(require) {
    const React = require('react');
    const h = React.createElement;
    const { useState, useEffect, useCallback, useMemo, useRef } = React;
    beat('factory-start');

    const API = '/plugins/server-memory';
    const LEVEL_LABEL = {
      soul: '灵魂', user: '主人画像', project: '项目',
      fact: '事实', lesson: '教训', topic: '话题', rules: '原则',
    };
    const LEVEL_COLOR = {
      soul: '#c084fc', user: '#f472b6', project: '#60a5fa',
      fact: '#34d399', lesson: '#fbbf24', topic: '#22d3ee', rules: '#f87171',
    };

    const box = {
      display: 'flex', flexDirection: 'column', gap: '14px',
      fontSize: '13px', color: 'var(--dsw-alias-text-primary, #e8e8e8)',
    };
    const card = {
      border: '1px solid var(--dsw-alias-border-subtle, rgba(128,128,128,.28))',
      borderRadius: '10px', padding: '12px 14px',
      background: 'var(--dsw-alias-surface-raised, rgba(127,127,127,.06))',
    };
    const dim = { color: 'var(--dsw-alias-text-secondary, #9aa0a6)' };
    const row = { display: 'flex', alignItems: 'center', gap: '10px', flexWrap: 'wrap' };
    const btn = {
      padding: '4px 12px', borderRadius: '7px', cursor: 'pointer', fontSize: '12px',
      border: '1px solid var(--dsw-alias-border-subtle, rgba(128,128,128,.4))',
      background: 'transparent', color: 'inherit',
    };
    const input = {
      flex: '1 1 240px', minWidth: '160px', padding: '6px 10px', fontSize: '13px',
      borderRadius: '7px', outline: 'none',
      border: '1px solid var(--dsw-alias-border-subtle, rgba(128,128,128,.4))',
      background: 'var(--dsw-alias-surface-input, rgba(127,127,127,.08))',
      color: 'inherit',
    };
    const chip = (color) => ({
      display: 'inline-block', padding: '0 7px', borderRadius: '999px', fontSize: '11px',
      border: `1px solid ${color}`, color, lineHeight: '17px', whiteSpace: 'nowrap',
    });
    const mono = { fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace', fontSize: '11px' };

    function get(path) {
      return fetch(API + path, { headers: { accept: 'application/json' } })
        .then((r) => r.json())
        .then((d) => (d && d.error && d.hits === undefined ? Promise.reject(new Error(d.error)) : d));
    }

    function post(path, body) {
      return fetch(API + path, {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json' },
        body: JSON.stringify(body ?? {}),
      }).then((r) => r.json()).then((d) => {
        if (d && d.error) return Promise.reject(new Error(d.error));
        if (d && d.ok === false) return Promise.reject(new Error(d.reason || '写入失败'));
        return d;
      });
    }

    function fmtBytes(n) {
      const v = Number(n ?? 0);
      if (v < 1024) return `${v} B`;
      if (v < 1024 * 1024) return `${(v / 1024).toFixed(1)} KB`;
      return `${(v / 1024 / 1024).toFixed(2)} MB`;
    }

    function fmtTime(ts) {
      const n = Number(ts);
      if (!n) return '—';
      const d = new Date(n);
      const p = (x) => String(x).padStart(2, '0');
      return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
    }

    // ------------------------------------------------------------ 结构块

    function LevelBar({ counts }) {
      const order = ['rules', 'fact', 'lesson', 'topic', 'project', 'user', 'soul'];
      const rows = order.map((lv) => {
        const m = counts?.[lv] ?? {};
        const active = Number(m.active ?? 0);
        const other = Object.entries(m).filter(([k]) => k !== 'active').reduce((a, [, v]) => a + Number(v), 0);
        return { lv, active, other };
      }).filter((r) => r.active + r.other > 0);
      const max = Math.max(1, ...rows.map((r) => r.active + r.other));
      return h('div', { style: { display: 'flex', flexDirection: 'column', gap: '6px' } },
        rows.map((r) => h('div', { key: r.lv, style: { ...row, gap: '8px', flexWrap: 'nowrap' } },
          h('span', { style: { ...mono, width: '52px', ...dim } }, LEVEL_LABEL[r.lv] ?? r.lv),
          h('div', {
            style: {
              flex: '1 1 auto', height: '9px', borderRadius: '999px', overflow: 'hidden',
              background: 'rgba(127,127,127,.16)', display: 'flex',
            },
          },
          h('div', { style: { width: `${(r.active / max) * 100}%`, background: LEVEL_COLOR[r.lv] ?? '#888' } }),
          h('div', { style: { width: `${(r.other / max) * 100}%`, background: 'rgba(127,127,127,.35)' } })),
          h('span', { style: { ...mono, width: '62px', textAlign: 'right' } },
            `${r.active}${r.other ? ` +${r.other}` : ''}`))));
    }

    function Hit({ item, showScore }) {
      const kw = (item.keywords ?? []).slice(0, 6);
      return h('div', {
        style: {
          padding: '8px 0', borderTop: '1px dashed var(--dsw-alias-border-subtle, rgba(128,128,128,.22))',
          display: 'flex', flexDirection: 'column', gap: '3px',
        },
      },
      h('div', { style: row },
        h('span', { style: chip(LEVEL_COLOR[item.level] ?? '#888') }, LEVEL_LABEL[item.level] ?? item.level),
        h('span', { style: { fontWeight: 600 } }, item.title || '(无标题)'),
        item.resident ? h('span', { style: chip('#a3e635') }, '常驻') : null,
        item.status !== 'active' ? h('span', { style: { ...mono, ...dim } }, item.status) : null,
        h('span', { style: { ...mono, ...dim } }, `imp ${item.importance}`),
        showScore && item.score !== undefined
          ? h('span', { style: { ...mono, color: '#fbbf24' } }, `score ${Number(item.score).toFixed(2)}`) : null,
        h('span', { style: { ...mono, ...dim, marginLeft: 'auto' } }, fmtTime(item.updated_at)),
        h('span', { style: { ...mono, ...dim, opacity: 0.7 } }, String(item.id).slice(0, 12))),
      h('div', { style: { lineHeight: '1.55' } }, item.snippet || ''),
      kw.length
        ? h('div', { style: { ...row, gap: '5px' } },
          kw.map((k, i) => h('span', { key: `${k}-${i}`, style: { ...mono, ...dim, opacity: 0.85 } }, `#${k}`)))
        : null);
    }

    // ------------------------------------------------------------ 体检

    function LintCard({ ws }) {
      const [data, setData] = useState(null);
      const [open, setOpen] = useState(false);

      const load = useCallback(() => {
        get(`/lint?limit=40${ws ? `&ws=${encodeURIComponent(ws)}` : ''}`)
          .then(setData)
          .catch((e) => setData({ error: String(e.message ?? e) }));
      }, [ws]);
      useEffect(() => { load(); }, [load]);

      if (!data) return h('div', { style: card }, '正在体检…');
      if (data.error) return h('div', { style: card }, `体检读不到：${data.error}`);

      const codes = data.codes || {};
      const chips = Object.entries(codes).map(([c, n]) => h('span', {
        key: c, style: chip(n >= 10 ? '#f87171' : '#fbbf24'),
      }, `${data.legend?.[c]?.label || c} ${n}`));

      return h('div', { style: { ...card, display: 'flex', flexDirection: 'column', gap: '8px' } },
        h('div', { style: { ...row, justifyContent: 'space-between' } },
          h('div', { style: row },
            h('span', { style: { fontWeight: 600 } }, '规范体检'),
            h('span', { style: { ...mono, ...dim } },
              `扫 ${data.scanned ?? 0} 条 · ${data.total ? `${data.total} 条有问题` : '全部合规'}`)),
          h('div', { style: row },
            h('button', { style: btn, type: 'button', onClick: load }, '重扫'),
            data.total ? h('button', { style: btn, type: 'button', onClick: () => setOpen((v) => !v) }, open ? '收起明细' : '看明细') : null)),
        chips.length ? h('div', { style: row }, chips) : null,
        open
          ? h('div', { style: { display: 'flex', flexDirection: 'column', gap: '6px', maxHeight: '300px', overflow: 'auto' } },
            (data.items ?? []).map((it) => h('div', { key: it.id, style: { ...row, alignItems: 'flex-start', gap: '8px' } },
              h('span', { style: chip(LEVEL_COLOR[it.level] || '#9aa0a6') }, LEVEL_LABEL[it.level] || it.level),
              h('div', { style: { display: 'flex', flexDirection: 'column', gap: '2px', flex: '1 1 260px' } },
                h('span', null, it.title || '(无标题)'),
                h('span', { style: { ...mono, ...dim } }, `${it.id.slice(0, 10)} · ` +
                  it.issues.map((x) => `${data.legend?.[x.code]?.label || x.code}${x.msg ? `（${x.msg}）` : ''}`).join('、'))))))
          : null);
    }

    // ------------------------------------------------------------ 配置

    const GROUP_LABEL = { recall: '召回', resident: '常驻段', dream: 'dream 整理' };

    function ConfigCard() {
      const [conf, setConf] = useState(null);
      const [draft, setDraft] = useState({});
      const [msg, setMsg] = useState('');
      const [busy, setBusy] = useState(false);

      const load = useCallback(() => {
        get('/config')
          .then((d) => { setConf(d); setDraft({}); })
          .catch((e) => setMsg(`读配置失败：${e.message ?? e}`));
      }, []);
      useEffect(() => { load(); }, [load]);

      if (!conf) return h('div', { style: card }, '正在读配置…');

      const dirty = Object.keys(draft).length > 0;
      const valueOf = (g, k) => ((draft[g] && k in draft[g]) ? draft[g][k] : conf.effective?.[g]?.[k]);
      const setField = (g, k, v) => setDraft((d) => ({ ...d, [g]: { ...(d[g] || {}), [k]: v } }));
      const save = () => {
        setBusy(true); setMsg('');
        post('/config', draft)
          .then((d) => {
            setMsg(`已写入 ${(d.applied || []).join('、')}，下一轮起生效${d.backup ? '（旧文件已备份）' : ''}`);
            load();
          })
          .catch((e) => setMsg(`保存失败：${e.message ?? e}`))
          .finally(() => setBusy(false));
      };

      const groups = Object.keys(conf.spec || {}).map((g) => h('div', {
        key: g, style: { display: 'flex', flexDirection: 'column', gap: '6px' },
      },
      h('div', { style: { ...mono, fontWeight: 700, ...dim } }, GROUP_LABEL[g] || g),
      Object.entries(conf.spec[g]).map(([k, spec]) => {
        const v = valueOf(g, k);
        const over = (draft[g] && k in draft[g]) || conf.origin?.[g]?.[k] === 'overlay';
        return h('div', { key: k, style: { ...row, gap: '8px' } },
          h('span', { style: { width: '168px', flex: '0 0 auto' } }, spec.label || k),
          spec.type === 'boolean'
            ? h('input', { type: 'checkbox', checked: !!v, onChange: (e) => setField(g, k, e.target.checked) })
            : spec.type === 'enum'
              ? h('select', {
                style: { ...input, flex: '0 1 148px' },
                value: String(v ?? ''),
                onChange: (e) => setField(g, k, e.target.value),
              }, (spec.values || []).map((ov) => h('option', { key: ov, value: ov }, ov)))
              : h('input', {
              type: 'number',
              style: { ...input, flex: '0 1 108px', minWidth: '78px' },
              value: v, min: spec.min, max: spec.max, step: spec.step,
              onChange: (e) => setField(g, k, e.target.value === '' ? 0 : Number(e.target.value)),
            }),
          h('span', { style: { ...mono, ...dim, flex: '1 1 190px' } }, spec.hint || ''),
          over ? h('span', { style: chip('#fbbf24') }, '已改') : null);
      })));

      return h('div', { style: { ...card, display: 'flex', flexDirection: 'column', gap: '10px' } },
        h('div', { style: { ...row, justifyContent: 'space-between' } },
          h('div', { style: { display: 'flex', flexDirection: 'column', gap: '2px' } },
            h('div', { style: { fontWeight: 600 } }, '配置'),
            h('div', { style: { ...mono, ...dim, wordBreak: 'break-all' } },
              `${conf.path}${conf.exists ? ` · ${fmtBytes(conf.bytes)}` : ' · 还没建，保存时生成'}`)),
          h('div', { style: row },
            dirty ? h('button', { style: btn, type: 'button', onClick: () => setDraft({}) }, '撤销改动') : null,
            h('button', {
              style: { ...btn, opacity: dirty && !busy ? 1 : 0.45, cursor: dirty && !busy ? 'pointer' : 'default' },
              type: 'button',
              onClick: dirty && !busy ? save : undefined,
            }, busy ? '保存中…' : '保存并生效'))),
        h('div', { style: { ...mono, ...dim } },
          '只写 overlay 文件，不碰 cordis.patch.yml；保存后下一轮就按新门槛召回，不用重启 dsh。'),
        ...groups,
        msg ? h('div', { style: { ...mono, color: msg.includes('失败') ? '#f87171' : '#34d399' } }, msg) : null);
    }

    // ------------------------------------------------------------ 主组件

    // 反思：meow 当年在会话里塞「记忆反思任务进行中…」，我们保留同样的观感，
    // 额外给一个「立即反思一次」——不用等 6 小时，按一下就下一轮注入。
    function ReflectCard() {
      const [st, setSt] = useState(null);
      const [msg, setMsg] = useState('');
      const pull = useCallback(() => {
        fetch(`${API}/stats`, { headers: { accept: 'application/json' } })
          .then((r) => r.json())
          .then((d) => setSt(d))
          .catch(() => {});
      }, []);
      useEffect(() => { pull(); }, [pull]);
      const bump = () => {
        setMsg('排队中…');
        fetch(`${API}/reflect`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })
          .then((r) => r.json())
          .then((d) => setMsg(d.ok ? '已排队：下一轮对话就会注入「记忆反思任务进行中…」' : `失败：${d.note || d.error}`))
          .catch((e) => setMsg(`失败：${e?.message ?? e}`));
      };
      const r = st?.reflect;
      const mode = r?.mode === 'interval' ? `每 ${r?.hours} 小时`
        : r?.mode === 'both' ? `每轮判断 + 每 ${r?.hours} 小时兜底`
        : '每轮结束由模型判断';
      const j = r?.lastJudge;
      return h('div', { style: { ...card, display: 'flex', flexDirection: 'column', gap: '8px' } },
        h('div', { style: row },
          h('span', { style: { fontWeight: 600 } }, '反思'),
          h('span', { style: { ...mono, ...dim } },
            r ? `${mode} · 上次 ${r.lastAt ? fmtTime(r.lastAt) : '从没'}` : '读不到状态'),
          h('button', { style: { ...btn, marginLeft: 'auto' }, type: 'button', onClick: bump }, '立即反思一次')),
        h('div', { style: { ...mono, ...dim } },
          r?.forced ? '已排队：下一轮对话会注入反思提示。'
            : (r?.mode === 'interval' ? `到点会在会话里出现「▸ 记忆反思任务进行中…」。`
              : `每轮有实质进展时问一次模型（≥${r?.judge?.minToolSteps ?? 2} 步工具、同会话间隔 ≥${r?.judge?.quietMinutes ?? 10} 分钟），它说要记才排反思 turn。`)),
        j ? h('div', { style: { ...mono, ...dim } },
          `上次判断 ${fmtTime(j.at)}：${j.need ? '要记' : '不用'}${j.why ? ` · ${j.why}` : ''}${j.sent ? ' → 已排反思 turn' : ''}`) : null,
        msg ? h('div', { style: { ...mono } }, msg) : null);
    }

    function MemoryPanel() {
      const [stats, setStats] = useState(null);
      const [ws, setWs] = useState('');
      const [q, setQ] = useState('');
      const [hits, setHits] = useState(null);
      const [busy, setBusy] = useState(false);
      const [err, setErr] = useState('');
      const [agents, setAgents] = useState(null);

      const load = useCallback(() => {
        setBusy(true);
        setErr('');
        get('/stats').then((d) => {
          setStats(d);
          setWs((cur) => cur || (d.target && d.target.dbPath) || '');
        }).catch((e) => setErr(String(e.message ?? e))).finally(() => setBusy(false));
      }, []);

      useEffect(() => { load(); }, [load]);

      useEffect(() => {
        if (!q.trim()) { setHits(null); return undefined; }
        let alive = true;
        const t = setTimeout(() => {
          const suffix = `&q=${encodeURIComponent(q.trim())}&limit=40${ws ? `&ws=${encodeURIComponent(ws)}` : ''}`;
          get(`/list?status=active${suffix}`)
            .then((d) => { if (alive) setHits(d); })
            .catch((e) => { if (alive) setErr(String(e.message ?? e)); });
        }, 220);
        return () => { alive = false; clearTimeout(t); };
      }, [q, ws]);

      const listAll = useCallback(() => {
        const suffix = `&limit=60${ws ? `&ws=${encodeURIComponent(ws)}` : ''}`;
        get(`/list?status=active${suffix}`)
          .then((d) => setHits(d))
          .catch((e) => setErr(String(e.message ?? e)));
      }, [ws]);

      const showAgents = useCallback(() => {
        if (agents) { setAgents(null); return; }
        get('/agents').then(setAgents).catch((e) => setErr(String(e.message ?? e)));
      }, [agents]);

      const total = useMemo(() => {
        if (!stats) return 0;
        const cur = (stats.workspaces ?? []).find((w) => w.dbPath === ws) ?? stats.target ?? {};
        return Number(cur.total ?? 0);
      }, [stats, ws]);

      const cur = useMemo(() => {
        if (!stats) return {};
        return (stats.workspaces ?? []).find((w) => w.dbPath === ws) ?? stats.target ?? {};
      }, [stats, ws]);

      // 守卫口径来自 /stats 顶层（后端 guardStats()），不在前端重算
      const guardInfo = stats?.guard ?? null;

      if (!stats) {
        return h('div', { style: box },
          h('div', { style: card }, err ? `读不到记忆库：${err}` : '正在读记忆库…'));
      }

      return h('div', { style: box },
        // 概览
        h('div', { style: { ...card, display: 'flex', flexDirection: 'column', gap: '10px' } },
          h('div', { style: { ...row, justifyContent: 'space-between' } },
            h('div', { style: { display: 'flex', flexDirection: 'column', gap: '2px' } },
              h('div', { style: { fontSize: '15px', fontWeight: 700 } }, '记忆库'),
              h('div', { style: { ...mono, ...dim } }, cur.dbPath || '(未配置库)')),
            h('div', { style: row },
              h('span', { style: { ...mono, ...dim } }, busy ? '读取中…' : `共 ${total} 条`),
              h('button', { style: btn, onClick: load, type: 'button' }, '刷新'))),
          (stats.workspaces ?? []).length > 1
            ? h('div', { style: row },
              h('span', { style: { ...mono, ...dim } }, '工作区'),
              (stats.workspaces ?? []).map((w) => h('button', {
                key: w.dbPath,
                type: 'button',
                onClick: () => { setWs(w.dbPath); setHits(null); },
                style: {
                  ...btn,
                  borderColor: w.dbPath === ws ? 'var(--dsw-alias-accent, #60a5fa)' : 'var(--dsw-alias-border-subtle, rgba(128,128,128,.4))',
                  color: w.dbPath === ws ? 'var(--dsw-alias-accent, #60a5fa)' : 'inherit',
                  opacity: w.exists ? 1 : 0.55,
                },
              }, `${w.workspace.split('/').slice(-1)[0] || w.dbPath}${w.exists ? '' : '（无库）'}`)))
            : null,
          h(LevelBar, { counts: cur.counts }),
          (cur.projectCounts ?? []).length > 1
            ? h('div', { style: { display: 'flex', flexDirection: 'column', gap: '6px', paddingTop: '4px', borderTop: '1px solid var(--dsw-alias-border-subtle, rgba(128,128,128,.2))' } },
              h('div', { style: { ...mono, ...dim } }, '作用域（全局对任何会话生效，项目只在本项目注入）'),
              h('div', { style: { display: 'flex', flexWrap: 'wrap', gap: '6px' } },
                (cur.projectCounts ?? []).map((pc) => h('span', {
                  key: pc.project,
                  style: {
                    ...chip(pc.project === '全局' ? '#f0b429' : '#60a5fa'),
                    opacity: pc.project === '全局' ? 1 : 0.85,
                  },
                }, `${pc.project === '全局' ? '全局' : pc.project} · ${pc.count}`))))
            : null),
        // 七层判据（层级 = 这条记忆该住哪；放错层的代价是「该常驻的没常驻、该召回的召不回」）
        h('div', { style: { ...card, display: 'flex', flexDirection: 'column', gap: '8px' } },
          h('div', { style: row },
            h('span', { style: { fontWeight: 600 } }, '七层判据'),
            h('span', { style: { ...mono, ...dim } }, '改我怎么做 → rules　改现在什么样 → fact　过去发生过什么 → lesson / topic')),
          h('div', { style: { display: 'flex', flexDirection: 'column', gap: '6px' } },
            (cur.levels ?? []).map((lv) => {
              const n = (cur.counts?.[lv.level] ?? {}).active ?? 0;
              const all = Object.values(cur.counts?.[lv.level] ?? {}).reduce((x, y) => x + Number(y || 0), 0);
              return h('div', {
                key: lv.level,
                style: { display: 'flex', alignItems: 'baseline', gap: '8px', fontSize: '12px', lineHeight: '1.6' },
              },
                h('span', { style: { ...chip(LEVEL_COLOR[lv.level] ?? '#888'), flex: '0 0 auto' } }, LEVEL_LABEL[lv.level] ?? lv.level),
                h('span', { style: { ...mono, ...dim, flex: '0 0 auto', width: '88px' } }, lv.label),
                h('span', { style: { flex: '1 1 auto', opacity: 0.85 } }, lv.purpose),
                h('span', { style: { ...mono, ...dim, flex: '0 0 auto' } }, all ? `${n}/${all}` : '0'));
            }))),
        // 安全边界
        h('div', { style: { ...card, display: 'flex', flexDirection: 'column', gap: '8px' } },
          h('div', { style: row },
            h('span', { style: { fontWeight: 600 } }, '安全边界（写入守卫）'),
            h('span', { style: { ...mono, ...dim } }, guardInfo
              ? `${guardInfo.total} 条规则 · 密钥 ${guardInfo.byKind?.secret ?? 0} / 注入 ${guardInfo.byKind?.injection ?? 0} / 外泄 ${guardInfo.byKind?.exfil ?? 0} · ${guardInfo.maxChars} 字上限`
              : '（未取到）')),
          h('div', { style: { ...mono, ...dim } }, guardInfo?.enabled === false
            ? '⚠ 守卫已关闭（配置 guard.enabled=false）——记忆写入不再拦密钥与注入话术'
            : '写入拦：密钥明文 / 提示注入话术 / 外泄路径 / 乱码 / 超长；读取脱敏成 [BLOCKED]。误伤可在配置 guard.allowRules 里按 id 放行。'),
          (guardInfo?.rules ?? []).length
            ? h('div', { style: { display: 'flex', flexWrap: 'wrap', gap: '4px' } },
              (guardInfo.rules).map((r) => h('span', {
                key: r.id,
                title: r.why,
                style: {
                  ...chip(r.kind === 'secret' ? '#f87171' : r.kind === 'injection' ? '#f0b429' : '#60a5fa'),
                  fontSize: '11px',
                  opacity: (guardInfo.allowRules ?? []).includes(r.id) ? 0.4 : 0.9,
                },
              }, r.id)))
            : null),
        // 常驻段
        h('div', { style: { ...card, display: 'flex', flexDirection: 'column', gap: '8px' } },
          h('div', { style: { ...row, justifyContent: 'space-between' } },
            h('span', { style: { fontWeight: 600 } }, '常驻段（AGENTS.md）'),
            h('button', { style: btn, onClick: showAgents, type: 'button' }, agents ? '收起原文' : '看原文')),
          h('div', { style: { ...mono, ...dim, wordBreak: 'break-all' } },
            `${stats.agentsPath} · ${fmtBytes(stats.resident?.total)}`),
          h('div', { style: row },
            (stats.resident?.sections ?? []).map((s) => h('span', { key: s.num, style: chip('#60a5fa') },
              `§${s.num} ${s.title} · ${fmtBytes(s.bytes)} · ${s.lines} 行`))),
          agents
            ? h('div', { style: { display: 'flex', flexDirection: 'column', gap: '8px', maxHeight: '320px', overflow: 'auto' } },
              (agents.sections ?? []).map((s) => h('div', { key: s.num },
                h('div', { style: { ...mono, fontWeight: 700 } }, `§${s.num}. ${s.title}`),
                h('pre', { style: { ...mono, whiteSpace: 'pre-wrap', margin: '4px 0 0', lineHeight: '1.5' } }, s.body))))
            : null),
        h(LintCard, { ws }),
        // 召回
        h('div', { style: { ...card, display: 'flex', flexDirection: 'column', gap: '8px' } },
          h('div', { style: row },
            h('input', {
              style: input,
              value: q,
              placeholder: '试着搜一句话，比如「订阅 没生效」「restic 备份」',
              onChange: (e) => setQ(e.target.value),
            }),
            h('button', { style: btn, onClick: listAll, type: 'button' }, '最近改的')),
          h('div', { style: { ...mono, ...dim } },
            q.trim()
              ? `召回「${q.trim()}」· ${hits ? hits.hits.length : 0} 命中 / 候选 ${hits ? hits.total : '…'} · 门槛 minHits ${stats.config?.recall?.minHits} minCoverage ${stats.config?.recall?.minCoverage}`
              : '上面随便敲几个字就会实时召回（走的是给模型用的同一套打分）。'),
          hits
            ? h('div', null, hits.hits.length
              ? hits.hits.map((item) => h(Hit, { key: item.id, item, showScore: !!hits.scored }))
              : h('div', { style: { ...dim, padding: '6px 0' } }, '没命中——库里确实没这条，或者换个说法。'))
            : null),
        // dream
        h('div', { style: { ...card, display: 'flex', flexDirection: 'column', gap: '8px' } },
          h('div', { style: row },
            h('span', { style: { fontWeight: 600 } }, 'dream 整理记录'),
            h('span', { style: { ...mono, ...dim } },
              `空闲 ${stats.config?.dream?.idleMinutes} 分钟自动跑 · 合并阈值 ${stats.config?.dream?.mergeThreshold}`)),
          (stats.dream ?? []).length
            ? (stats.dream ?? []).map((d, i) => h('div', { key: i, style: { ...row, gap: '8px' } },
              h('span', { style: { ...mono, ...dim, width: '128px' } }, fmtTime(d.run_at)),
              h('span', null, d.summary),
              d.note ? h('span', { style: { ...mono, ...dim } }, d.note) : null))
            : h('div', { style: { ...dim } }, '还没跑过（或这个库没有 dream_log）。'),
          (stats.dreamLegacy ?? 0) > 0
            ? h('div', { style: { ...mono, ...dim } },
              `另有 ${stats.dreamLegacy} 条 meow 时代的老记录（英文 summary）已隐藏，不影响数据。`)
            : null),
        h(ReflectCard, { key: 'reflect' }),
        h(ConfigCard, { key: 'config' }),
        err ? h('div', { style: { ...mono, color: '#f87171' } }, `错误：${err}`) : null);
    }

    // ------------------------------------------------------------ 会话内胶囊
    // 输入框下面那一行小字：一眼看到插件活着没有、这轮召回了几条。
    function flatText(content) {
      if (typeof content === 'string') return content;
      if (Array.isArray(content)) return content.map(flatText).filter(Boolean).join('\n');
      if (content && typeof content === 'object') {
        if (typeof content.text === 'string') return content.text;
        for (const k of ['content', 'blocks', 'parts', 'value']) {
          if (content[k]) {
            const t = flatText(content[k]);
            if (t) return t;
          }
        }
      }
      return '';
    }

    function clockOf(v) {
      const d = new Date(typeof v === 'number' ? v : String(v ?? ''));
      if (Number.isNaN(d.getTime())) return '';
      const p = (n) => String(n).padStart(2, '0');
      return `${p(d.getHours())}:${p(d.getMinutes())}`;
    }

    // ── 会话流里的折叠条：宿主把插件注入画成「收到执行请求」，我们接管成自己的样子 ──
    // 做法照喵记忆（meow-memory 的 MemoryFoldDock）：dock 里放一个隐藏哨兵，找到
    // [data-conversation-scroll] 后按 chat 快照里的 server-memory 消息 key 往 DOM 插
    // 一条金色折叠条，并把宿主那条原生行隐藏（data-sm-folded）。
    const SM_FOLD_ATTR = 'data-sm-folded';
    const SM_ANCHOR_ATTR = 'data-sm-anchor';
    const SM_BODY_ATTR = 'data-sm-body';
    const SM_CSS_ID = 'server-memory-fold-css';
    // 视觉照喵记忆（meow client.ts:201-232）：一条灰色细胶囊，展开是同一色系的浅灰卡。
    // 不再给 reflect / snapshot / recall 配金/蓝/青——主人要的是和会话本体一个调子。
    const SM_CSS = `
[${SM_FOLD_ATTR}="true"]{display:none!important}
[${SM_ANCHOR_ATTR}]{display:block;width:calc(100% + 24px);margin:6px -12px;box-sizing:border-box}
[${SM_ANCHOR_ATTR}]>button{display:flex;align-items:center;justify-content:center;
 width:100%;min-height:40px;margin:0;padding:9px 20px;box-sizing:border-box;
 font-family:inherit;font-size:12.5px;line-height:1.5;text-align:center;cursor:pointer;
 color:var(--dsw-alias-label-secondary,rgba(127,127,127,.9));
 background:rgba(127,127,127,.07);border:1px solid rgba(127,127,127,.14);
 border-radius:999px;transition:background .15s ease}
[${SM_ANCHOR_ATTR}]>button::before{content:'';flex:0 0 auto;width:20px;height:20px;
 margin-right:8px;background-color:currentColor;opacity:.72;
 -webkit-mask:url("data:image/svg+xml,%3Csvg%20xmlns%3D%22http%3A%2F%2Fwww.w3.org%2F2000%2Fsvg%22%20viewBox%3D%220%200%20100%20100%22%20width%3D%22100%22%20height%3D%22100%22%3E%20%3Cpath%20d%3D%22M%2041%2024%20Q%2050%2021.5%2C%2059%2024%20C%2063%2018%2C%2066.5%2015.5%2C%2068.5%2016.5%20C%2071%2017.8%2C%2072%2025%2C%2072%2033%20C%2075.5%2038%2C%2076.5%2046%2C%2073.5%2052.5%20C%2077.5%2061%2C%2078%2073%2C%2073%2079.5%20C%2069.5%2083.5%2C%2064%2084%2C%2058%2084%20L%2042%2084%20C%2036%2084%2C%2030.5%2083.5%2C%2027%2079.5%20C%2022%2073%2C%2022.5%2061%2C%2026.5%2052.5%20C%2023.5%2046%2C%2024.5%2038%2C%2028%2033%20C%2028%2025%2C%2029%2017.8%2C%2031.5%2016.5%20C%2033.5%2015.5%2C%2037%2018%2C%2041%2024%20Z%22%20fill%3D%22none%22%20style%3D%22fill%3Anone%22%20stroke%3D%22%23000%22%20stroke-width%3D%223.8%22%20stroke-linecap%3D%22round%22%20stroke-linejoin%3D%22round%22%2F%3E%20%3Cpath%20d%3D%22M%2075.8%2073.5%20C%2075%2067.5%2C%2068.5%2065.5%2C%2064.5%2069%20C%2061.5%2071.8%2C%2062.5%2076.8%2C%2066.2%2077.8%20C%2069%2078.5%2C%2071%2076.5%2C%2070.5%2074.2%22%20fill%3D%22none%22%20style%3D%22fill%3Anone%22%20stroke%3D%22%23000%22%20stroke-width%3D%223.8%22%20stroke-linecap%3D%22round%22%20stroke-linejoin%3D%22round%22%2F%3E%20%3Cpath%20d%3D%22M%2036.5%2039%20Q%2040%2040.5%2C%2042%2042.2%20Q%2039.5%2042.8%2C%2036.2%2044%22%20fill%3D%22none%22%20style%3D%22fill%3Anone%22%20stroke%3D%22%23000%22%20stroke-width%3D%223.4%22%20stroke-linecap%3D%22round%22%20stroke-linejoin%3D%22round%22%2F%3E%20%3Cpath%20d%3D%22M%2063.5%2039%20Q%2060%2040.5%2C%2058%2042.2%20Q%2060.5%2042.8%2C%2063.8%2044%22%20fill%3D%22none%22%20style%3D%22fill%3Anone%22%20stroke%3D%22%23000%22%20stroke-width%3D%223.4%22%20stroke-linecap%3D%22round%22%20stroke-linejoin%3D%22round%22%2F%3E%20%3Cpath%20d%3D%22M%2048.6%2043.8%20L%2051.4%2043.8%20L%2050%2045.4%20Z%22%20fill%3D%22%23000%22%20stroke%3D%22%23000%22%20stroke-width%3D%221.4%22%20stroke-linecap%3D%22round%22%20stroke-linejoin%3D%22round%22%2F%3E%20%3Cpath%20d%3D%22M%2045.6%2046.8%20C%2046%2049.5%2C%2049.6%2049.5%2C%2050%2046.5%20C%2050.4%2049.5%2C%2054%2049.5%2C%2054.4%2046.8%22%20fill%3D%22none%22%20style%3D%22fill%3Anone%22%20stroke%3D%22%23000%22%20stroke-width%3D%222.8%22%20stroke-linecap%3D%22round%22%20stroke-linejoin%3D%22round%22%2F%3E%20%3Cpath%20d%3D%22M%2019.5%2042%20L%2030.2%2044.2%22%20fill%3D%22none%22%20style%3D%22fill%3Anone%22%20stroke%3D%22%23000%22%20stroke-width%3D%223.2%22%20stroke-linecap%3D%22round%22%2F%3E%20%3Cpath%20d%3D%22M%2020.5%2051%20L%2030.5%2048%22%20fill%3D%22none%22%20style%3D%22fill%3Anone%22%20stroke%3D%22%23000%22%20stroke-width%3D%223.2%22%20stroke-linecap%3D%22round%22%2F%3E%20%3Cpath%20d%3D%22M%2080.5%2042%20L%2069.8%2044.2%22%20fill%3D%22none%22%20style%3D%22fill%3Anone%22%20stroke%3D%22%23000%22%20stroke-width%3D%223.2%22%20stroke-linecap%3D%22round%22%2F%3E%20%3Cpath%20d%3D%22M%2079.5%2051%20L%2069.5%2048%22%20fill%3D%22none%22%20style%3D%22fill%3Anone%22%20stroke%3D%22%23000%22%20stroke-width%3D%223.2%22%20stroke-linecap%3D%22round%22%2F%3E%20%3C%2Fsvg%3E") center/contain no-repeat;
 mask:url("data:image/svg+xml,%3Csvg%20xmlns%3D%22http%3A%2F%2Fwww.w3.org%2F2000%2Fsvg%22%20viewBox%3D%220%200%20100%20100%22%20width%3D%22100%22%20height%3D%22100%22%3E%20%3Cpath%20d%3D%22M%2041%2024%20Q%2050%2021.5%2C%2059%2024%20C%2063%2018%2C%2066.5%2015.5%2C%2068.5%2016.5%20C%2071%2017.8%2C%2072%2025%2C%2072%2033%20C%2075.5%2038%2C%2076.5%2046%2C%2073.5%2052.5%20C%2077.5%2061%2C%2078%2073%2C%2073%2079.5%20C%2069.5%2083.5%2C%2064%2084%2C%2058%2084%20L%2042%2084%20C%2036%2084%2C%2030.5%2083.5%2C%2027%2079.5%20C%2022%2073%2C%2022.5%2061%2C%2026.5%2052.5%20C%2023.5%2046%2C%2024.5%2038%2C%2028%2033%20C%2028%2025%2C%2029%2017.8%2C%2031.5%2016.5%20C%2033.5%2015.5%2C%2037%2018%2C%2041%2024%20Z%22%20fill%3D%22none%22%20style%3D%22fill%3Anone%22%20stroke%3D%22%23000%22%20stroke-width%3D%223.8%22%20stroke-linecap%3D%22round%22%20stroke-linejoin%3D%22round%22%2F%3E%20%3Cpath%20d%3D%22M%2075.8%2073.5%20C%2075%2067.5%2C%2068.5%2065.5%2C%2064.5%2069%20C%2061.5%2071.8%2C%2062.5%2076.8%2C%2066.2%2077.8%20C%2069%2078.5%2C%2071%2076.5%2C%2070.5%2074.2%22%20fill%3D%22none%22%20style%3D%22fill%3Anone%22%20stroke%3D%22%23000%22%20stroke-width%3D%223.8%22%20stroke-linecap%3D%22round%22%20stroke-linejoin%3D%22round%22%2F%3E%20%3Cpath%20d%3D%22M%2036.5%2039%20Q%2040%2040.5%2C%2042%2042.2%20Q%2039.5%2042.8%2C%2036.2%2044%22%20fill%3D%22none%22%20style%3D%22fill%3Anone%22%20stroke%3D%22%23000%22%20stroke-width%3D%223.4%22%20stroke-linecap%3D%22round%22%20stroke-linejoin%3D%22round%22%2F%3E%20%3Cpath%20d%3D%22M%2063.5%2039%20Q%2060%2040.5%2C%2058%2042.2%20Q%2060.5%2042.8%2C%2063.8%2044%22%20fill%3D%22none%22%20style%3D%22fill%3Anone%22%20stroke%3D%22%23000%22%20stroke-width%3D%223.4%22%20stroke-linecap%3D%22round%22%20stroke-linejoin%3D%22round%22%2F%3E%20%3Cpath%20d%3D%22M%2048.6%2043.8%20L%2051.4%2043.8%20L%2050%2045.4%20Z%22%20fill%3D%22%23000%22%20stroke%3D%22%23000%22%20stroke-width%3D%221.4%22%20stroke-linecap%3D%22round%22%20stroke-linejoin%3D%22round%22%2F%3E%20%3Cpath%20d%3D%22M%2045.6%2046.8%20C%2046%2049.5%2C%2049.6%2049.5%2C%2050%2046.5%20C%2050.4%2049.5%2C%2054%2049.5%2C%2054.4%2046.8%22%20fill%3D%22none%22%20style%3D%22fill%3Anone%22%20stroke%3D%22%23000%22%20stroke-width%3D%222.8%22%20stroke-linecap%3D%22round%22%20stroke-linejoin%3D%22round%22%2F%3E%20%3Cpath%20d%3D%22M%2019.5%2042%20L%2030.2%2044.2%22%20fill%3D%22none%22%20style%3D%22fill%3Anone%22%20stroke%3D%22%23000%22%20stroke-width%3D%223.2%22%20stroke-linecap%3D%22round%22%2F%3E%20%3Cpath%20d%3D%22M%2020.5%2051%20L%2030.5%2048%22%20fill%3D%22none%22%20style%3D%22fill%3Anone%22%20stroke%3D%22%23000%22%20stroke-width%3D%223.2%22%20stroke-linecap%3D%22round%22%2F%3E%20%3Cpath%20d%3D%22M%2080.5%2042%20L%2069.8%2044.2%22%20fill%3D%22none%22%20style%3D%22fill%3Anone%22%20stroke%3D%22%23000%22%20stroke-width%3D%223.2%22%20stroke-linecap%3D%22round%22%2F%3E%20%3Cpath%20d%3D%22M%2079.5%2051%20L%2069.5%2048%22%20fill%3D%22none%22%20style%3D%22fill%3Anone%22%20stroke%3D%22%23000%22%20stroke-width%3D%223.2%22%20stroke-linecap%3D%22round%22%2F%3E%20%3C%2Fsvg%3E") center/contain no-repeat}
[${SM_ANCHOR_ATTR}]>button:hover{background:rgba(127,127,127,.12)}
[${SM_ANCHOR_ATTR}][data-open="true"]>button{background:rgba(127,127,127,.12);
 border-color:rgba(127,127,127,.22)}
[${SM_ANCHOR_ATTR}][data-open="true"]>button::before{opacity:1}
[${SM_ANCHOR_ATTR}]>[${SM_BODY_ATTR}]{display:none;width:100%;box-sizing:border-box;
 margin:4px 0 8px;padding:10px 14px;
 max-height:70vh;overflow-y:auto;background:rgba(127,127,127,.05);
 border:1px solid rgba(127,127,127,.12);border-radius:12px}
`;

    function ensureFoldCss() {
      if (document.getElementById(SM_CSS_ID)) return;
      const el = document.createElement('style');
      el.id = SM_CSS_ID;
      el.textContent = SM_CSS;
      document.head.appendChild(el);
    }

    function cssEscape(v) {
      const s = String(v ?? '');
      if (window.CSS && typeof window.CSS.escape === 'function') return window.CSS.escape(s);
      return s.replace(/["\\\]]/g, '\\$&');
    }

    function foldRoot(sentinel) {
      const own = sentinel && sentinel.closest ? sentinel.closest('[data-conversation-scroll]') : null;
      if (own) return own;
      return document.querySelector('[data-conversation-scroll]') || null;
    }

    function rowOfKey(root, key, text) {
      const exact = root.querySelector('[data-chat-flow-key="' + cssEscape(key) + '"]');
      if (exact) return exact;
      const head = String(text || '').trim().slice(0, 24);
      if (!head) return null;
      const rows = Array.from(root.querySelectorAll('[data-chat-flow-key]'));
      for (const row of rows) {
        if ((row.textContent || '').indexOf(head) !== -1) return row;
      }
      return null;
    }

    let foldDiag = '';

    function chatOf(snap) {
      if (!snap) return null;
      const cands = [snap.chat, snap, snap.state, snap.snapshot];
      for (const c of cands) if (c && c.nodes && typeof c.nodes.values === 'function') return c;
      for (const c of cands) if (c && c.nodes) return c;
      return null;
    }

    function turnOf(node) {
      const loc = node && node.location;
      if (!loc) return undefined;
      const t = loc.turn && typeof loc.turn === 'object' ? loc.turn.turn : loc.turn;
      if (typeof t === 'number') return t;
      return undefined;
    }

    function textOfNode(node) {
      return flatText(((node && node.data) || {}).content || []);
    }

    function nameOfBlock(b) {
      if (!b || typeof b !== 'object') return '';
      if (typeof b.name === 'string') return b.name;
      if (b.call && typeof b.call.name === 'string') return b.call.name;
      return '';
    }

    function countWrites(node, seen, acc) {
      if (!node || node.kind !== 'tool-call') return;
      const walk = (b) => {
        if (!b || typeof b !== 'object') return;
        if (typeof b.callId === 'string') {
          if (seen.has(b.callId)) return;
          seen.add(b.callId);
        }
        const name = nameOfBlock(b);
        if (name === 'mem_remember' || name === 'mem_write') acc.wrote += 1;
        else if (name === 'mem_update') acc.updated += 1;
        if (Array.isArray(b.subCalls)) for (const sub of b.subCalls) walk(sub);
      };
      const d = node.data || {};
      walk(d.root || d.call || d);
    }

    // 照喵记忆的分组方式：一个「记忆 turn」的所有行折成一条，而不是只折注入那一条。
    // key → 轮次号。只增不改，跨 apply 复用；见下面 isTask 段的注释。
    const turnCache = new Map();
    function collectGroups(snap) {
      const chat = chatOf(snap);
      if (!chat || !chat.nodes) {
        foldDiag = 'no-chat';
        return [];
      }
      const nodes = chat.nodes;
      const get = (k) => (typeof nodes.get === 'function' ? nodes.get(k) : undefined);
      let keys = [];
      if (typeof nodes.values === 'function') {
        for (const n of nodes.values()) if (n && n.key) keys.push(n.key);
      } else if (Array.isArray(chat.order)) {
        keys = chat.order.slice();
      }
      // 顺序权威是 chat.order（宿主自己排的），nodes.values() 只是兜底。
      if (Array.isArray(chat.order) && chat.order.length) {
        const seenKey = new Set();
        const ordered = [];
        for (const k of chat.order) if (!seenKey.has(k)) { seenKey.add(k); ordered.push(k); }
        for (const k of keys) if (!seenKey.has(k)) { seenKey.add(k); ordered.push(k); }
        keys = ordered;
      }
      const byTurn = new Map();
      const loose = [];
      let ours = 0;
      for (const key of keys) {
        const node = get(key);
        if (!node) continue;
        const src = (node.data && node.data.source) || node.source || {};
        if (src.kind !== 'server-memory') continue;
        ours += 1;
        const item = { key, form: src.form || 'other', text: textOfNode(node), at: (node.data || {}).time };
        const isTask = item.form === 'reflect' || item.form === 'reflect-task' || item.form === 'dream';
        // 轮次号一旦算出来就记住：流式期间 node.location 还没写全，turnOf 会
        // 一会返回数字、一会返回 undefined。返回 undefined 的那一下组不成立 →
        // 锚点被当 stale 删掉 → 下一步又建回来，就是主人 00:33 报的
        // 「嵌套折叠条反复出现消失」。缓存之后组不会再闪。
        const remembered = turnCache.get(key);
        let t = isTask ? turnOf(node) : undefined;
        if (typeof t !== 'number' && typeof remembered === 'number') t = remembered;
        if (typeof t === 'number' && remembered !== t) turnCache.set(key, t);
        if (typeof t === 'number') {
          const mapKey = t + ':' + item.form;
          const prev = byTurn.get(mapKey);
          if (prev) {
            if (prev.anchor.form === 'recall' && item.form !== 'recall') prev.anchor = item;
          } else {
            // 组 id 必须稳定 —— 用 `${轮次}:${形态}`（照喵记忆），不能用首行 key。
            // key 里含消息 id：宿主把流式占位行换成 tool-call 行时 key 就变了，
            // 组 id 一变，锚点被删了重建（闪），openRef 里记的展开状态也认不回来
            // （主人 2026-12-01 09:19 报的「不能展开了」就是它）。
            byTurn.set(mapKey, { id: mapKey, form: item.form, turn: t, anchor: item, keys: [] });
          }
        }
        // 快照、召回这些即时注入不接管：主人要求它们保持宿主的默认样子。
        // 只有「反思 / 反思任务 / dream」这种整轮都要收起来的场景才折。
      }
      const groups = [];
      for (const g of byTurn.values()) {
        g.kind = 'turn';
        // 和喵记忆一样：只从「记忆那一行」开始包到本轮结束，不是整轮从头包。
        // 记忆注入之前的内容属于上一段工作，不该被这条折叠条吞掉。
        let turnKeys = keys.filter((k) => {
          const n = get(k);
          if (n === undefined) return false;
          // 只用缓存、不写缓存：这里会扫到 recall/snapshot 这些非反思 key，
          // 一旦写进 turnCache，下一轮它们就有 turn 了 → 被当成反思组建组 → 折叠条
          // 落到召回那种即时注入上（主人 09:44 截图里那条「记忆召回」就是它）。
          const tk = turnCache.has(k) ? turnCache.get(k) : turnOf(n);
          return tk === g.turn;
        });
        if (!turnKeys.length && chat.locations && typeof chat.locations.getTurn === 'function') {
          const fromLoc = chat.locations.getTurn(g.turn);
          if (Array.isArray(fromLoc)) turnKeys = fromLoc.slice();
        }
        // ⚠️ 组 id 是 `${turn}:${form}`，**不是** node key。早先这里写 indexOf(g.id)，
        // 改成稳定 id 之后它永远是 -1 → 下面的 slice 不生效 → g.keys 变成整轮，
        // 折叠条一藏就把整轮的思考/工具/回答全吞了（主人 2026-12-01 09:44 的截图）。
        const anchorKey = (g.anchor && g.anchor.key) || g.id;
        const startIdx = turnKeys.indexOf(anchorKey);
        const ownsTurn = startIdx === 0;
        g.keys = (startIdx === -1 ? turnKeys : turnKeys.slice(startIdx)).filter((k) => {
          const n = get(k);
          if (!n) return false;
          const k2 = String(n.kind || '');
          // 主人自己说的话永远不藏；宿主的「已完成，用时 32 秒」只在轮到我们开头时才收。
          if (k2 === 'user' || k2 === 'steering') return false;
          if (k2 === 'turn-tail' && !ownsTurn) return false;
          return true;
        });
        if (!g.keys.length) g.keys = [anchorKey];
        if (g.keys.indexOf(anchorKey) === -1) g.keys.unshift(anchorKey);
        if (g.keys.length > 60) g.keys = [anchorKey];
        const acc = { wrote: 0, updated: 0 };
        const seen = new Set();
        let running = false;
        let interrupted = false;
        for (const k of g.keys) {
          const n = get(k);
          if (!n) continue;
          countWrites(n, seen, acc);
          const st = (n.data || {}).status;
          const isAssistant = String(n.kind || '').indexOf('assistant') === 0;
          if (isAssistant && st === 'running') running = true;
          if (isAssistant && st === 'interrupted') interrupted = true;
        }
        // 兜底：轮次进行中时 chat.nodes 里可能还没挂上 tool-call 节点（实时木有、
        // 刷新后重放才有），只靠 countWrites 会算成 0，折叠条就显示「无需记忆」——
        // 明明这一轮我 mem_update 了好几条。这里再从行文本里认一遍工具名。
        if (!acc.wrote && !acc.updated) {
          const names = new Set();
          for (const k of g.keys) {
            const n = get(k);
            if (!n) continue;
            const t = textOfNode(n);
            for (const m of t.matchAll(/\bmem_(remember|write|update)\b/g)) names.add(k + ':' + m[1]);
          }
          for (const key of names) {
            const nm = key.slice(key.lastIndexOf(':') + 1);
            if (nm === 'mem_update') acc.updated += 1;
            else acc.wrote += 1;
          }
        }
        g.wrote = acc.wrote;
        g.updated = acc.updated;
        g.running = running;
        g.interrupted = interrupted && !running;
        g.nodes = {};
        for (const k of g.keys) {
          const n = get(k);
          if (n) g.nodes[k] = { text: textOfNode(n), kind: String(n.kind || '') };
        }
        groups.push(g);
      }
      foldDiag = 'groups=' + groups.length + ' ours=' + ours + ' turns=' + byTurn.size;
      return groups;
    }

    const FOLD_LABEL = {
      'reflect-task': '记忆反思', reflect: '记忆反思',
      snapshot: '记忆快照', recall: '记忆召回', dream: '记忆梦境任务',
    };

    /** 文案照喵记忆 foldLabel：▸ {title}进行中… / 已中断 / · 新增记忆 N 条 / · 已更新 N 条 / · 无需记忆 */
    // 猫头 icon 已经占掉「箭头」那个位置，文案里就不再重复画 ▸/▾，
    // 展开态靠 data-open 让 icon 变实、底色变深来表达（见 SM_CSS）。
    function foldLabelOf(g, open) {
      const title = FOLD_LABEL[g.form] || '记忆注入';
      if (g.running) return title + '进行中…';
      if (g.interrupted) return title + '已中断';
      if (g.wrote > 0) return title + ' · 新增记忆 ' + g.wrote + ' 条';
      if (g.updated > 0) return title + ' · 已更新 ' + g.updated + ' 条';
      return title + ' · 无需记忆';
    }

    // 宿主的 data-chat-flow-key 有时是 JSON 数组（多个 key 共用一行），精确匹配会漏；
    // 所以和喵记忆一样，留一条「按正文前缀找」的兜底。
    function rowOfKey(root, key, text) {
      if (key) {
        const exact = root.querySelector('[data-chat-flow-key="' + cssEscape(key) + '"]');
        if (exact) return exact;
      }
      const rows = root.querySelectorAll('[data-chat-flow-key]');
      if (key) {
        // 一行可能挂着多个 key（宿主把同一步的 assistant-step 与 tool-call 合并成数组），解开数组再比。
        for (const r of rows) {
          const raw = String(r.getAttribute('data-chat-flow-key') || '');
          if (raw.charAt(0) !== '[') continue;
          try {
            const arr = JSON.parse(raw);
            if (Array.isArray(arr) && arr.indexOf(key) !== -1) return r;
          } catch (_) { /* 不是合法 JSON 就跳过 */ }
        }
      }
      const needle = String(text || '').replace(/\s+/g, ' ').trim().slice(0, 24);
      if (needle.length < 6) return null;
      for (const r of rows) {
        const own = String(r.textContent || '').replace(/\s+/g, ' ').trim();
        if (own.indexOf(needle) !== -1) return r;
      }
      return null;
    }

    function chainOf(el) {
      const parts = [];
      let cur = el;
      for (let i = 0; i < 7 && cur && cur !== document.body; i += 1) {
        const turn = cur.getAttribute && cur.getAttribute('data-chat-turn');
        const key = cur.getAttribute && cur.getAttribute('data-chat-flow-key');
        const kind = cur.getAttribute && cur.getAttribute('data-chat-flow-kind');
        parts.push(String(cur.tagName || '?').toLowerCase()
          + (turn ? '#t' + turn : '')
          + (kind ? '.' + kind : '')
          + (key ? '[' + String(key).slice(0, 6) + ']' : ''));
        cur = cur.parentElement;
      }
      return parts.join('<');
    }

    // 展开体的签名：内容没变就不重建（否则 MutationObserver 自触发、展开动画和点击都会丢）。
    const foldBodySigs = new WeakMap();

    /** 静态快照整轮：把每行原样克隆进展开区（照喵记忆 fillBody），不搬事件、不动原行。 */
    // 单行的克隆：去掉折叠标记与流锚点属性，否则会被当成原始行二次匹配、越折越深。
    // 宿主在工具调用前会先渲染一行「收到执行请求」的占位（工具结果回来后又换成
    // 真正的 tool-call 行）。喵记忆的展开体里看不到它 —— 它对这类占位行整块跳过。
    // 主人 2026-12-01 09:37 点名要这个效果，所以这里按正文认掉它。
    // 注意：只在「整行就这一句话」时剔，避免误伤正文里含这几个字的正常消息。
    const EXEC_PLACEHOLDER_RE = /^(?:收到执行请求|Execution requested|执行请求已发送)/;
    // 轮次边界行：下一轮开始时宿主会插一条「上下文注入 · time-context」。
    // 流式期间 turnOf 还没写全，兜底会把这类行算进上一组，展开体里就冒出
    // 「下一轮的开头」—— 主人 2026-12-01 09:57 问「反思不是在正文结束后吗，
    // 怎么反思完了还继续思考、还都被包进条里」，就是这条串进来的。
    const NEXT_TURN_MARK_RE = /^\s*(?:▸\s*)?上下文注入/;
    function isExecPlaceholder(row) {
      const t = String(row.textContent || '').trim();
      // 整行就是这一句（后面可能跟着时间戳，如「Execution requested09:30」），
      // 所以用 startsWith 判定 + 长度上限，不敢用「等于」。
      if (t.length > 0 && t.length <= 40 && EXEC_PLACEHOLDER_RE.test(t)) return true;
      // 下一轮的注入行：只认开头 40 字，避免误伤正文里提到「上下文注入」的段落
      if (NEXT_TURN_MARK_RE.test(t.slice(0, 40))) return true;
      return false;
    }

    function cloneFoldRow(row) {
      if (isExecPlaceholder(row)) return null;
      const clone = row.cloneNode(true);
      clone.removeAttribute(SM_FOLD_ATTR);
      clone.removeAttribute('data-chat-flow-key');
      clone.removeAttribute('data-chat-anchor-key');
      clone.removeAttribute('data-chat-flow-kind');
      // 宿主有些行的子元素自己也带 flow-key。不清掉的话，rowOfKey 会命中展开体
      // 里的克隆行 —— 锚点就被插进 body 里，body 每次重建又把锚点清掉，
      // 于是「折叠条嵌套 + 反复出现消失」（主人 2026-12-01 00:48 报的）。
      for (const el of Array.from(clone.querySelectorAll('[data-chat-flow-key]'))) el.removeAttribute('data-chat-flow-key');
      for (const el of Array.from(clone.querySelectorAll('[data-chat-call-id]'))) {
        const host = el.parentElement;
        if (host && host !== clone) host.remove();
        else el.remove();
      }
      return clone;
    }

    // body -> Map<key, { el, sig }>：展开区按行缓存，key 与内容都没变的行直接复用。
    // 早先是 replaceChildren 整块重建 —— 展开态碰上模型流式输出，每 80ms 塌一次再撑起来，
    // 整页跟着上下抽，主人报的「页面一直抖动」就是它。
    const foldRowCache = new WeakMap();

    function rowSigOf(row, node) {
      return String(row.textContent || '') + '\u0002' + String((node && node.text) || '').slice(0, 32);
    }

    function fillFoldBody(body, rows, keys, nodes) {
      let cache = foldRowCache.get(body);
      if (!cache) { cache = new Map(); foldRowCache.set(body, cache); }
      const wanted = new Set();
      const order = [];
      for (let i = 0; i < rows.length; i += 1) {
        const key = String((keys && keys[i]) || ('#' + i));
        wanted.add(key);
        const sig = rowSigOf(rows[i], nodes && nodes[key]);
        let hit = cache.get(key);
        if (!hit || hit.sig !== sig) {
          const el = cloneFoldRow(rows[i]);
          if (!el) {
            // 占位行整行不要：命中缓存就把旧的摘掉
            if (hit && hit.el.parentElement === body) hit.el.remove();
            cache.delete(key);
            wanted.delete(key);
            continue;
          }
          if (hit && hit.el.parentElement === body) body.replaceChild(el, hit.el);
          hit = { el, sig };
          cache.set(key, hit);
        }
        order.push(hit.el);
      }
      for (const [key, hit] of Array.from(cache)) {
        if (wanted.has(key)) continue;
        if (hit.el.parentElement === body) hit.el.remove();
        cache.delete(key);
      }
      // 顺序已经对就一个 DOM 都别碰。早先是「不是最后一个就 appendChild」，
      // 结果顺序没变时除末位以外每行都会被移动一次 —— 流式输出下每 80ms 一次全表重排，
      // 页面肉眼可见地抖。现在先比对顺序，一致就跳过。
      const seq = Array.from(body.children).filter((el) => !el.hasAttribute('data-sm-hint'));
      const sameOrder = seq.length === order.length && seq.every((el, i) => el === order[i]);
      if (!sameOrder) for (const el of order) body.appendChild(el);
      // 有内容了就把「暂未加载」提示撤掉（它不在缓存里，得单独收）
      if (order.length) {
        for (const h of Array.from(body.querySelectorAll('[data-sm-hint]'))) h.remove();
      }
      const empty = !body.childElementCount;
      const hasHint = !!body.querySelector('[data-sm-hint]');
      if (empty && !hasHint) {
        const hint = document.createElement('div');
        hint.setAttribute('data-sm-hint', 'true');
        hint.textContent = '该轮正文暂未加载（虚拟滚动下尚未挂载）——滚动到该轮位置后会自动填充';
        hint.style.cssText = 'color:var(--dsw-alias-label-secondary,inherit);font-size:12px';
        body.appendChild(hint);
      }
    }

    // 展开态高度只长不塌：内容一变先塌成 0 再撑起来，页面就会抽一下。
    // 只允许「长高到 70vh」，此后内容继续增长在 body 内部滚动，外框一动不动。
    // 只垫 min-height，不写死 height：写死 height 会让内容每变一次就「先被截断再撑开」，
    // 视觉上是抽动；min-height 单调增长只是保证不塌，内容变高时浏览器自己长，不用动画。
    function lockBodyHeight(body) {
      // scrollHeight 是强制同步布局的读法，流式输出下每 80ms 读一次太贵，
      // 限速到 250ms 一次；min-height 只会越来越大，慢半拍不影响观感。
      const now = Date.now();
      const at = Number(body.getAttribute('data-lock-at') || 0);
      if (at && now - at < 250) return;
      body.setAttribute('data-lock-at', String(now));
      const cap = Math.round((window.innerHeight || 800) * 0.7);
      const cur = Math.min(cap, body.scrollHeight || 0);
      const locked = Number(body.getAttribute('data-lock-h') || 0);
      if (cur <= locked) return;
      body.setAttribute('data-lock-h', String(cur));
      body.style.minHeight = cur + 'px';
    }

    function unlockBodyHeight(body) {
      if (!body.hasAttribute('data-lock-h')) return;
      body.removeAttribute('data-lock-h');
      body.removeAttribute('data-lock-at');
      body.style.minHeight = '';
    }

    function sigOfRows(rows, nodes, keyOrder) {
      const parts = [];
      for (let i = 0; i < rows.length; i += 1) {
        const k = keyOrder[i];
        const n = nodes && nodes[k];
        parts.push(String(rows[i].textContent || '') + '\u0002' + String((n && n.text) || '').slice(0, 32));
      }
      return parts.join('\u0001');
    }

    function paintAnchor(anchor, g, open, onToggle, rows, keyOrder) {
      anchor.setAttribute('data-form', g.form);
      anchor.setAttribute('data-open', open ? 'true' : 'false');
      let bar = anchor.querySelector(':scope > button');
      if (!bar) {
        bar = document.createElement('button');
        bar.type = 'button';
        anchor.appendChild(bar);
      }
      // 幂等：文案没变就不写 textContent，改属性也不写同值——避免自触发 MutationObserver。
      const label = foldLabelOf(g, open);
      if (bar.textContent !== label) bar.textContent = label;
      const tip = open ? '收起这一轮' : '展开这一轮';
      if (bar.title !== tip) bar.title = tip;
      bar.setAttribute('aria-expanded', open ? 'true' : 'false');
      bar.onclick = (ev) => {
        if (ev) { ev.preventDefault(); ev.stopPropagation(); }
        onToggle();
      };
      let body = anchor.querySelector(':scope > [' + SM_BODY_ATTR + ']');
      if (!body) {
        body = document.createElement('div');
        body.setAttribute(SM_BODY_ATTR, 'true');
        anchor.appendChild(body);
      }
      body.style.display = open ? 'block' : 'none';
      if (!open) {
        if (foldBodySigs.has(body)) {
          foldBodySigs.delete(body);
          body.replaceChildren();
        }
        foldRowCache.delete(body);
        unlockBodyHeight(body);
      } else {
        // 锚点那行本身是宿主画的「收到执行请求」，折叠条已经代表它了；
        // 克隆进展开区只会重复一遍，剔掉。
        let bodyRows = rows;
        let bodyKeys = keyOrder;
        // 锚点那条注入消息本身不重复放进展开区（它现在由折叠条代表）。
        // 组 id 改成 `${turn}:${form}` 之后不能再用 `keyOrder[0] === g.id` 判，
        // 直接比锚点的 key。
        if (bodyRows.length > 1 && keyOrder.length > 1 && g.anchor && keyOrder[0] === g.anchor.key) {
          bodyRows = bodyRows.slice(1);
          bodyKeys = bodyKeys.slice(1);
        }
        const sig = sigOfRows(bodyRows, g.nodes, bodyKeys);
        if (foldBodySigs.get(body) !== sig) {
          fillFoldBody(body, bodyRows, bodyKeys, g.nodes);
          foldBodySigs.set(body, sig);
        }
        lockBodyHeight(body);
      }
    }

    let foldDiagTail = '';

    /** groupId 集合：哪些折叠条是展开的。模块级，组件重挂不丢。 */
    const openGroups = new Set();
    /** 最近一次渲染出来的 apply。组件若被插槽重挂，旧闭包里的 applyRef 会失效，
     *  点旧按钮就调不到新的 apply（表现为「点了没反应」）。模块级变量永远指向最新的。 */
    let liveApply = null;

    function MemoryFoldDock(props) {
      const useChat = props && props.useChat;
      const snap = typeof useChat === 'function' ? useChat((s) => s) : undefined;
      const groups = useMemo(() => collectGroups(snap), [snap]);
      const sentinel = useRef(null);
      const latest = useRef(groups);
      latest.current = groups;
      // 展开状态放模块级：组件万一被插槽重建，useRef 会被重置成 []，
      // 表现为「点了没反应 / 展开又自己收起」。group id 是 `${turn}:${form}`，稳定。
      const openRef = { current: openGroups };
      /** groupId → 该组当前占住的行 key 集合（只增不减，见 applyInner）。 */
      const ownedRef = useRef(new Map());
      const diagRef = useRef('');
      const [, bump] = useState(0);
      const applyRef = useRef(null);

      const toggle = (id) => {
        if (openGroups.has(id)) openGroups.delete(id); else openGroups.add(id);
        bump((n) => n + 1);
        const fn = liveApply || applyRef.current;
        if (fn) fn();
      };

      const anchorMissRef = useRef(null);
      const rowMissRef = useRef(null);
      const applyInner = () => {
        const root = foldRoot(sentinel.current);
        if (!root) {
          beat('fold:no-root');
          return;
        }
        ensureFoldCss();
        const scrollBefore = root.scrollHeight;
        const list = latest.current || [];
        const live = new Set(list.map((g) => g.id));
        const anchorMiss = anchorMissRef.current || (anchorMissRef.current = new Map());
        const rowMiss = rowMissRef.current || (rowMissRef.current = new Map());
        const open = Array.from(openGroups);
        // 组偶尔会短暂消失（宿主 nodes 抖动、虚拟滚动卸载），这时候立刻删锚点
        // 下一步又重建 = 视觉上「反复出现消失」。给 3 次滞后期，真没了才删。
        for (const a of Array.from(root.querySelectorAll('[' + SM_ANCHOR_ATTR + ']'))) {
          const aid = a.getAttribute(SM_ANCHOR_ATTR) || '';
          if (live.has(aid)) { anchorMiss.delete(aid); continue; }
          const miss = (anchorMiss.get(aid) || 0) + 1;
          anchorMiss.set(aid, miss);
          if (miss >= 3) { a.remove(); anchorMiss.delete(aid); }
        }
        // 不再「先全摘再全挂」：那样每 80ms 让所有原行在 display:none 之间来回切一次，
        // 展开态下看着就是一整片闪。改成记 want，最后只摘掉不再需要的。
        const wantRows = new Set();
        // 只有「这一次真的藏了行 / 放出了行」才允许做滚动补偿。
        // 否则流式期间每 80ms 的 apply 都会把 scrollTop 重设一遍，
        // 视口被反复顶走——主人 2026-12-01 报的「漂移」就是这个。
        let foldedChanged = false;
        // 清理上一版留下的污染：**只**针对「内部还套着 flow 行的容器」。
        // 注意宿主的 data-chat-turn 打在每一行上（122 行全带），不能按属性有无判容器，
        // 否则这里会把刚折叠好的行又全放开（2026-12-01 09:23 踩过）。
        for (const box of Array.from(root.querySelectorAll('[data-chat-turn][' + SM_FOLD_ATTR + ']'))) {
          if (!box.querySelector('[data-chat-flow-key]')) continue;
          box.removeAttribute(SM_FOLD_ATTR);
          foldedChanged = true;
        }
        let hit = 0;
        // 按快照里算出的 keys 逐行折叠（照喵记忆的 applyFoldState），
        // 不用 DOM 顺序猜段：段的边界已经由 turn + 起始行决定了。
        // 组内 key 「只增不减」：流式期间宿主的 nodes 还没稳定，同一个 key 会
        // 一会算进这一组、一会算出去（本轮 location 还没写全）。那一行就在
        // display:none 上来回切，高度跟着上下跳——主人 2026-12-01 报的
        // 「一会出现在反思条内，一会出现在条外」就是它。所以这一轮还在跑的时候
        // 只允许往组里加行，等跑完（不再 running）才允许重算/收缩。
        const owned = ownedRef.current;
        for (const id of Array.from(owned.keys())) {
          if (live.has(id)) continue;
          // 组真的没了（节点被压缩/会话变了）才把它占过的行放开；
          // 只要组还在，就绝不摘 FOLDED_ATTR —— 摘了再挂回就是闪。
          const gone = owned.get(id);
          owned.delete(id);
          for (const row of Array.from(root.querySelectorAll('[' + SM_FOLD_ATTR + ']'))) {
            const raw = row.getAttribute('data-chat-flow-key') || '';
            let keys = [raw];
            if (raw.charAt(0) === '[') {
              try { const arr = JSON.parse(raw); if (Array.isArray(arr)) keys = arr.map(String); } catch (_) { /* ignore */ }
            }
            if (keys.some((k) => gone.has(k))) { row.removeAttribute(SM_FOLD_ATTR); foldedChanged = true; }
          }
        }
        for (const g of list) {
          const prevOwned = owned.get(g.id);
          const keySet = new Set(g.keys);
          // 只增不减，且不再看 running：喵记忆的 key 来自 chat.nodes 的 location.turn，
          // 一轮内稳定，所以它敢每轮重算；我们的 collectGroups 依赖宿主还没写全的
          // location，同一个 key 会一会进一会出。粘住就不会来回切。
          if (prevOwned) for (const k of prevOwned) keySet.add(k);
          owned.set(g.id, keySet);
          const rows = [];
          for (const key of keySet) {
            const n = g.nodes && g.nodes[key];
            const r = rowOfKey(root, key, n && n.text);
            if (r) rows.push(r);
          }
          // 合并进来的旧 key 可能排在前面，按 DOM 实际顺序摆，锚点才落在真正第一行。
          if (rows.length > 1) {
            rows.sort((x, y) => ((x.compareDocumentPosition(y) & 4) ? -1 : 1));
          }
          const seed = rowOfKey(root, g.id, g.anchor && g.anchor.text);
          if (seed && rows.indexOf(seed) === -1) rows.unshift(seed);

          // 第三级回退：key 全匹配不上（宿主把流式的「收到执行请求」占位行换成了
          // tool-call 行、key 跟着变，或整行被虚拟滚动卸掉）。
          // ⚠️ 这一级**必须按正文认亲，不能按轮次号取「这一轮的第一行」**：
          // 那第一行是轮首，一藏就把整轮的思考和发言全吞进去 —— 主人 2026-12-01
          // 09:39 问「为什么把思考和发言全部包裹进去」就是踩了这条。喵记忆认的
          // 也是 marker 文本（isMemoryPrompt），不是轮次号。
          // 认不出就干脆不回退，交给下面的滞后期只藏不删（宁可不折，也不吞整轮）。
          if (!rows.length && typeof g.turn === 'number') {
            const marker = g.form === 'dream' ? '▸ 记忆梦境' : '▸ 记忆反思';
            const cand = Array.from(root.querySelectorAll('[data-chat-turn="' + g.turn + '"]'))
              .filter((el) => !el.closest('[data-sm-body]') && !el.querySelector('[data-chat-flow-key]'))
              .find((el) => (el.textContent || '').includes(marker));
            if (cand) rows.push(cand);
          }
          if (!rows.length) {
            // 这一轮的行暂时找不到（虚拟滚动卸载 / 流式期间 key 还没挂上）。
            // 以前这里无条件 remove，于是「组还在、行一时找不到」就把横条删掉，
            // 下一次 apply 又建回来 —— 主人 00:48 报的「还是会闪烁」就是这条路径。
            // 和锚点清理一样给滞后期，连续 3 次真的找不到才删。
            const stale = root.querySelector('[' + SM_ANCHOR_ATTR + '="' + cssEscape(g.id) + '"]');
            if (stale) {
              const miss = (rowMiss.get(g.id) || 0) + 1;
              rowMiss.set(g.id, miss);
              // 不删，只藏：虚拟滚动把这一轮的行卸载了，横条就该跟着不见；
              // 但行回来时还能立刻显示，不用重建（重建就是闪）。
              if (miss >= 3 && stale.style.display !== 'none') stale.style.display = 'none';
            }
            continue;
          }
          rowMiss.delete(g.id);
          const isOpen = open.indexOf(g.id) !== -1;
          // 照喵记忆：原行始终藏起来，展开靠克隆体——不是「展开就把原行放出来」。
          // 否则展开时宿主那些 turn 内工具卡片会把整页撑开，跟折叠条抢戏。
          for (const r of rows) {
            // 只跳过「内部套着别的 flow 行」的容器；普通行自己也可能带 data-chat-turn。
            if (r.querySelector('[data-chat-flow-key]')) continue;
            wantRows.add(r);
            if (r.getAttribute(SM_FOLD_ATTR) !== 'true') { r.setAttribute(SM_FOLD_ATTR, 'true'); foldedChanged = true; }
          }
          const first = rows[0];
          let anchor = null;
          for (const cand of Array.from(root.querySelectorAll('[' + SM_ANCHOR_ATTR + '="' + cssEscape(g.id) + '"]'))) {
            if (cand.closest('[data-sm-body]')) { cand.remove(); continue; } // 历史污染，删掉重建到 body 外
            anchor = cand;
            break;
          }
          if (!anchor) {
            // 落点行必须在展开体外面：body 里的克隆行不是真行，插进去就成了嵌套。
            if (first.closest('[data-sm-body]')) continue;
            anchor = document.createElement('div');
            anchor.setAttribute(SM_ANCHOR_ATTR, g.id);
            if (first.parentElement) first.parentElement.insertBefore(anchor, first);
          }
          // 照喵记忆 ensureAnchor：锚点只在创建那一次落位，之后**永不搬动**。
          // 以前这里每轮都校正位置，组内首行一换（流式时 assistant-step 不断被
          // 新行替代）就把横条搬上搬下——主人 2026-12-01 说的「漂移」就是它。
          if (anchor.style.display === 'none') anchor.style.display = '';
          paintAnchor(anchor, g, isOpen, () => toggle(g.id), rows, g.keys);
          if (!foldDiagTail && g.form !== 'recall') foldDiagTail = ' chain=' + chainOf(first);
          hit += 1;
        }
        // 照喵记忆 applyFoldState：清理按 **key 集合** 判定，不看元素引用。
        // 宿主 React 重渲染会换掉节点实例，按元素判会认不出「这行其实还在组里」，
        // 于是先放开再重新藏——一放一藏就是一次高度跳。
        const allKeys = new Set();
        for (const ks of owned.values()) for (const k of ks) allKeys.add(k);
        for (const row of Array.from(root.querySelectorAll('[' + SM_FOLD_ATTR + ']'))) {
          const raw = row.getAttribute('data-chat-flow-key') || '';
          let keys = [raw];
          if (raw.charAt(0) === '[') {
            try { const arr = JSON.parse(raw); if (Array.isArray(arr)) keys = arr.map(String); } catch (_) { /* ignore */ }
          }
          void keys; // 照喵记忆：折叠属性只加不减。摘掉再挂上 = 行在 display:none 上来回切。
          void allKeys;
        }
        void wantRows;
        // 照喵记忆：隐藏行让容器变矮时滚动区不重算 scrollHeight，用户贴底的话
        // 视口会留在原地、下方留一片空白，看着就是「漂移」。折叠前后各读一次，
        // 变矮且原本贴底（160px 内）就钉回真正底部；不在底部就不动视口。
        const beforeH = scrollBefore;
        const nearBottom = beforeH - root.clientHeight - root.scrollTop <= 160;
        if (foldedChanged && root.scrollHeight < beforeH && nearBottom) root.scrollTop = root.scrollHeight;
        const stamp = Date.now();
        if (stamp - lastBeat > 4000) {
          lastBeat = stamp;
          lastHit = hit;
          beat('fold:apply hit=' + hit + '/' + list.length + ' ' + foldDiag + foldDiagTail);
        }
      };
      let lastBeat = 0;
      let lastHit = 0;
      // 自己改 DOM 也会被 MutationObserver 看见，不加这个闸就是「自己触发自己」的
      // 80ms 死循环：流式输出期间 apply 跑一遍，observer 立刻排队下一遍。
      let applying = false;
      const obsRef = useRef(null);
      const apply = () => {
        applying = true;
        try { applyInner() } catch (err) {
          console.warn('[server-memory] fold failed', err);
          try { document.documentElement.setAttribute('data-sm-err', String(err && err.stack || err).slice(0, 400)); } catch (_) { /* ignore */ }
        }
        try { document.documentElement.setAttribute('data-sm-diag', 'diag=' + foldDiag + ' hit=' + lastHit + ' tail=' + String(foldDiagTail || '').slice(0, 120)); } catch (_) { /* ignore */ }
        // MutationObserver 的回调是微任务，apply 同步结束时会话还没跑，
        // 单靠 applying 标志挡不住——得把自己这轮造成的记录直接丢掉。
        try { if (obsRef.current) obsRef.current.takeRecords(); } catch (_) { /* ignore */ }
        applying = false;
      };
      applyRef.current = apply;
      liveApply = apply;

      useEffect(() => {
        ensureFoldCss();
        beat('fold:mount ' + foldDiag);
        let timer = 0;
        const observer = new MutationObserver(() => {
          if (applying) return;
          window.clearTimeout(timer);
          timer = window.setTimeout(() => { if (applyRef.current) applyRef.current(); }, 80);
        });
        const watch = foldRoot(sentinel.current);
        obsRef.current = observer;
        observer.observe(watch || document.body, { childList: true, subtree: true });
        if (applyRef.current) applyRef.current();
        const late = window.setTimeout(() => { if (applyRef.current) applyRef.current(); }, 1200);
        return () => {
          window.clearTimeout(timer);
          window.clearTimeout(late);
          observer.disconnect();
          for (const a of Array.from(document.querySelectorAll('[' + SM_ANCHOR_ATTR + ']'))) a.remove();
          for (const row of Array.from(document.querySelectorAll('[' + SM_FOLD_ATTR + ']'))) row.removeAttribute(SM_FOLD_ATTR);
        };
      }, []);

      useEffect(() => { if (applyRef.current) applyRef.current(); }, [groups]);

      return h('span', { ref: sentinel, 'data-server-memory-dock': '', style: { display: 'none' } });
    }

    const SELF = 'dsh-server-memory';

    function beat(where, err) {
      try {
        if (typeof fetch !== 'function') return;
        const q = '?w=' + encodeURIComponent(String(where || '').slice(0, 180)) + (err ? '&e=' + encodeURIComponent(String(err).slice(0, 300)) : '');
        fetch('/plugins/server-memory/beat' + q, { cache: 'no-store' }).catch(function () {});
      } catch (_) { /* ignore */ }
    }

    function noteBoot(where, err) {
      try {
        window.__smBoot = where;
        if (err) {
          window.__smBootErr = String((err && err.stack) || err);
          if (typeof console !== 'undefined' && console.error) console.error('[server-memory] ' + where, err);
        }
      } catch { /* ignore */ }
      beat(where, err);
    }

    return {
      inject: ['slots'],
      apply(ctx) {
        noteBoot('apply-start');
        const boot = (owner, spec, Comp) => {
          try {
            ctx.slots.inject(owner, () => ctx.slots.register(spec, Comp));
          } catch (err) {
            noteBoot('register:' + spec.id, err);
          }
        };
        boot('settings.section', {
          name: 'settings.section',
          id: 'server-memory',
          order: 60,
          label: '记忆库',
        }, MemoryPanel);
        boot('conversation.composer.dock', {
          name: 'conversation.composer.dock',
          id: 'server-memory-fold',
          order: 41,
          label: '记忆注入折叠条',
        }, MemoryFoldDock);
        noteBoot('apply-done');
      },
    };
  },
});
