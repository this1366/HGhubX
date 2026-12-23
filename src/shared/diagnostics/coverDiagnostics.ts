// 封面缓存 / 「我的」下拉刷新 —— 结构化诊断埋点（复用 tracePlayback 通道）。
// 设计：
//  - 仅在诊断日志开启时由 tracePlayback 内部落盘到 debug.log；关闭时为纯 no-op，零额外开销。
//  - 复用现有日志上限与「导出诊断日志」分享链路，不新增落盘路径。
//  - 脱敏：只记录 URL 的轻量 hash，不落封面 URL 明文；绝不记录 WebDAV 账号/密码/Token/Cookie 等凭据。
import { playbackLogEnabled, tracePlayback } from "./playbackDiagnostics";

// FNV-1a 32 位 → 8 位十六进制。仅用于在日志里稳定区分不同封面 key，避免落明文与膨胀。
export function coverKeyHash(url: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < url.length; i += 1) {
    h ^= url.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h.toString(16).padStart(8, "0");
}

export type CoverHitSource = "memory" | "local" | "network" | "miss";

// 封面高频 lookup 短窗口聚合: 同一 session/tab/key_hash/hitSource 的命中只出 1 条汇总, 抑制刷屏。
const COVER_SESSION = Math.random().toString(36).slice(2, 10);
const COVER_WINDOW_MS = 2000;
const coverAgg = new Map<string, { tab: string; key: string; hit: string; count: number }>();
let coverFlushTimer: ReturnType<typeof setTimeout> | undefined;

// 封面缓存命中/写入埋点。
//  - lookup：报告命中源（memory=内存镜像 / local=IndexedDB / miss=未命中）。
//  - capture：报告写入前后缓存张数与网络状态/异常摘要。
export function logCoverCache(fields: {
  op: "lookup" | "capture";
  url: string;
  tab?: string;
  source?: CoverHitSource;
  status?: number | string;
  beforeCount?: number;
  afterCount?: number;
}): void {
  if (!playbackLogEnabled()) return;
  const key = coverKeyHash(fields.url);
  const tab = fields.tab || "unknown";
  // 默认保留: 未命中(miss) 与所有 capture(写入/抓取错误/淘汰) 事件——逐条输出便于定位异常。
  if (fields.op === "capture" || fields.source === "miss") {
    tracePlayback("cover.cache", {
      op: fields.op,
      tab,
      key_hash: key,
      source: fields.source ?? null,
      status: fields.status ?? null,
      count_before: fields.beforeCount ?? null,
      count_after: fields.afterCount ?? null,
      session: COVER_SESSION,
    });
    return;
  }
  // 命中类(memory/local/inflight/throttled/idb-unavailable): 按 (session, tab, coverKey, hitSource) 短窗口合并, 仅输出一条汇总, 抑制高频 lookup 刷屏。
  const hit = fields.source ?? (fields.status !== undefined && fields.status !== null ? String(fields.status) : "hit");
  const ak = `${tab}|${key}|${hit}`;
  const rec = coverAgg.get(ak);
  if (rec) rec.count += 1;
  else coverAgg.set(ak, { tab, key, hit, count: 1 });
  if (coverFlushTimer === undefined) coverFlushTimer = setTimeout(flushCoverAgg, COVER_WINDOW_MS);
}

function flushCoverAgg(): void {
  coverFlushTimer = undefined;
  if (!playbackLogEnabled()) { coverAgg.clear(); return; }
  for (const rec of coverAgg.values()) {
    tracePlayback("cover.cache", {
      op: "lookup_batch",
      tab: rec.tab,
      key_hash: rec.key,
      hit_source: rec.hit,
      count: rec.count,
      session: COVER_SESSION,
    });
  }
  coverAgg.clear();
}

// 「我的」页面下拉刷新埋点：触发条数、起止时间、空列表分支、refreshing 复位状态。
export function logPullRefresh(fields: {
  phase: "start" | "end";
  tab?: string;
  counts?: { fav: number; history: number; post: number };
  isEmpty?: boolean;
  refreshingReset?: boolean;
  durationMs?: number;
}): void {
  if (!playbackLogEnabled()) return;
  tracePlayback("profile.pull", {
    phase: fields.phase,
    tab: fields.tab ?? "unknown",
    n_fav: fields.counts?.fav ?? null,
    n_history: fields.counts?.history ?? null,
    n_post: fields.counts?.post ?? null,
    empty: fields.isEmpty ?? null,
    reset: fields.refreshingReset ?? null,
    dur_ms: fields.durationMs ?? null,
  });
}
