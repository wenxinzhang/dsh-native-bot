// 终端转发：群消息打进 DSH 右侧的 Claude Code / Codex 终端（和你看到的是同一个进程），
// 回复从它们自己写在磁盘上的会话记录里读，不去截终端屏幕。
// 送字由 DSH 页面完成（终端输入只能从页面那一侧写），所以 DSH 页面要一直开着，收起侧栏没关系。
import { EventEmitter } from 'node:events';
import { existsSync, readdirSync, readFileSync, statSync, openSync, readSync, closeSync } from 'node:fs';
import { join } from 'node:path';
import { homedir } from 'node:os';
import { randomUUID } from 'node:crypto';
import { samePath, alive } from './proc.mjs';

const NL = String.fromCharCode(10);
const CLAUDE = join(homedir(), '.claude');
const CODEX = join(homedir(), '.codex', 'sessions');
// 启动脚本（bin/claude-code、bin/codex-cli）把每个 DSH 对话固定用的会话 ID 记在这里
const AGENTS_DIR = join(homedir(), '.dsh', 'fuxing-group', 'agents');
const SAFE_ID = /^[A-Za-z0-9_-]{1,128}$/;
export function recordedSession(group, agent) {
  if (!SAFE_ID.test(String(group ?? ''))) return null;
  try { return readFileSync(join(AGENTS_DIR, `${group}.${agent}`), 'utf8').trim() || null; } catch { return null; }
}
const ACK_MS = 20_000;
const TURN_MS = Number(process.env.TERMINAL_TURN_TIMEOUT_MS || 30 * 60_000);
const hold = (msg) => Object.assign(new Error(msg), { hold: true });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// 从 offset 起读文件新增部分，按行解析 JSON
function readFrom(file, offset) {
  const size = statSync(file).size;
  if (size <= offset) return { lines: [], offset };
  const fd = openSync(file, 'r');
  try {
    const buf = Buffer.alloc(size - offset);
    readSync(fd, buf, 0, buf.length, offset);
    const s = buf.toString('utf8');
    const end = s.lastIndexOf(NL); // 只取完整的行，半行留到下次
    if (end < 0) return { lines: [], offset };
    const lines = [];
    for (const l of s.slice(0, end).split(NL)) { try { lines.push(JSON.parse(l)); } catch { /* 跳过 */ } }
    return { lines, offset: offset + Buffer.byteLength(s.slice(0, end + 1)) };
  } finally { closeSync(fd); }
}

// ---- Claude Code：右侧终端里的交互进程会在 ~/.claude/sessions/<pid>.json 登记自己的会话 ----
function claudeTerminalSession(cwd, group) {
  const want = recordedSession(group, 'claude');
  const dir = join(CLAUDE, 'sessions');
  if (!existsSync(dir)) return null;
  const hits = [];
  for (const f of readdirSync(dir)) {
    if (!f.endsWith('.json')) continue;
    try {
      const o = JSON.parse(readFileSync(join(dir, f), 'utf8'));
      if (o?.kind === 'interactive' && o.sessionId && o.cwd && samePath(o.cwd, cwd) && alive(o.pid) && (!want || o.sessionId === want)) hits.push(o);
    } catch { /* 正在写 */ }
  }
  return hits.sort((a, b) => (b.startedAt ?? 0) - (a.startedAt ?? 0))[0] ?? null;
}

function claudeFile(sid) {
  const root = join(CLAUDE, 'projects');
  if (!existsSync(root)) return null;
  for (const d of readdirSync(root)) { const f = join(root, d, `${sid}.jsonl`); if (existsSync(f)) return f; }
  return null;
}

const textOf = (content) => Array.isArray(content)
  ? content.filter((c) => c?.type === 'text').map((c) => c.text).join(NL).trim()
  : String(content ?? '').trim();

// ---- Codex：rollout 文件第一行 session_meta 带 cwd 和线程 ID，回合结束写 task_complete ----
function codexRollouts(sinceMs) {
  const out = [];
  for (let back = 0; back < 2; back++) {
    const d = new Date(Date.now() - back * 86_400_000);
    const dir = join(CODEX, String(d.getFullYear()), String(d.getMonth() + 1).padStart(2, '0'), String(d.getDate()).padStart(2, '0'));
    if (!existsSync(dir)) continue;
    for (const f of readdirSync(dir)) {
      if (!f.startsWith('rollout-') || !f.endsWith('.jsonl')) continue;
      const file = join(dir, f);
      try { if (statSync(file).mtimeMs >= sinceMs - 2000) out.push(file); } catch { /* 已删 */ }
    }
  }
  return out;
}

function codexMeta(file) {
  try {
    const first = readFileSync(file, 'utf8').split(NL, 1)[0];
    const o = JSON.parse(first);
    return o?.type === 'session_meta' ? o.payload : null;
  } catch { return null; }
}

// 用户这一条消息的文字：旧版写 event_msg/user_message，新版写 response_item/message(role=user)
function codexUserText(o) {
  const p = o?.payload;
  if (!p) return '';
  if (o.type === 'event_msg' && p.type === 'user_message') return String(p.message ?? '');
  if (o.type === 'response_item' && p.type === 'message' && p.role === 'user' && Array.isArray(p.content)) {
    return p.content.filter((c) => c?.type === 'input_text').map((c) => c.text).join(NL);
  }
  return '';
}

export class Relay extends EventEmitter {
  constructor() {
    super();
    this.clients = new Set(); // 连着的 DSH 页面（SSE）
    this.pending = new Map(); // 等页面回执的投递
  }

  online() { return this.clients.size > 0; }

  // 页面那边：GET relay/events 长连着收投递
  open(req, res) {
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive' });
    res.write(`: ok${NL}${NL}`);
    const c = { res, at: Date.now() };
    this.clients.add(c);
    const ping = setInterval(() => { try { res.write(`: ping${NL}${NL}`); } catch { /* 已断 */ } }, 25_000);
    ping.unref?.();
    req.on('close', () => { clearInterval(ping); this.clients.delete(c); });
  }

  // 页面回执：{ id, ok, error }
  ack({ id, ok, error }) {
    const p = this.pending.get(id);
    if (!p) return false;
    this.pending.delete(id);
    clearTimeout(p.timer);
    if (ok) p.resolve(); else p.reject(hold(`没能打进右侧终端：${String(error ?? '未知原因').slice(0, 200)}`));
    return true;
  }

  // 只发给最近连上的那个页面，避免开了几个 DSH 标签页时重复打字
  send(agent, group, cwd, text) {
    const c = [...this.clients].sort((a, b) => b.at - a.at)[0];
    if (!c) return Promise.reject(hold('DSH 页面没开着，消息打不进右侧终端。打开 DSH（侧栏可以收起），再点「重试」'));
    const id = randomUUID();
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { this.pending.delete(id); reject(hold('DSH 页面 20 秒内没回执，消息可能没打进终端。看一下右侧终端，再点「重试」')); }, ACK_MS);
      this.pending.set(id, { resolve, reject, timer });
      try { c.res.write(`data: ${JSON.stringify({ id, agent, group, cwd, text })}${NL}${NL}`); }
      catch (e) { clearTimeout(timer); this.pending.delete(id); this.clients.delete(c); reject(hold(`推送到 DSH 页面失败：${e.message}`)); }
    });
  }
  // 投递一轮：打进右侧终端，等它自己的会话记录写完本轮。返回和 adapter deliver 一样的形状 { reply, before, after, pid }
  async deliver({ agent, group, cwd, text, onStatus = () => {} }) {
    // 每次投递带一个唯一标记，靠它在会话记录里认出这一轮（群消息开头都一样，hub 后台的 Codex 也写同一个目录）
    const tag = `〔群投递 ${randomUUID().slice(0, 8)}〕`;
    text = `${text}${NL}${tag}`;
    if (agent === 'claude') return this.deliverClaude(group, cwd, text, tag, onStatus);
    if (agent === 'codex') return this.deliverCodex(group, cwd, text, tag, onStatus);
    if (agent === 'antigravity') return this.deliverAntigravity(group, cwd, text, onStatus);
    throw new Error(`未知 Agent：${agent}`);
  }

  // Antigravity：先只做到「打进右侧终端」。它还没登录过，看不到会话记录格式，暂时读不回回复；
  // 登录后照 Claude Code / Codex 的做法从会话记录里读回复
  async deliverAntigravity(group, cwd, text, onStatus) {
    onStatus('starting', '打进右侧 Antigravity 终端');
    await this.send('antigravity', group, cwd, text);
    onStatus('running', '已打进终端');
    return { reply: '（消息已打进右侧 Antigravity 终端，回复请在终端里看；暂时还不能转回群里）', reused: true };
  }

  async deliverClaude(group, cwd, text, key, onStatus) {
    const s = claudeTerminalSession(cwd, group);
    if (!s) throw hold(`这个对话右侧没有正在运行的 Claude Code 终端（目录 ${cwd}）。在 DSH 右侧打开 Claude Code 终端，再点「重试」`);
    let sid = s.sessionId;
    let file = claudeFile(sid);
    let offset = file ? statSync(file).size : 0;
    const since = new Date().toISOString();
    onStatus('starting', `打进右侧 Claude Code 终端（PID ${s.pid}，会话 ${sid.slice(0, 8)}）`);
    await this.send('claude', group, cwd, text);
    onStatus('running', 'Claude Code 正在处理，回复从它的会话记录里读');
    const deadline = Date.now() + TURN_MS;
    let seen = false;
    let last = '';
    while (Date.now() < deadline) {
      await sleep(1000);
      if (!alive(s.pid)) throw hold('右侧 Claude Code 终端在回复前退出了（会自动重启）。等它起来后点「重试」');
      // 会话文件第一次收到消息才建；在终端里 /clear 之后会换成新会话
      const cur = claudeTerminalSession(cwd, group);
      if (cur && cur.sessionId !== sid) { sid = cur.sessionId; file = null; offset = 0; }
      file ??= claudeFile(sid);
      if (!file) continue;
      const r = readFrom(file, offset);
      offset = r.offset;
      for (const o of r.lines) {
        if (!seen) {
          if (o.type === 'user' && textOf(o.message?.content).includes(key)) seen = true;
          continue;
        }
        // 整轮真正结束的标记：Claude Code 每轮最后写一条 turn_duration
        if (o.type === 'system' && o.subtype === 'turn_duration') {
          return { reply: last, before: s.sessionId, after: sid, pid: s.pid, since, reused: true };
        }
        if (o.type !== 'assistant') continue;
        const t = textOf(o.message?.content);
        if (t) last = t;
        // 中间步骤 stop_reason 是 tool_use，整轮结束才是 end_turn
        // 只有思考、还没文字的那条也会标 end_turn，要等到有文字的那条
        if (o.message?.stop_reason === 'end_turn' && last) {
          return { reply: last, before: s.sessionId, after: sid, pid: s.pid, since, reused: true };
        }
      }
    }
    throw hold(`Claude Code ${Math.round(TURN_MS / 60_000)} 分钟内没回完这一轮。看一下右侧终端，再点「重试」`);
  }

  async deliverCodex(group, cwd, text, key, onStatus) {
    const t0 = Date.now();
    // 这个对话记下了 Codex 会话就只看它的记录；还没记下（刚开的新会话）才按目录找
    const want = recordedSession(group, 'codex');
    const mine = (f, m) => (want ? f.endsWith(`${want}.jsonl`) : true) && m?.cwd && samePath(m.cwd, cwd);
    // 记下投递前各会话记录的长度，只看之后新增的部分；新会话的文件从头看
    const offsets = new Map();
    for (const f of codexRollouts(t0 - 86_400_000)) {
      const m = codexMeta(f);
      if (mine(f, m)) offsets.set(f, statSync(f).size);
    }
    onStatus('starting', '打进右侧 Codex 终端');
    await this.send('codex', group, cwd, text);
    onStatus('running', 'Codex 正在处理，回复从它的会话记录里读');
    const deadline = Date.now() + TURN_MS;
    let file = null;
    let offset = 0;
    while (Date.now() < deadline) {
      await sleep(1000);
      if (!file) {
        // 找哪个会话收到了这条消息（hub 自己后台的 Codex 也写同目录，靠消息内容区分）
        for (const f of codexRollouts(t0)) {
          if (!offsets.has(f)) {
            const m = codexMeta(f);
            if (!mine(f, m)) continue;
            offsets.set(f, 0);
          }
          const r = readFrom(f, offsets.get(f));
          const i = r.lines.findIndex((o) => codexUserText(o).includes(key));
          if (i < 0) { offsets.set(f, r.offset); continue; }
          file = f;
          offset = r.offset;
          const done = this.codexDone(r.lines.slice(i + 1));
          if (done !== null) return this.codexResult(file, done);
          break;
        }
        continue;
      }
      const r = readFrom(file, offset);
      offset = r.offset;
      const done = this.codexDone(r.lines);
      if (done !== null) return this.codexResult(file, done);
    }
    throw hold(`Codex ${Math.round(TURN_MS / 60_000)} 分钟内没回完这一轮。看一下右侧终端，再点「重试」`);
  }

  // 本轮结束：task_complete 带最后一条回复；中途被打断（turn_aborted）也算结束
  codexDone(lines) {
    for (const o of lines) {
      if (o.type !== 'event_msg') continue;
      if (o.payload?.type === 'task_complete') return String(o.payload.last_agent_message ?? '').trim();
      if (o.payload?.type === 'turn_aborted') throw hold('Codex 这一轮在右侧终端里被中断了。需要的话点「重试」');
    }
    return null;
  }

  codexResult(file, reply) {
    const m = codexMeta(file);
    const id = m?.id ?? file.match(/([0-9a-f]{8}-[0-9a-f-]{27})\.jsonl$/i)?.[1] ?? null;
    return { reply, before: id, after: id, pid: null, reused: true };
  }
}
