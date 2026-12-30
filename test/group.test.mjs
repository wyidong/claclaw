import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { isGroupId, toWire, fromWire, memberNames, parseMentions, composeDelivery, Groups } from '../src/peer/group.mjs';

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'grp-'));
const flush = () => new Promise(r => setTimeout(r, 5));
const M = (id, title, extra = {}) => ({ id, title, claw: 'claude', ...extra });

test('群 id：gp:8 位十六进制；经协同写成 gp-', () => {
  assert.ok(isGroupId('gp:0a1b2c3d'));
  assert.ok(!isGroupId('gp:xyz') && !isGroupId('0a1b2c3d') && !isGroupId(null));
  assert.equal(toWire('gp:0a1b2c3d'), 'gp-0a1b2c3d');
  assert.equal(fromWire('gp-0a1b2c3d'), 'gp:0a1b2c3d');
  assert.equal(fromWire('gp-zz'), null);
  assert.equal(fromWire('abc'), null);
});

test('成员名：压空格、截 16 字、重名加序号', () => {
  const ms = memberNames([{ key: 'a', title: '  后端   开发 ' }, { key: 'b', title: '后端 开发' }, { key: 'c', title: '一二三四五六七八九十一二三四五六七八' }, { key: 'd', title: '' }]);
  assert.deepEqual(ms.map(m => m.name), ['后端 开发', '后端 开发2', '一二三四五六七八九十一二三四五六', '会话']);
});

test('@ 解析：最长名优先、@全体 = 全部、去重保序', () => {
  const ms = memberNames([{ key: 'a', title: '前端' }, { key: 'b', title: '前端测试' }, { key: 'c', title: '后端' }]);
  assert.deepEqual(parseMentions('@前端测试 看一下', ms), ['b']);
  assert.deepEqual(parseMentions('@后端 @前端 再 @后端', ms), ['c', 'a']);
  assert.deepEqual(parseMentions('@全体 开会', ms), ['a', 'b', 'c']);
  assert.deepEqual(parseMentions('@all hi', ms), ['a', 'b', 'c']);
  assert.deepEqual(parseMentions('没有 at', ms), []);
});

test('拼投递：本条带序号；别人说的短就带上，长了只报条数让它去读群记录；本条太长截断', () => {
  const members = memberNames([{ key: 'a', title: '需求' }, { key: 'b', title: '后端' }]);
  const items = [];
  for (let i = 1; i <= 30; i++) items.push({ seq: i, kind: i % 2 ? 'user' : 'gm', who: i % 2 ? undefined : (i % 4 ? 'a' : 'b'), text: '消息' + i });
  const cur = { seq: 31, kind: 'user', text: '@后端 开始' };
  // 短：直接带上，不含自己的话
  const t = composeDelivery({ items, since: 26, upto: 31, selfKey: 'b', members, current: cur });
  assert.ok(t.endsWith('#31 用户：@后端 开始'));
  assert.ok(t.includes('#30 需求：消息30') && t.includes('#27 用户：消息27'));
  assert.ok(!/后端：/.test(t), '不带自己说过的');
  assert.ok(!t.includes('消息26'), 'since 之前的不带');
  // 长：只报条数和谁说的
  const big = items.map(x => ({ ...x, text: 'x'.repeat(1000) }));
  const t2 = composeDelivery({ items: big, since: 0, upto: 31, selfKey: 'b', members, current: { ...cur, text: '@后端 ' + 'y'.repeat(2000) } });
  assert.ok(!t2.includes('xxx'), '不贴长前文');
  assert.match(t2, /还有 \d+ 条（#1～#30，用户 15 条、需求 \d+ 条）/);
  assert.ok(t2.length < 1700 && t2.includes('全文看群记录 #31'), 'len ' + t2.length);
  // 没有可带的：只有本条
  assert.equal(composeDelivery({ items: [], since: 0, upto: 1, selfKey: 'b', members, current: { seq: 1, kind: 'user', text: 'hi' } }), '#1 用户：hi');
});

function setup(deliverImpl, opts = {}) {
  const calls = [], ops = [], items = [];
  const groups = new Groups({
    dir: tmp(), retryMs: 10, retryFor: opts.retryFor ?? 1000, syncDelay: 0,
    deliver: async (m, text, o) => { calls.push({ key: m.key, text, o }); return deliverImpl(m, text, o, calls); },
    peerOp: async (peerId, body) => { ops.push({ peerId, body }); return { ok: true }; },
    onItem: (g, it) => items.push(it),
  });
  return { groups, calls, ops, items };
}

test('建群至少 2 个成员；@ 谁谁回，回复贴回群里；不 @ 不触发', async () => {
  const { groups, calls } = setup(async m => ({ ok: true, reply: m.name + ' 收到' }));
  assert.throws(() => groups.create({ members: [M('s1', '后端')] }));
  const g = groups.create({ members: [M('s1', '后端'), M('s2', '前端')] });
  assert.ok(isGroupId(g.id));
  assert.equal(g.title, '后端、前端');
  groups.post(g.id, '大家好');
  await flush();
  assert.equal(calls.length, 0);
  groups.post(g.id, '@后端 写接口');
  await flush();
  assert.equal(calls.length, 1);
  assert.equal(calls[0].key, 's1');
  assert.equal(calls[0].o.asUser, true);
  assert.ok(calls[0].text.includes('用户：大家好'), '带上没看过的群记录');
  const last = g.items[g.items.length - 1];
  assert.equal(last.kind, 'gm'); assert.equal(last.who, 's1'); assert.equal(last.text, '后端 收到');
  // 第二次 @ 后端：已经看过的不再带
  groups.post(g.id, '@后端 再来');
  await flush();
  assert.ok(!calls[1].text.includes('大家好'));
});

test('成员互相 @ 最多转 5 跳，不转给自己', async () => {
  const say = { s1: '@前端 接口好了', s2: '@测试 你看', s3: '@后端 有问题', };
  const { groups, calls } = setup(async m => ({ ok: true, reply: say[m.id] || 'ok' }));
  const g = groups.create({ members: [M('s1', '后端'), M('s2', '前端'), M('s3', '测试')] });
  groups.post(g.id, '@后端 开工');
  for (let i = 0; i < 20; i++) await flush();
  assert.deepEqual(calls.map(c => c.key), ['s1', 's2', 's3', 's1', 's2', 's3']);
  assert.equal(calls[1].o.asUser, false);
  assert.ok(g.items.some(x => x.kind === 'sys' && /转发上限/.test(x.text)));
});

test('成员在忙：排队重试，送到后照常贴回；一直忙就放弃并说明', async () => {
  let n = 0;
  const { groups, calls } = setup(async () => (++n < 3 ? { busy: true } : { ok: true, reply: '好' }));
  const g = groups.create({ members: [M('s1', '后端'), M('s2', '前端')] });
  groups.post(g.id, '@后端 x');
  for (let i = 0; i < 20; i++) await flush();
  assert.equal(calls.length, 3);
  assert.equal(g.items.at(-1).text, '好');
  const b = setup(async () => ({ busy: true }), { retryFor: 0 });
  const g2 = b.groups.create({ members: [M('s1', '后端'), M('s2', '前端')] });
  b.groups.post(g2.id, '@后端 x');
  for (let i = 0; i < 5; i++) await flush();
  assert.ok(g2.items.some(x => x.kind === 'sys' && /一直在忙/.test(x.text)));
});

test('协同成员先回 202：回复稍后按编号落回群里，别的对方、没发过的编号不收', async () => {
  const { groups } = setup(async () => ({ accepted: true, msgId: 'm-1' }));
  const g = groups.create({ members: [M('s1', '后端'), M('abc12345', '需求', { peerId: 'P15' })] });
  groups.post(g.id, '@需求 整理一下');
  await flush();
  assert.equal(groups.remoteReply(g.id, 'P99', 'm-1', '回复 m-1\n伪造'), false);
  assert.equal(groups.remoteReply(g.id, 'P15', 'm-x', '回复 m-x\n伪造'), false);
  assert.equal(groups.remoteReply(g.id, 'P15', 'm-1', '回复 m-1\n整理好了'), true);
  assert.equal(g.items.at(-1).text, '整理好了');
  assert.equal(groups.remoteReply(g.id, 'P15', 'm-1', '回复 m-1\n再来'), false, '一个编号只收一次');
});

test('不装 claclaw 的协同成员：202 还没回回复就先到也认；只写「回复 <编号>」、或只有一条在等时不写编号也认', async () => {
  // 对方先把回复发来，我们这边过一会儿才拿到 202
  let release;
  const { groups, calls } = setup(async (m, text, o) => { if (m.peerId) { await new Promise(r => { release = r; }); return { accepted: true, msgId: o.msgId }; } return { ok: true, reply: '收到' }; });
  const g = groups.create({ members: [M('s1', '后端'), M('abc12345', '需求', { peerId: 'P15' })] });
  groups.post(g.id, '@需求 整理一下');
  await flush();
  const id = calls.at(-1).o.msgId;
  assert.equal(groups.remoteReply(g.id, 'P15', id, '回复 ' + id + '\n先到的'), true);
  await flush();
  release(); for (let i = 0; i < 5; i++) await flush();
  assert.equal(g.items.filter(x => x.kind === 'gm').length, 1);
  assert.equal(g.items.at(-1).text, '先到的');
  assert.deepEqual(g.pending, {}, '先到的回复用掉了编号，202 不再挂等待');
  // 编号只写在正文开头
  const b = setup(async () => ({ accepted: true, msgId: 'm-2' }));
  const g2 = b.groups.create({ members: [M('s1', '后端'), M('abc12345', '需求', { peerId: 'P15' })] });
  b.groups.post(g2.id, '@需求 x'); await flush();
  assert.equal(b.groups.remoteReply(g2.id, 'P15', '', '回复 m-2\n好了'), true);
  await flush();
  assert.equal(g2.items.at(-1).text, '好了');
  // 不写编号、只有一条在等：就是它的回复
  b.groups.post(g2.id, '@需求 y'); await flush();
  assert.equal(b.groups.remoteReply(g2.id, 'P15', '', '也好了'), true);
  await flush();
  assert.equal(g2.items.at(-1).text, '也好了');
  assert.deepEqual(g2.pending, {});
});

test('不写编号：同一对方别的会话说话不算在等的那个成员的回复；等太久的编号过期', async () => {
  const { groups } = setup(async () => ({ accepted: true, msgId: 'm-3' }));
  const g = groups.create({ members: [M('s1', '后端'), M('abc12345', '需求', { peerId: 'P15' }), M('def67890', '测试', { peerId: 'P15' })] });
  groups.post(g.id, '@需求 x'); await flush();
  assert.ok(g.pending['m-3']);
  assert.equal(groups.remoteReply(g.id, 'P15', '', '我是测试', undefined, 'def67890'), true);
  await flush();
  assert.equal(g.items.find(x => x.text === '我是测试').who, g.members.find(m => m.id === 'def67890').key);
  assert.ok(g.pending['m-3'], '需求那条还在等');
  g.pending['m-3'].at -= 2 * 3600e3;
  assert.equal(groups.remoteReply(g.id, 'P15', 'm-3', '回复 m-3\n晚了'), false, '过期的编号不收');
  assert.deepEqual(g.pending, {});
});

test('不装 claclaw 的协同成员：不带编号发到群 = 主动说话，@ 谁转给谁；不是成员不收；能按序号读群记录', async () => {
  const { groups, calls } = setup(async () => ({ ok: true, reply: '收到' }));
  const g = groups.create({ members: [M('s1', '后端'), M('abc12345', '需求', { peerId: 'P15' })] });
  assert.equal(groups.remoteReply(g.id, 'P99', '', '@后端 hi'), false);
  assert.equal(groups.remoteReply(g.id, 'P15', '', '@后端 接口好了吗', undefined, 'abc12345'), true);
  for (let i = 0; i < 5; i++) await flush();
  const said = g.items.find(x => x.text === '@后端 接口好了吗');
  assert.equal(said.who, g.members.find(m => m.peerId === 'P15').key);
  assert.equal(calls.at(-1).key, g.members.find(m => m.id === 's1').key);
  assert.equal(g.items.at(-1).text, '收到');
  assert.equal(groups.historyFor(g.id, 'P99'), null);
  const all = groups.historyFor(g.id, 'P15');
  assert.ok(all.text.includes('接口好了吗') && all.text.includes('收到') && all.last === g.seqMax && !all.more);
  const tail = groups.historyFor(g.id, 'P15', said.seq, 1);
  assert.equal(tail.text.split('\n').filter(Boolean).length, 1);
  assert.ok(tail.text.includes('收到'));
  assert.equal(groups.historyFor(g.id, 'P15', 0, 1).more, true);
});

test('镜像：快照按对方视角标协同；对方那边建镜像、发消息转回主群；解散两边都删', async () => {
  const host = setup(async () => ({ ok: true, reply: 'ok' }));
  const g = host.groups.create({ members: [M('s1', '后端'), M('abc12345', '需求', { peerId: 'P15' })] });
  await flush();
  const sync = host.ops.find(o => o.body.op === 'sync');
  assert.equal(sync.peerId, 'P15');
  const snap = sync.body.group;
  assert.equal(snap.id, toWire(g.id));
  assert.deepEqual(snap.members.map(m => m.collab), [true, false], '对 15 来说，本机的后端是协同成员，它自己的需求是本地的');
  // 对方（15）
  const peer = setup(async () => { throw new Error('镜像不投递'); });
  const mg = peer.groups.applyMirror('PHOST', snap);
  assert.equal(mg.id, g.id); assert.ok(mg.mirror);
  peer.groups.post(mg.id, '@后端 hi');
  await flush();
  assert.deepEqual(peer.ops.at(-1), { peerId: 'PHOST', body: { op: 'post', id: toWire(g.id), text: '@后端 hi' } });
  assert.equal(peer.calls.length, 0);
  // 主群收到镜像发来的：按协同规矩（不是用户本人指令）
  host.groups.post(g.id, '@后端 hi', { via: '15' });
  await flush();
  assert.equal(host.calls.at(-1).o.asUser, false);
  // 新快照：镜像补上新条目
  await flush();
  const snap2 = host.ops.filter(o => o.body.op === 'sync').at(-1).body.group;
  peer.groups.applyMirror('PHOST', snap2);
  assert.equal(mg.items.length, snap2.items.length);
  // 群记录文件：两边都有，每条「#序号 时间 谁：」，镜像这边跟着补
  const hl = fs.readFileSync(host.groups.logFile(g.id), 'utf8'), pl = fs.readFileSync(peer.groups.logFile(g.id), 'utf8');
  assert.match(hl, /\n#\d+ \d\d-\d\d \d\d:\d\d 用户（在 15 上）：@后端 hi\n/);
  assert.match(hl, /后端：ok\n/);
  assert.match(pl, /用户（在 15 上）：@后端 hi\n/);
  assert.equal(pl.split('\n#').length, hl.split('\n#').length, '镜像记录条数和主群一样');
  // 别的对方不能改这个镜像
  assert.equal(peer.groups.applyMirror('POTHER', snap2), null);
  // 镜像这边解散：告诉主群
  peer.groups.dissolve(mg.id);
  assert.equal(peer.groups.get(mg.id), null);
  assert.ok(!fs.existsSync(peer.groups.logFile(g.id)), '解散删记录文件');
  assert.deepEqual(peer.ops.at(-1), { peerId: 'PHOST', body: { op: 'dissolve', id: toWire(g.id) } });
  // 主群收到解散：删掉并通知其他对方（不回发给来源）
  host.groups.dissolve(g.id, { fromPeer: 'P15' });
  assert.equal(host.groups.get(g.id), null);
  assert.ok(!host.ops.some(o => o.body.op === 'dissolve' && o.peerId === 'P15'));
  // 解散后的回复、同步丢弃
  assert.equal(host.groups.remoteReply(g.id, 'P15', 'x', 'y'), false);
});

test('重启后从磁盘读回群', async () => {
  const dir = tmp();
  const a = new Groups({ dir, deliver: async () => ({ ok: true, reply: 'r' }), peerOp: async () => ({}), syncDelay: 0 });
  const g = a.create({ name: '项目组', members: [M('s1', '后端'), M('s2', '前端')] });
  a.post(g.id, '你好');
  const b = new Groups({ dir, deliver: async () => ({}), peerOp: async () => ({}) });
  const g2 = b.get(g.id);
  assert.equal(g2.title, '项目组');
  assert.equal(g2.items.at(-1).text, '你好');
  assert.equal(b.list().length, 1);
});

test('评审修复：重试用同一个 msgId；解散后的同步 / 消息不再复活镜像；同步必须带本机成员、条目字段校验', async () => {
  const ids = [];
  let n = 0;
  const { groups } = setup(async (m, t, o) => { ids.push(o.msgId); return ++n < 3 ? { busy: true } : { ok: true, reply: 'ok' }; });
  const g = groups.create({ members: [M('s1', '后端'), M('s2', '前端')] });
  groups.post(g.id, '@后端 x');
  for (let i = 0; i < 20; i++) await flush();
  assert.equal(ids.length, 3); assert.ok(ids[0] && ids.every(x => x === ids[0]));
  // 镜像：没有本机成员的快照不收
  const peer = setup(async () => ({}));
  const snap = { id: 'gp-0a0b0c0d', name: '', title: 't', members: [{ name: 'a', collab: true }, { name: 'b', collab: true }], items: [], status: [] };
  assert.equal(peer.groups.applyMirror('PH', snap), null);
  const snap2 = { ...snap, members: [{ name: 'a', collab: true }, { name: 'b', collab: false }], items: [{ seq: 1, at: 'bad', kind: 'user', text: 'hi' }, { seq: 'x', kind: 'gm', text: 1 }, { seq: 2, at: 5, kind: 'evil', text: 'y' }] };
  const mg = peer.groups.applyMirror('PH', snap2);
  assert.ok(mg);
  assert.equal(mg.items.length, 1); assert.equal(typeof mg.items[0].at, 'number');
  assert.equal(typeof mg.lastAt, 'number');
  // 解散后晚到的同步不再建镜像
  peer.groups.dissolve(mg.id, { fromPeer: 'PH' });
  assert.equal(peer.groups.applyMirror('PH', snap2), null);
  assert.equal(peer.groups.get(mg.id), null);
  // 主群：解散后对方再发 post 不收
  const h = setup(async () => ({ ok: true, reply: 'r' }));
  const hg = h.groups.create({ members: [M('s1', '后端'), M('a1', '需求', { peerId: 'P15' })] });
  h.groups.dissolve(hg.id);
  assert.equal(await h.groups.peerPost(hg.id, 'P15', 'hi', '15'), false);
});

test('评审修复：重名序号不撞名；成员名以「全体」开头不误触 @全体', () => {
  const ms = memberNames([{ key: 'a', title: '会话' }, { key: 'b', title: '会话' }, { key: 'c', title: '会话2' }]);
  assert.equal(new Set(ms.map(m => m.name)).size, 3);
  const ms2 = memberNames([{ key: 'a', title: '全体项目' }, { key: 'b', title: '前端' }]);
  assert.deepEqual(parseMentions('@全体项目 看下', ms2), ['a']);
  assert.deepEqual(parseMentions('@全体 看下', ms2), ['a', 'b']);
});

test('改群名、加减成员：保留老成员的名字，新成员名字不撞；少于 2 个不行；不再有成员的对方收到解散', async () => {
  const { groups, ops } = setup(async () => ({ ok: true, reply: 'ok' }));
  const g = groups.create({ members: [M('s1', '后端'), M('s2', '前端'), M('a1', '需求', { peerId: 'P15' })] });
  groups.edit(g.id, { name: '项目组' });
  assert.equal(g.title, '项目组');
  assert.ok(g.items.at(-1).kind === 'sys' && /项目组/.test(g.items.at(-1).text));
  groups.edit(g.id, { members: [M('s1', '后端'), M('s2', '前端'), M('s3', '后端')] });
  assert.deepEqual(g.members.map(m => m.name), ['后端', '前端', '后端2']);
  assert.ok(g.items.some(x => x.kind === 'sys' && /加进群/.test(x.text) && /后端2/.test(x.text)));
  assert.ok(g.items.some(x => x.kind === 'sys' && /移出群/.test(x.text) && /需求/.test(x.text)));
  assert.ok(ops.some(o => o.peerId === 'P15' && o.body.op === 'dissolve'));
  assert.throws(() => groups.edit(g.id, { members: [M('s1', '后端')] }));
  assert.equal(g.members.length, 3);
});

test('主理人：用户没 @ 人由主理人接，@ 了谁只给谁；成员没 @ 不转主理人；移出主理人就清掉', async () => {
  const { groups, calls } = setup(async m => ({ ok: true, reply: m.name + ' 收到' }));
  const g = groups.create({ members: [M('s1', '后端'), M('s2', '前端'), M('s3', '测试')], host: 's2' });
  assert.equal(g.hostName, '前端');
  assert.equal(g.membersView().find(m => m.host).name, '前端');
  groups.post(g.id, '今天做什么');
  await flush();
  assert.equal(calls.length, 1); assert.equal(calls[0].key, 's2'); assert.equal(calls[0].o.host, true);
  groups.post(g.id, '@后端 写接口');
  await flush();
  assert.equal(calls.length, 2); assert.equal(calls[1].key, 's1'); assert.equal(calls[1].o.host, false);   // 成员回复没 @ 人，不再转主理人
  assert.throws(() => groups.edit(g.id, { host: 'nope' }));
  groups.edit(g.id, { host: 's3' });
  assert.equal(g.hostName, '测试'); assert.ok(/主理人/.test(g.items.at(-1).text));
  groups.edit(g.id, { members: [M('s1', '后端'), M('s2', '前端')] });
  assert.equal(g.host, ''); assert.ok(g.items.some(x => x.kind === 'sys' && /没有主理人/.test(x.text)));
  groups.post(g.id, '还在吗');
  await flush();
  assert.equal(calls.length, 2, '没有主理人：不 @ 不触发');
});

test('群里转确认：本机成员要确认时群里弹出（标名字），群里点的交给成员会话；这一轮结束撤掉；协同成员的状态由镜像报给主群', async () => {
  let release;
  const { groups } = setup(() => new Promise(r => { release = r; }));
  const replies = []; groups.permReply = (...a) => replies.push(a);
  const g = groups.create({ members: [M('s1', '后端'), M('abcd1234', '前端', { peerId: 'P15', peerName: '15' })] });
  const seen = []; g.subscribe({ readyState: 1, send: s => seen.push(JSON.parse(s)) });
  groups.post(g.id, '@后端 查一下');
  await flush();
  groups.permOpen(g.id, 's1', '后端', { t: 'perm.request', requestId: 'r1', toolUseID: 't1', name: 'Bash' });
  assert.ok(seen.some(x => x.t === 'perm.request' && x.who === '后端' && x.sessionId === g.id));
  assert.equal(g.status.s1, '等你确认');
  assert.deepEqual(g.pendingPerms().map(p => p.requestId), ['r1']);
  g.replyPermission('r1', 'allow');
  assert.deepEqual(replies, [['s1', 'r1', 'allow', undefined]]);
  groups.permClose(g.id, 'r1', { t: 'perm.done', requestId: 'r1', toolUseID: 't1', decision: 'allow' });
  assert.equal(g.status.s1, '正在回复…'); assert.equal(g.pendingPerms().length, 0);
  groups.permOpen(g.id, 's1', '后端', { t: 'perm.request', requestId: 'r2', toolUseID: 't2', name: 'Bash' });
  groups.permEnd(g.id, 's1');
  assert.ok(seen.some(x => x.t === 'perm.cancel' && x.requestId === 'r2'));
  release({ ok: true, reply: '好' }); await flush();
  // 协同成员：只认群里有它的那台、会话 id 前缀对得上
  assert.ok(!groups.peerPermStatus(g.id, 'P99', 'x', 'abcd1234ffff', true));
  assert.ok(groups.peerPermStatus(g.id, 'P15', '15', 'ABCD1234ffff', true));
  assert.equal(g.status['P15/abcd1234'], '等你在 15 上确认');
  // 镜像那边：转给主群
  const { groups: g2, ops: ops2 } = setup(async () => ({ ok: true }));
  const snap = groups.snapshotFor(g.id, 'P15');
  const mg = g2.applyMirror('P15', snap);
  g2.permOpen(mg.id, 'abcd1234ffff', '前端', { t: 'perm.request', requestId: 'r3', toolUseID: 't3', name: 'Bash' });
  assert.ok(ops2.some(o => o.peerId === 'P15' && o.body.op === 'permstat' && o.body.on === true && o.body.sid === 'abcd1234ffff'));
});

test('附件：存进群目录，投递给本机成员带路径、协同成员只带名字；镜像发的附件主群分段拉过来；镜像缺的从主群拉', async () => {
  const mk = (peerOp) => new Groups({ dir: tmp(), retryMs: 10, syncDelay: 0, deliver: async (m, text, o) => { got.push({ key: m.key, text, o }); return { ok: true, reply: '收到' }; }, peerOp });
  const got = [];
  let host, mir;
  host = mk(async (pid, b) => { if (b.op === 'sync') { mir.applyMirror('HOST', b.group); return { ok: true }; } if (b.op === 'attget') return mir.attChunk(fromWire(b.id), 'HOST', b.aid, b.off); return { ok: true }; });
  mir = mk(async (pid, b) => { if (b.op === 'post') return { ok: await host.peerPost(fromWire(b.id), 'P15', b.text, '15', b.att) }; if (b.op === 'attget') return host.attChunk(fromWire(b.id), 'P15', b.aid, b.off); return { ok: true }; });
  const g = host.create({ members: [M('s1', '后端'), M('abcd1234', '前端', { peerId: 'P15', peerName: '15' })] });
  await flush();
  const big = Buffer.alloc(1300 * 1024, 7);   // 超过一段，要分段拉
  const a1 = host.saveAtt(g.id, { kind: 'image', name: '图片.png', ext: 'png', buf: Buffer.from('PNG') });
  const a2 = host.saveAtt(g.id, { kind: 'file', name: '说明.pdf', buf: big });
  assert.match(a2.aid, /^[0-9a-f]{16}\.pdf$/); assert.equal(a2.size, big.length);
  assert.ok(host.post(g.id, '@全体 看下', { att: [a1, a2] }));
  await flush(); await flush();
  const loc = got.find(x => x.key === 's1'), rem = got.find(x => x.key === 'P15/abcd1234');
  assert.ok(loc.text.includes(host.attFile(g.id, a2.aid)), '本机成员拿到本机路径');
  assert.ok(rem.text.includes('说明.pdf') && !rem.text.includes(host.attDir(g.id)), '协同成员只有名字');
  assert.equal(rem.o.att.length, 2);
  assert.ok(fs.readFileSync(host.logFile(g.id), 'utf8').includes(host.attFile(g.id, a1.aid)), '群记录带附件路径');
  // 镜像那边从主群拉
  const mg = mir.get(g.id);
  assert.ok(mg.items.at(-3).att || mg.items.some(it => it.att?.length));
  const f = await mir.fetchAtt(g.id, 'HOST', a2);
  assert.ok(fs.readFileSync(f).equals(big));
  assert.equal(mir.attChunk(g.id, 'P99', a2.aid, 0).ok, false, '别的对方拿不到');
  // 镜像里发附件：主群先拉过来再贴
  const a3 = mir.saveAtt(g.id, { kind: 'file', name: 'x.txt', buf: Buffer.from('hello') });
  assert.ok(mir.post(g.id, '', { att: [a3] }));
  await flush(); await flush(); await flush();
  const it = g.items.find(x => x.att?.some(a => a.aid === a3.aid));
  assert.ok(it && it.via === '15');
  assert.equal(fs.readFileSync(host.attFile(g.id, a3.aid), 'utf8'), 'hello');
  host.dissolve(g.id);
  assert.ok(!fs.existsSync(host.attDir(g.id)));
});

test('成员回复带附件：本机回复直接带 att；协同成员 202 后的回复先把附件拉过来再贴', async () => {
  let host, mem;
  const mk = (deliver, peerOp) => new Groups({ dir: tmp(), retryMs: 10, syncDelay: 0, deliver, peerOp });
  host = mk(async m => {
    if (m.peerId) return { accepted: true, msgId: 'm1' };
    return { ok: true, reply: '图来了', att: [host.saveAtt(g.id, { kind: 'image', name: 'a.png', buf: Buffer.from('img') })] };
  }, async (pid, b) => { if (b.op === 'sync') { mem.applyMirror('HOST', b.group); return { ok: true }; } if (b.op === 'attget') return mem.attChunk(fromWire(b.id), 'HOST', b.aid, b.off); return { ok: true }; });
  mem = mk(async () => ({ ok: true }), async () => ({ ok: true }));
  const g = host.create({ members: [M('s1', '后端'), M('abcd1234', '前端', { peerId: 'P15', peerName: '15' })] });
  host.post(g.id, '@后端 发图');
  for (let i = 0; i < 5; i++) await flush();
  const r1 = g.items.find(x => x.kind === 'gm' && x.who === 's1');
  assert.equal(r1.text, '图来了'); assert.equal(r1.att[0].kind, 'image');
  host.post(g.id, '@前端 发文件');
  for (let i = 0; i < 5; i++) await flush();
  const a = mem.saveAtt(g.id, { kind: 'file', name: 'r.txt', buf: Buffer.from('report') });
  assert.ok(host.remoteReply(g.id, 'P15', 'm1', '回复 m1\n', [a]));
  for (let i = 0; i < 10; i++) await flush();
  const r2 = g.items.find(x => x.kind === 'gm' && x.who === 'P15/abcd1234');
  assert.equal(r2.text, ''); assert.equal(r2.att[0].name, 'r.txt');
  assert.equal(fs.readFileSync(host.attFile(g.id, a.aid), 'utf8'), 'report');
});

test('成员的会话 id（朗读用成员自己的声音）：只给本机网页、只给本机成员；发给协同对方的快照里没有', async () => {
  const host = setup(async () => ({ ok: true, reply: '收到' }));
  const g = host.groups.create({ members: [M('s1', '后端'), M('abc12345', '需求', { peerId: 'P15' })] });
  assert.deepEqual(g.membersView().map(m => m.sid), ['s1', undefined]);
  host.groups.post(g.id, '@后端 hi');
  await flush(); await flush();
  const gm = g.history().items.find(x => x.kind === 'gm');
  assert.equal(gm.who.sid, 's1');
  await flush();
  const snap = host.ops.filter(o => o.body.op === 'sync').at(-1).body.group;
  assert.ok(snap.members.every(m => !('sid' in m) || m.sid === undefined));
  assert.ok(snap.items.every(x => !x.who || x.who.sid === undefined));
});

test('群头像：仓库预设图同步给群里所有电脑（哪边换都行）；本机图 / 上传图不同步；没换的同步不盖掉本机自己的', async () => {
  const avs = { host: [], mir: [] };
  let host, mir;
  host = new Groups({ dir: tmp(), syncDelay: 0, deliver: async () => ({ ok: true, reply: 'r' }), onAv: (g, av) => avs.host.push(av),
    peerOp: async (pid, b) => { if (b.op === 'sync') { mir.applyMirror('HOST', b.group); return { ok: true }; } return { ok: true }; } });
  mir = new Groups({ dir: tmp(), syncDelay: 0, deliver: async () => ({ ok: true }), onAv: (g, av) => avs.mir.push(av),
    peerOp: async (pid, b) => { if (b.op === 'av') return { ok: host.peerAv(fromWire(b.id), 'P15', b.av) }; return { ok: true }; } });
  const g = host.create({ members: [M('s1', '后端'), M('abcd1234', '前端', { peerId: 'P15', peerName: '15' })] });
  await flush(); await flush();
  assert.ok(mir.get(g.id));
  // 主群换预设图：镜像收到
  assert.equal(host.setAv(g.id, 'p/xiyou/x-a.png'), true);
  await flush(); await flush();
  assert.deepEqual(avs.mir, ['p/xiyou/x-a.png']);
  // 本机图 / 上传图：不同步
  assert.equal(host.setAv(g.id, 'l/qq/1.png'), false);
  assert.equal(mir.setAv(g.id, 'u/0123456789abcdef.png'), false);
  // 之后普通的同步（发消息）不再盖一遍
  await host.post(g.id, '@后端 hi'); await flush(); await flush();
  assert.deepEqual(avs.mir, ['p/xiyou/x-a.png']);
  // 镜像这边换预设图：转给主群，主群写进本机、再发回给大家
  assert.equal(mir.setAv(g.id, 'p/cartoon/c-b.png'), true);
  await flush(); await flush();
  assert.deepEqual(avs.host, ['p/cartoon/c-b.png']);
  assert.equal(host.get(g.id).av, 'p/cartoon/c-b.png');
  assert.equal(mir.get(g.id).av, 'p/cartoon/c-b.png');
  // 不在群里的对方不能改
  assert.equal(host.peerAv(g.id, 'POTHER', 'p/x/y.png'), false);
});

test('建议回复：成员的建议也贴到群；没 @ 人且不是主理人就补 @它；用户发言后清掉', async () => {
  const { groups } = setup(async () => ({ ok: true, reply: 'ok' }));
  const g = groups.create({ members: [M('s1', '后端'), M('s2', '前端')], host: 's1' });
  const got = []; groups.get(g.id).subscribe({ readyState: 1, send: s => got.push(JSON.parse(s)) });
  assert.ok(groups.suggest(g.id, '前端', '按第 2 种改'));
  assert.equal(g.sug, '@前端 按第 2 种改');
  assert.deepEqual(got.at(-1), { t: 'suggest', text: '@前端 按第 2 种改', sessionId: g.id });
  groups.suggest(g.id, '前端', '@后端 先改接口');
  assert.equal(g.sug, '@后端 先改接口', '自己写了 @ 就不补');
  groups.suggest(g.id, '后端', '继续');
  assert.equal(g.sug, '继续', '主理人的不补 @');
  assert.ok(!groups.suggest(g.id, '后端', '  '));
  groups.post(g.id, '好');
  assert.equal(g.sug, null);
});

test('本机成员主动说话：贴进群、@ 谁转给谁、不等回复；不是成员不收；不影响它没看过的消息', async () => {
  const { groups, calls } = setup(async () => ({ ok: true, reply: '收到' }));
  const g = groups.create({ members: [M('s1', '后端'), M('s2', '前端')] });
  assert.equal(groups.say(g.id, 's9', 'hi').ok, false);
  assert.equal(groups.say('gp:00000000', 's1', 'hi').ok, false);
  assert.equal(groups.say(g.id, 's1', '  ').ok, false);
  assert.deepEqual(groups.say(g.id, 's1', '跑完了'), { ok: true, to: [] });
  await flush();
  assert.equal(calls.length, 0, '没 @ 人不触发');
  groups.post(g.id, '大家看下');
  assert.deepEqual(groups.say(g.id, 's1', '@前端 @后端 接口好了'), { ok: true, to: ['前端'] });
  for (let i = 0; i < 5; i++) await flush();
  assert.equal(calls.length, 1); assert.equal(calls[0].o.asUser, false);
  assert.ok(!(g.seen[g.members[0].key] > 0), '主动说话不算看过前面的');
  assert.deepEqual(groups.groupsOf('s1'), [{ id: toWire(g.id), name: g.title, self: '后端', members: ['后端', '前端'] }]);
  assert.deepEqual(groups.groupsOf('s9'), []);
});

test('主动说话的频率上限：每个成员 10 条、整个群 30 条；协同成员同样算', async () => {
  const { groups } = setup(async () => ({ ok: true, reply: 'x' }));
  const g = groups.create({ members: [M('s1', 'a1'), M('s2', 'b1'), M('s3', 'c1'), M('abc12345', 'd1', { peerId: 'P15' })] });
  for (const s of ['s1', 's2']) for (let i = 0; i < 10; i++) assert.ok(groups.say(g.id, s, 'm' + i).ok);
  assert.match(groups.say(g.id, 's1', 'more').error, /太勤/);
  for (let i = 0; i < 10; i++) assert.equal(groups.remoteReply(g.id, 'P15', '', 'r' + i, undefined, 'abc12345'), true);
  assert.match(groups.remoteReply(g.id, 'P15', '', 'more', undefined, 'abc12345'), /太勤/);
  assert.match(groups.say(g.id, 's3', 'hi').error, /一共最多/);
  g.says.forEach(x => { x.at -= 11 * 60e3; });
  assert.ok(groups.say(g.id, 's1', '过了时间窗').ok);
});

test('回群消息的那一轮里主动说话：跳数接着算，到上限不再转', async () => {
  let groups, g, n = 0;
  ({ groups } = setup(async m => { n++; groups.say(g.id, m.id, '@' + (m.id === 's1' ? '前端' : '后端') + ' 接着'); return { ok: true, reply: '好' }; }));
  g = groups.create({ members: [M('s1', '后端'), M('s2', '前端')] });
  groups.post(g.id, '@后端 开始');
  for (let i = 0; i < 40; i++) await flush();
  assert.equal(n, 6);   // 用户那一次 + 转 5 次
  assert.ok(g.items.some(x => x.kind === 'sys' && /转发上限/.test(x.text)));
});

test('协同成员写明 say：有一条在等它回复也不当成回复，真的回复照样收', async () => {
  const { groups } = setup(async m => m.peerId ? { accepted: true, msgId: 'm-1' } : { ok: true, reply: 'x' });
  const g = groups.create({ members: [M('s1', '后端'), M('abc12345', '需求', { peerId: 'P15' })] });
  groups.post(g.id, '@需求 整理一下'); await flush();
  assert.equal(groups.remoteReply(g.id, 'P15', '', '还在弄', undefined, 'abc12345', true), true);
  await flush();
  assert.equal(g.items.at(-1).text, '还在弄');
  assert.ok(g.pending['m-1']); assert.match(Object.values(g.status).join(), /稍后到/);
  assert.equal(groups.remoteReply(g.id, 'P15', 'm-1', '回复 m-1\n好了', undefined, 'abc12345'), true);
  await flush();
  assert.equal(g.items.at(-1).text, '好了');
});

test('镜像那边认得出自己的会话在哪个群', () => {
  const host = setup(async () => ({ ok: true, reply: 'x' })).groups, other = setup(async () => ({ ok: true })).groups;
  const g = host.create({ name: '测试', members: [M('s1', '后端'), M('abc12345', '需求', { peerId: 'P15' }), M('zzz12345', '别家', { peerId: 'P7' })] });
  const snap = host.snapshotFor(g.id, 'P15');
  assert.deepEqual(snap.members.map(m => m.mid), [undefined, 'abc12345', undefined]);
  other.applyMirror('HOST', snap);
  assert.equal(other.groupsOf('abc12345-1111-2222')[0].self, '需求');
  assert.deepEqual(other.groupsOf('s1'), []);
  assert.equal(other.say(g.id, 'abc12345', 'hi').ok, false, '镜像不直接贴，由 server 转给主群');
});
