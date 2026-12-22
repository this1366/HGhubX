// 批量下载：按集解析真实流地址（api.play → buildStreamSpec）后逐个入队，限并发，自动跳过已在队列/已完成的集。
import { api } from "../../shared/api/api";
import { readDownloadConcurrency } from "../../shared/storage/storage";
import { buildStreamSpec, enqueueOffline, listOffline } from "./api";

export type EnqueueOneResult = "ok" | "novideo" | "nostream" | "error";

/** 单集入队（解析真实流地址 → 入队）。供竖屏侧栏 / 全屏顶栏 / 「更多」快捷中心共用。 */
export async function queueOneEpisode(o: {
  sourceId: string; vid: number; ep: number; title: string; cover: string; qualityId?: string | null;
}): Promise<EnqueueOneResult> {
  if (o.vid <= 0 || !o.sourceId) return "novideo";
  try {
    const info = await api.play(o.vid, o.ep);
    const built = buildStreamSpec(info, o.qualityId ?? null);
    if (!built) return "nostream";
    await enqueueOffline({
      id: "",
      source_id: o.sourceId,
      vid: String(o.vid),
      ep: o.ep,
      title: o.title || "",
      cover: o.cover || "",
      quality_label: built.qualityLabel,
      stream: built.stream,
      concurrency: readDownloadConcurrency(),
    });
    return "ok";
  } catch {
    return "error";
  }
}

export type BatchOpts = {
  sourceId: string;
  vid: number;
  eps: number[];
  title: string;
  cover: string;
  qualityId?: string | null;
  concurrency?: number;
  onTick?: (done: number, total: number) => void;
};

export type BatchResult = { queued: number; skipped: number; failed: number };

export async function downloadEpisodes(o: BatchOpts): Promise<BatchResult> {
  const conc = Math.max(1, Math.min(6, o.concurrency ?? 3));
  let have = new Set<string>();
  try {
    const cur = await listOffline();
    have = new Set(cur.map((j) => `${j.source_id}:${j.vid}:${j.ep}`));
  } catch {
    // 列表读取失败时不去重，照常尝试
  }
  const targets = o.eps.filter((ep) => !have.has(`${o.sourceId}:${o.vid}:${ep}`));
  const skipped = o.eps.length - targets.length;
  let queued = 0;
  let failed = 0;
  let processed = 0;
  let idx = 0;

  const worker = async () => {
    while (idx < targets.length) {
      const ep = targets[idx++];
      try {
        const info = await api.play(o.vid, ep);
        const built = buildStreamSpec(info, o.qualityId ?? null);
        if (!built) {
          failed += 1;
        } else {
          await enqueueOffline({
            id: "",
            source_id: o.sourceId,
            vid: String(o.vid),
            ep,
            title: o.title || "",
            cover: o.cover || "",
            quality_label: built.qualityLabel,
            stream: built.stream,
            concurrency: readDownloadConcurrency(),
          });
          queued += 1;
        }
      } catch {
        failed += 1;
      }
      processed += 1;
      o.onTick?.(processed, targets.length);
    }
  };

  await Promise.all(Array.from({ length: Math.min(conc, targets.length) }, worker));
  return { queued, skipped, failed };
}
