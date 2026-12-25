import { Button } from "../../shared/ui/ios/controls";
import { Loader } from "../../shared/ui/ios/effects";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { api } from "../../shared/api/api";
import type { InstalledSourceSummary } from "../../shared/api/api";
import type { AggregateVideoCard } from "../../shared/api/types";
import { Empty, PosterGridSkeleton } from "../../shared/ui/ui";
import { MediaCard } from "../../shared/ui/cards";
import { VirtualMediaGrid } from "../../shared/ui/VirtualMediaGrid";
import { useNavigationActions, useSourceState } from "../../shared/model/store";
import { useSourceOrganization } from "../../shared/model/useSourceOrganization";
import { organizationEntry } from "../../shared/model/sourceOrganization";
import { ISearch } from "../../shared/ui/icons";
import { tr } from "../../shared/i18n";
import type { SearchMode } from "../../shared/storage/storage";

/** 并发上限：同时最多向这么多个源发起聚合搜索，其余排队（保护 QuickJS 池与上游，避免手机端并发拖卡）。 */
const AGGREGATE_CONCURRENCY = 4;
/** 每个源首屏取几条（聚合首屏，宁少而快）。 */
const PER_SOURCE_SIZE = 8;
/** 输入防抖：停止输入这么久后才扇出跨源搜索（500ms）。 */
const AGGREGATE_DEBOUNCE_MS = 500;
/** 单源超时：超过即判定该源失败并继续渲染其它源，晚到的结果丢弃。 */
const AGGREGATE_SOURCE_TIMEOUT_MS = 9000;
/** 聚合快照最多保留几组访问（LRU 淘汰只限内存占用，不作为失效条件）。 */
const AGGREGATE_SNAPSHOT_LIMIT = 6;

/** 带超时的请求：超时抛错，由调用方标记该源失败。底层请求的晚到结果由 settled 守卫丢弃。 */
function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = window.setTimeout(() => reject(new Error("timeout")), ms);
    promise.then(
      value => { window.clearTimeout(timer); resolve(value); },
      err => { window.clearTimeout(timer); reject(err); },
    );
  });
}

/** 去重键：归一化标题（去空白与常见标点、大小写），同名跨源合并为一条。 */
function dedupKey(title: string): string {
  return title.toLowerCase().replace(/[\s　./·、,，。:：\-_—|()\[\]{}【】《》"'“”‘’]/g, "").trim();
}

type SourceStatus = { id: string; name: string; state: "pending" | "ok" | "failed" | "unsupported"; count: number };

/** 一条聚合结果：命中同一标题的所有源卡片，primary 为第一个返回（用于封面/标题/热度）。 */
type Aggregated = {
  key: string;
  primary: AggregateVideoCard;
  sources: { id: string; name: string; card: AggregateVideoCard }[];
};

/**
 * 聚合（分组 / 全部源）结果快照随模块存活：页面被播放页覆盖、或因切源整页重挂载都不丢，
 * 流式未跑完时同样保留已落地的部分结果与逐源进度。
 */
type AggregateSnapshot = {
  items: Aggregated[];
  statuses: SourceStatus[];
  scrollTop: number;
};

const aggregateSnapshots = new Map<string, AggregateSnapshot>();

/**
 * 稳定缓存 Key：`(query, scope, sortedSourceIds)`。
 * 只有排序去重后的源 id 参与，调用方每次渲染新建的源数组引用变化不再造成 miss；
 * 关键词、分组或源集合真正变化时 Key 才会改变。
 */
export function aggregateSnapshotKey(query: string, sourceIds: readonly string[] | null): string {
  const ids = Array.from(new Set(sourceIds ?? [])).filter(Boolean).sort().join(",");
  return `${query.trim()} ${sourceIds ? "group" : "all"} ${ids || "all"}`;
}

function readAggregateSnapshot(key: string): AggregateSnapshot | null {
  const hit = aggregateSnapshots.get(key);
  if (!hit) return null;
  // touch：最近使用移到末尾，超限时从最旧开始淘汰。
  aggregateSnapshots.delete(key);
  aggregateSnapshots.set(key, hit);
  return hit;
}

function writeAggregateSnapshot(key: string, snapshot: AggregateSnapshot): void {
  if (!key) return;
  aggregateSnapshots.delete(key);
  aggregateSnapshots.set(key, snapshot);
  while (aggregateSnapshots.size > AGGREGATE_SNAPSHOT_LIMIT) {
    const oldest = aggregateSnapshots.keys().next().value;
    if (oldest === undefined) break;
    aggregateSnapshots.delete(oldest);
  }
}

/** 失效入口：只在关键词变更、分组 / 源集合变化（Key 变化）或用户主动刷新时调用；被覆盖或重挂载不失效。 */
export function invalidateAggregateSnapshot(key: string): void {
  aggregateSnapshots.delete(key);
}

/**
 * 从聚合结果进播放器会先切换激活源，搜索页随之整页重挂载。
 * 这里暂存本次聚合访问的入口参数，供重挂载后的搜索页回填一次。
 */
export type AggregateVisit = { keyword: string; mode: SearchMode; groupId: string | null };
let pendingAggregateVisit: AggregateVisit | null = null;

export function armAggregateVisit(visit: AggregateVisit): void {
  pendingAggregateVisit = visit;
}

/** 取用即清空：只回填紧随切源发生的那一次重挂载，之后正常进入搜索页仍是干净落地态。 */
export function consumeAggregateVisit(): AggregateVisit | null {
  const visit = pendingAggregateVisit;
  pendingAggregateVisit = null;
  return visit;
}

export function useAggregateSearch(
  keyword: string,
  active: boolean,
  sourceIds?: readonly string[] | null,
  scrollRef?: { current: HTMLDivElement | null } | null,
) {
  const { sourceState } = useSourceState();
  const organization = useSourceOrganization();
  const [debounced, setDebounced] = useState("");
  const [items, setItems] = useState<Aggregated[]>([]);
  const [statuses, setStatuses] = useState<SourceStatus[]>([]);
  const [running, setRunning] = useState(false);
  // 用户主动刷新的计数：仅它 + 关键词 / 范围变化会触发重跑。
  const [runNonce, setRunNonce] = useState(0);
  const seqRef = useRef(0);
  const mergedRef = useRef(new Map<string, Aggregated>());
  const orderRef = useRef<string[]>([]);
  const statusesRef = useRef<SourceStatus[]>([]);
  const settledRef = useRef(new Set<string>());
  const inFlightRef = useRef(new Set<string>());
  const cursorRef = useRef<string | null>(null);
  const keyRef = useRef<string | null>(null);
  const scrollRefHolder = useRef(scrollRef);
  scrollRefHolder.current = scrollRef;

  // 源列表：已安装、声明 search 且未归档的源；若给定 sourceIds（分组）则限定到该集合并复用同一并发/超时/退避。
  const searchSources = useMemo<InstalledSourceSummary[]>(() => {
    if (!sourceState || sourceState === "unsupported") return [];
    const base = sourceState.sources.filter((s) => s.capabilities.search && !organizationEntry(organization, s.id).archived);
    if (!sourceIds) return base;
    const allow = new Set(sourceIds);
    const scoped = base.filter((s) => allow.has(s.id));
    // 分组失效（组内无可搜索源）→ 安全回退到全部未归档源。
    return scoped.length > 0 ? scoped : base;
  }, [sourceState, organization, sourceIds]);

  // 输入防抖。
  useEffect(() => {
    const k = keyword.trim();
    if (!k) { setDebounced(""); return; }
    const t = window.setTimeout(() => setDebounced(k), AGGREGATE_DEBOUNCE_MS);
    return () => window.clearTimeout(t);
  }, [keyword]);

  // 缓存 Key 由防抖后的关键词与实际生效源集合（排序 id）决定。
  const snapshotKey = useMemo(
    () => (debounced ? aggregateSnapshotKey(debounced, searchSources.map((s) => s.id)) : null),
    [debounced, searchSources],
  );
  keyRef.current = snapshotKey;

  const liveItems = useCallback(
    () => orderRef.current.map((k) => mergedRef.current.get(k)).filter((v): v is Aggregated => Boolean(v)),
    [],
  );

  const publish = useCallback(() => {
    const next = liveItems();
    setItems(next);
    setStatuses([...statusesRef.current]);
    writeAggregateSnapshot(keyRef.current ?? "", {
      items: next,
      statuses: [...statusesRef.current],
      scrollTop: scrollRefHolder.current?.current?.scrollTop ?? 0,
    });
  }, [liveItems]);

  const resetLive = useCallback(() => {
    mergedRef.current = new Map();
    orderRef.current = [];
    statusesRef.current = [];
    settledRef.current = new Set();
    inFlightRef.current = new Set();
    setItems([]);
    setStatuses([]);
    setRunning(false);
  }, []);

  /** 扇出到尚未落地的源；已 settled 或仍在途的源不会被重复请求。 */
  const runFanOut = useCallback((sources: InstalledSourceSummary[], q: string, key: string) => {
    const seq = ++seqRef.current;
    const queue = [...sources];
    const ingest = (sourceId: string, sourceName: string, cards: AggregateVideoCard[], unsupported: boolean, failed: boolean) => {
      inFlightRef.current.delete(sourceId);
      if (seq !== seqRef.current || keyRef.current !== key || settledRef.current.has(sourceId)) return;
      settledRef.current.add(sourceId);
      statusesRef.current = statusesRef.current.map((st) => (st.id === sourceId
        ? { ...st, state: failed ? "failed" : unsupported ? "unsupported" : "ok", count: cards.length }
        : st));
      if (!failed && !unsupported && cards.length > 0) {
        for (const card of cards) {
          const dk = dedupKey(card.title);
          if (!dk) continue;
          const existing = mergedRef.current.get(dk);
          if (!existing) {
            mergedRef.current.set(dk, { key: dk, primary: card, sources: [{ id: sourceId, name: sourceName, card }] });
            orderRef.current.push(dk);
          } else if (!existing.sources.some((s) => s.id === sourceId)) {
            mergedRef.current.set(dk, { ...existing, sources: [...existing.sources, { id: sourceId, name: sourceName, card }] });
          }
        }
      }
      setRunning(statusesRef.current.some((s) => s.state === "pending"));
      publish();
    };

    const worker = async () => {
      while (seq === seqRef.current && keyRef.current === key && queue.length > 0) {
        const src = queue.shift()!;
        if (settledRef.current.has(src.id) || inFlightRef.current.has(src.id)) continue;
        inFlightRef.current.add(src.id);
        try {
          const res = await withTimeout(
            api.aggregateSearchSource(src.id, q, 1, PER_SOURCE_SIZE),
            AGGREGATE_SOURCE_TIMEOUT_MS,
          );
          ingest(src.id, src.name, Array.isArray(res.items) ? res.items : [], !!res.unsupported, false);
        } catch {
          // 超时或报错：判定该源失败，不阻塞其它源流式渲染。
          ingest(src.id, src.name, [], false, true);
        }
      }
    };
    void Promise.all(
      Array.from({ length: Math.min(AGGREGATE_CONCURRENCY, queue.length) }, () => worker()),
    ).finally(() => {
      if (seq !== seqRef.current || keyRef.current !== key) return;
      setRunning(statusesRef.current.some((s) => s.state === "pending"));
    });
  }, [publish]);

  // 关键词 / 可见性 / 源集合变化：命中快照先回填，否则按新 Key 重新扇出。
  useEffect(() => {
    const q = debounced;
    const key = snapshotKey;
    if (!q || !key || searchSources.length === 0) {
      seqRef.current++;
      cursorRef.current = null;
      resetLive();
      return;
    }
    // 被覆盖时只停止发起新的单源请求，保留已返回结果与进度。
    if (!active) return;
    if (cursorRef.current !== key) {
      cursorRef.current = key;
      const snapshot = readAggregateSnapshot(key);
      if (snapshot && snapshot.statuses.length > 0) {
        // 回填结果与逐源进度，并恢复滚动位置。
        mergedRef.current = new Map();
        orderRef.current = [];
        for (const item of snapshot.items) {
          mergedRef.current.set(item.key, item);
          orderRef.current.push(item.key);
        }
        statusesRef.current = snapshot.statuses.map((s) => ({ ...s }));
        settledRef.current = new Set(snapshot.statuses.filter((s) => s.state !== "pending").map((s) => s.id));
        inFlightRef.current = new Set();
        setItems([...snapshot.items]);
        setStatuses([...statusesRef.current]);
        const scroller = scrollRefHolder.current?.current;
        if (scroller && snapshot.scrollTop > 0) scroller.scrollTop = snapshot.scrollTop;
      } else {
        // Key 变化（关键词、分组 / 源集合变化，或用户主动刷新）：按新范围重开。
        invalidateAggregateSnapshot(key);
        resetLive();
        statusesRef.current = searchSources.map((s) => ({ id: s.id, name: s.name, state: "pending", count: 0 }));
      }
    }
    // 只补跑既未落地也未在途的源：返回时不重跑逐源请求；仍有在途请求时保持「进行中」态。
    const todo = searchSources.filter((s) => !settledRef.current.has(s.id) && !inFlightRef.current.has(s.id));
    if (!todo.length) {
      setRunning(inFlightRef.current.size > 0 || statusesRef.current.some((s) => s.state === "pending"));
      return;
    }
    setRunning(true);
    runFanOut(todo, q, key);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [debounced, active, searchSources, snapshotKey, runNonce, resetLive, runFanOut]);

  // 卸载（含切源重挂载、离开搜索页）时把当前结果与进度写入快照，供返回时回填。
  useEffect(() => () => {
    writeAggregateSnapshot(keyRef.current ?? "", {
      items: liveItems(),
      statuses: [...statusesRef.current],
      scrollTop: scrollRefHolder.current?.current?.scrollTop ?? 0,
    });
  }, [liveItems]);

  /** 用户主动刷新：失效当前 Key 的快照并重跑逐源。 */
  const refresh = useCallback(() => {
    const key = keyRef.current;
    if (!key) return;
    invalidateAggregateSnapshot(key);
    cursorRef.current = null;
    resetLive();
    setRunNonce((n) => n + 1);
  }, [resetLive]);

  const hasResults = items.length > 0;
  const failedCount = statuses.filter(s => s.state === "failed").length;
  return { results: items, statuses, running, hasResults, failedCount, sourceCount: searchSources.length, refresh };
}

/** 「全部源 / 分组」聚合搜索结果视图：增量渲染卡片，来源标签复用 subtitle，多源标角。 */
export function AggregateResults({ keyword, active, wide, sourceIds, scrollRef, mode, groupId }: {
  keyword: string;
  active: boolean;
  wide: boolean;
  sourceIds?: readonly string[] | null;
  /** 滚动容器：离开时记录、返回时回填列表滚动位置。 */
  scrollRef?: { current: HTMLDivElement | null } | null;
  mode: SearchMode;
  groupId: string | null;
}) {
  const { results, statuses, running, hasResults, failedCount, sourceCount } = useAggregateSearch(keyword, active, sourceIds, scrollRef);
  const { push } = useNavigationActions();
  const { activeSource, refreshSourceState } = useSourceState();
  const switchingRef = useRef(false);
  const [switching, setSwitching] = useState(false);

  const doneCount = statuses.filter(s => s.state !== "pending").length;
  const okSources = statuses.filter(s => s.state === "ok");

  const handleOpen = useCallback(async (agg: Aggregated) => {
    if (switchingRef.current) return;
    const target = agg.sources[0];
    switchingRef.current = true;
    setSwitching(true);
    try {
      // 切源激活后再进入播放器：保证该源的封面解密、线路与详情/播放链路一致。
      const willSwitch = !activeSource || activeSource.id !== target.id;
      // 切源会让搜索页整页重挂载：先暂存本次聚合访问，重挂载后回填关键词与范围。
      if (willSwitch) armAggregateVisit({ keyword, mode, groupId });
      if (willSwitch) {
        await api.sourceActivate(target.id);
        refreshSourceState();
      }
      push({
        kind: "feed",
        videoIds: agg.sources.map(s => s.card.id),
        index: 0,
        title: agg.primary.title,
      });
    } finally {
      switchingRef.current = false;
      setSwitching(false);
    }
  }, [activeSource, groupId, keyword, mode, push, refreshSourceState]);

  const renderItem = useCallback((agg: Aggregated, index: number) => {
    const multi = agg.sources.length > 1;
    const card = agg.primary;
    // 源名称常驻角标；多源时第二个角标标注可选源数（CSS 最多展示 2 个角标）。
    const badges: { label: string; tone: "new" | "update" }[] = [{ label: card.source_name || agg.sources[0].name, tone: "new" }];
    if (multi) badges.push({ label: tr("aggregate.multiSource", agg.sources.length), tone: "update" });
    const subtitle = multi
      ? agg.sources.map(s => s.name).join(" · ")
      : (card.tags?.slice(0, 2).join(" · ") || "");
    return (
      <MediaCard
        title={card.title}
        cover={card.cover}
        coverFallbacks={card.cover_fallbacks}
        score={card.score}
        priority={index < 2}
        subtitle={subtitle}
        cornerBadges={badges}
        onOpen={() => void handleOpen(agg)}
        coverCache coverCacheTab="search"
      />
    );
  }, [handleOpen]);

  const scopeKey = JSON.stringify([keyword, wide, sourceCount, sourceIds ? sourceIds.join(",") : "all"]);

  return (
    <section aria-label={tr("aggregate.resultsAria")} aria-busy={running}>
      {running && !hasResults && (
        <p role="status" className="text-[12px] text-mut mb-2.5">{tr("aggregate.searchingAllSources", sourceCount)}</p>
      )}
      {hasResults && (
        <div role="status" className="text-[12px] text-mut mb-2.5" aria-live="polite">
          {tr("aggregate.loadedSummary", keyword, results.length, okSources.length, sourceCount)}
          {switching && ` · ${tr("aggregate.switchingSource")}`}
        </div>
      )}
      {hasResults ? (
        <VirtualMediaGrid
          items={results}
          wide={wide}
          scopeKey={scopeKey}
          getKey={(agg: Aggregated) => agg.key}
          renderItem={(agg, index) => renderItem(agg, index)}
        />
      ) : running ? (
        <PosterGridSkeleton count={wide ? 10 : 6} wide={wide} />
      ) : keyword.trim() ? (
        <Empty icon={<ISearch size={26} />} title={tr("aggregate.noMatchingContentFound")} sub={tr("search.tryAnotherKeyword")} />
      ) : (
        <Empty icon={<ISearch size={26} />} title={tr("aggregate.enterToSearchAllSources")} sub={tr("search.tryAnotherKeyword")} />
      )}
      {keyword.trim() && doneCount > 0 && (failedCount > 0 || running) && (
        <p role="status" className="text-[12px] text-mut mt-3 text-center">
          {running
            ? tr("aggregate.sourceProgress", doneCount, sourceCount)
            : failedCount > 0
              ? tr("aggregate.sourcesFailed", failedCount, sourceCount)
              : null}
        </p>
      )}
      {switching && (
        <div className="fixed inset-0 z-[260] grid place-items-center bg-black/45">
          <div className="rounded-(--r-lg) bg-s1 px-6 py-5 elev-2"><Loader label={tr("aggregate.switchingSource")} /></div>
        </div>
      )}
    </section>
  );
}
