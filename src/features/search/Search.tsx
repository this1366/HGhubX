import { Button, Form, Input, SegmentedControl, Surface } from "../../shared/ui/ios/controls";
import { buildCardOpenPage } from "../../shared/model/cardOpen";
import { Loader } from "../../shared/ui/ios/effects";
import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { api, fmt, isMobile } from "../../shared/api/api";
import { isSiteAccessError } from "../../shared/api/errorFormat";
import type { HotSearchVideo, Post, RankItem, VideoCard } from "../../shared/api/types";
import { useAccountScope, useNavigationActions, useNavigationStack, useSearchHistory, useSourceState } from "../../shared/model/store";
import { useContentPreferences } from "../../shared/model/contentPreferences";
import { useAutoLoadMore } from "../../shared/lib/useAutoLoadMore";
import { MediaCard, Masonry, RankRow, VirtualMediaGrid, type RankRowItem } from "../../shared/ui/cards";
import { FilteredContent } from "../../shared/ui/FilteredContent";
import { Empty, PosterGridSkeleton } from "../../shared/ui/ui";
import { ErrorRecoveryActions } from "../../shared/ui/ErrorRecoveryActions";
import { ScrollEdgeButtons } from "../../shared/ui/ScrollEdgeButtons";
import { useSearchResults } from "./useSearchResults";
import { traceRequest, traceSkeleton } from "../../shared/lib/coverTrace"; // [COVER_TRACE] 临时调试
import { useRankings, type RankKind } from "./useRankings";
import { SearchTags } from "./SearchTags";
import { SearchAuthors } from "../authors/SearchAuthors";
import { SearchHistory } from "./SearchHistory";
import { AggregateResults, consumeAggregateVisit } from "./AggregateSearch";
import { useSourceOrganization } from "../../shared/model/useSourceOrganization";
import { organizationEntry } from "../../shared/model/sourceOrganization";
import { readSearchGroupId, readSearchMode, writeSearchGroupId, writeSearchMode, type SearchMode } from "../../shared/storage/storage";
import { useTabSwipe } from "../../shared/ui/hooks/useTabSwipe";
import { IBack, IChevR, IChevronDown, IClose, IFireF, IPlayF, IRefresh, ISearch, ITrophy } from "../../shared/ui/icons";
import { tr, N_ } from "../../shared/i18n";

const SEARCH_COUNT_SENTINEL = "\x1e__HG_COUNT__\x1e";
function renderSearchLoadedSummary(keyword: string, count: number, total: number | null, kindLabel: string) {
  const countText = `${count}${total !== null ? ` / ${total}` : ""}`;
  const template = tr("search.loadedSummary", keyword, SEARCH_COUNT_SENTINEL, kindLabel);
  const parts = template.split(SEARCH_COUNT_SENTINEL);
  if (parts.length !== 2) return tr("search.loadedSummary", keyword, countText, kindLabel);
  return <>{parts[0]}<span className="text-primary font-bold tabular-nums">{countText}</span>{parts[1]}</>;
}

const getSearchPostKey = (post: Post) => post.id;
const BROWSER_SEARCH_STAY_MS = 450;

export default function Search({ active, wide, scope, onBack }: {
  active: boolean;
  wide: boolean;
  /** 入口指定的初始搜索范围；缺省沿用持久化偏好。 */
  scope?: SearchMode;
  /** 覆盖页返回；搜索页不再有底栏，必须给出返回出口。 */
  onBack?: () => void;
}) {
  const { push } = useNavigationActions();
  const handleOpenPost = useCallback((id: number) => push({ kind: "post", id }), [push]);
  const renderSearchPostCard = useCallback((post: Post) => (
    <MediaCard itemId={post.id} title={post.title} cover={post.cover} coverFallbacks={post.cover_fallbacks} coverRole="post" subtitle={tr("common.views", fmt(post.hot))} onOpenId={handleOpenPost} coverCache coverCacheTab="search" />
  ), [handleOpenPost]);
  const { searchHist, addSearch, removeSearch, clearSearchHist } = useSearchHistory();
  const { lineEpoch, capabilities, activeSource, sourceStateStatus, sourceState } = useSourceState();
  const { accountScope, accountGeneration } = useAccountScope();
  const { preferences } = useContentPreferences();
  const filtering = !preferences.paused && (preferences.blockedTags.length > 0 || preferences.hideUntagged);
  const [q, setQ] = useState("");
  const [submitted, setSubmitted] = useState("");
  const [tab, setTab] = useState<"video" | "post">("video");
  const [mode, setMode] = useState<SearchMode>(() => scope ?? readSearchMode());
  const [groupId, setGroupId] = useState<string | null>(() => readSearchGroupId());
  const [groupMenuOpen, setGroupMenuOpen] = useState(false);
  const [scrolled, setScrolled] = useState(false);
  /* 点聚合结果进播放器会先切换激活源，搜索页随之整页重挂载：
     回填关键词与搜索范围，聚合结果与滚动由 AggregateSearch 的快照命中回填，不重跑逐源请求。 */
  const restoredVisitRef = useRef(false);
  useEffect(() => {
    if (restoredVisitRef.current) return;
    restoredVisitRef.current = true;
    const visit = consumeAggregateVisit();
    if (!visit || !visit.keyword.trim()) return;
    setQ(visit.keyword);
    setSubmitted(visit.keyword);
    setMode(visit.mode);
    setGroupId(visit.groupId);
  }, []);
  const results = useSearchResults();
  const { result, request, loading, error: err } = results;
  const items = result?.kind === "video" ? result.items as VideoCard[] : [];
  const posts = result?.kind === "post" ? result.items as Post[] : [];
  const count = result?.items.length ?? 0;
  const inputRef = useRef<HTMLInputElement>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  const sentinelRef = useRef<HTMLDivElement>(null);
  const deferDiscovery = activeSource?.networkMode === "browser";
  const accountRevision = accountGeneration();
  const hotScope = JSON.stringify([
    activeSource?.id, activeSource?.version, activeSource?.installedAt, lineEpoch, accountScope, accountRevision,
  ]);
  // A dedicated token prevents a previous visit from enabling auto-load on rapid return.
  const discoveryVisit = useMemo(() => ({}), [active, submitted, deferDiscovery, hotScope]);
  const [settledDiscoveryVisit, setSettledDiscoveryVisit] = useState<object | null>(null);
  const waitingForSource = sourceStateStatus === "loading";
  const discoveryScheduled = deferDiscovery && active && !submitted && settledDiscoveryVisit !== discoveryVisit;
  const discoveryActive = active && !submitted && !discoveryScheduled && !waitingForSource;
  const discoveryTimerRef = useRef<number | undefined>(undefined);
  const cancelDiscoveryTimer = useCallback(() => {
    window.clearTimeout(discoveryTimerRef.current);
    discoveryTimerRef.current = undefined;
  }, []);
  useEffect(() => {
    if (!deferDiscovery || !active || submitted) return;
    discoveryTimerRef.current = window.setTimeout(() => {
      discoveryTimerRef.current = undefined;
      if (accountGeneration() === accountRevision) setSettledDiscoveryVisit(discoveryVisit);
    }, BROWSER_SEARCH_STAY_MS);
    return cancelDiscoveryTimer;
  }, [active, submitted, deferDiscovery, discoveryVisit, accountGeneration, accountRevision, cancelDiscoveryTimer]);
  const [hotVideos, setHotVideos] = useState<HotSearchVideo[]>([]);
  const [hotLoading, setHotLoading] = useState(false);
  const [hotError, setHotError] = useState<string | null>(null);
  const [hotTagState, setHotTagState] = useState<{
    scope: string;
    tags: Record<number, readonly string[]>;
    failed: number[];
    retry: number;
  }>({ scope: hotScope, tags: {}, failed: [], retry: 0 });
  const hotBusy = useRef(false);
  const hotSeq = useRef(0);
  const hotScopeRef = useRef(hotScope);
  hotScopeRef.current = hotScope;
  const hotLoadedScope = useRef(hotScope);
  const hotNeedsVerification = useRef(false);
  const hotLoadedAt = useRef(0);
  const aliveRef = useRef(true);
  useEffect(() => { aliveRef.current = true; return () => { aliveRef.current = false; }; }, []);
  // [COVER_TRACE] 临时调试：搜索页首屏请求与骨架屏计时
  const _traceT0 = useRef(0);
  const _traceActive = useRef(false);
  useEffect(() => {
    if (!submitted) { _traceActive.current = false; return; }
    _traceT0.current = performance.now();
    _traceActive.current = true;
    traceRequest(`search:${tab}`, "start", 0);
  }, [submitted, tab]);
  useEffect(() => {
    if (!_traceActive.current || loading) return;
    if (request?.page && request.page > 1) return;
    _traceActive.current = false;
    const ms = performance.now() - _traceT0.current;
    traceRequest(`search:${tab}`, "response", ms);
    traceRequest(`search:${tab}`, "parsed", ms);
    traceSkeleton(`search:${tab}`, ms);
  }, [loading, request?.page, tab]);

  /* 移动端进入搜索页不自动聚焦：iOS 会立刻弹键盘遮住内容（#20）。
     桌面端没有软键盘，聚焦便于直接打字。 */
  useEffect(() => {
    if (active && !isMobile) inputRef.current?.focus();
  }, [active]);

  const refreshHot = useCallback(async () => {
    if (hotBusy.current || hotScopeRef.current !== hotScope || accountGeneration() !== accountRevision) return;
    const seq = ++hotSeq.current;
    const reqScope = hotScope;
    hotNeedsVerification.current = false;
    hotBusy.current = true;
    setHotLoading(true);
    setHotError(null);
    try {
      const res = await api.searchHot();
      if (!aliveRef.current || seq !== hotSeq.current || reqScope !== hotScopeRef.current || accountGeneration() !== accountRevision) return;
      setHotVideos(res.items);
      hotLoadedAt.current = Date.now();
    } catch (e) {
      if (!aliveRef.current || seq !== hotSeq.current || reqScope !== hotScopeRef.current || accountGeneration() !== accountRevision) return;
      hotNeedsVerification.current = isSiteAccessError(e);
      setHotError(e instanceof Error ? e.message : tr("search.failedToLoadTrendingSearchesPlease"));
    } finally {
      if (seq === hotSeq.current) {
        hotBusy.current = false;
        if (aliveRef.current) setHotLoading(false);
      }
    }
  }, [hotScope, accountGeneration, accountRevision]);
  useEffect(() => {
    const scopeChanged = hotLoadedScope.current !== hotScope;
    if (scopeChanged) {
      hotLoadedScope.current = hotScope;
      hotLoadedAt.current = 0;
      hotSeq.current++;
      hotBusy.current = false;
      hotNeedsVerification.current = false;
      setHotLoading(false);
      setHotVideos([]);
      setHotError(null);
    }
    if (!capabilities.catalog.rankings) return;
    // Covering and uncovering Search should not retry an uncompleted verification.
    if (discoveryActive && !hotNeedsVerification.current
      && Date.now() - hotLoadedAt.current > 60_000) void refreshHot();
  }, [discoveryActive, hotScope, capabilities.catalog.rankings, refreshHot]);

  useEffect(() => {
    if (!capabilities.posts && tab === "post") setTab("video");
  }, [capabilities.posts, tab]);

  const changeTab = (next: "video" | "post") => {
    if (next === tab) return;
    setTab(next);
    if (submitted) results.search(submitted, next, true);
  };

  const submit = (keyword: string) => {
    const k = keyword.trim();
    if (!k) return;
    cancelDiscoveryTimer();
    setQ(k);
    setSubmitted(k);
    addSearch(k);
    results.search(k, tab);
  };

  const resetSearch = (focus = true) => {
    results.clear();
    setQ("");
    setSubmitted("");
    setTab("video");
    if (focus) inputRef.current?.focus();
    else inputRef.current?.blur();
    scrollRef.current?.scrollTo({ top: 0 });
  };

  const searchingAll = mode === "all" && q.trim().length > 0;
  const organization = useSourceOrganization();
  const searchableUnarchived = useMemo(() => {
    if (!sourceState || sourceState === "unsupported") return [];
    return sourceState.sources.filter((s) => s.capabilities.search && !organizationEntry(organization, s.id).archived);
  }, [sourceState, organization]);
  // 仅展示「含未归档可搜索源」的分组，空分组隐藏。
  const groupOptions = useMemo(() => organization.groups
    .map((g) => ({ id: g.id, name: g.name, count: searchableUnarchived.filter((s) => organizationEntry(organization, s.id).groupId === g.id).length }))
    .filter((g) => g.count > 0), [organization, searchableUnarchived]);
  const selectedGroup = groupId ? groupOptions.find((g) => g.id === groupId) ?? null : null;
  // 分组失效（已删/无可用源）→ 安全回退「全部源」。
  useEffect(() => {
    if (groupId && !groupOptions.some((g) => g.id === groupId)) setGroupId(null);
  }, [groupId, groupOptions]);
  const aggregateSourceIds = useMemo<readonly string[] | null>(() => {
    if (mode !== "all" || !selectedGroup) return null;
    return searchableUnarchived.filter((s) => organizationEntry(organization, s.id).groupId === selectedGroup.id).map((s) => s.id);
  }, [mode, selectedGroup, searchableUnarchived, organization]);
  useEffect(() => { writeSearchMode(mode); }, [mode]);
  useEffect(() => { writeSearchGroupId(groupId); }, [groupId]);
  // 点击菜单外区域关闭分组弹层。
  useEffect(() => {
    if (!groupMenuOpen) return;
    const onDown = (e: PointerEvent) => {
      if (!(e.target as HTMLElement).closest("[data-group-menu-root]")) setGroupMenuOpen(false);
    };
    window.addEventListener("pointerdown", onDown, true);
    return () => window.removeEventListener("pointerdown", onDown, true);
  }, [groupMenuOpen]);
  const querying = submitted.length > 0;
  const searchableSourceCount = !sourceState || sourceState === "unsupported"
    ? 0
    : sourceState.sources.filter((s) => s.capabilities.search).length;
  // 当前源搜不到时，允许一键改搜全部源（仅在确有可搜源且未处于全部源态时给出）。
  const offerSearchAllSources = mode === "current" && searchableSourceCount >= 2;
  const tabSwipe = useTabSwipe<HTMLDivElement>({
    rootRef: scrollRef,
    tabIndex: querying && capabilities.posts && tab === "post" ? 1 : 0,
    tabCount: querying && capabilities.posts ? 2 : 1,
    onTabChange: index => { if (capabilities.posts) changeTab(index === 0 ? "video" : "post"); },
  });
  const currentHotTags = hotTagState.scope === hotScope ? hotTagState.tags : {};
  const currentHotFailed = hotTagState.scope === hotScope ? hotTagState.failed : [];
  const hotFailedSet = new Set(currentHotFailed);
  const missingHotIds = filtering
    ? hotVideos.map(v => v.video_id).filter(id => !(id in currentHotTags) && !hotFailedSet.has(id))
    : [];
  const missingHotKey = missingHotIds.join(",");
  const hotTagPending = filtering && missingHotIds.length > 0;

  /* 热搜榜不含标签；仅在开启屏蔽规则时按当前线路并发补查详情标签，未核验前不提前展示。 */
  useEffect(() => {
    if (!discoveryActive || !filtering || !missingHotIds.length) return;
    let cancelled = false;
    const reqScope = hotScope;
    const queue = [...missingHotIds];
    const loaded: Record<number, readonly string[]> = {};
    const failed: number[] = [];
    const worker = async () => {
      while (!cancelled && hotScopeRef.current === reqScope && accountGeneration() === accountRevision && queue.length > 0) {
        const id = queue.shift()!;
        try {
          const detail = await api.video(id);
          if (detail && typeof detail === "object") loaded[id] = Array.isArray(detail.tags) ? detail.tags : [];
          else failed.push(id);
        } catch {
          failed.push(id);
        }
      }
    };
    void Promise.all(Array.from({ length: Math.min(4, queue.length) }, () => worker())).then(() => {
      if (cancelled || !aliveRef.current || hotScopeRef.current !== reqScope) return;
      setHotTagState(prev => {
        const baseTags = prev.scope === reqScope ? prev.tags : {};
        const baseFailed = prev.scope === reqScope ? prev.failed : [];
        const nextTags = { ...baseTags, ...loaded };
        const nextFailed = [...new Set([...baseFailed.filter(id => !(id in nextTags)), ...failed])];
        return { scope: reqScope, tags: nextTags, failed: nextFailed, retry: prev.retry };
      });
    });
    return () => { cancelled = true; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [discoveryActive, filtering, hotScope, missingHotKey, hotTagState.retry, accountGeneration, accountRevision]);

  const verifiedHotVideos = filtering
    ? hotVideos.filter(v => v.video_id in currentHotTags).map(v => ({ ...v, tags: currentHotTags[v.video_id] }))
    : hotVideos.map(v => ({ ...v, tags: undefined as readonly string[] | undefined }));

  const renderHotList = (list: typeof verifiedHotVideos) => list.length > 0 ? (
    <ol className="ios-search-hot-grid mt-2.5" aria-busy={hotLoading || hotTagPending}>
      {list.map((video, i) => (
        <li key={video.video_id} className="min-w-0">
          <Button aria-label={tr("search.play", video.title)} title={video.title} className="ios-search-hot-item"
            onClick={() => push({ kind: "feed", videoIds: list.map(item => item.video_id), index: i, title: tr("search.trendingSearches") })}>
            <span aria-hidden="true" className={`ios-search-hot-rank ${i < 3 ? "text-primary" : "text-mut"}`}>{String(i + 1).padStart(2, "0")}</span>
            <span className="ios-search-hot-title">{video.title}</span>
            {video.plays && <span className="ios-search-hot-plays"><IPlayF size={9} />{video.plays}</span>}
            <IChevR size={14} className="ios-search-hot-arrow text-mut" />
          </Button>
        </li>
      ))}
    </ol>
  ) : null;

  const canAutoLoad = Boolean(
    active && submitted && result && result.keyword === submitted && result.kind === tab
    && result.page < result.pages && !loading && !err && !results.autoLoadPaused,
  );
  useAutoLoadMore({
    scrollRef,
    sentinelRef,
    enabled: canAutoLoad,
    watchKey: `${result?.page ?? 0}:${result?.pages ?? 0}:${count}`,
    onLoadMore: () => results.loadMore(),
    rootMargin: "300px",
  });

  return (
    <div className="ios-page absolute inset-0 bg-bg flex flex-col" data-search-page="">
      <div className={`ios-page-heading shrink-0 ${scrolled ? "is-scrolled" : ""}`}>
        <div className="flex items-center justify-between gap-3">
          <div className="flex min-w-0 items-center gap-2">
            {onBack && (
              <Button aria-label={tr("common.back")} onClick={onBack} className="ios-nav-btn"><IBack size={20} /></Button>
            )}
            {isMobile
              ? <h1 className="truncate text-[17px] font-bold text-on leading-tight">{tr("common.search")}</h1>
              : <h1 className="ios-page-title">{tr("common.search")}</h1>}
          </div>
        </div>
        {/* 搜索栏 */}
        <div className="mt-3.5 flex items-center gap-2.5">
          <Form className="ios-search-form flex-1 min-w-0 flex items-center gap-2"
            onSubmit={(e) => { e.preventDefault(); submit(q); }}>
            <ISearch size={17} className="text-mut shrink-0" />
            <Input aria-label={capabilities.posts ? tr("search.searchVideosPostsTags") : tr("search.searchVideosTags")} ref={inputRef} value={q}
              onChange={(e) => {
                const next = e.target.value;
                setQ(next);
                if (!next && submitted) { setSubmitted(""); results.clear(); }
              }}
              placeholder={capabilities.posts ? tr("search.searchVideosPostsTags") : tr("search.searchVideosTags")}
              className={`flex-1 min-w-0 bg-transparent ${isMobile ? "text-[16px]" : "text-[16px] sm:text-[14px]"} text-on placeholder-dim outline-none`} />
            {(q || submitted) && <Button aria-label={tr("common.clearSearch")} type="button" onClick={() => resetSearch()} className="ios-icon-button ios-search-clear"><IClose size={16} /></Button>}
          </Form>
          {isMobile && capabilities.catalog.rankings && (
            <Button onClick={() => push({ kind: "ranks" })} aria-label={tr("app.rankings")}
              className="ios-icon-button ios-search-shortcut">
              <ITrophy size={19} />
            </Button>
          )}
        </div>
        {searchableSourceCount >= 2 && (
          <div className="relative mt-3" data-group-menu-root>
            <SegmentedControl className="is-compact" aria-label={tr("aggregate.scopeAria")} activeIndex={mode === "current" ? 0 : 1}>
              <Button aria-pressed={mode === "current"} onClick={() => { setMode("current"); setGroupMenuOpen(false); }}>{tr("aggregate.scopeCurrent")}</Button>
              <Button aria-pressed={mode === "all"} aria-haspopup="menu" aria-expanded={groupMenuOpen && groupOptions.length > 0}
                onClick={() => { if (mode !== "all") { setMode("all"); setGroupMenuOpen(false); } else if (groupOptions.length > 0) { setGroupMenuOpen((v) => !v); } }}>
                <span className="inline-flex min-w-0 items-center justify-center gap-1">
                  <span className="truncate">{selectedGroup ? selectedGroup.name : tr("aggregate.scopeAll")}</span>
                  {groupOptions.length > 0 && (
                    <IChevronDown size={14} aria-hidden className={`shrink-0 transition-transform duration-200 ${groupMenuOpen ? "rotate-180" : ""}`} />
                  )}
                </span>
              </Button>
            </SegmentedControl>
            {groupMenuOpen && (
              <div role="menu" aria-label={tr("search.groupMenuAria")}
                className="absolute right-0 top-full z-30 mt-1 min-w-[180px] max-w-[260px] max-h-[260px] overflow-y-auto rounded-(--r-md) bg-s1 p-1 elev-2">
                <Button role="menuitemradio" aria-checked={!groupId}
                  onClick={() => { setGroupId(null); setMode("all"); setGroupMenuOpen(false); }}
                  className={`flex w-full items-center justify-between gap-2 px-3 py-2.5 text-[13px] ${!groupId ? "text-primary" : "text-on"}`}>
                  <span className="truncate">{tr("search.groupAllSources")}</span>
                </Button>
                {groupOptions.length === 0 ? (
                  <p className="px-3 py-2.5 text-[12px] text-mut">{tr("search.noGroupsAvailable")}</p>
                ) : (
                  groupOptions.map((g) => (
                    <Button key={g.id} role="menuitemradio" aria-checked={groupId === g.id}
                      onClick={() => { setGroupId(g.id); setMode("all"); setGroupMenuOpen(false); }}
                      className={`flex w-full items-center justify-between gap-2 px-3 py-2.5 text-[13px] ${groupId === g.id ? "text-primary" : "text-on"}`}>
                      <span className="truncate">{g.name}</span>
                      <span className="shrink-0 text-[11px] tabular-nums text-mut">{g.count}</span>
                    </Button>
                  ))
                )}
              </div>
            )}
          </div>
        )}
      </div>

      <div ref={scrollRef} {...tabSwipe} style={{ touchAction: "pan-y" }} onScroll={(e) => setScrolled(e.currentTarget.scrollTop > 4)} className="flex-1 scroll-y pt-2 pb-8">
        {searchingAll ? (
          <AggregateResults keyword={q} active={active} wide={wide} sourceIds={aggregateSourceIds}
            scrollRef={scrollRef} mode={mode} groupId={groupId} />
        ) : !querying ? (
          <>
            {capabilities.catalog.rankings && (
              <Surface role="region" aria-label={tr("search.trendingSearches")} className="mt-1 rounded-(--r-md) bg-s2 p-3.5 a-rise">
                <div className="flex items-center justify-between gap-2">
                  <h2 className="flex items-center gap-1.5 text-[14px] font-semibold text-on/90"><IFireF size={15} className="text-primary" />{tr("search.trendingSearches")}</h2>
                  <Button onClick={() => void refreshHot()} disabled={hotLoading} aria-label={tr("search.refreshTrendingSearches")}
                    className="-mr-2 px-2 inline-flex items-center justify-end gap-1 text-[12px] text-mut pressable">
                    {hotLoading ? <Loader className="w-3 h-3" /> : <IRefresh size={12} />}{hotLoading ? tr("search.refreshing") : tr("common.refresh")}
                  </Button>
                </div>
                {hotError && <p role="status" className="mt-2 text-[12px] text-mut leading-relaxed">
                  {hotVideos.length > 0 ? tr("search.refreshFailedKeepingPreviousRankings") : tr("search.trendingSearchesUnavailable")}{hotError}
                </p>}
                {hotError && (
                  <ErrorRecoveryActions siteAccessOnly compact disabled={hotLoading} error={hotError}
                    onRetry={() => void refreshHot()} recoveryKey={hotScope} className="mt-2 justify-start" />
                )}
                {hotVideos.length > 0 ? (
                  filtering ? (
                    <>
                      {hotTagPending && !verifiedHotVideos.length && (
                        <p role="status" className="mt-3 text-[12px] text-mut">{tr("search.checkingTrendingItemsAgainstBlocked")}</p>
                      )}
                      {verifiedHotVideos.length > 0 && (
                        <FilteredContent items={verifiedHotVideos} scopeKey={hotScope} className="mt-3 mb-0 bg-s3/80">
                          {visible => renderHotList(visible)}
                        </FilteredContent>
                      )}
                      {!hotTagPending && currentHotFailed.length > 0 && (
                        <div role="status" className="mt-2.5 flex flex-wrap items-center justify-between gap-2 text-[12px] text-mut">
                          <span>{tr("search.trendingItemsHeldBackDueTo", currentHotFailed.length)}</span>
                          <Button onClick={() => setHotTagState(prev => ({
                            scope: hotScope,
                            tags: prev.scope === hotScope ? prev.tags : {},
                            failed: [],
                            retry: prev.retry + 1,
                          }))} className="-mr-2 px-2 min-h-9 inline-flex items-center text-primary">{tr("search.retryVerification")}</Button>
                        </div>
                      )}
                    </>
                  ) : renderHotList(verifiedHotVideos)
                ) : !hotError && <p role="status" className="mt-3 text-[12px] text-mut">{hotLoading || waitingForSource || discoveryScheduled ? tr("common.loading") : tr("search.noTrendingVideos")}</p>}
              </Surface>
            )}

            {searchHist.length > 0 && (
              <Surface className="mt-4 rounded-(--r-md) bg-s2 p-3.5 a-rise">
                <SearchHistory items={searchHist} onPick={(h) => { setQ(h); submit(h); }} onRemove={removeSearch} onClear={clearSearchHist} />
              </Surface>
            )}

            {capabilities.catalog.tags && <SearchTags key={JSON.stringify([lineEpoch, accountScope])} active={discoveryActive} />}

            {capabilities.catalog.authors && <SearchAuthors key={lineEpoch} active={discoveryActive} />}
          </>
        ) : (
          <>
            {capabilities.posts && (
              <SegmentedControl className={`mt-1 mb-3 ${!isMobile ? "is-compact" : ""}`.trim()} aria-label={tr("search.searchResultType")} activeIndex={tab === "video" ? 0 : 1}>
                {([["video", tr("common.video")], ["post", tr("common.posts")]] as const).map(([k, label]) => (
                  <Button aria-pressed={tab === k} key={k} onClick={() => changeTab(k)}>{label}</Button>
                ))}
              </SegmentedControl>
            )}
            <div role="status" className="text-[12px] text-mut mb-2.5" aria-live="polite">
              {loading && <span className="block">{request?.page === 1 ? tr("search.searchingWithValue", submitted) : tr("search.loadingMore")}</span>}
              {result && renderSearchLoadedSummary(result.keyword, count, result.total, result.kind === "post" ? tr("common.posts") : tr("common.video"))}
            </div>
            {err && (
              <div role="alert" className="mb-3 space-y-2 text-[13px] text-danger">
                <div className="flex flex-wrap items-center gap-2">
                  <span>{tr("search.failedSummary", submitted, request?.page && request.page > 1 ? tr("account.failedToLoadMore") : tr("search.searchFailed"), err)}</span>
                  <Button onClick={results.retry} disabled={loading} className="px-3 text-primary">{tr("common.retry")}</Button>
                </div>
                <ErrorRecoveryActions variant="surface" siteAccessOnly={count > 0} compact disabled={loading}
                  error={err} onRetry={results.retry} recoveryKey={JSON.stringify([submitted, tab, request?.page])}
                  className="justify-start" />
              </div>
            )}
            <section aria-label={tr("search.searchResults")} aria-busy={loading}>
              {result && count > 0 ? <>
                {result.kind === "video" ? (
                  <Masonry videos={items} scopeKey={JSON.stringify([submitted, tab, result.keyword, result.kind])} wide={wide} onOpen={(v, visible) => push(buildCardOpenPage(v, visible, tr("common.searchWithValue", result.keyword)))} coverCache coverCacheTab="search" />
                ) : (
                  <FilteredContent items={posts} scopeKey={JSON.stringify([submitted, tab, result.keyword, result.kind])}>{visible => (
                    <VirtualMediaGrid
                      items={visible}
                      wide={wide}
                      scopeKey={JSON.stringify([submitted, tab, result.keyword, result.kind])}
                      getKey={getSearchPostKey}
                      renderItem={renderSearchPostCard}
                    />
                  )}</FilteredContent>
                )}
                <div ref={sentinelRef} className="h-6" aria-hidden="true" />
                <div className="flex justify-center py-4">
                  {loading ? <Loader label={tr("search.updatingSearchResults")} className="w-6 h-6" />
                    : !err && result.keyword === submitted && (result.page < result.pages ? (
                      results.autoLoadPaused && <Button variant="secondary" onClick={() => results.loadMore(true)} className="text-[13px]">{tr("common.loadMore")}</Button>
                    ) : <span className="text-[12px] text-dim">{tr("category.youveReachedTheEnd")}</span>)}
                </div>
              </> : loading ? (
                <PosterGridSkeleton count={wide ? 10 : 6} wide={wide} />
              ) : !err && (
                <>
                  <Empty icon={<ISearch size={26} />} title={tr("search.noMatchingContentFound")}
                    sub={offerSearchAllSources ? tr("search.noResultInCurrentSource") : tr("search.tryAnotherKeyword")}
                    action={offerSearchAllSources ? tr("search.searchAllSourcesInstead")
                      : capabilities.catalog.rankings ? tr("search.viewRankings") : undefined}
                    onAction={offerSearchAllSources ? () => setMode("all")
                      : capabilities.catalog.rankings ? () => push({ kind: "ranks" }) : undefined} />
                  {searchHist.length > 0 && (
                    <Surface className="mt-2 rounded-(--r-md) bg-s2 p-3.5">
                      <SearchHistory items={searchHist} onPick={(h) => { setQ(h); submit(h); }} onRemove={removeSearch} onClear={clearSearchHist} />
                    </Surface>
                  )}
                </>
              )}
            </section>
          </>
        )}
      </div>
      <ScrollEdgeButtons target={scrollRef} inset="page" active={active && querying && count > 0} />
    </div>
  );
}

/* ================= 排行榜 ================= */
const RANK_TABS = [
  { k: "hot", label: N_("search.topHits") },
  { k: "recommend", label: N_("search.recommended") },
  { k: "potential", label: N_("search.rising") },
] as const;

const RankGrid = memo(function RankGrid({ visible, metricMax, title, push }: {
  visible: RankItem[];
  metricMax: number;
  title: string;
  push: ReturnType<typeof useNavigationStack>["push"];
}) {
  const latestRef = useRef({ visible, title, push });
  latestRef.current = { visible, title, push };
  const handleOpenRank = useCallback((it: RankRowItem) => {
    const { visible: list, title: feedTitle, push: navPush } = latestRef.current;
    navPush({
      kind: "feed",
      videoIds: list.map((x) => x.video_id),
      index: list.findIndex((x) => x.video_id === it.video_id),
      title: feedTitle,
    });
  }, []);
  return (
    <div className="ios-rank-grid">
      {visible.map((it, index) => (
        <RankRow key={`${it.video_id}-${it.rank}`} item={it} metricMax={metricMax} priority={index < 4} onOpenRank={handleOpenRank} />
      ))}
    </div>
  );
});

export function RankPage({ active, onBack, wide }: { active: boolean; onBack: () => void; wide: boolean }) {
  const { push, stack } = useNavigationStack();
  const { lineEpoch, activeSource, sourceStateStatus } = useSourceState();
  const { accountScope, accountGeneration } = useAccountScope();
  const rankScope = sourceStateStatus === "loading" ? null : JSON.stringify([
    activeSource?.id, activeSource?.version, activeSource?.installedAt, accountScope, accountGeneration(), lineEpoch,
  ]);
  const showBack = isMobile || stack.length > 1;
  const [tab, setTab] = useState<RankKind>("hot");
  const [scrolled, setScrolled] = useState(false);
  const pageRef = useRef<HTMLDivElement>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  const { state: { items, loading, error: err }, refresh } = useRankings(rankScope, tab, active);
  const max = items.reduce((value, item) => Math.max(value, item.metric_value || 0), 1);
  const meta = RANK_TABS.find((t) => t.k === tab)!;
  const tabIndex = RANK_TABS.findIndex(item => item.k === tab);
  const rankSwipe = useTabSwipe<HTMLDivElement>({
    rootRef: pageRef,
    tabIndex,
    tabCount: RANK_TABS.length,
    onTabChange: index => setTab(RANK_TABS[index].k),
    ignoreSelector: "input, textarea, select, [role=dialog], [data-tab-swipe-ignore], [data-rank-swipe-ignore]",
  });

  return (
    <div ref={pageRef} {...rankSwipe} style={{ touchAction: "pan-y" }}
      className="ios-page is-rank-page absolute inset-0 bg-bg flex flex-col">
      {showBack ? (
        <div className="ios-subpage-header shrink-0 relative overflow-hidden" style={{ paddingTop: "var(--sat, 0px)" }}>
          <div className="absolute inset-0 pointer-events-none" style={{ background: "radial-gradient(90% 120% at 100% 0%, var(--p-pc) 0%, transparent 60%)", opacity: 0.32 }} />
          <div className="ios-subpage-inner relative">
            <div className="ios-subpage-bar">
              <Button aria-label={tr("common.back")} onClick={onBack} className="ios-nav-btn"><IBack size={20} /></Button>
              <span className="w-9 h-9 rounded-[12px] bg-pc text-on-pc flex items-center justify-center shrink-0"><ITrophy size={19} /></span>
              <div className="flex-1 min-w-0">
                <h1 className="text-[17px] font-bold text-on leading-tight">{tr("app.rankings")}</h1>
                <div className="text-[12px] text-mut leading-tight mt-0.5">{tr(meta.label)}{items.length ? ` · TOP ${items.length}` : ""}</div>
              </div>
              <Button aria-label={tr("search.refreshRankings")} disabled={loading} onClick={refresh} className="ios-nav-btn">
                {loading ? <Loader label={tr("search.updatingRankings")} className="w-4 h-4" /> : <IRefresh size={18} />}
              </Button>
            </div>
            <SegmentedControl className={`mb-3 ${!isMobile ? "is-compact" : ""}`.trim()} aria-label={tr("search.rankingType")} activeIndex={tabIndex}>
              {RANK_TABS.map((t) => (
                <Button aria-pressed={tab === t.k} key={t.k} onClick={() => setTab(t.k)}>{tr(t.label)}</Button>
              ))}
            </SegmentedControl>
          </div>
        </div>
      ) : (
        <div className={`ios-page-heading shrink-0 ${scrolled ? "is-scrolled" : ""}`}>
          <div className="flex items-center justify-between gap-3">
            <h1 className="ios-page-title text-on">{tr("app.rankings")}</h1>
            <Button aria-label={tr("search.refreshRankings")} disabled={loading} onClick={refresh} className="ios-nav-btn">
              {loading ? <Loader label={tr("search.updatingRankings")} className="w-4 h-4" /> : <IRefresh size={18} />}
            </Button>
          </div>
          <SegmentedControl className={`mt-3.5 ${!isMobile ? "is-compact" : ""}`.trim()} aria-label={tr("search.rankingType")} activeIndex={tabIndex}>
            {RANK_TABS.map((t) => (
              <Button aria-pressed={tab === t.k} key={t.k} onClick={() => setTab(t.k)}>{tr(t.label)}</Button>
            ))}
          </SegmentedControl>
        </div>
      )}

      <div ref={scrollRef} onScroll={(e) => setScrolled(e.currentTarget.scrollTop > 4)} className="flex-1 scroll-y pt-3.5 pb-8">
        {err && (
          <div role="alert" className="mb-3 space-y-2 text-[13px] text-danger">
            <div className="flex flex-wrap items-center gap-2">
              <span>{tr("search.failedToLoadRankings", err, items.length > 0 ? tr("search.previousRankingsRetained") : "")}</span>
              <Button onClick={refresh} disabled={loading} className="px-3 text-primary">{tr("common.retry")}</Button>
            </div>
            <ErrorRecoveryActions variant="surface" siteAccessOnly={items.length > 0} compact disabled={loading}
              error={err} onRetry={refresh} recoveryKey={tab} className="justify-start" />
          </div>
        )}
        <section aria-label={tr(meta.label)} aria-busy={loading}>
          {items.length > 0 ? <>
            {loading && <p role="status" className="text-[12px] text-mut mb-2">{tr("search.refreshingShowingPreviousRankings")}</p>}
            <FilteredContent items={items} scopeKey={`${rankScope}:${tab}`}>{visible => (
              <RankGrid visible={visible} metricMax={max} title={tr(meta.label)} push={push} />
            )}</FilteredContent>
          </> : loading ? (
            <div className="flex justify-center py-12"><Loader label={tr("search.loadingRankings")} className="w-8 h-8" /></div>
          ) : !err && (
            <Empty icon={<ITrophy size={26} />} title={tr("search.rankingsAreCurrentlyEmpty")} action={tr("common.refresh")} onAction={refresh} />
          )}
        </section>
        {wide && <div className="h-2" />}
      </div>
      <ScrollEdgeButtons target={scrollRef} inset="page" />
    </div>
  );
}
