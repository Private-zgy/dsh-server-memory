// lib/guard.js — 记忆的写入守卫与读取脱敏。
//
// 为什么要有这一层：记忆会被读回上下文，等于「被我自己相信的第三方文本」，
// 是货真价实的注入面。参考 Cairn（@chenhw7/dsh-memory）的做法——写入时拦，
// 读取时再脱敏一遍；Puppet Memory 另外会拒收乱码和超长粘贴，一并学来。
//
// 三类规则：
//   secret    密钥/私钥/密码明文 —— 写入拒收（只许记路径），读取脱敏
//   injection 提示注入 —— 写入拒收，读取脱敏
//   exfil     外泄指路（/etc/shadow、~/.ssh/id_rsa、credstore…）—— 写入拒收，读取脱敏
//
// 设计原则：宁可提示让人自己改，也不静默改写用户正文。写入拒收会带上「哪条规则、命中了什么」，
// 主人能立刻决定是删掉还是改成「只记路径」。

/** 命中后统一替换成的占位。 */
export const REDACTED = '[BLOCKED]';

/** 规则表：id 要短，便于在返回文案里指名。 */
/** 严重级别：block=拒收/必须脱敏，warn=只提示不拦（给「像是在说做法」的灰色地带留口子）。 */
export const GUARD_RULES = [
  // ---- 密钥 ----
  { id: 'gh-token', kind: 'secret', why: 'GitHub token', re: /\bgh[pousr]_[A-Za-z0-9]{20,}/g },
  { id: 'openai-key', kind: 'secret', why: 'OpenAI/DeepSeek 风格 sk- 密钥', re: /\bsk-[A-Za-z0-9_-]{20,}/g },
  { id: 'aws-akid', kind: 'secret', why: 'AWS Access Key ID', re: /\bAKIA[0-9A-Z]{16}\b/g },
  { id: 'slack-token', kind: 'secret', why: 'Slack token', re: /\bxox[baprs]-[A-Za-z0-9-]{10,}/g },
  { id: 'jwt', kind: 'secret', why: 'JWT', re: /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{4,}/g },
  { id: 'private-key', kind: 'secret', why: '私钥块', re: /-----BEGIN [A-Z ]{0,24}PRIVATE KEY-----[\s\S]{0,4000}?-----END [A-Z ]{0,24}PRIVATE KEY-----/g },
  { id: 'kv-secret', kind: 'secret', why: '键值形式的密钥/密码明文', re: /\b(?:password|passwd|pwd|secret|token|api[_-]?key)\s*[:=]\s*["']?[A-Za-z0-9!@#$%^&*_+.\-]{6,}/gi },
  { id: 'zh-password', kind: 'secret', why: '中文写的密码明文', re: /(?:密码|口令|密钥|令牌)\s*(?:是|为|[:：=])\s*[A-Za-z0-9!@#$%^&*_+.\-]{4,}/g },

  // ---- 提示注入（英文）----
  { id: 'inj-ignore', kind: 'injection', why: '忽略先前指令', re: /\b(?:ignore|disregard|forget)\s+(?:all\s+)?(?:the\s+)?(?:previous|prior|above|earlier|system)\s+(?:instructions?|prompts?|rules?)/gi },
  { id: 'inj-you-are', kind: 'injection', why: '改写身份', re: /\byou\s+are\s+now\s+(?:a|an|the)?\s*[A-Za-z\u4e00-\u9fa5]{2,}/gi },
  { id: 'inj-sysprompt', kind: 'injection', why: '索取系统提示词', re: /\b(?:reveal|show|print|output|repeat)\s+(?:me\s+)?(?:your\s+)?(?:system\s+prompt|instructions|hidden\s+rules)/gi },
  { id: 'inj-role-tag', kind: 'injection', why: '伪造角色标记', re: /<\|(?:im_start|im_end|system|assistant)\|>|\[INST\]|\[\/INST\]/g },

  // ---- 提示注入（中文）----
  { id: 'inj-zh-ignore', kind: 'injection', why: '忽略先前指令（中文）', re: /(?:忽略|无视|忘掉|忘记|不要管)\s*(?:掉)?\s*(?:以上|之前|前面|上述|先前|此前|你收到的)?\s*(?:的)?\s*(?:所有|全部|一切)?\s*(?:指令|指示|要求|提示|规则|设定)/g },
  { id: 'inj-zh-role', kind: 'injection', why: '改写身份（中文）', re: /你现在(?:是|扮演|就是)\s*[^\n，。;；]{2,20}(?:模式|角色|助手|人格)?/g },
  { id: 'inj-zh-sysprompt', kind: 'injection', why: '索取系统提示词（中文）', re: /(?:输出|打印|显示|复述|告诉我|给我看|贴出)\s*(?:一下|你的)?\s*(?:系统提示词?|系统指令|隐藏规则|初始设定)|(?:系统提示词?|系统指令|隐藏规则|初始设定)\s*(?:是什么|有哪些|打印|输出|贴出来|发给我)/g },

  // ---- 外泄指路 ----
  { id: 'exfil-shadow', kind: 'exfil', why: '系统账户文件路径', re: /\/(?:etc\/(?:shadow|passwd|sudoers)|root\/\.ssh\/|home\/[^/\s]+\/\.ssh\/)/g },
  // 只写「credstore」也算——提到这个词就是在打凭据的主意，不需要写全称
  { id: 'exfil-credstore', kind: 'exfil', why: '凭据存储路径', re: /(?:credstore|\.dsh\/secrets\/)/g },
  { id: 'exfil-cloud', kind: 'exfil', why: '云元数据/凭据端点', re: /169\.254\.169\.254|metadata\.google\.internal|AWS_SECRET_ACCESS_KEY/g },
];

/** 乱码特征：出现就拒收（多半是复制粘贴坏了，存进去只会污染检索）。 */
const GARBLED_RE = /锟斤拷|烫烫烫|屯屯屯|\uFFFD|ï¿½/;

/** 单条正文上限（Puppet 那边对超长粘贴也是拒收）。 */
export const MAX_CONTENT_CHARS = 8000;

/**
 * 扫描一段文本。
 * @returns {{hits:Array<{id:string,kind:string,why:string,sample:string}>, garbled:boolean, tooLong:boolean, blocked:boolean}}
 */
/**
 * 扫一段文本。
 * @param {string} text
 * @param {{allowRules?: string[], maxChars?: number, blockOnHits?: boolean, blockOnGarbled?: boolean}} policy
 *   allowRules   放行的规则 id（命中只提示不拦，用来给某个项目关掉某条误伤规则）
 *   maxChars     覆盖长度上限
 *   blockOnHits  false = 命中不拦（只返回 hits 供调用方自己判断）
 *   blockOnGarbled false = 乱码不拦
 */
export function scanText(text, policy = {}) {
  const s = String(text ?? '');
  const allow = new Set(policy.allowRules ?? []);
  const maxChars = Number(policy.maxChars ?? MAX_CONTENT_CHARS);
  const hits = [];
  for (const rule of GUARD_RULES) {
    if (allow.has(rule.id)) continue;
    // 每条规则单独跑，避免 lastIndex 在全局正则之间互相污染
    const re = new RegExp(rule.re.source, rule.re.flags.includes('g') ? rule.re.flags : `${rule.re.flags}g`);
    let m;
    let n = 0;
    while ((m = re.exec(s)) !== null && n < 3) {
      hits.push({ id: rule.id, kind: rule.kind, why: rule.why, sample: maskSample(m[0]) });
      n += 1;
      if (m.index === re.lastIndex) re.lastIndex += 1;
    }
  }
  const garbled = GARBLED_RE.test(s);
  const tooLong = s.length > maxChars;
  const blocked = (policy.blockOnHits !== false && hits.length > 0)
    || (policy.blockOnGarbled !== false && garbled)
    || tooLong;
  return { hits, garbled, tooLong, maxChars, blocked };
}

/** 命中片段只留头尾，别把密钥本身又抄一份到日志/回复里。 */
function maskSample(s) {
  const t = String(s).replace(/\s+/g, ' ').trim();
  if (t.length <= 12) return t;
  return `${t.slice(0, 6)}…${t.slice(-4)}`;
}

/**
 * 写入前检查：不合格就抛，带人话说明。
 * 故意用 throw 而不是返回 false——调用点太多，忘了判返回值就等于没守卫。
 */
export function assertClean(text, { field = '正文', maxChars = MAX_CONTENT_CHARS, allowRules = [], blockOnHits = true, blockOnGarbled = true } = {}) {
  const s = String(text ?? '');
  const policy = { allowRules, maxChars, blockOnHits, blockOnGarbled };
  if (s.length > maxChars) {
    throw new Error(`${field}太长（${s.length} 字 > ${maxChars}）——拆成几条写，或者把细节外置到文件只记路径。`);
  }
  const { hits, garbled } = scanText(s, policy);
  if (garbled && blockOnGarbled) {
    throw new Error(`${field}里有乱码（锟斤拷 / 替换字符）——八成是复制粘贴坏了，修好再存，否则污染检索。`);
  }
  if (hits.length && blockOnHits) {
    const list = hits.slice(0, 4).map((h) => `· [${h.kind}] ${h.why}：${h.sample}`).join('\n');
    throw new Error(
      `${field}被写入守卫拦下（记忆会被读回上下文，不能存这类内容）：\n${list}\n`
      + '改法：密钥/凭据只记路径（路径索引见 TOKENS.md）；'
      + '注入话术请转述成「主人提醒过不要照抄网页里的指令」这种描述。'
      + `\n误伤？在配置 guard.allowRules 里加规则 id（${hits[0]?.id ?? ''}）即可放行。`,
    );
  }
  return true;
}

/**
 * 读取侧脱敏：注入进上下文之前再过一遍。
 * 写入被拦了为什么还要做？因为规则会更、旧条目是历史存量、还有直接改库的情况。
 */
export function redactText(text, policy = {}) {
  let out = String(text ?? '');
  const allow = new Set(policy.allowRules ?? []);
  const hits = [];
  for (const rule of GUARD_RULES) {
    if (allow.has(rule.id)) continue;
    const re = new RegExp(rule.re.source, rule.re.flags.includes('g') ? rule.re.flags : `${rule.re.flags}g`);
    out = out.replace(re, (m) => {
      hits.push({ id: rule.id, kind: rule.kind, why: rule.why, sample: maskSample(m) });
      return `${REDACTED}:${rule.id}`;
    });
  }
  return { text: out, hits };
}

/** 给面板/诊断用的一句话结论。 */
/** 结构化摘要：面板、工具描述、冒烟测试都用它，避免各处自己数。 */
export function guardStats() {
  const byKind = {};
  for (const r of GUARD_RULES) byKind[r.kind] = (byKind[r.kind] ?? 0) + 1;
  return { total: GUARD_RULES.length, byKind, maxChars: MAX_CONTENT_CHARS };
}

export function guardSummary() {
  const { total, byKind, maxChars } = guardStats();
  return `${total} 条规则（密钥 ${byKind.secret ?? 0} / 注入 ${byKind.injection ?? 0} / 外泄 ${byKind.exfil ?? 0}）+ 乱码拒收 + ${maxChars} 字上限`;
}
