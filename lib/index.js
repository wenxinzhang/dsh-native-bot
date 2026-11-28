/**
 * @fuxing/dsh-group — 项目群的 DSH 插件（host 半边）。
 *
 * 一个 DSH 对话 = 一个群，群 ID 就是 DSH 会话 ID：
 *   - 在 webServer 上注册前缀路由 `<prefix>/*`：页面文件 + `<prefix>/api/*` 群聊接口与 SSE；
 *   - index.html 的 </head> 前注入 window.__FUXING_API_BASE__，页面据此找到接口；
 *   - 另注册 `/fuxing-group-config`，让 client 半边知道前缀。
 * 消息只通过右侧终端投递（relay），不再在后台另起智能体进程。
 */
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import z from '@deepseek-ai/schemastery'
import { Store } from '../hub/store.mjs'
import { Hub } from '../hub/hub.mjs'
import { createRoutes, json } from '../hub/routes.mjs'

export const name = 'dsh-group'
// 终端启动脚本所在目录：跟着插件走，装在哪都能找到
const BIN_DIR = fileURLToPath(new URL('../bin/', import.meta.url)).replace(/[\\/]+$/, '')
export const inject = []

export const Config = z.object({
  prefix: z.string().description('对外 URL 前缀（页面与接口都挂在这里）。').default('/fuxing-group'),
  data: z.string().description('状态文件路径，支持 ~；留空 = ~/.dsh/fuxing-group/state.json。').default(''),
})

function normalizePrefix(raw) {
  let p = String(raw ?? '').trim() || '/fuxing-group'
  if (!p.startsWith('/')) p = `/${p}`
  p = p.replace(/\/+$/, '')
  return /^\/[A-Za-z0-9_/-]+$/.test(p) ? p : '/fuxing-group'
}

function dataPath(raw) {
  const s = String(raw ?? '').trim()
  if (!s) return join(homedir(), '.dsh', 'fuxing-group', 'state.json')
  return resolve(s.startsWith('~') ? join(homedir(), s.slice(1)) : s)
}

const LOCAL = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1'])

// 有 DSH 的 connection 服务时，交给它判：Host/Origin 白名单（挡 DNS rebinding、跨站）+ 登录口令 cookie。
// 这样 dsh 用 --host 绑局域网地址时，带口令登录过的浏览器也能用项目群；没登录的一律拒绝。
// 没有 connection 服务（旧宿主）时退回下面的「只接受本机」规则。
function guard(req, res, connection) {
  if (connection?.requestRejection) {
    const code = connection.requestRejection(req)
    if (code !== undefined) return json(res, code, { error: '未登录或来源不受信任' }), false
    return true
  }
  return localGuard(req, res)
}

// 只接受本机、同源访问：挡住远程访问、DNS rebinding 和跨站请求
function localGuard(req, res) {
  const remote = req.socket?.remoteAddress
  if (remote && !LOCAL.has(remote)) return json(res, 403, { error: '只接受本机访问' }), false
  const host = req.headers?.host
  try { if (host && !['localhost', '127.0.0.1', '[::1]'].includes(new URL(`http://${host}`).hostname)) return json(res, 421, { error: '只接受本机地址访问' }), false }
  catch { return json(res, 421, { error: '只接受本机地址访问' }), false }
  if (req.headers?.['sec-fetch-site'] === 'cross-site') return json(res, 403, { error: '不接受其它站点发起的请求' }), false
  const origin = req.headers?.origin
  if (origin) {
    try { if (!host || new URL(origin).host !== host) return json(res, 403, { error: '不接受其它站点发起的请求' }), false }
    catch { return json(res, 403, { error: '不接受其它站点发起的请求' }), false }
  }
  return true
}

export function apply(ctx, config = {}) {
  const prefix = normalizePrefix(config.prefix)
  const file = dataPath(config.data)
  const store = new Store(file)
  const hub = new Hub(store)
  const routes = createRoutes({ store, hub, dataPath: file })

  // 插件卸载/宿主退出：关掉推送连接
  ctx.effect(() => () => { routes.close(); hub.relay.close?.() }, 'fuxing-group: close hub')

  ctx.inject(['webServer', 'connection'], (ctx) => {
    const inject = `<script>window.__FUXING_API_BASE__ = ${JSON.stringify(`${prefix}/api`)}</script>`
    async function handler(req, res) {
      if (!guard(req, res, Reflect.get(ctx, 'connection'))) return
      const { pathname } = new URL(req.url ?? '/', 'http://localhost')
      if (pathname === '/fuxing-group-config') return json(res, 200, { ok: true, prefix, bin: BIN_DIR })
      if (pathname !== prefix && !pathname.startsWith(`${prefix}/`)) { res.writeHead(404); res.end(); return }
      // 不带结尾斜杠时跳转，否则页面里的相对路径 app.js / app.css 会解析到上一级
      if (pathname === prefix) { res.writeHead(302, { location: `${prefix}/` }); res.end(); return }
      if (!(await routes.handle(req, res, pathname.slice(prefix.length), { inject }))) { res.writeHead(404); res.end('not found') }
    }
    ctx.effect(() => ctx.webServer.register({ kind: 'prefix', path: prefix, handler }), 'fuxing-group: page + api')
    ctx.effect(() => ctx.webServer.register({ kind: 'exact', path: '/fuxing-group-config', handler }), 'fuxing-group: client prefix discovery')
    ctx.logger?.info?.(`[fuxing-group] ${prefix}/ 已挂载（数据：${file}）`)
  })
}