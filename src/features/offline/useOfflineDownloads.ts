// 离线下载状态 hook：拉列表 + 订阅进度/变更事件 + 操作。
import { useCallback, useEffect, useState } from "react";
import {
  cancelOffline, clearCompletedOffline, deleteOffline, listOffline, retryOffline, resumeOffline, statsOffline,
  subscribeOfflineChanged, subscribeOfflineProgress,
  type OfflineJob, type OfflineStats,
} from "./api";
import { readDownloadConcurrency } from "../../shared/storage/storage";

const EMPTY_STATS: OfflineStats = { done: 0, total: 0, usedBytes: 0, usedMb: 0 };

export function useOfflineDownloads() {
  const [jobs, setJobs] = useState<OfflineJob[]>([]);
  const [stats, setStats] = useState<OfflineStats>(EMPTY_STATS);

  const refresh = useCallback(async () => {
    try {
      const [list, st] = await Promise.all([listOffline(), statsOffline()]);
      setJobs(list);
      setStats(st);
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
      setJobs((prev) => {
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
      setJobs((p) => p.map((x) => (x.id === id ? job : x)));
    } catch { /* ignore */ }
  }, []);

  const remove = useCallback(async (id: string) => {
    try {
      await deleteOffline(id);
      setJobs((p) => p.filter((x) => x.id !== id));
      void refresh();
    } catch { /* ignore */ }
  }, [refresh]);

  const clear = useCallback(async () => {
    try {
      await clearCompletedOffline();
      void refresh();
    } catch { /* ignore */ }
  }, [refresh]);

  const retry = useCallback(async (id: string) => {
    try {
      const job = await retryOffline(id, readDownloadConcurrency());
      setJobs((p) => p.map((x) => (x.id === id ? job : x)));
    } catch { /* ignore */ }
  }, []);

  const resume = useCallback(async (id: string) => {
    try {
      const job = await resumeOffline(id, readDownloadConcurrency());
      setJobs((p) => p.map((x) => (x.id === id ? job : x)));
    } catch { /* ignore */ }
  }, []);

  return { jobs, stats, refresh, cancel, remove, clear, retry, resume };
}
