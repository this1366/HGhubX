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

/** 并发上限：同时最多向这么多个源发起聚合搜索，其余排队（保护 QuickJS 池与上游，避免手机端并发拖卡）。 */
const AGGREGATE_CONCURRENCY = 4;
/** 每个源首屏取几条（聚合首屏，宁少而快）。 */
const PER_SOURCE_SIZE = 8;
/** 输入防抖：停止输入这么久后才扇出跨源搜索（500ms）。 */
const AGGREGATE_DEBOUNCE_MS = 500;
/** 单源超时：超过即判定该源失败并继续渲染其它源，晚到的结果丢弃。 */
const AGGREGATE_SOURCE_TIMEOUT_MS = 9000;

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
  return title.toLowerCase().replace(/[\s\u3000./·、,，。:：\-_—|()\[\]{}【】《》"'“”‘’]/g, "").trim();
}

type SourceStatus = { id: string; name: string; state: "pending" | "ok" | "failed" | "unsupported"; count: number };

/** 一条聚合结果：命中同一标题的所有源卡片，primary 为第一个返回（用于封面/标题/热度）。 */
type Aggregated = {
  key: string;
  primary: AggregateVideoCard;
  sources: { id: string; name: string; card: AggregateVideoCard }[];
};

export function useAggregateSearch(keyword: string, active: boolean, sourceIds?: readonly string[] | null) {
  const { sourceState } = useSourceState();
  const organization = useSourceOrganization();
  const [debounced, setDebounced] = useState("");
  const [merged, setMerged] = useState<Record<string, Aggregated>>({});
  const [order, setOrder] = useState<string[]>([]);
  const [statuses, setStatuses] = useState<SourceStatus[]>([]);
  const [running, setRunning] = useState(false);
  const seqRef = useRef(0);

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

  // 关键词/可见性变化：清空并重新扇出。
  useEffect(() => {
    const q = debounced;
    if (!active || !q || searchSources.length === 0) {
      setMerged({});
      setOrder([]);
      setStatuses([]);
      setRunning(false);
      return;
    }
    const seq = ++seqRef.current;
    setRunning(true);
    setMerged({});
    setOrder([]);
    setStatuses(searchSources.map((s) => ({ id: s.id, name: s.name, state: "pending", count: 0 })));

    const queue = [...searchSources];
    const settled = new Set<string>();
    const ingest = (sourceId: string, sourceName: string, items: AggregateVideoCard[], unsupported: boolean, failed: boolean) => {
      if (seq !== seqRef.current || settled.has(sourceId)) return;
      settled.add(sourceId);
      setStatuses(prev => prev.map(st => st.id === sourceId
        ? { ...st, state: failed ? "failed" : unsupported ? "unsupported" : "ok", count: items.length }
        : st));
      if (failed || unsupported || items.length === 0) return;
      setMerged(prevMerged => {
        const next = { ...prevMerged };
        const addedOrder: string[] = [];
        for (const card of items) {
          const key = dedupKey(card.title);
          if (!key) continue;
          const existing = next[key];
          if (!existing) {
            next[key] = { key, primary: card, sources: [{ id: sourceId, name: sourceName, card }] };
            addedOrder.push(key);
          } else if (!existing.sources.some(s => s.id === sourceId)) {
            next[key] = { ...existing, sources: [...existing.sources, { id: sourceId, name: sourceName, card }] };
          }
        }
        if (addedOrder.length) setOrder(prev => [...prev, ...addedOrder.filter(k => !(k in prevMerged))]);
        return next;
      });
    };

    const worker = async () => {
      while (seq === seqRef.current && queue.length > 0) {
        const src = queue.shift()!;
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
      Array.from({ length: Math.min(AGGREGATE_CONCURRENCY, searchSources.length) }, () => worker()),
    ).finally(() => { if (seq === seqRef.current) setRunning(false); });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [debounced, active, searchSources]);

  const results = useMemo<Aggregated[]>(() => order.map(k => merged[k]).filter(Boolean), [order, merged]);
  const hasResults = results.length > 0;
  const failedCount = statuses.filter(s => s.state === "failed").length;
  return { results, statuses, running, hasResults, failedCount, sourceCount: searchSources.length };
}

/** 「全部源」聚合搜索结果视图：增量渲染卡片，来源标签复用 subtitle，多源标角。 */
export function AggregateResults({ keyword, active, wide, sourceIds }: { keyword: string; active: boolean; wide: boolean; sourceIds?: readonly string[] | null }) {
  const { results, statuses, running, hasResults, failedCount, sourceCount } = useAggregateSearch(keyword, active, sourceIds);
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
      if (!activeSource || activeSource.id !== target.id) {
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
  }, [activeSource, push, refreshSourceState]);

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
