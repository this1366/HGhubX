/**
 * [COVER_TRACE] 临时调试日志（定位杀进程重进时首屏加载耗时来源）。
 * 统一前缀方便 logcat 过滤: adb logcat | grep COVER_TRACE
 * 后续一键删除：删本文件 + 所有 import/调用 `coverTrace` 即可。
 */
const PREFIX = "[COVER_TRACE]";

function shortHash(s: string): string {
  let h = 0;
  for (let i = 0; i < s.length; i++) h = ((h << 5) - h + s.charCodeAt(i)) | 0;
  return (h >>> 0).toString(36).slice(0, 8);
}

// ─── 单张封面打点 ─────────────────────────────────────────────────────
type CoverResult = "hit" | "miss" | "error";
type CoverSource = "memory" | "indexeddb" | "network" | "none";

interface TabStats { total: number; hit: number; miss: number; network_fallback: number; readMs: number }
const tabStats = new Map<string, TabStats>();

export function coverHit(src: string, result: CoverResult, source: CoverSource, ms: number, tab = ""): void {
  const key = shortHash(src);
  console.log(`${PREFIX} cover[${key}] ${result} src=${source} ${ms.toFixed(1)}ms tab=${tab}`);
  if (!tab) return;
  const s = tabStats.get(tab) ?? { total: 0, hit: 0, miss: 0, network_fallback: 0, readMs: 0 };
  s.total++;
  if (result === "hit") s.hit++;
  else { s.miss++; if (source === "network") s.network_fallback++; }
  s.readMs += ms;
  tabStats.set(tab, s);
  scheduleFlush(tab);
}

// ─── 汇总 debounce（最后一张完成 1.5s 后输出）────────────────────────
const flushTimers = new Map<string, ReturnType<typeof setTimeout>>();
function scheduleFlush(tab: string, delay = 1500): void {
  const prev = flushTimers.get(tab);
  if (prev) clearTimeout(prev);
  flushTimers.set(tab, setTimeout(() => flushSummary(tab), delay));
}

function flushSummary(tab: string): void {
  const s = tabStats.get(tab);
  if (!s || s.total === 0) return;
  const avg = s.readMs / s.total;
  console.log(`${PREFIX} summary[${tab}] total=${s.total} hit=${s.hit} miss=${s.miss} network_fallback=${s.network_fallback} avg_read_ms=${avg.toFixed(1)}`);
  tabStats.delete(tab);
}

// ─── 列表请求耗时 ───────────────────────────────────────────────────
export function traceRequest(label: string, phase: "start" | "response" | "parsed", ms: number): void {
  console.log(`${PREFIX} req[${label}] ${phase} ${ms.toFixed(1)}ms`);
}

// ─── 骨架屏时长 ─────────────────────────────────────────────────────
export function traceSkeleton(label: string, ms: number): void {
  console.log(`${PREFIX} skeleton[${label}] visible_for=${ms.toFixed(1)}ms`);
}
