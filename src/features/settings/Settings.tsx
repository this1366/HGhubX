import { Button, Input, SegmentedControl, TextArea } from "../../shared/ui/ios/controls";
import { Loader } from "../../shared/ui/ios/effects";
import { lazy, Suspense, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { api, hostOf, isAndroid, isMobile, isPictureEnhanceSupported, logLine, platform, type CacheStatsReport } from "../../shared/api/api";
import { formatUserError } from "../../shared/api/errorFormat";
import { useAccount, useHistory, useNavigationStack, usePreferences, useSourceState, useToast } from "../../shared/model/store";
import { sourceDisplayName } from "../../shared/model/sourceOrganization";
import { useSourceOrganization } from "../../shared/model/useSourceOrganization";
import { useHideNavLabels, writeHideNavLabels } from "../../shared/lib/navLabels";
import { PageCoveredContext } from "../../shared/model/pageVisibility";
import { clearFavoriteSnapshots } from "../../shared/model/favoriteDetailCache";
import * as coverCache from "../../shared/lib/coverCache";
import { ConfirmDialog, DialogHeader, Empty, Modal, Sheet, Toggle } from "../../shared/ui/ui";
import { usePrecacheSetting, updatePrecache } from "../offline/precache";
import { LocalSearchInput } from "../../shared/ui/LocalSearchInput";
import { ScrollEdgeButtons } from "../../shared/ui/ScrollEdgeButtons";
import { LanInterconnectIcon } from "./lan/lanIcons";
import ContentPreferencesSettings from "./ContentPreferencesSettings";
import SettingsSection from "./SettingsSection";
import SettingsDisclosure from "./SettingsDisclosure";
import { useAppUpdate } from "../../shared/model/appUpdater";
import { USAGE_AGREEMENT_VERSION } from "../../shared/storage/usageAgreement";
import { readDownloadConcurrency, writeDownloadConcurrency } from "../../shared/storage/storage";
import { autoLineEnabled, setAutoLine } from "../../shared/network/autoLine";
import { clearPlaybackLog, exportPlaybackLog, formatLogSize, initPlaybackLog, LOG_LIMIT_TIERS, refreshPlaybackLogStatus, setPlaybackLog, setPlaybackLogLimit, tracePlayback, usePlaybackLog } from "../../shared/diagnostics/playbackDiagnostics";
import { formatNetDiag, shortVerdict } from "../../shared/diagnostics/netDiagReport";
import { copyText } from "../../shared/lib/clipboard";
import { HAPTIC_LEVELS, setHapticLevel, triggerHaptic, useHapticLevel, type HapticLevel } from "../../shared/lib/haptics";
import {
  DYNAMIC_COLOR_SPECS,
  DYNAMIC_COLOR_STYLES,
  type DynamicColorSpec,
  type DynamicColorStyle,
} from "../../shared/lib/dynamicColor";
import { isAmbientGlowSupported } from "../playback/AmbientGlow";
import { isBalanceVolumeSupported } from "../playback/balanceVolume";
import { openAutostartSettings, openBatteryOptimizationSettings, queryBatteryOptimizationIgnored, requestAndroidNotificationPermission } from "../playback/mediaSession";
import { isNativePipSupported } from "../playback/nativePip";
import { useSettingsRowDrag } from "../../shared/ui/hooks/useSettingsRowDrag";
import { useSettingsGroupDrag } from "../../shared/ui/hooks/useSettingsGroupDrag";
import { DEFAULT_SETTINGS_GROUP_ORDER, DEFAULT_SETTINGS_ROW_SLOTS, isDefaultSettingsRowSlots, moveSettingsGroup, moveSettingsRowSlot } from "../../shared/model/settingsSections";
import { PictureEnhanceSetting } from "../playback/PictureEnhanceSetting";
import IdleControlsSetting from "./IdleControlsSetting";
import { useContentPreferences } from "../../shared/model/contentPreferences";
import { IBack, IBoltF, IBroom, IChevR, ICompress, IDesignSpec, IFileText, IFilm, IFilter, IGlobe, IHeadphones, IHome, IHistory, IInfo, ILayers, ILink, ILockF, IMoon, IPalette, IPip, IRefresh, ISearch, ISettings, IShare, ISpark, ISun, ISwatchBook, IVol, IVolMute } from "../../shared/ui/icons";
import { formatLocaleOptionSummary, getLocaleMeta, N_, setLocale, tr, trDynamic, useLocale } from "../../shared/i18n";
import { SourceSelect } from "../../shared/ui/SourceSelect";
import { matchSettingGroups, matchesDiagnosticsSearch, matchesPlaybackControlSearch, matchesWebdavSearch, SETTING_GROUP_TITLES, type SettingGroup } from "./settingsSearch";

const LinePicker = lazy(() => import("./LinePicker"));
const ProxySettings = lazy(() => import("./ProxySettings"));
const WebDavSyncSettings = lazy(() => import("../sync/WebDavSyncSettings"));
const SourceManager = lazy(() => import("./SourceManager"));
const SiteCookieManagerModal = lazy(() => import("./SiteCookieManagerModal"));
const LanInterconnect = lazy(() => import("./LanInterconnect"));
const UsageAgreementText = lazy(() => import("../../shared/ui/UsageAgreement").then((m) => ({ default: m.UsageAgreementText })));

function IShield({ size = 16 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor"
      strokeWidth={1.85} strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <path d="M12 3 5 6v6c0 4.5 3 7.8 7 9 4-1.2 7-4.5 7-9V6l-7-3Z" />
      <path d="m9.5 12.2 1.8 1.8 3.5-3.8" />
    </svg>
  );
}

const CACHE_LIMIT_TIERS = [5120, 16384, 32768, 0] as const;
/** 给可能较慢的后端 IPC（磁盘扫描/统计）加超时兜底：超时返回 undefined，避免卡住 UI 回填。 */
function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T | undefined> {
  return Promise.race([
    promise,
    new Promise<undefined>((resolve) => { window.setTimeout(() => resolve(undefined), ms); }),
  ]);
}
const DYNAMIC_COLOR_STYLE_GROUPS = [{
  options: DYNAMIC_COLOR_STYLES.map((style) => ({ value: style, label: style })),
}] as const;
const DYNAMIC_COLOR_SPEC_GROUPS = [{
  options: DYNAMIC_COLOR_SPECS.map((spec) => ({ value: spec, label: spec })),
}] as const;

function useDelayedUnmount(open: boolean): boolean {
  const [rendered, setRendered] = useState(open);
  useEffect(() => {
    if (open) {
      setRendered(true);
      return;
    }
    if (!rendered) return;
    const reduced = typeof window !== "undefined"
      && window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
    const timer = window.setTimeout(() => setRendered(false), reduced ? 0 : 220);
    return () => window.clearTimeout(timer);
  }, [open, rendered]);
  return open || rendered;
}

/** On narrow mobile phones, 4–5 option labels like "Categories" or "Unlimited" clip inside equal-width segmented tracks; use wrapping 44px filter pills instead. */
function SettingsOptionPicker({
  ariaLabel,
  activeIndex,
  options,
  desktopClassName = "w-full",
}: {
  ariaLabel: string;
  activeIndex: number;
  options: readonly { key: string | number; label: string; active: boolean; disabled?: boolean; onSelect: () => void }[];
  desktopClassName?: string;
}) {
  if (isMobile) {
    return (
      <div role="group" aria-label={ariaLabel} className="w-full flex flex-wrap gap-2">
        {options.map((opt) => (
          <Button
            key={opt.key}
            type="button"
            disabled={opt.disabled}
            aria-pressed={opt.active}
            onClick={opt.onSelect}
            className="ios-filter-pill is-toolbar-action min-h-11 px-3.5 text-[13px] whitespace-nowrap"
          >
            {opt.label}
          </Button>
        ))}
      </div>
    );
  }
  return (
    <SegmentedControl className={desktopClassName} aria-label={ariaLabel} activeIndex={activeIndex}>
      {options.map((opt) => (
        <Button
          key={opt.key}
          type="button"
          disabled={opt.disabled}
          aria-pressed={opt.active}
          onClick={opt.onSelect}
        >
          {opt.label}
        </Button>
      ))}
    </SegmentedControl>
  );
}

/* 独立设置页：由桌面侧栏或移动端「我的」进入。 */
export default function Settings({ onBack, wide, initialSection }: { onBack?: () => void; wide: boolean; initialSection?: "content" }) {
  const covered = useContext(PageCoveredContext);
  const locale = useLocale();
  const hapticLevel = useHapticLevel();
  const {
    theme, themePreference, setTheme,
    androidUiStyle, androidUiStyleSupported, setAndroidUiStyle,
    dynamicColor, dynamicColorSupported, setDynamicColor,
    dynamicColorStyle, setDynamicColorStyle,
    dynamicColorSpec, setDynamicColorSpec,
    muteOnStartup, setMuteOnStartup, preferHevc, setPreferHevc, balanceVolume, setBalanceVolume,
    startupTab, setStartupTab, ambientGlow, setAmbientGlow, skipIntroSecs, skipOutroSecs,
    hlsAdFilter, setHlsAdFilter,
    hiddenPlaybackButtons, oledGuard, setOledGuard, backgroundPlay, setBackgroundPlay, autoPip, setAutoPip,
    settingsRowSlots, setSettingsRowSlots,
    settingsGroupOrder, setSettingsGroupOrder, settingsGroupNames, setSettingsGroupName,
    strictSecurity, strictSecurityReady, securityPending, setStrictSecurity,
  } = usePreferences();
  const { favs } = useAccount();
  const initialGroup: SettingGroup | undefined = initialSection === "content" ? "playback" : undefined;
  const [openGroups, setOpenGroups] = useState(() => new Set<SettingGroup>(initialGroup ? [initialGroup] : []));
  const [activeGroup, setActiveGroup] = useState<SettingGroup>(initialGroup ?? "general");
  const hideNavLabels = useHideNavLabels();
  const [contentOpen, setContentOpen] = useState(initialSection === "content");
  const [searchQuery, setSearchQuery] = useState("");
  const [searchCollapsed, setSearchCollapsed] = useState(() => new Set<SettingGroup>());
  const [containerWide, setContainerWide] = useState(
    () => typeof window === "undefined" || (window.innerWidth >= 760 && window.innerHeight > 520),
  );
  const normalizedSearch = searchQuery.trim();
  const searchActive = normalizedSearch.length > 0;
  const wideDesktop = wide && containerWide;
  const masterDetail = wideDesktop && !searchActive;
  // 设置行跨组搬运：长按可拖行拖到任意分组即落位，悬停折叠组自动展开；搜索态禁用避免误排。
  const rowDrag = useSettingsRowDrag({
    enabled: !searchActive,
    onMove: (rowId, group, beforeRowId) => setSettingsRowSlots(moveSettingsRowSlot(settingsRowSlots, rowId, group, beforeRowId)),
    onExpandGroup: (group) => {
      if (masterDetail) { setActiveGroup(group as SettingGroup); return; }
      setOpenGroups((s) => (s.has(group as SettingGroup) ? s : new Set(s).add(group as SettingGroup)));
    },
  });
  // 后台播放白名单引导：仅在 Android 且开启后台播放时查询电池优化豁免状态，回前台时刷新。
  const [batteryIgnored, setBatteryIgnored] = useState<boolean | null>(null);
  useEffect(() => {
    if (backgroundPlay && isAndroid) setBatteryIgnored(queryBatteryOptimizationIgnored());
  }, [backgroundPlay]);
  useEffect(() => {
    if (!backgroundPlay || !isAndroid || typeof document === "undefined") return undefined;
    const onVis = () => { if (!document.hidden) setBatteryIgnored(queryBatteryOptimizationIgnored()); };
    document.addEventListener("visibilitychange", onVis);
    return () => document.removeEventListener("visibilitychange", onVis);
  }, [backgroundPlay]);
  // 大栏目长按：移动=拖动重排（CSS order），原地松手=改名弹窗。搜索态禁用。
  const [renamingGroup, setRenamingGroup] = useState<string | null>(null);
  const [renameValue, setRenameValue] = useState("");
  const groupDrag = useSettingsGroupDrag({
    enabled: !searchActive && !renamingGroup,
    order: settingsGroupOrder,
    onReorder: (group, beforeGroup) => setSettingsGroupOrder(moveSettingsGroup(settingsGroupOrder, group, beforeGroup)),
    onRename: (group) => { setRenamingGroup(group); setRenameValue(settingsGroupNames[group] ?? ""); },
  });
  const commitRename = () => {
    if (renamingGroup) setSettingsGroupName(renamingGroup, renameValue);
    setRenamingGroup(null);
  };
  const storageSubscribed = !covered && (
    masterDetail
      ? activeGroup === "storage"
      : searchActive
        ? !searchCollapsed.has("storage")
        : openGroups.has("storage")
  );
  const history = useHistory(storageSubscribed);
  const { capabilities, activeSource } = useSourceState();
  const { stack } = useNavigationStack();
  const toast = useToast();
  const { preferences: contentPrefs } = useContentPreferences();
  const [scrolled, setScrolled] = useState(false);
  const scrolledRef = useRef(false);
  const canCategory = capabilities.catalog.categories || capabilities.catalog.tags || capabilities.catalog.rankings || capabilities.catalog.authors || capabilities.posts || Boolean(activeSource?.catalog?.channels?.some((c) => (c.kind === "post" ? capabilities.posts : capabilities.catalog.categories)));
  const startupTabs = ([
    ...(capabilities.home ? [["home", tr("nav.home")] as const] : []),
    ...(canCategory ? [["category", tr("nav.categories")] as const] : []),
    ["profile", tr("nav.profile")] as const,
  ]);
  const [agreementOpen, setAgreementOpen] = useState(false);
  const [clearOpen, setClearOpen] = useState(false);
  const [cookieManagerOpen, setCookieManagerOpen] = useState(false);
  const [cookieSummary, setCookieSummary] = useState<{ sources: number; cookies: number } | null>(null);
  const [lineOpen, setLineOpen] = useState(false);
  const [lineVisited, setLineVisited] = useState(false);
  const [sourceOpen, setSourceOpen] = useState(false);
  const [lanOpen, setLanOpen] = useState(false);
  const [sourcesGroupVisited, setSourcesGroupVisited] = useState(false);
  const [networkGroupVisited, setNetworkGroupVisited] = useState(false);
  const [phSpareBGroupVisited, setPhSpareBGroupVisited] = useState(false);
  const sourceMounted = useDelayedUnmount(sourceOpen);
  useEffect(() => {
    if (lineOpen) setLineVisited(true);
  }, [lineOpen]);
  const [pairedCount, setPairedCount] = useState(0);
  const [lineBase, setLineBase] = useState("");
  const [lineLoaded, setLineLoaded] = useState(false);
  const [autoLineOn, setAutoLineOn] = useState(autoLineEnabled);
  const clearBusy = useRef(false);
  const [clearError, setClearError] = useState("");
  const [cacheInfo, setCacheInfo] = useState<CacheStatsReport | null>(null);
  const [cacheSavingLimit, setCacheSavingLimit] = useState(false);
  const pc = usePrecacheSetting();
  const [coverLimit, setCoverLimit] = useState<number>(() => coverCache.getLimit());
  const [coverStats, setCoverStats] = useState<coverCache.CoverStats>({ count: 0, bytes: 0 });
  const [coverSaving, setCoverSaving] = useState(false);
  const [dlConc, setDlConc] = useState<number>(() => readDownloadConcurrency());
  const [lineError, setLineError] = useState("");
  const [clearing, setClearing] = useState(false);
  const appUpdate = useAppUpdate();
  const playbackLog = usePlaybackLog();
  const [exportingLog, setExportingLog] = useState(false);
  const [logSavingLimit, setLogSavingLimit] = useState(false);
  const [clearLogOpen, setClearLogOpen] = useState(false);
  const [clearingLog, setClearingLog] = useState(false);
  const [clearLogError, setClearLogError] = useState("");
  const clearLogBusy = useRef(false);
  const [diagnosing, setDiagnosing] = useState(false);
  // 「诊断与日志」伸缩栏（仅 Android）：默认折叠，折叠态持久化（不搜改搜索命中时的强制展开）。
  const DIAG_EXPAND_KEY = "***";
  const [diagOpen, setDiagOpen] = useState(() => {
    try { return localStorage.getItem(DIAG_EXPAND_KEY) === "1"; } catch { return false; }
  });
  const toggleDiag = () => setDiagOpen((v) => {
    const n = !v;
    try { localStorage.setItem(DIAG_EXPAND_KEY, n ? "1" : "0"); } catch { /* ignore */ }
    return n;
  });
  const diagOpenEff = diagOpen || matchesDiagnosticsSearch(normalizedSearch);
  const [diagReport, setDiagReport] = useState<string | null>(null);
  const [copyingReport, setCopyingReport] = useState(false);
  const pageRef = useRef<HTMLDivElement>(null);
  const contentRef = useRef<HTMLDivElement>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  const scrollRafRef = useRef<number | null>(null);
  const searchInputRef = useRef<HTMLInputElement>(null);
  const railJumpUntil = useRef(0);
  const masterDetailRef = useRef(masterDetail);
  masterDetailRef.current = masterDetail;

  useLayoutEffect(() => {
    const el = pageRef.current;
    if (!el) return;
    const syncWidth = () => setContainerWide(el.clientWidth >= 760 && el.clientHeight > 520);
    syncWidth();
    if (typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(syncWidth);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  useEffect(() => {
    if (!wideDesktop) return;
    if (sourceOpen) {
      setSourceOpen(false);
      setActiveGroup("sources");
    }
    if (lanOpen) {
      setLanOpen(false);
      setActiveGroup("phSpareB");
    }
    if (contentOpen) {
      setContentOpen(false);
      setActiveGroup("playback");
    }
  }, [wideDesktop, sourceOpen, lanOpen, contentOpen]);

  useEffect(() => {
    if (isMobile) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.isComposing) return;
      const root = pageRef.current;
      if (!root || root.closest("[inert]")) return;
      if (document.querySelector(".ios-overlay.is-open")) return;
      const target = event.target as HTMLElement | null;
      const inEditable = Boolean(
        target && (
          target.tagName === "INPUT" ||
          target.tagName === "TEXTAREA" ||
          target.tagName === "SELECT" ||
          target.isContentEditable
        ),
      );
      const isFind = (event.ctrlKey || event.metaKey) && !event.altKey && event.key.toLowerCase() === "f";
      const isSlash = event.key === "/" && !event.ctrlKey && !event.metaKey && !event.altKey;
      const input = searchInputRef.current;
      if (!input) return;
      if (inEditable) {
        if (isFind && target === input) {
          event.preventDefault();
          event.stopPropagation();
          input.select();
        }
        return;
      }
      if (!isFind && !isSlash) return;
      event.preventDefault();
      event.stopPropagation();
      input.focus();
      input.select();
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, []);

  useEffect(() => {
    setSearchCollapsed(new Set());
  }, [normalizedSearch]);
  useEffect(() => {
    if (!initialGroup) return;
    setActiveGroup(initialGroup);
    setOpenGroups((previous) => (previous.has(initialGroup) ? previous : new Set(previous).add(initialGroup)));
    if (masterDetailRef.current) {
      scrollRef.current?.scrollTo({ top: 0, behavior: "instant" });
      return;
    }
    railJumpUntil.current = Date.now() + 450;
    const frame = requestAnimationFrame(() => {
      const target = contentRef.current?.querySelector<HTMLElement>(`#settings-${initialGroup}`);
      target?.scrollIntoView({ block: "start", behavior: "instant" });
      target?.querySelector<HTMLElement>(".ios-settings-trigger")?.focus({ preventScroll: true });
    });
    return () => cancelAnimationFrame(frame);
  }, [initialGroup]);

  const sourceOrganization = useSourceOrganization();
  const sourceHint = activeSource ? `${sourceDisplayName(activeSource, sourceOrganization)} v${activeSource.version}` : "";
  const readLine = useCallback(() => {
    api.lineState().then((state) => { setLineBase(state.base); setLineError(""); setLineLoaded(true); }).catch(() => setLineError(tr("settings.failedToReadLineTapTo")));
  }, []);
  const refreshPeers = useCallback(() => {
    void api.lanListPeers().then((list) => setPairedCount(list.length)).catch(() => {
      void api.tvPeerList().then((list) => setPairedCount(list.length)).catch(() => {});
    });
  }, []);
  const readCache = useCallback(() =>
    withTimeout(api.cacheStats(), 2500).then((s) => { if (s && typeof s.usedBytes === "number") setCacheInfo(s); }).catch(() => {}),
  []);
  const readCover = useCallback(() => withTimeout(coverCache.getStats(), 2000).then((s) => { if (s) setCoverStats(s); }).catch(() => {}), []);
  // 订阅封面缓存变化：capture 写入/淘汰/清空后无需重进设置页即可实时更新计数。
  useEffect(() => coverCache.subscribeCoverChange(() => { void readCover(); }), [readCover]);
  const readCookies = useCallback(() =>
    api.sourceCookieListAll()
      .then((list) => {
        const cookies = list.reduce((sum, item) => sum + (item.status.cookieCount || 0), 0);
        setCookieSummary({ sources: list.length, cookies });
      })
      .catch(() => {}),
  []);
  const formatCacheBytes = (bytes: number) => {
    if (bytes >= 1024 * 1024 * 1024) {
      return `${(bytes / (1024 * 1024 * 1024)).toFixed(bytes >= 10 * 1024 * 1024 * 1024 ? 1 : 2).replace(/\.0+$/, "")} GB`;
    }
    if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(bytes >= 10 * 1024 * 1024 ? 0 : 1)} MB`;
    if (bytes >= 1024) return `${Math.round(bytes / 1024)} KB`;
    return bytes > 0 ? "< 1 KB" : "0 KB";
  };
  const formatCacheLimitLabel = (mb: number) =>
    mb === 0 ? tr("settings.unlimited") : mb >= 1024 && mb % 1024 === 0 ? `${mb / 1024} GB` : `${mb} MB`;
  const formatCoverLimitLabel = (mb: number) => (mb === 0 ? tr("settings.coverCacheUnlimited") : mb >= 1024 && mb % 1024 === 0 ? `${mb / 1024} GB` : `${mb} MB`);
  const cacheLimitRaw = cacheInfo
    ? (cacheInfo.unlimited || cacheInfo.limitMb === 0 ? 0 : (cacheInfo.limitMb ?? Math.round(cacheInfo.limitBytes / (1024 * 1024))))
    : 0;
  // 旧档（256MB/512MB/1GB 等）安全映射为最近可用档（→ 5GB），超 32GB 归无限制，避免越界/回退空值。
  const cacheLimitMb = CACHE_LIMIT_TIERS.includes(cacheLimitRaw as typeof CACHE_LIMIT_TIERS[number])
    ? cacheLimitRaw
    : (cacheLimitRaw === 0 ? 0 : (CACHE_LIMIT_TIERS.find((mb) => mb > 0 && mb >= cacheLimitRaw) ?? 0));
  const cacheUnlimited = cacheLimitMb === 0;
  // 首屏只做轻量 IPC（配对数 / Cookie 摘要）；把磁盘缓存扫描、封面计数、日志初始化推迟到
  // 真正展开「存储」组时按需触发，避免进页瞬间抢占 WebView 主线程造成白屏转圈。
  useEffect(() => {
    let cancelled = false;
    let timerId: number | undefined;
    let idleId: number | undefined;
    const run = () => {
      if (cancelled) return;
      refreshPeers();
      void readCookies();
    };
    if (typeof window.requestIdleCallback === "function") {
      idleId = window.requestIdleCallback(run, { timeout: 220 });
    } else {
      timerId = window.setTimeout(run, 120);
    }
    return () => {
      cancelled = true;
      if (timerId !== undefined) window.clearTimeout(timerId);
      if (idleId !== undefined && typeof window.cancelIdleCallback === "function") {
        window.cancelIdleCallback(idleId);
      }
    };
  }, [refreshPeers, readCookies]);
  // 「存储」组进入/展开时才扫描体积/缓存/日志（带超时兜底），离开后不重复触发。
  useEffect(() => {
    if (!storageSubscribed) return;
    let cancelled = false;
    const timerId = window.setTimeout(() => {
      if (cancelled) return;
      void readCache();
      void readCover();
      void initPlaybackLog().then(() => refreshPlaybackLogStatus());
    }, 0);
    return () => { cancelled = true; window.clearTimeout(timerId); };
  }, [storageSubscribed, readCache, readCover]);
  useEffect(() => {
    const onCookiesUpdated = () => { void readCookies(); };
    window.addEventListener("hg:source-cookies-updated", onCookiesUpdated);
    return () => window.removeEventListener("hg:source-cookies-updated", onCookiesUpdated);
  }, [readCookies]);
  useEffect(() => {
    const syncNetwork = () => { if (capabilities.lines) readLine(); setAutoLineOn(autoLineEnabled()); };
    setAutoLineOn(autoLineEnabled());
    let rafId: number | null = null;
    if (capabilities.lines) {
      rafId = window.requestAnimationFrame(() => {
        rafId = null;
        readLine();
      });
    }
    window.addEventListener("hg:line-changed", syncNetwork);
    window.addEventListener("hg:auto-line-changed", syncNetwork);
    window.addEventListener("hg:source-changed", syncNetwork);
    return () => {
      if (rafId !== null) window.cancelAnimationFrame(rafId);
      window.removeEventListener("hg:line-changed", syncNetwork);
      window.removeEventListener("hg:auto-line-changed", syncNetwork);
      window.removeEventListener("hg:source-changed", syncNetwork);
    };
  }, [capabilities.lines, readLine]);

  const showBack = Boolean(onBack) || isMobile || stack.length > 1;
  const themeSummary = themePreference === "system" ? tr("settings.auto") : theme === "dark" ? tr("settings.dark") : tr("settings.light");
  const uiStyleSummary = androidUiStyleSupported
    ? (androidUiStyle === "classic" ? tr("settings.uiStyleClassic") : tr("settings.uiStyleMd3"))
    : undefined;
  const startupTabLabel = startupTabs.find(([value]) => value === startupTab)?.[1];
  const languageSummaryText = formatLocaleOptionSummary(getLocaleMeta(locale));
  const generalSummary = [themeSummary, languageSummaryText, uiStyleSummary, startupTabLabel].filter(Boolean).join(" · ");
  const hasPictureEnhance = isPictureEnhanceSupported();
  const hasAmbientGlow = isAmbientGlowSupported();
  const hasBalanceVolume = isBalanceVolumeSupported();
  const hasAutoPip = isNativePipSupported();
  const playbackSummary = [
    preferHevc && tr("feed.preferHd"),
    backgroundPlay && tr("settings.backgroundPlay"),
    autoPip && hasAutoPip && tr("settings.autoPip"),
    skipIntroSecs > 0 && tr("settings.introS", skipIntroSecs),
    skipOutroSecs > 0 && tr("settings.outroS", skipOutroSecs),
    isMobile && hiddenPlaybackButtons.length > 0 && tr("settings.hidden", hiddenPlaybackButtons.length),
  ].filter(Boolean).join(" · ");
  const contentSummary = contentPrefs.paused
    ? tr("settings.blockingPaused")
    : contentPrefs.blockedTags.length > 0
      ? tr("settings.blockedTags", contentPrefs.blockedTags.length)
      : tr("settings.noBlockedTags");
  const dataSummary = cacheInfo
    ? `${formatCacheBytes(cacheInfo.usedBytes)} / ${formatCacheLimitLabel(cacheLimitMb)}`
    : tr("settings.favoritesWatchHistoryItems", favs.length, history.length);
  const sourceSummary = [
    sourceHint || tr("common.notSet"),
    capabilities.lines && lineBase ? hostOf(lineBase) : "",
  ].filter(Boolean).join(" · ");
  const networkSummary = [
    strictSecurityReady ? (strictSecurity ? tr("settings.strictSecurityMode") : tr("settings.compatibilityMode")) : "",
    pairedCount > 0 ? tr("settings.paired", pairedCount) : "",
  ].filter(Boolean).join(" · ") || undefined;
  const logLimitRaw = playbackLog.unlimited || playbackLog.limitMb === 0 ? 0 : playbackLog.limitMb;
  // 移除 32MB 档后历史配置安全回退：向下取最近可用档(32→16)
  const logLimitMb = LOG_LIMIT_TIERS.includes(logLimitRaw as typeof LOG_LIMIT_TIERS[number])
    ? logLimitRaw
    : (logLimitRaw === 0 ? 0 : ([...LOG_LIMIT_TIERS].filter((mb) => mb > 0 && mb <= logLimitRaw).pop() ?? 4));
  const logUnlimited = logLimitMb === 0;
  const diagSummary = playbackLog.ready && playbackLog.usedBytes > 0
    ? `${playbackLog.enabled ? tr("settings.detailedLogsOn") : tr("settings.basicLogsOnly")} · ${formatLogSize(playbackLog.usedBytes)}`
    : (playbackLog.enabled ? tr("settings.detailedLogsOn") : tr("settings.basicLogsOnly"));
  const storageSummary = playbackLog.enabled ? `${dataSummary} · ${tr("settings.detailedLogsOn")}` : dataSummary;
  const handleToggleAutoLine = useCallback((on: boolean) => {
    void setAutoLine(on).catch(() => toast(tr("settings.failedToPauseAutoLineSelection"), "info"));
    setAutoLineOn(on);
    toast(on ? tr("settings.autoLineSelectionEnabled") : tr("settings.autoLineSelectionDisabledChooseA"), "info");
  }, [toast]);

  const visibleGroups = useMemo(
    () => matchSettingGroups(
      normalizedSearch,
      { isMobile, hasLines: capabilities.lines, hasPictureEnhance, hasAmbientGlow, hasBalanceVolume, hasUiStyle: androidUiStyleSupported, hasDynamicColor: dynamicColorSupported, hasAutoPip },
      {
        general: generalSummary,
        playback: `${playbackSummary} ${contentSummary}`,
        sources: sourceSummary,
        network: networkSummary,
        storage: storageSummary,
        about: "",
      },
    ),
    [
      normalizedSearch, locale, capabilities.lines, hasPictureEnhance, hasAmbientGlow, hasBalanceVolume, androidUiStyleSupported, dynamicColorSupported, hasAutoPip,
      generalSummary, playbackSummary, contentSummary, sourceSummary, networkSummary, storageSummary, diagSummary,
    ],
  );
  const visibleGroupSet = useMemo(() => new Set(visibleGroups), [visibleGroups]);
  useEffect(() => {
    if (searchActive && visibleGroupSet.has("storage")) void refreshPlaybackLogStatus();
  }, [searchActive, visibleGroupSet]);
  useEffect(() => {
    if (visibleGroups.length && !visibleGroups.includes(activeGroup)) {
      setActiveGroup(visibleGroups[0]);
    }
  }, [activeGroup, visibleGroups]);

  const showRail = masterDetail;
  const groupIcons: Record<SettingGroup, ReactNode> = {
    general: <ISpark size={16} />,
    playback: <IFilm size={16} />,
    sources: <ILayers size={16} />,
    network: <ILink size={16} />,
    storage: <IBroom size={16} />,
    about: <IInfo size={16} />,
    phGeneral: <ISettings size={16} />,
    phSpareA: <IFileText size={16} />,
    phSpareB: <IGlobe size={16} />,
    phSpareC: <IInfo size={16} />,
    phSpareD: <IInfo size={16} />,
  };

  const isGroupVisible = (group: SettingGroup) => (
    masterDetail
      ? activeGroup === group
      : searchActive
        ? (visibleGroupSet.has(group) && !searchCollapsed.has(group))
        : openGroups.has(group)
  );
  const sourcesVisible = !covered && isGroupVisible("sources");
  const networkVisible = !covered && isGroupVisible("network");
  const phSpareBVisible = !covered && isGroupVisible("phSpareB");
  useEffect(() => {
    if (sourcesVisible) setSourcesGroupVisited(true);
  }, [sourcesVisible]);
  useEffect(() => {
    if (networkVisible) setNetworkGroupVisited(true);
  }, [networkVisible]);
  useEffect(() => {
    if (phSpareBVisible) setPhSpareBGroupVisited(true);
  }, [phSpareBVisible]);

  const selectGroup = (group: SettingGroup) => {
    setActiveGroup(group);
    if (group === "storage") {
      void readCache();
      void readCookies();
      void readCover();
      void initPlaybackLog().then(() => refreshPlaybackLogStatus());
    }
    if (group === "network" || group === "phSpareB") refreshPeers();
    if (group === "sources" && capabilities.lines && !lineLoaded) readLine();
    if (masterDetail) {
      scrollRef.current?.scrollTo({ top: 0, behavior: "instant" });
      return;
    }
    setOpenGroups((previous) => (previous.has(group) ? previous : new Set(previous).add(group)));
    railJumpUntil.current = Date.now() + 650;
    requestAnimationFrame(() => {
      const target = contentRef.current?.querySelector<HTMLElement>(`#settings-${group}`);
      const reduced = typeof window !== "undefined" && window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
      target?.scrollIntoView({ block: "start", behavior: reduced ? "instant" : "smooth" });
    });
  };

  useEffect(() => () => {
    if (scrollRafRef.current !== null) {
      window.cancelAnimationFrame(scrollRafRef.current);
      scrollRafRef.current = null;
    }
  }, []);

  const handleScroll = () => {
    if (scrollRafRef.current !== null) return;
    scrollRafRef.current = window.requestAnimationFrame(() => {
      scrollRafRef.current = null;
      const scroller = scrollRef.current;
      if (!scroller) return;
      const nextScrolled = scroller.scrollTop > 4;
      if (scrolledRef.current !== nextScrolled) {
        scrolledRef.current = nextScrolled;
        setScrolled(nextScrolled);
      }
      if (masterDetailRef.current || !showRail || !visibleGroups.length || Date.now() < railJumpUntil.current) return;
      const scrollerTop = scroller.getBoundingClientRect().top;
      const viewportH = scroller.clientHeight;
      const maxScroll = Math.max(0, scroller.scrollHeight - viewportH);
      if (scroller.scrollTop <= 4) {
        const first = visibleGroups[0];
        setActiveGroup((previous) => (previous === first ? previous : first));
        return;
      }
      const bandBottom = Math.min(440, Math.max(180, viewportH * 0.55));
      const entries: { group: SettingGroup; top: number; bottom: number }[] = [];
      for (const group of visibleGroups) {
        const el = contentRef.current?.querySelector<HTMLElement>(`#settings-${group}`);
        if (!el) continue;
        const rect = el.getBoundingClientRect();
        entries.push({ group, top: rect.top - scrollerTop, bottom: rect.bottom - scrollerTop });
      }
      if (!entries.length) return;
      let current: SettingGroup = entries[0].group;
      let bestOverlap = -1;
      for (const entry of entries) {
        const overlap = Math.max(0, Math.min(entry.bottom, bandBottom) - Math.max(entry.top, 0));
        if (overlap > bestOverlap) {
          bestOverlap = overlap;
          current = entry.group;
        }
      }
      if (bestOverlap <= 0) {
        for (const entry of entries) {
          if (entry.top <= bandBottom) current = entry.group;
        }
      }
      if (maxScroll > 16 && scroller.scrollTop >= maxScroll - 6) {
        const visibleOpen = entries.filter((entry) => openGroups.has(entry.group) && entry.bottom > 0 && entry.top < viewportH);
        current = visibleOpen.length > 0 ? visibleOpen[visibleOpen.length - 1].group : entries[entries.length - 1].group;
      }
      setActiveGroup((previous) => (previous === current ? previous : current));
    });
  };

  // 可拖行注册表：id → 行 JSX（键稳定，不随文案变化）；平台门控不满足的行为 null 不渲染但保留槽位。
  const slotNodes: Record<string, ReactNode> = {
    haptics: isMobile && (
      <div key="haptics" data-settings-row-slot="haptics" onPointerDown={rowDrag.onPointerDown}
        className={`ios-settings-row flex-wrap${rowDrag.dragId === "haptics" ? " is-row-dragging" : ""}`}>
        <span className="ios-setting-icon"><IBoltF size={16} /></span>
        <div className="flex-1 min-w-0">
          <div className="text-[14px] text-on">{tr("settings.hapticFeedback")}</div>
          <div className="text-[12px] text-mut">{tr("settings.vibrationStrengthForButtonTapsAnd")}</div>
        </div>
        <SegmentedControl className="w-full" aria-label={tr("settings.hapticFeedback")} activeIndex={HAPTIC_LEVELS.indexOf(hapticLevel)}>
          {([["off", tr("common.off")], ["light", tr("settings.light2")], ["medium", tr("settings.medium")], ["strong", tr("player.strong")]] as readonly [HapticLevel, string][]).map(([level, label]) => (
            <Button key={level} type="button" data-no-haptic aria-pressed={hapticLevel === level}
              onClick={() => {
                setHapticLevel(level);
                if (level !== "off") triggerHaptic("tap", level);
              }}>
              {label}
            </Button>
          ))}
        </SegmentedControl>
      </div>
    ),
    language: (
      <div key="language" data-settings-row-slot="language" onPointerDown={rowDrag.onPointerDown}
        className={`ios-settings-row flex-wrap${rowDrag.dragId === "language" ? " is-row-dragging" : ""}`}>
        <span className="ios-setting-icon"><IGlobe size={16} /></span>
        <div className="flex-1 min-w-0">
          <div className="text-[14px] text-on">{tr("settings.language.title")}</div>
        </div>
        <SettingsOptionPicker
          ariaLabel={tr("settings.language.title")}
          activeIndex={locale === "en" ? 1 : 0}
          options={[
            { key: "zh-CN", label: "简体中文", active: locale === "zh-CN", onSelect: () => { if (locale !== "zh-CN") void setLocale("zh-CN"); } },
            { key: "en", label: "English", active: locale === "en", onSelect: () => { if (locale !== "en") void setLocale("en"); } },
          ]}
        />
      </div>
    ),
  };
  const renderSettingsSlots = (group: SettingGroup) => {
    const nodes = settingsRowSlots.filter((s) => s.group === group).map((s) => slotNodes[s.id] ?? null);
    return nodes.some(Boolean) ? <>{nodes}</> : null;
  };
  const section = (group: SettingGroup, summary: ReactNode, renderBody: () => ReactNode) => {
    if (searchActive && !visibleGroupSet.has(group)) return null;
    const isOpen = isGroupVisible(group);
    return (
      <SettingsSection
        key={group}
        group={group}
        title={SETTING_GROUP_TITLES[group]}
        icon={groupIcons[group]}
        summary={summary}
        open={isOpen}
        pane={masterDetail}
        active={masterDetail ? activeGroup === group : isOpen}
        eagerMount={group === "storage"}
        order={settingsGroupOrder.indexOf(group) + 1}
        customTitle={settingsGroupNames[group]}
        onHeaderPointerDown={groupDrag.onHeaderPointerDown}
        dragging={groupDrag.dragGroup === group}
        onToggle={() => {
          const opening = !isOpen;
          if (opening) {
            if (group === "storage") {
              void readCache();
              void readCookies();
              void readCover();
              void initPlaybackLog().then(() => refreshPlaybackLogStatus());
            }
            if (group === "network" || group === "phSpareB") refreshPeers();
            if (group === "sources" && capabilities.lines && !lineLoaded) readLine();
          }
          if (searchActive) {
            setSearchCollapsed((previous) => {
              const next = new Set(previous);
              if (next.has(group)) next.delete(group); else next.add(group);
              return next;
            });
          } else {
            if (opening) setActiveGroup(group);
            setOpenGroups((previous) => {
              const next = new Set(previous);
              if (next.has(group)) next.delete(group); else next.add(group);
              return next;
            });
          }
        }}
      >
        {() => <>{renderBody()}{renderSettingsSlots(group)}</>}
      </SettingsSection>
    );
  };

  const columnClass = wideDesktop ? "ios-settings-column is-wide-rail" : "ios-settings-column";

  return (
    <div ref={pageRef} className="ios-page ios-settings-page absolute inset-0 bg-bg flex flex-col">
      {showBack ? (
        <div data-settings-header className="ios-subpage-header shrink-0" style={{ paddingTop: isMobile ? "var(--sat, 0px)" : 0 }}>
          <div className={`ios-subpage-bar ${columnClass}`}>
            <Button onClick={() => onBack?.()} aria-label={tr("common.back")} className="ios-nav-btn"><IBack size={20} /></Button>
            <h1 className="text-[17px] font-bold text-on">{tr("nav.settings")}</h1>
          </div>
        </div>
      ) : (
        <div data-settings-header className={`ios-page-heading shrink-0 ${scrolled ? "is-scrolled" : ""}`}>
          <div className={columnClass}>
            <h1 className="ios-page-title text-on">{tr("nav.settings")}</h1>
          </div>
        </div>
      )}
      <div ref={scrollRef} data-settings-scroll className="ios-page-body flex-1 min-h-0 scroll-y pt-3" onScroll={handleScroll}>
        <div ref={contentRef} className={`${columnClass} ios-settings-content`}>
          <div className="ios-settings-search">
            <LocalSearchInput
              ref={searchInputRef}
              value={searchQuery}
              onChange={setSearchQuery}
              placeholder={tr("settings.searchSettingsPending")}
              ariaLabel={tr("settings.searchSettings")}
              clearLabel={tr("common.clearSearch")}
              data-settings-search=""
            />
          </div>
          <div className={`ios-settings-layout ${masterDetail ? "is-master-detail" : ""}`}>
            {showRail && (
              <nav aria-label={tr("settings.settingsSections")} data-settings-rail="" className="ios-settings-rail">
                {visibleGroups.map((group) => (
                  <Button
                    key={group}
                    id={`settings-title-${group}`}
                    type="button"
                    data-settings-rail-item={group}
                    aria-current={activeGroup === group ? "location" : undefined}
                    aria-controls={`settings-panel-${group}`}
                    onClick={() => selectGroup(group)}
                    className="ios-settings-rail-item"
                  >
                    <span className="shrink-0 flex items-center" aria-hidden="true">{groupIcons[group]}</span>
                    <span className="ios-settings-rail-label">{tr(SETTING_GROUP_TITLES[group])}</span>
                    {group === "about" && appUpdate?.has_update && <span aria-hidden="true" className="ios-settings-rail-dot" />}
                  </Button>
                ))}
              </nav>
            )}
            <div className="ios-settings-sections">
              {searchActive && visibleGroups.length === 0 ? (
                <Empty
                  icon={<ISearch size={24} />}
                  title={tr("settings.noMatchingSettingsFound")}
                  action={tr("common.clearSearch")}
                  onAction={() => { setSearchQuery(""); searchInputRef.current?.focus(); }}
                />
              ) : <>
          {section("playback", "", () => <>
            {!wideDesktop && (
              <Button onClick={() => setSourceOpen(true)} className="ios-settings-row text-left pressable">
                <span className="ios-setting-icon"><ILink size={16} /></span>
                <div className="flex-1 min-w-0">
                  <div className="text-[14px] text-on">{tr("nav.sources")}</div>
                  <div className="text-[12px] text-mut truncate">{sourceHint || tr("common.notSet")}</div>
                </div>
                <IChevR size={15} className="text-mut" />
              </Button>
            )}
            {!wideDesktop && capabilities.lines && (
              <Button onClick={() => setLineOpen(true)} className="ios-settings-row text-left pressable">
                <span className="ios-setting-icon"><IBoltF size={16} /></span>
                <div className="flex-1 min-w-0">
                  <div className="text-[14px] text-on">{tr("settings.playbackLine")}</div>
                  <div className="text-[12px] text-mut truncate">{lineError || (lineBase ? hostOf(lineBase) : lineLoaded ? tr("common.notSet") : tr("network.loading"))}</div>
                </div>
                <IChevR size={15} className="text-mut" />
              </Button>
            )}
            {!wideDesktop && capabilities.lines && (
              <div className="ios-settings-row">
                <span className="ios-setting-icon"><IRefresh size={15} /></span>
                <div className="flex-1 min-w-0">
                  <div className="text-[14px] text-on">{tr("settings.autoLineSelection")}</div>
                  <div className="text-[12px] text-mut">{tr("settings.probeAlternativeLinesWhenDefaultIs")}</div>
                </div>
                <Toggle desktop label={tr("settings.autoLineSelection")} on={autoLineOn} onChange={handleToggleAutoLine} />
              </div>
            )}
            <div className="ios-settings-row">
              <span className="ios-setting-icon"><IVolMute size={16} /></span>
              <div className="flex-1 min-w-0">
                <div className="text-[14px] text-on">{tr("settings.muteOnStartup")}</div>
                <div className="text-[12px] text-mut">{tr("settings.enabledByDefaultSoEveryLaunch")}</div>
              </div>
              <Toggle desktop on={muteOnStartup} onChange={setMuteOnStartup} label={tr("settings.muteOnStartup")} />
            </div>
            <div className="ios-settings-row">
              <span className="ios-setting-icon"><IHeadphones size={16} /></span>
              <div className="flex-1 min-w-0">
                <div className="text-[14px] text-on">{tr("settings.backgroundPlay")}</div>
                <div className="text-[12px] text-mut">{tr("settings.backgroundPlayDesc")}</div>
              </div>
              <Toggle
                desktop
                on={backgroundPlay}
                onChange={(next) => {
                  setBackgroundPlay(next);
                  if (next) requestAndroidNotificationPermission();
                }}
                label={tr("settings.backgroundPlay")}
              />
            </div>
            {backgroundPlay && isAndroid && <>
              <div className="ios-settings-row">
                <span className="ios-setting-icon"><ILockF size={16} /></span>
                <div className="flex-1 min-w-0">
                  <div className="text-[14px] text-on">{tr("settings.bgWhitelistTitle")}</div>
                  <div className="text-[12px] text-mut">{tr("settings.bgWhitelistDesc")}</div>
                </div>
              </div>
              <Button type="button" onClick={() => openBatteryOptimizationSettings()} className="ios-settings-row ios-button pressable w-full text-left">
                <span className="ios-setting-icon"><IBoltF size={16} /></span>
                <span className="flex-1 min-w-0 text-[14px] text-on">{tr("settings.batteryOptimization")}</span>
                <span className={`text-[13px] ${batteryIgnored ? "text-primary" : "text-mut"}`}>
                  {batteryIgnored ? tr("settings.batteryOptimizationAllowed") : tr("settings.batteryOptimizationBlocked")}
                </span>
              </Button>
              <Button type="button" onClick={() => openAutostartSettings()} className="ios-settings-row ios-button pressable w-full text-left">
                <span className="ios-setting-icon"><IRefresh size={16} /></span>
                <span className="flex-1 min-w-0 text-[14px] text-on">{tr("settings.autostartPerm")}</span>
                <span className="text-[13px] text-mut">{tr("settings.autostartPermDesc")}</span>
              </Button>
            </>}
            {hasAutoPip && <div className="ios-settings-row">
              <span className="ios-setting-icon"><IPip size={16} /></span>
              <div className="flex-1 min-w-0">
                <div className="text-[14px] text-on">{tr("settings.autoPip")}</div>
                <div className="text-[12px] text-mut">{tr("settings.autoPipDesc")}</div>
              </div>
              <Toggle desktop on={autoPip} onChange={setAutoPip} label={tr("settings.autoPip")} />
            </div>}
            {isPictureEnhanceSupported() && <PictureEnhanceSetting />}
            {isAmbientGlowSupported() && <div className="ios-settings-row">
              <span className="ios-setting-icon"><ISun size={16} /></span>
              <div className="flex-1 min-w-0">
                <div className="text-[14px] text-on">{tr("settings.ambientGlow")}</div>
                <div className="text-[12px] text-mut">{tr("settings.softlyExtendsVideoColorsIntoBlack")}</div>
              </div>
              <Toggle desktop on={ambientGlow} onChange={setAmbientGlow} label={tr("settings.ambientGlow")} />
            </div>}
            {isBalanceVolumeSupported() && <div className="ios-settings-row">
              <span className="ios-setting-icon"><IVol size={16} /></span>
              <div className="flex-1 min-w-0">
                <div className="text-[14px] text-on">{tr("settings.balanceVolume")}</div>
                <div className="text-[12px] text-mut">{tr("settings.lowersSuddenLoudEffectsToKeep")}</div>
              </div>
              <Toggle desktop on={balanceVolume} onChange={setBalanceVolume} label={tr("settings.balanceVolume")} />
            </div>}
            <div className="ios-settings-row">
              <span className="ios-setting-icon" aria-hidden="true"><IFilter size={16} /></span>
              <div className="flex-1 min-w-0">
                <div className="text-[14px] text-on">{tr("settings.filterHlsAds")}</div>
                <div className="text-[12px] text-mut">{tr("settings.filterHlsAdsDesc")}</div>
              </div>
              <Toggle desktop on={hlsAdFilter} onChange={setHlsAdFilter} label={tr("settings.filterHlsAds")} />
            </div>
            {isMobile && (
              <div className="ios-settings-row">
                <span className="ios-setting-icon"><IMoon size={16} /></span>
                <div className="flex-1 min-w-0">
                  <div className="text-[14px] text-on">{tr("settings.oledBurnInProtection")}</div>
                </div>
                <Toggle desktop on={oledGuard} onChange={setOledGuard} label={tr("settings.oledBurnInProtection")} />
              </div>
            )}
            <IdleControlsSetting />
            {wideDesktop ? (
              <ContentPreferencesSettings />
            ) : (
              <Button onClick={() => setContentOpen(true)} className="ios-settings-row text-left pressable">
                <span className="ios-setting-icon"><IFilter size={16} /></span>
                <div className="flex-1 min-w-0">
                  <div className="text-[14px] text-on">{tr("settings.group.content")}</div>
                  <div className="text-[12px] text-mut">{contentSummary}</div>
                </div>
                <IChevR size={15} className="text-mut" />
              </Button>
            )}
          </>)}

          {section("general", null, () => <>
            <div className="ios-appearance-row items-center">
              <span className="ios-setting-icon">{themePreference === "system" ? <IRefresh size={16} /> : theme === "dark" ? <IMoon size={16} /> : <ISun size={16} />}</span>
              <div className="flex-1">
                <div className="text-[14px] text-on">{tr("settings.appearanceMode")}</div>
                {themePreference === "system" && (
                  <div className="text-[12px] text-mut">{tr("settings.systemCurrently", theme === "dark" ? tr("settings.dark") : tr("settings.light"))}</div>
                )}
              </div>
              <SegmentedControl className="ios-appearance-picker" aria-label={tr("settings.appearanceMode")} activeIndex={(["system", "light", "dark"] as const).indexOf(themePreference)}>
                {([['system', tr("settings.auto")], ['light', tr("settings.light")], ['dark', tr("settings.dark")]] as const).map(([value, label]) => (
                  <Button key={value} type="button" aria-pressed={themePreference === value}
                    onClick={() => setTheme(value)}>
                    {label}
                  </Button>
                ))}
              </SegmentedControl>
            </div>
            {androidUiStyleSupported && (
              <div className="ios-appearance-row items-center">
                <span className="ios-setting-icon"><ILayers size={16} /></span>
                <div className="flex-1 min-w-0">
                  <div className="text-[14px] text-on">{tr("settings.uiStyle")}</div>
                </div>
                <SegmentedControl
                  className="ios-appearance-picker"
                  aria-label={tr("settings.uiStyle")}
                  activeIndex={(["md3", "classic"] as const).indexOf(androidUiStyle)}
                >
                  {([
                    ["md3", tr("settings.uiStyleMd3")],
                    ["classic", tr("settings.uiStyleClassic")],
                  ] as const).map(([value, label]) => (
                    <Button
                      key={value}
                      type="button"
                      aria-pressed={androidUiStyle === value}
                      onClick={() => setAndroidUiStyle(value)}
                    >
                      {label}
                    </Button>
                  ))}
                </SegmentedControl>
              </div>
            )}
            <div className="ios-settings-row flex-wrap">
              <span className="ios-setting-icon"><IHome size={16} /></span>
              <div className="flex-1 min-w-0">
                <div className="text-[14px] text-on">{tr("settings.startupPage")}</div>
              </div>
              <SettingsOptionPicker
                ariaLabel={tr("settings.startupPage")}
                desktopClassName={wideDesktop ? "is-compact" : "w-full"}
                activeIndex={Math.max(0, startupTabs.findIndex(([value]) => value === startupTab))}
                options={startupTabs.map(([value, label]) => ({
                  key: value,
                  label,
                  active: startupTab === value,
                  onSelect: () => setStartupTab(value),
                }))}
              />
            </div>
            <div className="ios-settings-row">
              <span className="ios-setting-icon"><IHome size={16} /></span>
              <div className="flex-1 min-w-0">
                <div className="text-[14px] text-on">{tr("settings.hideNavLabels")}</div>
                <div className="text-[12px] text-mut">{tr("settings.hideNavLabelsDesc")}</div>
              </div>
              <Toggle desktop on={hideNavLabels} onChange={writeHideNavLabels} label={tr("settings.hideNavLabels")} />
            </div>
            {dynamicColorSupported && <div className="ios-settings-row">
              <span className="ios-setting-icon"><IPalette size={16} /></span>
              <div className="flex-1 min-w-0">
                <div className="text-[14px] text-on">{tr("settings.dynamicColor")}</div>
                <div className="text-[12px] text-mut">{tr("settings.dynamicColorDesc")}</div>
              </div>
              <Toggle desktop on={dynamicColor} onChange={setDynamicColor} label={tr("settings.dynamicColor")} />
            </div>}
            {dynamicColorSupported && dynamicColor && <>
              <div className="ios-settings-row">
                <span className="ios-setting-icon"><ISwatchBook size={16} /></span>
                <div className="flex-1 min-w-0">
                  <div className="text-[14px] text-on">{tr("settings.dynamicColorStyle")}</div>
                </div>
                <SourceSelect
                  inline
                  mode="menu"
                  align="end"
                  className="hg-compact-select"
                  label={tr("settings.dynamicColorStyle")}
                  value={dynamicColorStyle}
                  groups={DYNAMIC_COLOR_STYLE_GROUPS}
                  onChange={(next) => setDynamicColorStyle(next as DynamicColorStyle)}
                />
              </div>
              <div className="ios-settings-row">
                <span className="ios-setting-icon"><IDesignSpec size={16} /></span>
                <div className="flex-1 min-w-0">
                  <div className="text-[14px] text-on">{tr("settings.dynamicColorSpec")}</div>
                </div>
                <SourceSelect
                  inline
                  mode="menu"
                  align="end"
                  className="hg-compact-select"
                  label={tr("settings.dynamicColorSpec")}
                  value={dynamicColorSpec}
                  groups={DYNAMIC_COLOR_SPEC_GROUPS}
                  onChange={(next) => setDynamicColorSpec(next as DynamicColorSpec)}
                />
              </div>
            </>}
          </>)}

          {section("storage", null, () => <>
            {isAndroid && (
              <Suspense fallback={null}>
                <WebDavSyncSettings forceOpen={matchesWebdavSearch(normalizedSearch)} />
              </Suspense>
            )}
            <div className="ios-settings-row flex-wrap">
              <span className="ios-setting-icon"><ILayers size={16} /></span>
              <div className="flex-1 min-w-0">
                <div className="text-[14px] text-on">{tr("settings.downloadConcurrency")}</div>
                <div className="text-[12px] text-mut">{tr("settings.downloadConcurrencyHint")}</div>
              </div>
              <div className="basis-full pt-0.5">
                <SettingsOptionPicker
                  ariaLabel={tr("settings.downloadConcurrency")}
                  desktopClassName={wideDesktop ? "is-compact" : "w-full"}
                  activeIndex={[1, 2, 3, 4, 5].indexOf(dlConc)}
                  options={[1, 2, 3, 4, 5].map((n) => ({
                    key: n,
                    label: tr("settings.linesUnit", n),
                    active: dlConc === n,
                    onSelect: () => {
                      if (dlConc === n) return;
                      try {
                        writeDownloadConcurrency(n);
                        setDlConc(n);
                        toast(tr("settings.downloadConcurrencySet", n), "ok");
                      } catch (e) { toast(formatUserError(e, N_("settings.failedToSavePleaseRetry")), "info"); }
                    },
                  }))}
                />
              </div>
            </div>
            <div className="ios-settings-row flex-wrap">
              <span className="ios-setting-icon"><IFilm size={16} /></span>
              <div className="flex-1 min-w-0">
                <div className="text-[14px] text-on">{pc.enabled ? tr("settings.precacheOn", pc.count) : tr("settings.precacheOff")}</div>
                <div className="text-[12px] text-mut">{tr("settings.precacheDesc")}</div>
              </div>
              <Toggle desktop on={pc.enabled} onChange={(v: boolean) => updatePrecache(v, pc.count)} label={pc.enabled ? tr("settings.precacheOn", pc.count) : tr("settings.precacheOff")} />
              {pc.enabled && (
                <div className="basis-full pt-0.5">
                  <SettingsOptionPicker
                    ariaLabel={tr("offline.precacheCount")}
                    desktopClassName={wideDesktop ? "is-compact" : "w-full"}
                    activeIndex={[1, 2, 3, 4, 5].indexOf(pc.count)}
                    options={[1, 2, 3, 4, 5].map((n) => ({
                      key: n,
                      label: tr("offline.precacheN", n),
                      active: pc.count === n,
                      onSelect: () => { updatePrecache(true, n); },
                    }))}
                  />
                </div>
              )}
            </div>
            <div className="ios-settings-row flex-wrap">
              <span className="ios-setting-icon"><ICompress size={16} /></span>
              <div className="flex-1 min-w-0">
                <div className="text-[14px] text-on">{tr("settings.cacheLimit")}</div>
                <div className="text-[12px] text-mut">{cacheUnlimited
                  ? tr("settings.noCacheSizeLimitRecommendedWhen")
                  : tr("settings.evictsOldestCacheAbove", formatCacheLimitLabel(cacheLimitMb))}</div>
              </div>
              <div className="basis-full pt-0.5">
                <SettingsOptionPicker
                  ariaLabel={tr("settings.cacheLimit")}
                  desktopClassName={wideDesktop ? "is-compact" : "w-full"}
                  activeIndex={CACHE_LIMIT_TIERS.indexOf(cacheLimitMb as typeof CACHE_LIMIT_TIERS[number])}
                  options={CACHE_LIMIT_TIERS.map((mb) => ({
                    key: mb,
                    label: formatCacheLimitLabel(mb),
                    active: cacheLimitMb === mb,
                    disabled: cacheSavingLimit,
                    onSelect: () => {
                      if (cacheSavingLimit || cacheLimitMb === mb) return;
                      setCacheSavingLimit(true);
                      void api.setCacheLimit(mb)
                        .then((next) => {
                          setCacheInfo(next);
                          toast(mb === 0
                            ? tr("settings.cacheLimitSetToUnlimited")
                            : tr("settings.cacheLimitSetTo", formatCacheLimitLabel(mb)), "ok");
                        })
                        .catch((e) => toast(formatUserError(e, N_("settings.failedToSavePleaseRetry")), "info"))
                        .finally(() => setCacheSavingLimit(false));
                    },
                  }))}
                />
              </div>
            </div>
            <div className="ios-settings-row flex-wrap">
              <span className="ios-setting-icon"><IHistory size={16} /></span>
              <div className="flex-1 min-w-0">
                <div className="text-[14px] text-on">{tr("settings.coverCacheLimit")}</div>
                <div className="text-[12px] text-mut">{coverStats.count > 0
                  ? tr("settings.coverCacheUsed", coverStats.count, formatCacheBytes(coverStats.bytes))
                  : tr("settings.coverCacheEmpty")}</div>
              </div>
              <div className="basis-full pt-0.5">
                <SettingsOptionPicker
                  ariaLabel={tr("settings.coverCacheLimit")}
                  desktopClassName={wideDesktop ? "is-compact" : "w-full"}
                  activeIndex={coverCache.COVER_TIERS.indexOf(coverLimit)}
                  options={coverCache.COVER_TIERS.map((n) => ({
                    key: n,
                    label: formatCoverLimitLabel(n),
                    active: coverLimit === n,
                    disabled: coverSaving,
                    onSelect: () => {
                      if (coverSaving || coverLimit === n) return;
                      setCoverSaving(true);
                      try {
                        coverCache.setLimit(n);
                        setCoverLimit(n);
                        void coverCache.enforce().then(() => { void readCover(); });
                        toast(n === 0
                          ? tr("settings.coverCacheUnlimitedToast")
                          : tr("settings.coverCacheLimitSet", formatCoverLimitLabel(n)), "ok");
                      } catch (e) { toast(formatUserError(e, N_("settings.failedToSavePleaseRetry")), "info"); }
                      finally { setCoverSaving(false); }
                    },
                  }))}
                />
              </div>
              <div className="basis-full pt-0.5 text-[12px] text-mut">{coverLimit === 0
                ? tr("settings.coverCacheNoEvictHint")
                : tr("settings.coverCacheEvictHint", formatCoverLimitLabel(coverLimit))}</div>
            </div>
            <Button onClick={() => { setClearError(""); void readCache(); setClearOpen(true); }} className="ios-settings-row text-left pressable">
              <span className="ios-setting-icon"><IBroom size={16} /></span>
              <div className="flex-1 min-w-0">
                <div className="text-[14px] text-on">{tr("settings.clearCache")}</div>
                <div className="text-[12px] text-mut">{cacheInfo && cacheInfo.usedBytes > 0
                  ? (cacheUnlimited
                      ? tr("settings.usingUnlimited", formatCacheBytes(cacheInfo.usedBytes))
                      : tr("settings.usingOf", formatCacheBytes(cacheInfo.usedBytes), formatCacheLimitLabel(cacheLimitMb)))
                  : (cacheUnlimited
                      ? tr("settings.noCacheUsedUnlimited")
                      : tr("settings.noCacheUsedLimit", formatCacheLimitLabel(cacheLimitMb)))}</div>
              </div>
              <IChevR size={15} className="text-mut" />
            </Button>
            <Button onClick={() => setCookieManagerOpen(true)} className="ios-settings-row text-left pressable">
              <span className="ios-setting-icon"><IShield size={16} /></span>
              <div className="flex-1 min-w-0">
                <div className="text-[14px] text-on">{tr("settings.siteCookies")}</div>
                {cookieSummary !== null && (
                  <div className="text-[12px] text-mut">
                    {cookieSummary.cookies > 0
                      ? tr("settings.siteCookiesSummary", cookieSummary.sources, cookieSummary.cookies)
                      : tr("settings.siteCookiesEmpty")}
                  </div>
                )}
              </div>
              <IChevR size={15} className="text-mut" />
            </Button>
          </>)}

          {section("phSpareB", null, () => (
            <>
            {phSpareBGroupVisited && (wideDesktop ? (
              <Suspense fallback={<div className="flex justify-center py-8"><Loader className="w-6 h-6" /></div>}>
                <LanInterconnect
                  embedded
                  open={phSpareBVisible}
                  onClose={refreshPeers}
                  onSourcesChanged={refreshPeers}
                />
              </Suspense>
            ) : (
              <Button onClick={() => setLanOpen(true)} className="ios-settings-row text-left pressable">
                <span className="ios-setting-icon"><LanInterconnectIcon size={16} /></span>
                <div className="flex-1 min-w-0">
                  <div className="text-[14px] text-on">{tr("lan.title")}</div>
                  {pairedCount > 0 && <div className="text-[12px] text-mut">{tr("settings.paired", pairedCount)}</div>}
                </div>
                <IChevR size={15} className="text-mut" />
              </Button>
            ))}
            <div className={`ios-settings-row hg-compact-strict${isAndroid ? " strict-security-row" : ""}`}>
              <span className="ios-setting-icon"><ILockF size={15} /></span>
              <div className="flex-1 min-w-0">
                <div className="text-[14px] text-on">{tr("settings.strictSecurityMode")}</div>
                <div className="text-[12px] text-mut ios-strict-security-subtitle">
                  {strictSecurityReady && !strictSecurity
                    ? tr("settings.compatibilityModeIsActiveYouCan")
                    : tr("settings.addsProtectionForExternalContentAnd")}
                </div>
              </div>
              <Toggle desktop
                on={strictSecurity}
                disabled={!strictSecurityReady || securityPending}
                onChange={(on) => {
                  void setStrictSecurity(on).then(() => {
                    toast(on ? tr("settings.strictSecurityModeEnabled") : tr("settings.switchedToCompatibilityMode"), "info");
                  }).catch(() => toast(tr("settings.failedToSaveSecuritySettingPrevious"), "info"));
                }}
                label={tr("settings.strictSecurityMode")}
              />
            </div>
            </>
          ))}

          {section("phGeneral", null, () => (
            (!isDefaultSettingsRowSlots(settingsRowSlots)
              || settingsGroupOrder.join(",") !== DEFAULT_SETTINGS_GROUP_ORDER.join(",")
              || Object.keys(settingsGroupNames).length > 0) ? (
              <Button type="button" onClick={() => {
                setSettingsRowSlots(DEFAULT_SETTINGS_ROW_SLOTS);
                setSettingsGroupOrder([...DEFAULT_SETTINGS_GROUP_ORDER]);
                Object.keys(settingsGroupNames).forEach((g) => setSettingsGroupName(g, ""));
                toast(tr("settings.layoutReset"), "ok");
              }} className="ios-settings-row ios-button pressable w-full text-left">
                <span className="ios-setting-icon"><IRefresh size={16} /></span>
                <span className="flex-1 min-w-0 text-[14px] text-on">{tr("settings.resetLayout")}</span>
              </Button>
            ) : null
          ))}

          {section("phSpareA", null, () => (
            <>
                <>
            {/* 打不开时先点这里：把 DNS / 代理 / HTTP 结果复制给维护者 */}
            <Button disabled={diagnosing} onClick={async () => {
              setDiagnosing(true);
              try {
                const diag = await api.netDiag();
                // 落盘走原始 JSON（便于脚本统计），复制给对方的是分段可读报告。
                logLine(`[net_diag] ${JSON.stringify(diag)}`);
                const http = (diag.http ?? {}) as { ms?: number; status?: number };
                const dns = (diag.dns ?? {}) as { count?: number; has_fake_ip?: boolean };
                const env = (diag.env ?? {}) as Record<string, unknown>;
                tracePlayback("net.diag", {
                  verdict: String(diag.verdict ?? ""),
                  host: hostOf(String(diag.host ?? "")), http_status: http.status ?? null, http_ms: http.ms ?? null,
                  dns_count: dns.count ?? null, fake_ip: dns.has_fake_ip ?? null,
                  proxy: Object.values(env).some(Boolean), strict: strictSecurity,
                });
                const report = formatNetDiag(diag);
                try {
                  await copyText(report);
                  toast(tr("settings.diagnosticsCopied", shortVerdict(diag)), "ok");
                } catch {
                  setDiagReport(report);
                  toast(tr("settings.diagnosticsFinishedCopyFailedRetryFrom"), "info");
                }
              } catch (e) {
                toast(tr("settings.networkDiagnosticsFailed", formatUserError(e, N_("settings.pleaseTryAgainLater"))), "info");
              } finally {
                setDiagnosing(false);
                void refreshPlaybackLogStatus();
              }
            }} className="ios-settings-row text-left pressable disabled:opacity-60">
              <span className="ios-setting-icon"><ILink size={16} /></span>
              <div className="flex-1">
                <div className="text-[14px] text-on">{diagnosing ? tr("settings.runningDiagnostics") : tr("settings.networkDiagnostics")}</div>
                <div className="text-[12px] text-mut">{tr("settings.checkTheConnectionAndCopyA")}</div>
              </div>
              <IChevR size={15} className="text-mut" />
            </Button>
            <div className="ios-settings-row">
              <span className="ios-setting-icon"><IInfo size={16} /></span>
              <div className="flex-1 min-w-0">
                <div className="text-[14px] text-on">{tr("settings.playbackDiagnosticLog")}</div>
                <div className="text-[12px] text-mut">{tr("settings.versionPlatformActiveLineAndPlayback")}</div>
                {playbackLog.error && <div role="alert" className="text-[12px] text-danger">{trDynamic(playbackLog.error)}</div>}
              </div>
              <Toggle desktop label={tr("settings.playbackDiagnosticLog")} on={playbackLog.enabled} disabled={!playbackLog.ready || playbackLog.pending}
                onChange={(on) => { void setPlaybackLog(on).then(() => toast(on ? tr("settings.playbackDiagnosticsEnabledPlease") : tr("settings.playbackDiagnosticsDisabledExisting"), "ok")).catch(() => toast(tr("settings.failedToSaveLogSettingPlease"), "info")); }} />
            </div>
            <Button disabled={!playbackLog.ready || playbackLog.pending || exportingLog} onClick={async () => {
              setExportingLog(true);
              try {
                const res = await exportPlaybackLog({ title: tr("settings.hghubxDiagnosticLog"), isMobile, platform });
                if (res.method === "cancelled") return;
                const size = formatLogSize(res.bytes);
                if (res.method === "share") toast(tr("settings.shareSheetOpened", size), "ok");
                else if (res.method === "reveal") toast(tr("settings.diagnosticLogSavedAndRevealed", size), "ok");
                else if (res.path && !isMobile) toast(tr("settings.diagnosticLogSaved", size, res.path), "ok");
                else toast(tr("settings.diagnosticLogExported", size), "ok");
              } catch (e) {
                toast(formatUserError(e, N_("settings.failedToExportLog")), "info");
              } finally {
                setExportingLog(false);
                void refreshPlaybackLogStatus();
              }
            }} className="ios-settings-row text-left pressable disabled:opacity-60">
              <span className="ios-setting-icon"><IShare size={16} /></span>
              <div className="flex-1 min-w-0">
                <div className="text-[14px] text-on">{exportingLog ? tr("settings.exporting") : tr("settings.exportDiagnosticLog")}</div>
                <div className="text-[12px] text-mut">{(isMobile || platform === "harmony") ? tr("settings.exportFullLogsIncludingRotatedAnd") : tr("settings.exportFullLogsToDownloadsAnd")}</div>
              </div>
              <IChevR size={15} className="text-mut" />
            </Button>
            <div className="ios-settings-row flex-wrap">
              <span className="ios-setting-icon"><ICompress size={16} /></span>
              <div className="flex-1 min-w-0">
                <div className="text-[14px] text-on">{tr("settings.logLimit")}</div>
                <div className="text-[12px] text-mut">{logUnlimited
                  ? tr("settings.noLogSizeCapBestWhen")
                  : tr("settings.olderLogsRotateAutomaticallyPast", formatCacheLimitLabel(logLimitMb))}</div>
              </div>
              <div className="basis-full pt-0.5">
                <SettingsOptionPicker
                  ariaLabel={tr("settings.logLimit")}
                  desktopClassName={wideDesktop ? "is-compact" : "w-full"}
                  activeIndex={LOG_LIMIT_TIERS.indexOf(logLimitMb as typeof LOG_LIMIT_TIERS[number])}
                  options={LOG_LIMIT_TIERS.map((mb) => ({
                    key: mb,
                    label: formatCacheLimitLabel(mb),
                    active: logLimitMb === mb,
                    disabled: !playbackLog.ready || playbackLog.pending || logSavingLimit,
                    onSelect: () => {
                      if (!playbackLog.ready || playbackLog.pending || logSavingLimit || logLimitMb === mb) return;
                      setLogSavingLimit(true);
                      void setPlaybackLogLimit(mb)
                        .then(() => {
                          toast(mb === 0
                            ? tr("settings.logLimitSetToUnlimited")
                            : tr("settings.logLimitSetTo", formatCacheLimitLabel(mb)), "ok");
                        })
                        .catch((e) => toast(formatUserError(e, N_("settings.failedToSavePleaseRetry")), "info"))
                        .finally(() => setLogSavingLimit(false));
                    },
                  }))}
                />
              </div>
            </div>
            <Button disabled={!playbackLog.ready || playbackLog.pending || clearingLog}
              onClick={() => { setClearLogError(""); void refreshPlaybackLogStatus(); setClearLogOpen(true); }}
              className="ios-settings-row text-left pressable disabled:opacity-60">
              <span className="ios-setting-icon"><IBroom size={16} /></span>
              <div className="flex-1 min-w-0">
                <div className="text-[14px] text-on">{tr("settings.clearLogs")}</div>
                <div className="text-[12px] text-mut">{playbackLog.usedBytes > 0
                  ? (logUnlimited
                      ? tr("settings.usingUnlimited", formatLogSize(playbackLog.usedBytes))
                      : tr("settings.usingOf", formatLogSize(playbackLog.usedBytes), formatCacheLimitLabel(logLimitMb)))
                  : (logUnlimited
                      ? tr("settings.noLogUsageUnlimited")
                      : tr("settings.noLogUsageLimit", formatCacheLimitLabel(logLimitMb)))}</div>
              </div>
              <IChevR size={15} className="text-mut" />
            </Button>
            {playbackLog.path && <SettingsDisclosure title={tr("settings.logStorageLocation")} icon={<IFileText size={16} />}>
              {playbackLog.path}
            </SettingsDisclosure>}
                </>
            </>
          ))}

          {section("phSpareC", null, () => null)}
          {section("phSpareD", null, () => null)}

          {wideDesktop && section("sources", sourceSummary, () => (
            (sourcesGroupVisited || sourcesVisible) ? (
              <Suspense fallback={<div className="flex justify-center py-8"><Loader className="w-6 h-6" /></div>}>
                <SourceManager
                  embedded
                  open={sourcesVisible}
                  onClose={() => {}}
                  onOpenLines={capabilities.lines ? () => setLineOpen(true) : undefined}
                  lineBase={lineBase}
                  lineLoaded={lineLoaded}
                  lineError={lineError}
                  autoLineOn={autoLineOn}
                  onToggleAutoLine={handleToggleAutoLine}
                />
              </Suspense>
            ) : null
          ))}

              </>}
            </div>
          </div>

        </div>
      </div>
      <ScrollEdgeButtons
        target={scrollRef}
        inset="page"
        active={!covered && !agreementOpen && !clearOpen && !clearLogOpen && !cookieManagerOpen && !lineOpen && !sourceOpen && !lanOpen && !contentOpen && diagReport === null}
      />

      {cookieManagerOpen && (
        <Suspense fallback={null}>
          <SiteCookieManagerModal
            open={cookieManagerOpen}
            onClose={() => { setCookieManagerOpen(false); void readCookies(); }}
            onChanged={readCookies}
          />
        </Suspense>
      )}

      {capabilities.lines && (lineVisited || lineOpen) && (
        <Suspense fallback={null}>
          <LinePicker open={lineOpen} onClose={() => { setLineOpen(false); readLine(); }} />
        </Suspense>
      )}
      {!wideDesktop && sourceMounted && (
        <Suspense fallback={null}>
          <SourceManager
            open={sourceOpen}
            onClose={() => setSourceOpen(false)}
            onOpenLines={capabilities.lines ? () => setLineOpen(true) : undefined}
            lineBase={lineBase}
            lineLoaded={lineLoaded}
            lineError={lineError}
            autoLineOn={autoLineOn}
            onToggleAutoLine={handleToggleAutoLine}
          />
        </Suspense>
      )}
      {!wideDesktop && lanOpen && (
        <Suspense fallback={null}>
          <LanInterconnect
            open={lanOpen}
            onClose={() => { setLanOpen(false); refreshPeers(); }}
            onSourcesChanged={refreshPeers}
          />
        </Suspense>
      )}
      {!wideDesktop && contentOpen && (
        <Sheet open={contentOpen} onClose={() => setContentOpen(false)} label={tr("settings.group.content")}>
          <DialogHeader title={tr("settings.group.content")} onClose={() => setContentOpen(false)} />
          <div className="flex-1 min-h-0 scroll-y overflow-y-auto p-4">
            <ContentPreferencesSettings />
          </div>
        </Sheet>
      )}

      <Modal label={tr("settings.renameGroupTitle")} open={renamingGroup !== null} onClose={() => setRenamingGroup(null)} width={360}>
        <div className="flex flex-col gap-4 p-5">
          <h2 className="m-0 text-[17px] font-bold text-on">{tr("settings.renameGroupTitle")}</h2>
          <Input
            value={renameValue}
            maxLength={24}
            autoFocus
            placeholder={renamingGroup ? tr(SETTING_GROUP_TITLES[renamingGroup as SettingGroup]) : ""}
            onChange={(e) => setRenameValue(e.target.value)}
            aria-label={tr("settings.renameGroupTitle")}
          />
          <div className="flex gap-3">
            <Button className="flex-1" onClick={() => setRenamingGroup(null)}>{tr("common.cancel")}</Button>
            <Button variant="primary" className="flex-1" onClick={commitRename}>{tr("common.save")}</Button>
          </div>
        </div>
      </Modal>

      <Modal label={tr("common.termsOfUseAndDisclaimer")} open={agreementOpen} onClose={() => setAgreementOpen(false)} width={680}>
        <div className="flex flex-col min-h-0 max-h-[78dvh]">
          <DialogHeader title={tr("common.termsOfUseAndDisclaimer")} onClose={() => setAgreementOpen(false)} />
          <div className="flex-1 min-h-0 scroll-y p-5 select-text" tabIndex={0} aria-label={tr("agreement.agreementText")}>
            <p className="text-[12px] text-mut mb-4">{tr("settings.agreementVViewingDoesNotAlter", USAGE_AGREEMENT_VERSION)}</p>
            {agreementOpen && (
              <Suspense fallback={<div className="flex justify-center py-8"><Loader className="w-6 h-6" /></div>}>
                <UsageAgreementText />
              </Suspense>
            )}
          </div>
        </div>
      </Modal>

      <Modal label={tr("settings.networkDiagnosticReport")} open={diagReport !== null} onClose={() => setDiagReport(null)} width={520}>
        <div className="flex flex-col min-h-0">
          <DialogHeader title={tr("settings.networkDiagnosticReport")} onClose={() => setDiagReport(null)} />
          <div className="p-5">
            <p className="text-[13px] text-mut">{tr("settings.diagnosticsCompleteButAutoCopyFailed")}</p>
            <TextArea readOnly aria-label={tr("settings.networkDiagnosticReport")} value={diagReport ?? ""}
              className="w-full h-64 mt-3 p-3 rounded-(--r-sm) bg-s3 text-[12px] text-on resize-none" />
            <div className="flex gap-2 mt-4">
              <Button variant="secondary" onClick={() => setDiagReport(null)} className={`flex-1 ${isMobile ? "min-h-11" : "min-h-10"}`}>{tr("common.close")}</Button>
              <Button variant="primary" disabled={copyingReport} onClick={async () => {
                if (diagReport === null) return;
                setCopyingReport(true);
                try { await copyText(diagReport); toast(tr("settings.networkDiagnosticReportCopied"), "ok"); setDiagReport(null); }
                catch { toast(tr("settings.copyFailedPleaseSelectTheReport"), "info"); }
                finally { setCopyingReport(false); }
              }} className={`flex-1 ${isMobile ? "min-h-11 px-4" : "min-h-10"}`}>{copyingReport ? tr("settings.copying") : tr("settings.copyReport")}</Button>
            </div>
          </div>
        </div>
      </Modal>

      <ConfirmDialog
        open={clearOpen}
        onClose={() => { if (!clearBusy.current) setClearOpen(false); }}
        title={tr("settings.clearCache")}
        body={
          cacheUnlimited
            ? tr("settings.thoroughlyClearsCachedImagesVideo")
            : tr("settings.thoroughlyClearsCachedImagesVideoWithValue", formatCacheLimitLabel(cacheLimitMb))
        }
        confirmLabel={clearing ? tr("settings.clearing") : tr("settings.clearNow")}
        danger
        busy={clearing}
        error={clearError || null}
        onConfirm={async () => {
          if (clearBusy.current) return;
          clearBusy.current = true;
          setClearing(true); setClearError("");
          try {
            const res = await api.clearCache();
            clearFavoriteSnapshots();
            await coverCache.clear();
            await readCache();
            void readCover();
            setClearOpen(false);
            toast(
              res.freedBytes && res.freedBytes > 0
                ? tr("settings.cacheClearedFreed", formatCacheBytes(res.freedBytes))
                : tr("settings.cacheCleared"),
              "ok",
            );
          } catch (error) {
            setClearError(formatUserError(error, N_("settings.clearFailedPleaseRetry")));
          } finally { clearBusy.current = false; setClearing(false); }
        }}
      />

      <ConfirmDialog
        open={clearLogOpen}
        onClose={() => { if (!clearLogBusy.current) setClearLogOpen(false); }}
        title={tr("settings.clearLogs")}
        body={
          logUnlimited
            ? tr("settings.removesLocallyStoredPlaybackDiagnostic")
            : tr("settings.removesLocallyStoredPlaybackDiagnosticWithValue", formatCacheLimitLabel(logLimitMb))
        }
        confirmLabel={clearingLog ? tr("settings.clearing") : tr("settings.clearNow")}
        danger
        busy={clearingLog}
        error={clearLogError || null}
        onConfirm={async () => {
          if (clearLogBusy.current) return;
          clearLogBusy.current = true;
          setClearingLog(true); setClearLogError("");
          try {
            const res = await clearPlaybackLog();
            setClearLogOpen(false);
            toast(
              res.freedBytes > 0
                ? tr("settings.logsClearedFreed", formatLogSize(res.freedBytes))
                : tr("settings.logsCleared"),
              "ok",
            );
          } catch (error) {
            setClearLogError(formatUserError(error, N_("settings.clearFailedPleaseRetry")));
          } finally { clearLogBusy.current = false; setClearingLog(false); }
        }}
      />

    </div>
  );
}
