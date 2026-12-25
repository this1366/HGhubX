export const UPDATE_DISMISSED_KEY = "hghubx_update_dismissed_v1";

export const STORAGE_KEYS = {
  app: "hghubx_app_v1",
  swipeEp: "hghubx_swipe_ep_v2",
  theme: "hghubx_theme",
  autoLine: "hghubx_auto_line",
  locale: "hghubx_locale",
  haptic: "hghubx_haptic_v1",
  homePages: "hghubx_home_pages_v1",
  tagsCache: "hghubx_tags_cache_v1",
  sourceLibrary: "hghubx_source_library_v1",
  sourceOrganization: "hghubx_source_organization_v1",
  sourceChecks: "hghubx_source_checks_v1",
  favoriteDetails: "hghubx_favorite_details_v1",
  updateDismissed: UPDATE_DISMISSED_KEY,
  localeBarDismissed: "hghubx_locale_bar_dismissed_v1",
  lanBgSync: "hghubx_lan_bg_sync_v1",
  androidUiStyle: "hghubx_android_ui_style_v1",
  dynamicColor: "hghubx_dynamic_color_v1",
  dynamicColorStyle: "hghubx_dynamic_color_style_v1",
  dynamicColorSpec: "hghubx_dynamic_color_spec_v1",
  dynamicColorCache: "hghubx_dynamic_color_cache_v1",
  backgroundPlay: "hghubx_bg_play_v1",
  autoPip: "hghubx_auto_pip_v1",
  recentSources: "hghubx_recent_sources_v1",
  sourceCoverAspect: "hghubx_source_cover_aspect_v1",
  portraitDock: "hghubx_portrait_dock",
  playbackRate: "hghubx_playback_rate_v1",
  webdavPayloadHash: "hghubx_webdav_payload_hash_v1",
  webdavCatHashes: "hghubx_webdav_cat_hashes_v1",
  hideNavLabels: "hghubx_hide_nav_labels_v1",
  downloadConcurrency: "hghubx_dl_concurrency_v1",
  searchMode: "hghubx_search_mode_v1",
  searchGroupId: "hghubx_search_group_id_v1",
  sleepTimerMinutes: "hghubx_sleep_timer_minutes_v1",
} as const;

type StorageKey = typeof STORAGE_KEYS[keyof typeof STORAGE_KEYS];

// 旧名称仅用于升级迁移，运行期始终向 HGhubX 的键写入。
const LEGACY_KEYS: Partial<Record<StorageKey, string>> = {
  hghubx_app_v1: "hghub_app_v1",
  hghubx_swipe_ep_v2: "hghub_swipe_ep_v2",
  hghubx_theme: "hghub_theme",
  hghubx_auto_line: "hg.autoLine",
};

const cleanedLegacyKeys = new Set<string>();

/** 新键优先；确认旧数据已写入新键后才删除旧键。存储写入失败仍可读取旧数据。 */
export function readStorage(key: StorageKey): string | null {
  try {
    const legacyKey = LEGACY_KEYS[key];
    const current = localStorage.getItem(key);
    if (!legacyKey) return current;
    if (current !== null) {
      if (!cleanedLegacyKeys.has(legacyKey)) {
        try {
          if (localStorage.getItem(legacyKey) !== null) {
            localStorage.removeItem(legacyKey);
          }
          cleanedLegacyKeys.add(legacyKey);
        } catch { /* 下次启动重试清理 */ }
      }
      return current;
    }
    if (cleanedLegacyKeys.has(legacyKey)) return null;
    const legacy = localStorage.getItem(legacyKey);
    if (legacy === null) {
      cleanedLegacyKeys.add(legacyKey);
      return null;
    }
    try {
      localStorage.setItem(key, legacy);
      if (localStorage.getItem(key) === legacy) {
        localStorage.removeItem(legacyKey);
        cleanedLegacyKeys.add(legacyKey);
      }
    } catch { /* 配额不足或禁止写入时保留旧数据，下次启动重试 */ }
    return legacy;
  } catch {
    return null;
  }
}

/** 读取用户已选择「此版忽略」的应用更新版本标识；存储不可用时安全返回空串。 */
export function readDismissedUpdateTag(): string {
  try {
    return (localStorage.getItem(UPDATE_DISMISSED_KEY) ?? "").trim();
  } catch {
    return "";
  }
}

/** 写入已忽略的应用更新版本标识（空串时清除）；存储异常时静默忽略。 */
export function writeDismissedUpdateTag(tag: string): void {
  const normalized = tag.trim();
  try {
    if (normalized) localStorage.setItem(UPDATE_DISMISSED_KEY, normalized);
    else localStorage.removeItem(UPDATE_DISMISSED_KEY);
  } catch {
    /* 隐私模式或存储受限时保持内存态生效 */
  }
}

/** 读取底部语言快捷条收起状态；存储不可用时安全返回 false。 */
export function readLocaleBarDismissed(): boolean {
  try {
    return localStorage.getItem(STORAGE_KEYS.localeBarDismissed) === "1";
  } catch {
    return false;
  }
}

/** 写入底部语言快捷条收起状态；存储异常时静默忽略。 */
export function writeLocaleBarDismissed(dismissed: boolean): void {
  try {
    if (dismissed) localStorage.setItem(STORAGE_KEYS.localeBarDismissed, "1");
    else localStorage.removeItem(STORAGE_KEYS.localeBarDismissed);
  } catch {
    /* 隐私模式或存储受限时保持内存态生效 */
  }
}

/** 读取局域网互联后台已配对同步监听开关（默认关闭）；存储不可用时安全返回 false。 */
export function readLanBgSync(): boolean {
  try {
    return localStorage.getItem(STORAGE_KEYS.lanBgSync) === "1";
  } catch {
    return false;
  }
}

/** 写入局域网互联后台已配对同步监听开关；存储异常时静默忽略。 */
export function writeLanBgSync(enabled: boolean): void {
  try {
    if (enabled) localStorage.setItem(STORAGE_KEYS.lanBgSync, "1");
    else localStorage.removeItem(STORAGE_KEYS.lanBgSync);
  } catch {
    /* 隐私模式或存储受限时保持内存态生效 */
  }
}

/** 读取 Android Material You 动态取色偏好（默认开启，仅在支持的设备上生效）；存储不可用时安全返回 true。 */
export function readDynamicColorEnabled(): boolean {
  try {
    const raw = localStorage.getItem(STORAGE_KEYS.dynamicColor);
    return raw !== "0" && raw !== "false";
  } catch {
    return true;
  }
}

export const ANDROID_UI_STYLES = ["md3", "classic"] as const;
export type AndroidUiStyle = (typeof ANDROID_UI_STYLES)[number];
export const DEFAULT_ANDROID_UI_STYLE: AndroidUiStyle = "md3";

export function normalizeAndroidUiStyle(raw: unknown): AndroidUiStyle {
  return raw === "classic" ? "classic" : DEFAULT_ANDROID_UI_STYLE;
}

/** 读取 Android 标准版界面风格偏好（默认 md3，可切换 classic 经典风格）；非法或存储不可用时回退 md3。 */
export function readAndroidUiStyle(): AndroidUiStyle {
  try {
    return normalizeAndroidUiStyle(localStorage.getItem(STORAGE_KEYS.androidUiStyle));
  } catch {
    return DEFAULT_ANDROID_UI_STYLE;
  }
}

/** 写入 Android 标准版界面风格偏好；存储异常时静默忽略。 */
export function writeAndroidUiStyle(style: AndroidUiStyle): void {
  try {
    localStorage.setItem(STORAGE_KEYS.androidUiStyle, normalizeAndroidUiStyle(style));
  } catch {
    /* 隐私模式或存储受限时保持内存态生效 */
  }
}

/** 写入 Android Material You 动态取色偏好；存储异常时静默忽略。 */
export function writeDynamicColorEnabled(enabled: boolean): void {
  try {
    localStorage.setItem(STORAGE_KEYS.dynamicColor, enabled ? "1" : "0");
  } catch {
    /* 隐私模式或存储受限时保持内存态生效 */
  }
}

export const DYNAMIC_COLOR_STYLES = [
  "TonalSpot",
  "Neutral",
  "Vibrant",
  "Expressive",
  "Rainbow",
  "FruitSalad",
  "Monochrome",
  "Fidelity",
  "Content",
] as const;

export type DynamicColorStyle = (typeof DYNAMIC_COLOR_STYLES)[number];
export const DEFAULT_DYNAMIC_COLOR_STYLE: DynamicColorStyle = "TonalSpot";

export const DYNAMIC_COLOR_SPECS = [
  "SPEC_2021",
  "SPEC_2025",
] as const;

export type DynamicColorSpec = (typeof DYNAMIC_COLOR_SPECS)[number];
export const DEFAULT_DYNAMIC_COLOR_SPEC: DynamicColorSpec = "SPEC_2025";

export function normalizeDynamicColorStyle(raw: unknown): DynamicColorStyle {
  if (typeof raw === "string") {
    const found = DYNAMIC_COLOR_STYLES.find((item) => item === raw);
    if (found) return found;
  }
  return DEFAULT_DYNAMIC_COLOR_STYLE;
}

/** 读取 Android Material You 色彩风格偏好（默认 TonalSpot）；非法或存储不可用时回退默认值。 */
export function readDynamicColorStyle(): DynamicColorStyle {
  try {
    return normalizeDynamicColorStyle(localStorage.getItem(STORAGE_KEYS.dynamicColorStyle));
  } catch {
    return DEFAULT_DYNAMIC_COLOR_STYLE;
  }
}

/** 写入 Android Material You 色彩风格偏好；存储异常时静默忽略。 */
export function writeDynamicColorStyle(style: DynamicColorStyle): void {
  try {
    localStorage.setItem(STORAGE_KEYS.dynamicColorStyle, normalizeDynamicColorStyle(style));
  } catch {
    /* 隐私模式或存储受限时保持内存态生效 */
  }
}

export function normalizeDynamicColorSpec(raw: unknown): DynamicColorSpec {
  if (typeof raw === "string") {
    const found = DYNAMIC_COLOR_SPECS.find((item) => item === raw);
    if (found) return found;
  }
  return DEFAULT_DYNAMIC_COLOR_SPEC;
}

/** 读取 Android Material You 色彩标准偏好（默认 SPEC_2025）；非法或存储不可用时回退默认值。 */
export function readDynamicColorSpec(): DynamicColorSpec {
  try {
    return normalizeDynamicColorSpec(localStorage.getItem(STORAGE_KEYS.dynamicColorSpec));
  } catch {
    return DEFAULT_DYNAMIC_COLOR_SPEC;
  }
}

/** 写入 Android Material You 色彩标准偏好；存储异常时静默忽略。 */
export function writeDynamicColorSpec(spec: DynamicColorSpec): void {
  try {
    localStorage.setItem(STORAGE_KEYS.dynamicColorSpec, normalizeDynamicColorSpec(spec));
  } catch {
    /* 隐私模式或存储受限时保持内存态生效 */
  }
}

/** 读取后台播放开关（默认关闭）；存储不可用时安全返回 false。 */
export function readBackgroundPlay(): boolean {
  try {
    return localStorage.getItem(STORAGE_KEYS.backgroundPlay) === "1";
  } catch {
    return false;
  }
}

/** 写入后台播放开关；存储异常时静默忽略。 */
export function writeBackgroundPlay(enabled: boolean): void {
  try {
    localStorage.setItem(STORAGE_KEYS.backgroundPlay, enabled ? "1" : "0");
  } catch {
    /* 隐私模式或存储受限时保持内存态生效 */
  }
}

/** 读取自动画中画开关（默认关闭）；仅显式开启（"1"）时返回 true，存储不可用时安全回退 false。 */
export function readAutoPip(): boolean {
  try {
    return localStorage.getItem(STORAGE_KEYS.autoPip) === "1";
  } catch {
    return false;
  }
}

/** 写入自动画中画开关；存储异常时静默忽略。 */
export function writeAutoPip(enabled: boolean): void {
  try {
    localStorage.setItem(STORAGE_KEYS.autoPip, enabled ? "1" : "0");
  } catch {
    /* 隐私模式或存储受限时保持内存态生效 */
  }
}

export type PortraitDockSide = "left" | "right";
export type PortraitDockPref = {
  side: PortraitDockSide;
  xRatio: number;
};

/** 读取桌面端竖屏高度最大化模式的水平停靠偏好；无记录、内容损坏或存储受限时返回 null。 */
export function readPortraitDockPref(): PortraitDockPref | null {
  try {
    const raw = localStorage.getItem(STORAGE_KEYS.portraitDock);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    const record = parsed as Record<string, unknown>;
    const side = record.side === "left" || record.side === "right" ? record.side : null;
    const xRatio = typeof record.xRatio === "number" && Number.isFinite(record.xRatio)
      ? Math.max(0, Math.min(1, record.xRatio))
      : null;
    if (!side || xRatio === null) return null;
    return { side, xRatio };
  } catch {
    return null;
  }
}

/** 写入桌面端竖屏高度最大化模式的水平停靠偏好；存储异常时静默忽略。 */
export function writePortraitDockPref(pref: PortraitDockPref): void {
  const side: PortraitDockSide = pref.side === "left" ? "left" : "right";
  const xRatio = Number.isFinite(pref.xRatio)
    ? Math.round(Math.max(0, Math.min(1, pref.xRatio)) * 10000) / 10000
    : (side === "left" ? 0 : 1);
  try {
    localStorage.setItem(STORAGE_KEYS.portraitDock, JSON.stringify({ side, xRatio }));
  } catch {
    /* 隐私模式或存储受限时保持内存态生效 */
  }
}

/** 允许持久化的倍速白名单（与播放设置面板一致）；无效值一律兜底为 1。 */
const PLAYBACK_RATES: readonly number[] = [0.5, 0.75, 1, 1.25, 1.5, 2, 3];

/** 读取持久化的播放倍速；无记录、损坏或非法值时回退 1。 */
export function readPlaybackRate(): number {
  try {
    const raw = localStorage.getItem(STORAGE_KEYS.playbackRate);
    if (raw == null) return 1;
    const parsed = Number(JSON.parse(raw) as unknown);
    return PLAYBACK_RATES.includes(parsed) ? parsed : 1;
  } catch {
    return 1;
  }
}

/** 写入播放倍速；非白名单值兜底为 1，存储异常静默忽略（保持内存态）。 */
export function writePlaybackRate(rate: number): void {
  const safe = PLAYBACK_RATES.includes(rate) ? rate : 1;
  try {
    localStorage.setItem(STORAGE_KEYS.playbackRate, JSON.stringify(safe));
  } catch {
    /* 隐私模式或存储受限时保持内存态生效 */
  }
}

/** 离线下载并发线数档位（1~5），默认 3 线。 */
export const DOWNLOAD_CONCURRENCY_TIERS = [1, 2, 3, 4, 5] as const;
export type DownloadConcurrency = (typeof DOWNLOAD_CONCURRENCY_TIERS)[number];
export const DEFAULT_DOWNLOAD_CONCURRENCY: number = 3;

/** 读取下载并发线数；非法或存储不可用时回退 3。 */
export function readDownloadConcurrency(): number {
  try {
    const raw = localStorage.getItem(STORAGE_KEYS.downloadConcurrency);
    if (raw == null) return DEFAULT_DOWNLOAD_CONCURRENCY;
    const parsed = Number(JSON.parse(raw) as unknown);
    return (DOWNLOAD_CONCURRENCY_TIERS as readonly number[]).includes(parsed)
      ? parsed
      : DEFAULT_DOWNLOAD_CONCURRENCY;
  } catch {
    return DEFAULT_DOWNLOAD_CONCURRENCY;
  }
}

/** 写入下载并发线数；越界值钳制到 1~5（默认 3），存储异常静默忽略。 */
export function writeDownloadConcurrency(n: number): void {
  const safe = (DOWNLOAD_CONCURRENCY_TIERS as readonly number[]).includes(n)
    ? n
    : DEFAULT_DOWNLOAD_CONCURRENCY;
  try {
    localStorage.setItem(STORAGE_KEYS.downloadConcurrency, JSON.stringify(safe));
  } catch {
    /* 隐私模式或存储受限时保持内存态生效 */
  }
}

export const SEARCH_MODES = ["current", "all"] as const;
export type SearchMode = typeof SEARCH_MODES[number];

/** 读取搜索范围模式（current 当前源 / all 全部源）；无记录默认 all（全部源）。 */
export function readSearchMode(): SearchMode {
  try {
    const raw = localStorage.getItem(STORAGE_KEYS.searchMode);
    const v = raw ? (JSON.parse(raw) as unknown) : null;
    return (SEARCH_MODES as readonly string[]).includes(String(v)) ? (v as SearchMode) : "all";
  } catch {
    return "all";
  }
}

/** 写入搜索范围模式；存储异常静默忽略。 */
export function writeSearchMode(mode: SearchMode): void {
  try { localStorage.setItem(STORAGE_KEYS.searchMode, JSON.stringify(mode)); } catch { /* ignore */ }
}

/** 允许记忆的定时关闭时长上限（分钟）。 */
export const SLEEP_TIMER_MAX_MINUTES = 180;

function clampSleepMinutes(raw: unknown): number {
  const n = typeof raw === "number" ? raw : Number(raw);
  if (!Number.isFinite(n)) return 0;
  return Math.max(0, Math.min(SLEEP_TIMER_MAX_MINUTES, Math.round(n)));
}

/** 读取上次选择的定时关闭时长（分钟）；0 = 关闭，无记录或非法回退 0。 */
export function readSleepTimerMinutes(): number {
  try {
    const raw = localStorage.getItem(STORAGE_KEYS.sleepTimerMinutes);
    return raw ? clampSleepMinutes(JSON.parse(raw) as unknown) : 0;
  } catch {
    return 0;
  }
}

/** 写入定时关闭时长；隐私模式或存储受限时仅内存态生效。 */
export function writeSleepTimerMinutes(minutes: number): void {
  try { localStorage.setItem(STORAGE_KEYS.sleepTimerMinutes, JSON.stringify(clampSleepMinutes(minutes))); } catch { /* ignore */ }
}

/** 读取上次选中的源分组 id；无记录或空返回 null（=不限分组/全部源）。 */
export function readSearchGroupId(): string | null {
  try {
    const raw = localStorage.getItem(STORAGE_KEYS.searchGroupId);
    if (!raw) return null;
    const v = JSON.parse(raw) as unknown;
    return typeof v === "string" && v ? v : null;
  } catch {
    return null;
  }
}

/** 写入选中的源分组 id（null 表示不限分组）；存储异常静默忽略。 */
export function writeSearchGroupId(id: string | null): void {
  try {
    if (id) localStorage.setItem(STORAGE_KEYS.searchGroupId, JSON.stringify(id));
    else localStorage.removeItem(STORAGE_KEYS.searchGroupId);
  } catch { /* ignore */ }
}

/** 读取上次成功上传的备份内容 SHA-256（去重用）；仅当坐标指纹与当前一致才返回，否则空串（换盘/目录/账号→旧基线失效→放行）。 */
export function readWebdavPayloadHash(scope: string): string {
  try {
    const raw = localStorage.getItem(STORAGE_KEYS.webdavPayloadHash);
    if (!raw) return "";
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object") return ""; // 旧版裸 hex（无坐标）→ 不匹配
    const o = parsed as { t?: unknown; hash?: unknown };
    if (o.t !== scope || typeof o.hash !== "string") return "";
    return /^[0-9a-f]{64}$/.test(o.hash) ? o.hash : "";
  } catch {
    return "";
  }
}

/** 写入成功上传的备份内容 SHA-256（绑定坐标指纹；存储异常静默忽略）。 */
export function writeWebdavPayloadHash(hash: string, scope: string): void {
  if (!/^[0-9a-f]{64}$/.test(hash)) return;
  try {
    localStorage.setItem(STORAGE_KEYS.webdavPayloadHash, JSON.stringify({ t: scope, hash }));
  } catch {
    /* ignore */
  }
}

/** 读取各分项上次成功上传的内容哈希表；仅当坐标指纹与当前一致才返回，否则空对象（换盘/目录→分项基线隔离）。 */
export function readWebdavCatHashes(scope: string): Record<string, string> {
  try {
    const raw = localStorage.getItem(STORAGE_KEYS.webdavCatHashes);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object") return {};
    const o = parsed as { t?: unknown; map?: unknown };
    if (o.t !== scope || !o.map || typeof o.map !== "object" || Array.isArray(o.map)) return {};
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(o.map as Record<string, unknown>)) {
      if (typeof v === "string" && /^[0-9a-f]{64}$/.test(v)) out[k] = v;
    }
    return out;
  } catch {
    return {};
  }
}

/** 写入各分项本次内容哈希表（绑定坐标指纹，与读取严格对称）。 */
export function writeWebdavCatHashes(map: Record<string, string>, scope: string): void {
  try {
    localStorage.setItem(STORAGE_KEYS.webdavCatHashes, JSON.stringify({ t: scope, map }));
  } catch {
    /* ignore quota */
  }
}

/** 清理指定视频源缓存的首页/标签总页数（同源更新、覆盖、回滚或移除后从第 1 页重新探索）。 */
export function clearHomePagesForSource(sourceId: string): void {
  const sid = sourceId.trim();
  if (!sid) return;
  try {
    const raw = localStorage.getItem(STORAGE_KEYS.homePages);
    if (raw === null) return;
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return;
    const feedKey = `feed:${sid}`;
    const tagPrefix = `tag:${sid}:`;
    let changed = false;
    const next: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
      if (k === feedKey || k.startsWith(tagPrefix)) {
        changed = true;
      } else {
        next[k] = v;
      }
    }
    if (!changed) return;
    localStorage.setItem(STORAGE_KEYS.homePages, JSON.stringify(next));
  } catch {
    /* 存储受限或内容损坏时保持原值 */
  }
}

export const RECENT_SOURCES_CHANGED_EVENT = "hg:recent-sources-changed";
const MAX_RECENT_SOURCES = 8;

function writeRecentSourceIds(ids: readonly string[]): void {
  try {
    if (!ids.length) {
      localStorage.removeItem(STORAGE_KEYS.recentSources);
    } else {
      localStorage.setItem(STORAGE_KEYS.recentSources, JSON.stringify({ version: 1, ids: ids.slice(0, MAX_RECENT_SOURCES) }));
    }
    if (typeof window !== "undefined") {
      window.dispatchEvent(new Event(RECENT_SOURCES_CHANGED_EVENT));
    }
  } catch {
    /* 存储受限时保持运行态正常 */
  }
}

export function readRecentSourceIds(): string[] {
  try {
    const raw = localStorage.getItem(STORAGE_KEYS.recentSources);
    if (!raw) return [];
    const parsed = JSON.parse(raw) as { version?: unknown; ids?: unknown } | null;
    if (!parsed || parsed.version !== 1 || !Array.isArray(parsed.ids)) return [];
    const seen = new Set<string>();
    const out: string[] = [];
    for (const item of parsed.ids) {
      if (typeof item !== "string") continue;
      const id = item.trim();
      if (!id || seen.has(id)) continue;
      seen.add(id);
      out.push(id);
      if (out.length >= MAX_RECENT_SOURCES) break;
    }
    return out;
  } catch {
    return [];
  }
}

export function recordRecentSourceId(sourceId: string | null | undefined): string[] {
  const sid = typeof sourceId === "string" ? sourceId.trim() : "";
  const current = readRecentSourceIds();
  if (!sid) return current;
  const next = [sid, ...current.filter((id) => id !== sid)].slice(0, MAX_RECENT_SOURCES);
  if (next.length === current.length && next.every((id, idx) => id === current[idx])) return current;
  writeRecentSourceIds(next);
  return next;
}

export function pruneRecentSourceIds(installedIds: ReadonlySet<string>): void {
  const current = readRecentSourceIds();
  if (!current.length) return;
  const next = current.filter((id) => installedIds.has(id));
  if (next.length === current.length) return;
  writeRecentSourceIds(next);
}
