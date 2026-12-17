// 预缓存：播放到第 E 集时，自动把其后 N 集加入离线下载队列。设置持久化在 localStorage。
import { useEffect, useRef, useState } from "react";
import type { Episode } from "../../shared/api/types";
import { showToast } from "../../shared/model/store";
import { tr } from "../../shared/i18n";
import { downloadEpisodes } from "./batch";

const K_EN = "hg.offline.precache.enabled";
const K_N = "hg.offline.precache.count";
const EVT = "hg-offline-precache";

export type PrecacheSetting = { enabled: boolean; count: number };

export function getPrecache(): PrecacheSetting {
  try {
    return {
      enabled: localStorage.getItem(K_EN) === "1",
      count: Math.max(1, Math.min(10, parseInt(localStorage.getItem(K_N) || "2", 10) || 2)),
    };
  } catch {
    return { enabled: false, count: 2 };
  }
}

export function updatePrecache(enabled: boolean, count: number) {
  try {
    localStorage.setItem(K_EN, enabled ? "1" : "0");
    localStorage.setItem(K_N, String(Math.max(1, Math.min(10, count))));
    window.dispatchEvent(new Event(EVT));
  } catch {
    // 忽略持久化失败
  }
}

export function usePrecacheSetting(): PrecacheSetting {
  const [v, setV] = useState<PrecacheSetting>(getPrecache);
  useEffect(() => {
    const h = () => setV(getPrecache());
    window.addEventListener(EVT, h);
    return () => window.removeEventListener(EVT, h);
  }, []);
  return v;
}

/** 挂载在播放容器：按当前集推算其后 N 集并入队（去重 + 单次会话只触发一次）。 */
export function useOfflinePrecache(opts: {
  active: boolean;
  kind: "video" | "post";
  curId: number;
  curEp: number;
  episodes: Episode[];
  sourceId?: string | null;
  title?: string;
  cover?: string;
  qualityId?: string | null;
}) {
  const { enabled, count } = usePrecacheSetting();
  const fired = useRef<Set<string>>(new Set());

  useEffect(() => {
    if (!enabled || count <= 0 || !opts.active || opts.kind !== "video") return;
    const { curId, curEp, episodes, sourceId } = opts;
    if (!sourceId || curId <= 0) return;
    const idx = episodes.findIndex((e) => e.ep_num === curEp);
    if (idx < 0) return;
    const nexts = episodes.slice(idx + 1, idx + 1 + count).map((e) => e.ep_num);
    const pend = nexts.filter((ep) => !fired.current.has(`${curId}:${ep}`));
    if (!pend.length) return;
    let alive = true;
    void downloadEpisodes({
      sourceId,
      vid: curId,
      eps: pend,
      title: opts.title || "",
      cover: opts.cover || "",
      qualityId: opts.qualityId ?? null,
    })
      .then((r) => {
        if (!alive) return;
        pend.forEach((ep) => fired.current.add(`${curId}:${ep}`));
        if (r.queued > 0) showToast(tr("offline.precacheQueued", r.queued), "info");
      })
      .catch(() => {});
    return () => {
      alive = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [enabled, count, opts.active, opts.kind, opts.curId, opts.curEp, opts.sourceId, opts.episodes, opts.title, opts.cover, opts.qualityId]);
}
