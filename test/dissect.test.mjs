import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { dissectClaudeLines, dissectClaude, dissectClaudeCached, briefTurn, dissectDs, dissectKimi, dissectKuai, toolBrief, toolKind, userTextOf } from '../src/claws/dissect.mjs';

const T0 = Date.parse('2026-10-26T12:00:00Z');
const iso = (ms) => new Date(T0 + ms).toISOString();
const user = (ms, content, extra) => ({ type: 'user', timestamp: iso(ms), message: { role: 'user', content }, ...extra });
const asst = (ms, id, content, usage, extra) => ({ type: 'assistant', timestamp: iso(ms), message: { id, model: 'claude-opus-5-5', role: 'assistant', content, usage, stop_reason: 'end_turn' }, ...extra });
const U = (inp, out, think) => ({ input_tokens: inp, cache_read_input_tokens: 1000, cache_creation_input_tokens: 0, output_tokens: out, output_tokens_details: { thinking_tokens: think || 0 } });

function sample() {
  return [
    { type: 'custom-title', customTitle: 'x' },
    user(0, '把列表排个序'),
    asst(1000, 'm1', [{ type: 'thinking', thinking: '…' }], U(5, 10, 8)),            // 同一条回复流式写两行
    asst(1500, 'm1', [{ type: 'tool_use', id: 't1', name: 'Bash', input: { command: 'git status' } }], U(5, 40, 8)),
    user(3000, [{ type: 'tool_result', tool_use_id: 't1', content: 'On branch main', is_error: false }], { toolUseResult: 'x', permissionDecision: { decision: 'accept', source: 'user_temporary' } }),
    asst(5000, 'm2', [{ type: 'tool_use', id: 't2', name: 'Read', input: { file_path: '/a/b.js' } }], U(7, 20, 0)),
    user(5500, [{ type: 'tool_result', tool_use_id: 't2', content: 'nope', is_error: true }], { toolUseResult: 'x' }),
    asst(8000, 'm3', [{ type: 'text', text: '排好了。' }], U(9, 30, 0)),
    { type: 'system', subtype: 'compact_boundary', timestamp: iso(9000), compactMetadata: { trigger: 'manual', preTokens: 90000, postTokens: 12000 } },
    user(9100, 'summary…', { isCompactSummary: true }),
    { type: 'attachment', timestamp: iso(20000), attachment: { type: 'queued_command', prompt: '再快一点' } },
    asst(21000, 'm4', [{ type: 'text', text: '好。' }, { type: 'tool_use', id: 't3', name: 'Edit', input: { file_path: '/a/c.js', old_string: 'x' } }], U(3, 5, 0)),
    user(22000, '[Request interrupted by user]'),
    user(30000, [{ type: 'text', text: '看图' }, { type: 'image', source: {} }]),
    { type: 'system', subtype: 'api_error', timestamp: iso(30500) },
    asst(32000, 'm5', [{ type: 'text', text: '看到了' }], U(4, 6, 0)),
    { type: 'cost-state', totalCostUSD: 1, totalLinesAdded: 3, totalLinesRemoved: 1, modelUsage: { 'claude-opus-5-5': { inputTokens: 28, outputTokens: 101, cacheReadInputTokens: 5000, cacheCreationInputTokens: 0, costUSD: 1 } } },
  ];
}

test('Claude：按用户的话分轮，步 / 工具 / 四桶去重', () => {
  const { summary, turns } = dissectClaudeLines(sample(), '/a');
  assert.equal(turns.length, 3);
  const a = turns[0];
  assert.equal(a.text, '把列表排个序');
  assert.equal(a.nSteps, 3, '同一条回复的两行只算一步');
  assert.equal(a.nTools, 2);
  assert.equal(a.out, 40 + 20 + 30, '流式两行取最后一行的 usage');
  assert.equal(a.think, 8);
  assert.equal(a.inp, 5 + 7 + 9); assert.equal(a.cr, 3000); assert.equal(a.cw, 0); assert.equal(a.crLast, 1000);
  assert.equal(a.total, 21 + 3000 + 0 + 90);
  assert.equal(a.ctx, 1009);
  assert.equal(a.errors, 1);
  assert.equal(a.asks, 1);
  assert.equal(a.durMs, 8000, '到这一轮最后一条回复 / 工具结果为止；之后的压缩记录、下一句话之前的空闲都不算');
  assert.equal(a.reply, '排好了。');
  assert.deepEqual(a.compact, { pre: 90000, post: 12000, trigger: 'manual' });
  assert.equal(a.reads, 1); assert.equal(a.writes, 0); assert.equal(a.cmds, 1);
  const bash = a.steps[0].tools[0];
  assert.equal(bash.name, 'Bash'); assert.equal(bash.brief, 'git status'); assert.equal(bash.ms, 1500); assert.equal(bash.size, 'On branch main'.length); assert.equal(bash.err, false); assert.equal(bash.kind, 'cmd');
  assert.equal(a.steps[1].tools[0].err, true);
  assert.equal(a.steps[1].latMs, 2000, '上一条记录到这步回复的间隔');
  assert.equal(a.steps[0].ctx, 1005); assert.equal(a.steps[0].total, 1045);
  const b = turns[1];
  assert.equal(b.text, '再快一点'); assert.equal(b.queued, true); assert.equal(b.interrupted, true);
  assert.equal(b.writes, 1); assert.deepEqual(b.files, ['c.js'], '会话目录下的文件给相对路径');
  const c = turns[2];
  assert.equal(c.text, '看图'); assert.equal(c.images, 1); assert.equal(c.retries, 1);
  assert.equal(summary.turns, 3); assert.equal(summary.steps, 5); assert.equal(summary.tools, 3);
  assert.deepEqual(summary.toolsBy, [['Bash', 1], ['Read', 1], ['Edit', 1]]);
  assert.equal(summary.compactions, 1); assert.equal(summary.interrupted, 1); assert.equal(summary.errors, 1);
  assert.deepEqual(summary.models, ['claude-opus-5-5']);
  assert.equal(summary.longestTurn, 1); assert.equal(summary.maxCtx, 1009); assert.equal(summary.ctxLast, 1004);
  assert.equal(summary.inp, 28); assert.equal(summary.cr, 5000); assert.equal(summary.cw, 0); assert.equal(summary.out, 101);
  assert.equal(summary.total, 28 + 5000 + 101);
  assert.equal(summary.crKnown, true); assert.equal(summary.cwKnown, true, '实报了 0 就是真 0');
  assert.equal(summary.reads, 1); assert.equal(summary.writes, 1); assert.equal(summary.cmds, 1);
  assert.equal(summary.bill.total, 5129); assert.equal(summary.bill.cr, 5000); assert.equal(summary.linesAdded, 3);
});

test('Claude：从文件读，坏行跳过；没有 cost-state 时账单为空', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'diss-'));
  const f = path.join(dir, 's.jsonl');
  fs.writeFileSync(f, sample().filter((x) => x.type !== 'cost-state').map((x) => JSON.stringify(x)).join('\n') + '\nnot json\n{"type":"user","timestamp":"' + iso(40000) + '","message":{"role":"user","content":"<command-name>/compact</command-name>"}}\n');
  const r = await dissectClaude(f);
  assert.equal(r.turns.length, 3, '斜杠命令不算一轮');
  assert.equal(r.summary.steps, 5);
  assert.equal(r.summary.bill, null);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('等用户回答不算干活；后台任务通知不算一轮', () => {
  const D = 2 * 86400e3;
  const lines = [
    user(0, '要不要删'),
    asst(1000, 'm1', [{ type: 'tool_use', id: 'q1', name: 'AskUserQuestion', input: { questions: [] } }], U(1, 5, 0)),
    user(D, [{ type: 'tool_result', tool_use_id: 'q1', content: '删' }], { toolUseResult: 'x' }),
    asst(D + 3000, 'm2', [{ type: 'text', text: '删了' }], U(1, 5, 0)),
    { type: 'attachment', timestamp: iso(D + 9000), attachment: { type: 'queued_command', prompt: '<task-notification>\n<task-id>x</task-id>\n</task-notification>' } },
    asst(D + 10000, 'm3', [{ type: 'text', text: '后台任务完成了' }], U(1, 5, 0)),
  ];
  const { summary, turns } = dissectClaudeLines(lines);
  assert.equal(turns.length, 1, '任务通知不算用户的话');
  // 子 Agent 交回的报告（<agent-message>）也不算
  const sub = dissectClaudeLines([...lines, { type: 'attachment', timestamp: iso(D + 11000), attachment: { type: 'queued_command', prompt: '<agent-message from="a1">\n[Subagent hand-back] 报告\n</agent-message>' } }]);
  assert.equal(sub.turns.length, 1, '子 Agent 的报告不算用户的话');
  assert.equal(turns[0].nSteps, 3);
  assert.equal(turns[0].waitMs, D - 1000);
  assert.equal(turns[0].durMs, D + 10000 - (D - 1000), '等用户回答的两天不算干活');
  assert.equal(turns[0].steps[0].tools[0].wait, true);
  assert.equal(summary.waitMs, D - 1000);
});

test('缓存桶没上报过就标 known=false（不补 0）', () => {
  const lines = [user(0, 'hi'), asst(1000, 'm1', [{ type: 'text', text: 'ok' }], { input_tokens: 10, output_tokens: 5 })];
  const { summary, turns } = dissectClaudeLines(lines);
  assert.equal(summary.crKnown, false); assert.equal(summary.cwKnown, false);
  assert.equal(turns[0].cr, 0); assert.equal(turns[0].crLast, null); assert.equal(turns[0].total, 15);
});

test('工具摘要与归类', () => {
  assert.equal(toolBrief('Bash', { command: 'ls -la', description: 'x' }), 'ls -la');
  assert.equal(toolBrief('Edit', { file_path: '/p/q.mjs', old_string: 'a' }), '/p/q.mjs');
  assert.equal(toolBrief('Grep', { pattern: 'foo', path: 'src' }), 'foo src');
  assert.equal(toolBrief('Agent', { description: '查资料', prompt: '…' }), '查资料');
  assert.equal(toolBrief('mcp__x__y', { text: 'hi' }), 'hi');
  assert.equal(toolBrief('mcp__x__y', { n: 1 }), '{"n":1}');
  assert.equal(toolBrief('bash', { command: 'x'.repeat(300) }).length, 110);
  assert.equal(toolKind('bash'), 'cmd'); assert.equal(toolKind('Read'), 'read'); assert.equal(toolKind('write'), 'write'); assert.equal(toolKind('Task'), 'agent'); assert.equal(toolKind('mcp__a'), 'other');
});

test('userTextOf：系统注入、命令、工具结果不算用户的话', () => {
  assert.equal(userTextOf({ type: 'user', message: { content: '<system-reminder>a</system-reminder>你好' } }), '你好');
  assert.equal(userTextOf({ type: 'user', message: { content: '<command-name>/x</command-name>' } }), '');
  assert.equal(userTextOf({ type: 'user', message: { content: [{ type: 'tool_result' }] } }), '');
  assert.equal(userTextOf({ type: 'user', isMeta: true, message: { content: 'x' } }), '');
  assert.equal(userTextOf({ type: 'user', message: { content: [{ type: 'image' }] } }), '[图片]');
});

test('DeepSeek：dsh 记录分轮', () => {
  const recs = [
    { type: 'session', id: 's1', cwd: '/w' },
    { type: 'request/header', time: T0, data: { header: { config: { model: 'deepseek-flash' } } } },
    { type: 'user/message', time: T0 + 10, data: { content: [{ type: 'text', text: '列文件' }], source: { kind: 'user' } } },
    { type: 'assistant/message', time: T0 + 2000, data: { usage: { inputTokens: 100, cacheReadTokens: 900, outputTokens: 50, reasoningTokens: 20 }, message: { content: [{ type: 'reasoning', text: '…' }, { type: 'text', text: '我看看' }] } } },
    { type: 'tool/call', time: T0 + 2100, data: { callId: 'c1', name: 'bash', arguments: '{"command":"ls"}' } },
    { type: 'tool/result', time: T0 + 2600, data: { message: { source: { kind: 'tool', callId: 'c1' }, content: [{ type: 'tool-result', toolCallId: 'c1', content: [{ type: 'text', text: 'a\nb' }] }] } } },
    { type: 'assistant/message', time: T0 + 4000, data: { usage: { inputTokens: 120, cacheReadTokens: 1000, outputTokens: 30 }, message: { content: [{ type: 'text', text: '有两个文件' }] } } },
    { type: 'turn/end', time: T0 + 4100, data: { turn: 1, reason: { kind: 'completed' } } },
    { type: 'user/message', time: T0 + 9000, data: { content: [{ type: 'text', text: '删掉' }], source: { kind: 'user' } } },
    { type: 'assistant/message', time: T0 + 9500, data: { usage: { inputTokens: 10, outputTokens: 5 }, message: { content: [] } } },
    { type: 'turn/end', time: T0 + 9600, data: { turn: 2, reason: { kind: 'cancelled' } } },
  ];
  const { summary, turns } = dissectDs(recs);
  assert.equal(turns.length, 2);
  const a = turns[0];
  assert.equal(a.nSteps, 2); assert.equal(a.nTools, 1); assert.equal(a.inp, 220); assert.equal(a.cr, 1900); assert.equal(a.cw, 0); assert.equal(a.out, 80); assert.equal(a.think, 20);
  assert.equal(a.total, 2200); assert.equal(a.crLast, 1000); assert.equal(a.ctx, 1120);
  assert.equal(a.steps[0].tools[0].brief, 'ls'); assert.equal(a.steps[0].tools[0].ms, 500); assert.equal(a.steps[0].tools[0].size, 3);
  assert.equal(a.durMs, 4090); assert.equal(a.reply, '有两个文件'); assert.equal(a.cmds, 1);
  assert.equal(turns[1].interrupted, true);
  assert.equal(summary.model, 'deepseek-flash'); assert.equal(summary.steps, 3); assert.equal(summary.tools, 1);
  assert.equal(summary.crKnown, true); assert.equal(summary.cwKnown, false, 'dsh 没报过 cacheWriteTokens');
});

test('Kimi wire.jsonl：按轮拆、用量取 step.end、技能注入不算一轮', () => {
  const L = (time, o) => ({ time, ...o });
  const E = (time, event) => ({ time, type: 'context.append_loop_event', event });
  const recs = [
    L(1000, { type: 'turn.prompt', input: [{ type: 'text', text: '查一下' }], origin: { kind: 'user' } }),
    E(1001, { type: 'step.begin', step: 1 }),
    L(1002, { type: 'llm.request', model: 'deepseek-flash' }),
    E(1500, { type: 'content.part', part: { type: 'think', think: 'x' } }),
    E(1501, { type: 'tool.call', toolCallId: 'c1', name: 'Bash', args: { command: 'ls' } }),
    E(1700, { type: 'tool.result', toolCallId: 'c1', result: { output: 'a\nb', durationMs: 150 } }),
    E(1701, { type: 'step.end', usage: { inputOther: 100, output: 10, inputCacheRead: 50, inputCacheCreation: 0 }, llmFirstTokenLatencyMs: 200, llmStreamDurationMs: 300 }),
    L(1702, { type: 'turn.steer', input: [{ type: 'text', text: 'Skill tool loaded instructions…' }], origin: { kind: 'skill_activation' } }),
    E(1703, { type: 'step.begin', step: 2 }),
    E(1900, { type: 'content.part', part: { type: 'text', text: '好了' } }),
    E(1901, { type: 'step.end', usage: { inputOther: 20, output: 5, inputCacheRead: 150, inputCacheCreation: 0 } }),
    L(1902, { type: 'turn.ended', reason: 'completed' }),
    L(2000, { type: 'turn.prompt', input: [{ type: 'text', text: '再来' }], origin: { kind: 'user' } }),
    E(2001, { type: 'step.begin', step: 1 }),
    L(2500, { type: 'turn.ended', reason: 'cancelled' }),
  ];
  const r = dissectKimi(recs, '/w');
  assert.equal(r.summary.turns, 2);
  const [a, b] = r.turns;
  assert.equal(a.text, '查一下'); assert.equal(a.nSteps, 2); assert.equal(a.nTools, 1);
  assert.equal(a.steps[0].tools[0].brief, 'ls'); assert.equal(a.steps[0].tools[0].ms, 150);
  assert.equal(a.steps[0].latMs, 500); assert.equal(a.steps[0].model, 'deepseek-flash');
  assert.equal(a.inp, 120); assert.equal(a.cr, 200); assert.equal(a.out, 15);
  assert.equal(a.reply, '好了'); assert.equal(a.durMs, 902);
  assert.equal(b.interrupted, true);
});

test('kuAi 解剖：一轮 = 用户一句话，一步 = 一次请求（400 重试、接着写各算一步）；四桶、首字、速度、出错都对上；旧记录只有文字', () => {
  const o = { model: 'q1', cwd: '/tmp', messages: [
    // 旧版本：没有 run、没有时间，还有工具结果
    { role: 'user', content: '旧问题' }, { role: 'assistant', content: '<run>ls</run>' }, { role: 'user', tool: true, content: '<result>a</result>' }, { role: 'assistant', content: '旧回答' },
    // 400 去掉调参重试 → 到了输出上限接着写 → 写完
    { role: 'user', content: '讲长一点', at: T0, run: { model: 'gemini-2.5-flash', api: 'gemini', host: 'x.googleapis.com', think: false, maxOut: 4096, sys: '你是答疑助手', sent: 3, dropped: 2, parts: 2, stop: 'stop', endAt: T0 + 9000, calls: [
      { at: T0, status: 400, ms: 300, err: '模型服务返回 400：bad temperature', plain: false },
      { at: T0 + 300, retry: true, status: 200, plain: true, ms: 4000, ttftMs: 1000, inp: 500, cr: 200, out: 300, think: 30, stop: 'length', chars: 280 },
      { at: T0 + 4400, status: 200, plain: true, ms: 4500, ttftMs: 500, inp: 900, out: 40, stop: 'stop', chars: 50 }] } },
    { role: 'assistant', content: '第一段第二段', model: 'gemini-2.5-flash', at: T0 + 9000, parts: 2 },
    // 额度超限
    { role: 'user', content: '再问', at: T0 + 60000, run: { model: 'gemini-2.5-flash', api: 'gemini', sent: 5, dropped: 2, endAt: T0 + 60400, error: '模型服务说额度或频率超限（429）：约 37 秒后恢复', calls: [{ at: T0 + 60000, status: 429, ms: 400, err: '额度超限' }] } },
  ] };
  const r = dissectKuai(o);
  assert.equal(r.summary.turns, 3); assert.equal(r.summary.apiErrors, 1);
  const [a, b, c] = r.turns;
  assert.equal(a.text, '旧问题'); assert.equal(a.nSteps, 2); assert.equal(a.reply, '旧回答'); assert.equal(a.steps[0].model, 'q1');
  assert.equal(b.nSteps, 3); assert.equal(b.retries, 1); assert.equal(b.durMs, 9000);
  assert.equal(b.steps[0].stop, 'HTTP 400'); assert.match(b.steps[0].err, /bad temperature/);
  const s1 = b.steps[1];
  assert.equal(s1.inp, 300); assert.equal(s1.cr, 200); assert.equal(s1.cw, null); assert.equal(s1.out, 300); assert.equal(s1.think, 30);
  assert.equal(s1.ttftMs, 1000); assert.equal(s1.tps, 100); assert.equal(s1.stop, '到了输出上限'); assert.equal(b.steps[2].stop, '写完'); assert.ok(s1.retry && s1.plain);
  assert.equal(b.steps[2].cr, null); assert.equal(b.steps[2].inp, 900);
  assert.equal(b.reply, '第一段第二段'); assert.equal(b.inp, 1200); assert.equal(b.out, 340);
  assert.deepEqual({ api: b.kuai.api, sent: b.kuai.sent, dropped: b.kuai.dropped, parts: b.kuai.parts, sys: b.kuai.sys }, { api: 'gemini', sent: 3, dropped: 2, parts: 2, sys: '你是答疑助手' });
  assert.equal(c.nSteps, 1); assert.equal(c.steps[0].stop, 'HTTP 429'); assert.match(c.kuai.error, /429/); assert.equal(c.reply, '');
  assert.deepEqual(r.summary.models.sort(), ['gemini-2.5-flash', 'q1']);
  // 模型表现：只算有 run 的；2 次出错（400、429），首字 / 速度只算成功的
  assert.deepEqual(r.summary.kuaiModels, [{ model: 'gemini-2.5-flash', calls: 4, errors: 2, out: 340, ttftMs: 750, tps: 55 }]);   // 速度 (100 + 10) / 2
});

test('解剖原样给全文：你说的、每步输出、最后的回复不截、不并空白；kuAi 每步给模型原样输出（带 <think> 标签）、思考、出错原文；旧轮标 noStats', () => {
  const long = '第一行\n\n  第二行 <b>粗</b>\n' + '长'.repeat(5000);
  const o = { model: 'q1', messages: [
    { role: 'user', content: '旧问题' }, { role: 'assistant', content: '旧回答' },
    { role: 'user', content: long, images: [{ mime: 'image/png', file: 'a.png' }, { mime: 'image/png', file: 'b.png' }], at: T0, run: { model: 'm', api: 'openai', endAt: T0 + 2000, calls: [
      { at: T0, status: 500, ms: 100, err: '模型服务返回 500：坏了', body: '{"error":{"message":"坏了"}}' },
      { at: T0 + 100, status: 200, ms: 1900, ttftMs: 300, inp: 10, out: 9, stop: 'stop', chars: 4, text: '<think>想想</think>\n回答\n  缩进', thought: '推理原文' }] } },
    { role: 'assistant', content: '回答\n  缩进', model: 'm', at: T0 + 2000 },
  ] };
  const r = dissectKuai(o), [a, b] = r.turns;
  assert.equal(a.noStats, true); assert.equal(a.steps[0].noStats, true); assert.equal(a.durMs, 0); assert.equal(r.summary.noStats, 1);
  assert.equal(b.noStats, undefined);
  assert.equal(b.images, 2); assert.equal(a.images, 0);
  assert.equal(b.text, long); assert.equal(b.chars, long.length);
  assert.equal(b.steps[0].body, '{"error":{"message":"坏了"}}');
  assert.equal(b.steps[1].text, '<think>想想</think>\n回答\n  缩进'); assert.equal(b.steps[1].thought, '推理原文');
  assert.equal(b.reply, '回答\n  缩进');
  // Claude：多段文字之间留空行，不截
  const big = 'x'.repeat(3000) + '\n  y';
  const lines = [user(0, '问\n第二行'), asst(1000, 'a1', [{ type: 'text', text: big }, { type: 'text', text: '<tag>源码</tag>' }], U(1, 1))];
  const c = dissectClaudeLines(lines, '/tmp').turns[0];
  assert.equal(c.text, '问\n第二行');
  assert.equal(c.reply, big + '\n\n<tag>源码</tag>');
});

test('Claude：接着上次往下读，结果和整个文件重算一样（断在半行、断在工具没返回时都算）', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'diss-'));
  const all = Buffer.from(sample().map((x) => JSON.stringify(x)).join('\n') + '\n');
  const full = path.join(dir, 'full.jsonl'); fs.writeFileSync(full, all);
  const want = JSON.stringify(await dissectClaude(full, '/a'));
  for (let cut = 40; cut < all.length; cut += 97) {
    const f = path.join(dir, cut + '.jsonl');
    fs.writeFileSync(f, all.subarray(0, cut)); await dissectClaudeCached(f, '/a');
    fs.appendFileSync(f, all.subarray(cut));
    const { read, ...r } = await dissectClaudeCached(f, '/a');
    assert.equal(JSON.stringify(r), want, '断在第 ' + cut + ' 字节');
    assert.ok(read < all.length || cut < 400, '只读了新增的部分');
    assert.equal((await dissectClaudeCached(f, '/a')).read, 0, '没有新内容就不读');
  }
  fs.rmSync(dir, { recursive: true, force: true });
});

test('Claude：文件被改写就从头来；正在解剖时再来等同一份', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'diss-')), f = path.join(dir, 's.jsonl');
  const put = (xs) => fs.writeFileSync(f, xs.map((x) => JSON.stringify(x)).join('\n') + '\n');
  put([user(0, '旧的一句')]); assert.equal((await dissectClaudeCached(f)).turns[0].text, '旧的一句');
  put([user(0, '新的一句'), user(5000, '第二句')]);
  const p = dissectClaudeCached(f); assert.equal(dissectClaudeCached(f), p, '同一份');
  assert.deepEqual((await p).turns.map((t) => t.text), ['新的一句', '第二句']);
  put([user(0, '短')]); assert.deepEqual((await dissectClaudeCached(f)).turns.map((t) => t.text), ['短']);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('列表用的精简：去掉逐步和全文，协同消息的说明头整段留着', () => {
  const { turns } = dissectClaudeLines([user(0, '【claclaw 本机 · 来自会话：甲（你的会话 ID：x；' + '说明'.repeat(200) + '）】\n' + '正文'.repeat(500)), asst(1000, 'm1', [{ type: 'text', text: '好' }], U(1, 5, 0))]);
  const b = briefTurn(turns[0]);
  assert.equal(b.steps, undefined); assert.equal(b.reply, undefined); assert.equal(b.nSteps, 1); assert.equal(b.total, turns[0].total);
  assert.match(b.text, /）】\n正文/); assert.ok(b.text.length < 700);
  assert.ok(turns[0].steps, '原来的不动');
});
