// 右侧终端要用的命令装了没有：和 bin/claude-code、bin/codex-cli 找命令的位置保持一致
import { accessSync, constants, readFileSync } from 'node:fs';
import { join, delimiter } from 'node:path';
import { homedir } from 'node:os';

const EXTRA = ['/opt/homebrew/bin', '/usr/local/bin'];
const CANDIDATES = {
  claude: { cmd: 'claude', fixed: ['/opt/homebrew/bin/claude'] },
  codex: { cmd: 'codex', fixed: ['/Applications/ChatGPT.app/Contents/Resources/codex-cli/bin/codex'] },
  antigravity: { cmd: 'agy', fixed: [join(homedir(), '.local/bin/agy')] },
};

const runnable = (p) => { try { accessSync(p, constants.X_OK); return true; } catch { return false; } };

function find(agent) {
  const c = CANDIDATES[agent];
  if (!c) return null;
  for (const p of c.fixed) if (runnable(p)) return p;
  const dirs = [...String(process.env.PATH ?? '').split(delimiter), ...EXTRA].filter(Boolean);
  for (const d of dirs) { const p = join(d, c.cmd); if (runnable(p)) return p; }
  return null;
}

// Antigravity 装了不等于能用：没登录时只会在终端里报错。登录凭据存在系统钥匙串里读不到，
// 所以看它自己的日志（cli.log 指向最近一次运行）：没登录时每分钟都会记一条 "You are not logged into Antigravity"，
// 日志末尾 200 行里没有这句，才算确认已登录。没有日志（从没跑过）也算没登录
const AGY_LOG = join(homedir(), '.gemini/antigravity-cli/cli.log');
function antigravityLoggedIn() {
  try {
    const tail = readFileSync(AGY_LOG, 'utf8').split('\n').slice(-200).join('\n');
    return tail.trim() !== '' && !/not logged into Antigravity/i.test(tail);
  } catch { return false; }
}
const READY = { antigravity: antigravityLoggedIn };

// 结果缓存 10 秒：页面频繁问也不会一直扫磁盘，装好、登录好后很快能看到
let cache = null, at = 0;
export function agentsInstalled() {
  if (cache && Date.now() - at < 10_000) return cache;
  cache = Object.fromEntries(Object.keys(CANDIDATES).map((a) => [a, !!find(a) && (READY[a]?.() ?? true)]));
  at = Date.now();
  return cache;
}
