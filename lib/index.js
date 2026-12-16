// dsh-session-find — 按会话 ID 一键解析对话流
// 命令：/find <会话ID>            → 卡片式返回该会话的 user/assistant 消息流
// 工具：session_find               → AI 可自调；带 sessionId 读对话流，不带则列最近会话
// 数据链路：宿主 sessionQuery 服务（@deepseek-ai/dsh-session-query 公开契约）
//   readSession(id) → { session: header, inheritedEventCount, events[] }
//   listSessions()  → [{ header, live, persisted, formatStatus? }]
//   readTitleSnapshots(ids) → 每条 { status, value: { header, title? } }
// 事件取值（v4 JSONL 实测结构）：
//   user/message      → data.content[] 的 text 块；data.source.kind 标注来源
//   assistant/message → data.message.content[]（旧事件回落 data.stream[] 的 *-chunks.texts）
//   tool/call         → data.name + data.arguments
//   session/title     → data.title（取最后一条为当前标题）
// 只读零写入；不触碰会话文件与锁。

export const name = '@jipika/dsh-session-find';
export const inject = ['sessionQuery', 'commands', 'tools'];

const DEFAULTS = {
  listLimit: 15,
  maxMessages: 60,
  maxChars: 400,
};
const COMMAND_CAPS = { listLimit: 5, maxMessages: 40, maxChars: 500 };

const pad2 = (n) => String(n).padStart(2, '0');

function isSafeSessionId(id) {
  return (
    typeof id === 'string' &&
    id.length > 0 &&
    id.length <= 256 &&
    id !== '.' &&
    id !== '..' &&
    !id.includes('/') &&
    !id.includes('\\') &&
    !id.includes('\0')
  );
}

function fmtDate(ms) {
  if (!Number.isFinite(ms) || ms <= 0) return '?';
  const d = new Date(ms);
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
}

function fmtClock(ms) {
  if (!Number.isFinite(ms) || ms <= 0) return '--:--';
  const d = new Date(ms);
  return `${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
}

function clampInt(v, min, max, fallback) {
  const n = Number.parseInt(v, 10);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

/** 从 content 块数组提取文本；includeReasoning 时把 reasoning 以 [Thinking] 内联。 */
function blocksText(blocks, opts) {
  if (!Array.isArray(blocks)) return '';
  const parts = [];
  for (const b of blocks) {
    if (!b || typeof b !== 'object') continue;
    if (b.type === 'text' && typeof b.text === 'string') parts.push(b.text);
    else if (b.type === 'reasoning' && typeof b.text === 'string') {
      if (opts.includeReasoning) parts.push(`[Thinking] ${b.text}`);
    }
  }
  return parts.join('\n');
}

/** 旧 assistant/message 回落：data.stream[] 的 *-chunks.texts 直接 join。 */
function streamText(stream, opts) {
  if (!Array.isArray(stream)) return '';
  const parts = [];
  for (const s of stream) {
    if (!s || typeof s !== 'object' || !Array.isArray(s.texts)) continue;
    const t = String(s.type || '');
    if (t.startsWith('reasoning')) {
      if (opts.includeReasoning) parts.push(`[Thinking] ${s.texts.join('')}`);
    } else if (t === '' || t.startsWith('text')) {
      parts.push(s.texts.join(''));
    }
  }
  return parts.join('\n');
}

function assistantText(data, opts) {
  const m = data?.message;
  if (m && typeof m === 'object' && Array.isArray(m.content)) return blocksText(m.content, opts);
  if (Array.isArray(data?.stream)) return streamText(data.stream, opts);
  return '';
}

function sliceText(text, cap) {
  if (typeof text !== 'string' || text.length <= cap) return text;
  return `${text.slice(0, cap)} …(+${text.length - cap} 字)`;
}

/** 循环因 cap 停下时，其起点之后是否还有可显示的消息事件。 */
function remainingCount(list, opts) {
  return Math.max(0, list.length - opts.maxMessages);
}

/**
 * 遍历事件流产出对话行。返回 { title, lines, shown, total, truncated, injections }。
 * 注入型 user/message（source.kind !== 'user'）默认不展开，只计数。
 */
function buildTranscript(events, opts) {
  let title = null;
  const lines = [];
  let shown = 0;
  let injections = 0;
  const list = Array.isArray(events) ? events : [];
  for (const ev of list) {
    if (ev?.type === 'session/title' && typeof ev?.data?.title === 'string') title = ev.data.title;
  }
  for (const ev of list) {
    if (shown >= opts.maxMessages) break;
    const data = ev?.data;
    if (!data || typeof data !== 'object') continue;
    const clock = fmtClock(ev?.time);
    if (ev.type === 'user/message') {
      const kind = typeof data.source?.kind === 'string' ? data.source.kind : 'user';
      if (kind !== 'user') {
        injections += 1;
        if (opts.includeInjections) {
          lines.push(`[${clock}] 注入(${kind}):\n${sliceText(blocksText(data.content, opts), Math.min(opts.maxChars, 200))}`);
          shown += 1;
        }
        continue;
      }
      const text = blocksText(data.content, opts);
      if (!text) continue;
      lines.push(`[${clock}] 用户:\n${sliceText(text, opts.maxChars)}`);
      shown += 1;
    } else if (ev.type === 'assistant/message') {
      const text = assistantText(data, opts);
      if (!text) continue;
      lines.push(`[${clock}] 助手:\n${sliceText(text, opts.maxChars)}`);
      shown += 1;
    } else if (ev.type === 'tool/call' && opts.includeTools) {
      const toolName = typeof data.name === 'string' ? data.name : '?';
      const args = typeof data.arguments === 'string' ? data.arguments : JSON.stringify(data.arguments ?? '');
      lines.push(`[${clock}] 工具:\n${sliceText(`[${toolName}] ${args}`, Math.min(opts.maxChars, 300))}`);
      shown += 1;
    }
  }
  const hasMore = list.slice(list.length - remainingCount(list, opts)).length > 0;
  return {
    title,
    lines,
    shown,
    total: list.length,
    truncated: shown >= opts.maxMessages && hasMore,
    injections,
  };
}

function headerBlock(header, title, events) {
  const rows = [
    `会话 ${header?.id ?? '?'}`,
    title ? `标题：${title}` : null,
    `创建：${fmtDate(header?.createdAt)}${header?.cwd ? ` · cwd ${header.cwd}` : ''}`,
    `${header?.origin === 'subagent' ? '子代理会话 · ' : ''}共 ${Array.isArray(events) ? events.length : 0} 个事件`,
  ].filter(Boolean);
  return rows.join('\n');
}

/** 列最近会话（倒序、滤掉子代理），标题尽量折叠。 */
async function listSessions(q, limit) {
  const records = await q.listSessions();
  const rows = (Array.isArray(records) ? records : [])
    .filter((r) => r?.header && isSafeSessionId(r.header.id))
    .filter((r) => r.header.origin !== 'subagent')
    .sort((a, b) => (b.header.createdAt || 0) - (a.header.createdAt || 0));
  const top = rows.slice(0, limit);
  const titles = new Map();
  try {
    const snaps = await q.readTitleSnapshots(top.map((r) => r.header.id));
    (Array.isArray(snaps) ? snaps : []).forEach((s, i) => {
      const row = top[i];
      if (!row) return;
      const t = s?.status === 'fulfilled' ? s?.value?.title : undefined;
      const name = typeof t?.title === 'string' ? t.title : typeof t === 'string' ? t : undefined;
      if (name) titles.set(row.header.id, name);
    });
  } catch {
    // 标题折叠失败不阻塞列表
  }
  return { rows, top, titles, omitted: Math.max(0, rows.length - top.length) };
}

function renderList({ top, titles, omitted, limit }) {
  if (top.length === 0) return '没有找到任何会话。';
  const lines = top.map((r, i) => {
    const h = r.header;
    const title = titles.get(h.id) ?? '（无标题）';
    const flags = [r.live ? 'live' : null, r.persisted ? null : '未落盘'].filter(Boolean).join('/');
    return `${i + 1}. ${title}\n   ${h.id}\n   ${fmtDate(h.createdAt)}${h.cwd ? ` · ${h.cwd}` : ''}${flags ? ` · ${flags}` : ''}`;
  });
  const foot = omitted > 0 ? `\n（另有 ${omitted} 条更早的会话未列出）` : '';
  return `最近的会话（${top.length}/${limit} 条，按创建时间倒序）：\n${lines.join('\n')}${foot}\n用 sessionId 参数读取其中某个会话的完整对话流。`;
}

/** 读一个会话并渲染对话流。 */
async function readOne(q, rawId, opts) {
  const id = String(rawId).trim();
  if (!isSafeSessionId(id)) return { error: `不是合法的会话 ID：${JSON.stringify(String(rawId).slice(0, 60))}` };
  let snap;
  try {
    snap = await q.readSession(id);
  } catch (e) {
    const msg = String((e && e.message) || e);
    return { error: `会话 ${id} 读取失败：${msg}` };
  }
  if (!snap || !Array.isArray(snap.events)) return { error: `会话 ${id} 内容为空或不可读` };
  const t = buildTranscript(snap.events, opts);
  const head = headerBlock(snap.session, t.title, snap.events);
  const body = t.lines.length > 0 ? t.lines.join('\n\n') : '（没有可显示的对话消息）';
  const notes = [];
  if (t.truncated) notes.push(`已截断至 ${opts.maxMessages} 条消息（可调大 maxMessages）`);
  if (t.injections > 0 && !opts.includeInjections) notes.push(`另有 ${t.injections} 条系统注入消息未展开（includeInjections 开启可见）`);
  return { text: `${head}\n\n${body}${notes.length ? `\n\n（${notes.join('；')}）` : ''}` };
}

function normalizeOpts(args) {
  return {
    listLimit: clampInt(args?.limit, 1, 50, DEFAULTS.listLimit),
    maxMessages: clampInt(args?.maxMessages, 1, 400, DEFAULTS.maxMessages),
    maxChars: clampInt(args?.maxChars, 50, 8000, DEFAULTS.maxChars),
    includeTools: args?.includeTools === true,
    includeReasoning: args?.includeReasoning === true,
    includeInjections: args?.includeInjections === true,
  };
}

async function toolBody(ctx, args) {
  const q = ctx.sessionQuery;
  if (!q || typeof q.readSession !== 'function') {
    return { text: 'session_find 不可用：宿主没有 sessionQuery 服务。' };
  }
  const opts = normalizeOpts(args);
  const wantsList = args?.list === true || typeof args?.sessionId !== 'string' || args.sessionId.trim() === '';
  try {
    if (wantsList) {
      const listing = await listSessions(q, opts.listLimit);
      return { text: renderList({ ...listing, limit: opts.listLimit }) };
    }
    const out = await readOne(q, args.sessionId, opts);
    return out.error ? { text: `session_find：${out.error}` } : { text: out.text };
  } catch (e) {
    return { text: `session_find 执行失败：${String((e && e.message) || e)}` };
  }
}

function registerTool(ctx) {
  return ctx.tools.register({
    name: 'session_find',
    description:
      '按会话 ID 读取 DeepSeek Harness 的完整对话流（user/assistant 消息按时间排列）；不带 sessionId 时列出最近的会话（标题+ID+时间）供挑选。在别的会话里拿到过会话 ID（如「去会话 xxx 看结论」）时直接用它展开，无需切换会话。只读。',
    parameters: {
      type: 'object',
      properties: {
        sessionId: { type: 'string', description: '会话 ID；省略或配合 list=true 则列出最近会话' },
        list: { type: 'boolean', description: 'true = 强制列会话列表而不读内容' },
        limit: { type: 'integer', description: '列会话条数（默认 15，上限 50）' },
        maxMessages: { type: 'integer', description: '最多返回多少条消息（默认 60，上限 400）' },
        maxChars: { type: 'integer', description: '每条消息最多多少字符（默认 400，上限 8000）' },
        includeTools: { type: 'boolean', description: '包含 tool/call 行（默认不包含）' },
        includeReasoning: { type: 'boolean', description: '包含 reasoning（[Thinking] 前缀，默认不包含）' },
        includeInjections: { type: 'boolean', description: '展开系统注入消息（默认只计数不展开）' },
      },
      required: [],
      additionalProperties: false,
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: { text: { type: 'string' } },
        required: ['text'],
      },
      render: (_args, value) => [{ type: 'text', text: value.text }],
    },
    async execute(args) {
      return toolBody(ctx, args);
    },
  });
}

function registerCommand(ctx) {
  return ctx.commands.register({
    name: 'find',
    description: '按会话 ID 解析对话流：/find <会话ID>；不带参数列出最近会话',
    input: { hint: '<会话ID>' },
    handler: async ({ rawInput }) => {
      const q = ctx.sessionQuery;
      if (!q || typeof q.readSession !== 'function') {
        return { kind: 'error', text: '/find 不可用：宿主没有 sessionQuery 服务。' };
      }
      const input = String(rawInput || '').trim();
      if (input === '') {
        try {
          const listing = await listSessions(q, COMMAND_CAPS.listLimit);
          return { kind: 'success', text: `${renderList({ ...listing, limit: COMMAND_CAPS.listLimit })}\n用法：/find <会话ID>` };
        } catch (e) {
          return { kind: 'error', text: `/find 列会话失败：${String((e && e.message) || e)}` };
        }
      }
      if (!isSafeSessionId(input)) {
        return { kind: 'error', text: `/find：不是合法的会话 ID（不允许 / \\ 空格路径等）：${input.slice(0, 60)}` };
      }
      const out = await readOne(q, input, {
        ...normalizeOpts(null),
        maxMessages: COMMAND_CAPS.maxMessages,
        maxChars: COMMAND_CAPS.maxChars,
      });
      if (out.error) return { kind: 'error', text: `/find：${out.error}` };
      return { kind: 'success', text: out.text };
    },
  });
}

export function apply(ctx) {
  const d1 = ctx.effect(() => registerCommand(ctx), 'dsh-session-find: /find command');
  const d2 = ctx.effect(() => registerTool(ctx), 'dsh-session-find: session_find tool');
  if (typeof d1 === 'function' || typeof d2 === 'function') {
    ctx.effect(() => () => {
      if (typeof d1 === 'function') d1();
      if (typeof d2 === 'function') d2();
    }, 'dsh-session-find: dispose');
  }
  console.log('[dsh-session-find] /find command + session_find tool registered');
}

// ── 测试出口（宿主只读 name/inject/apply，多导出不影响加载） ──
export const __internals = {
  isSafeSessionId,
  blocksText,
  streamText,
  assistantText,
  buildTranscript,
  headerBlock,
  listSessions,
  renderList,
  readOne,
  normalizeOpts,
  sliceText,
  fmtDate,
  DEFAULTS,
  COMMAND_CAPS,
};
