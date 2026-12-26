import { N_ } from "../i18n";

export type PlaybackButtonMeta = {
  id: PlaybackButton;
  label: string;
  hint: string;
  alwaysVisible?: true;
};

/**
 * Mobile Feed on-screen controls that users can show or hide independently.
 * 「更多」(`settings`) is locked always-visible so hidden actions remain reachable
 * inside the Quick Control Center.
 */
export const PLAYBACK_BUTTONS = [
  { id: "like", label: N_("common.likes"), hint: N_("shared.portraitSideRailStillAvailableIn") },
  { id: "favorite", label: N_("common.favorites"), hint: N_("shared.portraitSideRailStillAvailableIn") },
  { id: "comments", label: N_("common.comments"), hint: N_("shared.portraitSideRailStillAvailableIn") },
  { id: "download", label: N_("offline.download"), hint: N_("shared.portraitSideRailStillAvailableIn") },
  { id: "episodePicker", label: N_("common.episodes"), hint: N_("shared.portraitAndFullscreenDockStill") },
  { id: "mute", label: N_("common.mute"), hint: N_("shared.portraitDockAndFullscreenTopRight") },
  { id: "swipeEpisode", label: N_("player.swipeForEpisodes"), hint: N_("shared.portraitDockStillAvailableInMore") },
  { id: "skipSeries", label: N_("feed.skipSeries"), hint: N_("shared.portraitDockStillAvailableInMore") },
  { id: "skipIntroOutro", label: N_("settings.skipIntroOutro"), hint: N_("shared.portraitDockStillAvailableInMore") },
  { id: "cast", label: N_("player.cast"), hint: N_("shared.portraitAndFullscreenTopRight") },
  { id: "backgroundPlay", label: N_("settings.backgroundPlay"), hint: N_("shared.portraitDockStillAvailableInMore") },
  { id: "fullscreen", label: N_("common.fullscreen"), hint: N_("shared.portraitAndFullscreenDockStill") },
  { id: "rate", label: N_("common.speed"), hint: N_("shared.fullscreenBarHoldVideoOrOpen") },
  { id: "preferHd", label: N_("feed.preferHd"), hint: N_("shared.portraitDockAndFullscreenTopRight") },
  { id: "lockControls", label: N_("feed.lockScreen"), hint: N_("shared.fullscreenTopRightAndCleanView") },
  { id: "settings", label: N_("common.more"), hint: N_("shared.alwaysKeptVisibleSoHiddenControls"), alwaysVisible: true },
] as const;

export type PlaybackButton = (typeof PLAYBACK_BUTTONS)[number]["id"];

export const MINIMAL_HIDDEN_PLAYBACK_BUTTONS: readonly PlaybackButton[] = [
  "like",
  "favorite",
  "comments",
  "episodePicker",
  "mute",
  "swipeEpisode",
  "rate",
  "lockControls",
  "preferHd",
  "download",
  "skipSeries",
  "fullscreen",
  "cast",
];

const playbackButtonIds = new Set<string>(PLAYBACK_BUTTONS.map(({ id }) => id));
const alwaysVisibleIds = new Set<string>(
  PLAYBACK_BUTTONS.filter(button => "alwaysVisible" in button && button.alwaysVisible).map(({ id }) => id),
);

export function isPlaybackButtonAlwaysVisible(id: PlaybackButton): boolean {
  return alwaysVisibleIds.has(id);
}

export function normalizeHiddenPlaybackButtons(raw: unknown): PlaybackButton[] {
  if (!Array.isArray(raw)) return [];
  return [...new Set(raw.filter(
    (value): value is PlaybackButton =>
      typeof value === "string" && playbackButtonIds.has(value) && !alwaysVisibleIds.has(value),
  ))];
}

/**
 * 「播放设置」面板磁贴的规范键与默认排序（行主序，与 PlaybackSettingsPanel 槽位同源）。
 * 用户长按拖拽后写入持久化偏好；「投送到其他设备」不在面板网格内，不参与排序。
 */
export const PLAYBACK_TILE_IDS = [
  "episodePicker", "swipeEpisode", "replay",
  "mute", "comments",
  "lockControls", "like", "favorite",
  "download", "preferHd", "portraitFit",
  "rate", "skipSeries", "fullscreen", "cast",
  "skipIntroOutro", "sleepTimer", "backgroundPlay", "minimalView",
] as const;

export type PlaybackTileId = (typeof PLAYBACK_TILE_IDS)[number];

const playbackTileIds = new Set<string>(PLAYBACK_TILE_IDS);

/** 归一化磁贴排序：只保留已知键并去重，缺失键按默认顺序补到末尾，保证列表恒为全量规范键。 */
export function normalizePlaybackTileOrder(raw: unknown): PlaybackTileId[] {
  const seen = new Set<PlaybackTileId>();
  const order: PlaybackTileId[] = [];
  if (Array.isArray(raw)) {
    for (const value of raw) {
      if (typeof value === "string" && playbackTileIds.has(value)) {
        const id = value as PlaybackTileId;
        if (!seen.has(id)) {
          seen.add(id);
          order.push(id);
        }
      }
    }
  }
  for (const id of PLAYBACK_TILE_IDS) {
    if (!seen.has(id)) order.push(id);
  }
  return order;
}
