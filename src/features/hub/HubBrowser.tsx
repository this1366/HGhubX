import { Fragment, lazy, Suspense, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { api, isMobile, type InstalledSourceSummary } from "../../shared/api/api";
import { isPostCard } from "../../shared/api/cardKind";
import type { HubAccount, HubCatalog, HubCatalogItem, HubInbox, HubInboxMessage, HubSavedAccount, VideoCard } from "../../shared/api/types";
import { formatUserError } from "../../shared/api/errorFormat";
import { tr } from "../../shared/i18n";
import { notifySourceChanged } from "../../shared/lib/sourceEvents";
import { useNavigationActions, useToast } from "../../shared/model/store";
import { PULL_REFRESHING_HEIGHT, usePullToRefresh } from "../account/usePullToRefresh";
import { useLongPress as useSharedLongPress } from "../../shared/ui/hooks/useLongPress";
import { Button, Input } from "../../shared/ui/ios/controls";
import { Loader } from "../../shared/ui/ios/effects";
import { IBell, ICoin, IComment, IDownload, IEyeOff, IFlag, IHeart, IHeartF, IPlayF, IRefresh, IUpload } from "../../shared/ui/icons";
import { DialogHeader, Modal, Sheet } from "../../shared/ui/ui";
import { dedupeRules, isItemBlocked, loadBlockRules, ruleMatchesItem, saveBlockRules, type BlockRule } from "./blockRules";
import { loadBadgeVisibility, saveBadgeVisibility, type BadgeKind, type BadgeVisibility } from "./badgeVisibility";
import HubAccountsModal from "./HubAccountsModal";
import HubBlockModal from "./HubBlockModal";
import HubCommentsModal from "./HubCommentsModal";
import HubFollowModal from "./HubFollowModal";
import HubInboxModal from "./HubInboxModal";
import HubPointsModal from "./HubPointsModal";
import HubRequestsModal from "./HubRequestsModal";
import { loadReadIds, messageKey, saveReadIds } from "./inboxRead";
import HubUploadModal from "./HubUploadModal";
import {
  isAuthorFollowed, loadFollowedAuthors, markAuthorSeen, saveFollowedAuthors, toggleFollowAuthor,
  type FollowedAuthor,
} from "./followAuthors";

const SourceImportPrompt = lazy(() => import("../../app/SourceImportPrompt"));

type HubFilter = "all" | "updatable" | "installed" | "unlocked" | "locked"
  | "today" | "todayListed" | "topLiked" | "topImported" | "follow" | "mine";
type HubItemStatus = "updatable" | "installed" | "unlocked" | "locked";

/** 「今日更新」按钮循环顺序，与源广场官网的排序/筛选口径对齐。 */
const TODAY_CYCLE: readonly HubFilter[] = ["today", "todayListed", "topLiked", "topImported"];

/** 长按触发次要操作（屏蔽作者 / 屏蔽此源），短按仍走正常点击。 */
function useLongPress(onLongPress: () => void, onClick?: () => void) {
  const timerRef = useRef<number | null>(null);
  const firedRef = useRef(false);
  const callbacks = useRef({ onLongPress, onClick });
  callbacks.current = { onLongPress, onClick };
  const clear = () => {
    if (timerRef.current !== null) {
      window.clearTimeout(timerRef.current);
      timerRef.current = null;
    }
  };
  useEffect(() => clear, []);
  return {
    onPointerDown: () => {
      firedRef.current = false;
      clear();
      timerRef.current = window.setTimeout(() => {
        firedRef.current = true;
        callbacks.current.onLongPress();
      }, 550);
    },
    onPointerUp: clear,
    onPointerLeave: clear,
    onPointerCancel: clear,
    onClick: () => {
      if (firedRef.current) { firedRef.current = false; return; }
      callbacks.current.onClick?.();
    },
  };
}

/** 兼容解析 `/api/source-votes/me` 的多种返回形态。 */
function parseMyVote(raw: Record<string, unknown> | null, slug: string): "like" | "unavailable" | null {
  if (!raw) return null;
  const asVote = (v: unknown): "like" | "unavailable" | null => {
    if (v === "like" || v === "unavailable") return v;
    if (v && typeof v === "object") {
      const obj = v as Record<string, unknown>;
      const kind = obj.vote ?? obj.kind ?? obj.value;
      if (kind === "like" || kind === "unavailable") return kind;
      if (obj.liked === true) return "like";
      if (obj.unavailable === true) return "unavailable";
    }
    return null;
  };
  const direct = asVote(raw[slug]);
  if (direct) return direct;
  const container = raw.votes ?? raw.userVotes ?? raw.items;
  if (container && typeof container === "object") {
    if (!Array.isArray(container)) {
      const found = asVote((container as Record<string, unknown>)[slug]);
      if (found) return found;
    } else {
      for (const entry of container as unknown[]) {
        if (entry && typeof entry === "object" && (entry as Record<string, unknown>).slug === slug) {
          const found = asVote(entry);
          if (found) return found;
        }
      }
    }
  }
  return null;
}

/**
 * 目录条目与本地 `manifest.id` 比对的有效 ID（与网页一致）：
 * 自签源取 `baseManifestId`，其余取 `slug`。绝不能同时匹配两者——
 * 同组多版本共享 `baseManifestId`，同时匹配会把同组最高版本误判成「可更新」。
 */
function catalogEntryId(item: HubCatalogItem): string {
  return item.signatureStatus === "self_signed" ? item.baseManifestId : item.slug;
}

/** 与 Rust `source::manifest::parse_semver` / `semver_gt` 保持同一口径。 */
function parseSemver(version: string): [number, number, number] | null {
  const core = version.trim().split("-")[0];
  const parts = core.split(".");
  if (parts.length !== 3) return null;
  const nums = parts.map((part) => (/^\d+$/.test(part) ? Number(part) : NaN));
  if (nums.some((n) => !Number.isSafeInteger(n))) return null;
  return [nums[0], nums[1], nums[2]];
}

function semverGt(candidate: string, current: string): boolean {
  const a = parseSemver(candidate);
  const b = parseSemver(current);
  if (!a || !b) return false;
  return a[0] > b[0] || (a[0] === b[0] && (a[1] > b[1] || (a[1] === b[1] && a[2] > b[2])));
}

/**
 * 源广场：目录浏览 + 登录 + 单源导入。
 * 契约见 docs/rfc/0002-hub-client.md。导入经 `source_resolve_import` 走既有
 * 预览/验签/安装管线，广场包不享受任何信任豁免。
 */
export default function HubBrowser({ open, onClose }: { open: boolean; onClose: () => void }) {
  const toast = useToast();
  const { push } = useNavigationActions();
  const [catalog, setCatalog] = useState<HubCatalog | null>(null);
  const [loading, setLoading] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const scrollRef = useRef<HTMLDivElement>(null);
  const listScrollTopRef = useRef(0);
  const [installed, setInstalled] = useState<InstalledSourceSummary[]>([]);
  const [filter, setFilter] = useState<HubFilter>("all");
  const [error, setError] = useState("");
  const [query, setQuery] = useState("");
  const [tagFilter, setTagFilter] = useState<string | null>(null);
  const [selectedSlug, setSelectedSlug] = useState<string | null>(null);
  const [account, setAccount] = useState<HubAccount | null>(null);
  const [savedAccounts, setSavedAccounts] = useState<HubSavedAccount[]>([]);
  const [loginOpen, setLoginOpen] = useState(false);
  const [uploadOpen, setUploadOpen] = useState(false);
  const [blockOpen, setBlockOpen] = useState(false);
  const [blockRules, setBlockRules] = useState<BlockRule[]>(() => loadBlockRules());
  const [badgeVisibility, setBadgeVisibility] = useState<BadgeVisibility>(() => loadBadgeVisibility());
  const [follows, setFollows] = useState<FollowedAuthor[]>([]);
  // 关注跟随广场账号：账号变化（含首次加载与切换账号）时重载该账号自己的关注列表。
  const followAccountId = account?.author?.id ?? "";
  useEffect(() => {
    setFollows(loadFollowedAuthors(followAccountId));
  }, [followAccountId]);
  const [followOpen, setFollowOpen] = useState(false);
  const [followExpanded, setFollowExpanded] = useState<Set<string>>(() => new Set());
  // 从关注动态点开源进入详情时置位：返回后回到关注动态弹窗（保留展开状态）。
  const followReturnRef = useRef(false);
  const [inboxOpen, setInboxOpen] = useState(false);
  const [requestsOpen, setRequestsOpen] = useState(false);
  const [inbox, setInbox] = useState<HubInbox>({ items: [] });
  const [inboxLoading, setInboxLoading] = useState(false);
  const [inboxError, setInboxError] = useState("");
  const [inboxReadIds, setInboxReadIds] = useState<Set<string>>(() => new Set());
  const [pointsOpen, setPointsOpen] = useState(false);
  const [accountsOpen, setAccountsOpen] = useState(false);
  const [keyInput, setKeyInput] = useState("");
  const [loginBusy, setLoginBusy] = useState(false);
  const [loginError, setLoginError] = useState("");
  const [importingSlug, setImportingSlug] = useState<string | null>(null);
  const [testBusy, setTestBusy] = useState(false);
  const [cart, setCart] = useState<string[]>([]);
  const [batchBusy, setBatchBusy] = useState(false);
  const [batchProgress, setBatchProgress] = useState("");
  // 导入前置确认：与本地一致的重装确认 / 消耗积分解锁确认。
  const [reimportAsk, setReimportAsk] = useState<HubCatalogItem | null>(null);
  const [unlockAsk, setUnlockAsk] = useState<{ slugs: string[]; names: string[]; after: string[]; testSlug?: string } | null>(null);
  // 批量购买后：先展示应用自带的导入选择页，由用户勾选后真正导入。
  const [hubImportPrompt, setHubImportPrompt] = useState<{ urls: string[] } | null>(null);
  const [askBusy, setAskBusy] = useState(false);
  const [askError, setAskError] = useState("");
  const [commentsOpen, setCommentsOpen] = useState(false);
  const [myVote, setMyVote] = useState<"like" | "unavailable" | null>(null);
  const [voteBusy, setVoteBusy] = useState(false);
  const [voteCounts, setVoteCounts] = useState<Record<string, { likeCount?: number; unavailableCount?: number; commentCount?: number }>>({});
  // 导入保护窗口：解锁确认弹窗关闭 / 导入完成瞬间忽略误触的关闭请求，避免退出源广场。
  const importGuardUntilRef = useRef(0);
  const importActiveRef = useRef(false);

  const load = useCallback(async () => {
    setLoading(true);
    setError("");
    try {
      setCatalog(await api.hubCatalog(false));
    } catch (err) {
      setError(formatUserError(err));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    if (open && !catalog && !loading && !error) void load();
  }, [open, catalog, loading, error, load]);

  // 进入源广场时静默拉取最新目录，避免 30 分钟本地缓存导致与官网数据不同步（断网则回退缓存）。
  useEffect(() => {
    if (!open) return;
    let alive = true;
    api.hubCatalog(true)
      .then((doc) => { if (alive) setCatalog(doc); })
      .catch(() => {});
    return () => { alive = false; };
  }, [open]);

  const refreshCatalog = useCallback(async () => {
    if (refreshing || loading) return;
    setRefreshing(true);
    try {
      setCatalog(await api.hubCatalog(true));
      setError("");
      toast(tr("hub.refreshed"), "ok");
    } catch (err) {
      toast(`${tr("hub.loadFailed", formatUserError(err))}`, "info");
    } finally {
      setRefreshing(false);
    }
  }, [refreshing, loading, toast]);

  const { pullContentRef, pullIndicatorRef, pullStage } = usePullToRefresh({
    scrollRef,
    active: open && !selectedSlug && !loginOpen && !uploadOpen && !blockOpen && !inboxOpen && !pointsOpen && !requestsOpen && !followOpen && !accountsOpen && !reimportAsk && !unlockAsk && !hubImportPrompt,
    disabled: !isMobile || refreshing,
    refreshing,
    onRefresh: refreshCatalog,
    allowInsideDialog: true,
  });

  // 详情态的返回（系统返回键 / Escape / 遮罩 / 顶部把手 / ×）先离开详情：
  // 若详情是从关注动态点进来的则回到关注动态弹窗，否则回到列表首页；
  // 只有列表态的返回才关闭源广场弹窗。
  const handleClose = useCallback(() => {
    if (hubImportPrompt || importActiveRef.current || Date.now() < importGuardUntilRef.current) return;
    if (selectedSlug) {
      setSelectedSlug(null);
      if (followReturnRef.current) {
        followReturnRef.current = false;
        setFollowOpen(true);
      }
      return;
    }
    onClose();
  }, [hubImportPrompt, selectedSlug, onClose]);

  // 完整退出源广场（关闭整个弹窗）后，关注动态恢复默认全部折叠。
  useEffect(() => {
    if (open) return;
    setHubImportPrompt(null);
    followReturnRef.current = false;
    setFollowExpanded(new Set());
  }, [open]);

  // 详情被其他路径关闭（如导入成功回到列表）时清掉返回关注动态标记，避免影响下次打开详情。
  useEffect(() => {
    if (!selectedSlug) followReturnRef.current = false;
  }, [selectedSlug]);

  const toggleFollowAuthorExpanded = useCallback((authorId: string) => {
    setFollowExpanded((prev) => {
      const next = new Set(prev);
      if (next.has(authorId)) next.delete(authorId);
      else next.add(authorId);
      return next;
    });
  }, []);

  const openDetail = useCallback((slug: string) => {
    listScrollTopRef.current = scrollRef.current?.scrollTop ?? 0;
    followReturnRef.current = false;
    setSelectedSlug(slug);
  }, []);

  useLayoutEffect(() => {
    const scroller = scrollRef.current;
    if (!scroller) return;
    scroller.scrollTop = selectedSlug === null ? listScrollTopRef.current : 0;
  }, [selectedSlug]);

  useEffect(() => {
    if (!open) return;
    let alive = true;
    // 断网/网关异常时保留上次成功账号态，避免被误判为未登录。
    api.hubAccount()
      .then((res) => { if (alive) setAccount(res); })
      .catch(() => {});
    return () => { alive = false; };
  }, [open]);

  const loadInstalled = useCallback(async () => {
    try {
      const state = await api.sourceState();
      setInstalled(state.sources ?? []);
    } catch {
      /* 本地源状态不可读时保持空，不阻塞目录浏览 */
    }
  }, []);

  useEffect(() => {
    if (open) void loadInstalled();
  }, [open, loadInstalled]);

  const authorId = account?.author?.id ?? "";
  const loadInbox = useCallback(async (silent = false) => {
    if (!silent) setInboxLoading(true);
    setInboxError("");
    try {
      const res = await api.hubInbox();
      setInbox(res);
      if (res.authed === false) setAccount({ authed: false });
    } catch (err) {
      if (!silent) setInboxError(formatUserError(err));
    } finally {
      if (!silent) setInboxLoading(false);
    }
  }, []);

  useEffect(() => {
    if (open && account?.authed) void loadInbox(true);
  }, [open, account?.authed, loadInbox]);

  useEffect(() => {
    setInboxReadIds(loadReadIds(authorId));
  }, [authorId]);

  const markInboxRead = useCallback((keys: string[]) => {
    if (!keys.length) return;
    const next = new Set(inboxReadIds);
    for (const key of keys) next.add(key);
    setInboxReadIds(next);
    saveReadIds(authorId, next);
  }, [authorId, inboxReadIds]);

  const inboxUnread = useMemo(
    () => inbox.items.filter((item) => !inboxReadIds.has(messageKey(item))).length,
    [inbox.items, inboxReadIds],
  );

  const submitLogin = async () => {
    const key = keyInput.trim();
    if (!key) {
      setLoginError(tr("hub.keyEmpty"));
      return;
    }
    setLoginBusy(true);
    setLoginError("");
    try {
      const res = await api.hubLogin(key);
      if (res?.authed) {
        setAccount(res);
        setKeyInput("");
        setLoginOpen(false);
        // 若是从「账号」弹窗点「登录其他账号」过来的，重开列表让用户直接切换。
        setAccountsOpen(true);
      } else {
        setLoginError(tr("error.hubLoginFailed"));
      }
    } catch (err) {
      setLoginError(formatUserError(err));
    } finally {
      setLoginBusy(false);
    }
  };

  const logout = async () => {
    try {
      await api.hubLogout();
    } catch {
      /* 本地会话已清空即可 */
    }
    setAccount({ authed: false });
    setInbox({ items: [] });
    setInboxReadIds(new Set());
    setInboxOpen(false);
    setFilter((prev) => (prev === "mine" ? "all" : prev));
  };

  /** 切换/删除账号后统一刷新账号态：未授权则清空消息与未读。 */
  const handleAccountSwitched = useCallback((doc: HubAccount) => {
    setAccount(doc);
    if (doc.authed) {
      void loadInbox(true);
    } else {
      setInbox({ items: [] });
      setInboxReadIds(new Set());
      setFilter((prev) => (prev === "mine" ? "all" : prev));
    }
    // 弹窗保持打开：用户可在列表内继续切换或退出登录。
  }, [loadInbox]);

  const loadSavedAccounts = useCallback(async () => {
    try {
      const res = await api.hubSavedAccounts();
      setSavedAccounts(res.accounts ?? []);
    } catch {
      /* 断网/读取失败时保留上次列表，交互退回账号弹窗 */
    }
  }, []);

  useEffect(() => {
    if (open) void loadSavedAccounts();
  }, [open, account?.author?.id, loadSavedAccounts]);

  // 已登录且存在其他保存账号时，点击账号名直接切换；长按打开登录页。
  const otherSavedAccount = useMemo(
    () => savedAccounts.find((row) => !row.active && row.authorId !== (account?.author?.id ?? "")),
    [savedAccounts, account?.author?.id],
  );
  const quickSwitchEnabled = account?.authed === true && !!otherSavedAccount;

  const quickSwitchAccount = useCallback(async (target: HubSavedAccount) => {
    try {
      const doc = await api.hubSwitchAccount(target.authorId);
      handleAccountSwitched(doc);
      toast(
        doc.authed
          ? tr("hub.accountSwitched", doc.author?.nickname || target.nickname || target.authorId)
          : tr("hub.accountsExpired"),
        doc.authed ? "ok" : "info",
      );
      void loadSavedAccounts();
    } catch (err) {
      toast(formatUserError(err), "info");
    }
  }, [handleAccountSwitched, loadSavedAccounts, toast]);

  const accountNamePress = useSharedLongPress({
    enabled: true,
    onLongPress: () => setAccountsOpen(true),
  });

  /** 真正执行导入；成功后留在源广场列表页（toast 提示，本地源状态后台刷新）。 */
  const runImport = async (slugs: string[], onDone?: () => void) => {
    if (!account?.authed) {
      setLoginOpen(true);
      return;
    }
    if (!slugs.length) return;
    importActiveRef.current = true;
    if (slugs.length === 1) {
      const slug = slugs[0];
      if (importingSlug) return;
      setImportingSlug(slug);
      try {
        const urls = await api.hubDownloadUrls([slug]);
        const url = urls.mode === "preset"
          ? urls.url
          : urls.items?.find((item) => item.slug === slug)?.url;
        if (!url) throw new Error(tr("hub.importFailed"));
        const res = await api.sourceResolveImport(url, true);
        if (res.kind === "imported") {
          toast(tr("hub.imported", res.summary.name, res.summary.version), "ok");
          notifySourceChanged();
          void loadInstalled();
          setSelectedSlug(null);
          onDone?.();
        } else if (res.kind === "bundleImported") {
          toast(tr("hub.sourceVerdict", res.imported.length, res.failed.length), res.failed.length ? "info" : "ok");
          if (res.imported.length) {
            notifySourceChanged();
            void loadInstalled();
            setSelectedSlug(null);
            onDone?.();
          }
        } else {
          toast(tr("hub.importFailed"), "info");
        }
      } catch (err) {
        toast(`${tr("hub.importFailed")}：${formatUserError(err)}`, "info");
      } finally {
        setImportingSlug(null);
        importActiveRef.current = false;
        importGuardUntilRef.current = Date.now() + 1500;
      }
      return;
    }
    if (batchBusy) return;
    setBatchBusy(true);
    setBatchProgress("");
    let okCount = 0;
    let failCount = 0;
    try {
      const urls = await api.hubDownloadUrls(slugs);
      const list = urls.mode === "preset" && urls.url
        ? [urls.url]
        : (urls.items ?? []).map((item) => item.url);
      if (!list.length) throw new Error(tr("hub.importFailed"));
      let done = 0;
      for (const url of list) {
        done += 1;
        setBatchProgress(tr("hub.importProgress", done, list.length));
        try {
          const res = await api.sourceResolveImport(url, true);
          if (res.kind === "imported") okCount += 1;
          else if (res.kind === "bundleImported") {
            okCount += res.imported.length;
            failCount += res.failed.length;
          } else failCount += 1;
        } catch {
          failCount += 1;
        }
      }
      toast(tr("hub.sourceVerdict", okCount, failCount), failCount ? "info" : "ok");
      if (okCount > 0) {
        notifySourceChanged();
        void loadInstalled();
        setCart([]);
        setSelectedSlug(null);
        onDone?.();
      }
    } catch (err) {
      toast(`${tr("hub.importFailed")}：${formatUserError(err)}`, "info");
    } finally {
      setBatchBusy(false);
      setBatchProgress("");
      importActiveRef.current = false;
      importGuardUntilRef.current = Date.now() + 1500;
    }
  };

  /**
   * 详情页导入入口：与本地一致的同版本源先弹确认（可选不导入），
   * 未解锁源先走积分解锁确认，其余直接导入。
   */
  const requestImport = (slug: string) => {
    if (!account?.authed) {
      setLoginOpen(true);
      return;
    }
    const item = items.find((entry) => entry.slug === slug);
    if (!item) return;
    const status = statusOf(item);
    if (status === "installed") {
      setAskError("");
      setReimportAsk(item);
      return;
    }
    if (status === "locked" || needsUnlockFor(item)) {
      setAskError("");
      setUnlockAsk({ slugs: [item.slug], names: [item.name], after: [item.slug] });
      return;
    }
    void runImport([slug]);
  };

  /**
   * 选源篮批量导入入口：跳过与本地一致的同版本源，
   * 未解锁源先弹解锁确认（含成本与余额），确认后连同其余源一起导入。
   */
  const requestBatch = (slugs: string[]) => {
    if (!account?.authed) {
      setLoginOpen(true);
      return;
    }
    if (!slugs.length || batchBusy || importingSlug) return;
    const same: string[] = [];
    const locked: string[] = [];
    const todo: string[] = [];
    for (const slug of slugs) {
      const item = items.find((entry) => entry.slug === slug);
      if (!item) continue;
      const status = statusOf(item);
      if (status === "installed") same.push(slug);
      else if (status === "locked" || needsUnlockFor(item)) locked.push(slug);
      else todo.push(slug);
    }
    if (same.length) toast(tr("hub.skipInstalled", same.length), "info");
    if (!locked.length && !todo.length) return;
    if (locked.length) {
      setAskError("");
      setUnlockAsk({
        slugs: locked,
        names: locked.map((slug) => items.find((entry) => entry.slug === slug)?.name ?? slug),
        after: [...todo, ...locked],
      });
      return;
    }
    void runImport(todo);
  };

  /**
   * 一键检测：切换到该本地源后随机抽一页视频并随机打开一个播放，
   * 用来快速确认这个源能否正常加载/播放。播放页压在当前页面栈上，
   * 返回即回到源广场（不切首页、不关弹窗，避免出现两路播放）。
   */
  const testPlay = async (item: HubCatalogItem) => {
    if (testBusy) return;
    setTestBusy(true);
    try {
      const state = await api.sourceState();
      const effectiveId = catalogEntryId(item);
      const local = state.sources.find((s) => s.id === item.slug)
        ?? state.sources.find((s) => s.id === effectiveId && s.name === item.name && s.version === item.version)
        ?? state.sources.find((s) => s.id === effectiveId);
      if (!local) {
        toast(tr("hub.testPlayNotInstalled"), "info");
        return;
      }
      const next = await api.sourceActivate(local.id);
      const resolved = next?.sources?.find((s) => s.active)?.id ?? next?.activeSourceId ?? null;
      if (resolved !== local.id) throw new Error(tr("hub.testPlayFailed"));
      notifySourceChanged(next);
      let videos: VideoCard[] = [];
      const first = await api.feed(1, 30);
      const pages = Math.min(Math.max(first?.pagination?.pages ?? 1, 1), 20);
      const targetPage = pages > 1 ? 1 + Math.floor(Math.random() * pages) : 1;
      const res = targetPage === 1 ? first : await api.feed(targetPage, 30);
      videos = (res?.items ?? []).filter((x) => !isPostCard(x));
      if (!videos.length) {
        const fallback = await api.feed(1, 30);
        videos = (fallback?.items ?? []).filter((x) => !isPostCard(x));
      }
      if (!videos.length) {
        toast(tr("hub.testPlayEmpty"), "info");
        return;
      }
      const index = Math.floor(Math.random() * videos.length);
      push({
        kind: "feed",
        videoIds: videos.map((v) => v.id),
        index,
        title: tr("hub.testPlayTitle", item.name),
      });
    } catch (err) {
      toast(`${tr("hub.testPlayFailed")}：${formatUserError(err)}`, "info");
    } finally {
      setTestBusy(false);
    }
  };

  /** 检测入口：未安装/需更新先导入（未解锁先走解锁确认），已安装直接切换试播。 */
  const requestTestPlay = (item: HubCatalogItem) => {
    if (!account?.authed) {
      setLoginOpen(true);
      return;
    }
    if (testBusy || importingSlug || batchBusy) return;
    const status = statusOf(item);
    if (status === "locked" || needsUnlockFor(item)) {
      setAskError("");
      setUnlockAsk({ slugs: [item.slug], names: [item.name], after: [item.slug], testSlug: item.slug });
      return;
    }
    if (status === "installed") {
      void testPlay(item);
      return;
    }
    void runImport([item.slug], () => void testPlay(item));
  };

  /** 解锁确认：成功后刷新账号（余额/已解锁），并继续导入 `after` 中的源。 */
  const confirmUnlock = async () => {
    if (!unlockAsk || askBusy) return;
    const cost = unlockCost * unlockAsk.slugs.length;
    setAskBusy(true);
    setAskError("");
    try {
      const res = await api.hubUnlock(unlockAsk.slugs, cost);
      const balance = res.balance ?? Math.max(0, (account?.points ?? 0) - cost);
      toast(tr("hub.unlockSuccess", res.unlockedSlugs?.length ?? unlockAsk.slugs.length, balance), "ok");
      importGuardUntilRef.current = Date.now() + 5000;
      setUnlockAsk(null);
      const after = unlockAsk.after;
      const testItem = unlockAsk.testSlug ? items.find((entry) => entry.slug === unlockAsk.testSlug) : undefined;
      setAccount(await api.hubAccount());
      // 批量购买后先弹出应用内置的导入选择页，由用户决定「仅选新增与更新」或「全选」。
      if (after.length > 1) {
        try {
          const urls = await api.hubDownloadUrls(after);
          const list = urls.mode === "preset" && urls.url
            ? [urls.url]
            : (urls.items ?? []).map((item) => item.url).filter(Boolean);
          if (list.length > 1) {
            setHubImportPrompt({ urls: list });
            return;
          }
        } catch {
          // 拿不到下载链接时回退到原有逐个导入流程，避免已付款却未导入。
        }
      }
      if (after.length) void runImport(after, testItem ? () => void testPlay(testItem) : undefined);
      else if (testItem) void testPlay(testItem);
    } catch (err) {
      setAskError(formatUserError(err));
    } finally {
      setAskBusy(false);
    }
  };

  const toggleCart = (slug: string) => {
    setCart((prev) => (prev.includes(slug) ? prev.filter((s) => s !== slug) : [...prev, slug]));
  };

  /** 列表快捷加篮：把当前筛选结果前 10 个或全部加入选源篮（去重）。 */
  const addToCartBulk = (count: number | null) => {
    const candidates = filtered.filter((item) => !cart.includes(item.slug)).slice(0, count ?? filtered.length);
    if (!candidates.length) return;
    setCart((prev) => [...prev, ...candidates.map((item) => item.slug)]);
  };

  const updateBlockRules = useCallback((next: BlockRule[]) => {
    const clean = dedupeRules(next);
    setBlockRules(clean);
    saveBlockRules(clean);
  }, []);

  const addBlockRule = useCallback((rule: BlockRule) => {
    updateBlockRules([...blockRules, rule]);
  }, [blockRules, updateBlockRules]);

  const removeBlockRule = useCallback((rule: BlockRule) => {
    updateBlockRules(blockRules.filter((r) => !(r.kind === rule.kind && r.value === rule.value)));
  }, [blockRules, updateBlockRules]);

  /** 长按屏蔽管理 / 关注动态按钮显隐各自黑色数字角标，数值计算与按钮功能不变。 */
  const toggleBadgeVisibility = useCallback((kind: BadgeKind) => {
    const next = { ...badgeVisibility, [kind]: !badgeVisibility[kind] };
    setBadgeVisibility(next);
    saveBadgeVisibility(next);
    toast(next[kind] ? tr("hub.badgeShown") : tr("hub.badgeHidden"), "info");
  }, [badgeVisibility, toast]);
  const blockBadgePress = useSharedLongPress({ enabled: true, onLongPress: () => toggleBadgeVisibility("block") });
  const followBadgePress = useSharedLongPress({ enabled: true, onLongPress: () => toggleBadgeVisibility("follow") });

  /** 官网原始目录条目（今日更新 / 今日上架按此统计，与官网原始口径一致，不剔除已购源或屏蔽项）。 */
  const rawItems = useMemo(() => catalog?.items ?? [], [catalog?.items]);

  const items = useMemo(
    () => rawItems.filter((item) => !isItemBlocked(item, blockRules)),
    [rawItems, blockRules],
  );

  useEffect(() => {
    const visible = new Set(rawItems.map((item) => item.slug));
    setCart((prev) => prev.every((slug) => visible.has(slug)) ? prev : prev.filter((slug) => visible.has(slug)));
  }, [rawItems]);

  const installedById = useMemo(() => {
    const map = new Map<string, InstalledSourceSummary>();
    for (const source of installed) map.set(source.id, source);
    return map;
  }, [installed]);
  const unlockedSet = useMemo(
    () => new Set(account?.unlockedSlugs ?? []),
    [account?.unlockedSlugs],
  );

  // “我的上传”：与当前登录账号的作者身份匹配（同账号切换后自动跟随）。
  const myAuthorId = (account?.author?.id ?? "").toLowerCase();
  const myAuthorName = (account?.author?.nickname ?? "").toLowerCase();
  const isMineItem = useCallback((item: HubCatalogItem) => {
    if (myAuthorId) return (item.authorId || "").toLowerCase() === myAuthorId;
    if (!myAuthorName) return false;
    return (item.authorNickname || "").toLowerCase() === myAuthorName;
  }, [myAuthorId, myAuthorName]);

  /**
   * 同一有效 ID（自签→baseManifestId，其余→slug）在目录中的条目数。
   * 同组多版本（如爱奇艺 4 版共享 baseManifestId）仅凭本地 manifest.id 无法区分装了哪一条，
   * 必须再用「名称+版本 / 作者」消歧，否则会把同组最高版本误判成「可更新」。
   */
  const familySizes = useMemo(() => {
    const counts = new Map<string, number>();
    // 基于全量目录而非屏蔽后的列表，避免屏蔽同族条目后消歧变松。
    for (const item of catalog?.items ?? []) {
      const key = catalogEntryId(item);
      counts.set(key, (counts.get(key) ?? 0) + 1);
    }
    return counts;
  }, [catalog?.items]);

  /** 服务端下载校验按 slug 逐个解锁：除本人上传外，只认 unlockedSlugs 里的 slug。 */
  const needsUnlockFor = useCallback((item: HubCatalogItem) => {
    if (isMineItem(item)) return false;
    return !unlockedSet.has(item.slug);
  }, [isMineItem, unlockedSet]);

  const statusOf = useCallback((item: HubCatalogItem): HubItemStatus | null => {
    const local = installedById.get(catalogEntryId(item));
    if (local) {
      const familySize = familySizes.get(catalogEntryId(item)) ?? 1;
      let matched = familySize <= 1;
      if (!matched) {
        // 同族多版本：只有本地名称+版本精确一致、或同作者且版本更高时才算命中该条目。
        const sameNameVersion = local.name === item.name && local.version === item.version;
        const sameAuthor = (local.author || "").toLowerCase()
          === (item.authorNickname || item.author || "").toLowerCase();
        matched = sameNameVersion
          || (sameAuthor && semverGt(item.version, local.version));
      }
      if (matched) {
        if (semverGt(item.version, local.version)) {
          // 更高版本必须是已解锁 slug 才能直接更新；否则按未解锁走积分确认，避免 402。
          return needsUnlockFor(item) ? "unlocked" : "updatable";
        }
        // 同版本已安装：与账号解锁状态无关，切账号计数稳定。
        return "installed";
      }
    }
    // 自己上传的源在广场免费，无需积分解锁；解锁记录按 slug 存。
    if (isMineItem(item) || unlockedSet.has(item.slug)) return "unlocked";
    return "locked";
  }, [installedById, familySizes, needsUnlockFor, isMineItem, unlockedSet]);

  // 与网页 `site.points.unlockCost` 同口径；目录缺失时按常见默认值 10 估算。
  const unlockCost = catalog?.site?.points?.unlockCost ?? 10;

  // “今日更新”按本地时区的当天 0 点起算；随目录刷新重算，避免跨天滞留。
  const startOfToday = useMemo(() => {
    const now = new Date();
    now.setHours(0, 0, 0, 0);
    return Math.floor(now.getTime() / 1000);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [items]);

  const followIds = useMemo(
    () => new Set(follows.map((author) => author.authorId.toLowerCase())),
    [follows],
  );
  const isFollowedItem = useCallback(
    (item: HubCatalogItem) => followIds.has((item.authorId || "").toLowerCase()),
    [followIds],
  );

  /**
   * 已购源中不在当前可见目录的数量（对应官网「另有 N 个暂不在当前可见目录中」）。
   */
  const hiddenUnlocked = useMemo(() => {
    const slugs = account?.unlockedSlugs ?? [];
    if (!slugs.length || !catalog) return 0;
    const visible = new Set(rawItems.map((item) => item.slug));
    return slugs.filter((slug) => !visible.has(slug)).length;
  }, [account?.unlockedSlugs, catalog, rawItems]);

  const counts = useMemo(() => {
    let updatable = 0;
    let installedCount = 0;
    let locked = 0;
    let follow = 0;
    let mine = 0;
    for (const item of items) {
      const status = statusOf(item);
      if (status === "updatable") { updatable += 1; installedCount += 1; }
      else if (status === "installed") installedCount += 1;
      else if (status === "locked") locked += 1;
      if (isFollowedItem(item)) follow += 1;
      if (isMineItem(item)) mine += 1;
    }
    // 今日更新 / 今日上架与官网原始目录同口径，不受本地屏蔽规则影响。
    let today = 0;
    let todayListed = 0;
    for (const item of rawItems) {
      if ((item.updatedAt ?? 0) >= startOfToday) today += 1;
      if ((item.createdAt ?? 0) >= startOfToday) todayListed += 1;
    }
    return {
      all: items.length,
      updatable,
      installed: installedCount,
      unlocked: items.length - locked,
      locked,
      today,
      todayListed,
      follow,
      mine,
    };
  }, [items, rawItems, statusOf, startOfToday, isFollowedItem, isMineItem]);

  const matchesFilter = useCallback((item: HubCatalogItem) => {
    if (filter === "all") return true;
    if (filter === "today") return (item.updatedAt ?? 0) >= startOfToday;
    if (filter === "todayListed") return (item.createdAt ?? 0) >= startOfToday;
    if (filter === "topLiked" || filter === "topImported") return true;
    if (filter === "follow") return isFollowedItem(item);
    if (filter === "mine") return isMineItem(item);
    const status = statusOf(item);
    if (filter === "installed") return status === "installed" || status === "updatable";
    if (filter === "unlocked") return status !== "locked";
    return status === filter;
  }, [filter, statusOf, startOfToday, isFollowedItem, isMineItem]);

  const filtered = useMemo(() => {
    // 今日更新 / 今日上架展示官网原始目录数据，不因本地屏蔽规则剔除。
    const base = filter === "today" || filter === "todayListed" ? rawItems : items;
    const q = query.trim().toLowerCase();
    const list = base.filter((item) => {
      if (!matchesFilter(item)) return false;
      if (tagFilter && !(item.topics ?? []).includes(tagFilter)) return false;
      if (!q) return true;
      return [item.name, item.slug, item.authorNickname, item.description, (item.topics ?? []).join(" ")]
        .some((field) => String(field ?? "").toLowerCase().includes(q));
    });
    if (filter === "topLiked") return list.sort((a, b) => (b.likeCount ?? 0) - (a.likeCount ?? 0));
    if (filter === "topImported") return list.sort((a, b) => (b.importCount ?? 0) - (a.importCount ?? 0));
    // 关注筛选：未解锁源排在最前，组内仍按更新日期倒序。
    if (filter === "follow") {
      return list.sort((a, b) => {
        const aLocked = statusOf(a) === "locked" ? 0 : 1;
        const bLocked = statusOf(b) === "locked" ? 0 : 1;
        if (aLocked !== bLocked) return aLocked - bLocked;
        return (b.updatedAt ?? 0) - (a.updatedAt ?? 0);
      });
    }
    return list;
  }, [rawItems, items, query, tagFilter, matchesFilter, filter, statusOf]);

  const selected: HubCatalogItem | null = selectedSlug
    ? rawItems.find((item) => item.slug === selectedSlug) ?? null
    : null;
  const versions = selected
    ? rawItems.filter((item) => item.groupId === selected.groupId && item.slug !== selected.slug)
    : [];

  /** 更新时间格式：本地时区 `YYYY/MM/DD HH:mm`，如 2026/12/31 14:21。 */
  const dateText = (seconds: number) => {
    if (!Number.isFinite(seconds) || seconds <= 0) return "";
    try {
      const date = new Date(seconds * 1000);
      const pad = (n: number) => String(n).padStart(2, "0");
      return `${date.getFullYear()}/${pad(date.getMonth() + 1)}/${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
    } catch {
      return "";
    }
  };

  /** 列表卡片专用：名称最多 5 个字，超出以 ... 代替（详情页仍显示完整名称）。 */
  const shortName = (name: string) => {
    const chars = Array.from(name.trim());
    return chars.length > 5 ? `${chars.slice(0, 5).join("")}...` : chars.join("");
  };

  /** 列表卡片专用：MM/DD HH:mm（详情页仍显示 YYYY/MM/DD HH:mm）。 */
  const shortDateText = (seconds: number) => {
    const text = dateText(seconds);
    return text.length >= 11 ? text.slice(5) : text;
  };

  /** 长按屏蔽/取消屏蔽：已存在对应维度规则时移除，否则新增。 */
  const toggleBlockItem = (kind: "author" | "name", item: HubCatalogItem) => {
    const value = kind === "author" ? (item.authorId || item.authorNickname) : item.name;
    const label = kind === "author" ? item.authorNickname : item.name;
    if (!value || !label) return;
    const existing = blockRules.find((rule) => rule.kind === kind && ruleMatchesItem(rule, item));
    if (existing) {
      removeBlockRule(existing);
      toast(tr("hub.unblocked", label), "ok");
    } else {
      addBlockRule({ kind, value, label });
      toast(tr("hub.blocked", label), "ok");
    }
  };

  useEffect(() => {
    if (!selectedSlug || !account?.authed) { setMyVote(null); return; }
    let alive = true;
    api.hubSourceVotesMe()
      .then((raw) => { if (alive) setMyVote(parseMyVote(raw, selectedSlug)); })
      .catch(() => { if (alive) setMyVote(null); });
    return () => { alive = false; };
  }, [selectedSlug, account?.authed]);

  /** 点击作者名 = 按作者昵称搜索其全部上传；长按作者名 = 屏蔽/取消屏蔽作者。 */
  const openAuthorSources = (nickname: string) => {
    if (!nickname) return;
    setQuery(nickname);
    setTagFilter(null);
    setFilter("all");
    setSelectedSlug(null);
  };
  const authorLongPress = useLongPress(
    () => { if (selected) toggleBlockItem("author", selected); },
    () => { if (selected) openAuthorSources(selected.authorNickname); },
  );
  /** 长按详情页左上角标题 = 屏蔽/取消屏蔽此源。 */
  const sourceLongPress = useLongPress(
    () => { if (selected) toggleBlockItem("name", selected); },
  );

  /** 点赞可用 / 反馈不可用切换，与官网同口径，可再次点击撤回。 */
  const toggleVote = async (kind: "like" | "unavailable") => {
    if (!selected || voteBusy) return;
    if (!account?.authed) { setLoginOpen(true); return; }
    const active = myVote !== kind;
    const previous = myVote;
    setVoteBusy(true);
    try {
      const res = await api.hubSourceVote(selected.slug, kind, active);
      setMyVote(active ? kind : null);
      setVoteCounts((prev) => {
        const base = prev[selected.slug] ?? {};
        const likeBase = base.likeCount ?? selected.likeCount ?? 0;
        const unavailableBase = base.unavailableCount ?? selected.unavailableCount ?? 0;
        const deltaLike = kind === "like" ? (active ? 1 : -1) : (previous === "like" ? -1 : 0);
        const deltaUnavailable = kind === "unavailable" ? (active ? 1 : -1) : (previous === "unavailable" ? -1 : 0);
        return {
          ...prev,
          [selected.slug]: {
            likeCount: res.likeCount ?? Math.max(0, likeBase + deltaLike),
            unavailableCount: res.unavailableCount ?? Math.max(0, unavailableBase + deltaUnavailable),
            commentCount: res.commentCount ?? base.commentCount ?? selected.commentCount ?? 0,
          },
        };
      });
      void refreshCatalog();
    } catch (err) {
      toast(`${tr("hub.voteFailed")}：${formatUserError(err)}`, "info");
    } finally {
      setVoteBusy(false);
    }
  };

  /** 关注/取关作者（本地偏好，跟随当前账号隔离），并持久化。 */
  const toggleFollow = useCallback((authorId: string, nickname: string, silent = false) => {
    const id = authorId.trim();
    if (!id) return;
    const res = toggleFollowAuthor(follows, id, nickname, Math.floor(Date.now() / 1000));
    setFollows(res.list);
    saveFollowedAuthors(followAccountId, res.list);
    if (!silent) {
      toast(res.following ? tr("hub.followed", nickname || id) : tr("hub.unfollowed", nickname || id), "ok");
    }
  }, [follows, followAccountId, toast]);

  /** 标记某作者动态已查看（推进 lastSeenUpdatedAt）。 */
  const markSeen = useCallback((authorId: string, maxUpdatedAt: number) => {
    setFollows((prev) => {
      const next = markAuthorSeen(prev, authorId, maxUpdatedAt);
      saveFollowedAuthors(followAccountId, next);
      return next;
    });
  }, [followAccountId]);

  // 关注动态红点：关注作者的目录条目中更新时间晚于上次查看的数量（已屏蔽项不在 items 中，天然不计）。
  const followNewTotal = useMemo(
    () => follows.reduce((sum, author) => {
      const needle = author.authorId.toLowerCase();
      return sum + items.filter(
        (item) => (item.authorId || "").toLowerCase() === needle && (item.updatedAt ?? 0) > author.lastSeenUpdatedAt,
      ).length;
    }, 0),
    [follows, items],
  );

  // 关注作者的源中「未解锁 / 可更新」总数：以与列表同口径的状态判定，显示在关注按钮角标。
  const followAttentionTotal = useMemo(
    () => items.reduce((sum, item) => {
      if (!followIds.has((item.authorId || "").toLowerCase())) return sum;
      const status = statusOf(item);
      return sum + (status === "locked" || status === "updatable" ? 1 : 0);
    }, 0),
    [followIds, items, statusOf],
  );

  useEffect(() => {
    if (selectedSlug && !rawItems.some((item) => item.slug === selectedSlug)) setSelectedSlug(null);
  }, [selectedSlug, rawItems]);

  const statusBadge = (status: HubItemStatus | null) => {
    if (status === "updatable") {
      return <span className="text-[11px] font-semibold text-danger">{tr("hub.statusUpdatable")}</span>;
    }
    if (status === "installed") {
      return <span className="text-[11px] text-mut">{tr("hub.statusInstalled")}</span>;
    }
    if (status === "unlocked") {
      return <span className="text-[11px] text-danger">{tr("hub.statusUnlocked")}</span>;
    }
    if (status === "locked") {
      return <span className="text-[11px] text-mut">{tr("hub.statusLocked")}</span>;
    }
    return null;
  };

  /** 列表卡片第二行状态：未解锁/已解锁颜色互换，后接已安装/未安装（未安装红色）。 */
  const listStatusBadges = (status: HubItemStatus | null) => (
    <>
      {status === "updatable" ? (
        <span className="text-[11px] font-semibold text-danger shrink-0">{tr("hub.statusUpdatable")}</span>
      ) : status === "locked" ? (
        <span className="text-[11px] font-semibold text-danger shrink-0">{tr("hub.statusLocked")}</span>
      ) : (
        <span className="text-[11px] text-mut shrink-0">{tr("hub.statusUnlocked")}</span>
      )}
      {status === "installed" || status === "updatable" ? (
        <span className="text-[11px] text-mut shrink-0">{tr("hub.statusInstalled")}</span>
      ) : (
        <span className="text-[11px] font-semibold text-danger shrink-0">{tr("hub.notInstalled")}</span>
      )}
    </>
  );

  const cycleTodayFilter = () => {
    setFilter((prev) => {
      const idx = TODAY_CYCLE.indexOf(prev);
      return TODAY_CYCLE[idx < 0 ? 0 : (idx + 1) % TODAY_CYCLE.length];
    });
  };
  const todayCycleLabel = filter === "todayListed" ? tr("hub.filterTodayListed", counts.todayListed)
    : filter === "topLiked" ? tr("hub.filterTopLiked")
      : filter === "topImported" ? tr("hub.filterTopImported")
        : tr("hub.filterToday", counts.today);

  // 「全部」按钮兼作 全部 ↔ 关注 切换（与今日更新四态循环同款），默认显示「全部」。
  const allFollowActive = filter === "all" || filter === "follow";
  const allFollowLabel = filter === "follow"
    ? tr("hub.filterFollow", counts.follow)
    : tr("hub.filterAll", counts.all);
  const toggleAllFollow = () => setFilter((prev) => (prev === "all" ? "follow" : "all"));

  // 「未解锁」按钮兼作 未解锁 ↔ 已安装 切换，默认显示「未解锁」。
  const lockedInstalledActive = filter === "locked" || filter === "installed";
  const lockedInstalledLabel = filter === "installed"
    ? tr("hub.filterInstalled", counts.installed)
    : tr("hub.filterLocked", counts.locked);
  const toggleLockedInstalled = () => setFilter((prev) => (prev === "locked" ? "installed" : "locked"));

  const filterOptions: Array<[HubFilter, string]> = [
    ["all", allFollowLabel],
    ...(counts.updatable > 0 ? [["updatable", tr("hub.filterUpdatable", counts.updatable)] as [HubFilter, string]] : []),
    ["locked", lockedInstalledLabel],
    ...(account?.author && counts.mine > 0 ? [["mine", tr("hub.filterMine", counts.mine)] as [HubFilter, string]] : []),
  ];

  // 筛选按钮在计数为 0 时隐藏；若当前正停留在该筛选上则回到全部，避免停在不可见筛选的空列表。
  useEffect(() => {
    if ((filter === "updatable" && counts.updatable === 0) || (filter === "mine" && counts.mine === 0)) {
      setFilter("all");
    }
  }, [filter, counts.updatable, counts.mine]);

  const loginDialog = (
    <Modal open={loginOpen} onClose={() => { if (!loginBusy) { setLoginOpen(false); setLoginError(""); } }} label={tr("hub.loginTitle")} width={420}>
      <DialogHeader title={tr("hub.loginTitle")} onClose={() => { if (!loginBusy) { setLoginOpen(false); setLoginError(""); } }} />
      <div className="p-4 flex flex-col gap-3">
        <p className="text-[12px] text-mut m-0">{tr("hub.loginRequired")}</p>
        <Input
          type="password"
          autoComplete="off"
          value={keyInput}
          onChange={(e) => setKeyInput(e.target.value)}
          placeholder={tr("hub.keyPlaceholder")}
          aria-label={tr("hub.keyLabel")}
          disabled={loginBusy}
        />
        {loginError && <p role="alert" className="text-[12px] text-danger break-words">{loginError}</p>}
        <div className="flex justify-end gap-2">
          <Button variant="secondary" disabled={loginBusy} onClick={() => { setLoginOpen(false); setLoginError(""); }}>
            {tr("common.cancel")}
          </Button>
          <Button variant="primary" disabled={loginBusy} onClick={() => void submitLogin()}>
            {loginBusy ? tr("hub.signingIn") : tr("hub.login")}
          </Button>
        </div>
      </div>
    </Modal>
  );

  const content = (
    <>
      {/* Android 详情页不渲染头部：没有任何 × 关闭按钮，也不留空白分隔条；
          返回仍可走系统返回键 / 下滑把手 / 遮罩点击。列表态与桌面端照常显示头部。 */}
      {(!isMobile || !selected) && (
      <DialogHeader
        title=""
        onClose={handleClose}
        leading={selected ? <span className="flex-1" aria-hidden="true" /> : undefined}
        actions={selected ? undefined : (
          <>
            {catalog?.site?.uploadsEnabled !== false && (
              <Button
                type="button"
                variant="ghost"
                onClick={() => { if (account?.authed) setUploadOpen(true); else setLoginOpen(true); }}
                aria-label={tr("hub.upload")}
                title={tr("hub.upload")}
                className="ios-icon-button ios-dialog-header-close"
              >
                <IUpload size={16} />
              </Button>
            )}
            <Button
              {...followBadgePress.bind}
              type="button"
              variant="ghost"
              onClick={(event) => { if (followBadgePress.consumeSuppressedClick(event)) return; setFollowOpen(true); }}
              aria-label={tr("hub.followTitle")}
              title={tr("hub.followTitle")}
              className="ios-icon-button ios-dialog-header-close relative"
            >
              <IHeart size={16} />
              {badgeVisibility.follow && (followAttentionTotal > 0 ? (
                <span className="absolute top-0 right-0 min-w-[14px] h-[14px] px-0.5 rounded-full bg-primary text-on-primary text-[9px] font-semibold flex items-center justify-center leading-none">
                  {followAttentionTotal > 99 ? "99+" : followAttentionTotal}
                </span>
              ) : followNewTotal > 0 ? (
                <span className="absolute top-0 right-0 min-w-[14px] h-[14px] px-0.5 rounded-full bg-primary text-on-primary text-[9px] font-semibold flex items-center justify-center leading-none">
                  {followNewTotal > 99 ? "99+" : followNewTotal}
                </span>
              ) : null)}
            </Button>
            <Button
              type="button"
              variant="ghost"
              onClick={() => setRequestsOpen(true)}
              aria-label={tr("hub.requests")}
              title={tr("hub.requests")}
              className="ios-icon-button ios-dialog-header-close"
            >
              <IFlag size={16} />
            </Button>
            <Button
              type="button"
              variant="ghost"
              onClick={() => { setInboxOpen(true); void loadInbox(false); }}
              aria-label={tr("hub.inboxTitle")}
              title={tr("hub.inboxTitle")}
              className="ios-icon-button ios-dialog-header-close relative"
            >
              <IBell size={16} />
              {inboxUnread > 0 && (
                <span className="absolute top-0 right-0 min-w-[14px] h-[14px] px-0.5 rounded-full bg-primary text-on-primary text-[9px] font-semibold flex items-center justify-center leading-none">
                  {inboxUnread > 99 ? "99+" : inboxUnread}
                </span>
              )}
            </Button>
            <Button
              {...blockBadgePress.bind}
              type="button"
              variant="ghost"
              onClick={(event) => { if (blockBadgePress.consumeSuppressedClick(event)) return; setBlockOpen(true); }}
              aria-label={tr("hub.blockTitle")}
              title={tr("hub.blockTitle")}
              className="ios-icon-button ios-dialog-header-close relative"
            >
              <IEyeOff size={16} />
              {badgeVisibility.block && blockRules.length > 0 && (
                <span className="absolute top-0 right-0 min-w-[14px] h-[14px] px-0.5 rounded-full bg-primary text-on-primary text-[9px] font-semibold flex items-center justify-center leading-none">
                  {blockRules.length}
                </span>
              )}
            </Button>
            {/* 移动端走下拉刷新，顶栏不再放刷新按钮；桌面端无下拉，保留。 */}
            {!isMobile && (
              <Button
                type="button"
                variant="ghost"
                onClick={() => void refreshCatalog()}
                disabled={loading || refreshing}
                aria-label={tr("common.refresh")}
                title={tr("common.refresh")}
                className="ios-icon-button ios-dialog-header-close"
              >
                <IRefresh size={16} className={refreshing ? "animate-spin" : ""} />
              </Button>
            )}
          </>
        )}
      />
      )}
      <div ref={scrollRef} className="relative flex-1 min-h-0 overflow-y-auto scroll-y">
        {isMobile && (
          <div
            ref={pullIndicatorRef}
            role={refreshing || pullStage !== "idle" ? "status" : undefined}
            aria-hidden={!(refreshing || pullStage !== "idle") || undefined}
            className="pointer-events-none absolute inset-x-0 opacity-0 flex items-center justify-center gap-2 text-[12px] text-mut overflow-hidden"
            style={{ height: PULL_REFRESHING_HEIGHT, top: -PULL_REFRESHING_HEIGHT }}
          >
            {refreshing
              ? <Loader className="w-4 h-4" />
              : <IRefresh size={14} className={pullStage === "ready" ? "text-primary rotate-180 transition-transform duration-150" : "transition-transform duration-150"} />}
            <span>
              {refreshing
                ? tr("hub.loading")
                : pullStage === "ready"
                  ? tr("hub.releaseToRefresh")
                  : tr("hub.pullToRefresh")}
            </span>
          </div>
        )}
        <div ref={pullContentRef} className={`p-4 flex flex-col gap-3${isMobile && selected ? " pt-6" : ""}`}>
          {/* 详情态隐藏账号摘要与登录入口，专注展示源信息；Android 下无头部关闭按钮。
              一行排布：昵称（账号页）→ 积分 → 已购源 → 已下架。 */}
          {!selected && (account?.authed ? (
            <div className="flex items-center gap-1.5 flex-wrap">
              <Button
                {...accountNamePress.bind}
                type="button"
                variant="ghost"
                onClick={(event) => {
                  if (accountNamePress.consumeSuppressedClick(event)) return;
                  if (quickSwitchEnabled && otherSavedAccount) void quickSwitchAccount(otherSavedAccount);
                  else setAccountsOpen(true);
                }}
                title={quickSwitchEnabled ? tr("hub.accountQuickSwitchHint") : tr("hub.accountsTitle")}
                className="min-h-[28px] text-[12px] text-mut px-2 whitespace-nowrap"
              >
                {account.author?.nickname || ""}
              </Button>
              <Button
                type="button"
                variant="ghost"
                onClick={() => setPointsOpen(true)}
                aria-label={tr("hub.pointsTitle")}
                title={tr("hub.pointsTitle")}
                className="min-h-[32px] text-[12px] px-2 flex items-center gap-1 whitespace-nowrap"
              >
                <ICoin size={16} />
                <span>{account.points ?? 0}</span>
              </Button>
              <Button
                type="button"
                variant={filter === "unlocked" ? "secondary" : "ghost"}
                aria-pressed={filter === "unlocked"}
                onClick={() => { setFilter("unlocked"); setSelectedSlug(null); }}
                className="min-h-[28px] text-[12px] text-mut px-2 whitespace-nowrap"
              >
                {tr("hub.ownedSources", account.unlockedSlugs?.length ?? 0)}
              </Button>
              {hiddenUnlocked > 0 && (
                <span className="text-[12px] text-mut px-1 whitespace-nowrap">
                  {tr("hub.accountHiddenUnlocked", hiddenUnlocked)}
                </span>
              )}
            </div>
          ) : (
            <div className="flex items-center gap-2">
              <Button
                type="button"
                variant="ghost"
                onClick={() => setAccountsOpen(true)}
                className="min-h-[28px] text-[12px] text-mut px-2"
              >
                {tr("hub.accountsTitle")}
              </Button>
            </div>
          ))}

          {loading && !catalog && (
            <div className="flex flex-col items-center gap-2 py-10">
              <Loader className="w-6 h-6" />
              <p className="text-[12px] text-mut">{tr("hub.loading")}</p>
            </div>
          )}

          {error && !catalog && (
            <div className="flex flex-col items-start gap-2 py-4">
              <p role="alert" className="text-[12px] text-danger break-words">
                {tr("hub.loadFailed", error)}
              </p>
              <Button variant="secondary" disabled={loading} onClick={() => void load()}>
                {tr("hub.retry")}
              </Button>
            </div>
          )}

          {catalog && !selected && (
            <>
              <Input
                type="search"
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                placeholder={tr("hub.searchPlaceholder")}
                aria-label={tr("hub.searchPlaceholder")}
                className={isMobile ? "text-[16px]" : "text-[13px]"}
              />
              {tagFilter && (
                <div className="flex items-center gap-2 rounded-(--r-sm) px-3 py-1.5 bg-s3">
                  <span className="text-[12px] text-on">{tr("hub.tagFilter", tagFilter)}</span>
                  <span className="flex-1" />
                  <Button
                    type="button"
                    variant="ghost"
                    onClick={() => setTagFilter(null)}
                    className="min-h-[26px] text-[11px] px-2"
                  >
                    {tr("hub.clearTagFilter")}
                  </Button>
                </div>
              )}
              <div className="flex items-center gap-1.5 flex-wrap" role="group" aria-label={tr("hub.title")}>
                {filterOptions.map(([key, label], index) => (
                  <Fragment key={key}>
                    {key === "all" ? (
                      <Button
                        type="button"
                        variant={allFollowActive ? "primary" : "secondary"}
                        aria-pressed={allFollowActive}
                        onClick={toggleAllFollow}
                        className="min-h-[30px] text-[12px] px-2.5"
                      >
                        {label}
                      </Button>
                    ) : key === "locked" ? (
                      <Button
                        type="button"
                        variant={lockedInstalledActive ? "primary" : "secondary"}
                        aria-pressed={lockedInstalledActive}
                        onClick={toggleLockedInstalled}
                        className="min-h-[30px] text-[12px] px-2.5"
                      >
                        {label}
                      </Button>
                    ) : (
                      <Button
                        type="button"
                        variant={filter === key ? "primary" : "secondary"}
                        aria-pressed={filter === key}
                        onClick={() => setFilter(key)}
                        className="min-h-[30px] text-[12px] px-2.5"
                      >
                        {label}
                      </Button>
                    )}
                    {index === 0 && (
                      <Button
                        type="button"
                        variant={TODAY_CYCLE.includes(filter) ? "primary" : "secondary"}
                        aria-pressed={TODAY_CYCLE.includes(filter)}
                        onClick={cycleTodayFilter}
                        className="min-h-[30px] text-[12px] px-2.5"
                      >
                        {todayCycleLabel}
                      </Button>
                    )}
                  </Fragment>
                ))}
              </div>
              {filtered.length === 0 ? (
                <p className="text-[12px] text-mut py-6 text-center">{tr("hub.empty")}</p>
              ) : (
                <>
                <div className="flex items-center gap-2 flex-wrap">
                  <span className="text-[11px] text-mut">{tr("hub.listCount", filtered.length)}</span>
                  {batchProgress && <span className="text-[11px] text-mut">{batchProgress}</span>}
                  <span className="flex-1" />
                  {cart.length > 0 && (
                    <>
                      <Button
                        type="button"
                        variant="primary"
                        disabled={batchBusy || importingSlug !== null}
                        onClick={() => requestBatch(cart)}
                        className="min-h-[26px] text-[11px] px-2 whitespace-nowrap"
                      >
                        {tr("hub.importAll", cart.length)}
                      </Button>
                      <Button
                        type="button"
                        variant="secondary"
                        disabled={batchBusy}
                        onClick={() => setCart([])}
                        className="min-h-[26px] text-[11px] px-2 text-danger whitespace-nowrap"
                      >
                        {tr("hub.clearCart")}
                      </Button>
                    </>
                  )}
                  <Button
                    type="button"
                    variant="secondary"
                    disabled={batchBusy}
                    onClick={() => addToCartBulk(10)}
                    className="min-h-[26px] text-[11px] px-2"
                  >
                    {tr("hub.selectTen")}
                  </Button>
                  <Button
                    type="button"
                    variant="secondary"
                    disabled={batchBusy}
                    onClick={() => addToCartBulk(null)}
                    className="min-h-[26px] text-[11px] px-2"
                  >
                    {tr("hub.selectAll")}
                  </Button>
                </div>
                <ul className="flex flex-col gap-2 list-none p-0 m-0">
                  {filtered.map((item) => {
                    const itemStatus = statusOf(item);
                    const itemUnlocked = itemStatus !== "locked";
                    return (
                    <li key={item.slug} className="flex items-stretch gap-2">
                      <Button
                        variant="secondary"
                        onClick={() => openDetail(item.slug)}
                        className="ios-hub-item-card flex-1 min-w-0 text-left h-auto py-2.5 px-3"
                      >
                        <span className="flex items-center gap-2 w-full min-w-0">
                          <span className="text-[13px] font-semibold text-on shrink-0">{shortName(item.name)}</span>
                          <span className="text-[11px] text-mut shrink-0">{tr("hub.version", item.version)}</span>
                        </span>
                        <span className="flex items-center gap-2 flex-wrap w-full min-w-0">
                          {listStatusBadges(itemStatus)}
                          {item.isAdult && <span className="text-[11px] text-danger shrink-0">{tr("hub.adult")}</span>}
                          {item.healthWarning && <span className="text-[11px] text-mut shrink-0">{tr("hub.warning")}</span>}
                        </span>
                        <span className="text-[11px] text-mut flex gap-x-2 gap-y-0.5 flex-wrap w-full min-w-0">
                          <span className="max-w-full truncate">{item.authorNickname || item.author || ""}</span>
                          <span className="shrink-0">{tr("hub.imports", item.importCount)}</span>
                          <span className="shrink-0">{tr("hub.likes", item.likeCount)}</span>
                        </span>
                        <span className="text-[11px] text-mut w-full min-w-0">{shortDateText(item.updatedAt)}</span>
                      </Button>
                      <span className="flex flex-col gap-1.5 shrink-0 justify-center">
                        {filter === "mine" && (
                          <Button
                            variant="primary"
                            disabled={testBusy || importingSlug !== null || batchBusy}
                            onClick={() => requestTestPlay(item)}
                            title={tr("hub.testPlay")}
                            className="min-h-[30px] text-[12px] px-2 flex items-center justify-center gap-1"
                          >
                            <IPlayF size={11} />
                            {testBusy ? tr("hub.testPlayBusy") : tr("hub.testPlay")}
                          </Button>
                        )}
                        {itemStatus === "unlocked" && (
                          <Button
                            variant="primary"
                            disabled={testBusy || importingSlug !== null || batchBusy}
                            onClick={() => void runImport([item.slug])}
                            title={tr("hub.install")}
                            className="min-h-[30px] text-[12px] px-2 flex items-center justify-center gap-1"
                          >
                            <IDownload size={11} />
                            {importingSlug === item.slug ? tr("hub.importing") : tr("hub.install")}
                          </Button>
                        )}
                        <Button
                          variant={cart.includes(item.slug) ? "primary" : "secondary"}
                          aria-pressed={cart.includes(item.slug)}
                          disabled={batchBusy || itemUnlocked}
                          onClick={() => toggleCart(item.slug)}
                          className={`text-[12px] min-w-[88px]${itemUnlocked ? " text-mut bg-s2" : ""}`}
                        >
                          {cart.includes(item.slug) ? tr("hub.removeFromCart") : tr("hub.addToCart")}
                        </Button>
                      </span>
                    </li>
                    );
                  })}
                </ul>
                </>
              )}
            </>
          )}

          {catalog && selected && (
            <div className="flex flex-col gap-2.5">
              <div className="flex items-start justify-between gap-2">
                {/* 左上角标题区长按 = 屏蔽/取消屏蔽此源 */}
                <div className="flex flex-col gap-0.5 min-w-0 flex-1" {...sourceLongPress}>
                  <div className="flex items-baseline gap-2 flex-wrap">
                    <h3 className="text-[16px] font-bold text-on m-0">{selected.name}</h3>
                    <span className="text-[12px] text-mut">{tr("hub.version", selected.version)}</span>
                    {statusBadge(statusOf(selected))}
                    {selected.isAdult && <span className="text-[11px] text-danger">{tr("hub.adult")}</span>}
                  </div>
                </div>
              </div>
              <p className="text-[12.5px] text-on m-0 leading-relaxed">{selected.description}</p>
              <div className="flex items-center gap-1.5 flex-wrap">
                {/* 点击作者名 = 搜索其全部源；长按 = 屏蔽/取消屏蔽作者 */}
                <button
                  type="button"
                  {...authorLongPress}
                  title={tr("hub.authorHint")}
                  className="ios-button ios-button-secondary min-h-[26px] text-[11px] px-2.5 whitespace-nowrap"
                >
                  {tr("hub.author", selected.authorNickname)}
                </button>
                <Button
                  type="button"
                  variant="secondary"
                  onClick={() => toggleFollow(selected.authorId || selected.author, selected.authorNickname)}
                  aria-pressed={isAuthorFollowed(follows, selected.authorId || selected.author)}
                  className="min-h-[28px] text-[11px] px-2.5 whitespace-nowrap"
                >
                  {isAuthorFollowed(follows, selected.authorId || selected.author) ? (
                    <>
                      <IHeartF size={12} className="text-primary" />
                      {tr("hub.following")}
                    </>
                  ) : (
                    <>
                      <IHeart size={12} />
                      {tr("hub.follow")}
                    </>
                  )}
                </Button>
                <Button
                  type="button"
                  variant="secondary"
                  onClick={() => setCommentsOpen(true)}
                  className="min-h-[28px] text-[11px] px-2.5 whitespace-nowrap"
                >
                  <IComment size={12} />
                  {tr("hub.commentsButton", voteCounts[selected.slug]?.commentCount ?? selected.commentCount ?? 0)}
                </Button>
              </div>

              <div className="flex gap-1.5 flex-nowrap">
                <Button
                  variant="primary"
                  disabled={importingSlug !== null || batchBusy}
                  onClick={() => requestImport(selected.slug)}
                  className="flex-1 min-w-0 px-2 whitespace-nowrap"
                >
                  {importingSlug === selected.slug
                    ? tr("hub.importing")
                    : needsUnlockFor(selected)
                      ? tr("hub.unlockButton", unlockCost)
                      : statusOf(selected) === "updatable" ? tr("hub.update") : tr("hub.import")}
                </Button>
                <Button
                  variant="secondary"
                  disabled={testBusy || importingSlug !== null || batchBusy}
                  onClick={() => requestTestPlay(selected)}
                  title={tr("hub.testPlay")}
                  className="flex-1 min-w-0 px-2 whitespace-nowrap"
                >
                  <IPlayF size={12} />
                  {testBusy ? tr("hub.testPlayBusy") : tr("hub.testPlay")}
                </Button>
                {statusOf(selected) === "locked" && (
                  <Button
                    variant={cart.includes(selected.slug) ? "primary" : "secondary"}
                    aria-pressed={cart.includes(selected.slug)}
                    disabled={batchBusy}
                    onClick={() => toggleCart(selected.slug)}
                    className="flex-1 min-w-0 px-2 whitespace-nowrap"
                  >
                    {cart.includes(selected.slug) ? tr("hub.removeFromCart") : tr("hub.addToCart")}
                  </Button>
                )}
              </div>

              <div className="flex flex-col gap-1">
                <span className="text-[12px] font-semibold text-on">{tr("hub.topics")}</span>
                <div className="flex gap-1.5 flex-wrap">
                  {(selected.topics ?? []).map((topic) => (
                    <Button
                      key={topic}
                      type="button"
                      variant="secondary"
                      onClick={() => {
                        setTagFilter(topic);
                        setFilter("all");
                        setSelectedSlug(null);
                      }}
                      title={tr("hub.tagFilter", topic)}
                      className="min-h-[26px] text-[11px] px-2.5 whitespace-nowrap"
                    >
                      {topic}
                    </Button>
                  ))}
                </div>
              </div>

              <div className="flex flex-col gap-1">
                <span className="text-[12px] font-semibold text-on">{tr("hub.origins")}</span>
                <span className="text-[12px] text-mut break-all">{(selected.origins ?? []).join("  ")}</span>
              </div>

              {selected.authorNote && (
                <div className="flex flex-col gap-1">
                  <span className="text-[12px] font-semibold text-on">{tr("hub.authorNote")}</span>
                  <p className="text-[12px] text-mut m-0">{selected.authorNote}</p>
                </div>
              )}

              <div className="flex items-center gap-2 text-[12px] text-mut flex-wrap">
                <span>{tr("hub.imports", selected.importCount)}</span>
                <Button
                  type="button"
                  variant={myVote === "like" ? "primary" : "secondary"}
                  aria-pressed={myVote === "like"}
                  disabled={voteBusy}
                  onClick={() => void toggleVote("like")}
                  className="min-h-[26px] text-[11px] px-2 whitespace-nowrap"
                >
                  {tr("hub.voteLike", voteCounts[selected.slug]?.likeCount ?? selected.likeCount ?? 0)}
                </Button>
                <Button
                  type="button"
                  variant={myVote === "unavailable" ? "primary" : "secondary"}
                  aria-pressed={myVote === "unavailable"}
                  disabled={voteBusy}
                  onClick={() => void toggleVote("unavailable")}
                  className="min-h-[26px] text-[11px] px-2 whitespace-nowrap"
                >
                  {tr("hub.voteUnavailable", voteCounts[selected.slug]?.unavailableCount ?? selected.unavailableCount ?? 0)}
                </Button>
                <span>{tr("hub.updated", dateText(selected.updatedAt))}</span>
              </div>

              {versions.length > 0 && (
                <div className="flex flex-col gap-2">
                  <span className="text-[12px] font-semibold text-on">{tr("hub.versions", versions.length)}</span>
                  {versions.map((item) => (
                    <Button
                      key={item.slug}
                      variant="secondary"
                      onClick={() => setSelectedSlug(item.slug)}
                      className="w-full text-left flex items-center justify-between gap-2"
                    >
                      <span className="text-[12px] text-on">{item.name}</span>
                      <span className="text-[11px] text-mut">
                        {tr("hub.version", item.version)} · {item.authorNickname}
                      </span>
                    </Button>
                  ))}
                </div>
              )}
            </div>
          )}
        </div>
      </div>
    </>
  );

  return (
    <>
      {isMobile ? (
        <Sheet open={open} onClose={handleClose} label={tr("hub.title")}>{content}</Sheet>
      ) : (
        <Modal open={open} onClose={handleClose} label={tr("hub.title")} width={720}>{content}</Modal>
      )}
      {loginDialog}
      {/* 重装确认：与本地已装源版本一致时的可选导入 */}
      <Modal
        open={reimportAsk !== null}
        onClose={() => { if (!askBusy) setReimportAsk(null); }}
        label={tr("hub.reimportTitle")}
        width={420}
      >
        <DialogHeader title={tr("hub.reimportTitle")} onClose={() => { if (!askBusy) setReimportAsk(null); }} />
        <div className="p-4 flex flex-col gap-3">
          {reimportAsk && (
            <p className="text-[12.5px] text-on m-0">
              {tr("hub.reimportMessage", reimportAsk.name, reimportAsk.version)}
            </p>
          )}
          <div className="flex justify-end gap-2">
            <Button variant="secondary" disabled={askBusy} onClick={() => setReimportAsk(null)}>
              {tr("common.cancel")}
            </Button>
            <Button
              variant="primary"
              disabled={askBusy}
              onClick={() => {
                const slug = reimportAsk?.slug;
                setReimportAsk(null);
                if (slug) void runImport([slug]);
              }}
            >
              {tr("hub.reimportConfirm")}
            </Button>
          </div>
        </div>
      </Modal>
      {/* 积分解锁确认：与网页 UnlockConfirmModal 同口径（成本 = n × site.points.unlockCost） */}
      <Modal
        open={unlockAsk !== null}
        onClose={() => { if (!askBusy) setUnlockAsk(null); }}
        label={tr("hub.unlockTitle")}
        width={460}
      >
        <DialogHeader title={tr("hub.unlockTitle")} onClose={() => { if (!askBusy) setUnlockAsk(null); }} />
        <div className="p-4 flex flex-col gap-3">
          {unlockAsk && (() => {
            const cost = unlockCost * unlockAsk.slugs.length;
            const balance = account?.points ?? 0;
            const deficit = cost - balance;
            return (
              <>
                <p className="text-[12.5px] text-on m-0">
                  {unlockAsk.slugs.length === 1
                    ? tr("hub.unlockSingle", unlockAsk.names[0] ?? "", cost)
                    : tr("hub.unlockBatch", unlockAsk.slugs.length, cost)}
                </p>
                {unlockAsk.slugs.length > 1 && (
                  <p className="text-[11.5px] text-mut m-0 break-words">{unlockAsk.names.slice(0, 30).join("、")}</p>
                )}
                <p className="text-[12px] text-mut m-0">
                  {deficit > 0
                    ? tr("hub.unlockDeficit", deficit)
                    : tr("hub.unlockBalance", balance, cost, balance - cost)}
                </p>
                {askError && <p role="alert" className="text-[12px] text-danger break-words">{askError}</p>}
                <div className="flex justify-end gap-2">
                  <Button variant="secondary" disabled={askBusy} onClick={() => setUnlockAsk(null)}>
                    {tr("common.cancel")}
                  </Button>
                  <Button
                    variant="primary"
                    disabled={askBusy || deficit > 0}
                    onClick={() => void confirmUnlock()}
                  >
                    {askBusy ? tr("hub.unlocking") : tr("hub.unlockConfirm", cost)}
                  </Button>
                </div>
              </>
            );
          })()}
        </div>
      </Modal>
      <HubInboxModal
        open={inboxOpen}
        onClose={() => setInboxOpen(false)}
        items={inbox.items}
        readIds={inboxReadIds}
        loading={inboxLoading}
        error={inboxError}
        loggedIn={account?.authed === true}
        onMarkRead={markInboxRead}
        onRefresh={() => void loadInbox(false)}
        onLogin={() => { setInboxOpen(false); setLoginOpen(true); }}
        onSelect={(item: HubInboxMessage) => {
          setInboxOpen(false);
          if (item.slug) setSelectedSlug(item.slug);
        }}
      />
      <HubAccountsModal
        open={accountsOpen}
        onClose={() => setAccountsOpen(false)}
        loggedIn={account?.authed === true}
        currentName={account?.author?.nickname || account?.author?.id || ""}
        onSwitched={handleAccountSwitched}
        onLogin={() => { setAccountsOpen(false); setLoginOpen(true); }}
        onLogout={() => void logout()}
      />
      <HubBlockModal
        open={blockOpen}
        onClose={() => setBlockOpen(false)}
        rules={blockRules}
        onChange={updateBlockRules}
      />
      <HubFollowModal
        open={followOpen}
        onClose={() => setFollowOpen(false)}
        items={items}
        follows={follows}
        expanded={followExpanded}
        onToggleAuthor={toggleFollowAuthorExpanded}
        statusOf={statusOf}
        onUnfollow={(authorId, nickname) => toggleFollow(authorId, nickname)}
        onMarkSeen={markSeen}
        onOpenSource={(slug) => {
          setFollowOpen(false);
          followReturnRef.current = true;
          listScrollTopRef.current = scrollRef.current?.scrollTop ?? 0;
          setSelectedSlug(slug);
        }}
      />
      <HubUploadModal
        open={uploadOpen}
        onClose={() => setUploadOpen(false)}
        onUploaded={() => void refreshCatalog()}
      />
      <HubPointsModal
        open={pointsOpen}
        onClose={() => setPointsOpen(false)}
        loggedIn={account?.authed === true}
        nickname={account?.author?.nickname}
        onBalanceChanged={() => { void api.hubAccount().then(setAccount).catch(() => {}); }}
      />
      <HubRequestsModal
        open={requestsOpen}
        onClose={() => setRequestsOpen(false)}
        loggedIn={account?.authed === true}
        authorId={account?.author?.id ?? ""}
        onLogin={() => { setRequestsOpen(false); setLoginOpen(true); }}
        onBalanceChanged={() => { void api.hubAccount().then(setAccount).catch(() => {}); }}
        onImportSlug={(slug) => {
          setRequestsOpen(false);
          setSelectedSlug(null);
          requestImport(slug);
        }}
      />
      <HubCommentsModal
        open={commentsOpen}
        onClose={() => setCommentsOpen(false)}
        item={selected}
        loggedIn={account?.authed === true}
        currentAuthorId={account?.author?.id ?? ""}
        onRequireLogin={() => { setCommentsOpen(false); setLoginOpen(true); }}
        onCommentCountChanged={(slug, count) => {
          setVoteCounts((prev) => ({ ...prev, [slug]: { ...prev[slug], commentCount: count } }));
        }}
      />
      {hubImportPrompt && (
        <Suspense fallback={null}>
          <SourceImportPrompt
            input=""
            urls={hubImportPrompt.urls}
            sourceHost="hub.zxsos.codes"
            onClose={() => {
              setHubImportPrompt(null);
              setCart([]);
            }}
            onImported={() => {
              setHubImportPrompt(null);
              notifySourceChanged();
              void loadInstalled();
              setCart([]);
              setSelectedSlug(null);
              void api.hubAccount().then(setAccount).catch(() => {});
              importGuardUntilRef.current = Date.now() + 1500;
            }}
          />
        </Suspense>
      )}
    </>
  );
}
