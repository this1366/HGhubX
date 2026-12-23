// “离线播放”面板：筛选胶囊 + 可伸缩清空 + 统计摘要 + 按「同源+同剧集」聚合的任务卡片。
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { tr } from "../../shared/i18n";
import { showToast } from "../../shared/model/store";
import { Button } from "../../shared/ui/ios/controls";
import { ConfirmDialog, Img } from "../../shared/ui/ui";
import { useOfflineDownloads } from "./useOfflineDownloads";
import { OfflinePlayer } from "./OfflinePlayer";
import { openOfflineExternal, exportOfflineToDownload, retryMergeOffline, getMergeDiag, clearMergeDiag, type OfflineJob, type MergeDiag } from "./api";
import { copyText } from "../../shared/lib/clipboard";

const mb = (b: number) => (b / 1048576).toFixed(1);
// 容量统一按 GB 展示（适度小数避免全 0 难以辨认，0 字节安全显示为 0 GB）。
const formatGb = (bytes: number) => {
  if (bytes <= 0) return "0 GB";
  const g = bytes / 1073741824;
  if (g < 0.01) return "< 0.01 GB";
  return `${g < 10 ? g.toFixed(2) : g.toFixed(1)} GB`;
};
// 智能单位: ≥1GB 走 GB, 否则 MB。
const fmtBytes = (b: number) => (b >= 1073741824 ? formatGb(b) : `${mb(b)} MB`);

const isActive = (j: OfflineJob) => j.status === "downloading" || j.status === "queued" || j.status === "paused";
// 归一化片名: 去除常见集数/话数后缀, 用于无稳定 vid 时的聚合兜底。
const normalizeTitle = (t: string) =>
  (t || "")
    .replace(/[ 　]*[-–—_·]?[ 　]*(第\s*\d+\s*[集话话话]|第\s*\d+\s*话|\d+\s*话|EP\.?\s*\d+|E\d{1,4}|\(\d+\)|\[\d+\]|\d+\s*集)\s*$/i, "")
    .trim()
    .toLowerCase();
// 分组键: 同一视频源(source_id) + 同一剧集(优先 vid, 退化归一化片名); 不同源同名不混并。
const groupKey = (j: OfflineJob) => `${j.source_id}|${j.vid || normalizeTitle(j.title)}`;
const groupBytes = (items: OfflineJob[]) =>
  items.reduce((s, j) => s + (j.status === "done" ? (j.total_bytes || 0) : isActive(j) ? (j.downloaded_bytes || 0) : 0), 0);

export function OfflinePanel() {
  const { jobs, stats, cancel, remove, clear, resume } = useOfflineDownloads();
  const [filter, setFilter] = useState<"all" | "downloading" | "done">("all");
  const [playing, setPlaying] = useState<OfflineJob | null>(null);
  const [clearOpen, setClearOpen] = useState(false);
  const [expanded, setExpanded] = useState<Set<string>>(() => new Set());
  // 删除二次确认: 防误删本地缓存; 取消不触发任何删除。
  const [pendingDelete, setPendingDelete] = useState<{ ids: string[]; name: string; episodes: number; bytes: number } | null>(null);
  const [deleting, setDeleting] = useState(false);
  const [deleteError, setDeleteError] = useState<string | null>(null);
  // 分片兜底提示: 下载完成但无法合并为单文件(SAMPLE-AES/fMP4/缺片)的 HLS 任务, 首次出现时弹一次胶囊。
  const mergeNoticed = useRef<Set<string>>(new Set());
  useEffect(() => {
    let hit = false;
    for (const j of jobs) {
      if (j.status === "done" && (j.local_file?.endsWith(".m3u8") ?? false) && !j.merged_file && !mergeNoticed.current.has(j.id)) {
        mergeNoticed.current.add(j.id);
        hit = true;
      }
    }
    if (hit) showToast(tr("offline.notMerged"), "info", "offline-merge");
  }, [jobs]);

  const shown = useMemo(
    () =>
      jobs.filter((j) =>
        filter === "all" ? true : filter === "downloading" ? isActive(j) : j.status === "done",
      ),
    [jobs, filter],
  );

  // 实时容量: 后端已完成占用 + 下载中/排队/暂停已落盘字节, 随任务进度即时联动。
  const activeBytes = useMemo(
    () => jobs.reduce((s, j) => (isActive(j) ? s + (j.downloaded_bytes || 0) : s), 0),
    [jobs],
  );
  const liveUsedBytes = (stats.usedBytes || 0) + activeBytes;
  const activeJobs = useMemo(() => jobs.filter(isActive), [jobs]);

  // 聚合: 同源同剧集合并为 1 组; 组内按集数升序, 组间保持首次出现顺序。
  const groups = useMemo(() => {
    const map = new Map<string, OfflineJob[]>();
    for (const j of shown) {
      const k = groupKey(j);
      const arr = map.get(k);
      if (arr) arr.push(j);
      else map.set(k, [j]);
    }
    return [...map.entries()].map(([key, items]) => ({ key, items: [...items].sort((a, b) => a.ep - b.ep) }));
  }, [shown]);

  const toggleGroup = (key: string) =>
    setExpanded((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });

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
  // 「全部」长按展开清理菜单(短按仍仅切筛选); 独立「清空」按钮已移除。
  const lpTimer = useRef<number | null>(null);
  const lpFired = useRef(false);
  const startLong = useCallback(() => {
    lpFired.current = false;
    if (lpTimer.current) clearTimeout(lpTimer.current);
    lpTimer.current = window.setTimeout(() => {
      lpFired.current = true;
      setClearOpen((v) => !v);
    }, 450);
  }, []);
  const cancelLong = useCallback(() => {
    if (lpTimer.current) {
      clearTimeout(lpTimer.current);
      lpTimer.current = null;
    }
  }, []);
  useEffect(() => () => cancelLong(), [cancelLong]);
  const playJob = useCallback(async (j: OfflineJob) => {
    try {
      await openOfflineExternal(j.id);
    } catch {
      // 分片/无外部播放器/拉起异常 → 回退内置离线播放器(完整保留倍速/全屏/返回逻辑)。
      showToast(tr("offline.externalFallback"), "info", "offline-play");
      setPlaying(j);
    }
  }, []);
  const [exporting, setExporting] = useState<Set<string>>(() => new Set());
  const canExport = (j: OfflineJob) =>
    j.status === "done" && !!(j.merged_file || /\.(mp4|m4v|mov|webm|mkv|ts|m2ts)$/i.test(j.local_file || ""));
  const doExport = useCallback(
    async (j: OfflineJob) => {
      if (exporting.has(j.id)) return;
      setExporting((s) => new Set(s).add(j.id));
      try {
        const path = await exportOfflineToDownload(j.id);
        showToast(`${tr("offline.exportDone")} · ${path}`, "ok", "offline-export");
      } catch {
        // 分片/无存储权限 → 胶囊提示, 不阻塞下载完成与私有缓存。
        showToast(tr("offline.exportFailed"), "info", "offline-export");
      } finally {
        setExporting((s) => {
          const n = new Set(s);
          n.delete(j.id);
          return n;
        });
      }
    },
    [exporting],
  );
  const [merging, setMerging] = useState<Set<string>>(new Set());
  const doRetryMerge = useCallback(
    async (j: OfflineJob) => {
      if (merging.has(j.id)) return;
      setMerging((s) => new Set(s).add(j.id));
      try {
        await retryMergeOffline(j.id);
        showToast(tr("offline.retryMergeDone"), "ok", "offline-merge");
      } catch {
        // 仍不可合并(SAMPLE-AES/CENC 或封装不支持) → 保留分片兜底, 不闪退。
        showToast(tr("offline.retryMergeFailed"), "info", "offline-merge");
      } finally {
        setMerging((s) => {
          const n = new Set(s);
          n.delete(j.id);
          return n;
        });
      }
    },
    [merging],
  );
  const [diagOpen, setDiagOpen] = useState(false);
  const [diag, setDiag] = useState<MergeDiag[]>([]);
  const fmtDiag = useCallback((d: MergeDiag) => `${new Date(d.ts * 1000).toLocaleString()} · ${d.item} · ${d.fmt}/${d.enc} · ${d.seg_count} · ${d.result}${d.reason ? ` (${d.reason})` : ""}`, []);
  const toggleDiag = useCallback(() => {
    setDiagOpen((o) => {
      const n = !o;
      if (n) void getMergeDiag().then(setDiag).catch(() => setDiag([]));
      return n;
    });
  }, []);
  const copyDiag = useCallback(async () => {
    try {
      await copyText(diag.length ? diag.map(fmtDiag).join("\n") : tr("offline.diagEmpty"));
      showToast(tr("offline.diagCopied"), "ok", "offline-diag");
    } catch {
      showToast(tr("offline.diagCopyFailed"), "info", "offline-diag");
    }
  }, [diag, fmtDiag]);
  const clearDiag = useCallback(async () => {
    try {
      await clearMergeDiag();
      setDiag([]);
      showToast(tr("offline.diagCleared"), "ok", "offline-diag");
    } catch {
      showToast(tr("offline.diagClearFailed"), "info", "offline-diag");
    }
  }, []);
  const askDelete = (j: OfflineJob) => setPendingDelete({ ids: [j.id], name: j.title, episodes: 1, bytes: j.status === "done" ? (j.total_bytes || 0) : (j.downloaded_bytes || 0) });
  const askDeleteGroup = (items: OfflineJob[]) => setPendingDelete({ ids: items.map((i) => i.id), name: items[0].title, episodes: items.length, bytes: groupBytes(items) });
  const closeDelete = () => { if (!deleting) { setPendingDelete(null); setDeleteError(null); } };
  const confirmDelete = async () => {
    if (!pendingDelete || deleting) return;
    setDeleting(true);
    setDeleteError(null);
    try {
      for (const id of pendingDelete.ids) await remove(id);
      showToast(tr("offline.clearedDone"), "ok", "offline-clear");
      setPendingDelete(null);
    } catch (e) {
      setDeleteError(String((e as Error)?.message || e) || tr("common.loadFailed"));
    } finally {
      setDeleting(false);
    }
  };

  const renderJob = (j: OfflineJob) => (
    <div key={j.id} className="flex items-center gap-3 rounded-(--r-xs) bg-s1 p-2.5">
      <div className="relative w-14 h-20 shrink-0 overflow-hidden rounded-(--r-xs) bg-s1">
        {j.cover ? <Img src={j.cover} cacheCover cacheTab="offline" alt="" /> : null}
      </div>
      <div className="flex-1 min-w-0">
        <div className="font-medium truncate">{j.title}</div>
        <div className="text-[12px] text-mut mt-0.5">
          {tr("offline.episodeLabel", j.ep)}
          {j.quality_label ? ` · ${j.quality_label}` : ""}
        </div>
        {isActive(j) ? (
          <div className="mt-1.5">
            <div className="h-1.5 rounded bg-s2 overflow-hidden">
              <div className={`h-full transition-[width] ${j.status === "paused" ? "bg-mut" : "bg-primary"}`} style={{ width: `${j.progress}%` }} />
            </div>
            <div className="text-[11px] text-mut mt-1 tabular-nums">
              {j.status === "queued" ? tr("offline.queued") : j.status === "paused" ? `${tr("offline.paused")} · ${j.progress}% · ${mb(j.downloaded_bytes)} MB` : `${j.progress}% · ${mb(j.downloaded_bytes)} MB`}
            </div>
          </div>
        ) : j.status === "done" ? (
          <div className="text-[12px] text-mut mt-0.5 tabular-nums">
            {j.merged_file ? tr("offline.stateSingleFile") : j.merge_error ? tr("offline.stateSegments") : tr("offline.done")}
            {j.total_bytes ? ` · ${fmtBytes(j.total_bytes)}` : ""}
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
          <Button className="min-h-9 px-3 text-primary" onClick={() => void playJob(j)}>
            {tr("offline.play")}
          </Button>
        )}
        {j.status === "done" && canExport(j) && (
          <Button
            className="min-h-9 px-3 text-primary"
            aria-label={tr("offline.exportToDownload")}
            disabled={exporting.has(j.id)}
            onClick={() => void doExport(j)}
          >
            {exporting.has(j.id) ? tr("offline.exporting") : tr("offline.exportToDownload")}
          </Button>
        )}
        {j.status === "done" && !j.merged_file && !!j.merge_error && (
          <Button
            className="min-h-9 px-3 text-primary"
            aria-label={tr("offline.retryMerge")}
            disabled={merging.has(j.id)}
            onClick={() => void doRetryMerge(j)}
          >
            {merging.has(j.id) ? tr("offline.retryMerging") : tr("offline.retryMerge")}
          </Button>
        )}
        <Button variant="danger" className="min-h-9 w-9 px-0" aria-label={tr("offline.delete")} onClick={() => askDelete(j)}>
          ✕
        </Button>
      </div>
    </div>
  );

  return (
    <>
      <div className="mt-2.5 shrink-0 flex items-center gap-2">
        <Button className="min-h-8 px-2.5 text-[12px]" aria-pressed={diagOpen} onClick={() => toggleDiag()}>
          {tr("offline.diagTitle")}
          {diag.length ? ` · ${diag.length}` : ""}
        </Button>
      </div>
      {diagOpen && (
        <div className="mt-1 shrink-0 rounded-(--r-xs) bg-s1 p-2 text-[11px] text-mut">
          <div className="flex items-center gap-2 mb-1">
            <Button className="min-h-7 px-2 text-[12px] text-primary" onClick={() => void copyDiag()}>{tr("offline.diagCopy")}</Button>
            <Button className="min-h-7 px-2 text-[12px]" onClick={() => void clearDiag()}>{tr("offline.diagClear")}</Button>
          </div>
          {diag.length === 0 ? (
            <div className="py-1">{tr("offline.diagEmpty")}</div>
          ) : (
            <div className="max-h-32 overflow-auto space-y-0.5 tabular-nums">
              {diag.slice().reverse().map((d, i) => (
                <div key={i} className="truncate">{fmtDiag(d)}</div>
              ))}
            </div>
          )}
        </div>
      )}
      <div className="mt-2.5 shrink-0 flex flex-wrap items-center gap-2" role="group" aria-label={tr("offline.filter")}>
        <div className="relative">
          <Button
            aria-pressed={filter === "all"}
            onClick={() => {
              if (lpFired.current) {
                lpFired.current = false;
                return;
              }
              setFilter("all");
            }}
            onPointerDown={startLong}
            onPointerUp={cancelLong}
            onPointerLeave={cancelLong}
            onPointerCancel={cancelLong}
            aria-haspopup="menu"
            aria-expanded={clearOpen}
            title={tr("offline.clear")}
            className="ios-filter-pill gap-1.5"
          >
            {tr("offline.all")}
            <span className="text-[10px] opacity-60">{clearOpen ? "▲" : "⋯"}</span>
          </Button>
          {clearOpen && (activeJobs.length > 0 || stats.done > 0) && (
            <>
              <div className="fixed inset-0 z-20" onClick={() => setClearOpen(false)} aria-hidden="true" />
              <div className="absolute left-0 top-full z-30 mt-1 w-36 rounded-(--r-sm) bg-s2 elev-3 p-1 ring-1 ring-black/5" role="menu">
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
        <Button aria-pressed={filter === "downloading"} onClick={() => setFilter("downloading")} className="ios-filter-pill gap-1.5">
          {tr("offline.downloading")}
        </Button>
        <Button aria-pressed={filter === "done"} onClick={() => setFilter("done")} className="ios-filter-pill gap-1.5">
          {stats.done > 0 ? `${tr("offline.done")} ${stats.done}` : tr("offline.done")}
        </Button>
        {/* 独立「清空 ▾」按钮已移除; 清理能力迁至「全部」长按菜单 */}
        <div className="ml-auto flex flex-wrap items-center gap-2">
          <span className="text-[12px] text-mut tabular-nums">{tr("offline.stats", formatGb(liveUsedBytes))}</span>
        </div>
      </div>

      {/* 预缓存控件已迁至 设置→存储（并发数与缓存上限之间） */}

      {shown.length === 0 ? (
        <div className="mt-6 flex-1 flex items-center justify-center text-mut text-[13px]">{tr("offline.empty")}</div>
      ) : (
        <div className="mt-3 flex-1 flex flex-col gap-2">
          {groups.map(({ key, items }) => {
            const rep = items[0];
            const single = items.length === 1;
            const open = single || expanded.has(key);
            const bytes = groupBytes(items);
            if (single) return renderJob(rep);
            return (
              <div key={key} className="rounded-(--r-xs) bg-s3 p-1.5">
                <div className="flex items-center gap-3 px-1 py-1">
                  <div className="relative w-14 h-20 shrink-0 overflow-hidden rounded-(--r-xs) bg-s1">
                    {rep.cover ? <Img src={rep.cover} cacheCover cacheTab="offline" alt="" /> : null}
                  </div>
                  <button type="button" onClick={() => toggleGroup(key)} className="flex-1 min-w-0 text-left" aria-expanded={open}>
                    <div className="font-medium truncate">{rep.title}</div>
                    <div className="text-[12px] text-mut mt-0.5 tabular-nums truncate">
                      {tr("offline.episodesCount", items.length)} · {fmtBytes(bytes)}
                    </div>
                  </button>
                  <Button className="min-h-9 w-9 px-0 shrink-0" aria-label={tr("offline.delete")} onClick={() => askDeleteGroup(items)}>
                    ✕
                  </Button>
                  <button type="button" onClick={() => toggleGroup(key)} aria-label={tr("offline.expandGroup")} className="w-7 shrink-0 text-center text-[10px] opacity-70">
                    {open ? "▲" : "▼"}
                  </button>
                </div>
                {open && (
                  <div className="flex flex-col gap-2 px-1 pb-1 pt-1.5">
                    {items.map(renderJob)}
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}

      <OfflinePlayer job={playing} onClose={() => setPlaying(null)} />

      <ConfirmDialog
        open={!!pendingDelete}
        onClose={closeDelete}
        title={tr("offline.deleteConfirmTitle")}
        body={
          pendingDelete ? (
            <p className="text-[14px] text-mut">
              {tr("offline.deleteConfirmBody", pendingDelete.name, pendingDelete.episodes, formatGb(pendingDelete.bytes))}
            </p>
          ) : null
        }
        confirmLabel={tr("common.delete")}
        busy={deleting}
        error={deleteError}
        onConfirm={confirmDelete}
      />
    </>
  );
}
