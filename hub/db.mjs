// 数据库面板后端：连接配置 + 浏览（库 → 表 → 字段/前 100 行）+ 查询。
// - 账号密码不在这里存：每条连接引用「环境变量」凭据库里的一个条目（按变量名），密码运行时从钥匙串取
// - 经 SSH：本机起一个只监听 127.0.0.1 的随机端口，每条 TCP 连接都转成 `ssh -W 目标:端口`（复用容器面板的 ssh 参数和密钥匹配）
// - 默认只读：SQL 只放行 SELECT/SHOW/DESC/EXPLAIN/WITH，Redis 只放行读命令；连接里打开「允许写入」才放开
import { createServer } from 'node:net'
import { spawn } from 'node:child_process'
import { readFileSync, writeFileSync, mkdirSync, renameSync } from 'node:fs'
import { dirname } from 'node:path'
import { randomUUID } from 'node:crypto'
import { createRequire } from 'node:module'
import { sshArgs } from './docker.mjs'
import { Vault, getSecret } from './vault.mjs'

const require = createRequire(import.meta.url)
const bad = (msg, code = 400) => Object.assign(new Error(msg), { code })
const s = (v, n) => String(v ?? '').trim().slice(0, n)
const SSH_ADDR = /^(?!-)[A-Za-z0-9._:\[\]%-]{1,200}$/
const SSH_USER = /^(?!-)[A-Za-z0-9._-]{0,64}$/
export const LIMIT = 100

// 类型 → [驱动族, 默认端口]
export const DB_KINDS = {
  mysql: ['mysql', 3306], mariadb: ['mysql', 3306], doris: ['mysql', 9030], starrocks: ['mysql', 9030],
  postgresql: ['pg', 5432], kingbase: ['pg', 54321],
  sqlserver: ['mssql', 1433], oracle: ['oracle', 1521], dameng: ['dm', 5236],
  redis: ['redis', 6379], mongodb: ['mongo', 27017],
  clickhouse: ['clickhouse', 8123], elasticsearch: ['es', 9200], tdengine: ['tdengine', 6041],
  hive: ['hive', 10000], hbase: ['hbase', 8080], sqlite: ['sqlite', 0], duckdb: ['duckdb', 0],
}

export function normalize(raw = {}) {
  const c = {
    id: s(raw.id, 64) || randomUUID(),
    name: s(raw.name, 80),
    vaultEnv: s(raw.vaultEnv, 48).toUpperCase(),
    via: raw.via === 'ssh' ? 'ssh' : 'local',
    sshHost: s(raw.sshHost, 200), sshPort: s(raw.sshPort, 5), sshUser: s(raw.sshUser, 64),
    writable: raw.writable === true,
    note: s(raw.note, 500),
  }
  if (!c.name) throw bad('名称不能为空')
  if (!c.vaultEnv) throw bad('要选一个「环境变量」里的账号条目')
  if (c.via === 'ssh') {
    if (!c.sshHost) throw bad('SSH 地址不能为空：填 IP / 域名，或 ~/.ssh/config 里的 Host 名')
    if (c.sshHost.includes('@')) throw bad('SSH 地址里不要带 @，用户名请填到「SSH 用户名」')
    if ((c.sshHost.match(/:/g) ?? []).length === 1) throw bad('SSH 地址里不要带冒号：端口请填到「SSH 端口」')
    if (!SSH_ADDR.test(c.sshHost)) throw bad('SSH 地址只能是 IP、域名或主机名')
    if (!SSH_USER.test(c.sshUser)) throw bad('SSH 用户名只能有字母、数字、点、下划线、横线')
    if (c.sshPort && !(/^\d{1,5}$/.test(c.sshPort) && +c.sshPort >= 1 && +c.sshPort <= 65535)) throw bad('SSH 端口要是 1–65535 的数字')
  }
  return c
}

export class DbConfigs {
  constructor(file) { this.file = file; this.load() }
  load() { try { this.list = JSON.parse(readFileSync(this.file, 'utf8')).connections ?? [] } catch { this.list = [] } }
  save() {
    mkdirSync(dirname(this.file), { recursive: true })
    writeFileSync(`${this.file}.tmp`, JSON.stringify({ connections: this.list }, null, 2), { mode: 0o600 })
    renameSync(`${this.file}.tmp`, this.file)
  }
  all() { this.load(); return this.list }
  get(id) { this.load(); return this.list.find((x) => x.id === id) ?? null }
  put(raw) {
    this.load(); const c = normalize(raw)
    const i = this.list.findIndex((x) => x.id === c.id)
    if (i >= 0) this.list[i] = c; else this.list.push(c)
    this.save(); return c
  }
  remove(id) { this.load(); this.list = this.list.filter((x) => x.id !== id); this.save() }
}

// ---- SSH 隧道：同一个 (SSH 目标, 数据库地址) 共用一个本地端口，空闲 5 分钟关掉 ----
const tunnels = new Map()
function tunnelKey(c, host, port) { return [c.sshUser, c.sshHost, c.sshPort, host, port].join('|') }
export async function openTunnel(c, host, port) {
  const key = tunnelKey(c, host, port)
  const t = tunnels.get(key)
  if (t) { t.used = Date.now(); return t.port }
  const srv = createServer((sock) => {
    entry.lastErr = '' // 每次新连接重新记，免得上一次的报错误导这一次
    const p = spawn('ssh', sshArgs(c, ['-W', `${host}:${port}`]), { stdio: ['pipe', 'pipe', 'pipe'] })
    let err = ''
    p.stderr.on('data', (d) => { err += d; if (err.length > 2000) err = err.slice(-2000) })
    sock.pipe(p.stdin); p.stdout.pipe(sock)
    const end = () => { try { sock.destroy() } catch {} try { p.kill() } catch {} }
    sock.on('error', end); sock.on('close', end)
    p.on('close', () => { if (err.trim()) entry.lastErr = err.trim(); end() })
  })
  const entry = { srv, port: 0, used: Date.now(), lastErr: '' }
  await new Promise((ok, no) => { srv.once('error', no); srv.listen(0, '127.0.0.1', ok) })
  entry.port = srv.address().port
  tunnels.set(key, entry)
  return entry.port
}
export function tunnelError(c, host, port) { return tunnels.get(tunnelKey(c, host, port))?.lastErr ?? '' }
setInterval(() => {
  for (const [k, t] of tunnels) if (Date.now() - t.used > 300_000) { try { t.srv.close() } catch {} tunnels.delete(k) }
}, 60_000).unref()

/** 把连接 + 凭据条目合成驱动要的参数：{ family, kind, host, port, user, password, database } */
export async function resolve(c, vault) {
  const v = vault.byEnv(c.vaultEnv)
  if (!v) throw bad(`「环境变量」里没有 ${c.vaultEnv} 这个条目，先去那里新建`)
  const d = DB_KINDS[v.kind]
  if (!d) throw bad(`条目 ${c.vaultEnv} 的类型是「${v.kind}」，不是数据库；去「环境变量」里把类型改成对应的数据库`)
  const [family, defPort] = d
  let host = v.host || '127.0.0.1', port = Number(v.port || defPort)
  const file = family === 'sqlite' || family === 'duckdb'
  if (file && !v.database && !v.host) throw bad('SQLite / DuckDB 要在条目的「库名」里填数据库文件路径')
  if (!file && c.via === 'ssh') { port = await openTunnel(c, host, port); host = '127.0.0.1' }
  return { family, kind: v.kind, host, port, user: v.user, password: getSecret(v.id) ?? '', database: v.database, file: v.database || v.host, origin: [v.host, v.port || defPort] }
}
// ---- 只读保护：关键字先拦一道，MySQL / PG 再套只读事务兜底 ----
const READ_SQL = /^\s*(select|show|desc|describe|explain|with|pragma|values|use)\b/i
const WRITE_WORD = /\b(insert|update|delete|drop|alter|create|truncate|grant|revoke|merge|replace|upsert|into\s+outfile|copy|call|exec|execute)\b/i
export function assertReadSql(text, writable) {
  const body = String(text ?? '').trim().replace(/;+\s*$/, '')
  if (!body) throw bad('语句是空的')
  if (writable) return body
  if (body.includes(';')) throw bad('只读模式一次只能执行一条语句')
  if (!READ_SQL.test(body)) throw bad('当前是只读连接：只能执行 SELECT / SHOW / DESC / EXPLAIN / WITH。要写数据，请在连接里打开「允许写入」')
  if (/^\s*(with|select)\b/i.test(body) && WRITE_WORD.test(body.replace(/'(?:[^'\\]|\\.)*'/g, "''"))) throw bad('只读连接里的查询不能带写操作（INSERT / UPDATE / DELETE / INTO OUTFILE 等）')
  return body
}

// ---- 结果整形：统一成 { columns, rows, note }，单元格都转成能 JSON 的值 ----
const MAX_ROWS = 500
function cell(v) {
  if (v == null) return null
  if (typeof v === 'bigint') return v.toString()
  if (v instanceof Date) return isNaN(v) ? String(v) : v.toISOString()
  if (Buffer.isBuffer(v)) return v.length > 64 ? `0x${v.subarray(0, 64).toString('hex')}…（${v.length} 字节）` : `0x${v.toString('hex')}`
  if (v instanceof Uint8Array) return cell(Buffer.from(v))
  if (typeof v === 'object') { try { const t = JSON.stringify(v, (_, x) => (typeof x === 'bigint' ? x.toString() : x)); return t.length > 2000 ? t.slice(0, 2000) + '…' : t } catch { return String(v) } }
  if (typeof v === 'string' && v.length > 2000) return v.slice(0, 2000) + '…'
  return v
}
export function table(objs, columns) {
  const list = Array.isArray(objs) ? objs : []
  const cols = columns?.length ? columns : [...new Set(list.slice(0, 50).flatMap((o) => Object.keys(o ?? {})))]
  const rows = list.slice(0, MAX_ROWS).map((o) => cols.map((k) => cell(o?.[k])))
  return { columns: cols, rows, note: list.length > MAX_ROWS ? `共 ${list.length} 行，只显示前 ${MAX_ROWS} 行` : '' }
}
const affected = (n) => ({ columns: ['影响行数'], rows: [[n ?? 0]], note: '' })
const qMy = (x) => '`' + String(x).replace(/`/g, '``') + '`'
const qPg = (x) => '"' + String(x).replace(/"/g, '""') + '"'
const qMs = (x) => '[' + String(x).replace(/]/g, ']]') + ']'
const splitSchema = (t, def) => { const i = String(t).indexOf('.'); return i > 0 ? [t.slice(0, i), t.slice(i + 1)] : [def, t] }

// ---- MySQL 协议：MySQL / MariaDB / Doris / StarRocks ----
async function withMysql(r, db, fn) {
  const mysql = require('mysql2/promise')
  const c = await mysql.createConnection({ host: r.host, port: r.port, user: r.user, password: r.password, database: db || r.database || undefined,
    connectTimeout: 10_000, dateStrings: true, supportBigNumbers: true, bigNumberStrings: true, multipleStatements: false })
  try { return await fn(c) } finally { c.end().catch(() => {}) }
}
const mysqlOps = {
  databases: (r) => withMysql(r, '', async (c) => (await c.query('SHOW DATABASES'))[0].map((x) => Object.values(x)[0])),
  tables: (r, db) => withMysql(r, db, async (c) => (await c.query('SELECT TABLE_NAME n, TABLE_TYPE t FROM information_schema.TABLES WHERE TABLE_SCHEMA = ? ORDER BY TABLE_NAME', [db]))[0]
    .map((x) => ({ name: x.n, type: /view/i.test(x.t) ? 'view' : 'table' }))),
  columns: (r, db, t) => withMysql(r, db, async (c) => table((await c.query(
    'SELECT COLUMN_NAME `字段`, COLUMN_TYPE `类型`, IS_NULLABLE `可空`, COLUMN_KEY `键`, COLUMN_DEFAULT `默认值`, COLUMN_COMMENT `注释` FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ? ORDER BY ORDINAL_POSITION', [db, t]))[0])),
  rows: (r, db, t) => withMysql(r, db, async (c) => { const [rows, f] = await c.query(`SELECT * FROM ${qMy(db)}.${qMy(t)} LIMIT ${LIMIT}`); return table(rows, f?.map((x) => x.name)) }),
  query: (r, db, text, w) => withMysql(r, db, async (c) => {
    const sql = assertReadSql(text, w)
    const ro = !w && (r.kind === 'mysql' || r.kind === 'mariadb')
    if (ro) await c.query('START TRANSACTION READ ONLY')
    try {
      const [rows, f] = await c.query(sql)
      return Array.isArray(rows) ? table(Array.isArray(rows[0]) ? rows[0] : rows, f?.[0]?.name ? f.map((x) => x.name) : undefined) : affected(rows?.affectedRows)
    } finally { if (ro) await c.query('ROLLBACK').catch(() => {}) }
  }),
}

// ---- PG 协议：PostgreSQL / Kingbase（表名写成 schema.table）----
async function withPg(r, db, fn) {
  const { Client } = require('pg')
  const c = new Client({ host: r.host, port: r.port, user: r.user, password: r.password, database: db || r.database || (r.kind === 'kingbase' ? 'test' : 'postgres'),
    connectionTimeoutMillis: 10_000, statement_timeout: 30_000 })
  await c.connect()
  try { return await fn(c) } finally { c.end().catch(() => {}) }
}
// PG 系里的系统模式：openGauss 的 dbe_perf / db4ai / coverage 等、人大金仓的 sys / sys_catalog 等
const PG_SYS_SCHEMAS = ['information_schema', 'sys', 'sys_catalog', 'sys_hm', 'db4ai', 'coverage', 'snapshot', 'blockchain', 'cstore',
  'pkg_service', 'pkg_util', 'sqladvisor', 'perf', 'anon', 'src_restrict', 'xlog_record_read', 'sysaudit', 'sysmac']
const pgOps = {
  databases: (r) => withPg(r, '', async (c) => (await c.query('SELECT datname FROM pg_database WHERE NOT datistemplate ORDER BY 1')).rows.map((x) => x.datname)),
  tables: (r, db) => withPg(r, db, async (c) => (await c.query(
    "SELECT table_schema s, table_name n, table_type t FROM information_schema.tables WHERE table_schema <> ALL($1) AND table_schema NOT LIKE 'pg\\_%' AND table_schema NOT LIKE 'dbe\\_%' ORDER BY 1, 2", [PG_SYS_SCHEMAS])).rows
    .map((x) => ({ name: x.s === 'public' ? x.n : `${x.s}.${x.n}`, type: /view/i.test(x.t) ? 'view' : 'table' }))),
  columns: (r, db, t) => withPg(r, db, async (c) => { const [sc, n] = splitSchema(t, 'public'); return table((await c.query(
    'SELECT column_name "字段", data_type "类型", is_nullable "可空", column_default "默认值" FROM information_schema.columns WHERE table_schema = $1 AND table_name = $2 ORDER BY ordinal_position', [sc, n])).rows) }),
  rows: (r, db, t) => withPg(r, db, async (c) => { const [sc, n] = splitSchema(t, 'public'); const q = await c.query(`SELECT * FROM ${qPg(sc)}.${qPg(n)} LIMIT ${LIMIT}`); return table(q.rows, q.fields.map((x) => x.name)) }),
  query: (r, db, text, w) => withPg(r, db, async (c) => {
    const sql = assertReadSql(text, w)
    if (!w) await c.query('BEGIN READ ONLY')
    try { const q = await c.query(sql); return q.fields?.length ? table(q.rows, q.fields.map((x) => x.name)) : affected(q.rowCount) }
    finally { if (!w) await c.query('ROLLBACK').catch(() => {}) }
  }),
}

// ---- SQL Server ----
async function withMs(r, db, fn) {
  const sql = require('mssql')
  const pool = await new sql.ConnectionPool({ server: r.host, port: r.port, user: r.user, password: r.password, database: db || r.database || undefined,
    connectionTimeout: 10_000, requestTimeout: 30_000, options: { encrypt: false, trustServerCertificate: true } }).connect()
  try { return await fn(pool) } finally { pool.close().catch(() => {}) }
}
const msOps = {
  databases: (r) => withMs(r, '', async (p) => (await p.request().query('SELECT name FROM sys.databases ORDER BY name')).recordset.map((x) => x.name)),
  tables: (r, db) => withMs(r, db, async (p) => (await p.request().query('SELECT TABLE_SCHEMA s, TABLE_NAME n, TABLE_TYPE t FROM INFORMATION_SCHEMA.TABLES ORDER BY 1, 2')).recordset
    .map((x) => ({ name: x.s === 'dbo' ? x.n : `${x.s}.${x.n}`, type: /view/i.test(x.t) ? 'view' : 'table' }))),
  columns: (r, db, t) => withMs(r, db, async (p) => { const [sc, n] = splitSchema(t, 'dbo'); return table((await p.request().input('s', sc).input('n', n)
    .query('SELECT COLUMN_NAME [字段], DATA_TYPE [类型], IS_NULLABLE [可空], COLUMN_DEFAULT [默认值] FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_SCHEMA = @s AND TABLE_NAME = @n ORDER BY ORDINAL_POSITION')).recordset) }),
  rows: (r, db, t) => withMs(r, db, async (p) => { const [sc, n] = splitSchema(t, 'dbo'); const q = await p.request().query(`SELECT TOP ${LIMIT} * FROM ${qMs(sc)}.${qMs(n)}`); return table(q.recordset, Object.keys(q.recordset?.columns ?? {})) }),
  query: (r, db, text, w) => withMs(r, db, async (p) => {
    const q = await p.request().query(assertReadSql(text, w))
    return q.recordset ? table(q.recordset, Object.keys(q.recordset.columns ?? {})) : affected(q.rowsAffected?.[0])
  }),
}
const lit = (x) => "'" + String(x ?? '').replace(/'/g, "''") + "'"

// ---- Oracle / 达梦：两家驱动接口几乎一样（execute + 对象行），「库」列的是有表的 schema（用户）----
async function withOra(r, fn) {
  let c, run
  if (r.family === 'oracle') {
    const ora = require('oracledb') // 6.x 起默认 thin 模式，不用装 Instant Client
    c = await ora.getConnection({ user: r.user, password: r.password, connectString: `${r.host}:${r.port}/${r.database || 'ORCL'}`, connectTimeout: 10 })
    run = (sql) => c.execute(sql, [], { outFormat: ora.OUT_FORMAT_OBJECT, maxRows: MAX_ROWS + 1 })
  } else {
    const dm = require('dmdb')
    const auth = `${encodeURIComponent(r.user)}:${encodeURIComponent(r.password)}`
    c = await dm.getConnection({ connectString: `dm://${auth}@${r.host}:${r.port}?autoCommit=false` })
    run = (sql) => c.execute(sql, [], { outFormat: dm.OUT_FORMAT_OBJECT ?? 4002 })
  }
  try { return await fn(run) } finally { Promise.resolve(c.close()).catch(() => {}) }
}
const oraTable = (q) => q.rows ? table(q.rows, q.metaData?.map((x) => x.name)) : affected(q.rowsAffected)
const oraOps = {
  databases: (r) => withOra(r, async (run) => (await run("SELECT DISTINCT OWNER FROM ALL_OBJECTS WHERE OBJECT_TYPE IN ('TABLE','VIEW') ORDER BY 1")).rows.map((x) => x.OWNER)),
  tables: (r, db) => withOra(r, async (run) => (await run(`SELECT OBJECT_NAME N, OBJECT_TYPE T FROM ALL_OBJECTS WHERE OWNER = ${lit(db)} AND OBJECT_TYPE IN ('TABLE','VIEW') ORDER BY 1`)).rows
    .map((x) => ({ name: x.N, type: x.T === 'VIEW' ? 'view' : 'table' }))),
  columns: (r, db, t) => withOra(r, async (run) => oraTable(await run(
    `SELECT COLUMN_NAME "字段", DATA_TYPE "类型", DATA_LENGTH "长度", NULLABLE "可空" FROM ALL_TAB_COLUMNS WHERE OWNER = ${lit(db)} AND TABLE_NAME = ${lit(t)} ORDER BY COLUMN_ID`))),
  rows: (r, db, t) => withOra(r, async (run) => oraTable(await run(`SELECT * FROM ${qPg(db)}.${qPg(t)} WHERE ROWNUM <= ${LIMIT}`))),
  query: (r, db, text, w) => withOra(r, async (run) => {
    const sql = assertReadSql(text, w)
    if (!w) await run('SET TRANSACTION READ ONLY').catch(() => {})
    // 驱动默认不自动提交，关连接时会回滚：允许写入时执行成功就提交，只读时一律回滚
    if (!w) { try { return oraTable(await run(sql)) } finally { await run('ROLLBACK').catch(() => {}) } }
    const out = oraTable(await run(sql))
    await run('COMMIT')
    return out
  }),
}

// ---- Redis：「库」是 db0..dbN，「表」是 key（最多扫 1000 个），查询框里直接写命令 ----
const REDIS_READ = new Set(('get mget strlen getrange exists type ttl pttl keys scan randomkey hget hmget hgetall hkeys hvals hlen hexists hstrlen hscan ' +
  'lrange llen lindex smembers scard sismember smismember srandmember sscan zrange zrevrange zrangebyscore zrevrangebyscore zscore zmscore zcard zcount ' +
  'zrank zrevrank zscan xrange xrevrange xlen xinfo info dbsize ping time echo pfcount bitcount getbit geopos geodist geohash object json.get').split(' '))
function words(line) {
  const out = [], re = /"((?:[^"\\]|\\.)*)"|'([^']*)'|(\S+)/g
  let m; while ((m = re.exec(line))) out.push(m[1] != null ? m[1].replace(/\\(.)/g, '$1') : m[2] ?? m[3])
  return out
}
async function withRedis(r, db, fn) {
  const Redis = require('ioredis')
  const c = new Redis({ host: r.host, port: r.port, username: r.user || undefined, password: r.password || undefined, db: Number(String(db || '0').replace(/^db/, '')) || 0,
    lazyConnect: true, connectTimeout: 10_000, maxRetriesPerRequest: 1, retryStrategy: () => null, enableOfflineQueue: false })
  c.on('error', () => {}) // 错误走 await 抛出，这里只防未处理事件
  await c.connect()
  try { return await fn(c) } finally { c.disconnect() }
}
function redisRows(v) {
  if (!Array.isArray(v)) return { columns: ['结果'], rows: [[cell(v)]], note: '' }
  return { columns: ['#', '值'], rows: v.slice(0, MAX_ROWS).map((x, i) => [i + 1, cell(x)]), note: v.length > MAX_ROWS ? `共 ${v.length} 项，只显示前 ${MAX_ROWS} 项` : '' }
}
const pairs = (a, k1, k2) => { const o = []; for (let i = 0; i + 1 < a.length; i += 2) o.push({ [k1]: a[i], [k2]: a[i + 1] }); return table(o, [k1, k2]) }
const redisOps = {
  databases: (r) => withRedis(r, 0, async (c) => {
    const n = Number((await c.config('GET', 'databases').catch(() => []))[1]) || 16 // 云 Redis 常禁用 CONFIG，就按默认 16 个
    return Array.from({ length: Math.min(n, 256) }, (_, i) => `db${i}`)
  }),
  tables: (r, db) => withRedis(r, db, async (c) => {
    const keys = new Set(); let cur = '0'
    do { const [next, list] = await c.scan(cur, 'COUNT', 500); list.forEach((k) => keys.add(k)); cur = next } while (cur !== '0' && keys.size < 1000)
    return [...keys].slice(0, 1000).sort().map((k) => ({ name: k, type: 'key' }))
  }),
  columns: (r, db, k) => withRedis(r, db, async (c) => {
    const type = await c.type(k)
    const len = { string: 'strlen', hash: 'hlen', list: 'llen', set: 'scard', zset: 'zcard', stream: 'xlen' }[type]
    return table([{ 类型: type, TTL: await c.ttl(k), 长度: len ? await c[len](k) : '', 编码: await c.object('ENCODING', k).catch(() => '') }])
  }),
  rows: (r, db, k) => withRedis(r, db, async (c) => {
    const type = await c.type(k)
    if (type === 'string') return table([{ 值: await c.get(k) }])
    if (type === 'hash') return pairs((await c.hscan(k, 0, 'COUNT', LIMIT))[1], '字段', '值')
    if (type === 'list') return redisRows(await c.lrange(k, 0, LIMIT - 1))
    if (type === 'set') return redisRows((await c.sscan(k, 0, 'COUNT', LIMIT))[1])
    if (type === 'zset') return pairs(await c.zrange(k, 0, LIMIT - 1, 'WITHSCORES'), '成员', '分数')
    if (type === 'stream') return table((await c.xrange(k, '-', '+', 'COUNT', LIMIT)).map(([id, f]) => ({ ID: id, ...Object.fromEntries(pairs(f, 'k', 'v').rows) })))
    return { columns: ['说明'], rows: [[type === 'none' ? 'key 不存在（可能刚过期）' : `类型 ${type} 暂不支持预览，用查询框执行命令`]], note: '' }
  }),
  query: (r, db, text, w) => withRedis(r, db, async (c) => {
    const [cmd, ...args] = words(String(text ?? '').trim())
    if (!cmd) throw bad('命令是空的')
    const name = cmd.toLowerCase()
    const readOk = REDIS_READ.has(name) || (name === 'config' && /^get$/i.test(args[0] ?? ''))
    if (!w && !readOk) throw bad(`当前是只读连接：${cmd.toUpperCase()} 不在只读命令里。要写数据，请在连接里打开「允许写入」`)
    return redisRows(await c.call(cmd, ...args))
  }),
}

// ---- MongoDB：「表」是集合；查询写 db.集合.find({...})，参数可以是标准 JSON，也可以是 shell 写法（键名不加引号、单引号字符串）----
// 把 shell 写法转成标准 JSON：键名补双引号，单引号字符串改双引号；字符串内部原样保留
export function relaxJson(src) {
  let out = '', i = 0, prev = ''
  while (i < src.length) {
    const ch = src[i]
    if (ch === '"' || ch === "'") {
      let j = i + 1, body = ''
      while (j < src.length && src[j] !== ch) {
        if (src[j] === '\\') { const nx = src[j + 1] ?? ''; body += ch === "'" && nx === "'" ? "'" : '\\' + nx; j += 2; continue }
        body += ch === "'" && src[j] === '"' ? '\\"' : src[j]; j++
      }
      out += '"' + body + '"'; prev = '"'; i = j + 1; continue
    }
    if (/[A-Za-z_$]/.test(ch)) {
      const m = /^[A-Za-z_$][\w$.]*/.exec(src.slice(i))[0]
      const isKey = (prev === '{' || prev === ',') && /^\s*:/.test(src.slice(i + m.length))
      out += isKey ? JSON.stringify(m) : m; prev = 'w'; i += m.length; continue
    }
    if (!/\s/.test(ch)) prev = ch
    out += ch; i++
  }
  return out
}
function mongoArgs(text) {
  try { return JSON.parse(`[${text}]`) } catch { /* 再按 shell 写法试一次 */ }
  try { return JSON.parse(`[${relaxJson(text)}]`) } catch {
    throw bad('参数写不对：要像 {"a": 1} 或 {a: 1, b: \'x\'} 这样；ObjectId(...)、ISODate(...) 这类函数暂不支持')
  }
}
async function withMongo(r, fn) {
  const { MongoClient } = require('mongodb')
  const auth = r.user ? `${encodeURIComponent(r.user)}:${encodeURIComponent(r.password)}@` : ''
  const c = new MongoClient(`mongodb://${auth}${r.host}:${r.port}/?directConnection=true&authSource=${encodeURIComponent(r.database || 'admin')}`,
    { serverSelectionTimeoutMS: 10_000, connectTimeoutMS: 10_000 })
  await c.connect()
  try { return await fn(c) } finally { c.close().catch(() => {}) }
}
const flat = (d) => Object.fromEntries(Object.entries(d ?? {}).map(([k, v]) => [k, v?._bsontype ? String(v) : v]))
const MONGO_READ = ['find', 'findOne', 'countDocuments', 'estimatedDocumentCount', 'aggregate', 'distinct']
const MONGO_WRITE = ['insertOne', 'insertMany', 'updateOne', 'updateMany', 'deleteOne', 'deleteMany', 'replaceOne']
const mongoOps = {
  databases: (r) => withMongo(r, async (c) => (await c.db('admin').admin().listDatabases({ nameOnly: true })).databases.map((x) => x.name)),
  tables: (r, db) => withMongo(r, async (c) => (await c.db(db).listCollections({}, { nameOnly: true }).toArray())
    .map((x) => ({ name: x.name, type: x.type === 'view' ? 'view' : 'table' })).sort((a, b) => a.name.localeCompare(b.name))),
  columns: (r, db, t) => withMongo(r, async (c) => {
    const seen = new Map()
    for (const d of await c.db(db).collection(t).find({}).limit(LIMIT).toArray())
      for (const [k, v] of Object.entries(d)) { const ty = v?._bsontype ?? (Array.isArray(v) ? 'array' : v === null ? 'null' : typeof v); (seen.get(k) ?? seen.set(k, new Set()).get(k)).add(ty) }
    return table([...seen].map(([k, ts]) => ({ 字段: k, 类型: [...ts].join(' / ') })))
  }),
  rows: (r, db, t) => withMongo(r, async (c) => table((await c.db(db).collection(t).find({}).limit(LIMIT).toArray()).map(flat))),
  query: (r, db, text, w) => withMongo(r, async (c) => {
    const m = String(text ?? '').trim().replace(/;\s*$/, '').match(/^db\.([^.(\s]+)\.(\w+)\(([\s\S]*)\)(?:\.limit\((\d+)\))?$/)
    if (!m) throw bad('MongoDB 查询这样写：db.集合名.find({字段: 值})，也支持 findOne / countDocuments / aggregate([...]) / distinct("字段")')
    const [, coll, op, argText, lim] = m
    if (!MONGO_READ.includes(op) && !(w && MONGO_WRITE.includes(op))) throw bad(w ? `不支持 ${op}` : `当前是只读连接：只能用 ${MONGO_READ.join(' / ')}。要写数据，请在连接里打开「允许写入」`)
    const args = mongoArgs(argText)
    if (!w && op === 'aggregate' && JSON.stringify(args[0] ?? []).match(/"\$(out|merge)"/)) throw bad('只读连接里的 aggregate 不能用 $out / $merge')
    const col = c.db(db).collection(coll)
    if (op === 'find') return table((await col.find(args[0] ?? {}, { projection: args[1] }).limit(Math.min(Number(lim) || MAX_ROWS, MAX_ROWS)).toArray()).map(flat))
    if (op === 'aggregate') return table((await col.aggregate(args[0] ?? []).toArray()).map(flat))
    const out = await col[op](...args)
    if (op === 'findOne') return table(out ? [flat(out)] : [])
    if (op === 'distinct') return redisRows(out.map((x) => (x?._bsontype ? String(x) : x)))
    return table([typeof out === 'object' ? flat(out) : { 结果: out }])
  }),
}
// ---- HTTP 接口的几家（ClickHouse / Elasticsearch / TDengine / HBase）共用：经 SSH 时 host:port 已是本地隧道 ----
const enc = encodeURIComponent
const errText = (d) => (typeof d === 'string' ? d.trim() : d?.error?.reason ?? d?.error?.root_cause?.[0]?.reason ?? d?.desc ?? d?.exception ?? JSON.stringify(d))
async function http(r, method, path, { body, headers = {}, auth = true, timeout = 30_000 } = {}) {
  const h = { ...headers }
  if (auth && r.user) h.Authorization = 'Basic ' + Buffer.from(`${r.user}:${r.password}`).toString('base64')
  const res = await fetch(`http://${r.host}:${r.port}${path}`, { method, headers: h, body, signal: AbortSignal.timeout(timeout) })
  const text = await res.text()
  let data; try { data = text ? JSON.parse(text) : null } catch { data = text }
  if (!res.ok) throw bad(`HTTP ${res.status}：${errText(data)}`.slice(0, 1000))
  return data
}
const done = { columns: ['结果'], rows: [['执行成功']], note: '' }

// ---- ClickHouse（HTTP 8123）：只读时带 readonly=2，服务端直接拒绝写 ----
function ch(r, db, sql, ro = true) {
  const p = new URLSearchParams({ database: db || r.database || 'default', default_format: 'JSON', ...(ro ? { readonly: '2' } : {}),
    max_result_rows: String(MAX_ROWS + 1), result_overflow_mode: 'break' })
  return http(r, 'POST', `/?${p}`, { body: sql, auth: false, headers: { 'X-ClickHouse-User': r.user || 'default', 'X-ClickHouse-Key': r.password || '' } })
}
const chTable = (d) => (d && typeof d === 'object' && d.meta ? table(d.data, d.meta.map((x) => x.name)) : done)
const chOps = {
  databases: async (r) => (await ch(r, '', 'SHOW DATABASES')).data.map((x) => x.name),
  tables: async (r, db) => (await ch(r, db, `SELECT name, engine FROM system.tables WHERE database = ${lit(db)} ORDER BY name`)).data
    .map((x) => ({ name: x.name, type: /view/i.test(x.engine) ? 'view' : 'table' })),
  columns: async (r, db, t) => chTable(await ch(r, db,
    `SELECT name AS \`字段\`, type AS \`类型\`, default_expression AS \`默认值\`, comment AS \`注释\` FROM system.columns WHERE database = ${lit(db)} AND table = ${lit(t)} ORDER BY position`)),
  rows: async (r, db, t) => chTable(await ch(r, db, `SELECT * FROM ${qMy(db)}.${qMy(t)} LIMIT ${LIMIT}`)),
  query: async (r, db, text, w) => chTable(await ch(r, db, assertReadSql(text, w), !w)),
}

// ---- Elasticsearch：「表」是索引；查询框写 SQL（走 _sql，本身只读），或写 `GET /索引/_search {...}` 这种 REST ----
function esFields(props, pre = '', out = []) {
  for (const [k, v] of Object.entries(props ?? {})) { if (v.properties) esFields(v.properties, `${pre}${k}.`, out); else out.push({ 字段: pre + k, 类型: v.type ?? 'object' }) }
  return out
}
function esResult(d) {
  if (d?.columns && Array.isArray(d.rows)) return { columns: d.columns.map((c) => c.name), rows: d.rows.slice(0, MAX_ROWS).map((x) => x.map(cell)), note: d.cursor ? `只显示前 ${d.rows.length} 行` : '' }
  if (d?.aggregations && !d?.hits?.hits?.length) return table(Object.entries(d.aggregations).map(([k, v]) => ({ 聚合: k, 结果: v })))
  if (d?.hits?.hits) return table(d.hits.hits.map((h) => ({ _index: h._index, _id: h._id, ...h._source })))
  if (Array.isArray(d)) return table(d)
  if (d == null || typeof d !== 'object') return { columns: ['结果'], rows: [[cell(d)]], note: '' }
  return table([d])
}
const ES_READ_POST = /\/(_search|_count|_msearch|_sql|_mget|_validate|_explain|_field_caps)\b/
const esOps = {
  databases: async (r) => { await http(r, 'GET', '/'); return ['全部索引'] },
  tables: async (r) => ((await http(r, 'GET', '/_cat/indices?format=json&h=index&s=index')) ?? [])
    .filter((x) => !x.index.startsWith('.')).map((x) => ({ name: x.index, type: 'table' })),
  columns: async (r, db, t) => table(Object.values((await http(r, 'GET', `/${enc(t)}/_mapping`)) ?? {}).flatMap((x) => esFields(x.mappings?.properties))),
  rows: async (r, db, t) => esResult(await http(r, 'POST', `/${enc(t)}/_search`, { body: JSON.stringify({ size: LIMIT }), headers: { 'Content-Type': 'application/json' } })),
  query: async (r, db, text, w) => {
    const body = String(text ?? '').trim()
    const m = body.match(/^(GET|POST|PUT|DELETE|HEAD)\s+(\S+)\s*([\s\S]*)$/i)
    if (!m) return esResult(await http(r, 'POST', '/_sql?format=json', { body: JSON.stringify({ query: assertReadSql(body, w), fetch_size: MAX_ROWS }), headers: { 'Content-Type': 'application/json' } }))
    const method = m[1].toUpperCase(), path = m[2].startsWith('/') ? m[2] : `/${m[2]}`
    if (!w && !(method === 'GET' || method === 'HEAD' || (method === 'POST' && ES_READ_POST.test(path))))
      throw bad('当前是只读连接：只能 GET，或 POST 到 _search / _count / _sql 等查询接口。要写数据，请在连接里打开「允许写入」')
    return esResult(await http(r, method, path, { body: m[3] || undefined, headers: m[3] ? { 'Content-Type': 'application/json' } : {} }))
  },
}

// ---- TDengine（taosAdapter REST 6041）：兼容 3.x（column_meta）和 2.x（head）两种返回 ----
async function td(r, db, sql) {
  const d = await http(r, 'POST', `/rest/sql${db ? '/' + enc(db) : ''}`, { body: sql, headers: { 'Content-Type': 'text/plain' } })
  if ((d?.code && d.code !== 0) || d?.status === 'error') throw bad(d.desc || `TDengine 错误 ${d.code}`)
  const data = d?.data ?? []
  return { columns: d?.column_meta?.map((x) => x[0]) ?? d?.head ?? [], rows: data.slice(0, MAX_ROWS).map((x) => x.map(cell)), note: data.length > MAX_ROWS ? `共 ${data.length} 行，只显示前 ${MAX_ROWS} 行` : '' }
}
const TD_COLS = { field: '字段', type: '类型', length: '长度', note: '备注', encode: '编码', compress: '压缩', level: '压缩级别' }
const tdOps = {
  databases: async (r) => (await td(r, '', 'SHOW DATABASES')).rows.map((x) => x[0]),
  tables: async (r, db) => {
    const st = (await td(r, db, 'SHOW STABLES')).rows.map((x) => ({ name: x[0], type: 'table' }))
    const tb = (await td(r, db, 'SHOW TABLES')).rows.slice(0, 1000).map((x) => ({ name: x[0], type: 'table' }))
    return [...st, ...tb]
  },
  columns: async (r, db, t) => { const d = await td(r, db, `DESCRIBE ${qMy(t)}`); d.columns = d.columns.map((x) => TD_COLS[x] ?? x); return d },
  rows: (r, db, t) => td(r, db, `SELECT * FROM ${qMy(t)} LIMIT ${LIMIT}`),
  query: (r, db, text, w) => td(r, db, assertReadSql(text, w)),
}

// ---- HBase（REST / Stargate 8080）：「库」是命名空间；只读，查询写 `get 表 行键` 或 `scan 表 [行键前缀]` ----
const b64 = (x) => Buffer.from(String(x ?? ''), 'base64').toString('utf8')
const hb = (r, path) => http(r, 'GET', path, { headers: { Accept: 'application/json' } })
const hbName = (db, t) => (db && db !== 'default' && !String(t).includes(':') ? `${db}:${t}` : t)
function hbRows(d) {
  const out = []
  for (const row of d?.Row ?? []) for (const c of row.Cell ?? []) out.push({ 行键: b64(row.key), 列: b64(c.column), 值: b64(c.$), 时间戳: c.timestamp })
  return table(out)
}
const hbaseOps = {
  databases: async (r) => { const d = await hb(r, '/namespaces').catch(() => null); return d?.Namespace?.length ? d.Namespace : ['default'] },
  tables: async (r, db) => ((await hb(r, `/namespaces/${enc(db || 'default')}/tables`))?.table ?? []).map((x) => ({ name: String(x.name).replace(/^[^:]+:/, ''), type: 'table' })),
  columns: async (r, db, t) => table(((await hb(r, `/${enc(hbName(db, t))}/schema`))?.ColumnSchema ?? [])
    .map((x) => ({ 列族: x.name, 版本数: x.VERSIONS, 压缩: x.COMPRESSION, TTL: x.TTL }))),
  rows: async (r, db, t) => hbRows(await hb(r, `/${enc(hbName(db, t))}/*?limit=${LIMIT}`)),
  query: async (r, db, text) => {
    const [cmd, t, key = ''] = words(String(text ?? '').trim())
    if (!t || !/^(get|scan)$/i.test(cmd ?? '')) throw bad('HBase 只支持读：get 表名 行键，或 scan 表名 [行键前缀]')
    if (/^get$/i.test(cmd)) { if (!key) throw bad('get 要带行键'); return hbRows(await hb(r, `/${enc(hbName(db, t))}/${enc(key)}`)) }
    return hbRows(await hb(r, `/${enc(hbName(db, t))}/${enc(key)}*?limit=${MAX_ROWS}`))
  },
}
// ---- Hive（HiveServer2 Thrift 10000，PLAIN 认证）----
async function withHive(r, db, fn) {
  const hive = require('hive-driver')
  const { TCLIService, TCLIService_types: T } = hive.thrift
  const client = new hive.HiveClient(TCLIService, T), utils = new hive.HiveUtils(T)
  await client.connect({ host: r.host, port: r.port, options: { connect_timeout: 10_000 } }, new hive.connections.TcpConnection(),
    new hive.auth.PlainTcpAuthentication({ username: r.user || 'anonymous', password: r.password || 'anonymous' }))
  const session = await client.openSession({ client_protocol: T.TProtocolVersion.HIVE_CLI_SERVICE_PROTOCOL_V10 })
  const run = async (sql) => {
    const op = await session.executeStatement(sql, { runAsync: true })
    try { await utils.waitUntilReady(op, false, () => {}); await utils.fetchAll(op); return utils.getResult(op).getValue() ?? [] } finally { op.close().catch(() => {}) }
  }
  try { if (db) await run(`USE ${qMy(db)}`); return await fn(run) } finally { await session.close().catch(() => {}); client.close().catch?.(() => {}) }
}
const unprefix = (rows) => rows.map((o) => Object.fromEntries(Object.entries(o).map(([k, v]) => [k.replace(/^[^.]+\./, ''), v])))
const hiveOps = {
  databases: (r) => withHive(r, '', async (run) => (await run('SHOW DATABASES')).map((x) => Object.values(x)[0])),
  tables: (r, db) => withHive(r, db, async (run) => (await run('SHOW TABLES')).map((x) => ({ name: x.tab_name ?? Object.values(x)[0], type: 'table' }))),
  columns: (r, db, t) => withHive(r, db, async (run) => table(await run(`DESCRIBE ${qMy(t)}`))),
  rows: (r, db, t) => withHive(r, db, async (run) => table(unprefix(await run(`SELECT * FROM ${qMy(t)} LIMIT ${LIMIT}`)))),
  query: (r, db, text, w) => withHive(r, db, async (run) => table(unprefix(await run(assertReadSql(text, w))))),
}

// ---- SQLite（node 自带 node:sqlite）/ DuckDB：本机文件，只读时以只读方式打开 ----
function withSqlite(r, w, fn) {
  const { DatabaseSync } = require('node:sqlite')
  const d = new DatabaseSync(r.file, { readOnly: !w })
  try { return fn(d) } finally { d.close() }
}
const sqliteOps = {
  databases: async () => ['main'],
  tables: async (r) => withSqlite(r, false, (d) => d.prepare("SELECT name, type FROM sqlite_master WHERE type IN ('table','view') AND name NOT LIKE 'sqlite_%' ORDER BY name").all()
    .map((x) => ({ name: x.name, type: x.type }))),
  columns: async (r, db, t) => withSqlite(r, false, (d) => table(d.prepare(`SELECT name 字段, type 类型, "notnull" 非空, dflt_value 默认值, pk 主键 FROM pragma_table_info(${lit(t)})`).all())),
  rows: async (r, db, t) => withSqlite(r, false, (d) => table(d.prepare(`SELECT * FROM ${qPg(t)} LIMIT ${LIMIT}`).all())),
  query: async (r, db, text, w) => withSqlite(r, w, (d) => {
    const st = d.prepare(assertReadSql(text, w))
    const cols = st.columns?.().map((c) => c.name) ?? []
    return cols.length ? table(st.all(), cols) : affected(st.run().changes)
  }),
}
async function withDuck(r, w, fn) {
  const { DuckDBInstance } = await import('@duckdb/node-api')
  const inst = await DuckDBInstance.create(r.file, w ? {} : { access_mode: 'READ_ONLY' })
  const con = await inst.connect()
  const run = async (sql) => { const rd = await con.runAndReadAll(sql); return table(rd.getRowObjectsJS(), rd.columnNames()) }
  try { return await fn(run) } finally { try { con.closeSync?.() } catch {} try { inst.closeSync?.() } catch {} }
}
const duckOps = {
  databases: async () => ['main'],
  tables: (r) => withDuck(r, false, async (run) => (await run("SELECT table_schema s, table_name n, table_type t FROM information_schema.tables ORDER BY 1, 2")).rows
    .map(([sc, n, t]) => ({ name: sc === 'main' ? n : `${sc}.${n}`, type: /view/i.test(t) ? 'view' : 'table' }))),
  columns: (r, db, t) => withDuck(r, false, (run) => { const [sc, n] = splitSchema(t, 'main'); return run(
    `SELECT column_name "字段", data_type "类型", is_nullable "可空", column_default "默认值" FROM information_schema.columns WHERE table_schema = ${lit(sc)} AND table_name = ${lit(n)} ORDER BY ordinal_position`) }),
  rows: (r, db, t) => withDuck(r, false, (run) => { const [sc, n] = splitSchema(t, 'main'); return run(`SELECT * FROM ${qPg(sc)}.${qPg(n)} LIMIT ${LIMIT}`) }),
  query: (r, db, text, w) => withDuck(r, w, (run) => run(assertReadSql(text, w))),
}

const OPS = { mysql: mysqlOps, pg: pgOps, mssql: msOps, oracle: oraOps, dm: oraOps, redis: redisOps, mongo: mongoOps,
  clickhouse: chOps, es: esOps, tdengine: tdOps, hive: hiveOps, hbase: hbaseOps, sqlite: sqliteOps, duckdb: duckOps }

// 连不上时把常见错误翻成中文；经 SSH 的再带上 ssh 自己的报错
function explain(e, c, r) {
  const msg = String(e?.message ?? e)
  if (e?.code && typeof e.code === 'number') return e
  const sshErr = c.via === 'ssh' && r ? tunnelError(c, ...r.origin) : ''
  // 经 SSH 且 ssh 自己报错、驱动只看到连接被断：根因在 SSH，先说 SSH
  if (sshErr && /ECONNRESET|socket hang up|closed|terminated|ended|EPIPE|ETIMEDOUT|timed? ?out|timeout/i.test(msg))
    return bad(`SSH 连不上 ${c.sshHost}：${sshErr}（数据库驱动报：${msg}）`.slice(0, 1500), 400)
  let hint = ''
  if (/ECONNREFUSED|connection refused/i.test(msg)) hint = '连接被拒绝：地址或端口不对，或服务没启动'
  else if (/ETIMEDOUT|timed? ?out|timeout/i.test(msg)) hint = '连接超时：网络不通或被防火墙挡住'
  else if (/ENOTFOUND|getaddrinfo/i.test(msg)) hint = '地址解析不了：检查主机名'
  else if (/ECONNRESET|socket hang up|closed/i.test(msg) && sshErr) hint = 'SSH 隧道断开'
  else if (/access denied|authentication|password|auth failed|login failed|WRONGPASS|NOAUTH/i.test(msg)) hint = '账号或密码不对'
  const text = [hint, msg, sshErr && `SSH：${sshErr}`].filter(Boolean).join('；').slice(0, 1500)
  return bad(text, 400)
}
const withTimeout = (p, ms = 45_000) => Promise.race([p, new Promise((_, no) => setTimeout(() => no(bad('超过 45 秒没有返回，已放弃')), ms).unref())])

export function createDbApi(file, vaultFile) {
  const cfg = new DbConfigs(file), vault = new Vault(vaultFile)
  async function exec(c, op, ...args) {
    let r
    try { r = await resolve(c, vault); return await withTimeout(OPS[r.family][op](r, ...args)) } catch (e) { throw explain(e, c, r) }
  }
  return async function handle(req, parts, readBody, query) {
    const m = req.method, q = (k) => query?.get(k) ?? ''
    if (parts[0] === 'kinds' && m === 'GET') return Object.keys(DB_KINDS)
    // 保存前先试连：用表单里的内容，不落盘
    if (parts[0] === 'test' && m === 'POST') { const c = normalize(await readBody(req)); const dbs = await exec(c, 'databases'); return { ok: true, databases: dbs.length } }
    if (parts[0] !== 'connections') throw bad('没有这个接口', 404)
    if (!parts[1] && m === 'GET') return cfg.all()
    if (!parts[1] && m === 'PUT') return cfg.put(await readBody(req))
    const c = cfg.get(decodeURIComponent(parts[1]))
    if (!c) throw bad('没有这条连接（可能已被删除）', 404)
    if (!parts[2] && m === 'DELETE') { cfg.remove(c.id); return { ok: true } }
    if (parts[2] === 'databases' && m === 'GET') return exec(c, 'databases')
    if (parts[2] === 'tables' && m === 'GET') return exec(c, 'tables', q('db'))
    if (parts[2] === 'columns' && m === 'GET') return exec(c, 'columns', q('db'), q('table'))
    if (parts[2] === 'rows' && m === 'GET') return exec(c, 'rows', q('db'), q('table'))
    if (parts[2] === 'query' && m === 'POST') { const b = await readBody(req); return exec(c, 'query', s(b.db, 200), String(b.sql ?? '').slice(0, 200_000), c.writable) }
    throw bad('没有这个接口', 404)
  }
}
