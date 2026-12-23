// “离线播放”面板：筛选胶囊 + 清空已完成 + 统计摘要 + 任务卡片（封面/标题/集数/状态/进度/大小，▶本地播放 / ×删除）。
import { useMemo, useState } from "react";
import { tr } from "../../shared/i18n";
import { showToast } from "../../shared/model/store";
import { Button } from "../../shared/ui/ios/controls";
import { Img, Toggle } from "../../shared/ui/ui";
import { usePrecacheSetting, updatePrecache } from "./precache";
import { useOfflineDownloads } from "./useOfflineDownloads";
import { OfflinePlayer } from "./OfflinePlayer";
import type { OfflineJob } from "./api";

const mb = (b: number) => (b / 1048576).toFixed(1);
// 容量统一按 GB 展示（适度小数避免全 0 难以辨认，0 字节安全显示为 0 GB）。
const formatGb = (bytes: number) => {
  if (bytes <= 0) return "0 GB";
  const g = bytes / 1073741824;
  if (g < 0.01) return "< 0.01 GB";
  return `${g < 10 ? g.toFixed(2) : g.toFixed(1)} GB`;
};

export function OfflinePanel() {
  const { jobs, stats, cancel, remove, clear, resume } = useOfflineDownloads();
  const pc = usePrecacheSetting();
  const [filter, setFilter] = useState<"all" | "downloading" | "done">("all");
  const [playing, setPlaying] = useState<OfflineJob | null>(null);
  const [clearOpen, setClearOpen] = useState(false);

  const shown = useMemo(
    () =>
      jobs.filter((j) =>
        filter === "all" ? true : filter === "downloading" ? j.status === "downloading" || j.status === "queued" || j.status === "paused" : j.status === "done",
      ),
    [jobs, filter],
  );

  // 实时容量: 后端已完成占用 + 下载中/排队/暂停已落盘字节, 随任务进度即时联动(取消/删除/清空经 refresh 与 jobs 更新自动扣减)。
  const activeBytes = useMemo(
    () => jobs.reduce((s, j) => (j.status === "downloading" || j.status === "queued" || j.status === "paused" ? s + (j.downloaded_bytes || 0) : s), 0),
    [jobs],
  );
  const liveUsedBytes = (stats.usedBytes || 0) + activeBytes;
  const activeJobs = useMemo(
    () => jobs.filter((j) => j.status === "downloading" || j.status === "queued" || j.status === "paused"),
    [jobs],
  );
  const doClearDownloading = () => {
    activeJobs.forEach((j) => void cancel(j.id));
    showToast(tr("offline.clearedDownloading"), "ok", "offline-clear");
    setClearOpen(false);
  };
  const doClearDone = () => {
    void clear();
    showToast(tr("offline.clearedDone"), "ok", "offline-clear");
    setClearOpen(false);
  };

  return (
    <>
      <div className="mt-2.5 shrink-0 flex flex-wrap items-center gap-2" role="group" aria-label={tr("offline.filter")}>
        <Button aria-pressed={filter === "all"} onClick={() => setFilter("all")} className="ios-filter-pill gap-1.5">
          {tr("offline.all")}
        </Button>
        <Button aria-pressed={filter === "downloading"} onClick={() => setFilter("downloading")} className="ios-filter-pill gap-1.5">
          {tr("offline.downloading")}
        </Button>
        <Button aria-pressed={filter === "done"} onClick={() => setFilter("done")} className="ios-filter-pill gap-1.5">
          {stats.done > 0 ? `${tr("offline.done")} ${stats.done}` : tr("offline.done")}
        </Button>
        {(activeJobs.length > 0 || stats.done > 0) && (
          <div className="relative">
            <Button aria-haspopup="menu" aria-expanded={clearOpen} onClick={() => setClearOpen((v) => !v)} className="ios-filter-pill gap-1">
              {tr("offline.clear")}
              <span className="text-[10px] opacity-70">{clearOpen ? "▲" : "▼"}</span>
            </Button>
            {clearOpen && (
              <>
                <div className="fixed inset-0 z-20" onClick={() => setClearOpen(false)} aria-hidden="true" />
                <div className="absolute right-0 top-full z-30 mt-1 w-36 rounded-(--r-sm) bg-s2 elev-3 p-1 ring-1 ring-black/5" role="menu">
                  <Button role="menuitem" disabled={activeJobs.length === 0} onClick={doClearDownloading} className="w-full justify-start min-h-10 px-3 text-[13px]">
                    {tr("offline.clearDownloading")}
                  </Button>
                  <Button role="menuitem" disabled={stats.done === 0} onClick={doClearDone} className="w-full justify-start min-h-10 px-3 text-[13px]">
                    {tr("offline.clearDone")}
                  </Button>
                </div>
              </>
            )}
          </div>
        )}
        <div className="ml-auto flex flex-wrap items-center gap-2">
          <span className="text-[12px] text-mut tabular-nums">{tr("offline.stats", formatGb(liveUsedBytes))}</span>
        </div>
      </div>

      <div className="mt-2.5 shrink-0 flex items-center gap-2 rounded-(--r-xs) bg-s1 px-2.5 py-2">
        <Toggle on={pc.enabled} onChange={(v: boolean) => updatePrecache(v, pc.count)} label={tr("offline.precacheSetting")} />
        <span className="text-[13px] text-on/90 flex-1 min-w-0 truncate">{pc.enabled ? tr("offline.precacheActive", pc.count) : tr("offline.precacheSetting")}</span>
        {pc.enabled && (
          <div className="flex items-center gap-1 ml-auto shrink-0" role="group" aria-label={tr("offline.precacheCount")}>
            {[1, 2, 3, 5].map((n) => (
              <Button key={n} aria-pressed={pc.count === n} onClick={() => updatePrecache(pc.enabled, n)} className="ios-filter-pill min-h-8 px-2 text-[12px] tabular-nums">
                {tr("offline.precacheN", n)}
              </Button>
            ))}
          </div>
        )}
      </div>

      {shown.length === 0 ? (
        <div className="mt-6 flex-1 flex items-center justify-center text-mut text-[13px]">{tr("offline.empty")}</div>
      ) : (
        <div className="mt-3 flex-1 flex flex-col gap-2.5">
          {shown.map((j) => (
            <div key={j.id} className="flex items-center gap-3 rounded-(--r-xs) bg-s3 p-2.5">
              <div className="relative w-14 h-20 shrink-0 overflow-hidden rounded-(--r-xs) bg-s1">
                {j.cover ? (
                  <Img src={j.cover} cacheCover cacheTab="offline" alt="" />
                ) : null}
              </div>
              <div className="flex-1 min-w-0">
                <div className="font-medium truncate">{j.title}</div>
                <div className="text-[12px] text-mut mt-0.5">
                  {tr("offline.episodeLabel", j.ep)}
                  {j.quality_label ? ` · ${j.quality_label}` : ""}
                </div>
                {j.status === "downloading" || j.status === "queued" || j.status === "paused" ? (
                  <div className="mt-1.5">
                    <div className="h-1.5 rounded bg-s1 overflow-hidden">
                      <div className={`h-full transition-[width] ${j.status === "paused" ? "bg-mut" : "bg-primary"}`} style={{ width: `${j.progress}%` }} />
                    </div>
                    <div className="text-[11px] text-mut mt-1 tabular-nums">
                      {j.status === "queued" ? tr("offline.queued") : j.status === "paused" ? `${tr("offline.paused")} · ${j.progress}% · ${mb(j.downloaded_bytes)} MB` : `${j.progress}% · ${mb(j.downloaded_bytes)} MB`}
                    </div>
                  </div>
                ) : j.status === "done" ? (
                  <div className="text-[12px] text-mut mt-0.5 tabular-nums">
                    {tr("offline.done")}
                    {j.total_bytes ? ` · ${mb(j.total_bytes)} MB` : ""}
                  </div>
                ) : j.status === "failed" ? (
                  <div className="text-[12px] text-danger mt-0.5">{tr("offline.failed")}</div>
                ) : (
                  <div className="text-[12px] text-mut mt-0.5">{tr("offline.canceled")}</div>
                )}
              </div>
              <div className="flex items-center gap-1.5 shrink-0 justify-end">
                {(j.status === "downloading" || j.status === "queued") && (
                  <Button className="min-h-9 px-2" onClick={() => void cancel(j.id)}>
                    {tr("offline.cancel")}
                  </Button>
                )}
                {j.status === "paused" && (
                  <Button className="min-h-9 px-3 text-primary" onClick={() => void resume(j.id)}>
                    {tr("offline.resume")}
                  </Button>
                )}
                {(j.status === "failed" || j.status === "canceled") && (
                  <Button className="min-h-9 px-2 text-primary" onClick={() => void resume(j.id)}>
                    {tr("common.retry")}
                  </Button>
                )}
                {j.status === "done" && j.local_file && (
                  <Button className="min-h-9 px-3 text-primary" onClick={() => setPlaying(j)}>
                    {tr("offline.play")}
                  </Button>
                )}
                <Button variant="danger" className="min-h-9 w-9 px-0" aria-label={tr("offline.delete")} onClick={() => void remove(j.id)}>
                  ✕
                </Button>
              </div>
            </div>
          ))}
        </div>
      )}

      <OfflinePlayer job={playing} onClose={() => setPlaying(null)} />
    </>
  );
}
