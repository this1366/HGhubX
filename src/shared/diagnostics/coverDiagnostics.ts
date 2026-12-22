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
  tracePlayback("cover.cache", {
    op: fields.op,
    tab: fields.tab || "unknown",
    key_hash: coverKeyHash(fields.url),
    source: fields.source ?? null,
    status: fields.status ?? null,
    count_before: fields.beforeCount ?? null,
    count_after: fields.afterCount ?? null,
  });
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
