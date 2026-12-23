//! 离线下载前端封装：Tauri 命令调用 + 从 play_info 构造 StreamSpec。
import { invoke } from "@tauri-apps/api/core";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import type { PlayInfo, PlayQuality } from "../../shared/api/types";

export type OfflineStatus = "queued" | "downloading" | "paused" | "done" | "failed" | "canceled";

export type StreamSpec = {
  kind: "hls" | "mp4";
  url: string;
  inline_playlist?: string | null;
  base?: string | null;
};

/** 与后端 `JobInfo`（snake_case 序列化）一一对应。 */
export type OfflineJob = {
  id: string;
  source_id: string;
  vid: string;
  ep: number;
  title: string;
  cover: string;
  quality_label: string;
  status: OfflineStatus;
  progress: number;
  downloaded_bytes: number;
  total_bytes: number;
  error?: string | null;
  local_file?: string | null;
  merged_file?: string | null;
  merge_error?: string | null;
  dir?: string;
};

export type EnqueueInput = {
  id?: string;
  source_id: string;
  vid: string;
  ep: number;
  title: string;
  cover: string;
  quality_label: string;
  stream: StreamSpec;
  /** 下载并发线数（1~5），缺省由后端按 3 处理；实际值由调用方从设置读取注入。 */
  concurrency?: number;
};

export type OfflineStats = { done: number; total: number; usedBytes: number; usedMb: number };

export const enqueueOffline = (request: EnqueueInput) => invoke<OfflineJob>("offline_enqueue", { request });
export const listOffline = () => invoke<OfflineJob[]>("offline_list");
export const cancelOffline = (id: string) => invoke<OfflineJob>("offline_cancel", { id });
export const retryOffline = (id: string, concurrency?: number) =>
  invoke<OfflineJob>("offline_retry", { id, concurrency: concurrency ?? null });
export const resumeOffline = (id: string, concurrency?: number) =>
  invoke<OfflineJob>("offline_resume", { id, concurrency: concurrency ?? null });
export const deleteOffline = (id: string) => invoke<void>("offline_delete", { id });
export const clearCompletedOffline = () => invoke<number>("offline_clear_completed");
export const statsOffline = () => invoke<OfflineStats>("offline_stats");
/** 优先用系统外部视频 App 打开离线单文件; 失败(分片/无外部播放器/拉起异常)时前端回退内置播放器。 */
export const openOfflineExternal = (id: string) => invoke<void>("offline_open_external", { id });
/** 将可直读单文件副本导出到公共 Download/HGhubZ; 分片/无权限时报错(不阻塞)。 */
export const exportOfflineToDownload = (id: string) =>
  invoke<string>("offline_export_to_download", { id });
/** 重试合并: 基于后端持久化的合并计划从已存分片重新合并为单文件; 失败保留分片。 */
export const retryMergeOffline = (id: string) =>
  invoke<string>("offline_retry_merge", { id });
/** 合成诊断日志条目（后端仅记摘要, 不含 Cookie/Token/鉴权 URL）。 */
export interface MergeDiag {
  ts: number;
  item: string;
  fmt: string;
  enc: string;
  seg_count: number;
  result: string;
  reason: string;
}
export const getMergeDiag = () => invoke<MergeDiag[]>("offline_merge_diag");
export const clearMergeDiag = () => invoke<void>("offline_clear_merge_diag");

export const subscribeOfflineProgress = (onJob: (job: OfflineJob) => void): Promise<UnlistenFn> =>
  listen<OfflineJob>("offline://progress", (e) => onJob(e.payload));

export const subscribeOfflineChanged = (onChanged: () => void): Promise<UnlistenFn> =>
  listen("offline://changed", () => onChanged());

type Qualityish = PlayQuality & { playlist?: string; playlistBaseUrl?: string };

/** 选择画质：优先用户指定 id，否则取最高的（height/bandwidth）。 */
export function pickQuality(info: PlayInfo, preferredId?: string | null): Qualityish | null {
  const qs = (info.qualities ?? []) as Qualityish[];
  if (preferredId) {
    const found = qs.find((q) => q.id === preferredId && (q.url || q.playlist));
    if (found) return found;
  }
  let best: Qualityish | null = null;
  let bestScore = -1;
  for (const q of qs) {
    if (!q.url && !q.playlist) continue;
    if (q.isAuto) continue;
    const score = (q.height ?? 0) * 1_000_000_000 + (q.bandwidth ?? 0);
    if (score > bestScore) {
      bestScore = score;
      best = q;
    }
  }
  return best ?? qs.find((q) => q.url || q.playlist) ?? null;
}

/** 由 api.play 的结果构造可交给后端的下载描述；无可用地址返回 null。 */
export function buildStreamSpec(info: PlayInfo, preferredId?: string | null): { stream: StreamSpec; qualityLabel: string } | null {
  const chosen = pickQuality(info, preferredId);
  const extra = info as PlayInfo & { playlist?: string; playlistBaseUrl?: string };
  const inline = String(chosen?.playlist ?? extra.playlist ?? "").trim();
  const url = String(chosen?.url || info.video_url || info.streams?.main || info.streams?.hevc || info.video_url_hevc || "").trim();
  const base = String(chosen?.playlistBaseUrl ?? extra.playlistBaseUrl ?? url ?? "").trim();
  if (!inline && !url) return null;
  const isHls = Boolean(inline) || /\.m3u8(\?|#|$)/i.test(url);
  const stream: StreamSpec = { kind: isHls ? "hls" : "mp4", url, inline_playlist: inline || null, base: base || null };
  return { stream, qualityLabel: chosen?.label ?? "" };
}
