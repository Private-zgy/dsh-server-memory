// 自动反思：meow 那个 `[meow-memory-reflect]` 是它自己的定时器往会话里塞一条任务书。
// 我们补一个更轻的版本：隔 N 小时，在该会话下一轮里塞三行提示，提醒「该写就写、该改就改」，
// 而不是给一大段问卷——问卷只会让我抄一遍格式，不会真想起什么。
//
// 为什么不放在 dream 里：dream 是纯机械整理（合并/标 stale），它不知道「刚才主人纠了我一句」。
// 反思要发生在对话里，才有那点上下文。
import { existsSync, readFileSync, writeFileSync, openSync, fsyncSync, closeSync, renameSync, mkdirSync } from 'node:fs';
import { join, dirname } from 'node:path';

export const REFLECT_FORM = 'reflect';
export const STATE_NAME = 'server-memory.state.json';

export function statePathOf(cfg) {
  return join(cfg.dshHome || process.env.DSH_HOME || '.dsh', STATE_NAME);
}

export function readState(path) {
  try {
    if (!existsSync(path)) return {};
    return JSON.parse(readFileSync(path, 'utf8')) || {};
  } catch { return {}; }
}

export function writeState(path, next, now = Date.now()) {
  const tmp = `${path}.tmp-${process.pid}-${now}`;
  try {
    mkdirSync(dirname(path), { recursive: true });
    const fd = openSync(tmp, 'w', 0o600);
    try { writeFileSync(fd, `${JSON.stringify(next, null, 2)}\n`, 'utf8'); fsyncSync(fd); } finally { closeSync(fd); }
    renameSync(tmp, path);
    return true;
  } catch { return false; }
}

/** 消息里还有没有一条本插件的反思提示（被压缩折叠掉就会没有 → 该补）。 */
export function hasReflect(messages) {
  // 两种形态都算「已经反思过」：旧的时间触发（reflect）与模型判断的任务书（reflect-task）。
  return (messages ?? []).some((m) => m?.source?.kind === 'server-memory'
    && (m?.source?.form === REFLECT_FORM || m?.source?.form === REFLECT_TASK_FORM));
}

export function reflectMessage(text, make) {
  const content = [{ type: 'text', text }];
  if (typeof make === 'function') {
    return make({ content, source: { kind: 'server-memory', form: REFLECT_FORM, changes: [] } });
  }
  return { role: 'user', content, source: { kind: 'server-memory', form: REFLECT_FORM, changes: [] } };
}

/**
 * 三行就够：什么时候、看什么、用什么写。
 * pending 是 dream 报上来的候选数（还没进常驻的），顺带提一句，省得我另开一轮查。
 */
export function buildReflectText({ hours, total, levels, lastDream, pending = 0, forced = false, why = '' }) {
  const since = forced ? '手动触发' : (why ? `模型判断：${why}` : (hours >= 1 ? `距上次 ${Math.round(hours)} 小时` : (hours > 0 ? `距上次 ${Math.round(hours * 60)} 分钟` : '首次')));
  const dist = Object.entries(levels || {}).map(([k, v]) => `${k} ${v}`).join(' / ');
  const lines = [
    `▸ 记忆反思任务进行中…（${since}）`,
    '把这一段的记忆补齐，别等被问：① 新事实/配置变更 → mem_remember（fact）　② 被主人纠正 → lesson 带 corrected　③ 新偏好 → user / rules　④ 做完了的待办 → 标 stale',
    `库：active ${total} 条（${dist}）${lastDream ? `　上次整理：${lastDream}` : ''}${pending ? `　常驻候选 ${pending} 条待 mem_resident_sync` : ''}`,
  ];
  return lines.join('\n');
}

// ---------------------------------------------------------------- 每轮结束的模型判断
// 主人的要求（m01285）：「每轮结束由模型判断是否需要记忆反思，而不是按时间」。
// 所以 turn-stopping 时问一次模型：这一段对话有没有值得落库的东西？它答 YES 才排反思 turn。
// 问的代价极小（几十 token、只让它吐一行），比每 6 小时盲目提醒一次准得多。

export const JUDGE_SYSTEM = [
  '判断刚结束的一段对话里有没有值得跨会话长期记住的东西。',
  'YES：新事实/配置变更、主人的偏好或纠正、踩坑与解法、决策理由、主人原话要求、完成或废弃的待办。',
  'NO：纯执行过程与命令输出、临时状态、一条命令能查到的、闲聊、只涉及密码私钥（只记路径）。',
  '只输出一行：YES|该记什么（≤30 字） 或 NO',
].join('\n');

// 判断只喂尾部 1200 字：刚干完的活全在尾部，头部是早就结束的铺垫。
// 省下来的都是真金白银（每轮一次判断，3000→1200 字约省 1k token/轮）。
export function judgeMessages(turnText) {
  return [{ role: 'user', content: [{ type: 'text', text: `这一段对话（截断）：\n\n${String(turnText ?? '').slice(-1200)}` }] }];
}

export function parseVerdict(text) {
  const raw = String(text ?? '').trim();
  const m = /^\s*(YES|NO)\b\s*[|｜:：-]?\s*([\s\S]*)$/i.exec(raw);
  if (!m) return { need: false, why: '', raw };
  const need = m[1].toUpperCase() === 'YES';
  const why = String(m[2] ?? '').replace(/\s+/g, ' ').trim().slice(0, 60);
  return { need, why, raw };
}

/** 反思任务书（作为独立 followup turn 发给模型）：告诉它现在就去写，不要只回答「好」。 */
export function buildReflectTaskText({ total = 0, levels = {}, lastDream = '', pending = 0, why = '', forced = false, projects = [], mode = 'full', trigger = '' }) {
  const dist = Object.entries(levels || {}).map(([k, v]) => `${k} ${v}`).join(' / ');
  const projList = (projects || []).length ? projects.join(' / ') : '（还没有项目条目）';
  // trigger 由调用方给（阈值触发 / 模型判断），没给才退回旧文案 —— 别再出现
  // 「阈值触发」的轮次却写着「模型判断：」这种自相矛盾的正文。
  const since = forced ? '手动触发' : (trigger || (why ? `模型判断：${why}` : '距上次反思有一阵了'));
  // 查漏版：本轮自己已经写过记忆，完整问卷只会让你把写过的再写一遍。
  // 只问「还漏了什么」，900 字 → 260 字。
  if (mode === 'check') {
    return [
      '▸ 记忆反思任务 · 查漏（插件投递，不是主人说的话）',
      '本轮你已经写过记忆，现在只补漏，别重复写已经写过的：',
      '1. 还漏了什么事实 / 纠正 / 偏好 / 决策理由 → mem_remember；',
      '2. 有哪条旧记忆被这轮否掉或改主意 → mem_update，错的标 archived；',
      '3. 这轮完成或废掉的 todo/topic → 标 stale。',
      '**只凭当前上下文判断，不要调 mem_recall / mem_search / mem_project 去翻库**——',
      '翻库要好几步工具，是查漏轮变慢的主因；确实要改某条旧记忆就直接 mem_update。',
      '没有就回「无需记忆」，不要调用任何工具。',
      `—— 库：active ${total} 条（${dist || '空'}）；触发：${since}`,
    ].join('\n');
  }
  return [
    '▸ 记忆反思任务（插件投递，不是主人说的话）',
    '请回顾你的聊天历史。',
    '',
    '【一】从上次【记忆反思任务】，到现在，中间这么多轮次里，有值得跨会话记住的新记忆吗？使用 mem_remember 添加新记忆条目。',
    `1. 当前记忆库中已有的 project：${projList}。你认为是否有新的 project 需要添加？ → 请添加新 project 的记忆。`,
    '2. 是否存在被用户纠正？被用户表扬？是否踩了什么坑，最后又是如何解决的？你要将这些存入 lesson 记忆。',
    '- 犯的错误要记，自己的优秀表现也要记，踩的坑要记，最后如何聪明的解决了问题也要记。',
    '- 如果是用户纠正的内容，需保留 corrected 标记；',
    '3. 如存在以下情况，你可以酌情添加记忆条目：',
    '- 用户是否提出了交流/工作/代码偏好 → 全局偏好记录进 user；项目特定偏好进 project。',
    '- 用户是否提出了某些设计原则/行为准则？ → 记录进 rules。',
    '- 有没有用户介绍项目设计思路、框架、决策理由时说的话？ → 保留用户原话，记录进正确的层级。',
    '- 有没有重要的事实、结论或决定？',
    '',
    '【二】回看上下文中注入的所有记忆，结合你的最新进展，请你判断，是否有需要更新的记忆？',
    '1. 是否有哪条记忆，你现在非常确定它的信息已经过时了（比如被主人亲口否定或改变主意）？ → 用 mem_update 改掉，别放着不管。',
    '2. 你是否发现有哪条记忆信息是错的，甚至误导了你？ → 更新为正确信息，或者标 archived（视为 delete）；',
    '3. 是否有哪些 todo 或 topic 已被完成？ → 标 stale（视为 done）；',
    '4. 你是否发现有哪条记忆注入时机非常不合理、和当前任务一点关系也没有？ → 这是因为关键词不准，更新它的关键词；',
    '',
    '【三】写记忆时的通用要求',
    '1. 层级别放错：soul 身份底色 / user 主人画像与偏好 / project 某项目档案（overview·structure·decisions·quotes·ops·todo）/ fact 现在的事实（端口路径配置值）/ lesson 踩过的坑与纠正（corrected=true）/ topic 来龙去脉与决策理由 / rules 行为准则。',
    '2. 关键词拟 8–13 个：反向想「主人提到哪些词时，我希望这条被召回」；优先核心实体、语义中心、专有名词，别只堆项目名。',
    '3. 如果你认为没有什么重要信息，不需要添加和更新记忆，直接回复「无需记忆」即可，不要调用任何工具。',
    '',
    '一轮可调用多个工具，请你尽量在一次输出中完成本任务所有的工具调用。',
    '',
    `—— 库：active ${total} 条（${dist || '空'}）${lastDream ? `；上次整理：${lastDream}` : ''}；这次触发：${since}`,
  ].join('\n');
}

export const REFLECT_TASK_FORM = 'reflect-task';

export function reflectTaskMessage(text, make) {
  const content = [{ type: 'text', text }];
  if (typeof make === 'function') {
    return make({ content, source: { kind: 'server-memory', form: REFLECT_TASK_FORM, changes: [] } });
  }
  return { role: 'user', content, source: { kind: 'server-memory', form: REFLECT_TASK_FORM, changes: [] } };
}

/** 本会话这一轮扫出来的东西：文本、工具步数、最后一个工具名、有没有本插件自己发的消息。 */
const WRITE_MEMORY_RE = /^(mem_remember|mem_write|mem_update|mem_forget|mem_resident_sync)$/;

export function scanTurnEvents(events) {
  let start = 0;
  for (let i = events.length - 1; i >= 0; i -= 1) {
    if (events[i]?.type === 'turn/start') { start = i; break; }
  }
  if (start === 0) {
    // 有的会话流里没有 turn/start（web 端就可能没有），
    // 那就退到「最后一条真正的用户消息」，否则会把整段历史都算进本轮。
    for (let i = events.length - 1; i >= 0; i -= 1) {
      const e = events[i];
      if (e?.type !== 'user/message') continue;
      if (e.data?.source?.kind === 'server-memory') continue;
      start = i;
      break;
    }
  }
  let toolSteps = 0;
  let lastTool = '';
  let sawOurs = false;
  let wroteMemory = false;
  const texts = [];
  for (let i = start; i < events.length; i += 1) {
    const e = events[i];
    if (e?.type === 'user/message') {
      const src = e.data?.source;
      const body = (e.data?.content ?? []).filter((b) => b?.type === 'text' && typeof b.text === 'string').map((b) => b.text).join(' ');
      // 只认「反思任务」本身：召回命中与首轮快照也是我们注入的，
      // 但它们在每一轮都会出现，把 sawOurs 恒置真会让判断永远不触发。
      if (src?.kind === 'server-memory') {
        const form = String(src?.form ?? '');
        if (form === 'reflect' || form === 'reflect-task') sawOurs = true;
        continue;
      }
      if (body) texts.push(body);
    } else if (e?.type === 'tool/call' || e?.type === 'tool/ptc-dispatch') {
      // 宿主把工具分发记成独立事件；assistant/message 里不一定带 tool-call 块
      toolSteps += 1;
      lastTool = String(e.data?.name ?? e.data?.tool?.name ?? '');
      if (WRITE_MEMORY_RE.test(lastTool)) wroteMemory = true;
    } else if (e?.type === 'assistant/message') {
      for (const b of e.data?.message?.content ?? []) {
        if (b?.type === 'tool-call') {
          toolSteps += 1;
          lastTool = String(b.name ?? '');
          if (WRITE_MEMORY_RE.test(lastTool)) wroteMemory = true;
        } else if (b?.type === 'text' && b.text) texts.push(b.text);
      }
    }
  }
  return { text: texts.join('\n').slice(-3000), toolSteps, lastTool, sawOurs, wroteMemory };
}
