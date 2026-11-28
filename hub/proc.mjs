// 进程/路径小工具（终端转发 relay.mjs 用）

// 路径比较：Windows 下不区分大小写、统一分隔符、去掉末尾斜杠
export const samePath = (a, b) => {
  // 反斜杠用字符码表示：写文件的通道会把双反斜杠压成一个，直接写转义不可靠
  const BS = String.fromCharCode(92);
  const n = (s) => String(s ?? '').split(BS).join('/').replace(/\/+/g, '/').replace(/\/$/, '').replace(/^\/private(?=\/(?:tmp|var|etc)(?:\/|$))/, '').toLowerCase();
  return n(a) === n(b);
};

// 判断某个 PID 是否还活着（只探测，不发真实信号）
export function alive(pid) {
  try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; }
}