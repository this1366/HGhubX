// “离线播放”面板：分段筛选（带计数）+ 按剧分组（同一视频源同一剧集合并为文件夹式卡片）
// + 长按剧卡进入批量管理（全选/取消/移除，与观看历史一致）+ 点剧卡直接播放。
import { useMemo, useRef, useState } from "react";
import { LOCAL } from "../../shared/api/api";
import { tr } from "../../shared/i18n";
import { useToast } from "../../shared/model/store";
import { Button, SegmentedControl } from "../../shared/ui/ios/controls";
import { ICheck } from "../../shared/ui/icons";
import { ConfirmDialog } from "../../shared/ui/ui";
import { deleteOffline } from "./api";
import { useOfflineDownloads } from "./useOfflineDownloads";
import { OfflinePlayer } from "./OfflinePlayer";
import type { OfflineJob } from "./api";

const mb = (b: number) => (b / 1048576).toFixed(1);
const img = (u: string) => (u ? `${LOCAL}/img?u=${encodeURIComponent(u)}` : "");

type OfflineFilter = "all" | "downloading" | "done";
type OfflineGroup = { key: string; title: string; cover: string; jobs: OfflineJob[] };

const groupKeyOf = (j: OfflineJob) => `${j.source_id}\u0000${j.vid}`;
const is_active = (j: OfflineJob) => j.status === "downloading" || j.status === "queued";

/** 500ms 长按进入批量管理；滑动超过阈值视为滚动而非长按。 */
const LONG_PRESS_MS = 500;
const LONG_PRESS_SLOP = 10;

export function OfflinePanel() {
  const { jobs, stats, refresh, cancel } = useOfflineDownloads();
  const toast = useToast();
  const [filter, setFilter] = useState<OfflineFilter>("all");
  const [playing, setPlaying] = useState<OfflineJob | null>(null);
  const [selectedIds, setSelectedIds] = useState<string[]>([]);
  const [removeOpen, setRemoveOpen] = useState(false);
  const [removing, setRemoving] = useState(false);
  const press = useRef<{ timer?: number; x: number; y: number } | null>(null);
  const suppressClick = useRef(false);

  const counts = useMemo(
    () => ({
      all: jobs.length,
      downloading: jobs.filter(is_active).length,
      done: jobs.filter((j) => j.status === "done").length,
    }),
    [jobs],
  );

  const shown = useMemo(
    () =>
      jobs.filter((j) =>
        filter === "all" ? true : filter === "downloading" ? is_active(j) : j.status === "done",
      ),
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

  const selectedSet = useMemo(() => new Set(selectedIds), [selectedIds]);
  const visibleIds = useMemo(() => shown.map((j) => j.id), [shown]);
  const selectionMode = selectedIds.length > 0;
  const allSelected = visibleIds.length > 0 && visibleIds.every((id) => selectedSet.has(id));

  const exitSelection = () => setSelectedIds([]);
  const toggleGroup = (g: OfflineGroup) => {
    const ids = g.jobs.map((j) => j.id);
    const wholeSelected = ids.every((id) => selectedSet.has(id));
    setSelectedIds((cur) => {
      const next = wholeSelected ? cur.filter((id) => !ids.includes(id)) : [...new Set([...cur, ...ids])];
      return next;
    });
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

  const playGroup = (g: OfflineGroup) => {
    const first = g.jobs.find((j) => j.status === "done" && j.local_file);
    if (first) setPlaying(first);
  };
  const onCardClick = (g: OfflineGroup) => {
    if (suppressClick.current) {
      suppressClick.current = false;
      return;
    }
    if (selectionMode) toggleGroup(g);
    else playGroup(g);
  };

  return (
    <>
      <div className="mt-2.5 shrink-0 flex justify-center" role="group" aria-label={tr("offline.filter")}>
        <SegmentedControl aria-label={tr("offline.filter")} activeIndex={filter === "all" ? 0 : filter === "downloading" ? 1 : 2}>
          <Button aria-pressed={filter === "all"} onClick={() => { setFilter("all"); exitSelection(); }}>
            {tr("offline.all")} {counts.all}
          </Button>
          <Button aria-pressed={filter === "downloading"} onClick={() => { setFilter("downloading"); exitSelection(); }}>
            {tr("offline.downloading")} {counts.downloading}
          </Button>
          <Button aria-pressed={filter === "done"} onClick={() => { setFilter("done"); exitSelection(); }}>
            {tr("offline.done")} {counts.done}
          </Button>
        </SegmentedControl>
      </div>
      <div className="mt-1.5 shrink-0 flex justify-end">
        <span className="text-[12px] text-mut tabular-nums">{tr("offline.used", stats.usedMb)}</span>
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
            const activeJobs = g.jobs.filter(is_active);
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
                        {tr("offline.episodeLabel", j.ep)} · {j.status === "queued" ? tr("offline.queued") : `${j.progress}% · ${mb(j.downloaded_bytes)} MB`}
                      </span>
                      <Button className="min-h-9 px-2 text-primary" onClick={() => void cancel(j.id)}>
                        {tr("offline.cancel")}
                      </Button>
                    </div>
                    <div className="mt-1.5 h-1.5 rounded bg-s3 overflow-hidden">
                      <div className="h-full bg-primary transition-[width]" style={{ width: `${j.progress}%` }} />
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

                {!selectionMode && doneJobs.length > 1 && (
                  <div className="mt-2 flex flex-wrap gap-1.5">
                    {doneJobs.map((j) => (
                      <Button key={j.id} disabled={!j.local_file} aria-label={`${tr("offline.play")} ${tr("offline.episodeLabel", j.ep)}`}
                        onClick={() => j.local_file && setPlaying(j)}
                        className="ios-filter-pill min-h-9 px-2.5 text-[12px] tabular-nums">
                        {tr("offline.episodeLabel", j.ep)}
                      </Button>
                    ))}
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}

      <OfflinePlayer job={playing} onClose={() => setPlaying(null)} />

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
