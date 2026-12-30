// 会话解剖：把一个会话按「轮」拆开（一轮 = 用户发的一句话，到下一句话之前），
// 每轮里有几步（模型调用）、调了哪些工具、花了多少 token / 时间，给用户看每句提示词让 AI 花了多少力气。
// Claude 读 ~/.claude/projects 下的会话文件（jsonl）；DeepSeek 读 dsh 的会话记录；kuAi 读它自己的会话文件（data/kuai-sessions/<id>.json）。
// 数字纪律：只用记录里实报的数；拿不到的不补 0、不估、不摊（缓存读 / 缓存写全程没上报过就标 known=false，页面显示 --）。
// 四桶：inp 未命中输入 · cr 缓存读 · cw 缓存写 · out 输出（含思考 think）。合计 = 四桶相加；上下文大小 = inp + cr + cw。
import fs from 'node:fs';
import { relPath } from '../util.mjs';

// 用户说的话、每一步的输出、最后的回复都原样给全文（不截、不并空白）；只有工具的一句话摘要截短
const BRIEF = 110, FILES_MAX = 30, WAIT_MS = 30 * 60e3;
const snip = (s, n) => { s = String(s || '').replace(/\s+/g, ' ').trim(); return s.length > n ? s.slice(0, n - 1) + '…' : s; };
const num = (v) => (v == null || v === '' ? null : Number(v) || 0);
// 消息内容里的文字：字符串原样；块数组取 text 块，空一行拼起来
const textOf = (c) => (typeof c === 'string' ? c : Array.isArray(c) ? c.filter((x) => x && x.type === 'text').map((x) => x.text || '').join('\n\n') : '');
const noReminders = (t) => t.replace(/<system-reminder>[\s\S]*?<\/system-reminder>/g, '').trim();
// 一步的输出文字接上一段
const addText = (s, t) => { s.text += (s.text ? '\n\n' : '') + t; s.chars += t.length; };
// 一次工具调用（ms / size / err 等结果回来再填；at 是调用时刻，算完耗时就删掉）
const newTool = (name, input, at) => ({ name: name || '?', brief: toolBrief(name, input), ms: 0, size: 0, err: false, at });

// jsonl 一行用户记录 → 用户真正发的那句话；工具结果、系统注入、斜杠命令（/compact 等）及其输出、打断提示都不算（返回空）
export function userTextOf(e) {
  if (!e || e.type !== 'user' || e.isMeta || e.isCompactSummary || e.isSidechain) return '';
  const c = e.message && e.message.content;
  let t = '', img = false;
  if (typeof c === 'string') t = c;
  else if (Array.isArray(c)) {
    if (c.some((x) => x && x.type === 'tool_result')) return '';
    for (const x of c) { if (x && x.type === 'text') t += (t ? '\n\n' : '') + (x.text || ''); else if (x && x.type === 'image') img = true; }
  }
  t = noReminders(t);
  if (sysLike(t)) return '';
  return t || (img ? '[图片]' : '');
}
// 不是用户说的话：斜杠命令及其输出、后台任务通知、打断提示
const sysLike = (t) => /^<(local-command|command-|bash-|task-notification|agent-message)/.test(t) || /^\[(Request interrupted|SYSTEM NOTIFICATION)/.test(t);

// 工具调用的一句话：Bash 给命令，读写文件给路径，子代理给任务，其它给第一个字符串参数
export function toolBrief(name, input) {
  const o = input && typeof input === 'object' ? input : {};
  const n = String(name || '');
  const pick = (...ks) => { for (const k of ks) if (typeof o[k] === 'string' && o[k].trim()) return o[k]; return ''; };
  let s = '';
  if (/^bash$/i.test(n)) s = pick('command');
  else if (/^(read|write|edit|multiedit|notebookedit)$/i.test(n)) s = pick('file_path', 'path', 'notebook_path');
  else if (/^(glob|grep)$/i.test(n)) s = pick('pattern') + (o.path ? '  ' + o.path : '');
  else if (/^(agent|task)$/i.test(n)) s = pick('description', 'prompt');
  else if (/^(webfetch|websearch|toolsearch|fetchurl)$/i.test(n)) s = pick('url', 'query');
  else if (/^(skill)$/i.test(n)) s = pick('skill', 'name');
  if (!s) { for (const k of Object.keys(o)) { const v = o[k]; if (typeof v === 'string' && v.trim()) { s = v; break; } } }
  if (!s && Object.keys(o).length) { try { s = JSON.stringify(o); } catch {} }
  return snip(s, BRIEF);
}
// 工具按用途归类：读文件 / 改文件 / 跑命令 / 子代理 / 其它（给「这一轮做了什么」用）
export function toolKind(name) {
  const n = String(name || '');
  if (/^bash$/i.test(n)) return 'cmd';
  if (/^(read|glob|grep)$/i.test(n)) return 'read';
  if (/^(write|edit|multiedit|notebookedit)$/i.test(n)) return 'write';
  if (/^(agent|task)$/i.test(n)) return 'agent';
  if (/^askuserquestion$/i.test(n) || /^ask[_-]?user/i.test(n)) return 'ask';
  return 'other';
}

function newTurn(at, text, extra) {
  return { i: 0, at, endAt: at, durMs: 0, text: String(text || ''), chars: String(text || '').length, images: 0, steps: [], asks: 0, retries: 0, interrupted: false, compact: null, ...extra };
}
function newStep(at, model) { return { at, model: model || '', inp: 0, cr: null, cw: null, out: 0, think: 0, latMs: 0, text: '', chars: 0, tools: [], stop: '' }; }

// 各轮算完后的汇总；轮的序号、每轮小计也在这里补
function finish(turns, extra, cwd) {
  const toolsBy = new Map(); const models = new Set();
  const S = { turns: turns.length, steps: 0, tools: 0, inp: 0, cr: 0, cw: 0, out: 0, think: 0, total: 0, crKnown: false, cwKnown: false, durMs: 0, waitMs: 0, longestMs: 0, longestTurn: 0, compactions: 0, subagents: 0, errors: 0, interrupted: 0, maxCtx: 0, ctxLast: null, reads: 0, writes: 0, cmds: 0, firstAt: null, lastAt: null };
  turns.forEach((t, i) => {
    t.i = i + 1;
    t.nSteps = t.steps.length; t.nTools = 0; t.inp = 0; t.cr = 0; t.cw = 0; t.out = 0; t.think = 0; t.ctx = 0; t.crLast = null; t.errors = 0; t.subagents = 0;
    const reads = new Set(), writes = new Set(); let cmds = 0, wait = 0;
    for (const s of t.steps) {
      s.ctx = s.inp + (s.cr || 0) + (s.cw || 0); s.total = s.ctx + s.out;
      t.inp += s.inp; t.out += s.out; t.think += s.think;
      if (s.cr != null) { t.cr += s.cr; S.crKnown = true; t.crLast = s.cr; }
      if (s.cw != null) { t.cw += s.cw; S.cwKnown = true; }
      if (s.ctx > t.ctx) t.ctx = s.ctx;
      if (s.model) models.add(s.model);
      for (const u of s.tools) {
        delete u.at; t.nTools++; toolsBy.set(u.name, (toolsBy.get(u.name) || 0) + 1); if (u.err) t.errors++;
        const k = toolKind(u.name); u.kind = k;
        if (k === 'ask' || u.ms > WAIT_MS) { wait += u.ms; u.wait = true; }
        if ((k === 'read' || k === 'write') && u.brief) u.brief = relPath(u.brief, cwd);
        if (k === 'agent') t.subagents++; else if (k === 'cmd') cmds++; else if (k === 'read' && u.brief) reads.add(u.brief); else if (k === 'write' && u.brief) writes.add(u.brief);
      }
    }
    t.total = t.inp + t.cr + t.cw + t.out;
    t.reads = reads.size; t.writes = writes.size; t.cmds = cmds; t.files = [...writes].slice(0, FILES_MAX).map((f) => relPath(f, cwd));
    const last = t.steps[t.steps.length - 1];
    t.reply = last ? last.text : ''; t.replyChars = last ? last.chars : 0;
    if (last) S.ctxLast = last.ctx;
    t.waitMs = wait; t.durMs = Math.max(0, (t.endAt || t.at) - t.at - wait);
    S.steps += t.nSteps; S.tools += t.nTools; S.inp += t.inp; S.cr += t.cr; S.cw += t.cw; S.out += t.out; S.think += t.think; S.durMs += t.durMs; S.waitMs += t.waitMs;
    S.errors += t.errors; S.subagents += t.subagents; S.reads += t.reads; S.writes += t.writes; S.cmds += t.cmds;
    if (t.interrupted) S.interrupted++; if (t.compact) S.compactions++;
    if (t.ctx > S.maxCtx) S.maxCtx = t.ctx;
    if (t.durMs > S.longestMs) { S.longestMs = t.durMs; S.longestTurn = t.i; }
  });
  S.total = S.inp + S.cr + S.cw + S.out;
  S.toolsBy = [...toolsBy.entries()].sort((a, b) => b[1] - a[1]).slice(0, 12);
  S.models = [...models];
  S.firstAt = turns.length ? turns[0].at : null; S.lastAt = turns.length ? turns[turns.length - 1].endAt : null;
  return { summary: { ...S, ...extra }, turns };
}

const sizeOf = (c) => {
  if (typeof c === 'string') return c.length;
  if (!Array.isArray(c)) return c == null ? 0 : JSON.stringify(c).length;
  let n = 0; for (const x of c) { if (!x) continue; if (x.type === 'text') n += (x.text || '').length; else if (x.type === 'image') n += 0; else n += JSON.stringify(x).length; }
  return n;
};

// ---------- Claude：逐行读会话文件 ----------
function claudeState() { return { turns: [], cur: null, step: null, stepId: null, lastTs: 0, pending: new Map(), bills: new Map() }; }
function claudeExtra(st) {
  // Claude Code 自己记的账（cost-state）：每个进程各自累计、退出时写（同一 startTime 只取最后一条），各进程相加；含子代理；被杀掉的进程没记账
  if (!st.bills.size) return { bill: null };
  const o = { inp: 0, cr: 0, cw: 0, out: 0, total: 0, source: 'Claude Code 记账（' + st.bills.size + ' 个进程相加，含子代理；进程退出时才记，被杀掉的没记）' };
  let la = 0, lr = 0;
  for (const b of st.bills.values()) {
    for (const m of Object.values(b.modelUsage || {})) { o.inp += m.inputTokens || 0; o.cr += m.cacheReadInputTokens || 0; o.cw += m.cacheCreationInputTokens || 0; o.out += m.outputTokens || 0; }
    la += b.totalLinesAdded || 0; lr += b.totalLinesRemoved || 0;
  }
  o.total = o.inp + o.cr + o.cw + o.out;
  return { bill: o, linesAdded: la, linesRemoved: lr };
}
// 从 c.pos 起读到文件末尾，整行整行喂给 claudeLine；c.pos 停在最后一个读完的行后面。
// 最后一行没有换行：能解析就算（并往前推进），不能解析 = 还没写完，留给下次
async function claudeFeed(c, file, size) {
  const feed = (buf) => {
    if (buf[0] !== 0x7b) return true;   // 不是 { 开头的不是记录
    let e; try { e = JSON.parse(buf.toString('utf8')); } catch { return false; }
    claudeLine(c.st, e); return true;
  };
  let parts = [], held = 0;   // 还没凑成一行的字节
  if (size > c.pos) for await (const chunk of fs.createReadStream(file, { start: c.pos, end: size - 1, highWaterMark: 256 * 1024 })) {
    let from = 0, nl;
    while ((nl = chunk.indexOf(10, from)) >= 0) {
      const piece = chunk.subarray(from, nl);
      feed(parts.length ? Buffer.concat([...parts, piece]) : piece);
      c.pos += held + piece.length + 1; parts = []; held = 0; from = nl + 1;
    }
    if (from < chunk.length) { parts.push(chunk.subarray(from)); held += chunk.length - from; }
  }
  if (held) { const last = Buffer.concat(parts); if (last[0] === 0x7b && feed(last)) c.pos += held; }
}
export async function dissectClaude(file, cwd) {
  const c = { st: claudeState(), pos: 0 };
  await claudeFeed(c, file, fs.statSync(file).size);
  return finish(c.st.turns, claudeExtra(c.st), cwd);
}

// 带缓存的：记住解析到哪儿了，再打开只读新增的部分；同一个会话正在解剖时再来，等同一份结果。
// 文件换了、变短了、读过的地方对不上（被改写过）就从头来。只放内存：最多留 KEEP 个，闲置 IDLE_MS 就放掉
const KEEP = 4, IDLE_MS = 30 * 60e3, MARK = 256;
const cache = new Map();   // 文件 → { st, pos, ino, mark, timer, busy }
const markAt = (file, pos) => {   // 读到的位置前面那一小段，用来认出文件有没有被改写
  const n = Math.min(MARK, pos), b = Buffer.alloc(n), fd = fs.openSync(file, 'r');
  try { fs.readSync(fd, b, 0, n, pos - n); } finally { fs.closeSync(fd); }
  return b.toString('latin1');
};
export function dissectClaudeCached(file, cwd) {
  let c = cache.get(file);
  if (c && c.busy) return c.busy;
  const stat = fs.statSync(file);
  if (!c || c.ino !== stat.ino || stat.size < c.pos || markAt(file, c.pos) !== c.mark) { if (c) clearTimeout(c.timer); c = { st: claudeState(), pos: 0, ino: stat.ino, mark: '' }; }
  cache.delete(file); cache.set(file, c);   // 最近用的排最后
  for (const [k, v] of cache) { if (cache.size <= KEEP) break; if (!v.busy && v !== c) { clearTimeout(v.timer); cache.delete(k); } }
  clearTimeout(c.timer);
  const from = c.pos;
  c.busy = (async () => {
    try {
      await claudeFeed(c, file, stat.size);
      c.mark = markAt(file, c.pos);
      c.timer = setTimeout(() => { if (cache.get(file) === c) cache.delete(file); }, IDLE_MS); c.timer.unref?.();
      return { ...finish(c.st.turns, claudeExtra(c.st), cwd), read: stat.size - from };
    } catch (e) { if (cache.get(file) === c) cache.delete(file); throw e; } finally { c.busy = null; }
  })();
  return c.busy;
}

// 发给网页的列表：每轮只留数字和一小段预览，逐步记录、全文、回复等点开那一轮再要（?turn=N）。
// 协同 / 本机会话发来的话，开头那段【claclaw …】说明要整段留着，网页靠它显示「来自谁」
const PREVIEW = 160;
export function briefTurn(t) {
  const { steps, reply, files, text, kuai, ...o } = t;
  const head = (/^【claclaw [^】]*】\n?/.exec(text) || [''])[0];
  o.text = head + snip(text.slice(head.length, head.length + 4000), PREVIEW);
  if (kuai) o.kuai = { error: !!kuai.error, parts: kuai.parts, stop: kuai.stop };
  return o;
}

// 同步版（测试用）：传已解析的记录数组
export function dissectClaudeLines(lines, cwd) {
  const st = claudeState();
  for (const e of lines) claudeLine(st, e);
  return finish(st.turns, claudeExtra(st), cwd);
}

// 新开一轮。上一轮的结束时间只由它自己的记录（回复、工具结果……）推进，不算到下一句话之前的空闲
function startTurn(st, at, text, extra) {
  st.cur = newTurn(at, text, extra); st.step = null; st.stepId = null;
  st.lastTs = Math.max(st.lastTs, at);
  st.turns.push(st.cur);
  return st.cur;
}

function claudeLine(st, e) {
  if (!e || typeof e !== 'object' || e.isSidechain) return;
  const ts = e.timestamp ? Date.parse(e.timestamp) || 0 : 0;
  const t = e.type;
  if (t === 'user') {
    const c = e.message && e.message.content;
    if (Array.isArray(c) && c.some((x) => x && x.type === 'tool_result')) {
      if (ts) st.lastTs = Math.max(st.lastTs, ts);
      for (const x of c) {
        if (!x || x.type !== 'tool_result') continue;
        const p = st.pending.get(x.tool_use_id); if (!p) continue;
        const u = p.tool;
        u.size = sizeOf(x.content); u.err = !!x.is_error; if (ts && p.at) u.ms = Math.max(0, ts - p.at);
        st.pending.delete(x.tool_use_id);
      }
      const pd = e.permissionDecision; if (pd && st.cur && /^user/.test(String(pd.source || ''))) st.cur.asks++;
      if (st.cur) st.cur.endAt = Math.max(st.cur.endAt, st.lastTs);
      return;
    }
    const raw = textOf(c);
    if (/^\[Request interrupted/.test(raw.trim())) { if (st.cur) { st.cur.interrupted = true; if (ts) st.lastTs = Math.max(st.lastTs, ts); st.cur.endAt = Math.max(st.cur.endAt, st.lastTs); } return; }
    const text = userTextOf(e);
    if (!text) { if (ts) st.lastTs = Math.max(st.lastTs, ts); return; }
    const tr = startTurn(st, ts || st.lastTs, text, {});
    if (Array.isArray(c)) tr.images = c.filter((x) => x && x.type === 'image').length;
    return;
  }
  if (t === 'attachment') {
    const a = e.attachment;
    if (a && a.type === 'queued_command' && a.prompt) {
      const p = a.prompt, text = noReminders(textOf(p));
      if (text && !sysLike(text)) { const tr = startTurn(st, ts || st.lastTs, text, { queued: true }); if (Array.isArray(p)) tr.images = p.filter((x) => x && x.type === 'image').length; }
    }
    return;
  }
  if (t === 'assistant') {
    const m = e.message; if (!m) return;
    if (!st.cur) startTurn(st, ts || st.lastTs, '', { implicit: true });   // 文件从半截开始（没有用户那句）
    const prevTs = st.lastTs;
    if (ts) st.lastTs = Math.max(st.lastTs, ts);
    let s = st.step;
    if (!s || (m.id && m.id !== st.stepId)) {
      s = newStep(ts || st.lastTs, m.model); s.latMs = ts && prevTs ? Math.max(0, ts - prevTs) : 0;
      st.cur.steps.push(s); st.step = s; st.stepId = m.id || null;
    }
    const u = m.usage;
    if (u) { s.inp = u.input_tokens || 0; s.cr = num(u.cache_read_input_tokens); s.cw = num(u.cache_creation_input_tokens); s.out = u.output_tokens || 0; s.think = (u.output_tokens_details && u.output_tokens_details.thinking_tokens) || 0; }
    if (m.stop_reason) s.stop = m.stop_reason;
    if (m.model && !s.model) s.model = m.model;
    for (const b of Array.isArray(m.content) ? m.content : []) {
      if (!b) continue;
      if (b.type === 'text') addText(s, b.text || '');
      else if (b.type === 'tool_use') { const tool = newTool(b.name, b.input, ts || st.lastTs); s.tools.push(tool); if (b.id) st.pending.set(b.id, { tool, at: tool.at }); }   // 调用时刻另存一份：finish 会删掉 tool.at，接着读新增部分时还要用
    }
    st.cur.endAt = Math.max(st.cur.endAt, st.lastTs);
    return;
  }
  if (t === 'system') {
    // 压缩、重试这些记录不算这一轮的干活时间（用户隔了几天 /compact，不能把上一轮算成几天）
    if (ts) st.lastTs = Math.max(st.lastTs, ts);
    if (e.subtype === 'compact_boundary') {
      const c = e.compactMetadata || {};
      if (!st.cur) startTurn(st, ts || st.lastTs, '', { implicit: true });
      st.cur.compact = { pre: c.preTokens || 0, post: c.postTokens || 0, trigger: c.trigger || '' };
      st.step = null; st.stepId = null;
    } else if (e.subtype === 'api_error' && st.cur) st.cur.retries++;
    return;
  }
  if (t === 'cost-state' && e.modelUsage) st.bills.set(String(e.startTime || 0), e);
}

// ---------- DeepSeek：dsh 的会话记录（已解析成数组） ----------
export function dissectDs(recs) {
  const st = { turns: [], cur: null, step: null, stepId: null, lastTs: 0, pending: new Map() };
  let model = '', cwd = '';
  for (const r of recs || []) {
    if (!r || typeof r !== 'object') continue;
    const d = r.data || {}, ts = Number(r.time) || 0;
    if (ts) st.lastTs = Math.max(st.lastTs, ts);
    switch (r.type) {
      case 'session': { if (r.cwd) cwd = String(r.cwd); break; }
      case 'request/header': { const m = d.header && d.header.config && d.header.config.model; if (m) model = m; break; }
      case 'user/message': {
        if (!d.source || d.source.kind !== 'user') break;
        const text = textOf(d.content); if (!text.trim()) break;
        const tr = startTurn(st, ts, text, {});
        tr.images = Array.isArray(d.content) ? d.content.filter((x) => x && /image/.test(x.type || '')).length : 0;
        break;
      }
      case 'assistant/message': {
        if (!st.cur) startTurn(st, ts, '', { implicit: true });
        const prevTs = st.prevTs || 0;
        const s = newStep(ts, (d.message && d.message.source && d.message.source.model) || model);
        s.latMs = ts && prevTs ? Math.max(0, ts - prevTs) : 0;
        const u = d.usage || {};
        s.inp = Number(u.inputTokens) || 0; s.cr = num(u.cacheReadTokens); s.cw = num(u.cacheWriteTokens);
        s.out = Number(u.outputTokens) || 0; s.think = Number(u.reasoningTokens) || 0;
        for (const b of Array.isArray(d.message && d.message.content) ? d.message.content : []) if (b && b.type === 'text') addText(s, b.text || '');
        st.cur.steps.push(s); st.step = s;
        st.cur.endAt = Math.max(st.cur.endAt, ts);
        break;
      }
      case 'tool/call': {
        if (!st.step) break;
        let input = null; try { input = typeof d.arguments === 'string' ? JSON.parse(d.arguments) : d.arguments; } catch {}
        const tool = newTool(d.name, input, ts);
        st.step.tools.push(tool); if (d.callId) st.pending.set(d.callId, tool);
        break;
      }
      case 'tool/result': {
        const m = d.message || {}, id = (m.source && m.source.callId) || (Array.isArray(m.content) && m.content[0] && m.content[0].toolCallId);
        const u = id && st.pending.get(id); if (!u) break;
        let size = 0, err = false;
        for (const x of Array.isArray(m.content) ? m.content : []) { if (!x) continue; size += sizeOf(x.content != null ? x.content : x.text); if (x.isError || x.is_error) err = true; }
        u.size = size; u.err = err; if (ts && u.at) u.ms = Math.max(0, ts - u.at); delete u.at;
        st.pending.delete(id);
        if (st.cur) st.cur.endAt = Math.max(st.cur.endAt, ts);
        break;
      }
      case 'turn/end': {
        if (!st.cur) break;
        const k = d.reason && d.reason.kind; if (k && k !== 'completed') st.cur.interrupted = true;
        st.cur.endAt = Math.max(st.cur.endAt, ts);
        break;
      }
      case 'compaction/summary': {
        if (!st.cur) startTurn(st, ts, '', { implicit: true });
        st.cur.compact = { pre: 0, post: Number(d.usage && d.usage.outputTokens) || 0, trigger: '' };
        st.step = null;
        break;
      }
      default: break;
    }
    st.prevTs = ts || st.prevTs;
  }
  return finish(st.turns, { model }, cwd);
}

// ---------- Kimi：读会话目录下 agents/main/wire.jsonl ----------
// 一轮从 turn.prompt（origin user）开始；一步 = step.begin…step.end，用量在 step.end.usage；
// 技能加载插进来的 turn.steer 不算用户说的话
export function dissectKimi(recs, cwd) {
  const st = { turns: [], cur: null, step: null, lastTs: 0, pending: new Map() };
  let model = '', reqAt = 0;
  for (const r of recs || []) {
    if (!r || typeof r !== 'object') continue;
    const ts = Number(r.time) || 0;
    if (ts) st.lastTs = Math.max(st.lastTs, ts);
    const ev = r.type === 'context.append_loop_event' ? r.event || {} : null;
    if (!ev) {
      if (r.type === 'turn.prompt') {
        if (r.origin && r.origin.kind && r.origin.kind !== 'user') continue;
        const text = Array.isArray(r.input) ? noReminders(textOf(r.input)) : '';
        const images = Array.isArray(r.input) ? r.input.filter((x) => x && /image/.test(x.type || '')).length : 0;
        if (!text && !images) continue;
        const tr = startTurn(st, ts, text || '[图片]', {}); tr.images = images;
      } else if (r.type === 'llm.request') { reqAt = ts; if (r.model) { model = r.model; if (st.step) st.step.model = model; } }
      else if (r.type === 'turn.ended' && st.cur) {
        if (r.reason && r.reason !== 'completed') st.cur.interrupted = true;
        st.cur.endAt = Math.max(st.cur.endAt, ts);
      } else if (/compact/i.test(r.type || '') && !/token_counting/.test(r.type)) {
        if (!st.cur) startTurn(st, ts, '', { implicit: true });
        if (!st.cur.compact) st.cur.compact = { pre: 0, post: 0, trigger: '' };
      }
      continue;
    }
    switch (ev.type) {
      case 'step.begin': {
        if (!st.cur) startTurn(st, ts, '', { implicit: true });
        st.step = newStep(ts, model); st.cur.steps.push(st.step);
        break;
      }
      case 'content.part': {
        const p = ev.part || {};
        if (st.step && p.type === 'text' && p.text) addText(st.step, p.text);
        break;
      }
      case 'tool.call': {
        if (!st.step) break;
        const tool = newTool(ev.name, ev.args, ts);
        st.step.tools.push(tool); if (ev.toolCallId) st.pending.set(ev.toolCallId, tool);
        break;
      }
      case 'tool.result': {
        const u = ev.toolCallId && st.pending.get(ev.toolCallId); if (!u) break;
        const res = ev.result || {};
        u.size = sizeOf(res.output != null ? res.output : res.content);
        u.err = !!(res.isError || res.is_error || res.error);
        u.ms = Number(res.durationMs) || (ts && u.at ? Math.max(0, ts - u.at) : 0); delete u.at;
        st.pending.delete(ev.toolCallId);
        if (st.cur) st.cur.endAt = Math.max(st.cur.endAt, ts);
        break;
      }
      case 'step.end': {
        const s = st.step; if (!s) break;
        const u = ev.usage || {};
        s.inp = Number(u.inputOther) || 0; s.cr = num(u.inputCacheRead); s.cw = num(u.inputCacheCreation); s.out = Number(u.output) || 0;
        s.latMs = (Number(ev.llmFirstTokenLatencyMs) || 0) + (Number(ev.llmStreamDurationMs) || 0) || (reqAt && ts ? Math.max(0, ts - reqAt) : 0);
        s.stop = ev.finishReason || '';
        if (st.cur) st.cur.endAt = Math.max(st.cur.endAt, ts);
        st.step = null;
        break;
      }
      default: break;
    }
  }
  return finish(st.turns, { model }, cwd || '');
}

// ---------- kuAi：会话文件 { model, messages: [...] } ----------
// 用户那条消息上有 run（这一轮怎么答的：模型、接口和参数、发了几条历史、丢了几条、系统提示、每次请求的明细 calls）；
// 一步 = 一次请求（到了输出上限接着写、400 去掉参数重试都各算一步）。没有 run 的旧记录：只有文字，一条回复算一步
export function dissectKuai(o) {
  const turns = [];
  let cur = null;
  for (const m of (o && Array.isArray(o.messages) ? o.messages : [])) {
    if (!m || typeof m.content !== 'string') continue;
    if (m.role === 'user') {
      if (m.tool) continue;   // 旧版本（还能调工具时）的工具结果
      const r = m.run && typeof m.run === 'object' ? m.run : null;
      cur = newTurn(Number(m.at) || 0, m.content, Array.isArray(m.images) && m.images.length ? { images: m.images.length } : {});
      turns.push(cur);
      if (!r) continue;
      cur.endAt = Math.max(cur.at, Number(r.endAt) || 0);
      for (const c of Array.isArray(r.calls) ? r.calls : []) {
        const s = newStep(Number(c.at) || cur.at, r.model);
        s.cr = num(c.cr); s.cw = num(c.cw);
        s.inp = Math.max(0, (Number(c.inp) || 0) - (s.cr || 0) - (s.cw || 0)); s.out = Number(c.out) || 0; s.think = Number(c.think) || 0;
        s.latMs = Number(c.ms) || 0; s.ttftMs = c.ttftMs == null ? null : Number(c.ttftMs);
        // 生成速度只算第一个字之后的；输出太短（< 8 tok）不算
        const gen = s.ttftMs == null ? 0 : s.latMs - s.ttftMs;
        s.tps = s.out >= 8 && gen > 50 ? Math.round(s.out / gen * 10000) / 10 : null;
        s.stop = c.cancelled ? '停掉了' : c.status && c.status !== 200 ? 'HTTP ' + c.status : c.stop === 'length' ? '到了输出上限' : c.stop === 'stop' ? '写完' : c.stop || '';
        s.err = c.err ? String(c.err) : ''; s.retry = !!c.retry; s.plain = !!c.plain; s.chars = Number(c.chars) || 0;
        // 这次请求模型原样的输出（不剥 <think> 之类的标签）、思考原文、出错时服务返回的原文
        if (typeof c.text === 'string') s.text = c.text;
        if (c.thought) s.thought = String(c.thought);
        if (c.body) s.body = String(c.body);
        if (c.req && typeof c.req === 'object') s.req = { path: String(c.req.path || ''), params: c.req.params || {}, msgs: Array.isArray(c.req.msgs) ? c.req.msgs : [], imgs: Number(c.req.imgs) || 0 };   // 实际发了什么
        cur.steps.push(s);
        if (c.retry) cur.retries++;
      }
      if (r.cancelled) cur.interrupted = true;
      cur.kuai = { api: String(r.api || ''), host: String(r.host || ''), think: !!r.think, noOff: !!r.noOff, maxOut: Number(r.maxOut) || 0, sent: Number(r.sent) || 0, dropped: Number(r.dropped) || 0,
        ...(Number.isInteger(r.tier) ? { tier: r.tier, tierWhy: String(r.tierWhy || '') } : {}), ...(Number(r.ctx) > 0 ? { ctx: Number(r.ctx), ctxGuess: !!r.ctxGuess, budget: Number(r.budget) || 0 } : {}),
        // fill：这一轮是程序认出要用哪个技能、模型只填参数（L1；denied = 要确认的技能、用户没点头）；slips：调用出错的次数
        ...(r.fill && typeof r.fill === 'object' ? { fill: { skill: String(r.fill.skill || ''), cmd: String(r.fill.cmd || ''), ok: !!r.fill.ok, bad: !!r.fill.bad, ...(r.fill.denied ? { denied: true } : {}) } } : {}), ...(Number(r.slips) > 0 ? { slips: Number(r.slips) } : {}),
        // steps：这一轮用了几次技能 / 命令；packed：工具结果快把窗口占满了，后面的没再跑；style：提示的写法（md / xml，短句的不写）
        ...(Number(r.steps) > 0 ? { toolSteps: Number(r.steps) } : {}), ...(r.packed ? { packed: true } : {}), ...(/^(md|xml)$/.test(r.style) ? { style: r.style } : {}),
        sys: String(r.sys || ''), parts: Number(r.parts) || 0, stop: String(r.stop || ''), note: String(r.note || ''), error: String(r.error || '') };
    } else if (m.role === 'assistant' && cur) {
      // 最后的回复 = 存下来的整段（几段续写拼好的）；每一步各自的原文在上面 calls 里。
      // 早一点的 run 没存每步原文，回复放到最后一步上；更早的旧记录没有 run，一条回复补一步，用量、耗时都没记（noStats，页面显示 --）
      cur.replyFull = m.content;
      let s = cur.kuai ? cur.steps[cur.steps.length - 1] : null;
      if (!s) { s = newStep(Number(m.at) || cur.at, m.model || o.model); s.noStats = true; cur.noStats = true; cur.steps.push(s); }
      if (!cur.kuai || !cur.steps.some((x) => x.text)) { s.text = m.content; s.chars = m.content.length; }
      if (!s.model) s.model = m.model || o.model || '';
      if (m.at && !cur.noStats) cur.endAt = Math.max(cur.endAt, Number(m.at));
    }
  }
  const r = finish(turns, {}, (o && o.cwd) || '');
  for (const t of r.turns) {
    if (t.replyFull != null) { t.reply = t.replyFull; t.replyChars = t.replyFull.length; delete t.replyFull; }
  }
  r.summary.noStats = r.turns.filter((t) => t.noStats).length;   // 没记用量、耗时的旧轮数
  r.summary.apiErrors = r.turns.filter((t) => t.kuai && t.kuai.error).length;   // 这一轮最后出错了（额度超限、连不上之类）
  // 模型表现（挑模型用）：每个模型请求几次、出错几次、平均首字 / 生成速度（只算成功、有数的请求）
  const by = new Map();
  for (const t of r.turns) for (const s of t.steps) {
    if (!t.kuai) continue;
    const k = s.model || '?', m = by.get(k) || { model: k, calls: 0, errors: 0, out: 0, ttft: [], tps: [] };
    m.calls++; m.out += s.out;
    if (s.err) m.errors++;
    if (s.ttftMs != null && !s.err) m.ttft.push(s.ttftMs);
    if (s.tps) m.tps.push(s.tps);
    by.set(k, m);
  }
  const avg = (a) => (a.length ? a.reduce((x, y) => x + y, 0) / a.length : null);
  r.summary.kuaiModels = [...by.values()].map((m) => ({ model: m.model, calls: m.calls, errors: m.errors, out: m.out,
    ttftMs: avg(m.ttft) == null ? null : Math.round(avg(m.ttft)), tps: avg(m.tps) == null ? null : Math.round(avg(m.tps) * 10) / 10 })).sort((a, b) => b.calls - a.calls);
  return r;
}
