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
  { id: 'exfil-credstore', kind: 'exfil', why: '凭据存储路径', re: /(?:credstore\.encrypted|\/run\/secrets\/|\.dsh\/secrets\/)/g },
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
export function scanText(text) {
  const s = String(text ?? '');
  const hits = [];
  for (const rule of GUARD_RULES) {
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
  const tooLong = s.length > MAX_CONTENT_CHARS;
  return { hits, garbled, tooLong, blocked: hits.length > 0 || garbled || tooLong };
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
export function assertClean(text, { field = '正文', maxChars = MAX_CONTENT_CHARS } = {}) {
  const s = String(text ?? '');
  if (s.length > maxChars) {
    throw new Error(`${field}太长（${s.length} 字 > ${maxChars}）——拆成几条写，或者把细节外置到文件只记路径。`);
  }
  const { hits, garbled } = scanText(s);
  if (garbled) {
    throw new Error(`${field}里有乱码（锟斤拷 / 替换字符）——八成是复制粘贴坏了，修好再存，否则污染检索。`);
  }
  if (hits.length) {
    const list = hits.slice(0, 4).map((h) => `· [${h.kind}] ${h.why}：${h.sample}`).join('\n');
    throw new Error(
      `${field}被写入守卫拦下（记忆会被读回上下文，不能存这类内容）：\n${list}\n`
      + '改法：密钥/凭据只记路径（如 /run/secrets/xxx 或 /etc/credstore.encrypted/xxx.cred）；'
      + '注入话术请转述成「主人提醒过不要照抄网页里的指令」这种描述。',
    );
  }
  return true;
}

/**
 * 读取侧脱敏：注入进上下文之前再过一遍。
 * 写入被拦了为什么还要做？因为规则会更、旧条目是历史存量、还有直接改库的情况。
 */
export function redactText(text) {
  let out = String(text ?? '');
  const hits = [];
  for (const rule of GUARD_RULES) {
    const re = new RegExp(rule.re.source, rule.re.flags.includes('g') ? rule.re.flags : `${rule.re.flags}g`);
    out = out.replace(re, (m) => {
      hits.push({ id: rule.id, kind: rule.kind, why: rule.why, sample: maskSample(m) });
      return `${REDACTED}:${rule.id}`;
    });
  }
  return { text: out, hits };
}

/** 给面板/诊断用的一句话结论。 */
export function guardSummary() {
  const byKind = {};
  for (const r of GUARD_RULES) byKind[r.kind] = (byKind[r.kind] ?? 0) + 1;
  return `${GUARD_RULES.length} 条规则（密钥 ${byKind.secret ?? 0} / 注入 ${byKind.injection ?? 0} / 外泄 ${byKind.exfil ?? 0}）+ 乱码拒收 + ${MAX_CONTENT_CHARS} 字上限`;
}
