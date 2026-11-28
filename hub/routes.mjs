// 项目群的接口和页面路由（DSH 插件 lib/index.js 挂在前缀下）。
// 一个 DSH 对话 = 一个群，群 ID 就是 DSH 会话 ID。只管「请求 → 处理」，来源校验和前缀由调用方决定。
import { readFileSync, existsSync, statSync } from 'node:fs';
import { join, extname, isAbsolute, dirname } from 'node:path';
import { homedir } from 'node:os';
import { agentsInstalled } from './agents-check.mjs';
import { createDockerApi } from './docker.mjs';
import { createVaultApi } from './vault.mjs';
import { createDbApi } from './db.mjs';

const UI = import.meta.dirname;
const PAGE_FILES = new Set(['index.html', 'app.js', 'app.css']);
const NL = String.fromCharCode(10); // 换行用字符码，避免写文件的通道吞掉转义
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8' };

export const httpErr = (code, msg) => Object.assign(new Error(msg), { code });
export const json = (res, code, body) => {
  res.writeHead(code, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
  res.end(JSON.stringify(body));
};
const readBody = (req) => new Promise((resolve, reject) => {
  let s = '', over = false;
  req.setEncoding('utf8');
  req.on('data', (d) => {
    if (over) return;
    s += d;
    if (s.length > 1e6) { over = true; reject(httpErr(413, '请求体过大')); req.resume(); }
  });
  req.on('end', () => {
    if (over) return;
    try { resolve(s ? JSON.parse(s) : {}); } catch { reject(httpErr(400, '请求体不是合法 JSON')); }
  });
  req.on('error', reject);
});

const GROUP_ID = /^[\w.:-]{1,120}$/;

// 工作目录：已存在的绝对路径即可，不要求是 git 仓库
function checkDir(raw) {
  const cwd = String(raw ?? '').trim();
  if (!isAbsolute(cwd) || !existsSync(cwd) || !statSync(cwd).isDirectory()) throw httpErr(400, `工作目录不存在或不是绝对路径：${cwd.slice(0, 200)}`);
  return cwd;
}

export function createRoutes({ store, hub, dataPath = '' }) {
  const clients = new Set();
  // 容器连接配置和群聊状态放同一个目录：~/.dsh/fuxing-group/docker.json
  const docker = createDockerApi(join(dataPath ? dirname(dataPath) : join(homedir(), '.dsh', 'fuxing-group'), 'docker.json'));
  const vault = createVaultApi(join(dataPath ? dirname(dataPath) : join(homedir(), '.dsh', 'fuxing-group'), 'vault.json'));
  // 数据库面板：连接配置存 db.json，账号密码引用凭据库（vault.json + 钥匙串）
  const db = createDbApi(join(dataPath ? dirname(dataPath) : join(homedir(), '.dsh', 'fuxing-group'), 'db.json'),
    join(dataPath ? dirname(dataPath) : join(homedir(), '.dsh', 'fuxing-group'), 'vault.json'));

  hub.on('message', (m) => {
    const line = `data: ${JSON.stringify(m)}${NL}${NL}`;
    for (const c of clients) {
      if (c.groupId !== m.groupId) continue;
      try { c.res.write(line); } catch { clients.delete(c); }
    }
  });

  function openEvents(req, res, g) {
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive' });
    res.write(`: ok${NL}${NL}`);
    const c = { res, groupId: g.id };
    clients.add(c);
    const ping = setInterval(() => { try { res.write(`: ping${NL}${NL}`); } catch { /* 已断 */ } }, 25_000);
    ping.unref?.();
    req.on('close', () => { clearInterval(ping); clients.delete(c); });
  }

  async function api(req, res, parts) {
    // 防跨站：写请求必须是 JSON（普通表单无法伪造，跨站 fetch 会触发预检）
    if (!['GET', 'DELETE'].includes(req.method) && !String(req.headers['content-type'] ?? '').toLowerCase().startsWith('application/json')) return json(res, 415, { error: '只接受 JSON' });
    if (parts[1] === 'health' && req.method === 'GET') return json(res, 200, { ok: true, app: 'fuxing-group-plugin', pid: process.pid, data: dataPath });
    // 终端转发：DSH 页面长连着收投递、打完字回执
    if (parts[1] === 'relay' && parts[2] === 'events' && req.method === 'GET') return hub.relay.open(req, res);
    if (parts[1] === 'relay' && parts[2] === 'ack' && req.method === 'POST') return json(res, 200, { ok: hub.relay.ack(await readBody(req)) });
    if (parts[1] === 'relay' && parts[2] === 'status' && req.method === 'GET') return json(res, 200, { online: hub.relay.online() });
    // 右侧终端要用的命令装了没有：页面据此决定开不开页签、要不要弹窗提示
    if (parts[1] === 'agents' && req.method === 'GET') return json(res, 200, agentsInstalled());
    // 容器监控（左侧工具栏鲸鱼图标）：连接配置 + 直连 Docker Engine API
    if (parts[1] === 'docker') {
      const query = new URL(req.url ?? '/', 'http://localhost').searchParams;
      return json(res, 200, await docker(req, parts.slice(2), readBody, query));
    }
    // 凭据库（左侧工具栏钥匙图标）：账号/地址存 vault.json，密码只进钥匙串，接口不返回密码
    if (parts[1] === 'vault') return json(res, 200, await vault(req, parts.slice(2), readBody));
    // 数据库面板（左侧工具栏圆柱图标）：库 → 表 → 字段/前 100 行 + 查询，默认只读
    if (parts[1] === 'db') {
      const query = new URL(req.url ?? '/', 'http://localhost').searchParams;
      return json(res, 200, await db(req, parts.slice(2), readBody, query));
    }
    if (parts[1] !== 'groups' || !parts[2]) return json(res, 404, { error: '没有这个接口' });

    const id = decodeURIComponent(parts[2]);
    if (!GROUP_ID.test(id)) throw httpErr(400, '群 ID 不合法');
    // 打开群：DSH 对话第一次打开「项目群」时自动建，工作目录跟着 DSH 对话走
    if (!parts[3] && req.method === 'PUT') {
      const b = await readBody(req);
      const name = String(b.name ?? '').trim().slice(0, 80) || '项目群';
      return json(res, 200, store.openGroup({ id, cwd: checkDir(b.cwd), name }));
    }
    if (!parts[3] && req.method === 'DELETE') { store.dropGroup(id); return json(res, 200, { ok: true }); }
    const g = store.group(id);
    if (!g) return json(res, 404, { error: '这个对话还没有项目群' });
    if (!parts[3] && req.method === 'GET') return json(res, 200, g);
    if (parts[3] === 'messages' && req.method === 'GET') return json(res, 200, store.messages(g.id));
    if (parts[3] === 'messages' && req.method === 'POST') {
      const b = await readBody(req);
      return json(res, 200, hub.post(g.id, { text: b.text }));
    }
    if (parts[3] === 'tasks' && parts[4] && parts[5] === 'retry' && req.method === 'POST') {
      const b = await readBody(req);
      return json(res, 200, hub.retry(g.id, parts[4], { force: b.force === true }));
    }
    if (parts[3] === 'events' && req.method === 'GET') return openEvents(req, res, g);
    return json(res, 404, { error: '没有这个接口' });
  }

  // 页面文件和后台代码同在一个目录，只放行页面文件，后台源码一律 404
  function page(res, parts, inject = '') {
    const name = parts.length ? parts.join('/') : 'index.html';
    if (!PAGE_FILES.has(name)) return false;
    const file = join(UI, name);
    let body = readFileSync(file);
    if (name === 'index.html' && inject) body = Buffer.from(String(body).replace('</head>', `${inject}</head>`), 'utf8');
    res.writeHead(200, { 'content-type': MIME[extname(file)] ?? 'application/octet-stream', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' });
    res.end(body);
    return true;
  }

  async function handle(req, res, path, { inject = '' } = {}) {
    const parts = String(path || '/').split('/').filter(Boolean);
    try {
      if (parts[0] === 'api') { await api(req, res, parts); return true; }
      return page(res, parts, inject);
    } catch (e) {
      const code = [400, 404, 409, 413].includes(e.code) ? e.code : 400;
      if (!res.headersSent) json(res, code, { error: e.message, ...(code === 409 ? { needConfirm: true } : {}) });
      else res.end();
      return true;
    }
  }

  function close() {
    for (const c of clients) { try { c.res.end(); } catch { /* 已断开 */ } }
    clients.clear();
  }

  return { handle, close };
}
