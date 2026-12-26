import { useCallback, useEffect, useRef, useState, type PointerEvent as ReactPointerEvent, type ReactNode } from "react";
import { Button, SegmentedControl, Surface } from "../../shared/ui/ios/controls";
import { Toggle } from "../../shared/ui/ui";
import {
  IBoltF, ICast, IClock, IClose, IComment, IExpand, IEyeOff, IFilm, IHeart, IHeartF,
  IList, ILockF, IMoon, INext, IRefresh, IStar, IStarF, IVertSwap, IVol, IVolMute, IHome,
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
import SleepTimerSetting from "../settings/SleepTimerSetting";
import { formatSleepRemaining, toggleSleepTimer, useSleepTimer } from "../../shared/model/sleepTimer";

const RATES = [0.5, 0.75, 1, 1.25, 1.5, 2, 3] as const;

/** 鼠标长按阈值（ms）：原地长按直接切换首页对应控件显隐（旧行为）。 */
const TILE_LONG_PRESS_MS = 520;
/** 触屏长按抬起阈值（ms）：到时后磁贴「抬起」进入排序预备态——原地松手=切显隐，继续移动=拖拽排序。 */
const TILE_TOUCH_ARM_MS = 400;
/** 触屏抬起后进入拖拽所需位移（px）。 */
const TILE_DRAG_SLOP_PX = 12;
/** 鼠标按下即拖所需位移（px）。 */
const TILE_MOUSE_DRAG_SLOP_PX = 4;
/** 触屏长按到期前累计位移超过该值（px）判定为滚动意图并放弃手势；小于它的指尖抖动不影响抬起。 */
const TILE_SCROLL_ABANDON_PX = 16;

/** 命中测试：返回指针下的磁贴 id（拖拽中的磁贴 `pointer-events:none`，不会挡住命中）。 */
function hitTileAt(x: number, y: number): string | null {
  if (typeof document === "undefined") return null;
  const el = document.elementFromPoint(x, y);
  const tile = el instanceof Element ? el.closest(".playback-quick-tile") : null;
  return tile?.getAttribute("data-quick-action") || null;
}

/** 播放设置面板磁贴：短按执行原有动作；长按/拖拽（显隐切换与排序）由面板手势引擎统一处理。
 *  隐藏态以降透明度+虚线边框+右上角「隐藏」角标区分；拖拽中的磁贴加 `is-dragging` 抬升态。 */
function QuickTileButton({ tile, hidden, dragging, onPointerDown, onActivate }: {
  tile: QuickTile; hidden: boolean; dragging: boolean;
  onPointerDown: (tile: QuickTile, e: ReactPointerEvent<HTMLButtonElement>) => void;
  onActivate: (tile: QuickTile) => void;
}) {
  // 带长按语义（显隐键/自带动作）的磁贴即使动作禁用也不挂原生 disabled：
  // 原生 disabled 按钮会吞掉 pointer 事件导致无法长按隐藏（如「跳过本剧」无下一条时）。
  // 动作禁用改由 activateTile 拦截短按，视觉用 is-action-disabled 复刻 :disabled 的置灰。
  const gestureAlive = Boolean(tile.hideKey) || Boolean(tile.onLongPress);
  return (
    <Button
      type="button"
      data-quick-action={tile.id}
      disabled={tile.disabled && !gestureAlive}
      aria-disabled={tile.disabled && gestureAlive ? true : undefined}
      aria-busy={tile.busy}
      aria-pressed={tile.toggle ? tile.active : undefined}
      aria-label={tile.ariaLabel ?? tile.label}
      onClick={() => onActivate(tile)}
      onPointerDown={(e) => onPointerDown(tile, e)}
      onContextMenu={(e) => { e.preventDefault(); }}
      className={`playback-quick-tile pressable${tile.active ? " is-on" : ""}${tile.tone ? ` is-${tile.tone}` : ""}${hidden ? " is-hidden-control" : ""}${dragging ? " is-dragging" : ""}${tile.disabled && gestureAlive ? " is-action-disabled" : ""}`}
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
  /** 无首页显隐键的磁贴可自带长按动作（如「定时关闭」长按开/关定时）；与拖拽排序共用同一抬起判定。 */
  onLongPress?: () => void;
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
  /** 投屏入口（原生 DLNA 可用时传入）与在播状态。 */
  onCast?: () => void;
  castActive?: boolean;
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
  onOpenHandoff, onClose,
  onCast, castActive = false,
}: PlaybackSettingsPanelProps) {
  const { hiddenPlaybackButtons, setHiddenPlaybackButtons, playbackTileOrder, setPlaybackTileOrder, loopPlay, setLoopPlay } = usePreferences();
  const toggleHidden = useCallback((id: PlaybackButton) => {
    setHiddenPlaybackButtons(hiddenPlaybackButtons.includes(id)
      ? hiddenPlaybackButtons.filter((x) => x !== id)
      : [...hiddenPlaybackButtons, id]);
  }, [hiddenPlaybackButtons, setHiddenPlaybackButtons]);
  // —— 磁贴拖拽排序：指针状态全部走 ref，监听器随手势创建/销毁，避免闭包过期 ——
  const [dragId, setDragId] = useState<string | null>(null);
  const suppressClickRef = useRef(false);
  const orderRef = useRef<string[]>(playbackTileOrder);
  orderRef.current = playbackTileOrder;
  const toggleHiddenRef = useRef(toggleHidden);
  toggleHiddenRef.current = toggleHidden;
  /** 长按原地松手要执行的动作：有显隐键切显隐，否则执行磁贴自带动作。 */
  const longPressRef = useRef<(tile: QuickTile) => void>(() => {});
  longPressRef.current = (tile: QuickTile) => {
    triggerHaptic("tap");
    if (tile.hideKey) toggleHiddenRef.current(tile.hideKey);
    else tile.onLongPress?.();
  };
  const hasLongPress = (tile: QuickTile) => Boolean(tile.hideKey) || Boolean(tile.onLongPress);
  const endGestureRef = useRef<(() => void) | null>(null);
  useEffect(() => () => endGestureRef.current?.(), []);

  const beginTileGesture = useCallback((tile: QuickTile, e: ReactPointerEvent<HTMLButtonElement>) => {
    if (typeof window === "undefined") return;
    if (e.pointerType === "mouse" && e.button !== 0) return;
    endGestureRef.current?.();
    // 上一手势可能残留抑制位（如 pointercancel 后无尾随 click），新 pointerdown 起手先复位
    suppressClickRef.current = false;
    const touchLike = e.pointerType !== "mouse";
    const g = {
      tile,
      pointerId: e.pointerId,
      pointerType: e.pointerType,
      startX: e.clientX,
      startY: e.clientY,
      lastX: e.clientX,
      lastY: e.clientY,
      canHide: hasLongPress(tile),
      armed: false,
      dragging: false,
      timer: null as number | null,
    };
    let ended = false;
    const clearTimer = () => {
      if (g.timer !== null) { window.clearTimeout(g.timer); g.timer = null; }
    };
    const finish = () => {
      if (ended) return;
      ended = true;
      clearTimer();
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
      window.removeEventListener("pointercancel", onCancel);
      window.removeEventListener("touchmove", onTouchMove);
      setDragId(null);
      endGestureRef.current = null;
    };
    const movedFar = (x: number, y: number) =>
      Math.hypot(x - g.startX, y - g.startY) > (touchLike ? TILE_DRAG_SLOP_PX : TILE_MOUSE_DRAG_SLOP_PX);
    const trySwap = (x: number, y: number) => {
      const hitId = hitTileAt(x, y);
      if (!hitId || hitId === g.tile.id) return;
      // 与目标磁贴「交换落位」（安卓桌面摆图标语义）：被拖磁贴永远落在手指所在格。
      // 不用「插入到目标前」：那会在向右/向下（目标索引更大）时因先移除自身而原地不动或偏左一格，
      // 上下往返时还会累积方向漂移。
      const next = [...orderRef.current];
      const i = next.indexOf(g.tile.id);
      const j = next.indexOf(hitId);
      if (i < 0 || j < 0) return;
      next[i] = hitId;
      next[j] = g.tile.id;
      orderRef.current = next;
      setPlaybackTileOrder(next);
      triggerHaptic("tap");
    };
    const onMove = (ev: PointerEvent) => {
      if (ev.pointerId !== g.pointerId) return;
      g.lastX = ev.clientX;
      g.lastY = ev.clientY;
      if (!g.armed && !g.dragging) {
        // 鼠标按下即拖直接进排序；触屏长按窗口内不提前放弃（指尖抖动是常态），
        // 滚动接管由浏览器发 pointercancel 中止，到期时再按累计位移判定抬起或放弃
        if (!touchLike && movedFar(ev.clientX, ev.clientY)) {
          clearTimer();
          g.dragging = true;
          suppressClickRef.current = true;
          setDragId(g.tile.id);
        }
        return;
      }
      if (!g.dragging && movedFar(ev.clientX, ev.clientY)) g.dragging = true;
      if (g.dragging) {
        ev.preventDefault();
        trySwap(ev.clientX, ev.clientY);
      }
    };
    const onUp = (ev: PointerEvent) => {
      if (ev.pointerId !== g.pointerId) return;
      if (g.armed && !g.dragging) {
        // 长按抬起后原地松手：提交显隐切换或磁贴自带的长按动作（抑制位在抬起时已置）
        if (g.canHide) longPressRef.current(g.tile);
      } else if (g.dragging) {
        suppressClickRef.current = true;
      }
      finish();
    };
    const onCancel = (ev: PointerEvent) => {
      if (ev.pointerId !== g.pointerId) return;
      if (g.armed || g.dragging) suppressClickRef.current = true;
      finish();
    };
    // 触屏排序期间阻止浏览器滚动接管（touch-action 手势中途不可变更，只能非被动拦截 touchmove）
    const onTouchMove = (ev: TouchEvent) => {
      if (g.armed || g.dragging) ev.preventDefault();
    };
    g.timer = window.setTimeout(() => {
      g.timer = null;
      if (!touchLike) {
        if (g.canHide) {
          suppressClickRef.current = true;
          longPressRef.current(g.tile);
        }
        finish();
        return;
      }
      // 到期前已明显移动：判定为滚动意图，放弃手势并放行滚动
      if (Math.hypot(g.lastX - g.startX, g.lastY - g.startY) > TILE_SCROLL_ABANDON_PX) {
        finish();
        return;
      }
      g.armed = true;
      suppressClickRef.current = true;
      triggerHaptic("tap");
      setDragId(g.tile.id);
    }, touchLike ? TILE_TOUCH_ARM_MS : TILE_LONG_PRESS_MS);
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
    window.addEventListener("pointercancel", onCancel);
    window.addEventListener("touchmove", onTouchMove, { passive: false });
    endGestureRef.current = finish;
  }, [setPlaybackTileOrder]);

  const activateTile = useCallback((tile: QuickTile) => {
    if (suppressClickRef.current) { suppressClickRef.current = false; return; }
    if (tile.disabled) return;
    tile.onClick();
  }, []);
  // 「跳过头尾」磁贴短按打开的设置弹窗（受控），读写同一份 skipIntroSecs/skipOutroSecs 偏好。
  const [skipIntroOutroOpen, setSkipIntroOutroOpen] = useState(false);
  // 「定时关闭」磁贴短按打开的设置弹窗（受控）；倒计时状态与持久化时长走模块级 sleepTimer。
  const [sleepTimerOpen, setSleepTimerOpen] = useState(false);
  const sleepTimer = useSleepTimer();
  // 每个功能磁贴构造为「有则给 tile、无则 null」；null 不参与排序渲染，按用户持久化顺序紧凑排布。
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
  // 「循环播放」磁贴（原「重播本集」位）：开启后本集播完自动从头重播、不切下一集；持久化走 loopPlay 偏好。
  const loopTile: QuickTile | null =
    hasMedia && !playbackDisabled
      ? { id: "replay", label: tr("feed.loopPlay"), ariaLabel: tr("feed.loopPlay"), icon: <IRefresh size={18} />, active: loopPlay, toggle: true, onClick: () => { triggerHaptic("tap"); setLoopPlay(!loopPlay); } }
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

  // 面板磁贴按用户持久化顺序紧凑排布（3 列网格）：order 为规范键全量列表，
  // 当前上下文缺位的磁贴跳过，新增磁贴按默认序补尾；「投送到其他设备」不在网格内，不参与排序。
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
  // 「投屏」磁贴：短按打开设备列表（与全屏/竖屏顶栏同一 openCastModal），长按沿用「点赞」那套切显隐与拖拽排序。
  const castTile: QuickTile | null = onCast
    ? { id: "cast", hideKey: "cast", label: tr("player.cast"), ariaLabel: tr("player.cast"), icon: <ICast size={18} />, active: castActive, toggle: true, onClick: () => { triggerHaptic("tap"); onCast(); } }
    : null;
  // 「定时关闭」磁贴常驻：倒计时中显示剩余时间并高亮，未倒计时显示功能名，短按打开设置弹窗。
  const sleepRemaining = formatSleepRemaining(sleepTimer.remainingMs);
  // 长按原地松手 = 开/关定时（开启沿用上次时长，从未设置则 60 分钟；关闭只停表不清时长）；
  // 长按后继续拖动仍是排序，短按打开设置弹窗。
  const sleepTimerTile: QuickTile =
    { id: "sleepTimer", label: sleepTimer.running ? sleepRemaining : tr("settings.sleepTimer"), ariaLabel: sleepTimer.running ? tr("settings.sleepTimerRemaining", sleepRemaining) : tr("settings.sleepTimer"), icon: <IMoon size={18} />, active: sleepTimer.running, toggle: true, onClick: () => setSleepTimerOpen(true), onLongPress: () => toggleSleepTimer() };
  // 「极简画面 / 恢复画面」切换磁贴：非极简态点击应用 MINIMAL_HIDDEN 预设，极简态点击还原（与设置页原两颗按钮同逻辑）。
  const hiddenSet = new Set(hiddenPlaybackButtons);
  const isMinimalView = MINIMAL_HIDDEN_PLAYBACK_BUTTONS.every(id => hiddenSet.has(id))
    && hiddenPlaybackButtons.length === MINIMAL_HIDDEN_PLAYBACK_BUTTONS.length;
  const minimalTile: QuickTile =
    { id: "minimalView", label: isMinimalView ? tr("settings.restoreScreenButtons") : tr("settings.minimalView"), ariaLabel: isMinimalView ? tr("settings.restoreScreenButtons") : tr("settings.minimalView"), icon: isMinimalView ? <IRefresh size={18} /> : <IEyeOff size={18} />, active: isMinimalView, toggle: true, onClick: () => { triggerHaptic("tap"); setHiddenPlaybackButtons(isMinimalView ? [] : [...MINIMAL_HIDDEN_PLAYBACK_BUTTONS]); } };
  const tilesById = new Map<string, QuickTile>();
  // 槽位键仍为 replay，保持用户既有磁贴排序持久化不变。
  for (const t of [episodeTile, swipeTile, loopTile, muteTile, commentsTile, pipTile,
    lockTile, likeTile, favoriteTile, castTile, downloadTile, hdTile, fitTile,
    rateTile, skipTile, fullscreenTile, skipIntroOutroTile, sleepTimerTile, backgroundPlayTile, minimalTile]) {
    if (t) tilesById.set(t.id, t);
  }
  const orderedTiles: QuickTile[] = [];
  const placed = new Set<string>();
  for (const id of playbackTileOrder) {
    const t = tilesById.get(id);
    if (t && !placed.has(id)) { placed.add(id); orderedTiles.push(t); }
  }
  for (const t of tilesById.values()) {
    if (!placed.has(t.id)) orderedTiles.push(t);
  }

  return <div className="playback-settings-sheet" data-sheet-body="">
    <header className="playback-settings-header">
      <h2>{tr("feed.playbackSettings")}</h2>
      <Button aria-label={tr("feed.closePlaybackSettings")} className="ios-icon-button" onClick={onClose}><IClose size={18} /></Button>
    </header>
    <div className="playback-settings-list">
      <div className="playback-quick-grid" data-tile-count={orderedTiles.length} role="group" aria-label={tr("feed.quickActions")}>
        {orderedTiles.map((tile) => (
          <QuickTileButton
            key={tile.id}
            tile={tile}
            hidden={tile.hideKey ? hiddenPlaybackButtons.includes(tile.hideKey) : false}
            dragging={dragId === tile.id}
            onPointerDown={beginTileGesture}
            onActivate={activateTile}
          />
        ))}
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
      {sleepTimerOpen && (
        <SleepTimerSetting open={sleepTimerOpen} onClose={() => setSleepTimerOpen(false)} />
      )}
    </div>
  </div>;
}
