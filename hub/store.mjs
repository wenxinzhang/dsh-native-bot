// 本地存储：单个 JSON 文件。一个 DSH 对话 = 一个群（按 DSH 会话 ID 区分）。
// 群消息按群内编号 #1、#2… 递增；每条消息带 rev，界面按 rev 合并，旧状态不会覆盖新状态。
import { readFileSync, writeFileSync, existsSync, mkdirSync, renameSync, copyFileSync } from 'node:fs';
import { dirname } from 'node:path';

const VERSION = 3;

// 主文件损坏时退回 .bak；两者都坏才报错，不静默清空
function load(file) {
  for (const f of [file, `${file}.bak`]) {
    if (!existsSync(f)) continue;
    try { return JSON.parse(readFileSync(f, 'utf8')); }
    catch (e) { console.error(`[store] ${f} 无法解析：${e.message}`); }
  }
  if (existsSync(file)) throw new Error(`状态文件 ${file} 已损坏且没有可用备份，请手动检查后再启动`);
  return null;
}

export class Store {
  constructor(file) {
    this.file = file;
    const s = load(file);
    // 旧版（项目制）数据不再兼容：直接从空白开始，旧文件不动
    this.state = s?.version === VERSION ? s : { version: VERSION, groups: [], messages: [], seq: 0 };
    this.lastBak = 0;
  }

  save() {
    mkdirSync(dirname(this.file), { recursive: true });
    const tmp = `${this.file}.tmp`;
    writeFileSync(tmp, JSON.stringify(this.state, null, 2));
    const now = Date.now();
    if (now - this.lastBak > 30_000 && existsSync(this.file)) {
      try { copyFileSync(this.file, `${this.file}.bak`); this.lastBak = now; } catch { /* 备份失败不阻塞保存 */ }
    }
    renameSync(tmp, this.file);
  }

  // ---- 群：一个 DSH 对话一个 ----
  group(id) { return this.state.groups.find((g) => g.id === id) ?? null; }

  // 打开（没有就建）；工作目录或名称变了就更新
  openGroup({ id, cwd, name }) {
    let g = this.group(id);
    if (!g) {
      g = { id, cwd, name, createdAt: new Date().toISOString(), no: 0 };
      this.state.groups.push(g);
      this.save();
    } else if (g.cwd !== cwd || g.name !== name) {
      Object.assign(g, { cwd, name });
      this.save();
    }
    return g;
  }

  // 删除对话：群和它的消息一起删
  dropGroup(id) {
    const before = this.state.groups.length;
    this.state.groups = this.state.groups.filter((g) => g.id !== id);
    this.state.messages = this.state.messages.filter((m) => m.groupId !== id);
    if (this.state.groups.length !== before) this.save();
  }

  // ---- 消息 ----
  messages(groupId) { return this.state.messages.filter((m) => m.groupId === groupId); }
  message(id) { return this.state.messages.find((m) => m.id === id) ?? null; }
  byNo(groupId, no) { return this.state.messages.find((m) => m.groupId === groupId && m.no === no) ?? null; }

  // 用户发言和智能体回复占群内编号；投递卡片（task）只是状态，不占编号
  addMessage(m) {
    const g = this.group(m.groupId);
    const msg = { id: `m${++this.state.seq}`, at: new Date().toISOString(), rev: 1, ...m };
    if (g && m.role !== 'task') msg.no = ++g.no;
    this.state.messages.push(msg);
    this.save();
    return msg;
  }

  patchMessage(id, patch) {
    const m = this.message(id);
    if (!m) return null;
    Object.assign(m, patch);
    m.rev = (m.rev ?? 0) + 1;
    this.save();
    return m;
  }
}
