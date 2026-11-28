// 项目群页面：嵌在 DSH 对话的「项目群」tab 里。一个 DSH 对话 = 一个群（?group=DSH 会话 ID）。
// 只做：显示群消息（带 #编号）、@ 点名发送、引用 #N、重发待发。工作目录跟着 DSH 对话走（?cwd=）。
const API = typeof window.__FUXING_API_BASE__ === 'string' ? window.__FUXING_API_BASE__ : '/fuxing-group/api';
const $ = (id) => document.getElementById(id);
const NAMES = { codex: 'Codex', claude: 'Claude Code', antigravity: 'Antigravity', dsh: 'DSH' };
const Q = new URLSearchParams(location.search);
const GROUP = Q.get('group') || '';
// 嵌在 DSH 里（body.embed）：用 DSH 底部输入框发消息，本页只显示
if (Q.get('embed') === '1') document.body.classList.add('embed');
let group = null, msgs = new Map(), es = null, syncing = false, syncAgain = false;

const api = async (path, opt = {}) => {
  const r = await fetch(`${API}${path}`, { ...opt, headers: { 'content-type': 'application/json' } });
  const j = await r.json();
  if (!r.ok) throw Object.assign(new Error(j.error || r.statusText), { status: r.status, needConfirm: !!j.needConfirm });
  return j;
};
const gpath = (p = '') => `/groups/${encodeURIComponent(GROUP)}${p}`;
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const time = (iso) => new Date(iso).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' });
const who = (m) => (m.role === 'user' ? '我' : NAMES[m.agent] ?? esc(m.agent));
// 正文里的 @对象 和 #编号 高亮（先转义再加标签）
const decorate = (s) => esc(s)
  .replace(/(^|[^\w.])(@(?:Codex|Claude Code|Claude|DSH|CC|CX)\b)/gi, '$1<span class="at">$2</span>')
  .replace(/(^|[^\w&])#(\d+)/g, '$1<a class="ref" data-jump="$2">#$2</a>');
// ---- md begin：轻量 Markdown。所有文字先转义，不放行原始 HTML；支持代码块、标题、列表、引用、分割线、粗体、斜体、行内代码、链接 ----
function mdInline(t) {
  return String(t).split(/(`[^`\n]+`)/).map((p, i) => i % 2
    ? `<code>${esc(p.slice(1, -1))}</code>`
    : decorate(p)
      .replace(/\*\*(.+?)\*\*/g, '<strong>$1</strong>')
      .replace(/(^|[^*\w])\*([^*\n]+)\*(?![\w*])/g, '$1<em>$2</em>')
      .replace(/\[([^\]\n]+)\]\((https?:\/\/[^\s)]+)\)/g, '<a href="$2" target="_blank" rel="noopener noreferrer">$1</a>')
  ).join('');
}
function md(src) {
  const out = []; let para = [], list = null;
  const flushP = () => { if (para.length) out.push(`<p>${para.map(mdInline).join('<br>')}</p>`); para = []; };
  const flushL = () => { if (list) out.push(`<${list.tag}>${list.items.map((x) => `<li>${mdInline(x)}</li>`).join('')}</${list.tag}>`); list = null; };
  const flush = () => { flushP(); flushL(); };
  const lines = String(src ?? '').replace(/\r/g, '').split('\n');
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i]; let m;
    if (/^\s*```/.test(l)) {
      flush(); const code = [];
      while (++i < lines.length && !/^\s*```/.test(lines[i])) code.push(lines[i]);
      out.push(`<pre><code>${esc(code.join('\n'))}</code></pre>`); continue;
    }
    if (!l.trim()) { flush(); continue; }
    if ((m = /^(#{1,6})\s+(.*)$/.exec(l))) { flush(); const n = Math.min(m[1].length + 2, 6); out.push(`<h${n}>${mdInline(m[2])}</h${n}>`); continue; }
    if (/^\s*([-*_])(\s*\1){2,}\s*$/.test(l)) { flush(); out.push('<hr>'); continue; }
    if ((m = /^\s*([-*+]|\d+[.)])\s+(.*)$/.exec(l))) {
      flushP(); const tag = /\d/.test(m[1]) ? 'ol' : 'ul';
      if (list && list.tag !== tag) flushL();
      list ??= { tag, items: [] }; list.items.push(m[2]); continue;
    }
    if ((m = /^>\s?(.*)$/.exec(l))) { flush(); out.push(`<blockquote>${mdInline(m[1])}</blockquote>`); continue; }
    flushL(); para.push(l);
  }
  flush();
  return out.join('');
}
// ---- md end

const status = (t) => { $('status').textContent = t || ''; };

function avatar(m) {
  if (m.role === 'user') return '<div class="avatar av-user">我</div>';
  const tag = { codex: 'CX', claude: 'CC', antigravity: 'AG', dsh: 'D' }[m.agent] ?? '?';
  return `<div class="avatar av-${esc(m.agent)}">${tag}</div>`;
}

function render(m) {
  const id = esc(m.id);
  if (m.role === 'task') {
    const last = m.log?.at(-1);
    // 投递顺利完成就不占位置（回复本身就说明送到了）；进行中只留一行小字；出问题才展开完整卡片
    if (m.stage === 'done') return `<div class="task done" id="${id}" hidden></div>`;
    if (!['held', 'failed'].includes(m.stage)) return `<div class="task-mini" id="${id}">${who(m)} · ${esc(last?.label ?? m.stage)}…</div>`;
    const steps = (m.log ?? []).map((l) => `<li>${time(l.at)} ${esc(l.label)}${l.detail ? `：${esc(l.detail)}` : ''}</li>`).join('');
    const warn = m.delivered && ['held', 'failed'].includes(m.stage)
      ? `<div class="warn">⚠ 上次可能已经送达 ${who(m)}。重发前先看一眼右侧终端，避免重复派工。</div>` : '';
    return `<div class="task ${esc(m.stage)}" id="${id}">
      <div class="head"><span>投递给 ${who(m)}</span><span class="badge">${esc(last?.label ?? m.stage)}</span></div>
      <ol>${steps}</ol>
      ${m.reason ? `<div class="reason"><span class="raw">${esc(m.reason)}</span>${warn}</div>` : ''}
      ${['held', 'failed'].includes(m.stage) ? `<div class="actions"><button data-retry="${id}">${m.delivered ? '核对后重发' : '重发'}</button></div>` : ''}
    </div>`;
  }
  const to = m.role === 'user' && m.to ? ` → ${NAMES[m.to] ?? esc(m.to)}` : '';
  return `<div class="msg ${esc(m.role)}" id="${id}" data-no="${esc(m.no)}">${avatar(m)}<div>
    <div class="who"><span class="no">#${esc(m.no)}</span><b>${who(m)}</b>${to} ${time(m.at)}</div>
    <div class="bubble md">${md(m.text)}</div>
    <div class="actions">${m.role === 'user' ? `<button data-copy="${id}">复制</button>` : `<button data-quote="${esc(m.no)}">引用</button>`}</div>
  </div></div>`;
}

// 按 rev 合并：迟到的旧事件不会把卡片退回旧状态
function upsert(m) {
  if (!group || m.groupId !== group.id) return;
  const had = msgs.get(m.id);
  if (had && (had.rev ?? 0) > (m.rev ?? 0)) return;
  msgs.set(m.id, m);
  const html = render(m);
  const old = $(m.id);
  if (old) old.outerHTML = html;
  else { $('list').insertAdjacentHTML('beforeend', html); $('list').scrollTop = 1e9; }
}

async function sync() {
  if (syncing) { syncAgain = true; return; }
  syncing = true;
  try { for (const m of await api(gpath('/messages'))) upsert(m); }
  catch { setTimeout(sync, 3000); }
  finally {
    syncing = false;
    if (syncAgain) { syncAgain = false; sync(); }
  }
}

function listen() {
  es?.close();
  es = new EventSource(`${API}${gpath('/events')}`);
  es.onopen = () => { status(''); sync(); };
  es.onmessage = (ev) => { try { upsert(JSON.parse(ev.data)); } catch { /* 坏事件跳过 */ } };
  es.onerror = () => status('和项目群的连接断了，正在重连…');
}

async function post(text) {
  // 手打的全角 ＠ 统一成半角，后端只认半角 @
  return api(gpath('/messages'), { method: 'POST', body: JSON.stringify({ text: text.replace(/＠/g, '@').trim() }) });
}

async function send() {
  const text = $('input').value;
  if (!group || !text.trim()) return;
  try { await post(text); $('input').value = ''; }
  catch (e) { alert(`发送失败：${e.message}`); }
}
// 重发：先禁用按钮防连点；上次已送达的要二次确认才强制重发
async function retry(taskId, btn) {
  btn.disabled = true;
  const path = gpath(`/tasks/${encodeURIComponent(taskId)}/retry`);
  let ok = false;
  try { await api(path, { method: 'POST', body: '{}' }); ok = true; }
  catch (err) {
    if (err.needConfirm && confirm(err.message)) {
      try { await api(path, { method: 'POST', body: JSON.stringify({ force: true }) }); ok = true; } catch (e2) { alert(e2.message); }
    } else if (!err.needConfirm) alert(err.message);
  } finally { if (!ok) btn.disabled = false; }
}

// 引用 #N：在输入框开头插入「引用 #N 」，发给谁由用户自己 @
function quote(no) {
  // 内嵌在 DSH 里时，把「引用 #N」放进 DSH 底部输入框
  if (window.parent !== window) { window.parent.postMessage({ type: 'fuxing-group-quote', no: String(no) }, window.location.origin); return; }
  const el = $('input');
  const tag = `引用 #${no} `;
  if (!el.value.includes(tag.trim())) el.value = tag + el.value;
  el.focus(); el.setSelectionRange(el.value.length, el.value.length);
}

// 复制自己说的话：原文（不带 Markdown 渲染）进剪贴板。内嵌在 DSH 的 iframe 里可能没有剪贴板权限，退回老办法
async function copyMsg(id, btn) {
  const text = msgs.get(id)?.text ?? '';
  let ok = false;
  try { await navigator.clipboard.writeText(text); ok = true; }
  catch {
    const ta = document.createElement('textarea');
    ta.value = text; ta.setAttribute('readonly', ''); ta.style.cssText = 'position:fixed;left:-9999px;top:0';
    document.body.appendChild(ta); ta.select();
    try { ok = document.execCommand('copy'); } catch { ok = false; }
    ta.remove();
  }
  const old = btn.textContent;
  btn.textContent = ok ? '已复制' : '复制失败';
  setTimeout(() => { btn.textContent = old; }, 1200);
}

document.addEventListener('click', (e) => {
  const t = e.target.closest('button, [data-jump]');
  if (!t) return;
  if (t.dataset.quote) quote(t.dataset.quote);
  if (t.dataset.copy) copyMsg(t.dataset.copy, t);
  if (t.dataset.retry) retry(t.dataset.retry, t);
  if (t.dataset.jump) document.querySelector(`.msg[data-no="${CSS.escape(t.dataset.jump)}"]`)?.scrollIntoView({ behavior: 'smooth', block: 'center' });
});
$('send').onclick = send;


// ---- @ 提及：输入 @ 弹出可 @ 的对象，方向键/回车/Tab 选择，Esc 关闭 ----
// @ 提示菜单：只列出这台电脑上装了的智能体（DSH 一直在）；查不到安装情况时全部显示
const ALL_MENTIONS = [{ label: 'cc', alias: 'claude code', agent: 'claude' }, { label: 'cx', alias: 'codex', agent: 'codex' }, { label: 'agy', alias: 'antigravity', agent: 'antigravity' }, { label: 'DSH', alias: 'dsh' }];
let MENTIONS = ALL_MENTIONS;
api('/agents').then((ok) => { MENTIONS = ALL_MENTIONS.filter((a) => !a.agent || ok[a.agent] !== false); }).catch(() => {});
let mention = null; // { start, items, on }
function mentionQuery() {
  const el = $('input');
  const pos = el.selectionStart;
  const m = /(?<![\w.])[@＠]([^\s@＠]*)$/.exec(el.value.slice(0, pos));
  return m ? { start: pos - m[1].length - 1, q: m[1].toLowerCase().replace(/\s/g, '') } : null;
}
function closeMention() { mention = null; $('mention').classList.add('hidden'); }
function updateMention() {
  const q = mentionQuery();
  if (!q) return closeMention();
  const items = MENTIONS.filter((a) => [a.label, a.alias].some((n) => n.toLowerCase().replace(/\s/g, '').startsWith(q.q)));
  mention = { start: q.start, items, on: 0 };
  $('mention').innerHTML = items.length
    ? items.map((a, i) => `<div class="mi${i === 0 ? ' on' : ''}" data-mention="${i}" role="option">@${esc(a.label)}</div>`).join('')
    : '<div class="empty">没有匹配的对象</div>';
  $('mention').classList.remove('hidden');
}
function moveMention(d) {
  if (!mention?.items.length) return;
  mention.on = (mention.on + d + mention.items.length) % mention.items.length;
  $('mention').querySelectorAll('.mi').forEach((el, i) => el.classList.toggle('on', i === mention.on));
}
function pickMention(i) {
  const a = mention?.items[i];
  if (!a) return;
  // 光标可能已被移走：重新核对 @ 位置，不一致就关掉，避免重复或吞字
  const q = mentionQuery();
  if (!q || q.start !== mention.start) return closeMention();
  const el = $('input');
  const pos = el.selectionStart;
  const ins = `@${a.label} `;
  el.value = el.value.slice(0, mention.start) + ins + el.value.slice(pos);
  const c = mention.start + ins.length;
  closeMention();
  el.focus(); el.setSelectionRange(c, c);
}
$('input').addEventListener('input', updateMention);
$('input').addEventListener('click', updateMention);
$('input').addEventListener('keyup', (e) => { if (['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(e.key)) updateMention(); });
let blurTimer = null;
$('input').addEventListener('blur', () => { blurTimer = setTimeout(closeMention, 150); });
$('input').addEventListener('focus', () => clearTimeout(blurTimer));
$('mention').addEventListener('mousedown', (e) => {
  const it = e.target.closest('[data-mention]');
  if (!it) return;
  e.preventDefault(); pickMention(Number(it.dataset.mention));
});
$('input').addEventListener('keydown', (e) => {
  if (e.isComposing || e.keyCode === 229) return; // 拼音上屏的回车不算
  if (mention) {
    if (e.key === 'ArrowDown') { e.preventDefault(); return moveMention(1); }
    if (e.key === 'ArrowUp') { e.preventDefault(); return moveMention(-1); }
    if (e.key === 'Escape') { e.preventDefault(); return closeMention(); }
    if (((e.key === 'Enter' && !e.shiftKey) || e.key === 'Tab') && mention.items.length) { e.preventDefault(); return pickMention(mention.on); }
  }
  if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); closeMention(); send(); }
});

// ---- 启动：按 DSH 会话 ID 打开（没有就建）这个对话的群 ----
async function boot() {
  if (!GROUP || !Q.get('cwd')) { status('请在 DSH 对话里打开「项目群」tab'); return; }
  try {
    group = await api(gpath(), { method: 'PUT', body: JSON.stringify({ cwd: Q.get('cwd'), name: Q.get('name') || '' }) });
  } catch (e) { status(`项目群打开失败：${e.message}`); return; }
  listen();
  await sync();
}
boot();