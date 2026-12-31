import { useCallback, useEffect, useState } from "react";
import type { HubRequestItem } from "../../shared/api/types";
import { api, isMobile } from "../../shared/api/api";
import { formatUserError } from "../../shared/api/errorFormat";
import { tr, useLocale } from "../../shared/i18n";
import { useToast } from "../../shared/model/store";
import { Button, Input } from "../../shared/ui/ios/controls";
import { Loader } from "../../shared/ui/ios/effects";
import { IFlag, IRefresh } from "../../shared/ui/icons";
import { DialogHeader, Modal, Sheet } from "../../shared/ui/ui";

type ReqStatus = "all" | "open" | "bounty" | "resolved";
type ReqSort = "hot" | "bounty" | "latest";

const STATUS_PILLS: readonly ReqStatus[] = ["all", "open", "bounty", "resolved"];
const SORTS: readonly ReqSort[] = ["hot", "bounty", "latest"];
const BOUNTY_PRESETS = [0, 10, 30, 50, 100, 200];

function statusLabel(status: ReqStatus): string {
  return status === "all" ? tr("hub.reqStatusAll")
    : status === "open" ? tr("hub.reqStatusOpen")
      : status === "bounty" ? tr("hub.reqStatusBounty")
        : tr("hub.reqStatusResolved");
}

function sortLabel(sort: ReqSort): string {
  return sort === "hot" ? tr("hub.reqSortHot")
    : sort === "bounty" ? tr("hub.reqSortBounty")
      : tr("hub.reqSortLatest");
}

/**
 * 求源广场：浏览 / 搜索 / 发布 / 同求 / 加赏 / 指路已有源 / 发起人采纳与重开。
 * 契约见 docs/rfc/0002-hub-client.md；发布走 PoW（Rust 侧处理）。
 */
export default function HubRequestsModal({
  open,
  onClose,
  loggedIn,
  authorId,
  onLogin,
  onBalanceChanged,
  onImportSlug,
}: {
  open: boolean;
  onClose: () => void;
  loggedIn: boolean;
  authorId: string;
  onLogin: () => void;
  onBalanceChanged: () => void;
  onImportSlug: (slug: string) => void;
}) {
  const locale = useLocale();
  const toast = useToast();
  const [items, setItems] = useState<HubRequestItem[]>([]);
  const [pageInfo, setPageInfo] = useState<{ page: number; totalPages: number; total: number } | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const [status, setStatus] = useState<ReqStatus>("all");
  const [sort, setSort] = useState<ReqSort>("hot");
  const [page, setPage] = useState(1);
  const [queryInput, setQueryInput] = useState("");
  const [query, setQuery] = useState("");
  const [expandedId, setExpandedId] = useState<string | null>(null);
  const [actingId, setActingId] = useState<string | null>(null);

  // 发布表单
  const [publishOpen, setPublishOpen] = useState(false);
  const [pubTitle, setPubTitle] = useState("");
  const [pubSiteUrl, setPubSiteUrl] = useState("");
  const [pubNote, setPubNote] = useState("");
  const [pubBounty, setPubBounty] = useState("0");
  const [pubBusy, setPubBusy] = useState(false);
  const [pubError, setPubError] = useState("");

  // 加赏 / 指路 / 采纳候选
  const [bountyAsk, setBountyAsk] = useState<HubRequestItem | null>(null);
  const [bountyAmount, setBountyAmount] = useState("");
  const [submitAsk, setSubmitAsk] = useState<HubRequestItem | null>(null);
  const [submitSlug, setSubmitSlug] = useState("");
  const [submitNote, setSubmitNote] = useState("");
  const [acceptAsk, setAcceptAsk] = useState<HubRequestItem | null>(null);
  const [askBusy, setAskBusy] = useState(false);
  const [askError, setAskError] = useState("");

  const load = useCallback(async (targetPage: number) => {
    setLoading(true);
    setError("");
    try {
      const res = await api.hubRequests({ status, sort, page: targetPage, q: query || undefined });
      setItems(res.items ?? []);
      setPageInfo({
        page: res.page ?? targetPage,
        totalPages: res.totalPages ?? 1,
        total: res.filteredTotal ?? res.items?.length ?? 0,
      });
      setPage(res.page ?? targetPage);
    } catch (err) {
      setError(formatUserError(err));
    } finally {
      setLoading(false);
    }
  }, [status, sort, query]);

  useEffect(() => {
    if (open) void load(1);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, status, sort, query]);

  // 搜索防抖（与网页 250ms 同量级）
  useEffect(() => {
    const t = window.setTimeout(() => {
      setQuery(queryInput.trim());
      setPage(1);
    }, 300);
    return () => window.clearTimeout(t);
  }, [queryInput]);

  const timeText = (seconds?: number) => {
    if (!Number.isFinite(seconds) || !seconds) return "";
    try {
      return new Date((seconds as number) * 1000).toLocaleDateString(locale);
    } catch {
      return "";
    }
  };

  const bountyBadge = (item: HubRequestItem) => {
    if (!item.bountyPoints) return null;
    const label = item.bountyStatus === "paid" ? tr("hub.reqBountyPaid")
      : item.bountyStatus === "refunded" ? tr("hub.reqBountyRefunded")
        : item.bountyStatus === "locked" ? tr("hub.reqBountyLocked")
          : tr("hub.reqBountyLabel", item.bountyPoints);
    return <span className="text-[11px] font-semibold text-warn">{label}</span>;
  };

  const upvote = async (item: HubRequestItem) => {
    if (!loggedIn) {
      onLogin();
      return;
    }
    if (actingId) return;
    setActingId(item.id);
    try {
      const res = await api.hubRequestUpvote(item.id, true);
      setItems((prev) => prev.map((entry) => (
        entry.id === item.id ? { ...entry, upvoteCount: res.upvoteCount ?? (entry.upvoteCount ?? 0) + 1 } : entry
      )));
    } catch (err) {
      toast(`${tr("hub.reqActionFailed")}：${formatUserError(err)}`, "info");
    } finally {
      setActingId(null);
    }
  };

  const submitBounty = async () => {
    if (!bountyAsk || askBusy) return;
    const amount = Number(bountyAmount);
    if (!Number.isInteger(amount) || amount < 1 || amount > 100_000) {
      setAskError(tr("hub.reqBountyInvalid"));
      return;
    }
    setAskBusy(true);
    setAskError("");
    try {
      await api.hubRequestBounty(bountyAsk.id, amount);
      toast(tr("hub.reqBountyAddSuccess", amount), "ok");
      setBountyAsk(null);
      setBountyAmount("");
      onBalanceChanged();
      void load(page);
    } catch (err) {
      setAskError(formatUserError(err));
    } finally {
      setAskBusy(false);
    }
  };

  const submitCandidate = async () => {
    if (!submitAsk || askBusy) return;
    const slug = submitSlug.trim();
    if (!slug) {
      setAskError(tr("hub.reqSlugRequired"));
      return;
    }
    setAskBusy(true);
    setAskError("");
    try {
      await api.hubRequestSubmit(submitAsk.id, slug, submitNote.trim() || null);
      toast(tr("hub.reqLinkSuccess"), "ok");
      setSubmitAsk(null);
      setSubmitSlug("");
      setSubmitNote("");
      void load(page);
    } catch (err) {
      setAskError(formatUserError(err));
    } finally {
      setAskBusy(false);
    }
  };

  const resolveRequest = async (item: HubRequestItem, slug: string | null) => {
    if (askBusy) return;
    setAskBusy(true);
    setAskError("");
    try {
      const res = await api.hubRequestResolve(item.id, "resolve", slug);
      if ((res.bountyPaid ?? 0) > 0) {
        toast(tr("hub.reqResolvePaid", res.bountyRecipientNickname ?? "", res.bountyPaid as number), "ok");
      } else if ((res.bountyRefunded ?? 0) > 0) {
        toast(tr("hub.reqResolveRefunded", res.bountyRefunded as number), "ok");
      } else {
        toast(tr("hub.reqResolved"), "ok");
      }
      setAcceptAsk(null);
      onBalanceChanged();
      void load(page);
    } catch (err) {
      setAskError(formatUserError(err));
    } finally {
      setAskBusy(false);
    }
  };

  const reopenRequest = async (item: HubRequestItem) => {
    if (actingId) return;
    setActingId(item.id);
    try {
      await api.hubRequestResolve(item.id, "reopen", null);
      toast(tr("hub.reqReopened"), "ok");
      void load(page);
    } catch (err) {
      toast(`${tr("hub.reqActionFailed")}：${formatUserError(err)}`, "info");
    } finally {
      setActingId(null);
    }
  };

  const submitPublish = async () => {
    if (pubBusy) return;
    const title = pubTitle.trim();
    const bounty = Number(pubBounty);
    if (title.length < 2 || title.length > 40) {
      setPubError(tr("hub.reqTitleInvalid"));
      return;
    }
    if (!Number.isInteger(bounty) || bounty < 0 || bounty > 100_000) {
      setPubError(tr("hub.reqBountyInvalid"));
      return;
    }
    const siteUrl = pubSiteUrl.trim();
    if (siteUrl && !/^https?:\/\//.test(siteUrl)) {
      setPubError(tr("hub.reqSiteUrlInvalid"));
      return;
    }
    setPubBusy(true);
    setPubError("");
    try {
      await api.hubRequestCreate(title, siteUrl || null, pubNote.trim() || null, bounty);
      toast(tr("hub.reqPublishSuccess"), "ok");
      setPublishOpen(false);
      setPubTitle("");
      setPubSiteUrl("");
      setPubNote("");
      setPubBounty("0");
      onBalanceChanged();
      setPage(1);
      void load(1);
    } catch (err) {
      setPubError(formatUserError(err));
    } finally {
      setPubBusy(false);
    }
  };

  const card = (item: HubRequestItem) => {
    const expanded = expandedId === item.id;
    const isOwner = Boolean(authorId) && item.authorId === authorId;
    const submissions = item.submissions ?? [];
    const resolved = item.resolvedSource ?? null;
    const contributors = (item.bountyContributors ?? [])
      .slice(0, 3)
      .map((c) => `${c.nickname}×${c.amount}`)
      .join("、");
    return (
      <li key={item.id} className="flex flex-col gap-2 rounded-(--r-sm) bg-s2 px-3 py-2.5">
        <button
          type="button"
          onClick={() => setExpandedId(expanded ? null : item.id)}
          className="flex flex-col items-start gap-1 text-left bg-transparent border-0 p-0 cursor-pointer"
        >
          <span className="flex items-center gap-2 flex-wrap w-full">
            <span className={`text-[11px] font-semibold ${item.status === "resolved" ? "text-primary" : "text-warn"}`}>
              {item.status === "resolved" ? tr("hub.reqStatusResolved") : tr("hub.reqStatusOpen")}
            </span>
            {bountyBadge(item)}
            <span className="text-[11px] text-mut ml-auto">{timeText(item.createdAt)}</span>
          </span>
          <span className="text-[13px] font-semibold text-on">{item.title}</span>
          {item.note && <span className="text-[12px] text-mut line-clamp-2">{item.note}</span>}
          <span className="text-[11px] text-mut flex gap-2 flex-wrap">
            <span>{tr("hub.author", item.authorNickname ?? "")}</span>
            <span>▲ {item.upvoteCount ?? 0}</span>
          </span>
        </button>

        <span className="flex items-center gap-2 flex-wrap">
          <Button
            type="button"
            variant="secondary"
            disabled={actingId === item.id}
            onClick={() => void upvote(item)}
            className="min-h-[26px] text-[11px] px-2"
          >
            ▲ {tr("hub.reqUpvote")}（{item.upvoteCount ?? 0}）
          </Button>
          {loggedIn && item.status === "open" && (
            <>
              <Button
                type="button"
                variant="secondary"
                onClick={() => { setAskError(""); setBountyAsk(item); setBountyAmount(""); }}
                className="min-h-[26px] text-[11px] px-2"
              >
                {tr("hub.reqBountyAdd")}
              </Button>
              <Button
                type="button"
                variant="secondary"
                onClick={() => { setAskError(""); setSubmitAsk(item); setSubmitSlug(""); setSubmitNote(""); }}
                className="min-h-[26px] text-[11px] px-2"
              >
                {tr("hub.reqLinkSource")}
              </Button>
            </>
          )}
          {item.status === "open" && isOwner && submissions.length > 0 && (
            <Button
              type="button"
              variant="primary"
              onClick={() => { setAskError(""); setAcceptAsk(item); }}
              className="min-h-[26px] text-[11px] px-2"
            >
              {tr("hub.reqAcceptCandidate")}
            </Button>
          )}
          {item.status === "resolved" && isOwner && (
            <Button
              type="button"
              variant="secondary"
              disabled={actingId === item.id}
              onClick={() => void reopenRequest(item)}
              className="min-h-[26px] text-[11px] px-2"
            >
              {tr("hub.reqReopen")}
            </Button>
          )}
          {resolved?.slug && (
            <Button
              type="button"
              variant="primary"
              onClick={() => onImportSlug(resolved.slug as string)}
              className="min-h-[26px] text-[11px] px-2"
            >
              {tr("hub.reqImportResolved")}
            </Button>
          )}
        </span>

        {expanded && (
          <>
            {item.siteUrl && (
              <span className="text-[11px] text-mut break-all">{item.siteUrl}</span>
            )}
            {contributors && (
              <span className="text-[11px] text-mut">{tr("hub.reqContributors", contributors)}</span>
            )}
            {resolved && (
              <span className="text-[11.5px] text-on">
                {resolved.deleted
                  ? tr("hub.reqResolvedDeleted")
                  : tr("hub.reqResolvedTo", resolved.name ?? resolved.slug ?? "", resolved.version ?? "")}
              </span>
            )}
            {submissions.length > 0 && (
              <span className="flex flex-col gap-1">
                <span className="text-[11px] font-semibold text-on">{tr("hub.reqSubmissions", submissions.length)}</span>
                {submissions.map((sub) => (
                  <span key={sub.slug} className="text-[11px] text-mut">
                    {sub.name ?? sub.slug}{sub.version ? ` v${sub.version}` : ""}
                    {sub.submittedByNickname ? ` · ${tr("hub.reqSubmissionBy", sub.submittedByNickname)}` : ""}
                  </span>
                ))}
              </span>
            )}
          </>
        )}
      </li>
    );
  };

  const content = (
    <>
      <DialogHeader
        title={tr("hub.requestsTitle")}
        onClose={onClose}
        actions={(
          <>
            <Button
              type="button"
              variant="ghost"
              onClick={() => void load(page)}
              disabled={loading}
              aria-label={tr("common.refresh")}
              title={tr("common.refresh")}
              className="ios-icon-button ios-dialog-header-close"
            >
              <IRefresh size={16} className={loading ? "animate-spin" : ""} />
            </Button>
            <Button
              type="button"
              variant={publishOpen ? "primary" : "ghost"}
              onClick={() => {
                if (!loggedIn) {
                  onLogin();
                  return;
                }
                setPubError("");
                setPublishOpen((v) => !v);
              }}
              aria-label={tr("hub.reqPublish")}
              title={tr("hub.reqPublish")}
              className="ios-icon-button ios-dialog-header-close"
            >
              <IFlag size={16} />
            </Button>
          </>
        )}
      />
      <div className="flex-1 min-h-0 overflow-y-auto scroll-y">
        <div className="p-4 flex flex-col gap-3">
          {publishOpen && loggedIn && (
            <div className="flex flex-col gap-2 rounded-(--r-sm) bg-s2 p-3">
              <span className="text-[12px] font-semibold text-on">{tr("hub.reqPublishTitle")}</span>
              <Input
                value={pubTitle}
                onChange={(e) => setPubTitle(e.target.value)}
                placeholder={tr("hub.reqTitlePlaceholder")}
                aria-label={tr("hub.reqTitlePlaceholder")}
                className={isMobile ? "text-[16px]" : "text-[13px]"}
              />
              <Input
                value={pubSiteUrl}
                onChange={(e) => setPubSiteUrl(e.target.value)}
                placeholder={tr("hub.reqSiteUrlPlaceholder")}
                aria-label={tr("hub.reqSiteUrlPlaceholder")}
                className={isMobile ? "text-[16px]" : "text-[13px]"}
              />
              <Input
                value={pubNote}
                onChange={(e) => setPubNote(e.target.value)}
                placeholder={tr("hub.reqNotePlaceholder")}
                aria-label={tr("hub.reqNotePlaceholder")}
                className={isMobile ? "text-[16px]" : "text-[13px]"}
              />
              <div className="flex items-center gap-1.5 flex-wrap">
                {BOUNTY_PRESETS.map((amount) => (
                  <Button
                    key={amount}
                    type="button"
                    variant={Number(pubBounty) === amount ? "primary" : "secondary"}
                    onClick={() => setPubBounty(String(amount))}
                    className="min-h-[26px] text-[11px] px-2"
                  >
                    {amount}
                  </Button>
                ))}
                <Input
                  type="number"
                  min={0}
                  max={100000}
                  value={pubBounty}
                  onChange={(e) => setPubBounty(e.target.value)}
                  aria-label={tr("hub.reqBountyFieldLabel")}
                  className="w-24 text-[13px]"
                />
              </div>
              <p className="text-[11px] text-mut m-0">{tr("hub.reqBountyFieldLabel")}</p>
              {pubError && <p role="alert" className="text-[12px] text-danger break-words">{pubError}</p>}
              <Button
                variant="primary"
                disabled={pubBusy}
                onClick={() => void submitPublish()}
                className="self-end min-h-[32px] text-[12px]"
              >
                {pubBusy ? tr("hub.reqPublishing") : tr("hub.reqPublishSubmit")}
              </Button>
            </div>
          )}

          <Input
            type="search"
            value={queryInput}
            onChange={(e) => setQueryInput(e.target.value)}
            placeholder={tr("hub.reqSearchPlaceholder")}
            aria-label={tr("hub.reqSearchPlaceholder")}
            className={isMobile ? "text-[16px]" : "text-[13px]"}
          />
          <div className="flex items-center gap-1.5 flex-wrap" role="group" aria-label={tr("hub.requestsTitle")}>
            {STATUS_PILLS.map((s) => (
              <Button
                key={s}
                type="button"
                variant={status === s ? "primary" : "secondary"}
                aria-pressed={status === s}
                onClick={() => { setStatus(s); setPage(1); }}
                className="min-h-[30px] text-[12px] px-2.5"
              >
                {statusLabel(s)}
              </Button>
            ))}
            <span className="flex-1" />
            {SORTS.map((s) => (
              <Button
                key={s}
                type="button"
                variant={sort === s ? "primary" : "ghost"}
                aria-pressed={sort === s}
                onClick={() => { setSort(s); setPage(1); }}
                className="min-h-[26px] text-[11px] px-1.5"
              >
                {sortLabel(s)}
              </Button>
            ))}
          </div>

          {!loggedIn && (
            <Button type="button" variant="secondary" onClick={onLogin} className="text-[12px]">
              {tr("hub.reqLoginRequired")}
            </Button>
          )}
          {error && !loading && (
            <p role="alert" className="text-[12px] text-danger break-words">{tr("hub.reqLoadFailed", error)}</p>
          )}
          {loading && items.length === 0 && (
            <div className="flex flex-col items-center gap-2 py-8">
              <Loader className="w-5 h-5" />
              <p className="text-[12px] text-mut">{tr("hub.reqLoading")}</p>
            </div>
          )}
          {!loading && !error && items.length === 0 && (
            <p className="text-[12px] text-mut py-6 text-center">{tr("hub.reqEmpty")}</p>
          )}

          {items.length > 0 && (
            <ul className="flex flex-col gap-2 list-none p-0 m-0">{items.map(card)}</ul>
          )}

          {pageInfo && pageInfo.totalPages > 1 && (
            <div className="flex items-center justify-center gap-2">
              <Button
                variant="secondary"
                disabled={loading || pageInfo.page <= 1}
                onClick={() => void load(pageInfo.page - 1)}
                className="min-h-[30px] text-[12px]"
              >
                {tr("hub.reqPrev")}
              </Button>
              <span className="text-[11px] text-mut">
                {tr("hub.reqPageInfo", pageInfo.page, pageInfo.totalPages, pageInfo.total)}
              </span>
              <Button
                variant="secondary"
                disabled={loading || pageInfo.page >= pageInfo.totalPages}
                onClick={() => void load(pageInfo.page + 1)}
                className="min-h-[30px] text-[12px]"
              >
                {tr("hub.reqNext")}
              </Button>
            </div>
          )}
        </div>
      </div>
    </>
  );

  return (
    <>
      {isMobile ? (
        <Sheet open={open} onClose={onClose} label={tr("hub.requestsTitle")}>{content}</Sheet>
      ) : (
        <Modal open={open} onClose={onClose} label={tr("hub.requestsTitle")} width={640}>{content}</Modal>
      )}

      {/* 加赏 */}
      <Modal open={bountyAsk !== null} onClose={() => { if (!askBusy) setBountyAsk(null); }} label={tr("hub.reqBountyAdd")} width={380}>
        <DialogHeader title={tr("hub.reqBountyAdd")} onClose={() => { if (!askBusy) setBountyAsk(null); }} />
        <div className="p-4 flex flex-col gap-3">
          {bountyAsk && <p className="text-[12.5px] text-on m-0">{bountyAsk.title}</p>}
          <p className="text-[11px] text-mut m-0">{tr("hub.reqBountyEscrowNote")}</p>
          <Input
            type="number"
            min={1}
            max={100000}
            value={bountyAmount}
            onChange={(e) => setBountyAmount(e.target.value)}
            placeholder={tr("hub.reqBountyAddAmount")}
            aria-label={tr("hub.reqBountyAddAmount")}
            className={isMobile ? "text-[16px]" : "text-[13px]"}
          />
          {askError && <p role="alert" className="text-[12px] text-danger break-words">{askError}</p>}
          <div className="flex justify-end gap-2">
            <Button variant="secondary" disabled={askBusy} onClick={() => setBountyAsk(null)}>
              {tr("common.cancel")}
            </Button>
            <Button variant="primary" disabled={askBusy} onClick={() => void submitBounty()}>
              {tr("hub.reqBountyAddSubmit")}
            </Button>
          </div>
        </div>
      </Modal>

      {/* 指路已有源 */}
      <Modal open={submitAsk !== null} onClose={() => { if (!askBusy) setSubmitAsk(null); }} label={tr("hub.reqLinkSource")} width={420}>
        <DialogHeader title={tr("hub.reqLinkSource")} onClose={() => { if (!askBusy) setSubmitAsk(null); }} />
        <div className="p-4 flex flex-col gap-3">
          {submitAsk && <p className="text-[12.5px] text-on m-0">{submitAsk.title}</p>}
          <Input
            value={submitSlug}
            onChange={(e) => setSubmitSlug(e.target.value)}
            placeholder={tr("hub.reqLinkSlugPlaceholder")}
            aria-label={tr("hub.reqLinkSlugPlaceholder")}
            className={isMobile ? "text-[16px]" : "text-[13px]"}
          />
          <Input
            value={submitNote}
            onChange={(e) => setSubmitNote(e.target.value)}
            placeholder={tr("hub.reqLinkNotePlaceholder")}
            aria-label={tr("hub.reqLinkNotePlaceholder")}
            className={isMobile ? "text-[16px]" : "text-[13px]"}
          />
          {askError && <p role="alert" className="text-[12px] text-danger break-words">{askError}</p>}
          <div className="flex justify-end gap-2">
            <Button variant="secondary" disabled={askBusy} onClick={() => setSubmitAsk(null)}>
              {tr("common.cancel")}
            </Button>
            <Button variant="primary" disabled={askBusy} onClick={() => void submitCandidate()}>
              {tr("hub.reqLinkSubmit")}
            </Button>
          </div>
        </div>
      </Modal>

      {/* 发起人采纳候选 */}
      <Modal open={acceptAsk !== null} onClose={() => { if (!askBusy) setAcceptAsk(null); }} label={tr("hub.reqAcceptCandidate")} width={440}>
        <DialogHeader title={tr("hub.reqAcceptCandidate")} onClose={() => { if (!askBusy) setAcceptAsk(null); }} />
        <div className="p-4 flex flex-col gap-3">
          {acceptAsk && (
            <>
              <p className="text-[12px] text-mut m-0">{tr("hub.reqBountyEscrowNote")}</p>
              {(acceptAsk.submissions ?? []).map((sub) => (
                <Button
                  key={sub.slug}
                  variant="secondary"
                  disabled={askBusy}
                  onClick={() => void resolveRequest(acceptAsk, sub.slug)}
                  className="w-full text-left flex items-center justify-between gap-2"
                >
                  <span className="text-[12px] text-on">{sub.name ?? sub.slug}{sub.version ? ` v${sub.version}` : ""}</span>
                  <span className="text-[11px] text-mut">{sub.authorNickname ?? sub.submittedByNickname ?? ""}</span>
                </Button>
              ))}
            </>
          )}
          {askError && <p role="alert" className="text-[12px] text-danger break-words">{askError}</p>}
          <div className="flex justify-end">
            <Button variant="secondary" disabled={askBusy} onClick={() => setAcceptAsk(null)}>
              {tr("common.cancel")}
            </Button>
          </div>
        </div>
      </Modal>
    </>
  );
}
