// 容器监控：直连 Docker Engine API（docker 命令行用的也是这套接口），不依赖本机装 docker。
// 协议（和截图里的选项对应）：
//   unix          Unix Socket。本机直接连 socket；经 SSH 时在远端跑 `docker system dial-stdio`（docker 自己的 ssh:// 也是这么做的）
//   unix-nc       Unix Socket (nc)。用 `nc -U <socket>` 转发，远端没装 docker 命令也能用
//   unix-sudo-nc  Unix Socket (sudo + nc)。同上，但用 `sudo -n` 提权，适合 socket 只有 root 能读的机器
//   http / https  TCP（2375 / 2376）。经 SSH 时用 `ssh -W` 打隧道；https 暂只支持本机直连
// SSH 一律用系统 ssh（读 ~/.ssh/config 和密钥/agent），开 ControlMaster 复用连接，监控刷新不用每次重新握手。
import { request as httpRequest } from 'node:http'
import { request as httpsRequest } from 'node:https'
import { spawn, spawnSync } from 'node:child_process'
import { readFileSync, writeFileSync, existsSync, mkdirSync, readdirSync, renameSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { homedir } from 'node:os'
import { randomUUID } from 'node:crypto'

const CRLF = String.fromCharCode(13, 10) // 换行用字符码，避免写文件的通道吞掉转义
const bad = (msg, code = 400) => Object.assign(new Error(msg), { code })

export const PROTOCOLS = ['unix', 'unix-nc', 'unix-sudo-nc', 'http', 'https']
export const COLORS = ['red', 'orange', 'yellow', 'green', 'cyan', 'blue', 'purple', 'gray']
const SSH_HOST = /^(?!-)[A-Za-z0-9._@:%\[\]-]{1,200}$/ // 不许以 - 开头，防止被当成 ssh 选项
const SOCK = /^\/[A-Za-z0-9._\/@+-]{1,300}$/ // 只许普通路径字符：要拼进远端命令，不能带引号和空格
const NET_HOST = /^(?!-)[A-Za-z0-9.:\[\]-]{1,200}$/
const SSH_USER = /^(?!-)[A-Za-z0-9._-]{1,64}$/
const SSH_ADDR = /^(?!-)[A-Za-z0-9._:\[\]%-]{1,200}$/ // 地址或 ~/.ssh/config 里的 Host 名，不含 @

/** 旧配置只有一个 ssh 字段（user@host:port 混写），拆成 用户名 / 地址 / 端口。 */
function splitSsh(v) {
  let user = '', host = String(v ?? '').trim(), port = 0
  const at = host.lastIndexOf('@')
  if (at > 0) { user = host.slice(0, at); host = host.slice(at + 1) }
  const m = /^([^:\[\]]+):(\d{1,5})$/.exec(host) || /^\[(.+)\]:(\d{1,5})$/.exec(host)
  if (m) { host = m[1]; port = Number(m[2]) }
  return { user, host, port }
}
const CID = /^[A-Za-z0-9_.-]{1,128}$/

/** 校验并整理一条连接配置；forTest=true 时不要求名称（「测试连接」可以先不填名字）。 */
export function normalize(raw = {}, { forTest = false } = {}) {
  const s = (v, n) => String(v ?? '').trim().slice(0, n)
  const c = {
    id: s(raw.id, 64) || randomUUID(),
    name: s(raw.name, 60),
    color: COLORS.includes(raw.color) ? raw.color : '',
    env: s(raw.env, 20),
    protocol: PROTOCOLS.includes(raw.protocol) ? raw.protocol : 'unix',
    socket: s(raw.socket, 300) || '/var/run/docker.sock',
    host: s(raw.host, 200),
    port: Number(raw.port) || 0,
    via: raw.via === 'ssh' ? 'ssh' : 'local',
    sshUser: s(raw.sshUser, 64),
    sshHost: s(raw.sshHost, 200),
    sshPort: Number(raw.sshPort) || 0,
    note: s(raw.note, 500),
  }
  if (!forTest && !c.name) throw bad('名称不能为空')
  if (c.protocol.startsWith('unix')) {
    if (!SOCK.test(c.socket)) throw bad('Unix Socket 路径要是绝对路径，且不能有空格或引号')
  } else {
    if (!c.host) c.host = c.via === 'ssh' ? '127.0.0.1' : ''
    if (!NET_HOST.test(c.host)) throw bad('主机地址不合法')
    if (!c.port) c.port = c.protocol === 'https' ? 2376 : 2375
    if (!(c.port > 0 && c.port < 65536)) throw bad('端口不合法')
  }
  if (c.via === 'ssh') {
    if (!c.sshHost && raw.ssh) { const o = splitSsh(raw.ssh); c.sshUser ||= o.user; c.sshHost = o.host; c.sshPort ||= o.port }
    if (!c.sshHost) throw bad('SSH 地址不能为空：填 IP / 域名，或 ~/.ssh/config 里的 Host 名')
    if (c.sshHost.includes('@')) throw bad('SSH 地址里不要带 @，用户名请填到「SSH 用户名」')
    // 只有一个冒号 = 把端口或别的东西拼进了地址（IPv6 至少两个冒号）
    if ((c.sshHost.match(/:/g) ?? []).length === 1) throw bad('SSH 地址里不要带冒号：端口请填到「SSH 端口」')
    if (!SSH_ADDR.test(c.sshHost)) throw bad('SSH 地址只能是一个 IP、域名或 Host 名，不能带空格，也不要把端口写进来')
    if (c.sshUser && !SSH_USER.test(c.sshUser)) throw bad('SSH 用户名只能有字母、数字、点、下划线和横线')
    if (c.sshPort && !(c.sshPort > 0 && c.sshPort < 65536)) throw bad('SSH 端口要是 1–65535 的数字')
  } else { c.sshUser = ''; c.sshHost = ''; c.sshPort = 0 }
  c.ssh = c.sshHost // 兼容旧字段
  if (c.via === 'ssh' && c.protocol === 'https') throw bad('HTTPS 暂不支持经 SSH 连接，经 SSH 时请选 HTTP 或 Unix Socket')
  return c
}

const CTL_DIR = join(homedir(), '.dsh', 'fuxing-group')
/**
 * 读 ~/.ssh/config 里每台主机的实际地址和密钥（用 ssh -G 让 ssh 自己解析，含 Include/Match），缓存 60 秒。
 * 用来让「填 IP」和「填主机名」效果一样：同一台机器的密钥只配在 Host 别名上时，填 IP 也能找到。
 */
let aliasCache = { at: 0, list: [] }
function sshAliases() {
  if (Date.now() - aliasCache.at < 60_000) return aliasCache.list
  const list = []
  let names = []
  try { names = discover().sshHosts } catch { /* 读不了配置就当没有 */ }
  for (const name of names.slice(0, 30)) {
    try {
      const r = spawnSync('ssh', ['-G', name], { encoding: 'utf8', timeout: 2000 })
      if (r.status !== 0) continue
      const o = { name, hostname: '', keys: [] }
      for (const line of r.stdout.split(/\r?\n/)) {
        const [k, ...v] = line.split(' '); const val = v.join(' ')
        if (k === 'hostname') o.hostname = val
        else if (k === 'identityfile') { const f = val.replace(/^~(?=\/)/, homedir()); if (existsSync(f)) o.keys.push(f) }
      }
      list.push(o)
    } catch { /* 这一台解析失败就跳过 */ }
  }
  aliasCache = { at: Date.now(), list }
  return list
}

/** 填的是 IP / 域名而不是 Host 名时，找出该用的目标和密钥。 */
function resolveSshTarget(host) {
  const list = sshAliases()
  if (list.some((a) => a.name === host)) return { dest: host, keys: [] } // 本来就是 Host 名，交给 ssh 配置
  const hit = list.find((a) => a.hostname === host)
  if (hit) return { dest: hit.name, keys: [] } // 地址和某台主机一样：直接用那台主机的整套配置
  // 都对不上（比如同一台机器的另一块网卡地址）：把配置里登记过的密钥都带上让 ssh 逐个试
  return { dest: host, keys: [...new Set(list.flatMap((a) => a.keys))].slice(0, 5) }
}

export function sshArgs(c, extra = []) {
  const { dest: host, keys } = resolveSshTarget(c.sshHost)
  extra = [...keys.flatMap((k) => ['-i', k]), ...extra]
  const target = [...(c.sshPort ? ['-p', String(c.sshPort)] : []), ...(c.sshUser ? ['-l', c.sshUser] : [])]
  extra = [...target, ...extra]
  try { mkdirSync(CTL_DIR, { recursive: true }) } catch { /* 建不了就不复用连接 */ }
  return ['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=8', '-o', 'ServerAliveInterval=15',
    '-o', 'ControlMaster=auto', '-o', `ControlPath=${join(CTL_DIR, 'cm-%C')}`, '-o', 'ControlPersist=120',
    ...extra, host]
}

/** 这条连接用哪个子进程转发 HTTP；返回 null 表示用 node 自己直连。 */
function pipeCommand(c) {
  const sock = `'${c.socket}'` // 路径已校验过不含引号
  if (c.via === 'local') {
    if (c.protocol === 'unix-nc') return ['nc', ['-U', c.socket]]
    if (c.protocol === 'unix-sudo-nc') return ['sudo', ['-n', 'nc', '-U', c.socket]]
    return null
  }
  if (c.protocol === 'http') return ['ssh', sshArgs(c, ['-W', `${c.host}:${c.port}`])]
  const remote = c.protocol === 'unix' ? `DOCKER_HOST=unix://${sock} docker system dial-stdio`
    : c.protocol === 'unix-nc' ? `nc -U ${sock}` : `sudo -n nc -U ${sock}`
  return ['ssh', [...sshArgs(c), remote]]
}

// 解析一段完整的 HTTP 响应（只用 HTTP/1.0 请求，服务端发完就关连接）
function parseResponse(buf) {
  const end = buf.indexOf(CRLF + CRLF)
  if (end < 0) return null
  const head = buf.subarray(0, end).toString('latin1').split(CRLF)
  const status = Number(head[0].split(' ')[1]) || 0
  const headers = {}
  for (const l of head.slice(1)) { const i = l.indexOf(':'); if (i > 0) headers[l.slice(0, i).trim().toLowerCase()] = l.slice(i + 1).trim() }
  let body = buf.subarray(end + 4)
  const len = headers['content-length'] === undefined ? -1 : Number(headers['content-length'])
  if (len >= 0 && body.length < len) return null
  if (len >= 0) body = body.subarray(0, len)
  if (/chunked/i.test(headers['transfer-encoding'] ?? '')) body = dechunk(body)
  return { status, headers, body, complete: len >= 0 }
}
function dechunk(b) {
  const out = []
  let i = 0
  while (i < b.length) {
    const e = b.indexOf(CRLF, i)
    if (e < 0) break
    const n = parseInt(b.subarray(i, e).toString('latin1'), 16)
    if (!(n > 0)) break
    out.push(b.subarray(e + 2, e + 2 + n))
    i = e + 2 + n + 2
  }
  return Buffer.concat(out)
}
/** 发一个 Docker Engine API 请求，返回 { status, body(Buffer) }。 */
export function dockerRequest(c, method, path, { timeout = 15_000, body = null } = {}) {
  const payload = body == null ? null : Buffer.from(JSON.stringify(body))
  const pipe = pipeCommand(c)
  if (!pipe) return directRequest(c, method, path, payload, timeout)
  return new Promise((resolve, reject) => {
    const [cmd, args] = pipe
    let child
    try { child = spawn(cmd, args, { stdio: ['pipe', 'pipe', 'pipe'] }) } catch (e) { reject(bad(`启动 ${cmd} 失败：${e.message}`)); return }
    const out = [], err = []
    let done = false
    const finish = (fn) => { if (done) return; done = true; clearTimeout(timer); try { child.kill() } catch { /* 已退出 */ } fn() }
    const timer = setTimeout(() => finish(() => reject(bad('连接超时（15 秒没响应）'))), timeout)
    const tryParse = () => {
      const r = parseResponse(Buffer.concat(out))
      if (r?.complete) finish(() => resolve(r))
    }
    child.stdout.on('data', (d) => { out.push(d); tryParse() })
    child.stderr.on('data', (d) => { if (err.length < 50) err.push(d) })
    child.on('error', (e) => finish(() => reject(bad(e.code === 'ENOENT' ? `本机没有 ${cmd} 命令` : e.message))))
    child.on('close', (code) => {
      const r = parseResponse(Buffer.concat(out))
      if (r) return finish(() => resolve(r))
      const msg = Buffer.concat(err).toString('utf8').trim().split(/\r?\n/).slice(-3).join(' ').slice(0, 400)
      finish(() => reject(bad(friendlySshError(msg) || msg || `连接被关闭（退出码 ${code}）`)))
    })
    child.stdin.on('error', () => { /* 对端先关了，交给 close 处理 */ })
    const host = c.protocol.startsWith('unix') ? 'docker' : `${c.host}:${c.port}`
    let req = `${method} ${path} HTTP/1.0${CRLF}Host: ${host}${CRLF}User-Agent: fuxing-dsh${CRLF}Accept: application/json${CRLF}`
    if (payload) req += `Content-Type: application/json${CRLF}Content-Length: ${payload.length}${CRLF}`
    child.stdin.write(req + CRLF)
    if (payload) child.stdin.write(payload)
    // dial-stdio 在 stdin 关闭后会断开，所以只在用 nc / ssh -W 时关 stdin 让对端知道请求发完了
    if (c.protocol !== 'unix' || c.via === 'local') { /* nc、ssh -W：保持打开，等对端关 */ }
  })
}

/** 把 ssh 的英文原始报错翻成能看懂的中文提示，原文附在后面方便排查。 */
function friendlySshError(msg) {
  const tip = [
    [/Permission denied/i, '这台机器不接受本机的密钥：试试在 SSH 地址里选 ~/.ssh/config 里的主机名，或检查用户名'],
    [/Host key verification failed/i, '本机还没认过这台机器的指纹：先在终端里 ssh 它一次，确认后再测'],
    [/Could not resolve hostname/i, '找不到这个地址：检查 IP / 域名有没有写错'],
    [/Connection refused/i, '地址通了但端口没开：检查 SSH 端口，或对方 sshd 有没有启动'],
    [/timed out|No route to host/i, '连不到这台机器：检查网络、IP 和端口'],
    [/sudo: .*password/i, '远端 sudo 需要密码：给这个用户配免密 sudo，或换不用 sudo 的协议'],
  ].find(([re]) => re.test(msg))
  return tip ? `${tip[1]}\n（原始信息：${msg}）` : ''
}

function directRequest(c, method, path, payload, timeout) {
  return new Promise((resolve, reject) => {
    const opts = { method, path, timeout, headers: { accept: 'application/json', 'user-agent': 'fuxing-dsh' } }
    if (payload) Object.assign(opts.headers, { 'content-type': 'application/json', 'content-length': payload.length })
    if (c.protocol === 'unix') opts.socketPath = c.socket
    else Object.assign(opts, { host: c.host.replace(/^\[|\]$/g, ''), port: c.port })
    const req = (c.protocol === 'https' ? httpsRequest : httpRequest)(opts, (res) => {
      const chunks = []
      res.on('data', (d) => chunks.push(d))
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }))
      res.on('error', reject)
    })
    req.on('timeout', () => req.destroy(bad('连接超时（15 秒没响应）')))
    req.on('error', (e) => reject(bad(e.code === 'ENOENT' ? (/\/\.colima\/([^/]+)\//.test(c.socket)
        ? `colima 没启动（${c.socket} 不存在）。在终端运行 colima start${c.socket.match(/\/\.colima\/([^/]+)\//)[1] === 'default' ? '' : ' -p ' + c.socket.match(/\/\.colima\/([^/]+)\//)[1]} 后再测试`
        : `找不到 ${c.socket}：Docker 没启动，或路径不对`)
      : e.code === 'EACCES' ? `没有权限读 ${c.socket}：试试「Unix Socket (sudo + nc)」`
      : e.code === 'ECONNREFUSED' ? '连接被拒绝：Docker 没监听这个地址' : e.message)))
    if (payload) req.write(payload)
    req.end()
  })
}

async function api(c, method, path, opts) {
  const r = await dockerRequest(c, method, path, opts)
  if (r.status >= 400) {
    let msg = r.body.toString('utf8').slice(0, 300)
    try { msg = JSON.parse(msg).message ?? msg } catch { /* 不是 JSON */ }
    throw bad(`Docker 返回 ${r.status}：${msg}`, r.status === 404 ? 404 : 400)
  }
  return r
}
const asJson = (r) => { try { return JSON.parse(r.body.toString('utf8') || 'null') } catch { throw bad('Docker 返回的不是 JSON（协议选错了？）') } }

/** 测试连接：返回版本和概况。 */
export async function probe(c) {
  const t = Date.now()
  const v = asJson(await api(c, 'GET', '/version'))
  const info = asJson(await api(c, 'GET', '/info'))
  return {
    ok: true, ms: Date.now() - t, version: v?.Version, api: v?.ApiVersion, os: `${v?.Os ?? ''}/${v?.Arch ?? ''}`,
    name: info?.Name, containers: info?.Containers, running: info?.ContainersRunning, images: info?.Images,
    cpus: info?.NCPU, mem: info?.MemTotal,
  }
}

export async function listContainers(c) {
  const list = asJson(await api(c, 'GET', '/containers/json?all=1'))
  return (list ?? []).map((x) => ({
    id: x.Id, short: String(x.Id).slice(0, 12), name: String(x.Names?.[0] ?? '').replace(/^\//, ''),
    image: x.Image, state: x.State, status: x.Status, created: x.Created,
    ports: (x.Ports ?? []).filter((p) => p.PublicPort).map((p) => `${p.PublicPort}→${p.PrivatePort}/${p.Type}`),
    project: x.Labels?.['com.docker.compose.project'] ?? '',
  }))
}

/** 单个容器的 CPU / 内存（一次快照）。 */
export async function stats(c, id) {
  if (!CID.test(id)) throw bad('容器 ID 不合法')
  const s = asJson(await api(c, 'GET', `/containers/${id}/stats?stream=false`))
  const cpuD = (s?.cpu_stats?.cpu_usage?.total_usage ?? 0) - (s?.precpu_stats?.cpu_usage?.total_usage ?? 0)
  const sysD = (s?.cpu_stats?.system_cpu_usage ?? 0) - (s?.precpu_stats?.system_cpu_usage ?? 0)
  const n = s?.cpu_stats?.online_cpus || s?.cpu_stats?.cpu_usage?.percpu_usage?.length || 1
  const cache = s?.memory_stats?.stats?.inactive_file ?? s?.memory_stats?.stats?.cache ?? 0
  return { cpu: sysD > 0 ? +(cpuD / sysD * n * 100).toFixed(1) : 0, mem: Math.max(0, (s?.memory_stats?.usage ?? 0) - cache), limit: s?.memory_stats?.limit ?? 0 }
}

export async function logs(c, id, tail = 200) {
  if (!CID.test(id)) throw bad('容器 ID 不合法')
  const n = Math.min(Math.max(Number(tail) || 200, 1), 2000)
  const r = await api(c, 'GET', `/containers/${id}/logs?stdout=1&stderr=1&timestamps=1&tail=${n}`)
  return demux(r.body)
}
// 没开 tty 的容器，日志每段前有 8 字节头（第 1 字节是流号，后 4 字节是长度）；开了 tty 的就是原文
function demux(b) {
  if (!(b.length >= 8 && [0, 1, 2].includes(b[0]) && b[1] === 0 && b[2] === 0 && b[3] === 0)) return b.toString('utf8')
  const out = []
  let i = 0
  while (i + 8 <= b.length) { const n = b.readUInt32BE(i + 4); out.push(b.subarray(i + 8, i + 8 + n)); i += 8 + n }
  return Buffer.concat(out).toString('utf8')
}

export async function action(c, id, act) {
  if (!CID.test(id)) throw bad('容器 ID 不合法')
  if (!['start', 'stop', 'restart'].includes(act)) throw bad('不支持的操作')
  await api(c, 'POST', `/containers/${id}/${act}${act === 'start' ? '' : '?t=10'}`, { timeout: 30_000 })
  return { ok: true }
}
/**
 * 「连接失败？自动配置」：找本机常见的 Docker socket（Docker Desktop、colima、OrbStack、Rancher、Podman），
 * 再读 ~/.ssh/config 里的 Host，给经 SSH 的连接当候选。只列出来，不会自动保存。
 */
export function discover() {
  const h = homedir()
  const local = []
  // 已知装了但 socket 还不在（比如 colima 没启动）的也列出来，标 running:false，页面上显示「未启动」
  const add = (name, socket, known = false) => {
    if (!SOCK.test(socket) || local.some((x) => x.socket === socket)) return
    const running = existsSync(socket)
    if (running || known) local.push({ name, protocol: 'unix', via: 'local', socket, running })
  }
  const ssh = []
  // 1) docker context（docker 命令行自己记的连接，colima 也会登记在这里）
  try {
    for (const d of readdirSync(join(h, '.docker/contexts/meta'))) {
      try {
        const m = JSON.parse(readFileSync(join(h, '.docker/contexts/meta', d, 'meta.json'), 'utf8'))
        const host = String(m?.Endpoints?.docker?.Host ?? '')
        if (host.startsWith('unix://')) add(`context ${m.Name}`, host.slice(7), true)
        else if (host.startsWith('ssh://')) { const o = splitSsh(host.slice(6).replace(/\/$/, '')); ssh.push({ name: `context ${m.Name}`, protocol: 'unix', via: 'ssh', sshUser: o.user, sshHost: o.host, sshPort: o.port, socket: '/var/run/docker.sock' }) }
      } catch { /* 坏的 context 跳过 */ }
    }
  } catch { /* 没有 context */ }
  // 2) 常见桌面版 / colima / podman 的默认位置
  add('本机 Docker', '/var/run/docker.sock')
  add('Docker Desktop', join(h, '.docker/run/docker.sock'))
  add('OrbStack', join(h, '.orbstack/run/docker.sock'))
  add('Rancher Desktop', join(h, '.rd/docker.sock'))
  try { for (const p of readdirSync(join(h, '.colima'))) if (!p.startsWith('_') && existsSync(join(h, '.colima', p, 'colima.yaml'))) add(`colima ${p}`, join(h, '.colima', p, 'docker.sock'), true) } catch { /* 没装 colima */ }
  try { for (const p of readdirSync(join(h, '.local/share/containers/podman/machine'))) add(`Podman ${p}`, join(h, '.local/share/containers/podman/machine', p, 'podman.sock')) } catch { /* 没装 podman */ }
  // 3) ~/.ssh/config 里的 Host，跟着 Include 往下读（最多 3 层，防循环）
  const sshHosts = []
  const seen = new Set()
  const readCfg = (file, depth) => {
    if (depth > 3 || seen.has(file)) return
    seen.add(file)
    let text = ''
    try { text = readFileSync(file, 'utf8') } catch { return }
    for (const line of text.split(/\r?\n/)) {
      const inc = line.match(/^\s*Include\s+(.+)$/i)
      if (inc) {
        for (let p of inc[1].trim().split(/\s+/)) {
          p = p.replace(/^~(?=\/)/, h)
          if (!p.startsWith('/')) p = join(h, '.ssh', p)
          if (/[*?]/.test(p)) {
            const dir = dirname(p), re = new RegExp('^' + p.slice(dir.length + 1).replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.') + '$')
            try { for (const f of readdirSync(dir)) if (re.test(f)) readCfg(join(dir, f), depth + 1) } catch { /* 目录不在 */ }
          } else readCfg(p, depth + 1)
        }
        continue
      }
      const host = line.match(/^\s*Host\s+(.+)$/i)?.[1]
      if (host) for (const s of host.trim().split(/\s+/)) if (!/[*?!]/.test(s) && SSH_HOST.test(s)) sshHosts.push(s)
    }
  }
  readCfg(join(h, '.ssh/config'), 0)
  return { local, ssh, sshHosts: [...new Set(sshHosts)].slice(0, 50) }
}

/** 连接配置存成一个 JSON 文件（和群聊状态同目录）。只存连接方式，不存密码：认证全靠 ~/.ssh 的密钥。 */
export class DockerConfigs {
  constructor(file) { this.file = file; this.list = [] ; this.load() }
  load() {
    try { this.list = JSON.parse(readFileSync(this.file, 'utf8')).connections ?? [] } catch { this.list = [] }
    // 旧配置的 ssh 混写字段拆开；坏的保留原样，不丢
    this.list = this.list.map((x) => { try { return normalize(x) } catch { return x } })
  }
  save() {
    mkdirSync(dirname(this.file), { recursive: true })
    const tmp = `${this.file}.tmp`
    writeFileSync(tmp, JSON.stringify({ connections: this.list }, null, 2))
    renameSync(tmp, this.file)
  }
  all() { return this.list.slice() }
  get(id) { const c = this.list.find((x) => x.id === id); if (!c) throw bad('没有这个连接', 404); return c }
  put(raw) {
    const c = normalize(raw)
    const i = this.list.findIndex((x) => x.id === c.id)
    if (i >= 0) this.list[i] = c; else this.list.push(c)
    this.save()
    return c
  }
  remove(id) { this.list = this.list.filter((x) => x.id !== id); this.save() }
}

/**
 * 接口（挂在 <prefix>/api/docker/ 下）：
 *   GET    discover                         自动发现候选
 *   POST   test            {配置}           测试连接（可以不填名称）
 *   GET    connections                      连接列表
 *   PUT    connections     {配置}           新建 / 修改
 *   DELETE connections/:id
 *   GET    connections/:id/info             概况（版本、容器数）
 *   GET    connections/:id/containers       容器列表
 *   GET    connections/:id/containers/:cid/stats
 *   GET    connections/:id/containers/:cid/logs?tail=200
 *   POST   connections/:id/containers/:cid/(start|stop|restart)
 */
export function createDockerApi(file) {
  const cfg = new DockerConfigs(file)
  return async function handle(req, parts, readBody, query) {
    const m = req.method
    if (parts[0] === 'discover' && m === 'GET') return discover()
    if (parts[0] === 'test' && m === 'POST') return probe(normalize(await readBody(req), { forTest: true }))
    if (parts[0] !== 'connections') throw bad('没有这个接口', 404)
    if (!parts[1] && m === 'GET') return cfg.all()
    if (!parts[1] && m === 'PUT') return cfg.put(await readBody(req))
    const c = cfg.get(decodeURIComponent(parts[1]))
    if (!parts[2] && m === 'DELETE') { cfg.remove(c.id); return { ok: true } }
    if (parts[2] === 'info' && m === 'GET') return probe(c)
    if (parts[2] === 'containers' && !parts[3] && m === 'GET') return listContainers(c)
    if (parts[2] === 'containers' && parts[3]) {
      const cid = decodeURIComponent(parts[3])
      if (parts[4] === 'stats' && m === 'GET') return stats(c, cid)
      if (parts[4] === 'logs' && m === 'GET') return { text: await logs(c, cid, query.get('tail')) }
      if (['start', 'stop', 'restart'].includes(parts[4]) && m === 'POST') return action(c, cid, parts[4])
    }
    throw bad('没有这个接口', 404)
  }
}