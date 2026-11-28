// 凭据库：集中管理账号 / 地址 / 密码。
// - 账号、地址、端口这些不敏感的信息存在 ~/.dsh/fuxing-group/vault.json
// - 密码只放 macOS 钥匙串（服务名 dsh-vault，账户名 = 条目 id），不落明文文件，接口也从不返回密码
// - 大模型要用时跑 `dsh-vault run <变量名> -- <命令>`：密码以环境变量注入子进程，模型只看到 $XXX_PASSWORD 这个名字
import { spawnSync } from 'node:child_process'
import { readFileSync, writeFileSync, mkdirSync, renameSync, chmodSync } from 'node:fs'
import { dirname } from 'node:path'
import { randomUUID } from 'node:crypto'

const bad = (msg, code = 400) => Object.assign(new Error(msg), { code })
export const SERVICE = 'dsh-vault'
export const KINDS = ['redis', 'mysql', 'mariadb', 'postgresql', 'elasticsearch', 'mongodb', 'kingbase', 'sqlserver', 'clickhouse',
  'sqlite', 'oracle', 'dameng', 'doris', 'starrocks', 'duckdb', 'tdengine', 'hive', 'hbase', 'ssh', 'http', 'other']
const ENV = /^[A-Z][A-Z0-9_]{0,47}$/          // 变量名前缀：大写字母开头，只许大写字母、数字、下划线
const HOST = /^[A-Za-z0-9._:\[\]%-]{0,200}$/
const s = (v, n) => String(v ?? '').trim().slice(0, n)

export function normalize(raw = {}) {
  const c = {
    id: s(raw.id, 64) || randomUUID(),
    name: s(raw.name, 80),
    env: s(raw.env, 48).toUpperCase(),
    kind: KINDS.includes(raw.kind) ? raw.kind : 'other',
    host: s(raw.host, 200),
    port: s(raw.port, 5),
    user: s(raw.user, 128),
    database: s(raw.database, 128),
    tag: s(raw.tag, 20),
    note: s(raw.note, 500),
  }
  if (!c.name) throw bad('名称不能为空')
  if (!ENV.test(c.env)) throw bad('变量名要用大写字母开头，只能有大写字母、数字和下划线，如 XINGZHOU_MYSQL')
  if (!HOST.test(c.host)) throw bad('地址只填 IP、域名或主机名，不要带 @ 或空格')
  if (c.host.includes('@')) throw bad('地址里不要带 @，用户名请填到「用户名」')
  if (c.port && !(/^\d{1,5}$/.test(c.port) && +c.port >= 1 && +c.port <= 65535)) throw bad('端口要是 1–65535 的数字')
  if ((c.host.match(/:/g) ?? []).length === 1) throw bad('地址里不要带冒号：端口请填到「端口」')
  return c
}

// ---- 钥匙串 ----
// 写入走 `security -i` 从标准输入读命令，密码不出现在进程参数里（ps 看不到）
const q = (v) => '"' + String(v).replace(/\\/g, '\\\\').replace(/"/g, '\\"') + '"'
export function setSecret(id, pwd) {
  if (/[\r\n]/.test(pwd)) throw bad('密码里不能有换行')
  const r = spawnSync('/usr/bin/security', ['-i'], { input: `add-generic-password -U -s ${q(SERVICE)} -a ${q(id)} -l ${q('DSH 凭据 ' + id)} -w ${q(pwd)}\n`, encoding: 'utf8', timeout: 10_000 })
  if (r.status !== 0 || /error|failed/i.test(r.stderr ?? '')) throw bad(`写入钥匙串失败：${(r.stderr || r.stdout || '').trim().slice(0, 200)}`, 500)
}
export function getSecret(id) {
  const r = spawnSync('/usr/bin/security', ['find-generic-password', '-s', SERVICE, '-a', id, '-w'], { encoding: 'utf8', timeout: 10_000 })
  return r.status === 0 ? r.stdout.replace(/\n$/, '') : null
}
export function hasSecret(id) {
  return spawnSync('/usr/bin/security', ['find-generic-password', '-s', SERVICE, '-a', id], { stdio: 'ignore', timeout: 10_000 }).status === 0
}
export function dropSecret(id) {
  spawnSync('/usr/bin/security', ['delete-generic-password', '-s', SERVICE, '-a', id], { stdio: 'ignore', timeout: 10_000 })
}

// ---- 条目 ----
export class Vault {
  constructor(file) { this.file = file; this.load() }
  load() {
    try { this.list = JSON.parse(readFileSync(this.file, 'utf8')).entries ?? [] } catch { this.list = [] }
  }
  save() {
    mkdirSync(dirname(this.file), { recursive: true })
    const tmp = `${this.file}.tmp`
    writeFileSync(tmp, JSON.stringify({ entries: this.list }, null, 2), { mode: 0o600 })
    renameSync(tmp, this.file)
    try { chmodSync(this.file, 0o600) } catch { /* 改不了权限不影响使用 */ }
  }
  // 对外只给不敏感的字段，外加「有没有存密码」
  view(c) { return { ...c, hasSecret: hasSecret(c.id) } }
  all() { this.load(); return this.list.map((c) => this.view(c)) }
  byEnv(env) { this.load(); return this.list.find((x) => x.env === String(env).toUpperCase()) ?? null }
  put(raw) {
    this.load()
    const c = normalize(raw)
    const dup = this.list.find((x) => x.env === c.env && x.id !== c.id)
    if (dup) throw bad(`变量名 ${c.env} 已被「${dup.name}」占用`)
    // 密码三种情况：填了就改；勾了「清除密码」就删；留空不动
    if (raw.clearSecret) dropSecret(c.id)
    else if (typeof raw.password === 'string' && raw.password !== '') setSecret(c.id, raw.password)
    const i = this.list.findIndex((x) => x.id === c.id)
    if (i >= 0) this.list[i] = c; else this.list.push(c)
    this.save()
    return this.view(c)
  }
  remove(id) { this.load(); dropSecret(id); this.list = this.list.filter((x) => x.id !== id); this.save() }
}

/** 环境变量：XINGZHOU_MYSQL_HOST / _PORT / _USER / _PASSWORD / _DATABASE / _KIND */
export function envFor(c, pwd) {
  const e = {}
  const put = (k, v) => { if (v !== '' && v != null) e[`${c.env}_${k}`] = String(v) }
  put('KIND', c.kind); put('HOST', c.host); put('PORT', c.port); put('USER', c.user); put('DATABASE', c.database)
  if (pwd != null) put('PASSWORD', pwd)
  return e
}

/**
 * 接口（挂在 <prefix>/api/vault/ 下），任何接口都不返回密码：
 *   GET    entries            条目列表（含 hasSecret）
 *   PUT    entries  {条目}     新建 / 修改；password 留空不改，clearSecret=true 清除
 *   DELETE entries/:id        删条目，同时删钥匙串里的密码
 */
export function createVaultApi(file) {
  const v = new Vault(file)
  return async function handle(req, parts, readBody) {
    const m = req.method
    if (parts[0] !== 'entries') throw bad('没有这个接口', 404)
    if (!parts[1] && m === 'GET') return v.all()
    if (!parts[1] && m === 'PUT') return v.put(await readBody(req))
    if (parts[1] && m === 'DELETE') { v.remove(decodeURIComponent(parts[1])); return { ok: true } }
    throw bad('没有这个接口', 404)
  }
}
