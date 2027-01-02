//! 离线下载前端封装：Tauri 命令调用 + 从 play_info 构造 StreamSpec。
import { invoke } from "@tauri-apps/api/core";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import type { PlayInfo, PlayQuality } from "../../shared/api/types";

export type OfflineStatus = "queued" | "downloading" | "merging" | "done" | "failed" | "canceled";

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
};

export type OfflineStats = { done: number; total: number; usedBytes: number; partsBytes: number; mergedBytes: number; usedMb: number };

export type MergePrepared = { file: string; mime: string; merged: boolean };
export type MergeProgress = { id: string; status: OfflineStatus; progress: number };

export const enqueueOffline = (request: EnqueueInput) => invoke<OfflineJob>("offline_enqueue", { request });
export const listOffline = () => invoke<OfflineJob[]>("offline_list");
export const cancelOffline = (id: string) => invoke<OfflineJob>("offline_cancel", { id });
export const retryOffline = (id: string) => invoke<OfflineJob>("offline_retry", { id });
export const deleteOffline = (id: string) => invoke<void>("offline_delete", { id });
export const clearCompletedOffline = () => invoke<number>("offline_clear_completed");
export const statsOffline = () => invoke<OfflineStats>("offline_stats");
export const mergePrepareOffline = (id: string) => invoke<MergePrepared>("offline_merge_prepare", { id });
export const mergeCancelOffline = (id: string) => invoke<void>("offline_merge_cancel", { id });
export const openOfflineExternal = (id: string) => invoke<void>("offline_open_external", { id });
export const shareOffline = (id: string) => invoke<void>("offline_share", { id });
export const exportOfflinePublic = (id: string) => invoke<string>("offline_export_public", { id });

export const subscribeOfflineProgress = (onJob: (job: OfflineJob) => void): Promise<UnlistenFn> =>
  listen<OfflineJob>("offline://progress", (e) => onJob(e.payload));

export const subscribeOfflineChanged = (onChanged: () => void): Promise<UnlistenFn> =>
  listen("offline://changed", () => onChanged());

export const subscribeOfflineMergeProgress = (onProgress: (p: MergeProgress) => void): Promise<UnlistenFn> =>
  listen<MergeProgress>("offline://merge-progress", (e) => onProgress(e.payload));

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
