// “离线播放”面板：按「视频源 + 剧集 id」分组，点击卡片打开选集式弹窗，
// 在弹窗内选集后可外播 / 分享 / 导出公共下载目录（按需合并为单文件 MP4 并缓存复用）。
// 长按剧卡进入批量管理（全选/取消/移除，与观看历史一致）。本页不提供应用内播放功能。
import { useEffect, useMemo, useRef, useState } from "react";
import { isAndroid, isIos, LOCAL } from "../../shared/api/api";
import { tr, trDynamic } from "../../shared/i18n";
import { useToast } from "../../shared/model/store";
import { Button } from "../../shared/ui/ios/controls";
import { ICheck, IClose } from "../../shared/ui/icons";
import { ConfirmDialog, Sheet } from "../../shared/ui/ui";
import { deleteOffline, exportOfflinePublic, mergeCancelOffline, mergePrepareOffline, openOfflineExternal, shareOffline } from "./api";
import type { OfflineJob, OfflineStats } from "./api";

const mb = (b: number) => (b / 1048576).toFixed(1);
const img = (u: string) => (u ? `${LOCAL}/img?u=${encodeURIComponent(u)}` : "");

type OfflineGroup = { key: string; title: string; cover: string; jobs: OfflineJob[] };
type SingleAction = "play" | "share" | "export";

const groupKeyOf = (j: OfflineJob) => `${j.source_id}\u0000${j.vid}`;
const isActive = (j: OfflineJob) => j.status === "downloading" || j.status === "queued" || j.status === "merging";

/** 500ms 长按进入批量管理；滑动超过阈值视为滚动而非长按。 */
const LONG_PRESS_MS = 500;
const LONG_PRESS_SLOP = 10;

export function OfflinePanel({ jobs, stats, mergeProgress, refresh, cancel, filter }: {
  jobs: OfflineJob[];
  stats: OfflineStats;
  mergeProgress: Record<string, number>;
  refresh: () => Promise<void>;
  cancel: (id: string) => Promise<void>;
  filter: "all" | "downloading";
}) {
  const toast = useToast();
  const [openGroupKey, setOpenGroupKey] = useState<string | null>(null);
  const [selectedEpId, setSelectedEpId] = useState<string | null>(null);
  const [mergingId, setMergingId] = useState<string | null>(null);
  const [selectedIds, setSelectedIds] = useState<string[]>([]);
  const [removeOpen, setRemoveOpen] = useState(false);
  const [removing, setRemoving] = useState(false);
  const press = useRef<{ timer?: number; x: number; y: number } | null>(null);
  const suppressClick = useRef(false);

  const shown = useMemo(
    () => (filter === "downloading" ? jobs.filter(isActive) : jobs),
    [jobs, filter],
  );

  const groups = useMemo(() => {
    const map = new Map<string, OfflineGroup>();
    for (const j of shown) {
      const key = groupKeyOf(j);
      let g = map.get(key);
      if (!g) {
        g = { key, title: j.title, cover: j.cover, jobs: [] };
        map.set(key, g);
      }
      g.jobs.push(j);
    }
    for (const g of map.values()) g.jobs.sort((a, b) => a.ep - b.ep);
    return [...map.values()].sort((a, b) => a.title.localeCompare(b.title));
  }, [shown]);

  const openGroup = useMemo(
    () => groups.find((g) => g.key === openGroupKey) ?? null,
    [groups, openGroupKey],
  );
  const selectedEp = useMemo(
    () => openGroup?.jobs.find((j) => j.id === selectedEpId && j.status === "done") ?? null,
    [openGroup, selectedEpId],
  );

  useEffect(() => {
    setSelectedIds([]);
    setOpenGroupKey(null);
    setSelectedEpId(null);
  }, [filter]);

  const selectedSet = useMemo(() => new Set(selectedIds), [selectedIds]);
  const visibleIds = useMemo(() => shown.map((j) => j.id), [shown]);
  const selectionMode = selectedIds.length > 0;
  const allSelected = visibleIds.length > 0 && visibleIds.every((id) => selectedSet.has(id));

  const exitSelection = () => setSelectedIds([]);
  const toggleGroup = (g: OfflineGroup) => {
    const ids = g.jobs.map((j) => j.id);
    const wholeSelected = ids.every((id) => selectedSet.has(id));
    setSelectedIds((cur) => wholeSelected ? cur.filter((id) => !ids.includes(id)) : [...new Set([...cur, ...ids])]);
  };
  const selectAll = () => setSelectedIds([...visibleIds]);

  const confirmRemoveSelected = async () => {
    if (removing || !selectedIds.length) return;
    setRemoving(true);
    try {
      const targets = [...selectedIds];
      for (const id of targets) {
        try {
          await deleteOffline(id);
        } catch {
          /* 单个失败不阻断其余移除 */
        }
      }
      await refresh();
      setSelectedIds([]);
      setRemoveOpen(false);
      toast(tr("offline.deletedCount", targets.length), "ok");
    } finally {
      setRemoving(false);
    }
  };

  const cancelPress = () => {
    if (press.current) {
      window.clearTimeout(press.current.timer);
      press.current = null;
    }
  };
  const beginPress = (g: OfflineGroup) => (e: React.PointerEvent) => {
    if (selectionMode) return;
    const { clientX, clientY } = e;
    const timer = window.setTimeout(() => {
      suppressClick.current = true;
      press.current = null;
      setSelectedIds(g.jobs.map((j) => j.id));
    }, LONG_PRESS_MS);
    press.current = { timer, x: clientX, y: clientY };
  };
  const movePress = (e: React.PointerEvent) => {
    const p = press.current;
    if (!p) return;
    if (Math.abs(e.clientX - p.x) > LONG_PRESS_SLOP || Math.abs(e.clientY - p.y) > LONG_PRESS_SLOP) cancelPress();
  };
  const endPress = () => {
    cancelPress();
    // 长按命中后的那次 click 需要吞掉；稍后自动复位避免误吞下一次点击。
    if (suppressClick.current) window.setTimeout(() => { suppressClick.current = false; }, 450);
  };

  const onCardClick = (g: OfflineGroup) => {
    if (suppressClick.current) {
      suppressClick.current = false;
      return;
    }
    if (selectionMode) toggleGroup(g);
    else {
      setOpenGroupKey(g.key);
      setSelectedEpId(g.jobs.find((j) => j.status === "done")?.id ?? null);
    }
  };

  const runSingleAction = async (action: SingleAction) => {
    if (!selectedEp || mergingId) return;
    setMergingId(selectedEp.id);
    try {
      await mergePrepareOffline(selectedEp.id);
      if (action === "play") await openOfflineExternal(selectedEp.id);
      else if (action === "share") await shareOffline(selectedEp.id);
      else {
        const path = await exportOfflinePublic(selectedEp.id);
        toast(path, "ok");
      }
    } catch (e) {
      toast(trDynamic(String(e)), "info");
    } finally {
      setMergingId(null);
    }
  };

  const onCancelMerge = async () => {
    if (!mergingId) return;
    try {
      await mergeCancelOffline(mergingId);
    } catch {
      /* ignore */
    }
  };

  const mergePct = mergingId ? (mergeProgress[mergingId] ?? 0) : 0;
  const canExternal = isAndroid;
  const canShare = isAndroid || isIos;

  return (
    <>
      <div className="mt-1.5 shrink-0 flex justify-end">
        <span className="text-[12px] text-mut tabular-nums">
          {tr("offline.used", stats.usedMb)}
          {stats.mergedBytes > 0 ? ` · ${tr("offline.mergedUsed", mb(stats.mergedBytes))}` : ""}
        </span>
      </div>

      {selectionMode && (
        <div role="region" aria-label={tr("common.batchManage")}
          className="sticky top-0 z-20 mt-2 shrink-0 flex flex-wrap items-center gap-x-2 gap-y-2 border-b border-[var(--ios-edge)] bg-bg py-2 text-[13px]">
          <span className="font-semibold text-on tabular-nums min-w-0">{tr("account.selected", selectedIds.length)}</span>
          <div className="ml-auto flex flex-wrap items-center justify-end gap-1.5 min-w-0">
            <Button disabled={allSelected || !visibleIds.length} className="min-h-11 px-2 text-primary disabled:opacity-40" onClick={selectAll}>
              {tr("common.selectAll")}
            </Button>
            <Button className="min-h-11 px-2 text-primary" onClick={exitSelection}>{tr("common.cancel")}</Button>
            <Button variant="danger" disabled={!selectedIds.length} className="min-h-11 rounded-(--r-ctl) px-3.5"
              onClick={() => setRemoveOpen(true)}>
              {tr("common.remove")}
            </Button>
          </div>
        </div>
      )}

      {groups.length === 0 ? (
        <div className="mt-6 flex-1 flex items-center justify-center text-mut text-[13px]">{tr("offline.empty")}</div>
      ) : (
        <div className="mt-3 flex-1 flex flex-col gap-2.5">
          {groups.map((g) => {
            const doneJobs = g.jobs.filter((j) => j.status === "done");
            const activeJobs = g.jobs.filter(isActive);
            const failedJobs = g.jobs.filter((j) => j.status === "failed");
            const canceledJobs = g.jobs.filter((j) => j.status === "canceled");
            const groupSelected = g.jobs.length > 0 && g.jobs.every((j) => selectedSet.has(j.id));
            const doneBytes = doneJobs.reduce((acc, j) => acc + (j.total_bytes || 0), 0);
            return (
              <div key={g.key} className="rounded-(--r-xs) bg-s3 p-2.5">
                <div
                  role="button"
                  tabIndex={0}
                  aria-pressed={selectionMode ? groupSelected : undefined}
                  aria-label={g.title}
                  className={`flex w-full items-center gap-3 text-left ${selectionMode ? "cursor-pointer" : ""}`}
                  onPointerDown={beginPress(g)}
                  onPointerMove={movePress}
                  onPointerUp={endPress}
                  onPointerLeave={cancelPress}
                  onPointerCancel={cancelPress}
                  onClick={() => onCardClick(g)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter" || e.key === " ") {
                      e.preventDefault();
                      onCardClick(g);
                    }
                  }}
                >
                  <span className="relative shrink-0">
                    {g.cover ? (
                      <img src={img(g.cover)} alt="" loading="lazy" className="w-14 h-20 object-cover rounded-(--r-xs) bg-s1 block" />
                    ) : (
                      <span className="block w-14 h-20 rounded-(--r-xs) bg-s1" />
                    )}
                    {selectionMode && (
                      <span aria-hidden="true"
                        className={`absolute top-1 right-1 flex h-6 w-6 items-center justify-center rounded-full border-2 ${groupSelected ? "border-primary bg-primary text-on-primary" : "border-white/80 bg-black/40"}`}>
                        {groupSelected && <ICheck size={14} strokeWidth={2.4} />}
                      </span>
                    )}
                  </span>
                  <span className="flex-1 min-w-0">
                    <span className="block font-medium truncate">{g.title}</span>
                    <span className="block text-[12px] text-mut mt-0.5 tabular-nums">
                      {tr("offline.doneEpisodes", doneJobs.length)}
                      {activeJobs.length > 0 ? ` · ${tr("offline.downloading")} ${activeJobs.length}` : ""}
                      {doneBytes > 0 ? ` · ${mb(doneBytes)} MB` : ""}
                    </span>
                  </span>
                </div>

                {activeJobs.map((j) => (
                  <div key={j.id} className="mt-2 rounded-(--r-xs) bg-s1 px-2.5 py-2">
                    <div className="flex items-center gap-2">
                      <span className="flex-1 min-w-0 truncate text-[12px] text-mut tabular-nums">
                        {tr("offline.episodeLabel", j.ep)} · {j.status === "queued" ? tr("offline.queued") : j.status === "merging" ? tr("offline.merging") : `${j.progress}% · ${mb(j.downloaded_bytes)} MB`}
                      </span>
                      {j.status !== "merging" && (
                        <Button className="min-h-9 px-2 text-primary" onClick={() => void cancel(j.id)}>
                          {tr("offline.cancel")}
                        </Button>
                      )}
                    </div>
                    <div className="mt-1.5 h-1.5 rounded bg-s3 overflow-hidden">
                      <div className="h-full bg-primary transition-[width]" style={{ width: `${j.status === "merging" ? (mergeProgress[j.id] ?? j.progress) : j.progress}%` }} />
                    </div>
                  </div>
                ))}

                {failedJobs.length > 0 && (
                  <div className="mt-2 text-[12px] text-danger tabular-nums">
                    {failedJobs.map((j) => (
                      <span key={j.id} className="block truncate">{tr("offline.episodeLabel", j.ep)} · {tr("offline.failed")}</span>
                    ))}
                  </div>
                )}
                {canceledJobs.length > 0 && (
                  <div className="mt-2 text-[12px] text-mut tabular-nums">
                    {canceledJobs.map((j) => (
                      <span key={j.id} className="block truncate">{tr("offline.episodeLabel", j.ep)} · {tr("offline.canceled")}</span>
                    ))}
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}

      <Sheet open={!!openGroup} onClose={() => { if (!mergingId) setOpenGroupKey(null); }} label={openGroup?.title ?? tr("common.episodes")}>
        <div className="video-details-sheet">
          <div className="shrink-0 flex items-center gap-2 px-4 pt-2.5 pb-2">
            <span className="flex-1 min-w-0 truncate text-[15px] font-bold text-on">{openGroup?.title}</span>
            <Button onClick={() => setOpenGroupKey(null)} aria-label={tr("common.close")} className="ios-icon-button">
              <IClose size={15} />
            </Button>
          </div>
          <div className="shrink-0 flex items-center gap-2 px-4 pb-2">
            <span className="text-[14px] font-bold text-on">{tr("common.episodes")}</span>
            <span className="text-[12px] text-mut">{tr("feed.epsTotalWithValue", openGroup?.jobs.length ?? 0)}</span>
          </div>
          <div className="flex-1 min-h-0 scroll-y px-4 pb-4">
            <div className="grid grid-cols-4 gap-2">
              {openGroup?.jobs.map((j) => {
                const done = j.status === "done";
                return (
                  <Button key={j.id} disabled={!done}
                    aria-pressed={done ? selectedEpId === j.id : undefined}
                    title={tr("offline.episodeLabel", j.ep)}
                    onClick={() => setSelectedEpId(j.id)}
                    className={`episode-tile ios-button is-compact pressable${selectedEpId === j.id && done ? " is-current" : !done ? " is-watched" : ""}`}
                    style={!done && isActive(j) ? { borderColor: "var(--p-primary)", color: "var(--p-primary)" }
                      : j.status === "failed" ? { borderColor: "var(--p-danger)", color: "var(--p-danger)" }
                      : undefined}>
                    {j.ep}
                  </Button>
                );
              })}
            </div>
          </div>
          <div className="shrink-0 border-t border-[var(--ios-edge)] px-4 py-3 flex flex-col gap-2">
            {mergingId ? (
              <>
                <span className="text-[12px] text-mut tabular-nums">{tr("offline.merging")} {mergePct}%</span>
                <div className="h-1.5 rounded bg-s3 overflow-hidden">
                  <div className="h-full bg-primary transition-[width]" style={{ width: `${mergePct}%` }} />
                </div>
                <Button className="min-h-11 px-3 text-primary" onClick={() => void onCancelMerge()}>
                  {tr("offline.cancelMerge")}
                </Button>
              </>
            ) : (
              <div className="flex flex-wrap items-center gap-2">
                <Button disabled={!selectedEp || !canExternal || !!mergingId}
                  title={!canExternal ? tr("offline.externalPlayerUnsupported") : undefined}
                  onClick={() => void runSingleAction("play")}
                  className="ios-filter-pill min-h-[44px] px-3.5 text-[12px] text-primary pressable">
                  {tr("offline.externalPlay")}
                </Button>
                <Button disabled={!selectedEp || !canShare || !!mergingId}
                  title={!canShare ? tr("offline.shareUnsupported") : undefined}
                  onClick={() => void runSingleAction("share")}
                  className="ios-filter-pill min-h-[44px] px-3.5 text-[12px] text-primary pressable">
                  {tr("offline.share")}
                </Button>
                {isAndroid && (
                  <Button disabled={!selectedEp || !!mergingId}
                    onClick={() => void runSingleAction("export")}
                    className="ios-filter-pill min-h-[44px] px-3.5 text-[12px] text-on/90 pressable">
                    {tr("offline.exportPublic")}
                  </Button>
                )}
              </div>
            )}
          </div>
        </div>
      </Sheet>

      <ConfirmDialog
        open={removeOpen}
        onClose={() => { if (!removing) setRemoveOpen(false); }}
        title={tr("offline.removeSelectedTitle")}
        label={tr("common.batchManage")}
        body={<p className="text-[14px] text-mut">{tr("offline.removeSelectedBody", selectedIds.length)}</p>}
        confirmLabel={removing ? tr("offline.removing") : tr("common.remove2")}
        busy={removing}
        onConfirm={() => void confirmRemoveSelected()}
      />
    </>
  );
}
