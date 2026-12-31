import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { api, isMobile, type InstalledSourceSummary } from "../../shared/api/api";
import type { HubAccount, HubCatalog, HubCatalogItem, HubInbox, HubInboxMessage } from "../../shared/api/types";
import { formatUserError } from "../../shared/api/errorFormat";
import { tr, useLocale } from "../../shared/i18n";
import { notifySourceChanged } from "../../shared/lib/sourceEvents";
import { useToast } from "../../shared/model/store";
import { PULL_REFRESHING_HEIGHT, usePullToRefresh } from "../account/usePullToRefresh";
import { Button, Input } from "../../shared/ui/ios/controls";
import { Loader } from "../../shared/ui/ios/effects";
import { IBell, ICoin, IEyeOff, IRefresh, IUpload } from "../../shared/ui/icons";
import { DialogHeader, Modal, Sheet } from "../../shared/ui/ui";
import { dedupeRules, isItemBlocked, loadBlockRules, saveBlockRules, type BlockRule } from "./blockRules";
import HubBlockModal from "./HubBlockModal";
import HubInboxModal from "./HubInboxModal";
import { loadReadIds, messageKey, saveReadIds } from "./inboxRead";
import HubPointsModal from "./HubPointsModal";
import HubUploadModal from "./HubUploadModal";

type HubFilter = "all" | "updatable" | "installed" | "unlocked" | "locked";
type HubItemStatus = "updatable" | "installed" | "unlocked" | "locked";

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
  const locale = useLocale();
  const toast = useToast();
  const [catalog, setCatalog] = useState<HubCatalog | null>(null);
  const [loading, setLoading] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const scrollRef = useRef<HTMLDivElement>(null);
  const listScrollTopRef = useRef(0);
  const [installed, setInstalled] = useState<InstalledSourceSummary[]>([]);
  const [filter, setFilter] = useState<HubFilter>("all");
  const [error, setError] = useState("");
  const [query, setQuery] = useState("");
  const [selectedSlug, setSelectedSlug] = useState<string | null>(null);
  const [account, setAccount] = useState<HubAccount | null>(null);
  const [loginOpen, setLoginOpen] = useState(false);
  const [uploadOpen, setUploadOpen] = useState(false);
  const [blockOpen, setBlockOpen] = useState(false);
  const [blockRules, setBlockRules] = useState<BlockRule[]>(() => loadBlockRules());
  const [inboxOpen, setInboxOpen] = useState(false);
  const [inbox, setInbox] = useState<HubInbox>({ items: [] });
  const [inboxLoading, setInboxLoading] = useState(false);
  const [inboxError, setInboxError] = useState("");
  const [inboxReadIds, setInboxReadIds] = useState<Set<string>>(() => new Set());
  const [pointsOpen, setPointsOpen] = useState(false);
  const [keyInput, setKeyInput] = useState("");
  const [loginBusy, setLoginBusy] = useState(false);
  const [loginError, setLoginError] = useState("");
  const [importingSlug, setImportingSlug] = useState<string | null>(null);
  const [cart, setCart] = useState<string[]>([]);
  const [batchBusy, setBatchBusy] = useState(false);
  const [batchProgress, setBatchProgress] = useState("");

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

  const refreshCatalog = useCallback(async () => {
    if (refreshing || loading) return;
    setRefreshing(true);
    try {
      setCatalog(await api.hubCatalog(true));
      setError("");
    } catch (err) {
      toast(`${tr("hub.loadFailed", formatUserError(err))}`, "info");
    } finally {
      setRefreshing(false);
    }
  }, [refreshing, loading, toast]);

  const { pullContentRef, pullIndicatorRef, pullStage } = usePullToRefresh({
    scrollRef,
    active: open && !selectedSlug && !loginOpen && !uploadOpen && !blockOpen && !inboxOpen && !pointsOpen,
    disabled: !isMobile || refreshing,
    refreshing,
    onRefresh: refreshCatalog,
    allowInsideDialog: true,
  });

  // 详情态的返回（系统返回键 / Escape / 遮罩 / 顶部把手 / ×）一律先回到列表首页，
  // 只有列表态的返回才关闭源广场弹窗。
  const handleClose = useCallback(() => {
    if (selectedSlug) setSelectedSlug(null);
    else onClose();
  }, [selectedSlug, onClose]);

  const openDetail = useCallback((slug: string) => {
    listScrollTopRef.current = scrollRef.current?.scrollTop ?? 0;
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
    api.hubAccount()
      .then((res) => { if (alive) setAccount(res); })
      .catch(() => { if (alive) setAccount(null); });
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
  };

  const importSource = async (slug: string) => {
    if (!account?.authed) {
      setLoginOpen(true);
      return;
    }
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
      } else if (res.kind === "bundleImported") {
        toast(tr("hub.sourceVerdict", res.imported.length, res.failed.length), res.failed.length ? "info" : "ok");
        if (res.imported.length) {
          notifySourceChanged();
          void loadInstalled();
        }
      } else {
        toast(tr("hub.importFailed"), "info");
      }
    } catch (err) {
      toast(`${tr("hub.importFailed")}：${formatUserError(err)}`, "info");
    } finally {
      setImportingSlug(null);
    }
  };

  const toggleCart = (slug: string) => {
    setCart((prev) => (prev.includes(slug) ? prev.filter((s) => s !== slug) : [...prev, slug]));
  };

  const importMany = async (slugs: string[]) => {
    if (!account?.authed) {
      setLoginOpen(true);
      return;
    }
    if (!slugs.length || batchBusy) return;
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
      }
    } catch (err) {
      toast(`${tr("hub.importFailed")}：${formatUserError(err)}`, "info");
    } finally {
      setBatchBusy(false);
      setBatchProgress("");
    }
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

  const items = useMemo(
    () => (catalog?.items ?? []).filter((item) => !isItemBlocked(item, blockRules)),
    [catalog?.items, blockRules],
  );

  useEffect(() => {
    const visible = new Set(items.map((item) => item.slug));
    setCart((prev) => prev.every((slug) => visible.has(slug)) ? prev : prev.filter((slug) => visible.has(slug)));
  }, [items]);

  const installedById = useMemo(() => {
    const map = new Map<string, InstalledSourceSummary>();
    for (const source of installed) map.set(source.id, source);
    return map;
  }, [installed]);
  const unlockedSet = useMemo(
    () => new Set(account?.unlockedSlugs ?? []),
    [account?.unlockedSlugs],
  );

  const statusOf = useCallback((item: HubCatalogItem): HubItemStatus | null => {
    const local = installedById.get(item.slug) ?? installedById.get(item.baseManifestId);
    if (local) return semverGt(item.version, local.version) ? "updatable" : "installed";
    if (!unlockedSet.has(item.slug) && !unlockedSet.has(item.baseManifestId)) return "locked";
    return "unlocked";
  }, [installedById, unlockedSet]);

  const counts = useMemo(() => {
    let updatable = 0;
    let installedCount = 0;
    let locked = 0;
    for (const item of items) {
      const status = statusOf(item);
      if (status === "updatable") { updatable += 1; installedCount += 1; }
      else if (status === "installed") installedCount += 1;
      else if (status === "locked") locked += 1;
    }
    return {
      all: items.length,
      updatable,
      installed: installedCount,
      unlocked: items.length - locked,
      locked,
    };
  }, [items, statusOf]);

  const matchesFilter = useCallback((item: HubCatalogItem) => {
    if (filter === "all") return true;
    const status = statusOf(item);
    if (filter === "installed") return status === "installed" || status === "updatable";
    if (filter === "unlocked") return status !== "locked";
    return status === filter;
  }, [filter, statusOf]);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    return items.filter((item) => {
      if (!matchesFilter(item)) return false;
      if (!q) return true;
      return [item.name, item.slug, item.authorNickname, item.description, (item.topics ?? []).join(" ")]
        .some((field) => String(field ?? "").toLowerCase().includes(q));
    });
  }, [items, query, matchesFilter]);

  const selected: HubCatalogItem | null = selectedSlug
    ? items.find((item) => item.slug === selectedSlug) ?? null
    : null;
  const versions = selected
    ? items.filter((item) => item.groupId === selected.groupId && item.slug !== selected.slug)
    : [];

  const dateText = (seconds: number) => {
    if (!Number.isFinite(seconds) || seconds <= 0) return "";
    try {
      return new Date(seconds * 1000).toLocaleDateString(locale);
    } catch {
      return "";
    }
  };

  const hasRule = (kind: "author" | "name" | "topic", value: string) =>
    blockRules.some((rule) => rule.kind === kind && rule.value.toLowerCase() === value.toLowerCase());

  const blockItem = (kind: "author" | "name" | "topic", value: string, label: string) => {
    if (!value || !label) return;
    addBlockRule({ kind, value, label });
    toast(tr("hub.blocked", label), "ok");
  };

  const toggleTopicBlock = (topic: string) => {
    if (hasRule("topic", topic)) removeBlockRule({ kind: "topic", value: topic, label: topic });
    else blockItem("topic", topic, topic);
  };

  useEffect(() => {
    if (selectedSlug && !items.some((item) => item.slug === selectedSlug)) setSelectedSlug(null);
  }, [selectedSlug, items]);

  const statusBadge = (status: HubItemStatus | null) => {
    if (status === "updatable") {
      return <span className="text-[11px] font-semibold text-primary">{tr("hub.statusUpdatable")}</span>;
    }
    if (status === "installed") {
      return <span className="text-[11px] text-mut">{tr("hub.statusInstalled")}</span>;
    }
    if (status === "unlocked") {
      return <span className="text-[11px] text-primary">{tr("hub.statusUnlocked")}</span>;
    }
    if (status === "locked") {
      return <span className="text-[11px] text-warn">{tr("hub.statusLocked")}</span>;
    }
    return null;
  };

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
      <DialogHeader
        title={tr("hub.title")}
        onClose={handleClose}
        leading={selected ? (
          <Button
            type="button"
            variant="ghost"
            onClick={handleClose}
            aria-label={tr("hub.back")}
            className="ios-icon-button ios-dialog-header-close"
          >
            <span aria-hidden="true">‹</span>
          </Button>
        ) : undefined}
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
              type="button"
              variant="ghost"
              onClick={() => setBlockOpen(true)}
              aria-label={tr("hub.blockTitle")}
              title={tr("hub.blockTitle")}
              className="ios-icon-button ios-dialog-header-close relative"
            >
              <IEyeOff size={16} />
              {blockRules.length > 0 && (
                <span className="absolute top-0 right-0 min-w-[14px] h-[14px] px-0.5 rounded-full bg-primary text-on-primary text-[9px] font-semibold flex items-center justify-center leading-none">
                  {blockRules.length}
                </span>
              )}
            </Button>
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
          </>
        )}
      />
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
        <div ref={pullContentRef} className="p-4 flex flex-col gap-3">
          {account?.authed ? (
            <div className="flex items-center gap-2 justify-between flex-wrap">
              <Button
                type="button"
                variant="ghost"
                onClick={() => { setFilter("unlocked"); setSelectedSlug(null); }}
                title={tr("hub.filterUnlocked", counts.unlocked)}
                className="min-h-[28px] text-[12px] text-mut px-2"
              >
                {tr(
                  "hub.accountSummary",
                  account.author?.nickname ?? "",
                  account.points ?? 0,
                  account.unlockedSlugs?.length ?? 0,
                )}
              </Button>
              <span className="flex items-center gap-1">
                <Button
                  type="button"
                  variant="ghost"
                  onClick={() => setPointsOpen(true)}
                  aria-label={tr("hub.pointsTitle")}
                  title={tr("hub.pointsTitle")}
                  className="min-h-[32px] text-[12px] px-2 flex items-center gap-1"
                >
                  <ICoin size={16} />
                  <span>{account.points ?? 0}</span>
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
                <Button variant="ghost" onClick={() => void logout()} className="min-h-[32px] text-[12px]">
                  {tr("hub.logout")}
                </Button>
              </span>
            </div>
          ) : (
            <div className="flex items-center justify-between gap-2">
              <span className="text-[12px] text-mut">{tr("hub.loginRequired")}</span>
              <Button variant="secondary" onClick={() => setLoginOpen(true)} className="min-h-[32px] text-[12px]">
                {tr("hub.login")}
              </Button>
            </div>
          )}

          {cart.length > 0 && (
            <div className="flex items-center gap-2 justify-between flex-wrap rounded-(--r-sm) px-3 py-2 bg-s3">
              <span className="text-[12px] font-semibold text-on">{tr("hub.cartTitle", cart.length)}</span>
              <span className="flex items-center gap-2 flex-wrap">
                {batchProgress && <span className="text-[11px] text-mut">{batchProgress}</span>}
                <Button
                  variant="ghost"
                  disabled={batchBusy}
                  onClick={() => setCart([])}
                  className="min-h-[32px] text-[12px]"
                >
                  {tr("hub.clearCart")}
                </Button>
                <Button
                  variant="primary"
                  disabled={batchBusy || importingSlug !== null}
                  onClick={() => void importMany(cart)}
                  className="min-h-[32px] text-[12px]"
                >
                  {tr("hub.importAll", cart.length)}
                </Button>
              </span>
            </div>
          )}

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
              <div className="flex items-center gap-1.5 flex-wrap" role="group" aria-label={tr("hub.title")}>
                {([
                  ["all", tr("hub.filterAll", counts.all)],
                  ["updatable", tr("hub.filterUpdatable", counts.updatable)],
                  ["installed", tr("hub.filterInstalled", counts.installed)],
                  ["unlocked", tr("hub.filterUnlocked", counts.unlocked)],
                  ["locked", tr("hub.filterLocked", counts.locked)],
                ] as const).map(([key, label]) => (
                  <Button
                    key={key}
                    type="button"
                    variant={filter === key ? "primary" : "secondary"}
                    aria-pressed={filter === key}
                    onClick={() => setFilter(key)}
                    className="min-h-[30px] text-[12px] px-2.5"
                  >
                    {label}
                  </Button>
                ))}
              </div>
              {filtered.length === 0 ? (
                <p className="text-[12px] text-mut py-6 text-center">{tr("hub.empty")}</p>
              ) : (
                <ul className="flex flex-col gap-2 list-none p-0 m-0">
                  {filtered.map((item) => (
                    <li key={item.slug} className="flex items-stretch gap-2">
                      <Button
                        variant="secondary"
                        onClick={() => openDetail(item.slug)}
                        className="flex-1 min-w-0 text-left flex flex-col items-start gap-1 h-auto py-2.5 px-3"
                      >
                        <span className="flex items-center gap-2 flex-wrap">
                          <span className="text-[13px] font-semibold text-on">{item.name}</span>
                          <span className="text-[11px] text-mut">{tr("hub.version", item.version)}</span>
                          {statusBadge(statusOf(item))}
                          {item.isAdult && <span className="text-[11px] text-danger">{tr("hub.adult")}</span>}
                          {item.healthWarning && <span className="text-[11px] text-warn">{tr("hub.warning")}</span>}
                        </span>
                        <span className="text-[11.5px] text-mut line-clamp-2">{item.description}</span>
                        <span className="text-[11px] text-mut flex gap-2 flex-wrap">
                          <span>{tr("hub.author", item.authorNickname)}</span>
                          <span>{tr("hub.imports", item.importCount)}</span>
                          <span>{tr("hub.likes", item.likeCount)}</span>
                          <span>{tr("hub.updated", dateText(item.updatedAt))}</span>
                        </span>
                      </Button>
                      <Button
                        variant={cart.includes(item.slug) ? "primary" : "secondary"}
                        aria-pressed={cart.includes(item.slug)}
                        onClick={() => toggleCart(item.slug)}
                        className="shrink-0 text-[12px] min-w-[88px]"
                      >
                        {cart.includes(item.slug) ? tr("hub.removeFromCart") : tr("hub.addToCart")}
                      </Button>
                    </li>
                  ))}
                </ul>
              )}
            </>
          )}

          {catalog && selected && (
            <div className="flex flex-col gap-3">
              <div className="flex items-baseline gap-2 flex-wrap">
                <h3 className="text-[15px] font-bold text-on">{selected.name}</h3>
                <span className="text-[12px] text-mut">{tr("hub.version", selected.version)}</span>
                {statusBadge(statusOf(selected))}
                {selected.isAdult && <span className="text-[11px] text-danger">{tr("hub.adult")}</span>}
              </div>
              <p className="text-[12.5px] text-on m-0">{selected.description}</p>
              <div className="flex items-center gap-2 flex-wrap">
                <span className="text-[12px] text-mut">{tr("hub.author", selected.authorNickname)}</span>
                <Button
                  type="button"
                  variant="ghost"
                  onClick={() => blockItem("author", selected.authorId || selected.authorNickname, selected.authorNickname)}
                  className="min-h-[26px] text-[11px] px-2 text-mut"
                >
                  <IEyeOff size={12} />
                  {tr("hub.blockAuthor")}
                </Button>
              </div>

              <div className="flex gap-2 flex-wrap">
                <Button
                  variant="primary"
                  disabled={importingSlug !== null || batchBusy}
                  onClick={() => void importSource(selected.slug)}
                >
                  {importingSlug === selected.slug
                    ? tr("hub.importing")
                    : statusOf(selected) === "updatable" ? tr("hub.update") : tr("hub.import")}
                </Button>
                <Button
                  variant={cart.includes(selected.slug) ? "primary" : "secondary"}
                  aria-pressed={cart.includes(selected.slug)}
                  disabled={batchBusy}
                  onClick={() => toggleCart(selected.slug)}
                >
                  {cart.includes(selected.slug) ? tr("hub.removeFromCart") : tr("hub.addToCart")}
                </Button>
                <Button
                  type="button"
                  variant="ghost"
                  onClick={() => blockItem("name", selected.name, selected.name)}
                  className="text-[12px] text-mut"
                >
                  <IEyeOff size={13} />
                  {tr("hub.blockName")}
                </Button>
              </div>

              <div className="flex flex-col gap-1">
                <span className="text-[12px] font-semibold text-on">{tr("hub.topics")}</span>
                <div className="flex gap-1.5 flex-wrap">
                  {(selected.topics ?? []).map((topic) => {
                    const blocked = hasRule("topic", topic);
                    return (
                      <Button
                        key={topic}
                        type="button"
                        variant="ghost"
                        onClick={() => toggleTopicBlock(topic)}
                        aria-label={tr("hub.blockTopic", topic)}
                        title={tr("hub.blockTopic", topic)}
                        className={`min-h-[26px] text-[11px] px-2 ${blocked ? "line-through text-mut" : ""}`}
                      >
                        {topic}
                      </Button>
                    );
                  })}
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

              <div className="flex gap-3 text-[12px] text-mut flex-wrap">
                <span>{tr("hub.imports", selected.importCount)}</span>
                <span>{tr("hub.likes", selected.likeCount)}</span>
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
      <HubBlockModal
        open={blockOpen}
        onClose={() => setBlockOpen(false)}
        rules={blockRules}
        onChange={updateBlockRules}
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
        onBalanceChanged={() => { void api.hubAccount().then(setAccount).catch(() => {}); }}
        onViewUnlocked={() => { setFilter("unlocked"); setSelectedSlug(null); }}
      />
    </>
  );
}
