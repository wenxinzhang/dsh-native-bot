// 等 DSH 回复：发给 DSH 的消息由 DSH 自己的输入框送进对话，这里盯着该对话的会话日志，
// 等到这条消息所在那一轮结束（turn/end），把最后一段文字回复写回项目群。
import { readdirSync, readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { homedir } from 'node:os';
import { zstdDecompressSync } from 'node:zlib';

const ROOT = join(homedir(), '.dsh', 'sessions');
const NL = String.fromCharCode(10);

function logFile(sessionId) {
  try {
    for (const d of readdirSync(ROOT)) {
      const f = join(ROOT, d, sessionId, 'session.v4.jsonl.zstd');
      if (existsSync(f)) return f;
    }
  } catch { /* 没有会话目录 */ }
  return null;
}

function readEvents(file) {
  let text;
  try { text = zstdDecompressSync(readFileSync(file)).toString('utf8'); } catch { return null; } // 正在写，下次再读
  const out = [];
  for (const l of text.split(NL)) { if (!l) continue; try { out.push(JSON.parse(l)); } catch { /* 半行 */ } }
  return out;
}

const textOf = (msg) => (msg?.content ?? []).filter((c) => c.type === 'text').map((c) => c.text).join('').trim();
const norm = (s) => String(s ?? '').replace(/＠/g, '@').replace(/\s+/g, ' ').trim();

// 在日志里找：时间不早于 since、文字和 text 一致的用户消息，它之后第一个 turn/end 前的最后一段文字
export function findReply(events, { text, since }) {
  const want = norm(text);
  let i = events.findIndex((e) => e.type === 'user/message' && e.time >= since - 5000 && e.data?.source?.kind === 'user' && norm(textOf(e.data)) === want);
  if (i < 0) return { state: 'waiting' };
  let last = '';
  for (i += 1; i < events.length; i++) {
    const e = events[i];
    if (e.type === 'assistant/message') { const t = textOf(e.data?.message); if (t) last = t; }
    if (e.type === 'turn/end') return { state: 'done', text: last, reason: e.data?.reason?.kind, turn: e.data?.turn };
  }
  return { state: 'running' };
}

// 轮询直到拿到回复或超时；onReply(text) / onGiveUp(why)
export function watchDshReply({ sessionId, text, since, onReply, onGiveUp, everyMs = 2000, maxMs = 60 * 60 * 1000 }) {
  const t0 = Date.now();
  let seen = false;
  const tick = () => {
    const f = logFile(sessionId);
    const ev = f && readEvents(f);
    if (ev) {
      const r = findReply(ev, { text, since });
      if (r.state !== 'waiting') seen = true;
      if (r.state === 'done') return onReply(r.text || (r.reason && r.reason !== 'completed' ? `（这一轮没有文字回复：${r.reason}）` : '（没有文字回复）'));
    }
    if (Date.now() - t0 > maxMs) return onGiveUp(seen ? 'DSH 一小时内没答完' : 'DSH 对话里没找到这条消息');
    if (!seen && Date.now() - t0 > 60_000) return onGiveUp('DSH 对话里没找到这条消息，可能没送达');
    const h = setTimeout(tick, everyMs); h.unref?.();
  };
  tick();
}
