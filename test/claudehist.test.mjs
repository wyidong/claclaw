// claudehist.mjs：Claude 会话记录读取。重点是打开会话的历史按「轮」增量解析——分几次追加后读到的，要和整个文件冷启动解析的一样
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const HOME = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'claclaw-hist-')));
process.env.HOME = process.env.USERPROFILE = HOME;   // 模块加载时取家目录：先改好再 import（Windows 的 os.homedir() 看 USERPROFILE）
const h = await import('../src/claws/claudehist.mjs');
test.after(() => fs.rmSync(HOME, { recursive: true, force: true }));

const CWD = path.join(HOME, 'proj');
const DIR = path.join(HOME, '.claude', 'projects', CWD.replace(/[^A-Za-z0-9]/g, '-'));
fs.mkdirSync(DIR, { recursive: true });
const ID1 = '11111111-1111-4111-8111-111111111111', ID2 = '22222222-2222-4222-8222-222222222222';

// 造一段会话：n 轮，每轮 用户问 → AI 说一句 + 跑一个命令 → 工具结果 → AI 收尾；第 3 轮后压缩一次
function lines(id) {
  const out = [];
  let parent = null, t = Date.parse('2026-11-01T00:00:00Z');
  const add = o => { const uuid = 'u' + out.length; out.push(JSON.stringify({ parentUuid: parent, sessionId: id, cwd: CWD, timestamp: new Date(t += 1000).toISOString(), uuid, isSidechain: false, userType: 'external', version: '2.0.0', ...o })); parent = uuid; };
  for (let k = 0; k < 6; k++) {
    add({ type: 'user', message: { role: 'user', content: '问题 ' + k } });
    add({ type: 'assistant', message: { id: 'm' + k, role: 'assistant', content: [{ type: 'text', text: '好的 ' + k }, { type: 'tool_use', id: 't' + k, name: 'Bash', input: { command: 'echo ' + k } }], usage: { input_tokens: 10, cache_read_input_tokens: 100 * k, output_tokens: 5 } } });
    add({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't' + k, content: 'out ' + k }] } });
    add({ type: 'assistant', message: { id: 'n' + k, role: 'assistant', content: [{ type: 'text', text: '完成 ' + k }], usage: { input_tokens: 1, output_tokens: 2 } } });
    if (k === 2) add({ type: 'system', subtype: 'compact_boundary', compactMetadata: { trigger: 'auto', preTokens: 12000, postTokens: 3000 } });
  }
  return out;
}

test('历史增量解析：分三次追加读到的 == 整个文件一次解析', async () => {
  const all = lines(ID1), f1 = path.join(DIR, ID1 + '.jsonl');
  const cuts = [Math.floor(all.length / 3), Math.floor(all.length * 2 / 3), all.length];
  let from = 0, inc;
  for (const c of cuts) {
    fs.appendFileSync(f1, all.slice(from, c).join('\n') + '\n');
    from = c;
    inc = await h.loadHistoryCached(ID1, CWD);
  }
  fs.writeFileSync(path.join(DIR, ID2 + '.jsonl'), lines(ID2).join('\n') + '\n');
  const full = await h.loadHistoryCached(ID2, CWD);
  assert.equal(inc.total, full.total);
  assert.deepEqual(inc.items, full.items);
  assert.ok(full.items.some(x => x.kind === 'sys' && /已自动压缩/.test(x.text)), '压缩分界显示成一行');
  const tool = full.items.find(x => x.kind === 'tool');
  assert.equal(tool.target, 'echo 0');
  assert.equal(tool.output, 'out 0');
  // 文件没变：直接给上次的结果
  assert.equal(await h.loadHistoryCached(ID2, CWD), full);
  // 分页：最后一页
  const pg = h.historyPage(full, full.total, 3);
  assert.equal(pg.items.length, 3);
  assert.equal(pg.start, full.total - 3);
  assert.equal(pg.more, true);
});

test('列表用的尾部信息：最后一条用户消息、最后消息时间、累计用量、上下文大小', () => {
  const f = path.join(DIR, ID2 + '.jsonl');
  assert.equal(h.lastPromptOf(f), '问题 5');
  assert.equal(h.lastMsgAt(f), Date.parse('2026-11-01T00:00:00Z') + 25 * 1000);
  const u = h.usageOf(f);
  assert.equal(u.in, 6 * 11 + 100 * 15);
  assert.equal(u.out, 6 * 7);
  assert.equal(h.ctxFromFile({ sessionId: ID2, cwd: CWD }), 1);
  assert.equal(h.lastPromptOf(path.join(DIR, 'nope.jsonl')), '');
  assert.equal(h.lastMsgAt(path.join(DIR, 'nope.jsonl')), 0);
});

test('工具卡片：目标和改动', () => {
  assert.equal(h.toolTarget('Read', { file_path: CWD + '/a/b.js' }, CWD), 'a/b.js');
  assert.equal(h.toolTarget('mcp__claclaw__set_web_login', { username: 'u', password: 'abc' }), '网页登录改成：用户名 u，密码 •••');
  assert.deepEqual(h.toolDiff('Edit', { old_string: 'a', new_string: 'b' }), [['-', 'a'], ['+', 'b']]);
  assert.equal(h.toolDiff('Bash', { command: 'ls' }), null);
  assert.equal(h.peerPreview('【claclaw 协同 · 来自对方：小王 · 某机（你的会话 ID：x）】\n你好呀'), '「小王· 你好呀');
});

// 手动 /compact 时 Claude Code 会把上一次压缩分界之后的一段记录原样（同样的 uuid）再写一遍到文件末尾，后面才是新的分界。
// 那段重复的不能再显示一遍（原来增量解析时会把几天前的旧回合插到新分界前面，看着像中间的回合丢了），也不能多出一行「已压缩」
test('压缩时文件里重写了一遍旧记录（同 uuid）：不重复显示，增量 == 全量', async () => {
  const ID3 = '33333333-3333-4333-8333-333333333333', ID4 = '44444444-4444-4444-8444-444444444444';
  const make = id => {
    const out = [];
    let parent = null, t = Date.parse('2026-11-02T00:00:00Z');
    const add = (o, p = parent) => { const uuid = o.uuid || 'v' + out.length; out.push(JSON.stringify({ parentUuid: p, sessionId: id, cwd: CWD, timestamp: new Date(t += 1000).toISOString(), isSidechain: false, userType: 'external', version: '2.0.0', ...o, uuid })); parent = uuid; return uuid; };
    const turn = k => {
      add({ type: 'user', message: { role: 'user', content: '问 ' + k } });
      add({ type: 'assistant', message: { id: 'a' + k, role: 'assistant', content: [{ type: 'text', text: '答 ' + k }], usage: { input_tokens: 1, output_tokens: 1 } } });
    };
    for (let k = 0; k < 3; k++) turn(k);
    const b1 = out.length;
    add({ type: 'system', subtype: 'compact_boundary', compactMetadata: { trigger: 'manual', preTokens: 300000, postTokens: 9000 } }, null);
    for (let k = 3; k < 6; k++) turn(k);
    const replayEnd = out.length;
    for (let k = 6; k < 9; k++) turn(k);
    const last = parent;
    out.push(...out.slice(b1, replayEnd));   // 压缩时重写的那段：从上一次分界到第 5 轮，uuid 不变
    add({ type: 'system', subtype: 'compact_boundary', logicalParentUuid: last, compactMetadata: { trigger: 'manual', preTokens: 316000, postTokens: 9000 } }, null);
    turn(9);
    return out;
  };
  const all = make(ID3), f3 = path.join(DIR, ID3 + '.jsonl');
  let from = 0, inc;
  for (const c of [Math.floor(all.length / 2), all.length - 3, all.length]) {   // 一次切在重写之前、一次切在重写之后
    fs.appendFileSync(f3, all.slice(from, c).join('\n') + '\n'); from = c;
    inc = await h.loadHistoryCached(ID3, CWD);
  }
  fs.writeFileSync(path.join(DIR, ID4 + '.jsonl'), make(ID4).join('\n') + '\n');
  const full = await h.loadHistoryCached(ID4, CWD);
  const asked = full.items.filter(x => x.kind === 'user').map(x => x.text);
  assert.deepEqual(asked, ['问 0', '问 1', '问 2', '问 3', '问 4', '问 5', '问 6', '问 7', '问 8', '问 9']);
  assert.equal(full.items.filter(x => x.kind === 'sys').length, 2, '两次压缩各一行，重写的那段不多出一行');
  assert.deepEqual(inc.items, full.items);
  assert.equal(inc.total, full.total);
});

// MCP 工具给用户的文件（resource_link）：Claude Code 记在这条记录的 mcpMeta.resourceLinks；历史里交给钩子换成 [claclaw-file:…] 标记
test('工具结果带 resourceLinks：历史里换成文件标记；出错的结果不换', async () => {
  const ID5 = '55555555-5555-4555-8555-555555555555';
  const out = []; let parent = null, t = Date.parse('2026-11-03T00:00:00Z');
  const add = o => { const uuid = 'w' + out.length; out.push(JSON.stringify({ parentUuid: parent, sessionId: ID5, cwd: CWD, timestamp: new Date(t += 1000).toISOString(), uuid, isSidechain: false, userType: 'external', version: '2.0.0', ...o })); parent = uuid; };
  add({ type: 'user', message: { role: 'user', content: '截个图' } });
  add({ type: 'assistant', message: { id: 'x1', role: 'assistant', content: [{ type: 'tool_use', id: 'tA', name: 'mcp__b2b__image_send', input: {} }, { type: 'tool_use', id: 'tB', name: 'mcp__b2b__image_send', input: {} }], usage: { input_tokens: 1, output_tokens: 1 } } });
  add({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tA', content: [{ type: 'text', text: 'ok' }] }] }, mcpMeta: { resourceLinks: [{ uri: 'file:///x/a.png', name: 'a.png' }] } });
  add({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tB', is_error: true, content: [{ type: 'text', text: 'bad' }] }] }, mcpMeta: { resourceLinks: [{ uri: 'file:///x/b.png', name: 'b.png' }] } });
  add({ type: 'assistant', message: { id: 'x2', role: 'assistant', content: [{ type: 'text', text: '好了' }], usage: { input_tokens: 1, output_tokens: 1 } } });
  fs.writeFileSync(path.join(DIR, ID5 + '.jsonl'), out.join('\n') + '\n');
  h.setFileLinkHook(l => '[claclaw-file:f0000000000000000.png|' + l.name + '|1]');
  try {
    const r = await h.loadHistoryCached(ID5, CWD);
    const tools = r.items.filter(x => x.kind === 'tool');
    assert.match(tools[0].output, /\[claclaw-file:f0000000000000000\.png\|a\.png\|1\]$/);
    assert.equal(tools[1].output, 'bad');
  } finally { h.setFileLinkHook(null); }
});
