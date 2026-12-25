import { memo, useCallback, useEffect, useRef, type ButtonHTMLAttributes, type MouseEvent as ReactMouseEvent } from "react";
import { fmt } from "../api/api";
import { cardIdentityKey, isPostCard } from "../api/cardKind";
import type { VideoCard } from "../api/types";
import { ICheck, IHeartF, IPlayF, IStarF } from "./icons";
import { Img } from "./ui";
import type { CoverRole } from "./coverFit";
import { Button } from "./ios/controls";
import { FilteredContent } from "./FilteredContent";
import { VirtualMediaGrid } from "./VirtualMediaGrid";
import { tr, useLocale } from "../i18n";

export { VirtualMediaGrid, MEDIA_GRID_VIRTUALIZE_THRESHOLD } from "./VirtualMediaGrid";

const NEW_BADGE_WINDOW_SECONDS = 72 * 3600;
const NEW_BADGE_CLOCK_SKEW_SECONDS = 600;

/**
 * 长按手势进入多选/菜单后，紧随的松手 click 必须被消费掉，否则会同时打开播放页。
 * 该抑制同时记在两处：组件实例上的消费标记，以及下面的短时窗——短窗跨卡片实例生效，
 * 覆盖两类真实设备行为：进入多选会让粘性工具条插入、卡片在触点下换位，松手 click 可能落到
 * 另一张卡片；Android WebView 长按还会先派 contextmenu 再派 pointercancel，最后才合成 click。
 * 调用方（页面容器）可用同一对 API 在最外层再做一道 capture 阶段拦截。
 */
const MEDIA_LONG_PRESS_SUPPRESS_MS = 900;
let mediaLongPressUntil = 0;

/** 武装一次长按抑制窗；下一次指针按下或到期自动失效，不会吞掉后续正常单击。 */
export function armMediaLongPressSuppression(durationMs = MEDIA_LONG_PRESS_SUPPRESS_MS): void {
  mediaLongPressUntil = Date.now() + durationMs;
}

export function isMediaLongPressSuppressed(): boolean {
  return Date.now() < mediaLongPressUntil;
}

export function clearMediaLongPressSuppression(): void {
  mediaLongPressUntil = 0;
}

export type CornerBadge = { label: string; tone: "original" | "hot" | "new" | "update" };

const cornerBadgeCache = new Map<string, readonly CornerBadge[]>();

function isNewRelease(newAt?: number): boolean {
  if (!newAt || !Number.isFinite(newAt) || newAt <= 0) return false;
  if (newAt === 1) return true;
  const age = Math.floor(Date.now() / 1000) - newAt;
  return age >= -NEW_BADGE_CLOCK_SKEW_SECONDS && age < NEW_BADGE_WINDOW_SECONDS;
}

function videoCornerBadges(v: VideoCard, locale: string): readonly CornerBadge[] | undefined {
  const mask =
    (Number(v.is_original) === 1 ? 1 : 0) |
    (v.is_hot === true || Number(v.is_hot) === 1 ? 2 : 0) |
    (isNewRelease(v.new_at) ? 4 : 0);
  if (mask === 0) return undefined;
  const key = `${locale}:${mask}`;
  let cached = cornerBadgeCache.get(key);
  if (!cached) {
    if (cornerBadgeCache.size >= 64) cornerBadgeCache.clear();
    const badges: CornerBadge[] = [];
    if (mask & 1) badges.push({ label: tr("shared.original"), tone: "original" });
    if (mask & 2) badges.push({ label: tr("shared.hot"), tone: "hot" });
    if (mask & 4) badges.push({ label: tr("shared.new"), tone: "new" });
    cached = badges;
    cornerBadgeCache.set(key, cached);
  }
  return cached;
}

function ScoreBadge({ score }: { score: number }) {
  return Number.isFinite(score) && score > 0 ? <span className="ios-score-badge" aria-label={tr("shared.ratingWithValue", score.toFixed(1))}>
    <IStarF size={12} />{score.toFixed(1)}
  </span> : null;
}

export const MediaCard = memo(function MediaCard({ title, cover, coverFallbacks, subtitle, badge, badgeTone = "default", cornerBadges, episode, progress, progressLabel, score, priority = false, fetchPriority, itemId, onOpen, onOpenId, blockedReason, onLongPress, onLongPressId, selectionMode = false, selected = false, coverRole = "video", coverCache = false, coverCacheTab = "" }: {
  title: string; cover: string; coverFallbacks?: readonly string[]; subtitle?: string; badge?: string; badgeTone?: "default" | "update"; cornerBadges?: readonly CornerBadge[]; episode?: string; progress?: string; progressLabel?: string; score?: number; priority?: boolean; fetchPriority?: "high" | "low" | "auto"; itemId?: number; onOpen?: () => void; onOpenId?: (id: number) => void; blockedReason?: string | null;
  onLongPress?: () => void; onLongPressId?: (id: number) => void; selectionMode?: boolean; selected?: boolean; coverRole?: CoverRole; coverCache?: boolean; coverCacheTab?: string;
}) {
  useLocale();
  const pressTimer = useRef<number | undefined>(undefined);
  const pressStart = useRef<{ x: number; y: number } | null>(null);
  const suppressClick = useRef(false);
  const longPressFired = useRef(false);
  const suppressExpiry = useRef<number | undefined>(undefined);
  const clearPress = () => {
    window.clearTimeout(pressTimer.current);
    pressTimer.current = undefined;
    pressStart.current = null;
  };
  const clearSuppressExpiry = () => {
    window.clearTimeout(suppressExpiry.current);
    suppressExpiry.current = undefined;
  };
  const resetLongPressSuppression = () => {
    suppressClick.current = false;
    longPressFired.current = false;
    clearSuppressExpiry();
    clearMediaLongPressSuppression();
  };
  /* 手势被打断时只在「长按还没触发」的前提下解除抑制：Android WebView 的长按会由系统接管，
     顺序是 contextmenu -> pointercancel -> 松手后合成 click，若在 pointercancel 上清标记，
     紧随的 click 就会跳进播放页。 */
  const releaseUnlessFired = () => { if (!longPressFired.current) resetLongPressSuppression(); };
  useEffect(() => () => { clearPress(); clearSuppressExpiry(); }, []);
  const consumeLongPressClick = (event?: ReactMouseEvent<HTMLButtonElement>) => {
    if (!suppressClick.current && !isMediaLongPressSuppressed()) return false;
    suppressClick.current = false;
    longPressFired.current = false;
    clearSuppressExpiry();
    event?.preventDefault();
    event?.stopPropagation();
    return true;
  };
  const open = (event: ReactMouseEvent<HTMLButtonElement>) => {
    if (consumeLongPressClick(event)) return;
    if (onOpenId && itemId !== undefined) onOpenId(itemId);
    else onOpen?.();
  };
  const hasLongPress = Boolean(onLongPress || (onLongPressId && itemId !== undefined));
  const triggerLongPress = () => {
    // 同一次手势里计时器与 contextmenu 可能都到，只放行第一次，避免重复进入多选。
    if (longPressFired.current) return;
    clearPress();
    longPressFired.current = true;
    suppressClick.current = true;
    clearSuppressExpiry();
    // 不在 pointerup 上提前解除：抑制活到 click 真正到达并被消费，或时间窗到期。
    armMediaLongPressSuppression();
    suppressExpiry.current = window.setTimeout(() => {
      suppressExpiry.current = undefined;
      suppressClick.current = false;
      longPressFired.current = false;
    }, MEDIA_LONG_PRESS_SUPPRESS_MS);
    if (onLongPressId && itemId !== undefined) onLongPressId(itemId);
    else onLongPress?.();
  };
  const pressProps: ButtonHTMLAttributes<HTMLButtonElement> = hasLongPress ? {
    onPointerDown: event => {
      if (event.pointerType === "mouse" && event.button !== 0) return;
      // 新手势开始：清掉上一轮残留抑制，保证随后的正常单击不被吞。
      resetLongPressSuppression();
      clearPress();
      pressStart.current = { x: event.clientX, y: event.clientY };
      pressTimer.current = window.setTimeout(triggerLongPress, 550);
    },
    onPointerMove: event => {
      const start = pressStart.current;
      if (start && Math.hypot(event.clientX - start.x, event.clientY - start.y) > 10) {
        clearPress();
        releaseUnlessFired();
      }
    },
    onPointerUp: () => clearPress(),
    onPointerCancel: () => { clearPress(); releaseUnlessFired(); },
    onContextMenu: event => {
      event.preventDefault();
      triggerLongPress();
    },
    onDragStart: event => event.preventDefault(),
  } : {};
  const selection = selectionMode ? <span className="ios-poster-select" aria-hidden="true">{selected && <ICheck size={16} strokeWidth={2.4} />}</span> : null;
  const className = `ios-poster${hasLongPress ? " has-long-press" : ""}${selected ? " is-selected" : ""}`;
  const ariaLabel = selectionMode ? `${selected ? tr("shared.deselect") : tr("shared.select")}${title}` : title;
  if (blockedReason) return <Button onClick={open} className={className} aria-label={selectionMode ? ariaLabel : tr("shared.contentMatchedABlockedTagView")}
    aria-pressed={selectionMode ? selected : undefined} {...pressProps}>
    <span className="ios-poster-art flex flex-col items-center justify-center gap-3 px-3 text-center text-mut">
      <span className="text-[14px] font-semibold">{tr("shared.blockedByTagFilter")}</span>
      <span className="text-[12px] break-words">{blockedReason}</span>
      <span className="text-[13px] text-primary">{tr("shared.viewNotice")}</span>
      {selection}
    </span>
    <span className="ios-poster-title">{tr("shared.blockedContent")}</span>
    {progress && <span className="ios-poster-subtitle">{progress}</span>}
  </Button>;
  const hasScore = !selectionMode && typeof score === "number" && Number.isFinite(score) && score > 0;
  const hasCornerBadges = Boolean(cornerBadges && cornerBadges.length > 0);
  const hasBottomMeta = Boolean(episode || progress);
  return <Button onClick={open} className={className} aria-label={ariaLabel} aria-pressed={selectionMode ? selected : undefined} {...pressProps}>
    <span className={`ios-poster-art${badge || hasCornerBadges ? " has-poster-badge" : ""}${hasScore ? " has-score-badge" : ""}${selectionMode ? " has-selection-badge" : ""}`}>
      <Img src={cover} fallbacks={coverFallbacks} alt="" eager={priority} fetchPriority={fetchPriority} adaptive coverRole={coverRole} cacheCover={coverCache} cacheTab={coverCacheTab} />
      {hasCornerBadges ? (
        <span className="ios-poster-badges">
          {cornerBadges!.map((item) => (
            <span key={item.tone} className={`ios-poster-flag is-${item.tone}`}>{item.label}</span>
          ))}
        </span>
      ) : badge && <span className={`ios-poster-badge${badgeTone === "update" ? " is-update" : ""}`}>{badge}</span>}
      {hasScore && <ScoreBadge score={score} />}
      {hasBottomMeta && (
        episode && progress ? (
          <span className="ios-poster-progress has-split">
            <span className="ios-poster-ep">{episode}</span>
            <span className="ios-poster-views" aria-label={progressLabel || progress}><IPlayF size={11} />{progress}</span>
          </span>
        ) : episode ? (
          <span className="ios-poster-progress"><span className="ios-poster-ep">{episode}</span></span>
        ) : (
          <span className="ios-poster-progress" aria-label={progressLabel || undefined}><IPlayF size={12} />{progress}</span>
        )
      )}
      <span className="ios-poster-play" aria-hidden="true"><IPlayF size={23} /></span>
      {selection}
    </span>
    <span className="ios-poster-title">{title}</span>
    {subtitle && <span className="ios-poster-subtitle">{subtitle}</span>}
  </Button>;
});

function completedEpisodeLabel(v: VideoCard): string {
  const total = Number(v.total_episodes) > 0 ? Number(v.total_episodes) : Number(v.episode_count);
  return total > 0 ? tr("account.allEps", total) : tr("account.completed");
}

export const WaterfallCard = memo(function WaterfallCard({ v, onOpen, onOpenVideo, priority = false, coverCache = false, coverCacheTab = "" }: {
  v: VideoCard; onOpen?: () => void; onOpenVideo?: (v: VideoCard) => void; priority?: boolean; coverCache?: boolean; coverCacheTab?: string;
}) {
  const locale = useLocale();
  const handleOpen = useCallback(() => {
    if (onOpenVideo) onOpenVideo(v);
    else onOpen?.();
  }, [onOpenVideo, onOpen, v]);
  if (isPostCard(v)) {
    return <MediaCard title={v.title} cover={v.cover} coverFallbacks={v.cover_fallbacks} coverRole="post" onOpen={handleOpen} priority={priority} coverCache={coverCache} coverCacheTab={coverCacheTab}
      badge={tr("common.posts")}
      subtitle={v.tags?.slice(0, 2).join(" · ") || tr("common.views", fmt(v.hot))} />;
  }
  return <MediaCard title={v.title} cover={v.cover} coverFallbacks={v.cover_fallbacks} onOpen={handleOpen} priority={priority} score={v.score} coverCache={coverCache} coverCacheTab={coverCacheTab}
    cornerBadges={videoCornerBadges(v, locale)}
    episode={v.is_finished ? completedEpisodeLabel(v) : tr("account.updatedToEp", v.episode_count)}
    subtitle={v.tags?.slice(0, 2).join(" · ") || v.author?.name || ""}
    progress={fmt(v.hot)}
    progressLabel={tr("shared.plays", fmt(v.hot))} />;
});

const getVideoCardKey = (v: VideoCard) => cardIdentityKey(v);

const MasonryGrid = memo(function MasonryGrid({ visible, onOpen, wide, scopeKey, coverCache = false, coverCacheTab = "" }: {
  visible: VideoCard[]; onOpen: (v: VideoCard, visible: VideoCard[]) => void; wide: boolean; scopeKey?: string | number; coverCache?: boolean; coverCacheTab?: string;
}) {
  const latestRef = useRef({ visible, onOpen });
  latestRef.current = { visible, onOpen };
  const handleOpenVideo = useCallback((v: VideoCard) => {
    latestRef.current.onOpen(v, latestRef.current.visible);
  }, []);
  const renderCard = useCallback((v: VideoCard, index: number) => (
    <WaterfallCard v={v} priority={index < 2} onOpenVideo={handleOpenVideo} coverCache={coverCache} coverCacheTab={coverCacheTab} />
  ), [handleOpenVideo, coverCache, coverCacheTab]);
  return (
    <VirtualMediaGrid
      items={visible}
      wide={wide}
      scopeKey={scopeKey}
      dataUi="media-grid"
      getKey={getVideoCardKey}
      renderItem={renderCard}
    />
  );
});

export function Masonry({ videos, onOpen, wide = false, scopeKey, coverCache = false, coverCacheTab = "" }: {
  videos: VideoCard[]; onOpen: (v: VideoCard, visible: VideoCard[]) => void; wide?: boolean; gap?: string; scopeKey?: string | number; coverCache?: boolean; coverCacheTab?: string;
}) {
  const onOpenRef = useRef(onOpen);
  onOpenRef.current = onOpen;
  const stableOnOpen = useCallback((v: VideoCard, visible: VideoCard[]) => {
    onOpenRef.current(v, visible);
  }, []);
  const renderGrid = useCallback((visible: VideoCard[]) => (
    <MasonryGrid visible={visible} onOpen={stableOnOpen} wide={wide} scopeKey={scopeKey} coverCache={coverCache} coverCacheTab={coverCacheTab} />
  ), [stableOnOpen, wide, scopeKey, coverCache, coverCacheTab]);
  return <FilteredContent items={videos} scopeKey={scopeKey}>{renderGrid}</FilteredContent>;
}

export const RowCard = memo(function RowCard({ v, onOpen, onOpenVideo, priority = false, fetchPriority, coverCache = false, coverCacheTab = "" }: {
  v: VideoCard; onOpen?: () => void; onOpenVideo?: (v: VideoCard) => void; priority?: boolean; fetchPriority?: "high" | "low" | "auto"; coverCache?: boolean; coverCacheTab?: string;
}) {
  const locale = useLocale();
  const handleOpen = useCallback(() => {
    if (onOpenVideo) onOpenVideo(v);
    else onOpen?.();
  }, [onOpenVideo, onOpen, v]);
  const views = fmt(v.hot);
  if (isPostCard(v)) {
    return <div className="ios-row-card"><MediaCard title={v.title} cover={v.cover} coverFallbacks={v.cover_fallbacks} coverRole="post" priority={priority} fetchPriority={fetchPriority} onOpen={handleOpen} coverCache={coverCache} coverCacheTab={coverCacheTab}
      badge={tr("common.posts")}
      subtitle={v.tags?.slice(0, 2).join(" · ") || tr("common.views", fmt(v.hot))} />
    </div>;
  }
  return <div className="ios-row-card"><MediaCard title={v.title} cover={v.cover} coverFallbacks={v.cover_fallbacks} score={v.score} priority={priority} fetchPriority={fetchPriority} onOpen={handleOpen} coverCache={coverCache} coverCacheTab={coverCacheTab}
    cornerBadges={videoCornerBadges(v, locale)}
    episode={v.is_finished ? completedEpisodeLabel(v) : tr("account.updatedToEp", v.episode_count)}
    progress={views}
    progressLabel={tr("shared.plays", views)}
    subtitle={v.tags?.slice(0, 2).join(" · ") || v.author?.name || ""} />
  </div>;
});

export type RankRowItem = {
  rank: number; video_id: number; title: string; cover: string; cover_fallbacks?: readonly string[];
  tags: string[]; score: number; metric_value: number; metric_label: string;
};

export const RankRow = memo(function RankRow({ item, onOpen, onOpenRank, metricMax, priority = false }: {
  item: RankRowItem;
  onOpen?: () => void; onOpenRank?: (item: RankRowItem) => void; metricMax: number; priority?: boolean;
}) {
  useLocale();
  const handleOpen = useCallback(() => {
    if (onOpenRank) onOpenRank(item);
    else onOpen?.();
  }, [onOpenRank, onOpen, item]);
  return <Button className="ios-rank-row" onClick={handleOpen}>
    <span className={`ios-rank-number ${item.rank < 4 ? "is-top" : ""}`}>{String(item.rank).padStart(2, "0")}</span>
    <span className="ios-rank-cover"><Img src={item.cover} fallbacks={item.cover_fallbacks} eager={priority} adaptive />{typeof item.score === "number" && <ScoreBadge score={item.score} />}</span>
    <span className="ios-rank-copy"><strong>{item.title}</strong><span>{item.tags?.slice(0, 2).join(" · ")}</span>
      <span className="ios-rank-meter" aria-hidden="true"><span style={{ width: `${Math.max(6, item.metric_value / Math.max(1, metricMax) * 100)}%` }} /></span>
    </span>
    <span className="ios-rank-metric"><IHeartF size={13} />{fmt(item.metric_value)}</span>
  </Button>;
});
