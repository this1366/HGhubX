import { Button, SegmentedControl, Surface } from "../../shared/ui/ios/controls";
import { Loader } from "../../shared/ui/ios/effects";
import { lazy, startTransition, Suspense, useCallback, useDeferredValue, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type UIEvent } from "react";
import { createPortal } from "react-dom";
import { api, fmt, fmtTime, isAndroid, isMobile } from "../../shared/api/api";
import { readPublicConfig } from "../sync/webdavApi";
import { runWebdavRestore, uploadNow } from "../sync/webdavSync";
import type { Detail, Post } from "../../shared/api/types";
import {
  detailEpisodeCount, favoriteWatchState, filterFavoriteVideoIds, formatWatchProgress, resolveResumeTarget,
  unwatchedEpisodeCount, unwatchedNewEpisodes, type FavoriteSeriesFilter, type FavoriteWatchFilter,
} from "../../shared/model/favoriteProgress";
import {
  DETAIL_LOADED_EVENT,
  FAVORITE_SNAPSHOTS_CLEARED_EVENT,
  flushFavoriteSnapshot,
  readFavoriteSnapshot,
  saveFavoriteSnapshot,
  type DetailLoadedPayload,
  type FavoriteSnapshotScope,
} from "../../shared/model/favoriteDetailCache";
import { useAccount, useAccountScope, useHistory, useNavigationActions, useSourceState, useToast, type WatchProgress } from "../../shared/model/store";
import { Avatar, ConfirmDialog, Empty, Img, Modal, PosterGridSkeleton, Sheet } from "../../shared/ui/ui";
import { ActiveSourcePill } from "../../shared/ui/ActiveSourcePill";
import { LocalSearchInput } from "../../shared/ui/LocalSearchInput";
import { ScrollEdgeButtons } from "../../shared/ui/ScrollEdgeButtons";
import { MediaCard, VirtualMediaGrid, armMediaLongPressClick, consumeMediaLongPressClick, hasMediaLongPressClick } from "../../shared/ui/cards";
import { logPullRefresh } from "../../shared/diagnostics/coverDiagnostics";
import type { CornerBadge } from "../../shared/ui/cards";
import { computeGlobalLibrary, type GlobalEntry } from "./globalLibrary";

// 跨源历史直达播放时，ProfileContent 会因 key=activeSource.id 而重挂载重置 Tab；
// 用 sessionStorage 跨重挂载传递“待落观看历史”意图（仅 Android 使用）。
const PROFILE_PENDING_TAB_KEY = "***";
const setProfilePendingTab = (v: "fav" | "history") => { try { sessionStorage.setItem(PROFILE_PENDING_TAB_KEY, v); } catch { /* ignore */ } };
const clearProfilePendingTab = () => { try { sessionStorage.removeItem(PROFILE_PENDING_TAB_KEY); } catch { /* ignore */ } };
const SUPPRESS_OPEN_AFTER_SELECTION_MS = 400;
const consumeProfilePendingTab = (): "fav" | "history" | null => {
  try {
    const v = sessionStorage.getItem(PROFILE_PENDING_TAB_KEY);
    if (!v) return null;
    sessionStorage.removeItem(PROFILE_PENDING_TAB_KEY);
    return v === "history" ? "history" : v === "fav" ? "fav" : null;
  } catch { return null; }
};
import { useContentPreferences } from "../../shared/model/contentPreferences";
import { CollectionLink, CollectionLinks } from "../../shared/ui/CollectionLink";
import { ICheck, IChevR, IClock, IHeart, ILogout, IPlayF, IRefresh, IScan, ISearch, ISettingsF, IStar, IUpload, IUser, IFilter } from "../../shared/ui/icons";
import { tr } from "../../shared/i18n";
import { OfflinePanel } from "../offline/OfflinePanel";
import { triggerHaptic } from "../../shared/lib/haptics";
import { getFullscreenElement } from "../../shared/lib/fullscreen";
import { useTabSwipe } from "../../shared/ui/hooks/useTabSwipe";
import { useLongPress } from "../../shared/ui/hooks/useLongPress";
import { registerOverlayBack } from "../../shared/lib/back";

const TvQrSyncModal = lazy(() => import("../settings/TvQrSyncModal"));

const FAVORITE_REFRESH_TOAST_TAG = "favorite-refresh";
const SNAPSHOT_COALESCE_MS = 1000;
const HYDRATE_UI_BATCH_SIZE = 24;
const HYDRATE_UI_FLUSH_MS = 250;
const TAIL_HYDRATE_UI_BATCH_SIZE = 48;
const TAIL_HYDRATE_UI_FLUSH_MS = 1000;
const TAIL_HYDRATE_IDLE_DELAY_MS = 180;
const FILTER_MENU_GAP = 8;
const FILTER_MENU_MARGIN = 12;
const PULL_REFRESHING_HEIGHT = 40;
const PULL_TRIGGER_HEIGHT = 50;
const PULL_MAX_HEIGHT = 88;
const PULL_DAMPING_DISTANCE = 100;
const PULL_SETTLE_MS = 220;
// 下拉刷新最小展示时长：保证 refreshing 状态真正提交一帧，
// 规避空列表/无网络往返时 setPullRefreshing(true→false) 被 React 同批合并成净无变化、收起 effect 不触发的 Bug。
const MIN_PULL_SPIN_MS = 480;

const getMediaItemKey = (item: { id: number }) => item.id;

type FilterMenuPlacement = {
  top: number;
  left: number;
  maxHeight: number;
  side: "bottom" | "top";
  ready: boolean;
};

/* 切换源、账号或线路时同步重挂载 ProfileContent，重置局部状态与批量动作修订（不变量 #2）。 */
export default function Profile({ wide, active = true }: { wide: boolean; active?: boolean }) {
  const { activeSource, lineEpoch } = useSourceState();
  const { accountScope } = useAccountScope();
  return <ProfileContent key={`${activeSource?.id ?? "no-source"}:${accountScope}:${lineEpoch}`} wide={wide} active={active} />;
}

function ProfileContent({ wide, active }: { wide: boolean; active: boolean }) {
  const { blockReason } = useContentPreferences();
  const {
    user, setLoginOpen, logout, favs, favSet, postFavs, favEpCounts,
    seedFavoriteEpisodes, ackFavoriteEpisodes, setCollected,
    clearHistory, removeHistory, removeSourceLibraryEntries, accountSync, syncAccount, accountGeneration,
    accountScope, exportSourceLibraries, mergePeerLibraries, mergePeerLibrary,
  } = useAccount();
  const { push, setTab: setAppTab, activateSourceAndPush } = useNavigationActions();
  const { lineEpoch, capabilities, accountFeatures, activeSource, sourceStateStatus, sourceState, refreshSourceState } = useSourceState();
  const toast = useToast();
  const history = useHistory(active);
  const snapshotSourceId = activeSource?.id ?? null;
  /* source_state 未返回时不启动 hydration：既避免用兼容模式的假 favs 白发请求，
   * 也让快照在真实源就绪后的同一轮渲染里同步上屏（#386）。 */
  const sourceReady = sourceStateStatus !== "loading";
  const [tab, setTab] = useState<"fav" | "history" | "offline">(() => (isAndroid ? consumeProfilePendingTab() ?? "fav" : "fav"));
  const [scanOpen, setScanOpen] = useState(false);
  // 顶栏 WebDAV 快捷上传: 复用设置页同一 uploadNow 链路(acquire 天然防并发) + 全局胶囊浮层反馈。
  const [webdavBusy, setWebdavBusy] = useState(false);
  const doQuickUpload = useCallback(async () => {
    if (webdavBusy) return;
    setWebdavBusy(true);
    try {
      const cfg = readPublicConfig();
      if (!cfg.baseUrl.trim()) { toast(tr("webdav.noUrl"), "info", "webdav"); return; }
      toast(tr("webdav.uploading"), "info", "webdav");
      const r = await uploadNow({ baseUrl: cfg.baseUrl, remoteDir: cfg.remoteDir, allowInvalidCerts: cfg.allowInvalidCerts !== false, syncHistory: cfg.syncHistory !== false, manual: true });
      const label = r.ok
        ? r.message === "webdav.cooldown" ? tr("webdav.cooldown")
          : r.message === "webdav.noChange" ? tr("webdav.noChange")
            : r.message === "webdav.emptyGuard" ? tr("webdav.emptyGuard")
              : `${tr("webdav.uploadDone")}${r.detail?.sourceCount != null ? ` · ${r.detail.sourceCount}` : ""}`
        : r.message === "webdav.busy" ? tr("webdav.busy")
          : r.message === "webdav.noUrl" ? tr("webdav.noUrl")
            : r.message === "webdav.secureUnavailable" ? tr("webdav.secureUnavailable")
              : tr("webdav.uploadFail");
      toast(label, r.ok ? "ok" : "info", "webdav");
      if (r.ok) window.dispatchEvent(new Event("hg:webdav-synced"));
    } catch (e) {
      toast(String((e as Error)?.message || e) || tr("webdav.uploadFail"), "info", "webdav");
    } finally { setWebdavBusy(false); }
  }, [webdavBusy, toast]);
  // 长按顶栏上传按钮：直接执行 WebDAV 恢复（与设置页「立即恢复」共用 runWebdavRestore 入口），无确认弹窗；短按仍为上传。
  const doQuickRestore = useCallback(async () => {
    if (webdavBusy) return;
    setWebdavBusy(true);
    try {
      const cfg = readPublicConfig();
      if (!cfg.baseUrl.trim()) { toast(tr("webdav.noUrl"), "info", "webdav"); return; }
      toast(tr("webdav.restoring"), "info", "webdav");
      const installedIds = sourceState && sourceState !== "unsupported" ? sourceState.sources.map((s) => s.id) : undefined;
      const { ok, label } = await runWebdavRestore({
        baseUrl: cfg.baseUrl,
        remoteDir: cfg.remoteDir,
        allowInvalidCerts: cfg.allowInvalidCerts !== false,
        applyFavorites: (buckets) => {
          try {
            mergePeerLibraries(buckets, installedIds, undefined);
          } catch {
            /* 刷新失败不阻断（磁盘已写入全量合并） */
          }
        },
        applyActive: (b) => {
          try {
            mergePeerLibrary(b);
          } catch {
            /* 同上 */
          }
        },
      });
      toast(label, ok ? "ok" : "info", "webdav");
      if (ok) refreshSourceState?.();
    } catch (e) {
      toast(String((e as Error)?.message || e) || tr("webdav.restoreFail"), "info", "webdav");
    } finally { setWebdavBusy(false); }
  }, [webdavBusy, toast, refreshSourceState, sourceState, mergePeerLibraries, mergePeerLibrary]);
  const uploadLongPress = useLongPress({ enabled: isAndroid, onLongPress: () => { void doQuickRestore(); } });
  const [favKind, setFavKind] = useState<"video" | "post">("video");
  const [favFilter, setFavFilter] = useState<FavoriteWatchFilter>("all");
  const [favSeriesFilter, setFavSeriesFilter] = useState<FavoriteSeriesFilter>("all");
  const [filterMenuOpen, setFilterMenuOpen] = useState(false);
  const [filterMenuPlacement, setFilterMenuPlacement] = useState<FilterMenuPlacement>({
    top: 0,
    left: 0,
    maxHeight: 360,
    side: "bottom",
    ready: false,
  });
  const [scrolled, setScrolled] = useState(false);
  const scrolledRef = useRef(false);
  const filterWrapRef = useRef<HTMLDivElement>(null);
  const filterMenuRef = useRef<HTMLDivElement>(null);
  const filterButtonRef = useRef<HTMLButtonElement>(null);
  const filterMenuId = useId();
  /* 冷启动先用上次落盘的详情快照渲染，后台重验逐批覆盖（#386）。 */
  const [videoCache, setVideoCache] = useState<Record<number, Detail>>({});
  const videoCacheRef = useRef(videoCache);
  videoCacheRef.current = videoCache;
  const videoLoadedAtRef = useRef(new Map<number, number>());
  const inFlightVideosRef = useRef(new Map<number, Promise<Detail>>());
  const continueHydrateFailedRef = useRef(new Set<number>());
  const refreshedFavorites = useRef(new Set<number>());
  const [postCache, setPostCache] = useState<Record<number, Post>>({});
  const postCacheRef = useRef(postCache);
  postCacheRef.current = postCache;
  /* 首挂载时 source_state 可能尚未返回（activeSource=null）。源就绪当轮直接把快照
   * 合入渲染视图：卡片与重验请求同帧出现，不等任何 api_video 响应（#386）。
   * 内存态（重验结果）优先于快照旧值。 */
  const [snapshotClearTick, setSnapshotClearTick] = useState(0);
  const mountGenerationRef = useRef(accountGeneration());
  const pendingSnapshotRef = useRef<{ videos: Record<number, Detail>; posts: Record<number, Post>; hasData: boolean }>({
    videos: {},
    posts: {},
    hasData: false,
  });
  const snapshotWriteTimerRef = useRef<number | undefined>(undefined);
  const discardPendingSnapshot = useCallback(() => {
    if (snapshotWriteTimerRef.current !== undefined) {
      window.clearTimeout(snapshotWriteTimerRef.current);
      snapshotWriteTimerRef.current = undefined;
    }
    pendingSnapshotRef.current = { videos: {}, posts: {}, hasData: false };
  }, []);
  useEffect(() => {
    const onCleared = () => {
      discardPendingSnapshot();
      setSnapshotClearTick((n) => n + 1);
    };
    window.addEventListener(FAVORITE_SNAPSHOTS_CLEARED_EVENT, onCleared);
    return () => window.removeEventListener(FAVORITE_SNAPSHOTS_CLEARED_EVENT, onCleared);
  }, [discardPendingSnapshot]);
  const snapshotScope = useMemo<FavoriteSnapshotScope>(
    () => ({ sourceId: snapshotSourceId, userId: user?.id ?? null }),
    [snapshotSourceId, user?.id],
  );
  const snapshotScopeRef = useRef(snapshotScope);
  snapshotScopeRef.current = snapshotScope;
  const sourceReadyRef = useRef(sourceReady);
  sourceReadyRef.current = sourceReady;
  const snapshotView = useMemo(
    () => (sourceReady && snapshotScope.sourceId ? readFavoriteSnapshot(snapshotScope) : null),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [sourceReady, snapshotScope, snapshotClearTick],
  );
  const viewVideoCache = useMemo(
    () => (snapshotView && Object.keys(snapshotView.videos).length
      ? { ...snapshotView.videos, ...videoCache }
      : videoCache),
    [snapshotView, videoCache],
  );
  const viewPostCache = useMemo(
    () => (snapshotView && Object.keys(snapshotView.posts).length
      ? { ...snapshotView.posts, ...postCache }
      : postCache),
    [snapshotView, postCache],
  );
  const viewVideoCacheRef = useRef(viewVideoCache);
  viewVideoCacheRef.current = viewVideoCache;
  const viewPostCacheRef = useRef(viewPostCache);
  viewPostCacheRef.current = viewPostCache;
  const historyRef = useRef(history);
  historyRef.current = history;
  const keepSnapshot = () => ({
    videoIds: [...favsRef.current, ...historyRef.current.map(row => row.id)],
    postIds: postFavsRef.current,
  });
  const flushCoalescedSnapshot = useCallback((flushDisk = true, deferWrite = false) => {
    if (snapshotWriteTimerRef.current !== undefined) {
      window.clearTimeout(snapshotWriteTimerRef.current);
      snapshotWriteTimerRef.current = undefined;
    }
    const pending = pendingSnapshotRef.current;
    const sameSession = accountGeneration() === mountGenerationRef.current;
    if (pending.hasData) {
      pendingSnapshotRef.current = { videos: {}, posts: {}, hasData: false };
      if (sameSession && sourceReadyRef.current && snapshotScopeRef.current.sourceId) {
        saveFavoriteSnapshot(
          snapshotScopeRef.current,
          {
            ...(Object.keys(pending.videos).length > 0 ? { videos: pending.videos } : {}),
            ...(Object.keys(pending.posts).length > 0 ? { posts: pending.posts } : {}),
          },
          keepSnapshot(),
          deferWrite ? { defer: true } : undefined,
        );
      }
    }
    if (flushDisk && sameSession) {
      flushFavoriteSnapshot();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [accountGeneration]);
  const queueSnapshotPatch = useCallback((patch: { videos?: Record<number, Detail>; posts?: Record<number, Post> }, deferWrite = false) => {
    if (!sourceReadyRef.current || !snapshotScopeRef.current.sourceId) return;
    if (accountGeneration() !== mountGenerationRef.current) return;
    const pending = pendingSnapshotRef.current;
    let added = false;
    if (patch.videos) {
      for (const [id, detail] of Object.entries(patch.videos)) {
        pending.videos[Number(id)] = detail;
        added = true;
      }
    }
    if (patch.posts) {
      for (const [id, post] of Object.entries(patch.posts)) {
        pending.posts[Number(id)] = post;
        added = true;
      }
    }
    if (!added) return;
    pending.hasData = true;
    if (snapshotWriteTimerRef.current === undefined) {
      snapshotWriteTimerRef.current = window.setTimeout(() => {
        snapshotWriteTimerRef.current = undefined;
        flushCoalescedSnapshot(false, deferWrite);
      }, deferWrite ? SNAPSHOT_COALESCE_MS * 2 : SNAPSHOT_COALESCE_MS);
    }
  }, [accountGeneration, flushCoalescedSnapshot]);
  useEffect(() => {
    const flushNow = () => flushCoalescedSnapshot(true);
    const onVisibility = () => {
      if (document.visibilityState === "hidden") flushNow();
    };
    window.addEventListener("pagehide", flushNow);
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      window.removeEventListener("pagehide", flushNow);
      document.removeEventListener("visibilitychange", onVisibility);
      flushCoalescedSnapshot(true);
    };
  }, [flushCoalescedSnapshot]);
  const fetchVideoDetail = (id: number): Promise<Detail> => {
    const existing = inFlightVideosRef.current.get(id);
    if (existing) return existing;
    const request = api.video(id).finally(() => {
      if (inFlightVideosRef.current.get(id) === request) inFlightVideosRef.current.delete(id);
    });
    inFlightVideosRef.current.set(id, request);
    return request;
  };
  useEffect(() => {
    const onDetailLoaded = (event: Event) => {
      const payload = (event as CustomEvent<DetailLoadedPayload>).detail;
      if (!payload || payload.accountScope !== accountScope || payload.lineEpoch !== lineEpoch) return;
      const detail = payload.detail;
      if (!detail || !Number.isSafeInteger(detail.id) || detail.id <= 0) return;
      const relevant = favSetRef.current.has(detail.id) || historyRef.current.some((row) => row.id === detail.id);
      if (!relevant) return;
      videoLoadedAtRef.current.set(detail.id, Date.now());
      setVideoCache((previous) => ({ ...previous, [detail.id]: detail }));
      if (sourceReadyRef.current && snapshotScopeRef.current.sourceId) {
        queueSnapshotPatch({ videos: { [detail.id]: detail } });
      }
    };
    window.addEventListener(DETAIL_LOADED_EVENT, onDetailLoaded);
    return () => window.removeEventListener(DETAIL_LOADED_EVENT, onDetailLoaded);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [accountScope, lineEpoch, queueSnapshotPatch]);
  const initialBatch = isMobile ? 12 : 24;
  const [limits, setLimits] = useState({ favVideo: initialBatch, favPost: initialBatch, history: initialBatch });
  const limitsRef = useRef(limits);
  limitsRef.current = limits;
  const tabRef = useRef(tab);
  tabRef.current = tab;
  const scrollRef = useRef<HTMLDivElement>(null);
  // 离开多选态（移除/取消）后的短暂窗口：吞掉因弹层即时消失而穿透到下方卡片的残留点击，避免误开播放器跳首页。
  const suppressOpenUntilRef = useRef(0);
  const pullContentRef = useRef<HTMLDivElement>(null);
  const pullIndicatorRef = useRef<HTMLDivElement>(null);
  const pullSettleTimerRef = useRef(0);
  const sentinelRef = useRef<HTMLDivElement>(null);
  const [failedIds, setFailedIds] = useState<number[]>([]);
  const [reload, setReload] = useState(0);
  const [loading, setLoading] = useState(false);
  const [tailHydrating, setTailHydrating] = useState(false);
  const urgentHydrateRef = useRef(false);
  const wakeTailRef = useRef<(() => void) | null>(null);
  const [pullStage, setPullStage] = useState<"idle" | "pulling" | "ready">("idle");
  const pullDistanceRef = useRef(0);
  const [pullRefreshing, setPullRefreshing] = useState(false);
  const pullRefreshingRef = useRef(false);
  const [logoutOpen, setLogoutOpen] = useState(false);
  const [logoutBusy, setLogoutBusy] = useState(false);
  const [logoutError, setLogoutError] = useState("");
  const logoutPending = useRef(false);
  const [selectedIds, setSelectedIds] = useState<string[]>([]);
  const [libTick, setLibTick] = useState(0);
  const [managing, setManaging] = useState(false);
  const PROFILE_QUERY_KEY = "hghubz:profile:query";
  const [localQuery, setLocalQuery] = useState(() => { try { return sessionStorage.getItem(PROFILE_QUERY_KEY) || ""; } catch { return ""; } });
  useEffect(() => { try { sessionStorage.setItem(PROFILE_QUERY_KEY, localQuery); } catch { /* ignore */ } }, [localQuery]);
  const localSearchRef = useRef<HTMLInputElement>(null);
  const [removeOpen, setRemoveOpen] = useState(false);
  const [removing, setRemoving] = useState(false);
  const [removeError, setRemoveError] = useState("");
  const removalPending = useRef(false);
  const [clearHistoryOpen, setClearHistoryOpen] = useState(false);
  const [clearingHistory, setClearingHistory] = useState(false);
  const [clearHistoryError, setClearHistoryError] = useState("");
  const clearHistoryPending = useRef(false);
  const tabIndex = tab === "fav" ? 0 : tab === "history" ? 1 : 2;
  const tabSwipe = useTabSwipe<HTMLDivElement>({
    rootRef: scrollRef,
    tabIndex,
    tabCount: 2,
    onTabChange: index => {
      const next = index === 0 ? "fav" : "history";
      if (next === tab) return;
      setTab(next);
      setManaging(false);
      setSelectedIds([]);
    },
  });
  const [blockedPrompt, setBlockedPrompt] = useState<{
    id: number; kind: "video" | "post"; reason: string; removableFav: boolean;
  } | null>(null);
  const [removingBlocked, setRemovingBlocked] = useState(false);
  const mounted = useRef(true);
  const actionRevision = useRef(0);
  const networkRevision = useRef(0);
  useLayoutEffect(() => {
    mounted.current = true;
    const invalidateAction = () => { actionRevision.current++; };
    const invalidateNetwork = () => {
      actionRevision.current++;
      networkRevision.current++;
      inFlightVideosRef.current.clear();
    };
    window.addEventListener("hg:line-changed", invalidateNetwork);
    window.addEventListener("hg:proxy-changed", invalidateNetwork);
    window.addEventListener("hg:source-changed", invalidateNetwork);
    return () => {
      mounted.current = false;
      invalidateAction();
      window.removeEventListener("hg:line-changed", invalidateNetwork);
      window.removeEventListener("hg:proxy-changed", invalidateNetwork);
      window.removeEventListener("hg:source-changed", invalidateNetwork);
    };
  }, []);

  const favsRef = useRef(favs);
  favsRef.current = favs;
  const favSetRef = useRef(favSet);
  favSetRef.current = favSet;
  const postFavsRef = useRef(postFavs);
  postFavsRef.current = postFavs;
  const userRef = useRef(user);
  userRef.current = user;
  const showingPostsRef = useRef(false);
  showingPostsRef.current = capabilities.posts && tab === "fav" && favKind === "post";
  const continueWatchingIdRef = useRef<number | null>(null);

  const refreshFavoritesForUpdates = async () => {
    if (pullRefreshingRef.current) return;
    const generation = accountGeneration();
    const revision = actionRevision.current;
    const current = () => mounted.current && accountGeneration() === generation && actionRevision.current === revision;
    pullRefreshingRef.current = true;
    setPullRefreshing(true);
    setFailedIds([]);
    continueHydrateFailedRef.current.clear();
    // 诊断埋点：记录触发时条数/起始时间戳/是否空列表分支（仅在诊断日志开启时落盘）。
    const pullStartAt = Date.now();
    const sz = (x: unknown): number => (Array.isArray(x) ? (x as unknown[]).length : x instanceof Set ? x.size : 0);
    const pullCounts = { fav: sz(favsRef.current), history: sz(historyRef.current), post: sz(postFavsRef.current) };
    logPullRefresh({ phase: "start", tab: tabRef.current, counts: pullCounts, isEmpty: pullCounts.fav === 0 && pullCounts.history === 0 && pullCounts.post === 0 });
    try {
      // 关键修复：先提交一帧 refreshing 并维持最小展示时长；空列表时本函数原本全程无 await，
      // 会让 true→false 被批处理合并、收起 effect 不触发，导致指示器卡在「本机片库」上方。
      await new Promise<void>((done) => window.setTimeout(done, MIN_PULL_SPIN_MS));
      if (!current()) return;
      const beforeCounts = new Map<number, number>();
      for (const id of favsRef.current) {
        const prevDetail = viewVideoCacheRef.current[id];
        if (prevDetail) beforeCounts.set(id, detailEpisodeCount(prevDetail));
      }
      if (userRef.current) {
        await syncAccount({ manual: true }).catch(() => {});
        if (!current()) return;
      }
      refreshedFavorites.current.clear();
      const continueId = continueWatchingIdRef.current;
      const refreshContinueOutsideTargets = async () => {
        if (continueId === null) return;
        const result = await fetchVideoDetail(continueId).catch(() => null);
        if (!current() || !result) return;
        videoLoadedAtRef.current.set(continueId, Date.now());
        setVideoCache((previous) => ({ ...previous, [continueId]: result }));
        queueSnapshotPatch({ videos: { [continueId]: result } });
      };
      if (tabRef.current === "history") {
        const targets = historyRef.current.slice(0, limitsRef.current.history).map((row) => row.id);
        const targetSet = new Set(targets);
        const failedList: number[] = [];
        let bufferedVideos: Record<number, Detail> = {};
        let bufferedCount = 0;
        let lastUiFlushAt = typeof performance !== "undefined" ? performance.now() : Date.now();
        const flushUiVideos = (urgent: boolean) => {
          if (bufferedCount === 0) return;
          const patch = bufferedVideos;
          bufferedVideos = {};
          bufferedCount = 0;
          lastUiFlushAt = typeof performance !== "undefined" ? performance.now() : Date.now();
          const apply = () => setVideoCache((previous) => ({ ...previous, ...patch }));
          if (urgent) apply();
          else startTransition(apply);
        };
        for (let offset = 0; offset < targets.length; offset += 6) {
          const batch = targets.slice(offset, offset + 6);
          const results = await Promise.allSettled(batch.map((id) => fetchVideoDetail(id)));
          if (!current()) return;
          const loaded: Record<number, Detail> = {};
          let hasUncached = false;
          results.forEach((result, index) => {
            const id = batch[index];
            if (result.status === "fulfilled" && result.value) {
              if (!viewVideoCacheRef.current[id]) hasUncached = true;
              loaded[id] = result.value;
              bufferedVideos[id] = result.value;
              bufferedCount += 1;
              videoLoadedAtRef.current.set(id, Date.now());
            } else if (!viewVideoCacheRef.current[id]) {
              failedList.push(id);
            }
          });
          if (Object.keys(loaded).length > 0) {
            queueSnapshotPatch({ videos: loaded });
            const now = typeof performance !== "undefined" ? performance.now() : Date.now();
            if (hasUncached) flushUiVideos(true);
            else if (bufferedCount >= HYDRATE_UI_BATCH_SIZE || now - lastUiFlushAt >= HYDRATE_UI_FLUSH_MS) flushUiVideos(false);
          }
        }
        flushUiVideos(true);
        if (continueId !== null && !targetSet.has(continueId)) {
          await refreshContinueOutsideTargets();
          flushCoalescedSnapshot(true);
          if (!current()) return;
        } else {
          flushCoalescedSnapshot(true);
        }
        setFailedIds(failedList);
        toast(tr("account.watchHistoryRefreshed"), "ok", FAVORITE_REFRESH_TOAST_TAG);
      } else if (showingPostsRef.current) {
        const targets = [...postFavsRef.current];
        const loaded: Record<number, Post> = {};
        const failedList: number[] = [];
        for (let offset = 0; offset < targets.length; offset += 6) {
          const batch = targets.slice(offset, offset + 6);
          const results = await Promise.allSettled(batch.map((id) => api.post(id)));
          if (!current()) return;
          results.forEach((result, index) => {
            const id = batch[index];
            if (result.status === "fulfilled" && result.value) loaded[id] = result.value;
            else if (!viewPostCacheRef.current[id]) failedList.push(id);
          });
        }
        setPostCache((previous) => ({ ...previous, ...loaded }));
        queueSnapshotPatch({ posts: loaded });
        await refreshContinueOutsideTargets();
        flushCoalescedSnapshot(true);
        if (!current()) return;
        setFailedIds(failedList);
        toast(tr("account.favoritesRefreshed"), "ok", FAVORITE_REFRESH_TOAST_TAG);
      } else {
        const targets = [...favsRef.current];
        const targetSet = new Set(targets);
        const visibleSlice = new Set(targets.slice(0, limitsRef.current.favVideo));
        let updatedShows = 0;
        let addedEpisodes = 0;
        const failedList: number[] = [];
        let bufferedVideos: Record<number, Detail> = {};
        let bufferedCount = 0;
        let lastUiFlushAt = typeof performance !== "undefined" ? performance.now() : Date.now();
        const flushUiVideos = (urgent: boolean) => {
          if (bufferedCount === 0) return;
          const patch = bufferedVideos;
          bufferedVideos = {};
          bufferedCount = 0;
          lastUiFlushAt = typeof performance !== "undefined" ? performance.now() : Date.now();
          const apply = () => setVideoCache((previous) => ({ ...previous, ...patch }));
          if (urgent) apply();
          else startTransition(apply);
        };
        for (let offset = 0; offset < targets.length; offset += 6) {
          const batch = targets.slice(offset, offset + 6);
          const results = await Promise.allSettled(batch.map((id) => fetchVideoDetail(id)));
          if (!current()) return;
          const loaded: Record<number, Detail> = {};
          let hasUncachedVisible = false;
          results.forEach((result, index) => {
            const id = batch[index];
            if (result.status === "fulfilled" && result.value) {
              if (!viewVideoCacheRef.current[id] && visibleSlice.has(id)) hasUncachedVisible = true;
              loaded[id] = result.value;
              bufferedVideos[id] = result.value;
              bufferedCount += 1;
              videoLoadedAtRef.current.set(id, Date.now());
              refreshedFavorites.current.add(id);
              const before = beforeCounts.get(id) ?? 0;
              const after = detailEpisodeCount(result.value);
              if (before > 0 && after > before) {
                updatedShows += 1;
                addedEpisodes += after - before;
              }
            } else if (!viewVideoCacheRef.current[id]) {
              failedList.push(id);
            }
          });
          if (Object.keys(loaded).length > 0) {
            queueSnapshotPatch({ videos: loaded });
            const now = typeof performance !== "undefined" ? performance.now() : Date.now();
            if (hasUncachedVisible) flushUiVideos(true);
            else if (bufferedCount >= HYDRATE_UI_BATCH_SIZE || now - lastUiFlushAt >= HYDRATE_UI_FLUSH_MS) flushUiVideos(false);
          }
        }
        flushUiVideos(true);
        if (continueId !== null && !targetSet.has(continueId)) {
          await refreshContinueOutsideTargets();
          flushCoalescedSnapshot(true);
          if (!current()) return;
        } else {
          flushCoalescedSnapshot(true);
        }
        setFailedIds(failedList);
        if (updatedShows > 0) {
          triggerHaptic("tap");
          toast(tr("account.favoriteSUpdatedNewEpisodeS", updatedShows, addedEpisodes), "ok", FAVORITE_REFRESH_TOAST_TAG);
        } else if (targets.length > 0) {
          toast(tr("account.favoritesRefreshedNoNewEpisodesYet"), "info", FAVORITE_REFRESH_TOAST_TAG);
        } else {
          toast(tr("account.favoritesRefreshed"), "ok", FAVORITE_REFRESH_TOAST_TAG);
        }
      }
    } finally {
      pullRefreshingRef.current = false;
      logPullRefresh({ phase: "end", tab: tabRef.current, counts: pullCounts, refreshingReset: !pullRefreshingRef.current, durationMs: Date.now() - pullStartAt });
      if (mounted.current) {
        setPullRefreshing(false);
        // 兜底收起：即便复位 effect 因批处理未触发，也在下一帧显式收起，确保指示器必隐藏。
        window.requestAnimationFrame(() => {
          if (mounted.current && !pullRefreshingRef.current && pullDistanceRef.current > 0) {
            applyPullVisualRef.current?.(0, true);
          }
        });
      }
    }
  };
  const refreshFavoritesRef = useRef(refreshFavoritesForUpdates);
  refreshFavoritesRef.current = refreshFavoritesForUpdates;

  const syncFilterMenuPosition = useCallback(() => {
    const trigger = filterButtonRef.current;
    const menu = filterMenuRef.current;
    if (!trigger || !menu) return;
    const triggerRect = trigger.getBoundingClientRect();
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    if (triggerRect.bottom < 0 || triggerRect.top > vh || triggerRect.right < 0 || triggerRect.left > vw) {
      setFilterMenuOpen(false);
      return;
    }
    const menuWidth = menu.offsetWidth || 196;
    const menuHeight = menu.scrollHeight || 280;
    const left = Math.max(FILTER_MENU_MARGIN, Math.min(triggerRect.right - menuWidth, vw - menuWidth - FILTER_MENU_MARGIN));
    const spaceBelow = vh - triggerRect.bottom - FILTER_MENU_GAP - FILTER_MENU_MARGIN;
    const spaceAbove = triggerRect.top - FILTER_MENU_GAP - FILTER_MENU_MARGIN;
    const openBelow = spaceBelow >= menuHeight || spaceBelow >= spaceAbove;
    const side: "bottom" | "top" = openBelow ? "bottom" : "top";
    const maxHeight = Math.max(120, Math.floor(openBelow ? spaceBelow : spaceAbove));
    const actualHeight = Math.min(menuHeight, maxHeight);
    const top = openBelow
      ? Math.max(FILTER_MENU_MARGIN, triggerRect.bottom + FILTER_MENU_GAP)
      : Math.max(FILTER_MENU_MARGIN, triggerRect.top - FILTER_MENU_GAP - actualHeight);
    setFilterMenuPlacement((prev) =>
      prev.ready && Math.abs(prev.top - top) < 0.5 && Math.abs(prev.left - left) < 0.5 && prev.maxHeight === maxHeight && prev.side === side
        ? prev
        : { top, left, maxHeight, side, ready: true },
    );
  }, []);

  useLayoutEffect(() => {
    if (!filterMenuOpen || isMobile) {
      setFilterMenuPlacement((prev) => (prev.ready ? { ...prev, ready: false } : prev));
      return;
    }
    syncFilterMenuPosition();
    let rafId = 0;
    const onScrollOrResize = () => {
      if (rafId) return;
      rafId = window.requestAnimationFrame(() => {
        rafId = 0;
        syncFilterMenuPosition();
      });
    };
    window.addEventListener("scroll", onScrollOrResize, { capture: true, passive: true });
    window.addEventListener("resize", onScrollOrResize, { passive: true });
    return () => {
      if (rafId) window.cancelAnimationFrame(rafId);
      window.removeEventListener("scroll", onScrollOrResize, true);
      window.removeEventListener("resize", onScrollOrResize);
    };
  }, [filterMenuOpen, syncFilterMenuPosition]);

  useEffect(() => {
    if (!filterMenuOpen || isMobile) return;
    const frame = requestAnimationFrame(() => {
      const menu = filterMenuRef.current;
      (menu?.querySelector<HTMLButtonElement>('[role="menuitemradio"][aria-checked="true"]')
        ?? menu?.querySelector<HTMLButtonElement>('[role="menuitemradio"]'))?.focus({ preventScroll: true });
    });
    return () => cancelAnimationFrame(frame);
  }, [filterMenuOpen]);

  useEffect(() => {
    if (!filterMenuOpen || isMobile) return;
    const closeOnOutsidePress = (event: PointerEvent) => {
      const target = event.target as Node;
      if (!filterWrapRef.current?.contains(target) && !filterMenuRef.current?.contains(target)) setFilterMenuOpen(false);
    };
    const isCovered = () => !filterWrapRef.current || Boolean(filterWrapRef.current.closest("[inert]"));
    const closeOnEscape = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.isComposing || isCovered()) return;
      event.preventDefault();
      event.stopImmediatePropagation();
      setFilterMenuOpen(false);
      filterButtonRef.current?.focus();
    };
    const removeBack = registerOverlayBack(() => {
      if (isCovered()) return false;
      setFilterMenuOpen(false);
      filterButtonRef.current?.focus();
      return true;
    });
    document.addEventListener("pointerdown", closeOnOutsidePress, true);
    document.addEventListener("keydown", closeOnEscape, true);
    return () => {
      removeBack();
      document.removeEventListener("pointerdown", closeOnOutsidePress, true);
      document.removeEventListener("keydown", closeOnEscape, true);
    };
  }, [filterMenuOpen]);

  useEffect(() => {
    setFilterMenuOpen(false);
  }, [tab, favKind, active]);

  useEffect(() => {
    if (!capabilities.posts && favKind === "post") setFavKind("video");
  }, [capabilities.posts, favKind]);

  const showingPosts = capabilities.posts && tab === "fav" && favKind === "post";
  /* 跨源全局汇总：读所有源桶 + 各自详情快照，主列表只渲染当前源，其余源在下方汇总区展示。 */
  const installedSources = useMemo(
    () => (sourceState && sourceState !== "unsupported" ? sourceState.sources : []),
    [sourceState],
  );
  const globalLib = useMemo(() => {
    if (!sourceReady) return null;
    try {
      return computeGlobalLibrary({
        buckets: exportSourceLibraries(),
        sources: installedSources,
        activeSourceId: activeSource?.id ?? null,
        userId: user?.id ?? null,
      });
    } catch {
      return null;
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sourceReady, exportSourceLibraries, installedSources, activeSource?.id, user?.id, accountGeneration(), accountScope, favs, postFavs, history, libTick]);
  const globalFavDisplay = (globalLib?.favTotal ?? favs.length) + (globalLib?.postFavTotal ?? postFavs.length);
  const globalHistoryDisplay = globalLib?.historyTotal ?? history.length;
  const openingGlobalRef = useRef(false);
  const openGlobalEntry = useCallback(async (entry: GlobalEntry) => {
    if (openingGlobalRef.current) return;
    openingGlobalRef.current = true;
    try {
      // 非 Android（iOS/共享）：保持原有跨源打开行为不变。
      if (!isAndroid) {
        if (entry.sourceId && entry.sourceId !== activeSource?.id) {
          await api.sourceActivate(entry.sourceId).catch(() => {});
          refreshSourceState();
        }
        if (entry.kind === "post") push({ kind: "post", id: entry.id });
        else push({ kind: "feed", videoIds: [entry.id], index: 0, title: entry.sourceName });
        return;
      }
      // 跨源观看历史：切源会使 ProfileContent 以 activeSource 为 key 重挂载并重置 Tab，
      // 故先写入待落“观看历史”意图，确保切源重挂载后、以及起播失败/返回时均停留在观看历史（严禁跳回“我的收藏”）。
      const willSwitch = Boolean(entry.sourceId && entry.sourceId !== activeSource?.id);
      if (entry.kind === "history" && willSwitch) setProfilePendingTab("history");
      // 构造目标页（post / 带续播上下文的历史 feed / 普通 fav feed）。
      let page: Parameters<typeof push>[0];
      if (entry.kind === "post") {
        page = { kind: "post", id: entry.id };
      } else if (entry.kind === "history") {
        const resume = resolveResumeTarget(entry.detail, entry.row);
        const sameSourceIds = (globalLib?.historyOthers ?? [])
          .filter((e) => e.sourceId === entry.sourceId && e.detail)
          .map((e) => e.id);
        const videoIds = sameSourceIds.includes(entry.id) ? sameSourceIds : [entry.id];
        const index = Math.max(0, videoIds.indexOf(entry.id));
        page = {
          kind: "feed",
          videoIds,
          index,
          title: tr("account.watchHistory"),
          startEp: resume.startEp,
          startTime: resume.startTime,
        };
      } else {
        page = { kind: "feed", videoIds: [entry.id], index: 0, title: entry.sourceName };
      }
      // 交给 store 顶层：已激活则直接 push；否则切源落地后由源变化 effect 原子跳栈。
      // （不再在将被卸载的 Profile 内 await+push，从根上消除抢栈竞态。）
      try {
        await activateSourceAndPush(entry.sourceId, page);
      } catch {
        clearProfilePendingTab();
        toast(tr("settings.couldNotConnectThisTime"), "info");
      }
    } finally {
      openingGlobalRef.current = false;
    }
  }, [activeSource?.id, refreshSourceState, push, activateSourceAndPush, toast, globalLib]);
  const refreshFavorites = tab === "fav" && !showingPosts;
  const selectionMode = managing || selectedIds.length > 0;

  const applyPullVisual = useCallback((height: number, animate: boolean) => {
    window.clearTimeout(pullSettleTimerRef.current);
    pullSettleTimerRef.current = 0;
    const clamped = Math.max(0, Math.round(height));
    const prev = pullDistanceRef.current;
    pullDistanceRef.current = clamped;
    const indicator = pullIndicatorRef.current;
    const content = pullContentRef.current;
    const reducedMotion = typeof window !== "undefined"
      && window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
    const shouldAnimate = animate && !reducedMotion && (prev > 0 || clamped > 0);
    if (indicator) {
      indicator.style.transition = shouldAnimate
        ? `transform ${PULL_SETTLE_MS}ms cubic-bezier(0.22, 1, 0.36, 1), opacity 160ms ease`
        : "none";
      if (clamped > 0) {
        const indicatorY = Math.round(clamped / 2 + PULL_REFRESHING_HEIGHT / 2);
        indicator.style.transform = `translate3d(0, ${indicatorY}px, 0)`;
        indicator.style.opacity = String(Math.min(1, clamped / 28));
      } else if (shouldAnimate) {
        indicator.style.transform = "translate3d(0, 0, 0)";
        indicator.style.opacity = "0";
      } else {
        indicator.style.transform = "";
        indicator.style.opacity = "";
        indicator.style.transition = "";
      }
    }
    if (content) {
      content.style.transition = shouldAnimate
        ? `transform ${PULL_SETTLE_MS}ms cubic-bezier(0.22, 1, 0.36, 1)`
        : "none";
      if (clamped > 0) {
        content.style.transform = `translate3d(0, ${clamped}px, 0)`;
      } else if (shouldAnimate) {
        content.style.transform = "translate3d(0, 0, 0)";
        pullSettleTimerRef.current = window.setTimeout(() => {
          pullSettleTimerRef.current = 0;
          if (pullDistanceRef.current !== 0) return;
          const target = pullContentRef.current;
          if (target) {
            target.style.transform = "";
            target.style.transition = "";
          }
          if (pullIndicatorRef.current) {
            pullIndicatorRef.current.style.transform = "";
            pullIndicatorRef.current.style.opacity = "";
            pullIndicatorRef.current.style.transition = "";
          }
        }, PULL_SETTLE_MS + 20);
      } else {
        content.style.transform = "";
        content.style.transition = "";
      }
    }
  }, []);

  const applyPullVisualRef = useRef(applyPullVisual);
  applyPullVisualRef.current = applyPullVisual;

  useEffect(() => () => window.clearTimeout(pullSettleTimerRef.current), []);

  useEffect(() => {
    if (!isMobile) return;
    if (pullRefreshing && active && !selectionMode) {
      applyPullVisual(PULL_REFRESHING_HEIGHT, true);
    } else if (!pullRefreshing && pullDistanceRef.current > 0) {
      applyPullVisual(0, true);
    }
  }, [pullRefreshing, active, selectionMode, applyPullVisual]);

  useEffect(() => {
    const scroller = scrollRef.current;
    if (!isMobile || !scroller || !active || selectionMode) {
      applyPullVisual(0, false);
      setPullStage("idle");
      return;
    }
    let tracking = false;
    let activePointerId: number | null = null;
    let startX = 0;
    let startY = 0;
    let currentPull = 0;
    let armedHaptic = false;
    let suppressClick = false;
    let suppressTimer = 0;
    let stage: "idle" | "pulling" | "ready" = "idle";
    let pointerWindowBound = false;
    let touchMoveBound = false;
    let pullRafId = 0;
    let pendingPull = 0;

    const cancelPullFrame = () => {
      if (pullRafId) {
        window.cancelAnimationFrame(pullRafId);
        pullRafId = 0;
      }
    };

    const schedulePullVisual = (height: number) => {
      pendingPull = height;
      if (pullRafId) return;
      pullRafId = window.requestAnimationFrame(() => {
        pullRafId = 0;
        applyPullVisual(pendingPull, false);
      });
    };

    const inRefreshRegion = (target: EventTarget | null) =>
      target instanceof Element
      && scroller.contains(target)
      && !target.closest("input, textarea, select, [role=menu], [role=dialog]");

    const setStage = (next: "idle" | "pulling" | "ready") => {
      if (stage === next) return;
      stage = next;
      setPullStage(next);
    };

    const unbindWindowPointer = () => {
      if (!pointerWindowBound) return;
      pointerWindowBound = false;
      window.removeEventListener("pointermove", onPointerMove);
      window.removeEventListener("pointerup", onPointerUp);
      window.removeEventListener("pointercancel", onPointerCancel);
    };

    const unbindTouchMove = () => {
      if (!touchMoveBound) return;
      touchMoveBound = false;
      scroller.removeEventListener("touchmove", onTouchMove);
      scroller.removeEventListener("touchend", onTouchEnd);
      scroller.removeEventListener("touchcancel", onTouchCancel);
    };

    const resetGesture = (animate = false) => {
      tracking = false;
      activePointerId = null;
      currentPull = 0;
      armedHaptic = false;
      cancelPullFrame();
      unbindWindowPointer();
      unbindTouchMove();
      applyPullVisual(0, animate);
      setStage("idle");
    };

    const updatePull = (dx: number, dy: number, threshold: number, event: Event) => {
      if (currentPull === 0) {
        if (dy <= 0 || Math.abs(dx) > Math.abs(dy)) {
          tracking = false;
          activePointerId = null;
          unbindWindowPointer();
          unbindTouchMove();
          return;
        }
      } else if (dy <= 0) {
        currentPull = 0;
        armedHaptic = false;
        cancelPullFrame();
        applyPullVisual(0, false);
        setStage("idle");
        return;
      }
      if (scroller.scrollTop > 1) {
        resetGesture(false);
        return;
      }
      if (dy > threshold && (currentPull > 0 || Math.abs(dy) >= Math.abs(dx) * 1.15)) {
        if (event.cancelable) event.preventDefault();
        currentPull = Math.min(
          PULL_MAX_HEIGHT,
          PULL_MAX_HEIGHT * (1 - Math.exp(-(dy - threshold) / PULL_DAMPING_DISTANCE)),
        );
        schedulePullVisual(currentPull);
        setStage(currentPull >= PULL_TRIGGER_HEIGHT ? "ready" : "pulling");
        if (currentPull >= PULL_TRIGGER_HEIGHT && !armedHaptic) {
          armedHaptic = true;
          triggerHaptic("tap");
        } else if (currentPull < PULL_TRIGGER_HEIGHT) {
          armedHaptic = false;
        }
      }
    };

    const finishGesture = (cancelled: boolean) => {
      if (!tracking) return;
      const engaged = currentPull > 0;
      const shouldRefresh = !cancelled && currentPull >= PULL_TRIGGER_HEIGHT && !pullRefreshingRef.current;
      tracking = false;
      activePointerId = null;
      currentPull = 0;
      armedHaptic = false;
      cancelPullFrame();
      unbindWindowPointer();
      unbindTouchMove();
      setStage("idle");
      if (engaged) {
        suppressClick = true;
        window.clearTimeout(suppressTimer);
        suppressTimer = window.setTimeout(() => { suppressClick = false; }, 160);
      }
      if (shouldRefresh) {
        applyPullVisual(PULL_REFRESHING_HEIGHT, true);
        void refreshFavoritesRef.current();
      } else {
        applyPullVisual(0, engaged);
      }
    };

    const clearClickSuppression = () => {
      window.clearTimeout(suppressTimer);
      suppressTimer = 0;
      suppressClick = false;
    };

    const onTouchStart = (event: TouchEvent) => {
      clearClickSuppression();
      if (pullRefreshingRef.current || event.touches.length !== 1 || scroller.scrollTop > 1 || !inRefreshRegion(event.target)) {
        if (currentPull > 0) resetGesture(true);
        else {
          tracking = false;
          unbindTouchMove();
        }
        return;
      }
      const touch = event.touches[0];
      tracking = true;
      activePointerId = null;
      startX = touch.clientX;
      startY = touch.clientY;
      currentPull = 0;
      armedHaptic = false;
      if (!touchMoveBound) {
        touchMoveBound = true;
        scroller.addEventListener("touchmove", onTouchMove, { passive: false });
        scroller.addEventListener("touchend", onTouchEnd, { passive: true });
        scroller.addEventListener("touchcancel", onTouchCancel, { passive: true });
      }
    };

    const onTouchMove = (event: TouchEvent) => {
      if (!tracking || activePointerId !== null) return;
      if (event.touches.length !== 1) {
        finishGesture(true);
        return;
      }
      const touch = event.touches[0];
      updatePull(touch.clientX - startX, touch.clientY - startY, 8, event);
    };

    const onTouchEnd = () => {
      if (activePointerId !== null) return;
      finishGesture(false);
    };

    const onTouchCancel = () => {
      if (activePointerId !== null) return;
      finishGesture(true);
    };

    const onPointerDown = (event: PointerEvent) => {
      clearClickSuppression();
      if (event.pointerType === "touch" || !event.isPrimary || event.button !== 0) return;
      if (pullRefreshingRef.current || scroller.scrollTop > 1 || !inRefreshRegion(event.target)) return;
      tracking = true;
      activePointerId = event.pointerId;
      startX = event.clientX;
      startY = event.clientY;
      currentPull = 0;
      armedHaptic = false;
      if (!pointerWindowBound) {
        pointerWindowBound = true;
        window.addEventListener("pointermove", onPointerMove, { passive: false });
        window.addEventListener("pointerup", onPointerUp);
        window.addEventListener("pointercancel", onPointerCancel);
      }
    };

    const onPointerMove = (event: PointerEvent) => {
      if (!tracking || activePointerId !== event.pointerId) return;
      updatePull(event.clientX - startX, event.clientY - startY, 12, event);
    };

    const onPointerUp = (event: PointerEvent) => {
      if (activePointerId !== event.pointerId) return;
      finishGesture(false);
    };

    const onPointerCancel = (event: PointerEvent) => {
      if (activePointerId !== event.pointerId) return;
      finishGesture(true);
    };

    const onClickCapture = (event: MouseEvent) => {
      if (!suppressClick) return;
      suppressClick = false;
      event.preventDefault();
      event.stopPropagation();
    };

    const onInterrupt = () => {
      if (tracking || currentPull > 0 || stage !== "idle") resetGesture(false);
    };
    const onVisibilityChange = () => {
      if (document.visibilityState !== "visible") onInterrupt();
    };

    scroller.addEventListener("touchstart", onTouchStart, { passive: true });
    scroller.addEventListener("pointerdown", onPointerDown);
    scroller.addEventListener("click", onClickCapture, true);
    window.addEventListener("blur", onInterrupt);
    document.addEventListener("visibilitychange", onVisibilityChange);
    return () => {
      cancelPullFrame();
      window.clearTimeout(suppressTimer);
      unbindWindowPointer();
      unbindTouchMove();
      scroller.removeEventListener("touchstart", onTouchStart);
      scroller.removeEventListener("pointerdown", onPointerDown);
      scroller.removeEventListener("click", onClickCapture, true);
      window.removeEventListener("blur", onInterrupt);
      document.removeEventListener("visibilitychange", onVisibilityChange);
    };
  }, [active, selectionMode, applyPullVisual]);
  const limitKey = tab === "history" ? "history" : showingPosts ? "favPost" : "favVideo";
  const historyById = useMemo(() => {
    const map = new Map<number, WatchProgress>();
    for (const row of history) {
      if (!map.has(row.id)) map.set(row.id, row);
    }
    return map;
  }, [history]);
  const favoriteWatchStateOf = (id: number, detail: Detail) =>
    favoriteWatchState(detail, historyById.get(id));
  const filteredFavIds = useMemo(
    () => (refreshFavorites
      ? filterFavoriteVideoIds(favs, viewVideoCache, favFilter, favSeriesFilter, favoriteWatchStateOf)
      : favs),
    [refreshFavorites, favs, viewVideoCache, favFilter, favSeriesFilter, historyById, favEpCounts],
  );
  const favoriteFilterData = useMemo(() => {
    const watchCounts = { all: 0, watching: 0, watched: 0 };
    const seriesCounts = { all: 0, ongoing: 0, finished: 0 };
    for (const id of favs) {
      const detail = viewVideoCache[id];
      if (!detail) continue;
      const watch = favoriteWatchStateOf(id, detail);
      const series: "ongoing" | "finished" = detail.is_finished ? "finished" : "ongoing";
      if (favSeriesFilter === "all" || series === favSeriesFilter) {
        watchCounts.all++;
        if (watch) watchCounts[watch]++;
      }
      if (favFilter === "all" || watch === favFilter) {
        seriesCounts.all++;
        seriesCounts[series]++;
      }
    }
    return { watchCounts, seriesCounts };
  }, [favs, viewVideoCache, historyById, favEpCounts, favFilter, favSeriesFilter]);
  const activeFavoriteFilterLabel = favFilter === "watching" ? tr("account.unwatched")
    : favFilter === "watched" ? tr("account.caughtUp") : "";
  const activeFavoriteFilterCount = favFilter === "watching" ? favoriteFilterData.watchCounts.watching
    : favFilter === "watched" ? favoriteFilterData.watchCounts.watched : 0;
  const activeSeriesFilterLabel = favSeriesFilter === "ongoing" ? tr("account.ongoing")
    : favSeriesFilter === "finished" ? tr("account.completed") : "";
  const activeSeriesFilterCount = favSeriesFilter === "ongoing" ? favoriteFilterData.seriesCounts.ongoing
    : favSeriesFilter === "finished" ? favoriteFilterData.seriesCounts.finished : 0;
  const activeFilterCount = (favFilter !== "all" ? 1 : 0) + (favSeriesFilter !== "all" ? 1 : 0);
  const activeFilterSummary = [
    favFilter !== "all" ? `${activeFavoriteFilterLabel} ${activeFavoriteFilterCount}` : "",
    favSeriesFilter !== "all" ? `${activeSeriesFilterLabel} ${activeSeriesFilterCount}` : "",
  ].filter(Boolean).join(" · ");
  const baseIds = useMemo(
    () => (tab === "history" ? history.map((h) => h.id) : showingPosts ? postFavs : filteredFavIds),
    [tab, history, showingPosts, postFavs, filteredFavIds],
  );
  const baseVisibleIds = useMemo(() => baseIds.slice(0, limits[limitKey]), [baseIds, limits, limitKey]);
  const deferredLocalQuery = useDeferredValue(localQuery);
  const normalizedLocalQuery = deferredLocalQuery.trim().toLowerCase();
  const localQueryTokens = useMemo(
    () => (normalizedLocalQuery ? normalizedLocalQuery.split(/\s+/).filter(Boolean) : []),
    [normalizedLocalQuery],
  );
  const hasLocalQuery = localQueryTokens.length > 0;
  const ids = useMemo(() => {
    if (!hasLocalQuery) return baseIds;
    return baseIds.filter((id) => {
      if (showingPosts) {
        const post = viewPostCache[id];
        if (!post) return false;
        const haystack = [post.title, post.author?.name, ...(post.tags ?? [])].filter(Boolean).join("\n").toLowerCase();
        return localQueryTokens.every((token) => haystack.includes(token));
      }
      const detail = viewVideoCache[id];
      if (!detail) return false;
      const haystack = [detail.title, detail.author?.name, ...(detail.tags ?? [])].filter(Boolean).join("\n").toLowerCase();
      return localQueryTokens.every((token) => haystack.includes(token));
    });
  }, [hasLocalQuery, baseIds, showingPosts, viewPostCache, viewVideoCache, localQueryTokens]);
  const unhydratedCount = useMemo(
    () => baseIds.reduce((count, id) => count + ((showingPosts ? viewPostCache[id] : viewVideoCache[id]) ? 0 : 1), 0),
    [baseIds, showingPosts, viewPostCache, viewVideoCache],
  );
  const visibleIds = useMemo(() => (hasLocalQuery ? ids : ids.slice(0, limits[limitKey])), [hasLocalQuery, ids, limits, limitKey]);
  const visibleSet = useMemo(() => new Set(visibleIds), [visibleIds]);
  // 跨源关键词匹配：其他源条目按标题/作者/标签命中当前筛选词（空词全显, 恢复原分组）。
  const matchesGlobalQuery = useCallback((e: GlobalEntry) => {
    if (!hasLocalQuery) return true;
    const src = (e.detail ?? e.post) as { title?: string; author?: { name?: string }; tags?: string[] } | undefined;
    if (!src) return false;
    const haystack = [src.title, src.author?.name, ...(src.tags ?? [])].filter(Boolean).join("\n").toLowerCase();
    return haystack.length > 0 && localQueryTokens.every((t) => haystack.includes(t));
  }, [hasLocalQuery, localQueryTokens]);
  const failedSet = useMemo(() => new Set(failedIds), [failedIds]);
  const selectedSet = useMemo(() => new Set(selectedIds), [selectedIds]);
  const curKey = useCallback((id: number) => `${snapshotSourceId ?? "cur"}:${id}`, [snapshotSourceId]);
  const libKind: "fav" | "post" | "history" = tab === "history" ? "history" : showingPosts ? "post" : "fav";
  const crossKeys = useMemo(() => {
    const others = showingPosts ? (globalLib?.postFavOthers ?? []) : tab === "history" ? (globalLib?.historyOthers ?? []) : (globalLib?.favOthers ?? []);
    return others.filter(matchesGlobalQuery).map((e) => e.key);
  }, [globalLib, tab, showingPosts, matchesGlobalQuery]);
  const selectableKeys = useMemo(() => [...ids.map(curKey), ...crossKeys], [ids, curKey, crossKeys]);
  const hasMore = !hasLocalQuery && visibleIds.length < ids.length;
  const videoCards = useMemo(
    () => (!showingPosts ? visibleIds.map(id => viewVideoCache[id]).filter((card): card is Detail => !!card) : []),
    [showingPosts, visibleIds, viewVideoCache],
  );
  const postCards = useMemo(
    () => (showingPosts ? visibleIds.map(id => viewPostCache[id]).filter((card): card is Post => !!card) : []),
    [showingPosts, visibleIds, viewPostCache],
  );
  const cardsCount = showingPosts ? postCards.length : videoCards.length;
  const failed = useMemo(() => failedIds.filter(id => visibleSet.has(id)), [failedIds, visibleSet]);
  // Hydrate visible cards + continueWatching first; pace remaining full-library
  // favorites in background batches unless a filter/menu requires immediate counts.
  const filterNeedsAllDetails = refreshFavorites;
  const filterUrgent = favFilter !== "all" || favSeriesFilter !== "all" || filterMenuOpen;
  urgentHydrateRef.current = filterUrgent;
  const hydrateIds = filterNeedsAllDetails ? favs : baseVisibleIds;
  const hydrateKey = hydrateIds.join(",");
  const filteringHydrating = filterNeedsAllDetails
    && (loading || (tailHydrating && filterUrgent))
    && favs.some(id => !viewVideoCache[id] && !failedSet.has(id));
  const filterFailedIds = useMemo(
    () => (filterNeedsAllDetails ? failedIds.filter(id => favSet.has(id)) : []),
    [filterNeedsAllDetails, failedIds, favSet],
  );
  const filterEmpty = filterNeedsAllDetails && (favFilter !== "all" || favSeriesFilter !== "all")
    && favs.length > 0 && !loading && !tailHydrating && !filterFailedIds.length && filteredFavIds.length === 0;
  const favoriteStateUnknown = tab === "fav" && !!user && accountFeatures.favorites && !accountSync.favoritesKnown && favs.length === 0 && postFavs.length === 0;
  const favoritesStillUnknown = tab === "fav" && !!user && accountFeatures.favorites && !accountSync.favoritesKnown;
  const favoriteSyncFailed = favoriteStateUnknown && !accountSync.busy;
  const syncingFavorites = favoriteStateUnknown && !favoriteSyncFailed;
  const localFilterEmpty = hasLocalQuery && baseIds.length > 0 && ids.length === 0;
  // 跨源是否命中(按当前筛选词过滤后): 有命中时主列表空态让位给其他视频源区块, 避免遮挡。
  const hasCrossHits = (showingPosts
    ? (globalLib?.postFavOthers.filter((e) => !!e.post) ?? [])
    : tab === "history"
      ? (globalLib?.historyOthers ?? [])
      : (globalLib?.favOthers ?? [])).filter(matchesGlobalQuery).length > 0;
  const hasActiveFavItems = (showingPosts ? postFavs.length > 0 : favs.length > 0)
    || (globalLib?.favOthers.length ?? 0) > 0 || (globalLib?.postFavOthers.length ?? 0) > 0;
  /* 最近一条未看完的观看记录：先读本地快照/内存缓存秒显，再对未覆盖在当前列表里的单条记录后台重验封面与标题。 */
  const continueWatching = useMemo(() => {
    if (!history.length) return null;
    let sorted = true;
    for (let i = 1; i < history.length; i++) {
      if (history[i].at > history[i - 1].at) {
        sorted = false;
        break;
      }
    }
    const ordered = sorted ? history : [...history].sort((a, b) => b.at - a.at);
    for (const row of ordered) {
      const unfinished = row.dur > 0
        ? row.t < row.dur - 10 && (row.t > 5 || row.ep > 1)
        : row.t > 5 || row.ep > 1;
      if (!unfinished) continue;
      const detail = viewVideoCache[row.id];
      if (detail && blockReason(detail.tags)) continue;
      const target = resolveResumeTarget(detail, row);
      const ep = target.startEp ?? row.ep;
      const t = target.startTime ?? (row.t >= 1 ? row.t : 0);
      const totalEps = detail ? detailEpisodeCount(detail) : 0;
      const showEp = ep > 1 || totalEps > 1;
      const progressText = showEp
        ? (t >= 1 ? tr("common.epWithValue", ep, fmtTime(t)) : tr("common.ep", ep))
        : fmtTime(t);
      const pct = row.dur > 0 ? Math.max(2, Math.min(100, Math.round((t / row.dur) * 100))) : null;
      return { row, detail, ep, t, progressText, pct };
    }
    return null;
  }, [history, viewVideoCache, blockReason]);
  const continueWatchingId = continueWatching?.row.id ?? null;
  continueWatchingIdRef.current = continueWatchingId;

  useEffect(() => {
    if (!active) {
      continueHydrateFailedRef.current.clear();
      return;
    }
    if (!sourceReady || continueWatchingId === null) return;
    const coveredByList = !showingPosts && hydrateIds.includes(continueWatchingId);
    if (coveredByList || videoCacheRef.current[continueWatchingId]) return;
    if (continueHydrateFailedRef.current.has(continueWatchingId)) return;
    let alive = true;
    const generation = accountGeneration();
    const netRev = networkRevision.current;
    void fetchVideoDetail(continueWatchingId)
      .then((detail) => {
        if (!alive || !mounted.current || accountGeneration() !== generation || networkRevision.current !== netRev || !detail) return;
        videoLoadedAtRef.current.set(continueWatchingId, Date.now());
        setVideoCache((previous) => ({ ...previous, [continueWatchingId]: detail }));
        queueSnapshotPatch({ videos: { [continueWatchingId]: detail } });
      })
      .catch(() => {
        if (alive) continueHydrateFailedRef.current.add(continueWatchingId);
      });
    return () => { alive = false; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [active, sourceReady, continueWatchingId, showingPosts, hydrateKey, reload]);

  useEffect(() => {
    wakeTailRef.current?.();
  }, [limits, limitKey, filterUrgent]);

  useEffect(() => {
    if (!favs.length || loading || tailHydrating || pullRefreshing) return;
    const toSeed: Record<number, number> = {};
    let seedCount = 0;
    for (const id of favs) {
      if (favEpCounts[id] !== undefined) continue;
      const detail = videoCache[id];
      if (!detail) continue;
      const latest = detailEpisodeCount(detail);
      if (latest <= 0) continue;
      const unwatched = unwatchedNewEpisodes(detail, historyById.get(id), undefined);
      toSeed[id] = Math.max(1, latest - unwatched);
      seedCount += 1;
    }
    if (seedCount > 0) seedFavoriteEpisodes(toSeed);
  }, [favs, videoCache, historyById, favEpCounts, seedFavoriteEpisodes, loading, tailHydrating, pullRefreshing]);

  useEffect(() => {
    // Keep validated favorite ids across tab switches; returning to Profile must
    // not revalidate every favorite. Pull-to-refresh clears this set explicitly.
    if (!active || !sourceReady) return;
    let alive = true;
    let cancelIdleWait: (() => void) | null = null;
    const waitIdleStep = () => new Promise<void>((resolve) => {
      if (!alive) { resolve(); return; }
      let done = false;
      let timerId: number | undefined;
      let idleId: number | undefined;
      const finish = () => {
        if (done) return;
        done = true;
        if (timerId !== undefined) window.clearTimeout(timerId);
        if (idleId !== undefined && typeof window.cancelIdleCallback === "function") {
          window.cancelIdleCallback(idleId);
        }
        if (wakeTailRef.current === finish) wakeTailRef.current = null;
        if (cancelIdleWait === finish) cancelIdleWait = null;
        resolve();
      };
      wakeTailRef.current = finish;
      cancelIdleWait = finish;
      if (typeof window.requestIdleCallback === "function") {
        idleId = window.requestIdleCallback(finish, { timeout: TAIL_HYDRATE_IDLE_DELAY_MS });
      } else {
        timerId = window.setTimeout(finish, TAIL_HYDRATE_IDLE_DELAY_MS);
      }
    });
    const targetIds = filterNeedsAllDetails ? favs : baseVisibleIds;
    const missing = showingPosts
      ? targetIds.filter(id => !postCacheRef.current[id])
      : targetIds.filter(id => !videoCacheRef.current[id] || (refreshFavorites && !refreshedFavorites.current.has(id)));
    const generation = accountGeneration();
    const netRev = networkRevision.current;
    const canCommit = () => mounted.current && accountGeneration() === generation && networkRevision.current === netRev;
    const initialLimit = limitsRef.current[limitKey];
    const visibleSlice = new Set(targetIds.slice(0, initialLimit));
    const continueId = continueWatchingIdRef.current;
    setFailedIds([]);
    if (!missing.length) {
      setLoading(false);
      setTailHydrating(false);
      return;
    }
    setLoading(true);
    setTailHydrating(false);
    if (showingPosts) {
      void (async () => {
        const failedList: number[] = [];
        let bufferedPosts: Record<number, Post> = {};
        let bufferedCount = 0;
        let lastUiFlushAt = typeof performance !== "undefined" ? performance.now() : Date.now();
        const flushUiPosts = (urgent: boolean) => {
          if (bufferedCount === 0) return;
          const patch = bufferedPosts;
          bufferedPosts = {};
          bufferedCount = 0;
          lastUiFlushAt = typeof performance !== "undefined" ? performance.now() : Date.now();
          const apply = () => setPostCache(previous => ({ ...previous, ...patch }));
          if (urgent) apply();
          else startTransition(apply);
        };
        for (let offset = 0; offset < missing.length; offset += 6) {
          const batch = missing.slice(offset, offset + 6);
          const results = await Promise.allSettled(batch.map(id => api.post(id)));
          if (!alive) {
            if (canCommit()) flushUiPosts(false);
            return;
          }
          const loaded: Record<number, Post> = {};
          let hasUncachedVisible = false;
          results.forEach((result, index) => {
            const id = batch[index];
            if (result.status === "fulfilled" && result.value) {
              if (!viewPostCacheRef.current[id] && visibleSlice.has(id)) hasUncachedVisible = true;
              loaded[id] = result.value;
              bufferedPosts[id] = result.value;
              bufferedCount += 1;
            } else if (!viewPostCacheRef.current[id]) failedList.push(id);
          });
          if (Object.keys(loaded).length > 0) {
            queueSnapshotPatch({ posts: loaded });
            const now = typeof performance !== "undefined" ? performance.now() : Date.now();
            if (hasUncachedVisible) flushUiPosts(true);
            else if (bufferedCount >= HYDRATE_UI_BATCH_SIZE || now - lastUiFlushAt >= HYDRATE_UI_FLUSH_MS) flushUiPosts(false);
          }
        }
        flushUiPosts(true);
        flushCoalescedSnapshot(true);
        setFailedIds(failedList);
        setLoading(false);
      })();
    } else {
      void (async () => {
        const failedList: number[] = [];
        let bufferedVideos: Record<number, Detail> = {};
        let bufferedCount = 0;
        let lastUiFlushAt = typeof performance !== "undefined" ? performance.now() : Date.now();
        const flushUiVideos = (urgent: boolean) => {
          if (bufferedCount === 0) return;
          const patch = bufferedVideos;
          bufferedVideos = {};
          bufferedCount = 0;
          lastUiFlushAt = typeof performance !== "undefined" ? performance.now() : Date.now();
          const apply = () => setVideoCache(previous => ({ ...previous, ...patch }));
          if (urgent) apply();
          else startTransition(apply);
        };
        // Prioritize currently visible cards (+ continueWatching) immediately; pace any offscreen
        // full-library tail gently when no filter is active to avoid main-thread storms.
        const priorityMissing: number[] = [];
        const tailMissing: number[] = [];
        const targetIndexById = new Map<number, number>();
        for (let i = 0; i < targetIds.length; i += 1) {
          targetIndexById.set(targetIds[i], i);
        }
        for (const id of missing) {
          if (visibleSlice.has(id) || (continueId !== null && id === continueId)) {
            priorityMissing.push(id);
          } else {
            tailMissing.push(id);
          }
        }
        const runVideoBatch = async (batch: number[], isBackgroundTail: boolean) => {
          const results = await Promise.allSettled(batch.map(id => fetchVideoDetail(id)));
          if (!alive) {
            if (canCommit()) flushUiVideos(false);
            return false;
          }
          const loaded: Record<number, Detail> = {};
          let hasUncachedVisible = false;
          const currentLimit = limitsRef.current[limitKey];
          results.forEach((result, index) => {
            const id = batch[index];
            if (result.status === "fulfilled" && result.value) {
              const idx = targetIndexById.get(id);
              const inCurrentWindow = idx !== undefined && idx < currentLimit;
              if (!viewVideoCacheRef.current[id] && (visibleSlice.has(id) || inCurrentWindow)) {
                hasUncachedVisible = true;
              }
              loaded[id] = result.value;
              bufferedVideos[id] = result.value;
              bufferedCount += 1;
              videoLoadedAtRef.current.set(id, Date.now());
              if (refreshFavorites) refreshedFavorites.current.add(id);
            } else if (!viewVideoCacheRef.current[id]) failedList.push(id);
          });
          if (Object.keys(loaded).length > 0) {
            const urgentNow = !isBackgroundTail || urgentHydrateRef.current;
            queueSnapshotPatch({ videos: loaded }, !urgentNow);
            const now = typeof performance !== "undefined" ? performance.now() : Date.now();
            const batchCap = urgentNow ? HYDRATE_UI_BATCH_SIZE : TAIL_HYDRATE_UI_BATCH_SIZE;
            const flushInterval = urgentNow ? HYDRATE_UI_FLUSH_MS : TAIL_HYDRATE_UI_FLUSH_MS;
            if (hasUncachedVisible) flushUiVideos(true);
            else if (bufferedCount >= batchCap || now - lastUiFlushAt >= flushInterval) flushUiVideos(false);
          }
          return true;
        };
        for (let offset = 0; offset < priorityMissing.length; offset += 6) {
          const ok = await runVideoBatch(priorityMissing.slice(offset, offset + 6), false);
          if (!ok) return;
        }
        if (tailMissing.length === 0) {
          flushUiVideos(true);
          flushCoalescedSnapshot(true);
          setFailedIds(failedList);
          setLoading(false);
          setTailHydrating(false);
          return;
        }
        flushUiVideos(true);
        if (!urgentHydrateRef.current) {
          flushCoalescedSnapshot(false, true);
          setLoading(false);
          setTailHydrating(true);
        }
        for (let offset = 0; offset < tailMissing.length; offset += 6) {
          const batch = tailMissing.slice(offset, offset + 6);
          const currentLimit = limitsRef.current[limitKey];
          const batchVisibleNow = batch.some(id => {
            const idx = targetIndexById.get(id);
            return idx !== undefined && idx < currentLimit;
          });
          if (!urgentHydrateRef.current && !batchVisibleNow) {
            await waitIdleStep();
            if (!alive) {
              if (canCommit()) flushUiVideos(false);
              return;
            }
          }
          const ok = await runVideoBatch(batch, true);
          if (!ok) return;
        }
        flushUiVideos(true);
        flushCoalescedSnapshot(true);
        setFailedIds(failedList);
        setLoading(false);
        setTailHydrating(false);
      })();
    }
    return () => {
      alive = false;
      cancelIdleWait?.();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [active, sourceReady, hydrateKey, tab, showingPosts, refreshFavorites, filterNeedsAllDetails, reload]);

  useEffect(() => {
    const sentinel = sentinelRef.current;
    const scroller = scrollRef.current;
    if (!active || !hasMore || loading || !cardsCount || !sentinel || !scroller) return;
    const observer = new IntersectionObserver(entries => {
      if (!entries[0]?.isIntersecting) return;
      observer.disconnect();
      setLimits(previous => ({ ...previous, [limitKey]: previous[limitKey] + initialBatch }));
    }, { root: scroller, rootMargin: "300px 0px" });
    observer.observe(sentinel);
    return () => observer.disconnect();
  }, [active, cardsCount, hasMore, initialBatch, limitKey, loading, visibleIds.length]);

  const confirmLogout = async () => {
    if (logoutPending.current) return;
    logoutPending.current = true;
    setLogoutBusy(true);
    setLogoutError("");
    try {
      await logout();
      if (mounted.current) setLogoutOpen(false);
    } catch (error) {
      if (mounted.current) setLogoutError(error instanceof Error ? error.message : tr("account.signOutFailedPleaseRetry"));
    } finally {
      logoutPending.current = false;
      if (mounted.current) setLogoutBusy(false);
    }
  };

  /* 长按进入多选时同步记下被按条目的 key：随后的松手 click 只消费、不反选，判据不依赖渲染时序
     也不依赖时长猜测。 */
  const pendingLongPressKeyRef = useRef<string | null>(null);
  const toggleSelection = useCallback((key: string) => {
    setSelectedIds(current => current.includes(key) ? current.filter(item => item !== key) : [...current, key]);
  }, []);
  const beginSelection = useCallback((key: string) => {
    // 长按进入多选的瞬间置位两道抑制：卡片实例内的消费标记会随重挂载丢失，这里在页面侧同步记下
    // 被按 key 并武装跨实例的待消费标记，保证停在多选态、不跳转播放页。
    armMediaLongPressClick();
    pendingLongPressKeyRef.current = key;
    setSelectedIds(current => current.includes(key) ? current : [...current, key]);
  }, []);
  const cardActionsRef = useRef({
    selectionMode,
    blockReason,
    viewPostCache,
    viewVideoCache,
    ids,
    tab,
    favEpCounts,
    historyById,
    ackFavoriteEpisodes,
    push,
  });
  cardActionsRef.current = {
    selectionMode,
    blockReason,
    viewPostCache,
    viewVideoCache,
    ids,
    tab,
    favEpCounts,
    historyById,
    ackFavoriteEpisodes,
    push,
  };
  const handleOpenPostCard = useCallback((id: number) => {
    const state = cardActionsRef.current;
    const key = curKey(id);
    // 长按后松手穿透的残留 click：只消费、不反选，也不跳转播放页；判据取同步状态位，不等渲染。
    if (hasMediaLongPressClick() && pendingLongPressKeyRef.current === key) {
      pendingLongPressKeyRef.current = null;
      return;
    }
    if (state.selectionMode) { toggleSelection(key); return; }
    // 退出多选态的瞬间（含移除后弹层即时消失）仍吞掉可能穿透到下方卡片的残留点击。
    if (Date.now() < suppressOpenUntilRef.current) return;
    const post = state.viewPostCache[id];
    const reason = post ? state.blockReason(post.tags) : null;
    if (reason) setBlockedPrompt({ id, kind: "post", reason, removableFav: true });
    else state.push({ kind: "post", id });
  }, [toggleSelection]);
  const handleOpenVideoCard = useCallback((id: number) => {
    const state = cardActionsRef.current;
    const key = curKey(id);
    if (hasMediaLongPressClick() && pendingLongPressKeyRef.current === key) {
      pendingLongPressKeyRef.current = null;
      return;
    }
    if (state.selectionMode) { toggleSelection(key); return; }
    if (Date.now() < suppressOpenUntilRef.current) return;
    const card = state.viewVideoCache[id];
    if (!card) return;
    const reason = state.blockReason(card.tags);
    if (reason) {
      setBlockedPrompt({ id, kind: "video", reason, removableFav: state.tab === "fav" });
      return;
    }
    const progress = state.historyById.get(id);
    const latestCount = detailEpisodeCount(card);
    const unwatchedNew = state.tab === "fav" ? unwatchedNewEpisodes(card, progress, state.favEpCounts[id]) : 0;
    if (state.tab === "fav" && unwatchedNew > 0 && latestCount > 0 && (progress?.ep ?? 0) < (state.favEpCounts[id] ?? latestCount)) {
      state.ackFavoriteEpisodes(id, latestCount);
    }
    const playableIds = state.ids.filter(itemId => {
      const cached = state.viewVideoCache[itemId];
      return !cached || !state.blockReason(cached.tags);
    });
    const targetIndex = Math.max(0, playableIds.indexOf(id));
    const resume = resolveResumeTarget(card, progress);
    state.push({
      kind: "feed",
      videoIds: playableIds,
      index: targetIndex,
      title: state.tab === "fav" ? tr("account.favorites") : tr("account.watchHistory"),
      startEp: resume.startEp,
      startTime: resume.startTime,
    });
  }, [toggleSelection]);
  const renderPostCard = useCallback((p: Post) => {
    const reason = blockReason(p.tags);
    const srcBadge: CornerBadge[] = activeSource?.name ? [{ label: activeSource.name, tone: "new" }] : [];
    return <MediaCard itemId={p.id} blockedReason={reason} title={p.title} cover={p.cover} coverFallbacks={p.cover_fallbacks} coverRole="post" coverCache coverCacheTab="favorites"
      subtitle={p.tags?.slice(0, 2).join(" · ") || tr("common.views", fmt(p.hot))}
      cornerBadges={srcBadge.length ? srcBadge : undefined}
      selectionMode={selectionMode} selected={selectedSet.has(curKey(p.id))} onLongPress={() => beginSelection(curKey(p.id))}
      onOpenId={handleOpenPostCard} />;
  }, [blockReason, selectionMode, selectedSet, beginSelection, handleOpenPostCard, curKey, activeSource?.name]);

  const renderGlobalCard = useCallback((entry: GlobalEntry) => {
    const badges: CornerBadge[] = [{ label: entry.sourceName, tone: "new" }];
    const openOrToggle = () => {
      if (hasMediaLongPressClick() && pendingLongPressKeyRef.current === entry.key) {
        pendingLongPressKeyRef.current = null;
        return;
      }
      if (selectionMode) { toggleSelection(entry.key); return; }
      if (Date.now() < suppressOpenUntilRef.current) return;
      void openGlobalEntry(entry);
    };
    if (entry.kind === "post") {
      const p = entry.post;
      if (!p) return null;
      return <MediaCard title={p.title} cover={p.cover} coverFallbacks={p.cover_fallbacks} coverRole="post" coverCache coverCacheTab="global"
        subtitle={p.tags?.slice(0, 2).join(" · ")} cornerBadges={badges}
        selectionMode={selectionMode} selected={selectedSet.has(entry.key)} onLongPress={() => beginSelection(entry.key)}
        onOpen={openOrToggle} />;
    }
    const d = entry.detail;
    // 快照缺失（如 LAN 同步行、旧数据）不再吞条目：渲染占位卡，点开即切源播放；
    // 徽标计数与列表口径保持一致（未知不是空）。
    if (!d) {
      return <MediaCard title={tr("account.videoIdFallback", entry.id)} cover="" coverCache coverCacheTab="global"
        progress={entry.kind === "history" && entry.row ? tr("feed.ep", entry.row.ep) : undefined}
        cornerBadges={badges}
        selectionMode={selectionMode} selected={selectedSet.has(entry.key)} onLongPress={() => beginSelection(entry.key)}
        onOpen={openOrToggle} />;
    }
    const latest = detailEpisodeCount(d);
    return <MediaCard title={d.title} cover={d.cover} coverFallbacks={d.cover_fallbacks} coverCache coverCacheTab="global" score={d.score}
      subtitle={d.tags?.slice(0, 2).join(" · ")}
      progress={entry.kind === "history" ? formatWatchProgress(entry.row, latest, d.is_finished) : undefined}
      cornerBadges={badges}
      selectionMode={selectionMode} selected={selectedSet.has(entry.key)} onLongPress={() => beginSelection(entry.key)}
      onOpen={openOrToggle} />;
  }, [openGlobalEntry, selectionMode, selectedSet, beginSelection, toggleSelection]);

  const renderVideoCard = useCallback((c: Detail) => {
    const progress = historyById.get(c.id);
    const reason = blockReason(c.tags);
    const latestCount = detailEpisodeCount(c);
    const unwatchedLeft = tab === "fav" ? unwatchedEpisodeCount(c, progress) : 0;
    const tagLine = c.tags?.slice(0, 2).join(" · ");
    const episodeTotal = latestCount || c.episode_count;
    const cardBadge = tab === "fav" && favFilter === "watching"
      ? tr("account.unwatchedEps", unwatchedLeft)
      : c.is_finished ? tr("account.allEps", episodeTotal) : tr("account.updatedToEp", episodeTotal);
    const srcBadge: CornerBadge[] = [];
    if (activeSource?.name) srcBadge.push({ label: activeSource.name, tone: "new" });
    if (cardBadge) srcBadge.push({ label: cardBadge, tone: tab === "fav" && favFilter === "watching" ? "update" : "new" });
    return <MediaCard itemId={c.id} blockedReason={reason} title={c.title} cover={c.cover} coverFallbacks={c.cover_fallbacks} coverCache coverCacheTab={tab === "fav" ? "favorites" : "history"} score={c.score}
      cornerBadges={srcBadge.length ? srcBadge : undefined}
      subtitle={tagLine}
      progress={formatWatchProgress(progress, latestCount, c.is_finished)}
      selectionMode={selectionMode} selected={selectedSet.has(curKey(c.id))} onLongPress={() => beginSelection(curKey(c.id))}
      onOpenId={handleOpenVideoCard} />;
  }, [historyById, blockReason, tab, favFilter, selectionMode, selectedSet, beginSelection, handleOpenVideoCard, curKey, activeSource?.name]);

  const handleProfileScroll = useCallback((e: UIEvent<HTMLDivElement>) => {
    const next = e.currentTarget.scrollTop > 4;
    if (scrolledRef.current !== next) {
      scrolledRef.current = next;
      setScrolled(next);
    }
  }, []);

  const exitSelectionMode = () => {
    suppressOpenUntilRef.current = Date.now() + SUPPRESS_OPEN_AFTER_SELECTION_MS;
    setManaging(false);
    setSelectedIds([]);
    setRemoveError("");
  };
  /* 多选态优先消费系统返回：先退出多选，不切 Tab、也不退出应用。 */
  const exitSelectionModeRef = useRef(exitSelectionMode);
  exitSelectionModeRef.current = exitSelectionMode;
  useEffect(() => (selectionMode
    ? registerOverlayBack(() => { exitSelectionModeRef.current(); return true; })
    : undefined), [selectionMode]);
  const toggleManaging = () => {
    if (selectionMode) {
      exitSelectionMode();
    } else {
      setFilterMenuOpen(false);
      setManaging(true);
    }
  };
  /* 重复点击已激活的「我的」底栏：保持当前子 Tab（收藏 / 观看历史 / 离线播放）不被强制切回收藏，
     仅回到顶部并清理临时态（多选 / 筛选 / 弹层）；从其他页切回时 pane keep-alive，选中态自然保留。 */
  useEffect(() => {
    const reset = () => {
      setFavKind("video");
      setFavFilter("all");
      setFavSeriesFilter("all");
      setFilterMenuOpen(false);
      setManaging(false);
      setSelectedIds([]);
      setLocalQuery("");
      setRemoveOpen(false);
      setRemoveError("");
      setClearHistoryOpen(false);
      setClearHistoryError("");
      setFailedIds([]);
      scrollRef.current?.scrollTo({ top: 0 });
    };
    window.addEventListener("hg:profile-reset", reset);
    return () => window.removeEventListener("hg:profile-reset", reset);
  }, []);
  const allSelected = selectableKeys.length > 0 && selectableKeys.every((k) => selectedSet.has(k));
  const selectAll = () => setSelectedIds([...selectableKeys]);
  const confirmRemoveSelected = async () => {
    if (removalPending.current || !selectedIds.length) return;
    const generation = accountGeneration();
    const revision = actionRevision.current;
    const current = () => mounted.current && accountGeneration() === generation && actionRevision.current === revision;
    removalPending.current = true;
    setRemoving(true); setRemoveError("");
    const keys = [...selectedIds];
    // 组合键 sourceId:id 拆分→按源分组：当前激活源走本地+远端删, 其余源走 B1 直删本地库桶(不切源/不重挂载/不动远端)。
    const activeSid = snapshotSourceId ?? "cur";
    const curTargets: number[] = [];
    const crossBySource = new Map<string, number[]>();
    for (const key of keys) {
      const sep = key.indexOf(":");
      if (sep < 0) continue;
      const sid = key.slice(0, sep);
      const id = Number(key.slice(sep + 1));
      if (!Number.isFinite(id)) continue;
      if (sid === activeSid) curTargets.push(id);
      else { const arr = crossBySource.get(sid); if (arr) arr.push(id); else crossBySource.set(sid, [id]); }
    }
    try {
      if (!current()) return;
      if (curTargets.length) {
        const targetSet = new Set(curTargets);
        if (tab === "history") {
          if (history.length > 0 && history.every((h) => targetSet.has(h.id))) await clearHistory();
          else await removeHistory(curTargets);
          if (!current()) return;
        } else {
          const failed: number[] = [];
          for (const id of curTargets) {
            if (!current()) return;
            try {
              await setCollected(showingPosts ? "post" : "video", id, false);
              if (!current()) return;
            } catch {
              if (!current()) return;
              failed.push(id);
            }
          }
          if (failed.length) {
            if (!current()) return;
            setSelectedIds(failed.map(curKey));
            throw new Error(failed.length === curTargets.length ? tr("account.removeFailedPleaseRetry") : tr("account.removedItemsFailedPleaseRetry", curTargets.length - failed.length, failed.length));
          }
        }
      }
      for (const [sid, idsByKind] of crossBySource) {
        if (!current()) return;
        removeSourceLibraryEntries(sid, libKind, idsByKind);
      }
      if (current()) {
        suppressOpenUntilRef.current = Date.now() + SUPPRESS_OPEN_AFTER_SELECTION_MS;
        setManaging(false);
        setSelectedIds([]);
        setRemoveOpen(false);
        setLibTick((t) => t + 1);
        toast(tab === "history" ? tr("account.deletedWatchHistoryItems", keys.length) : tr("account.removedItemsFromFavorites", keys.length), "info");
      }
    } catch (error) {
      if (current()) setRemoveError(error instanceof Error ? error.message : tr("account.removeFailedPleaseRetry"));
    } finally {
      removalPending.current = false;
      if (current()) setRemoving(false);
    }
  };
  const confirmClearHistory = async () => {
    if (clearHistoryPending.current || !history.length) return;
    const generation = accountGeneration();
    const revision = actionRevision.current;
    const current = () => mounted.current && accountGeneration() === generation && actionRevision.current === revision;
    clearHistoryPending.current = true;
    setClearingHistory(true);
    setClearHistoryError("");
    try {
      await clearHistory();
      if (current()) {
        setClearHistoryOpen(false);
        setManaging(false);
        setSelectedIds([]);
        setLocalQuery("");
        toast(tr("account.watchHistoryCleared"), "info");
      }
    } catch (error) {
      if (current()) setClearHistoryError(error instanceof Error ? error.message : tr("account.failedToClearPleaseTryAgain"));
    } finally {
      clearHistoryPending.current = false;
      if (current()) setClearingHistory(false);
    }
  };

  const compactDesktop = wide && !isMobile;
  const showFavKindBar = favs.length > 0 || (capabilities.posts && (postFavs.length > 0 || favKind === "post"));
  const filterPortalHost = !isMobile && filterMenuOpen
    ? (filterButtonRef.current?.closest<HTMLElement>(".ios-overlay") ?? getFullscreenElement() ?? document.body)
    : null;
  const filterMenuStyle: CSSProperties = {
    position: "fixed",
    zIndex: 280,
    right: "auto",
    top: filterMenuPlacement.top,
    left: filterMenuPlacement.left,
    maxHeight: filterMenuPlacement.maxHeight,
    overflowY: "auto",
    overscrollBehavior: "contain",
    visibility: filterMenuPlacement.ready ? "visible" : "hidden",
  };

  const segmentedTabs = (
    <SegmentedControl
      className={`${compactDesktop ? "" : "mt-4"} ${!isMobile ? "is-compact" : ""} shrink-0`.trim()}
      aria-label={tr("account.myLibrary")}
      activeIndex={tabIndex}
    >
      {([["fav", `${tr("account.favorites")} ${globalFavDisplay}`], ["history", `${tr("account.playHistory")} ${globalHistoryDisplay}`], ["offline", tr("account.offlinePlay")]] as const).map(([k, l]) => (
        <Button aria-pressed={tab === k} key={k} onClick={() => { setTab(k); setManaging(false); setSelectedIds([]); setLocalQuery(""); }} className="whitespace-nowrap">{l}</Button>
      ))}
    </SegmentedControl>
  );

  // 无图文能力时不渲染任何 kind 胶囊：避免孤立的“视频 X”纯数量胶囊(与上方“本机片库”统计重复)；有图文时才保留视频/图文切换。
  const favKindPills = capabilities.posts ? (
    <div className={`flex ${compactDesktop ? "items-center shrink-0" : "flex-wrap items-center min-w-0"} gap-2`} role="group" aria-label={tr("account.favoriteContentType")}>
      <Button aria-pressed={favKind === "video"} onClick={() => { setFavKind("video"); setManaging(false); setSelectedIds([]); setLocalQuery(""); }} className="ios-filter-pill gap-1.5">
        <span>{tr("common.video")}</span>
        <span data-favorite-short-total className="text-[12px] opacity-80 tabular-nums">{favoriteFilterData.seriesCounts.all}</span>
      </Button>
      <Button aria-pressed={favKind === "post"} onClick={() => { setFavKind("post"); setFavFilter("all"); setFavSeriesFilter("all"); setManaging(false); setSelectedIds([]); setLocalQuery(""); }} className="ios-filter-pill gap-1.5">
        <span>{tr("common.posts")}</span>
        {postFavs.length > 0 && <span className="text-[12px] opacity-80 tabular-nums">{postFavs.length}</span>}
      </Button>
    </div>
  ) : null;

  const filterControl = favKind === "video" && favs.length > 0 ? (
    <div ref={filterWrapRef} className="relative" role="group" aria-label={tr("account.favoriteFilters")}>
      <Button ref={filterButtonRef} data-favorite-filter-trigger
        aria-label={activeFilterCount ? `${tr("account.favoriteFilters")}: ${activeFilterSummary}` : tr("account.favoriteFilters")}
        aria-haspopup="menu" aria-expanded={filterMenuOpen} aria-controls={!isMobile && filterMenuOpen ? filterMenuId : undefined}
        aria-pressed={activeFilterCount > 0}
        className={`ios-filter-pill ${activeFilterCount === 0 ? "is-icon" : "is-labeled"}`}
        onClick={() => setFilterMenuOpen(current => !current)}>
        {activeFilterCount > 0 && (
          <span data-favorite-filter-summary className="ios-filter-active-label">{tr("account.filter")} {activeFilterCount}</span>
        )}
        <IFilter size={19} strokeWidth={1.8} />
      </Button>
      {!isMobile && filterMenuOpen && filterPortalHost && createPortal(
        <div
          ref={filterMenuRef}
          id={filterMenuId}
          data-side={filterMenuPlacement.side}
          style={filterMenuStyle}
          className="ios-filter-menu"
          role="menu"
          aria-label={tr("account.favoriteFilters")}
          onKeyDownCapture={event => {
            const entries = [...event.currentTarget.querySelectorAll<HTMLButtonElement>('[role="menuitemradio"]')];
            const index = entries.indexOf(document.activeElement as HTMLButtonElement);
            if (event.key === "Escape") {
              event.preventDefault(); event.stopPropagation(); setFilterMenuOpen(false);
              filterButtonRef.current?.focus();
            } else if (event.key === "Tab") {
              setFilterMenuOpen(false);
            } else if (["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)) {
              event.preventDefault(); event.stopPropagation();
              const next = event.key === "Home" ? 0 : event.key === "End" ? entries.length - 1
                : (index + (event.key === "ArrowDown" ? 1 : -1) + entries.length) % entries.length;
              entries[next]?.focus();
            }
          }}
        >
          <div className="ios-filter-menu-section">
            <span className="ios-filter-menu-title">{tr("account.watchStatus")}</span>
            <button type="button" data-favorite-watch-filter-option="all" role="menuitemradio" aria-checked={favFilter === "all"}
              className="ios-filter-menu-any"
              onClick={() => { setFavFilter("all"); setFailedIds([]); setSelectedIds([]); }}>
              {tr("account.any")} {favoriteFilterData.watchCounts.all}
            </button>
          </div>
          {([
            ["watching", tr("account.unwatched"), favoriteFilterData.watchCounts.watching],
            ["watched", tr("account.caughtUp"), favoriteFilterData.watchCounts.watched],
          ] as const).map(([key, label, count]) => (
            <Button key={`watch-${key}`} data-favorite-watch-filter-option={key} role="menuitemradio" aria-checked={favFilter === key}
              onClick={() => { setFavFilter(key); setFailedIds([]); setSelectedIds([]); }}>
              <span>{label}</span>
              <span className="ios-filter-menu-side">
                {favFilter === key && <ICheck size={13} strokeWidth={2.2} aria-hidden="true" />}
                <span className="ios-filter-menu-count">{count}</span>
              </span>
            </Button>
          ))}
          <div className="ios-filter-menu-section" style={{ borderTop: "1px solid var(--ios-edge)", marginTop: 4, paddingTop: 9 }}>
            <span className="ios-filter-menu-title">{tr("account.releaseStatus")}</span>
            <button type="button" data-favorite-series-filter-option="all" role="menuitemradio" aria-checked={favSeriesFilter === "all"}
              className="ios-filter-menu-any"
              onClick={() => { setFavSeriesFilter("all"); setSelectedIds([]); }}>
              {tr("account.any")} {favoriteFilterData.seriesCounts.all}
            </button>
          </div>
          {([
            ["ongoing", tr("account.ongoing"), favoriteFilterData.seriesCounts.ongoing],
            ["finished", tr("account.completed"), favoriteFilterData.seriesCounts.finished],
          ] as const).map(([key, label, count]) => (
            <Button key={`series-${key}`} data-favorite-series-filter-option={key} role="menuitemradio" aria-checked={favSeriesFilter === key}
              onClick={() => { setFavSeriesFilter(key); setSelectedIds([]); }}>
              <span>{label}</span>
              <span className="ios-filter-menu-side">
                {favSeriesFilter === key && <ICheck size={13} strokeWidth={2.2} aria-hidden="true" />}
                <span className="ios-filter-menu-count">{count}</span>
              </span>
            </Button>
          ))}
          <Button onClick={() => { setFilterMenuOpen(false); filterButtonRef.current?.focus(); }}
            className="ios-filter-menu-done">
            {tr("common.done")}
          </Button>
        </div>,
        filterPortalHost,
      )}
    </div>
  ) : null;

  const desktopRefreshButton = !isMobile && tab === "fav" && !favoriteStateUnknown ? (
    <Button
      data-favorite-refresh-button=""
      disabled={pullRefreshing}
      aria-busy={pullRefreshing}
      aria-label={tr("common.refresh")}
      title={tr("common.refresh")}
      onClick={() => void refreshFavoritesForUpdates()}
      className="ios-filter-pill is-toolbar-action gap-1.5 shrink-0"
    >
      {pullRefreshing ? <Loader className="w-3.5 h-3.5" /> : <IRefresh size={14} />}
      <span>{pullRefreshing ? tr("search.refreshing") : tr("common.refresh")}</span>
    </Button>
  ) : null;

  const manageButton = (
    <Button
      data-library-manage=""
      aria-pressed={selectionMode}
      onClick={toggleManaging}
      className="ios-filter-pill is-toolbar-action shrink-0"
    >
      {selectionMode ? tr("common.done") : tr("account.manage")}
    </Button>
  );

  return (
    <div className="ios-page absolute inset-0 bg-bg flex flex-col">
      <div className={`ios-page-heading ${isMobile ? "ios-profile-heading is-tab-heading" : "flex items-center gap-3"} shrink-0 ${scrolled ? "is-scrolled" : ""}`}>
        {isMobile ? (
          <>
            <ActiveSourcePill className="ios-profile-source-pill" />
            <div className="ios-profile-heading-actions">
              {isAndroid && (
                <span style={{ display: "inline-flex" }} {...uploadLongPress.bind}>
                  <Button onClick={() => { if (uploadLongPress.consumeSuppressedClick()) return; void doQuickUpload(); }} aria-label={tr("webdav.uploadNow")} title={tr("webdav.uploadNow")}
                    className="ios-icon-button ios-profile-heading-icon" disabled={webdavBusy}>
                    <IUpload size={18} strokeWidth={1.8} className={webdavBusy ? "animate-spin" : undefined} />
                  </Button>
                </span>
              )}
              <Button onClick={() => setScanOpen(true)} aria-label={tr("account.scanQr")}
                className="ios-icon-button ios-profile-heading-icon">
                <IScan size={18} strokeWidth={1.8} />
              </Button>
              <Button onClick={() => push({ kind: "settings" })} aria-label={tr("nav.settings")}
                className="ios-icon-button ios-profile-heading-icon">
                <ISettingsF size={18} />
              </Button>
            </div>
          </>
        ) : (
          <>
            <div className="flex items-baseline gap-2.5 min-w-0">
              <h1 className="ios-page-title text-on">{tr("nav.profile")}</h1>
              {compactDesktop && !user && (
                <span className="text-[13px] font-medium text-mut tabular-nums truncate">
                  {tr("common.favorites")} {globalFavDisplay} · {tr("account.watched")} {globalHistoryDisplay}
                </span>
              )}
            </div>
            {compactDesktop && !user && capabilities.account && (
              <Button onClick={() => setLoginOpen(true)}
                className="ml-auto inline-flex items-center gap-0.5 h-9 pl-3.5 pr-2.5 rounded-full bg-primary text-on-primary text-[13px] font-semibold shrink-0 pressable">
                {tr("account.signIn2")}<IChevR size={14} />
              </Button>
            )}
          </>
        )}
      </div>

      <div ref={scrollRef} {...tabSwipe} style={{ touchAction: "pan-y" }}
        onScroll={handleProfileScroll}
        className={`ios-page-body flex-1 scroll-y pt-2 ${isMobile ? "pb-24" : "pb-8"}`}>
        <div className="relative min-h-full flex flex-col">
        {isMobile && (
          <div
            ref={pullIndicatorRef}
            role={pullRefreshing || pullStage !== "idle" ? "status" : undefined}
            aria-hidden={!(pullRefreshing || pullStage !== "idle") || undefined}
            data-favorite-pull-indicator=""
            className="pointer-events-none absolute inset-x-0 opacity-0 flex items-center justify-center gap-2 text-[12px] text-mut overflow-hidden"
            style={{ height: PULL_REFRESHING_HEIGHT, top: -PULL_REFRESHING_HEIGHT }}
          >
            {pullRefreshing
              ? <Loader className="w-4 h-4" />
              : <IRefresh size={14} className={pullStage === "ready" ? "text-primary rotate-180 transition-transform duration-150" : "transition-transform duration-150"} />}
            <span>
              {pullRefreshing
                ? (tab === "fav" ? tr("account.checkingFavoritesForUpdates") : tr("account.refreshing"))
                : pullStage === "ready"
                  ? (tab === "fav" ? tr("account.releaseToCheckUpdates") : tr("account.releaseToRefresh"))
                  : (tab === "fav" ? tr("account.pullDownToCheckUpdates") : tr("account.pullDownToRefresh"))}
            </span>
          </div>
        )}
        <div ref={pullContentRef} className="min-h-full flex flex-1 flex-col">
        {/* 资料卡：已登录 / 未登录（桌面宽屏未登录不重复侧边栏大卡，改由页头紧凑展示） */}
        {user ? (
          compactDesktop ? (
            <Surface className="ios-account-card shrink-0 flex flex-wrap items-center gap-x-4 gap-y-2.5 !py-3 !px-4 a-rise">
              <div className="flex items-center gap-3 min-w-0">
                <Avatar size={44} name={user.nickname} hue={280} ring />
                <div className="min-w-0">
                  <div className="text-[15.5px] font-bold text-on truncate">{user.nickname}</div>
                  <div className="text-[12px] text-mut mt-0.5 flex flex-wrap items-center gap-x-1.5">
                    <span className="truncate max-w-full">@{user.username}</span>
                    <span className="whitespace-nowrap">· ID {user.id}</span>
                  </div>
                </div>
              </div>
              {(typeof user.counts?.like === "number" || accountFeatures.favorites || accountFeatures.profile || accountFeatures.following || typeof user.counts?.collect === "number" || typeof user.counts?.following === "number") && (
              <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-[13px] text-mut tabular-nums">
                {(typeof user.counts?.like === "number" || accountFeatures.favorites || accountFeatures.profile) && (
                  <span className="whitespace-nowrap">{tr("common.likes")}{" "}<b className="text-on font-semibold">{fmt(user.counts?.like)}</b></span>
                )}
                {(accountFeatures.favorites || typeof user.counts?.collect === "number") && (
                  <span className="whitespace-nowrap">{tr("common.favorites")}{" "}<b className="text-on font-semibold">{fmt(user.counts?.collect)}</b></span>
                )}
                {(accountFeatures.following || typeof user.counts?.following === "number") && (
                  <span className="whitespace-nowrap">{tr("account.following")}{" "}<b className="text-on font-semibold">{fmt(user.counts?.following)}</b></span>
                )}
              </div>
              )}
              <div className="ml-auto flex items-center gap-2 shrink-0">
                {capabilities.account && (
                  <>
                    {accountFeatures.following && (
                      <Button onClick={() => push({ kind: "following" })} className="ios-filter-pill gap-1.5">
                        <IHeart size={14} /><span>{tr("account.following3")}</span>
                      </Button>
                    )}
                    {accountFeatures.profile && (
                      <Button onClick={() => push({ kind: "user", id: user.id, name: user.nickname })} className="ios-filter-pill gap-1.5">
                        <IUser size={14} /><span>{tr("account.myProfile")}</span>
                      </Button>
                    )}
                  </>
                )}
                <Button onClick={() => { setLogoutError(""); setLogoutOpen(true); }}
                  className="ios-icon-button" aria-label={tr("account.signOut2")}>
                  <ILogout size={17} />
                </Button>
              </div>
            </Surface>
          ) : (
            <Surface className="ios-account-card shrink-0 flex flex-col gap-3 a-rise">
              <div className="flex items-center gap-3.5 min-w-0">
                <Avatar size={56} name={user.nickname} hue={280} ring />
                <div className="flex-1 min-w-0">
                  <div className="text-[16px] font-bold text-on truncate">{user.nickname}</div>
                  <div className="text-[12px] text-mut mt-0.5 flex flex-wrap items-center gap-x-1.5">
                    <span className="truncate max-w-full">@{user.username}</span>
                    <span className="whitespace-nowrap">· ID {user.id}</span>
                  </div>
                </div>
                <Button onClick={() => { setLogoutError(""); setLogoutOpen(true); }}
                  className="ios-icon-button" aria-label={tr("account.signOut2")}>
                  <ILogout size={17} />
                </Button>
              </div>
              {(typeof user.counts?.like === "number" || accountFeatures.favorites || accountFeatures.profile || accountFeatures.following || typeof user.counts?.collect === "number" || typeof user.counts?.following === "number") && (
              <div className="flex flex-wrap items-center gap-x-5 gap-y-1 text-[13px] text-mut tabular-nums">
                {(typeof user.counts?.like === "number" || accountFeatures.favorites || accountFeatures.profile) && (
                  <span className="whitespace-nowrap">{tr("common.likes")}{" "}<b className="text-on font-semibold">{fmt(user.counts?.like)}</b></span>
                )}
                {(accountFeatures.favorites || typeof user.counts?.collect === "number") && (
                  <span className="whitespace-nowrap">{tr("common.favorites")}{" "}<b className="text-on font-semibold">{fmt(user.counts?.collect)}</b></span>
                )}
                {(accountFeatures.following || typeof user.counts?.following === "number") && (
                  <span className="whitespace-nowrap">{tr("account.following")}{" "}<b className="text-on font-semibold">{fmt(user.counts?.following)}</b></span>
                )}
              </div>
              )}
            </Surface>
          )
        ) : null}

        {user && capabilities.account && accountSync.error && <div role="alert" className="mt-3 shrink-0 rounded-(--r-sm) bg-s3 px-3.5 py-3 text-[13px] flex flex-wrap items-center justify-between gap-2">
          <p className={`${accountSync.authError ? "text-on" : "text-danger"} break-words flex-1 min-w-[200px]`}>{accountSync.error}</p>
          <div className="flex items-center gap-2 shrink-0">
            {accountSync.authError && (
              <Button onClick={() => setLoginOpen(true)}
                className="inline-flex items-center min-h-9 px-3 rounded-full bg-primary text-on-primary text-[12px] font-semibold shrink-0">{tr("account.signInAgain")}</Button>
            )}
            <Button disabled={accountSync.busy} onClick={() => { void syncAccount({ manual: true }).catch(() => {}); }}
              className="inline-flex items-center min-h-9 -mx-2 px-2 text-primary font-semibold shrink-0">{accountSync.busy ? tr("account.retrying") : tr("account.retrySync")}</Button>
          </div>
        </div>}

        {/* 关注 / 我的主页（宽屏桌面已收进资料卡同排） */}
        {user && capabilities.account && !compactDesktop && (accountFeatures.following || accountFeatures.profile) && (
          <CollectionLinks className="ios-profile-links mt-4 shrink-0">
            {accountFeatures.following && (
              <CollectionLink icon={<IHeart size={18} />} title={tr("account.following3")}
                onClick={() => push({ kind: "following" })} />
            )}
            {accountFeatures.profile && (
              <CollectionLink icon={<IUser size={18} />} title={tr("account.myProfile")}
                onClick={() => push({ kind: "user", id: user.id, name: user.nickname })} />
            )}
          </CollectionLinks>
        )}

        {/* 我的内容 */}
        {compactDesktop ? (
          <div className={`${user ? "mt-3" : "mt-1"} shrink-0 flex flex-wrap items-center gap-2.5`}>
            {segmentedTabs}
            {tab === "fav" && !favoriteStateUnknown && showFavKindBar && favKindPills}
            <div className="ml-auto flex flex-wrap items-center gap-2">
              {((tab === "fav" && !favoriteStateUnknown && hasActiveFavItems) || (tab === "history" && globalHistoryDisplay > 0)) && (
                <LocalSearchInput
                  ref={localSearchRef}
                  value={localQuery}
                  onChange={setLocalQuery}
                  placeholder={tr("account.filterLoadedItemsPending")}
                  ariaLabel={tr("account.filterLoadedItems")}
                  clearLabel={tr("common.clearFilter")}
                  className="w-[220px] xl:w-[260px]"
                  data-library-search=""
                />
              )}
              {tab === "fav" && !favoriteStateUnknown && (
                <>
                  {showFavKindBar && filterControl}
                  {desktopRefreshButton}
                  {hasActiveFavItems && manageButton}
                </>
              )}
              {tab === "history" && globalHistoryDisplay > 0 && (
                <div className="flex items-center gap-1.5 shrink-0" role="toolbar" aria-label={tr("account.watchHistoryActions")}>
                  {manageButton}
                </div>
              )}
            </div>
          </div>
        ) : (
          <>
            {segmentedTabs}

            {tab === "fav" && !favoriteStateUnknown && hasActiveFavItems && (
              <div className="mt-2.5 shrink-0 flex flex-wrap items-center gap-2" role="toolbar" aria-label={tr("account.favoriteFilters")}>
                {showFavKindBar && favKindPills}
                <LocalSearchInput
                  ref={localSearchRef}
                  value={localQuery}
                  onChange={setLocalQuery}
                  placeholder={tr("account.filterLoadedItemsPending")}
                  ariaLabel={tr("account.filterLoadedItems")}
                  clearLabel={tr("common.clearFilter")}
                  className="flex-1 min-w-[180px]"
                  data-library-search=""
                />
                <div className="flex items-center gap-1.5 shrink-0">
                  {showFavKindBar && filterControl}
                  {desktopRefreshButton}
                  {hasActiveFavItems && manageButton}
                </div>
              </div>
            )}
            {tab === "history" && globalHistoryDisplay > 0 && (
              <div className="mt-2.5 shrink-0 flex flex-wrap items-center gap-2" role="toolbar" aria-label={tr("account.watchHistoryActions")}>
                <LocalSearchInput
                  ref={localSearchRef}
                  value={localQuery}
                  onChange={setLocalQuery}
                  placeholder={tr("account.filterLoadedItemsPending")}
                  ariaLabel={tr("account.filterLoadedItems")}
                  clearLabel={tr("common.clearFilter")}
                  className="flex-1 min-w-[180px]"
                  data-library-search=""
                />
                <div className="flex items-center gap-1.5 shrink-0">
                  {manageButton}
                </div>
              </div>
            )}
          </>
        )}
        {hasLocalQuery && (favoritesStillUnknown || unhydratedCount > 0) && (
          <span role="status" data-library-filter-note="" className="mt-1.5 shrink-0 block text-[12px] text-mut">
            {favoritesStillUnknown
              ? tr("account.favoritesAreStillSyncingFiltering")
              : tr("account.filteringLoadedItemsOnlyNotYet", unhydratedCount)}
          </span>
        )}
        {filteringHydrating && (
          <span role="status" className="mt-1 shrink-0 block text-[12px] text-mut">{tr("account.loadingFavorites")}</span>
        )}

        {selectionMode && <div role="region" aria-label={tr("common.batchManage")} className="sticky top-0 z-20 -mx-[var(--ios-page-inset)] mt-2 shrink-0 flex flex-wrap items-center gap-x-2 gap-y-2 border-b border-[var(--ios-edge)] bg-bg px-[var(--ios-page-inset)] py-2 text-[13px]">
          <span className="font-semibold text-on tabular-nums min-w-0">{tr("account.selected", selectedIds.length)}</span>
          <div className="ml-auto flex flex-wrap items-center justify-end gap-1.5 min-w-0">
            <Button disabled={allSelected || !selectableKeys.length} className="min-h-11 px-2 text-primary disabled:opacity-40" onClick={selectAll}>{tr("common.selectAll")}</Button>
            <Button className="min-h-11 px-2 text-primary" onClick={exitSelectionMode}>{tr("common.cancel")}</Button>
            <Button variant="danger" disabled={!selectedIds.length} className="min-h-11 rounded-(--r-ctl) px-3.5" onClick={() => { setRemoveError(""); setRemoveOpen(true); }}>{tr("common.remove")}</Button>
          </div>
        </div>}

        <div data-favorite-refresh-region className="mt-3 flex-1" aria-busy={loading || syncingFavorites}
          onClickCapture={event => {
            // 最外层兜底：长按后落在此区域内的穿透 click（含多选条插入使卡片换位后落到相邻卡片的那次）
            // 在捕获阶段直接消费掉，既不跳转播放页，也不会把刚选中的条目又被这次 click 取消。
            consumeMediaLongPressClick(event);
          }}>
          {tab === "offline" ? (
            <OfflinePanel />
          ) : favoriteSyncFailed ? (
            <Empty icon={<IStar size={24} />} title={tr("account.favoriteStatusUnknown")}
              sub={accountSync.authError ? tr("account.sessionExpiredSignInAgainTo") : tr("account.accountSyncIncompleteUnableToConfirm")}
              action={accountSync.authError ? tr("account.signInAgain") : tr("common.retry")}
              onAction={() => { if (accountSync.authError) setLoginOpen(true); else void syncAccount({ manual: true }).catch(() => {}); }} />
          ) : syncingFavorites ? (
            <FavoriteSyncState wide={wide} />
          ) : loading && !cardsCount && !localFilterEmpty && !hasCrossHits ? (
            <PosterGridSkeleton count={isMobile ? 6 : 10} wide={wide} />
          ) : showingPosts && postCards.length ? (
            <VirtualMediaGrid
              items={postCards}
              wide={wide}
              scopeKey={`profile-posts:${tab}:${deferredLocalQuery}`}
              getKey={getMediaItemKey}
              renderItem={renderPostCard}
            />
          ) : !showingPosts && videoCards.length ? (
            <VirtualMediaGrid
              items={videoCards}
              wide={wide}
              scopeKey={`profile-videos:${tab}:${favFilter}:${favSeriesFilter}:${deferredLocalQuery}`}
              getKey={getMediaItemKey}
              renderItem={renderVideoCard}
            />
          ) : localFilterEmpty && !hasCrossHits ? (
            <Empty
              icon={<ISearch size={24} />}
              title={tr("account.noMatchingItemsFound")}
              sub={favoritesStillUnknown
                ? tr("account.favoritesAreStillSyncingSearching")
                : unhydratedCount > 0
                  ? tr("account.searchingLoadedItemsOnlyNotYet", unhydratedCount)
                  : tr("account.tryAnotherKeywordOrClearThe")}
              action={tr("common.clearFilter")}
              onAction={() => { setLocalQuery(""); localSearchRef.current?.focus(); }}
            />
          ) : filterFailedIds.length ? (
            <Empty icon={<IStar size={24} />} title={tr("account.failedToLoadFavorites")}
              sub={tr("account.someFavoritesFailedToLoadFiltered")} action={tr("common.retry")} onAction={() => setReload(n => n + 1)} />
          ) : filterEmpty && !hasCrossHits ? (
            <Empty icon={<IStar size={24} />}
              title={favFilter === "watching" ? tr("account.noUnwatchedFavorites")
                : favFilter === "watched" ? tr("account.noCaughtUpFavorites")
                  : favSeriesFilter === "finished" ? tr("account.noCompletedFavorites") : tr("account.noOngoingFavorites")}
              sub={tr("account.noFavoritesMatchTheCurrentFilters")}
              action={tr("account.showAllFavorites")} onAction={() => { setFavFilter("all"); setFavSeriesFilter("all"); setLocalQuery(""); }} />
          ) : failed.length ? (
            <Empty icon={tab === "fav" ? <IStar size={24} /> : <IClock size={24} />}
              title={tab === "fav" ? tr("account.failedToLoadFavorites") : tr("account.failedToLoadWatchHistory")}
              sub={tr("account.yourRecordsAreSafeRetryTo")} action={tr("common.retry")} onAction={() => setReload(n => n + 1)} />
          ) : hasCrossHits ? null : showingPosts ? (
            <Empty icon={<IStar size={24} />} title={tr("account.noFavoritePostsYet")}
              sub={tr("account.bookmarkPostsOnThePostsPage")}
              action={tr("account.browsePosts")} onAction={() => push({ kind: "posts" })} />
          ) : (
            <Empty icon={tab === "fav" ? <IStar size={24} /> : <IClock size={24} />}
              title={tab === "fav" ? tr("account.noFavoritesYet") : tr("account.noWatchHistoryYet")}
              sub={tab === "fav" ? tr("account.bookmarkVideosOnThePlayerPage") : tr("account.videosYouWatchWillAppearHere")}
              action={capabilities.catalog.rankings || capabilities.home || capabilities.search || capabilities.catalog.categories ? tr("account.explore") : undefined}
              onAction={capabilities.catalog.rankings ? () => push({ kind: "ranks" })
                : capabilities.home ? () => setAppTab("home")
                : capabilities.search ? () => push({ kind: "search" })
                : capabilities.catalog.categories ? () => setAppTab("category")
                : undefined} />
          )}
          {tab !== "offline" && (() => {
            const items = (showingPosts
              ? (globalLib?.postFavOthers.filter((e) => !!e.post) ?? [])
              : tab === "history"
                ? (globalLib?.historyOthers ?? [])
                : (globalLib?.favOthers ?? [])).filter(matchesGlobalQuery);
            if (!items.length) return null;
            return (
              <div className="mt-5">
                <div className="mb-2 flex items-center gap-1.5 text-[13px] font-semibold text-mut">
                  {tab === "history" ? <IClock size={14} /> : <IStar size={14} />}
                  <span>{tr("account.otherSourcesTitle")}</span>
                  <span className="tabular-nums opacity-70">{items.length}</span>
                </div>
                <VirtualMediaGrid items={items} wide={wide} scopeKey={`profile-global:${tab}:${favKind}:${items.length}`} getKey={(e: GlobalEntry) => e.key} renderItem={renderGlobalCard} />
              </div>
            );
          })()}
          {cardsCount > 0 && (filterFailedIds.length > 0 || failed.length > 0) && <div role="status" className="mt-3 flex flex-wrap items-center gap-2 text-[13px] text-mut">
            <span>{filterFailedIds.length > 0
              ? favFilter === "all"
                ? tr("account.favoriteDetailsFailedToLoadCategory", filterFailedIds.length)
                : tr("account.favoritesFailedToLoadFilteredResults", filterFailedIds.length)
              : tr("account.itemsFailedToLoadLoadedItems", failed.length)}</span>
            <Button disabled={loading} onClick={() => setReload(n => n + 1)} className="px-3 text-primary">{tr("account.retryFailedItems")}</Button>
          </div>}
          {cardsCount > 0 && loading && <div className="flex justify-center py-3"><Loader label={tr("account.loadMoreContent")} /></div>}
          {hasMore && <div ref={sentinelRef} className="h-4" aria-hidden="true" />}
        </div>

        </div>
        </div>
      </div>
      <ScrollEdgeButtons target={scrollRef} inset="tab" active={active && !filterMenuOpen && !removeOpen && !clearHistoryOpen && !logoutOpen && !scanOpen && !blockedPrompt} />
      {isMobile && (
        <Sheet open={filterMenuOpen && tab === "fav" && !favoriteStateUnknown && favKind === "video" && favs.length > 0} onClose={() => setFilterMenuOpen(false)} label={tr("account.favoriteFilters")}>
          <div className="px-4 pt-2 pb-5" role="menu" aria-label={tr("account.favoriteFilters")} onKeyDownCapture={event => {
            const entries = [...event.currentTarget.querySelectorAll<HTMLButtonElement>('[role="menuitemradio"]')];
            const index = entries.indexOf(document.activeElement as HTMLButtonElement);
            if (["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)) {
              event.preventDefault(); event.stopPropagation();
              const next = event.key === "Home" ? 0 : event.key === "End" ? entries.length - 1
                : (index + (event.key === "ArrowDown" ? 1 : -1) + entries.length) % entries.length;
              entries[next]?.focus();
            }
          }}>
            <div className="flex items-center justify-between gap-2 pb-3 mb-2 border-b border-[var(--ios-edge)]">
              <h2 className="text-[16px] font-bold text-on">{tr("account.favoriteFilters")}</h2>
            </div>
            <div className="flex items-center justify-between gap-3 py-1">
              <span className="text-[12.5px] font-semibold text-mut">{tr("account.watchStatus")}</span>
              <Button type="button" data-favorite-watch-filter-option="all" role="menuitemradio" aria-checked={favFilter === "all"}
                data-autofocus={favFilter === "all" || undefined}
                style={{ minHeight: 44 }}
                className={`min-h-11 px-3.5 rounded-full text-[13px] tabular-nums ${favFilter === "all" ? "bg-pc text-on-pc font-bold" : "bg-s3 text-mut font-semibold"}`}
                onClick={() => { setFavFilter("all"); setFailedIds([]); setSelectedIds([]); }}>
                {tr("account.any")} {favoriteFilterData.watchCounts.all}
              </Button>
            </div>
            <div className="mt-1 flex flex-col gap-1">
              {([
                ["watching", tr("account.unwatched"), favoriteFilterData.watchCounts.watching],
                ["watched", tr("account.caughtUp"), favoriteFilterData.watchCounts.watched],
              ] as const).map(([key, label, count]) => (
                <Button key={`sheet-watch-${key}`} data-favorite-watch-filter-option={key} role="menuitemradio" aria-checked={favFilter === key}
                  data-autofocus={favFilter === key || undefined}
                  style={{ minHeight: 44 }}
                  className={`w-full min-h-11 px-3 rounded-[12px] flex items-center justify-between gap-3 text-[14px] ${favFilter === key ? "bg-pc text-on-pc font-bold" : "bg-transparent text-on font-semibold"}`}
                  onClick={() => { setFavFilter(key); setFailedIds([]); setSelectedIds([]); }}>
                  <span>{label}</span>
                  <span className={`inline-flex items-center gap-1.5 tabular-nums text-[13px] ${favFilter === key ? "text-current" : "text-mut"}`}>
                    {favFilter === key && <ICheck size={14} strokeWidth={2.2} aria-hidden="true" />}
                    <span>{count}</span>
                  </span>
                </Button>
              ))}
            </div>
            <div className="flex items-center justify-between gap-3 mt-3 pt-3 pb-1 border-t border-[var(--ios-edge)]">
              <span className="text-[12.5px] font-semibold text-mut">{tr("account.releaseStatus")}</span>
              <Button type="button" data-favorite-series-filter-option="all" role="menuitemradio" aria-checked={favSeriesFilter === "all"}
                style={{ minHeight: 44 }}
                className={`min-h-11 px-3.5 rounded-full text-[13px] tabular-nums ${favSeriesFilter === "all" ? "bg-pc text-on-pc font-bold" : "bg-s3 text-mut font-semibold"}`}
                onClick={() => { setFavSeriesFilter("all"); setSelectedIds([]); }}>
                {tr("account.any")} {favoriteFilterData.seriesCounts.all}
              </Button>
            </div>
            <div className="mt-1 flex flex-col gap-1">
              {([
                ["ongoing", tr("account.ongoing"), favoriteFilterData.seriesCounts.ongoing],
                ["finished", tr("account.completed"), favoriteFilterData.seriesCounts.finished],
              ] as const).map(([key, label, count]) => (
                <Button key={`sheet-series-${key}`} data-favorite-series-filter-option={key} role="menuitemradio" aria-checked={favSeriesFilter === key}
                  style={{ minHeight: 44 }}
                  className={`w-full min-h-11 px-3 rounded-[12px] flex items-center justify-between gap-3 text-[14px] ${favSeriesFilter === key ? "bg-pc text-on-pc font-bold" : "bg-transparent text-on font-semibold"}`}
                  onClick={() => { setFavSeriesFilter(key); setSelectedIds([]); }}>
                  <span>{label}</span>
                  <span className={`inline-flex items-center gap-1.5 tabular-nums text-[13px] ${favSeriesFilter === key ? "text-current" : "text-mut"}`}>
                    {favSeriesFilter === key && <ICheck size={14} strokeWidth={2.2} aria-hidden="true" />}
                    <span>{count}</span>
                  </span>
                </Button>
              ))}
            </div>
            <Button variant="primary" style={{ minHeight: 44 }} onClick={() => setFilterMenuOpen(false)}
              className="mt-4 w-full min-h-11 rounded-(--r-ctl) px-4 text-[14px] font-semibold">
              {tr("common.done")}
            </Button>
          </div>
        </Sheet>
      )}
      <ConfirmDialog
        open={clearHistoryOpen}
        onClose={() => { if (!clearHistoryPending.current) setClearHistoryOpen(false); }}
        title={tr("account.clearWatchHistory")}
        body={
          <p className="text-[14px] text-mut">
            {tr("account.clearAllWatchHistoryEntriesFavorites", history.length)}
            {user && accountFeatures.history ? tr("account.bothCloudDataAndLocalCache") : tr("account.thisActionOnlyModifiesLocalRecords")}
          </p>
        }
        confirmLabel={clearingHistory ? tr("account.clearing") : tr("common.clearAll")}
        busy={clearingHistory}
        error={clearHistoryError}
        onConfirm={confirmClearHistory}
      />
      <ConfirmDialog
        open={removeOpen}
        onClose={() => { if (!removalPending.current) setRemoveOpen(false); }}
        title={tab === "history" ? tr("account.deleteSelectedWatchHistory") : tr("account.unfavoriteSelectedItems")}
        label={tr("account.batchRemove")}
        body={
          <p className="text-[14px] text-mut">
            {tab === "history"
              ? tr("account.deleteSelectedWatchHistoryItems", selectedIds.length)
              : tr("account.removeSelectedItemsFromFavoritesWatch", selectedIds.length)}
            {user && (tab === "history" ? accountFeatures.history : accountFeatures.favorites) ? tr("account.bothCloudDataAndLocalCache") : tr("account.thisActionOnlyModifiesLocalRecords")}
          </p>
        }
        confirmLabel={removing ? tr("account.removing") : tr("common.remove2")}
        busy={removing}
        error={removeError}
        onConfirm={confirmRemoveSelected}
      />
      <Modal open={!!blockedPrompt} onClose={() => { if (!removingBlocked) setBlockedPrompt(null); }} label={tr("account.contentBlocked")}>
        {blockedPrompt && (
          <div className="p-5">
            <h2 className="text-[18px] font-bold">{tr("account.contentMatchedBlockingRule")}</h2>
            <p className="mt-2 text-[14px] text-mut break-words">{tr("account.youCanAdjustBlockedTagsIn", blockedPrompt.reason, blockedPrompt.removableFav ? tr("account.orRemoveThisItemFromFavorites") : "")}</p>
            <div className="mt-4 flex flex-wrap gap-2.5">
              <Button variant="secondary" disabled={removingBlocked} onClick={() => setBlockedPrompt(null)} className="flex-1">{tr("common.close")}</Button>
              {blockedPrompt.removableFav && (
                <Button variant="danger" disabled={removingBlocked} onClick={() => {
                  setRemovingBlocked(true);
                  void setCollected(blockedPrompt.kind, blockedPrompt.id, false)
                    .then(() => { if (mounted.current) { setBlockedPrompt(null); toast(tr("common.removedFromFavorites"), "info"); } })
                    .catch(e => { if (mounted.current) toast(e instanceof Error ? e.message : tr("account.actionFailed"), "info"); })
                    .finally(() => { if (mounted.current) setRemovingBlocked(false); });
                }} className="flex-1 rounded-(--r-ctl) px-3">
                  {removingBlocked ? tr("account.processing") : tr("account.unfavorite")}
                </Button>
              )}
              <Button variant="primary" disabled={removingBlocked} onClick={() => {
                setBlockedPrompt(null);
                push({ kind: "settings", section: "content" });
              }} className="w-full rounded-(--r-ctl) min-h-11 px-4 font-semibold">{tr("common.manageBlockedTags")}</Button>
            </div>
          </div>
        )}
      </Modal>
      <ConfirmDialog
        open={logoutOpen}
        onClose={() => { if (!logoutPending.current) setLogoutOpen(false); }}
        title={tr("account.signOut2")}
        body={<p className="text-[14px] text-mut">{tr("account.signOutOfCurrentAccountAccount")}</p>}
        confirmLabel={logoutBusy ? tr("account.signingOut") : tr("account.signOut")}
        busy={logoutBusy}
        error={logoutError}
        onConfirm={confirmLogout}
      />
      {isMobile && scanOpen && (
        <Suspense fallback={null}>
          <TvQrSyncModal
            open={scanOpen}
            initialView="scan"
            onClose={() => setScanOpen(false)}
            onLanTarget={(raw) => {
              setScanOpen(false);
              window.dispatchEvent(new CustomEvent("hg:open-lan-interconnect", { detail: { initialTarget: raw } }));
            }}
          />
        </Suspense>
      )}
    </div>
  );
}

function FavoriteSyncState({ wide }: { wide: boolean }) {
  return <>
    <div role="status" aria-live="polite" aria-label={tr("account.syncingFavorites")}
      className="mb-4 flex items-center justify-center gap-2.5 text-[13px] text-mut">
      <span aria-hidden="true" className="ios-loader w-5 h-5" />
      <span>{tr("account.syncingFavoritesPending")}</span>
    </div>
    <PosterGridSkeleton count={isMobile ? 4 : 10} wide={wide} />
  </>;
}
