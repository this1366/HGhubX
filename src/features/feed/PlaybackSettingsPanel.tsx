import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { Button, SegmentedControl, Surface } from "../../shared/ui/ios/controls";
import { Toggle } from "../../shared/ui/ui";
import {
  IBoltF, IClock, IClose, IComment, IExpand, IEyeOff, IFilm, IHeart, IHeartF,
  IList, ILockF, INext, IRefresh, IStar, IStarF, IVertSwap, IVol, IVolMute, IHome,
} from "../../shared/ui/icons";
import { tr } from "../../shared/i18n";
import { triggerHaptic } from "../../shared/lib/haptics";
import { usePreferences } from "../../shared/model/store";
import type { PlaybackButton } from "../../shared/model/playbackControls";
import { MINIMAL_HIDDEN_PLAYBACK_BUTTONS } from "../../shared/model/playbackControls";
import type { ResolvedQualityOption } from "../playback/qualityPolicy";
import { formatPlaybackRate } from "../playback/playbackRates";
import { isAndroid } from "../../shared/api/api";
import { LanHandoffIcon } from "../settings/lan/lanIcons";
import SkipIntroOutroSetting from "../settings/SkipIntroOutroSetting";

const RATES = [0.5, 0.75, 1, 1.25, 1.5, 2, 3] as const;

/** 长按阈值（ms）：超过则切换首页对应控件显隐，并抑制随后误触发的短按 onClick。 */
const TILE_LONG_PRESS_MS = 520;

/** 播放设置面板磁贴：短按执行原有动作；对带 hideKey 的磁贴长按切换首页对应控件显隐。
 *  长按后松手不触发 onClick；隐藏态以降透明度+虚线边框+右上角「隐藏」角标区分。 */
function QuickTileButton({ tile, hidden, onToggleHide }: {
  tile: QuickTile; hidden: boolean; onToggleHide: (id: PlaybackButton) => void;
}) {
  const timerRef = useRef<number | null>(null);
  const suppressRef = useRef(false);
  const canHide = Boolean(tile.hideKey) && !tile.disabled;
  const clearTimer = () => {
    if (timerRef.current !== null && typeof window !== "undefined") {
      window.clearTimeout(timerRef.current);
      timerRef.current = null;
    }
  };
  useEffect(() => clearTimer, []);
  const onPointerDown = () => {
    if (!canHide) return;
    suppressRef.current = false;
    clearTimer();
    timerRef.current = window.setTimeout(() => {
      timerRef.current = null;
      suppressRef.current = true;
      triggerHaptic("tap");
      if (tile.hideKey) onToggleHide(tile.hideKey);
    }, TILE_LONG_PRESS_MS);
  };
  const onPointerEnd = () => clearTimer();
  const onClick = () => {
    if (suppressRef.current) { suppressRef.current = false; return; }
    tile.onClick();
  };
  return (
    <Button
      type="button"
      data-quick-action={tile.id}
      disabled={tile.disabled}
      aria-busy={tile.busy}
      aria-pressed={tile.toggle ? tile.active : undefined}
      aria-label={tile.ariaLabel ?? tile.label}
      onClick={onClick}
      onPointerDown={onPointerDown}
      onPointerUp={onPointerEnd}
      onPointerLeave={onPointerEnd}
      onPointerCancel={onPointerEnd}
      onContextMenu={(e) => { if (canHide) e.preventDefault(); }}
      className={`playback-quick-tile pressable${tile.active ? " is-on" : ""}${tile.tone ? ` is-${tile.tone}` : ""}${hidden ? " is-hidden-control" : ""}`}
    >
      <span className="playback-quick-tile-icon" aria-hidden="true">{tile.icon}</span>
      <span className="playback-quick-tile-label">{tile.label}</span>
      {hidden && (
        <span className="playback-quick-tile-hidden-badge" aria-hidden="true">
          <IEyeOff size={12} />
        </span>
      )}
    </Button>
  );
}

type QuickTile = {
  id: string;
  label: string;
  ariaLabel?: string;
  icon: ReactNode;
  active?: boolean;
  tone?: "like" | "gold";
  toggle?: boolean;
  disabled?: boolean;
  busy?: boolean;
  onClick: () => void;
  /** 关联的首页控件显隐键；设置后该磁贴支持长按切换首页对应控件显隐。 */
  hideKey?: PlaybackButton;
};

export type PlaybackSettingsPanelProps = {
  rate: number;
  onRate: (rate: number) => void;
  preferHevc: boolean;
  onPreferHevc: (on: boolean) => void;
  qualityOptions?: readonly ResolvedQualityOption[];
  activeQualityId?: string | null;
  onSelectQuality?: (option: ResolvedQualityOption) => void;
  portraitFit: "contain" | "cover";
  onPortraitFit: (fit: "contain" | "cover") => void;
  showPortraitFit?: boolean;
  hasMedia?: boolean;
  playbackDisabled?: boolean;
  muted?: boolean;
  onToggleMuted?: () => void;
  onLock?: () => void;
  collected?: boolean;
  collectPending?: boolean;
  onFav?: () => void | Promise<void>;
  liked?: boolean;
  likePending?: boolean;
  onLike?: () => void | Promise<void>;
  canComments?: boolean;
  onOpenComments?: () => void;
  canSwipeEpisode?: boolean;
  swipeEp?: boolean;
  onToggleSwipe?: () => void;
  canEpisodes?: boolean;
  onOpenEpisodes?: () => void;
  canSkip?: boolean;
  onSkipSeries?: () => void;
  skipIntroOutroOn?: boolean;
  backgroundPlay?: boolean;
  onToggleBackgroundPlay?: () => void;
  onDownload?: () => void;
  downloadBusy?: boolean;
  canLines?: boolean;
  onOpenLines?: () => void;
  onReplay?: () => void;
  fs?: boolean;
  fullscreenHidden?: boolean;
  onToggleFullscreen?: () => void;
  onOpenHandoff?: () => void;
  onClose: () => void;
};

export function PlaybackSettingsPanel({
  rate, onRate, preferHevc, onPreferHevc, qualityOptions, activeQualityId = null, onSelectQuality, portraitFit, onPortraitFit,
  showPortraitFit = true, hasMedia = true, playbackDisabled = false,
  muted = false, onToggleMuted, onLock,
  collected = false, collectPending = false, onFav,
  liked = false, likePending = false, onLike,
  canComments = false, onOpenComments,
  canSwipeEpisode = false, swipeEp = false, onToggleSwipe,
  canEpisodes = false, onOpenEpisodes,
  canSkip = false, onSkipSeries,
  fs = false, onToggleFullscreen,
  skipIntroOutroOn = false, backgroundPlay = false, onToggleBackgroundPlay,
  onDownload, downloadBusy = false,
  onReplay,
  onOpenHandoff, onClose,
}: PlaybackSettingsPanelProps) {
  const { hiddenPlaybackButtons, setHiddenPlaybackButtons } = usePreferences();
  const toggleHidden = useCallback((id: PlaybackButton) => {
    setHiddenPlaybackButtons(hiddenPlaybackButtons.includes(id)
      ? hiddenPlaybackButtons.filter((x) => x !== id)
      : [...hiddenPlaybackButtons, id]);
  }, [hiddenPlaybackButtons, setHiddenPlaybackButtons]);
  // 「跳过头尾」磁贴短按打开的设置弹窗（受控），读写同一份 skipIntroSecs/skipOutroSecs 偏好。
  const [skipIntroOutroOpen, setSkipIntroOutroOpen] = useState(false);
  // 每个功能槽构造为「有则给 tile、无则 null」；null 会被渲染为占位空格，保持 3×4 网格对齐。
  const episodeTile: QuickTile | null =
    canEpisodes && onOpenEpisodes
      ? { id: "episodePicker", hideKey: "episodePicker", label: tr("common.episodes"), icon: <IList size={18} />, onClick: onOpenEpisodes }
      : null;
  const swipeTile: QuickTile | null =
    canSwipeEpisode && onToggleSwipe
      ? { id: "swipeEpisode", hideKey: "swipeEpisode", label: tr("feed.swipeEp"), ariaLabel: swipeEp ? tr("feed.disableEpisodeSwipe") : tr("feed.enableEpisodeSwipe"), icon: <IVertSwap size={18} />, active: swipeEp, toggle: true, disabled: playbackDisabled, onClick: onToggleSwipe }
      : null;
  // 「跳过本剧」磁贴在面板内常驻显示（不随 canSkip/剧集状态时隐时现）；无下一条时置灰，不影响首页右下角按钮。
  const skipTile: QuickTile =
    { id: "skipSeries", hideKey: "skipSeries", label: tr("feed.skipSeries"), ariaLabel: tr("feed.skipSeries"), icon: <INext size={18} />, disabled: playbackDisabled || !canSkip, onClick: () => { if (!onSkipSeries) return; triggerHaptic("tap"); onSkipSeries(); } };
  const replayTile: QuickTile | null =
    hasMedia && !playbackDisabled && onReplay
      ? { id: "replay", label: tr("feed.replayEpisode"), icon: <IRefresh size={18} />, onClick: onReplay }
      : null;
  const muteTile: QuickTile | null =
    hasMedia && onToggleMuted
      ? { id: "mute", hideKey: "mute", label: muted ? tr("feed.unmute") : tr("common.mute"), icon: muted ? <IVolMute size={18} /> : <IVol size={18} />, active: muted, toggle: true, disabled: playbackDisabled, onClick: onToggleMuted }
      : null;
  const commentsTile: QuickTile | null =
    onOpenComments
      ? { id: "comments", hideKey: "comments", label: tr("common.comments"), icon: <IComment size={18} />, onClick: onOpenComments }
      : null;
  // 小窗播放（画中画）：当前分支未接入，固定保留可扩展占位；未来传入 onTogglePip 即可填充此槽。
  const pipTile: QuickTile | null = null;
  // 优先高清/标清磁贴：复用静音磁贴同样的 toggle 样式与网格对齐，
  // 开=“优先高清” + is-on 高亮底，关=“标清” + 常态底。preferHevc 仍驱动同一路径、行为不变。
  const hdTile: QuickTile | null = hasMedia
    ? { id: "preferHd", hideKey: "preferHd", label: preferHevc ? tr("feed.preferHd") : tr("feed.sd"), icon: <IFilm size={18} />, active: preferHevc, toggle: true, onClick: () => { triggerHaptic("tap"); onPreferHevc(!preferHevc); } }
    : null;
  // 画面尺寸磁贴：同静音/优先高清 toggle 样式，复用 portraitFit 与 onPortraitFit、持久化路径不变。
  // contain（适应）→ “画面适应” + is-on 高亮底；cover（铺满）→ “画面铺满” + 常态底。仅面板（竖屏）。
  const fitTile: QuickTile | null = hasMedia && showPortraitFit
    ? { id: "portraitFit", label: portraitFit === "contain" ? tr("feed.fit") : tr("feed.fill"), ariaLabel: tr("feed.aspectFit"), icon: <IExpand size={18} />, active: portraitFit === "contain", toggle: true, onClick: () => { triggerHaptic("tap"); onPortraitFit(portraitFit === "contain" ? "cover" : "contain"); } }
    : null;
  // 倍速磁贴：同静音/优先高清/画面尺寸 toggle 样式，复用 rate 与 onRate（与播放器/右上角同源）。
  // 点击沿 RATES 循环到下一档；非 1x 为高亮激活态；标签取 1.0/2.0/3.0 带一位小数，0.5/0.75/1.25/1.5 原样，后缀“×”。
  const rateTileLabel = (v: number) => (v === 1 || v === 2 || v === 3 ? v.toFixed(1) : String(v));
  const rateTile: QuickTile | null = hasMedia
    ? { id: "rate", hideKey: "rate", label: `${rateTileLabel(rate)}×`, ariaLabel: tr("feed.speedX", rateTileLabel(rate)), icon: <IBoltF size={18} />, active: rate !== 1, toggle: true, onClick: () => { triggerHaptic("tap"); const list = RATES as readonly number[]; const i = list.indexOf(rate); onRate(i >= 0 ? list[(i + 1) % list.length] ?? 1 : 1); } }
    : null;
  const lockTile: QuickTile | null =
    hasMedia && !playbackDisabled && onLock
      ? { id: "lockControls", hideKey: "lockControls", label: tr("feed.lockScreen"), icon: <ILockF size={18} />, onClick: onLock }
      : null;
  const likeTile: QuickTile | null =
    onLike
      ? { id: "like", hideKey: "like", label: liked ? tr("feed.liked") : tr("common.likes"), ariaLabel: tr("common.likes"), icon: liked ? <IHeartF size={18} /> : <IHeart size={18} />, active: liked, tone: "like", toggle: true, disabled: likePending, busy: likePending, onClick: () => { void onLike(); } }
      : null;
  const favoriteTile: QuickTile | null =
    onFav
      ? { id: "favorite", hideKey: "favorite", label: collected ? tr("feed.savedToFavorites") : tr("common.favorites"), icon: collected ? <IStarF size={18} /> : <IStar size={18} />, active: collected, tone: "gold", toggle: true, disabled: collectPending, busy: collectPending, onClick: () => { void onFav(); } }
      : null;
  const downloadTile: QuickTile | null =
    onDownload
      ? {
          id: "download",
          hideKey: "download",
          label: tr("offline.download"),
          icon: (
            <svg width={18} height={18} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <path d="M12 3v11" />
              <path d="m7 10 5 5 5-5" />
              <path d="M5 21h14" />
            </svg>
          ),
          disabled: downloadBusy,
          busy: downloadBusy,
          onClick: onDownload,
        }
      : null;

  // 固定 3 列 × 4 行网格（12 格），行主序。null → 占位空格，便于后续填槽而不破坏对齐。
  const fullscreenTile: QuickTile | null =
    onToggleFullscreen
      ? { id: "fullscreen", hideKey: "fullscreen", label: tr("common.fullscreen"), ariaLabel: tr("common.fullscreen"), icon: <IExpand size={18} />, active: fs, toggle: true, disabled: playbackDisabled, onClick: onToggleFullscreen }
      : null;
  // 「跳过头尾」磁贴常驻：短按打开设置弹窗，长按仍走 hideKey 隐藏/显示与持久化。
  const skipIntroOutroTile: QuickTile =
    { id: "skipIntroOutro", hideKey: "skipIntroOutro", label: tr("settings.skipIntroOutro"), ariaLabel: tr("settings.skipIntroOutro"), icon: <IClock size={18} />, active: skipIntroOutroOn, toggle: true, onClick: () => setSkipIntroOutroOpen(true) };
  const backgroundPlayTile: QuickTile | null =
    onToggleBackgroundPlay
      ? { id: "backgroundPlay", hideKey: "backgroundPlay", label: tr("settings.backgroundPlay"), ariaLabel: tr("settings.backgroundPlay"), icon: <IHome size={18} />, active: backgroundPlay, toggle: true, onClick: onToggleBackgroundPlay }
      : null;
  // 「极简画面 / 恢复画面」切换磁贴：非极简态点击应用 MINIMAL_HIDDEN 预设，极简态点击还原（与设置页原两颗按钮同逻辑）。
  const hiddenSet = new Set(hiddenPlaybackButtons);
  const isMinimalView = MINIMAL_HIDDEN_PLAYBACK_BUTTONS.every(id => hiddenSet.has(id))
    && hiddenPlaybackButtons.length === MINIMAL_HIDDEN_PLAYBACK_BUTTONS.length;
  const minimalTile: QuickTile =
    { id: "minimalView", label: isMinimalView ? tr("settings.restoreScreenButtons") : tr("settings.minimalView"), ariaLabel: isMinimalView ? tr("settings.restoreScreenButtons") : tr("settings.minimalView"), icon: isMinimalView ? <IRefresh size={18} /> : <IEyeOff size={18} />, active: isMinimalView, toggle: true, onClick: () => { triggerHaptic("tap"); setHiddenPlaybackButtons(isMinimalView ? [] : [...MINIMAL_HIDDEN_PLAYBACK_BUTTONS]); } };
  const slots: (QuickTile | null)[] = [
    episodeTile, swipeTile, replayTile,    // 第 1 行：选集 / 划切集 / 重播本集
    muteTile, commentsTile, pipTile,       // 第 2 行：取消静音 / 弹幕 / 小窗播放（预留）
    lockTile, likeTile, favoriteTile,      // 第 3 行：锁定屏幕 / 点赞 / 收藏
    downloadTile, hdTile, fitTile,          // 第 4 行：下载 / 优先高清磁贴 / 画面尺寸磁贴
    rateTile, skipTile, fullscreenTile,                   // 第 5 行：倍速磁贴 / 跳过本剧磁贴 / 全屏磁贴
    skipIntroOutroTile, backgroundPlayTile, minimalTile,   // 第 6 行：跳过头尾 / 后台播放 / 极简画面切换
  ];

  return <div className="playback-settings-sheet" data-sheet-body="">
    <header className="playback-settings-header">
      <h2>{tr("feed.playbackSettings")}</h2>
      <Button aria-label={tr("feed.closePlaybackSettings")} className="ios-icon-button" onClick={onClose}><IClose size={18} /></Button>
    </header>
    <div className="playback-settings-list">
      <div className="playback-quick-grid" data-tile-count={slots.length} role="group" aria-label={tr("feed.quickActions")}>
        {slots.map((tile, i) =>
          tile ? (
            <QuickTileButton
              key={tile.id}
              tile={tile}
              hidden={tile.hideKey ? hiddenPlaybackButtons.includes(tile.hideKey) : false}
              onToggleHide={toggleHidden}
            />
          ) : (
            <span key={`slot-empty-${i}`} data-quick-slot={i} aria-hidden="true" className="playback-quick-tile ios-button is-empty" />
          )
        )}
      </div>
      {hasMedia && (
        <Surface className="ios-setting-group playback-settings-group">
          {qualityOptions && qualityOptions.length >= 2 && onSelectQuality && (
            <div className="ios-settings-row playback-setting-row playback-setting-rate-row">
              <span className="ios-setting-icon"><IBoltF size={16} /></span>
              <div className="playback-setting-copy flex-1 min-w-0">
                <div className="playback-setting-title text-[14px] text-on">{tr("player.quality")}</div>
              </div>
              <div className="playback-setting-qualities scroll-x" role="group" aria-label={tr("player.quality")}>
                <div className="ios-segmented-items playback-quality-pills">
                  {qualityOptions.map((opt) => {
                    const active = opt.id === activeQualityId;
                    const showBadge = Boolean(opt.badge && opt.badge !== opt.label);
                    return (
                      <Button
                        key={opt.id}
                        type="button"
                        className={`playback-rate-pill playback-quality-pill pressable${active ? " is-active" : ""}`}
                        aria-pressed={active}
                        aria-label={tr("feed.currentQuality", opt.label)}
                        onClick={() => {
                          triggerHaptic("tap");
                          onSelectQuality(opt);
                        }}
                      >
                        <span>{opt.label}</span>
                        {showBadge && <span className="playback-quality-pill-badge">{opt.badge}</span>}
                      </Button>
                    );
                  })}
                </div>
              </div>
            </div>
          )}
        </Surface>
      )}
      {onOpenHandoff && (
        <Button type="button" onClick={onOpenHandoff} className="playback-handoff-btn pressable">
          <LanHandoffIcon size={16} />
          <span>{tr("lan.handoffTitle")}</span>
        </Button>
      )}
      {skipIntroOutroOpen && (
        <SkipIntroOutroSetting open={skipIntroOutroOpen} onClose={() => setSkipIntroOutroOpen(false)} />
      )}
    </div>
  </div>;
}
