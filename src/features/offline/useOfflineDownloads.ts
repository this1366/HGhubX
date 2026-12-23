// 离线下载状态 hook：拉列表 + 订阅进度/变更事件 + 操作。
// 列表侧对「源+视频/剧集+集数」相同的（历史遗留）重复任务做安全折叠，仅展示一条可操作的代表；
// 删除时按该组清理全部历史 id，避免「删了又冒出来」。新数据由后端确定性 id 天然幂等，不再产生重复。
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  cancelOffline, clearCompletedOffline, deleteOffline, listOffline, retryOffline, resumeOffline, statsOffline,
  subscribeOfflineChanged, subscribeOfflineProgress,
  type OfflineJob, type OfflineStats,
} from "./api";
import { readDownloadConcurrency } from "../../shared/storage/storage";

const EMPTY_STATS: OfflineStats = { done: 0, total: 0, usedBytes: 0, usedMb: 0 };

const jobKey = (j: Pick<OfflineJob, "source_id" | "vid" | "ep">) => `${j.source_id}:${j.vid}:${j.ep}`;
// 折叠优先级：越靠前越能代表用户当前意图（可继续/重试的进行中/暂停/失败态优先，已完成排最后）。
const STATUS_RANK: Record<OfflineJob["status"], number> = {
  downloading: 0, queued: 1, paused: 2, failed: 3, canceled: 4, done: 5,
};

/** 同一去重键仅保留优先级最高（其次进度最大）的一条，并保持首次出现顺序。 */
function dedupJobs(list: OfflineJob[]): OfflineJob[] {
  const best = new Map<string, OfflineJob>();
  const order: string[] = [];
  for (const j of list) {
    const k = jobKey(j);
    const cur = best.get(k);
    if (!cur) { best.set(k, j); order.push(k); continue; }
    const better =
      STATUS_RANK[j.status] < STATUS_RANK[cur.status] ||
      (STATUS_RANK[j.status] === STATUS_RANK[cur.status] && j.progress > cur.progress);
    if (better) best.set(k, j);
  }
  return order.map((k) => best.get(k)!);
}

export function useOfflineDownloads() {
  const [rawJobs, setRawJobs] = useState<OfflineJob[]>([]);
  const [stats, setStats] = useState<OfflineStats>(EMPTY_STATS);
  const inflightRef = useRef<Set<string>>(new Set());
  const jobs = useMemo(() => dedupJobs(rawJobs), [rawJobs]);

  const refresh = useCallback(async () => {
    try {
      const [list, st] = await Promise.all([listOffline(), statsOffline()]);
      const deduped = dedupJobs(list);
      setRawJobs(list);
      setStats({
        done: deduped.filter((j) => j.status === "done").length,
        total: deduped.length,
        usedBytes: st.usedBytes,
        usedMb: st.usedMb,
      });
    } catch {
      /* ignore */
    }
  }, []);

  useEffect(() => {
    let alive = true;
    const unsubs: Array<() => void> = [];
    void refresh();
    subscribeOfflineProgress((job) => {
      if (!alive) return;
      setRawJobs((prev) => {
        const i = prev.findIndex((p) => p.id === job.id);
        if (i < 0) return [job, ...prev];
        const copy = prev.slice();
        copy[i] = job;
        return copy;
      });
      if (job.status === "done" || job.status === "failed") void refresh();
    }).then((u) => (alive ? unsubs.push(u) : u())).catch(() => {});
    subscribeOfflineChanged(() => void refresh()).then((u) => (alive ? unsubs.push(u) : u())).catch(() => {});
    return () => {
      alive = false;
      unsubs.forEach((u) => {
        try { u(); } catch { /* ignore */ }
      });
    };
  }, [refresh]);

  const cancel = useCallback(async (id: string) => {
    try {
      const job = await cancelOffline(id);
      setRawJobs((p) => p.map((x) => (x.id === id ? job : x)));
    } catch { /* ignore */ }
  }, []);

  // 删除：按折叠组清理同一「源+视频+集」的全部历史 id，避免删代表后旧重复项重新出现。
  const remove = useCallback(async (id: string) => {
    try {
      const target = rawJobs.find((x) => x.id === id);
      const ids = target
        ? rawJobs.filter((x) => jobKey(x) === jobKey(target)).map((x) => x.id)
        : [id];
      await Promise.all(ids.map((x) => deleteOffline(x)));
      setRawJobs((p) => p.filter((x) => !ids.includes(x.id)));
      void refresh();
    } catch { /* ignore */ }
  }, [rawJobs, refresh]);

  const clear = useCallback(async () => {
    try {
      await clearCompletedOffline();
      void refresh();
    } catch { /* ignore */ }
  }, []);

  const retry = useCallback(async (id: string) => {
    if (inflightRef.current.has(id)) return;
    inflightRef.current.add(id);
    try {
      const job = await retryOffline(id, readDownloadConcurrency());
      setRawJobs((p) => p.map((x) => (x.id === id ? job : x)));
    } catch { /* ignore */ } finally { inflightRef.current.delete(id); }
  }, []);

  const resume = useCallback(async (id: string) => {
    if (inflightRef.current.has(id)) return;
    inflightRef.current.add(id);
    try {
      const job = await resumeOffline(id, readDownloadConcurrency());
      setRawJobs((p) => p.map((x) => (x.id === id ? job : x)));
    } catch { /* ignore */ } finally { inflightRef.current.delete(id); }
  }, []);

  return { jobs, stats, refresh, cancel, remove, clear, retry, resume };
}
