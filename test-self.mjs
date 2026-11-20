// dsh-session-find 自测：纯函数级验证（不依赖宿主服务）。
// 跑法：node test-self.mjs
import assert from 'node:assert/strict';
import { __internals } from './lib/index.js';

const {
  isSafeSessionId,
  blocksText,
  streamText,
  assistantText,
  buildTranscript,
  renderList,
  readOne,
  normalizeOpts,
  sliceText,
  DEFAULTS,
} = __internals;

let passed = 0;
function ok(label, fn) {
  try {
    fn();
    passed += 1;
    console.log(`  ok  ${label}`);
  } catch (e) {
    console.error(`FAIL  ${label}\n      ${e.message}`);
    process.exitCode = 1;
  }
}

// ── isSafeSessionId ──
ok('isSafeSessionId 拒绝路径字符与空值', () => {
  assert.equal(isSafeSessionId('session-abc123'), true);
  assert.equal(isSafeSessionId(''), false);
  assert.equal(isSafeSessionId('../etc'), false);
  assert.equal(isSafeSessionId('a/b'), false);
  assert.equal(isSafeSessionId('a\\b'), false);
  assert.equal(isSafeSessionId('a\0b'), false);
  assert.equal(isSafeSessionId('.'), false);
  assert.equal(isSafeSessionId('..'), false);
  assert.equal(isSafeSessionId('x'.repeat(257)), false);
  assert.equal(isSafeSessionId(123), false);
});

// ── blocksText ──
ok('blocksText 提取 text 块、按开关带 reasoning', () => {
  const blocks = [
    { type: 'text', text: '答案 A' },
    { type: 'reasoning', text: '推理过程' },
    { type: 'image' },
    null,
  ];
  assert.equal(blocksText(blocks, { includeReasoning: false }), '答案 A');
  assert.equal(blocksText(blocks, { includeReasoning: true }), '答案 A\n[Thinking] 推理过程');
});

// ── streamText / assistantText ──
ok('streamText 从 *-chunks.texts 还原文本', () => {
  const stream = [
    { type: 'reasoning-chunks', texts: ['想', '一下'], dt: [0, 5] },
    { type: 'text-chunks', texts: ['你', '好'] },
  ];
  assert.equal(streamText(stream, { includeReasoning: true }), '[Thinking] 想一下\n你好');
  assert.equal(streamText(stream, { includeReasoning: false }), '你好');
});

ok('assistantText 优先 message.content，回落 data.stream', () => {
  const modern = { message: { content: [{ type: 'text', text: '新版' }] }, stream: [{ type: 'text-chunks', texts: ['旧'] }] };
  assert.equal(assistantText(modern, {}), '新版');
  const legacy = { stream: [{ type: 'text-chunks', texts: ['旧版'] }] };
  assert.equal(assistantText(legacy, {}), '旧版');
  assert.equal(assistantText({}, {}), '');
});

// ── buildTranscript ──
ok('buildTranscript 输出对话行、标题取最后一条、注入只计数', () => {
  const at = (h, m) => new Date(2026, 9, 23, h, m).getTime();
  const events = [
    { type: 'session/title', time: 1, data: { title: '第一版' } },
    { type: 'user/message', time: at(10, 1), data: { content: [{ type: 'text', text: '你好' }], source: { kind: 'user', rpcId: 'r1' } } },
    { type: 'user/message', time: at(10, 2), data: { content: [{ type: 'text', text: '系统提示' }], source: { kind: 'dsh-memory' } } },
    { type: 'session/title', time: 2, data: { title: '当前标题' } },
    { type: 'assistant/message', time: at(10, 3), data: { message: { content: [{ type: 'text', text: '回复' }] } } },
    { type: 'tool/call', time: at(10, 4), data: { name: 'bash', arguments: '{"cmd":"ls"}' } },
  ];
  const t = buildTranscript(events, { ...normalizeOpts(null), includeTools: true, includeInjections: true });
  assert.equal(t.title, '当前标题');
  assert.equal(t.lines.length, 4);
  assert.ok(t.lines[0].startsWith('[10:01] 用户:'));
  assert.ok(t.lines[0].includes('你好'));
  assert.ok(t.lines[1].includes('注入(dsh-memory)'));
  assert.ok(t.lines[2].startsWith('[10:03] 助手:'));
  assert.ok(t.lines[3].includes('[bash] {"cmd":"ls"}'));
  const t2 = buildTranscript(events, normalizeOpts(null));
  assert.equal(t2.lines.length, 2); // 注入默认不展开
  assert.equal(t2.injections, 1);
});

ok('buildTranscript 尊重 maxMessages 上限并标 truncated', () => {
  const events = [];
  for (let i = 0; i < 5; i += 1) {
    events.push({ type: 'user/message', time: i, data: { content: [{ type: 'text', text: `u${i}` }], source: { kind: 'user' } } });
    events.push({ type: 'assistant/message', time: i, data: { message: { content: [{ type: 'text', text: `a${i}` }] } } });
  }
  const t = buildTranscript(events, { ...normalizeOpts(null), maxMessages: 4 });
  assert.equal(t.shown, 4);
  assert.equal(t.lines.length, 4);
  assert.equal(t.truncated, true);
  const tFull = buildTranscript(events, normalizeOpts(null));
  assert.equal(tFull.truncated, false);
});

// ── sliceText ──
ok('sliceText 截断并标注余量', () => {
  assert.equal(sliceText('short', 10), 'short');
  assert.equal(sliceText('x'.repeat(30), 10), `${'x'.repeat(10)} …(+20 字)`);
});

// ── renderList ──
ok('renderList 渲染标题/ID/时间行', () => {
  const out = renderList({
    top: [{ header: { id: 's1', createdAt: new Date('2026-10-23T10:00:00').getTime() }, live: true, persisted: true }],
    titles: new Map([['s1', '调插件的会话']]),
    omitted: 3,
    limit: 5,
  });
  assert.ok(out.includes('调插件的会话'));
  assert.ok(out.includes('s1'));
  assert.ok(out.includes('另有 3 条更早的会话未列出'));
  assert.ok(out.includes('live'));
});

// ── readOne（假 query）──
const fakeQuery = {
  async readSession(id) {
    if (id === 'good') {
      return {
        session: { id, createdAt: new Date('2026-10-23T09:30:00').getTime(), cwd: '/tmp/x' },
        inheritedEventCount: 0,
        events: [
          { type: 'session/title', time: 0, data: { title: '好的会话' } },
          { type: 'user/message', time: 0, data: { content: [{ type: 'text', text: '问题' }], source: { kind: 'user' } } },
          { type: 'assistant/message', time: 0, data: { message: { content: [{ type: 'text', text: '答案' }] } } },
        ],
      };
    }
    const e = new Error('session not found');
    throw e;
  },
};
ok('readOne 正常会话返回 head+body', async () => {
  const out = await readOne(fakeQuery, 'good', DEFAULTS);
  assert.ok(!out.error);
  assert.ok(out.text.includes('会话 good'));
  assert.ok(out.text.includes('标题：好的会话'));
  assert.ok(out.text.includes('问题'));
  assert.ok(out.text.includes('答案'));
});
ok('readOne 拒绝坏 ID 与读失败', async () => {
  const bad = await readOne(fakeQuery, '../x', DEFAULTS);
  assert.ok(bad.error);
  const miss = await readOne(fakeQuery, 'missing', DEFAULTS);
  assert.ok(miss.error.includes('session not found'));
});

console.log(`\n${passed} 项通过${process.exitCode ? '（有失败）' : ''}`);
