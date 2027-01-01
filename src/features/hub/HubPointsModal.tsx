import { useCallback, useEffect, useState, type FormEvent } from "react";
import { api } from "../../shared/api/api";
import type { HubPoints, HubPointsRecipient, HubPointsTransferResult } from "../../shared/api/types";
import { formatUserError } from "../../shared/api/errorFormat";
import { tr, useLocale } from "../../shared/i18n";
import { Button, Input } from "../../shared/ui/ios/controls";
import { ICoin, IRefresh } from "../../shared/ui/icons";
import { DialogHeader, Modal } from "../../shared/ui/ui";

function ledgerKindLabel(kind: string): string {
  return kind === "signup_bonus" ? tr("hub.pointsKindSignupBonus")
    : kind === "legacy_grant" ? tr("hub.pointsKindLegacyGrant")
      : kind === "checkin" ? tr("hub.pointsKindCheckin")
        : kind === "unlock_source" ? tr("hub.pointsKindUnlockSource")
          : kind === "unlock_reward" ? tr("hub.pointsKindUnlockReward")
            : kind === "like_reward" ? tr("hub.pointsKindLikeReward")
              : kind === "dice_bet" ? tr("hub.pointsKindDiceBet")
                : kind === "dice_payout" ? tr("hub.pointsKindDicePayout")
                  : kind === "dice_refund" ? tr("hub.pointsKindDiceRefund")
                    : kind === "transfer_out" ? tr("hub.pointsKindTransferOut")
                      : kind === "transfer_in" ? tr("hub.pointsKindTransferIn")
                        : kind === "bounty_lock" ? tr("hub.pointsKindBountyLock")
                          : kind === "bounty_payout" ? tr("hub.pointsKindBountyPayout")
                            : kind === "bounty_refund" ? tr("hub.pointsKindBountyRefund")
                              : kind === "admin_adjust" ? tr("hub.pointsKindAdminAdjust")
                                : kind;
}

/** 源广场积分余额、流水与转账：契约见 docs/rfc/0002-hub-client.md。 */
export default function HubPointsModal({
  open,
  onClose,
  loggedIn,
  nickname,
  onBalanceChanged,
}: {
  open: boolean;
  onClose: () => void;
  loggedIn: boolean;
  /** 当前登录账号昵称：弹窗标题直接显示账号名，便于多账号下区分。 */
  nickname?: string;
  onBalanceChanged: () => void;
}) {
  const locale = useLocale();
  const [points, setPoints] = useState<HubPoints | null>(null);
  const [todayGain, setTodayGain] = useState<number | null>(null);
  const [loading, setLoading] = useState(false);
  const [loadError, setLoadError] = useState("");
  const [recipientQuery, setRecipientQuery] = useState("au_FqQsVHqGrESk");
  const [recipient, setRecipient] = useState<HubPointsRecipient | null>(null);
  const [recipientBusy, setRecipientBusy] = useState(false);
  const [recipientError, setRecipientError] = useState("");
  const [amount, setAmount] = useState("");
  const [transferBusy, setTransferBusy] = useState(false);
  const [transferError, setTransferError] = useState("");
  const [transferResult, setTransferResult] = useState<HubPointsTransferResult | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    setLoadError("");
    try {
      const next = await api.hubPoints(25, 0);
      setPoints(next);
      // 会话失效时同步刷新账号态（有网则切回未登录，断网则保留原态）。
      if (next.authed === false) onBalanceChanged();
    } catch (err) {
      setLoadError(formatUserError(err));
    } finally {
      setLoading(false);
    }
  }, [onBalanceChanged]);

  /**
   * 今日新增积分：与「最近流水」同源 `/api/authors/me/points`，按每页 100 条向前翻页，
   * 直到遇到今天 0 点之前的流水或翻完，只累计今天一整天的正增量（不记减少）。
   * 断网时保留上次结果，不把失败误显为 0。
   */
  const loadTodayGain = useCallback(async () => {
    const start = new Date();
    start.setHours(0, 0, 0, 0);
    const startSec = Math.floor(start.getTime() / 1000);
    const PAGE_SIZE = 100;
    const MAX_PAGES = 20;
    let sum = 0;
    for (let page = 0; page < MAX_PAGES; page += 1) {
      let doc: HubPoints;
      try {
        doc = await api.hubPoints(PAGE_SIZE, page * PAGE_SIZE);
      } catch {
        return;
      }
      if (doc.authed === false) {
        setTodayGain(0);
        return;
      }
      const entries = doc.ledger ?? [];
      if (!entries.length) break;
      let reachedOlder = false;
      for (const entry of entries) {
        const ts = entry.createdAt > 1e12 ? entry.createdAt / 1000 : entry.createdAt;
        if (ts < startSec) { reachedOlder = true; break; }
        if (entry.delta > 0) sum += entry.delta;
      }
      if (reachedOlder || entries.length < PAGE_SIZE) break;
    }
    setTodayGain(sum);
  }, []);

  useEffect(() => {
    if (!open) return;
    setRecipient(null);
    setRecipientError("");
    setTransferError("");
    setTransferResult(null);
    if (loggedIn) {
      void load();
      void loadTodayGain();
    }
  }, [open, loggedIn, load, loadTodayGain]);

  const lookupRecipient = async () => {
    const q = recipientQuery.trim();
    if (!q || recipientBusy) return;
    setRecipientBusy(true);
    setRecipient(null);
    setRecipientError("");
    setTransferError("");
    setTransferResult(null);
    try {
      setRecipient(await api.hubPointsRecipient(q));
    } catch (err) {
      setRecipientError(formatUserError(err));
    } finally {
      setRecipientBusy(false);
    }
  };

  const submitTransfer = async (event: FormEvent) => {
    event.preventDefault();
    if (transferBusy || !points || points.authed === false) return;
    const target = recipient?.authorId ?? recipientQuery.trim();
    const value = Number(amount.trim());
    setTransferError("");
    setTransferResult(null);
    if (!target) {
      setTransferError(tr("hub.pointsRecipientRequired"));
      return;
    }
    if (!Number.isSafeInteger(value) || value < 1) {
      setTransferError(tr("hub.pointsAmountInvalid"));
      return;
    }
    const feePercent = points.transferFeePercent ?? 0;
    if (feePercent > 0 && value < 2) {
      setTransferError(tr("hub.pointsTransferMinWithFee", feePercent));
      return;
    }
    setTransferBusy(true);
    try {
      const result = await api.hubPointsTransfer(target, value);
      setTransferResult(result);
      setAmount("");
      setRecipient(null);
      setRecipientQuery("");
      await load();
      void loadTodayGain();
      onBalanceChanged();
    } catch (err) {
      setTransferError(formatUserError(err));
    } finally {
      setTransferBusy(false);
    }
  };

  const feeNote = (points?.transferFeePercent ?? 0) > 0
    ? tr("hub.pointsFeeNote", points?.transferFeePercent ?? 0)
    : "";
  const canTransfer = !!points
    && points.authed !== false
    && (points.transferExempt === true || (points.checkinDays ?? 0) >= (points.transferMinCheckinDays ?? 0));
  const ledger = points?.ledger ?? [];
  const timeText = (seconds: number) => {
    if (!Number.isFinite(seconds) || seconds <= 0) return "";
    try {
      const ms = seconds > 1e12 ? seconds : seconds * 1000;
      return new Date(ms).toLocaleString(locale, {
        month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit",
      });
    } catch {
      return "";
    }
  };

  return (
    <Modal open={open} onClose={onClose} label={tr("hub.pointsTitle")} width={560}>
      <DialogHeader
        title={loggedIn && nickname ? nickname : tr("hub.pointsTitle")}
        leading={<ICoin size={16} />}
        onClose={onClose}
        actions={(
          <Button
            type="button"
            variant="ghost"
            onClick={() => { void load(); void loadTodayGain(); onBalanceChanged(); }}
            disabled={loading}
            aria-label={tr("common.refresh")}
            title={tr("common.refresh")}
            className="ios-icon-button ios-dialog-header-close"
          >
            <IRefresh size={16} className={loading ? "animate-spin" : ""} />
          </Button>
        )}
      />
      <div className="p-4 flex flex-col gap-3 overflow-y-auto scroll-y">
        {!loggedIn ? (
          <p className="text-[12px] text-mut m-0">{tr("hub.pointsLoginRequired")}</p>
        ) : loading && !points ? (
          <p className="text-[12px] text-mut m-0" role="status">{tr("hub.pointsLoading")}</p>
        ) : loadError && !points ? (
          <p role="alert" className="text-[12px] text-danger break-words m-0">
            {tr("hub.pointsLoadFailed", loadError)}
          </p>
        ) : !points || points.authed === false ? (
          <p className="text-[12px] text-mut m-0">{tr("hub.pointsSessionInvalid")}</p>
        ) : (
          <>
            {loadError && (
              <p role="alert" className="text-[12px] text-danger break-words m-0">
                {tr("hub.pointsLoadFailed", loadError)}
              </p>
            )}
            <div className="flex flex-col gap-1.5">
              <div className="flex items-center justify-between gap-2 flex-wrap">
                <strong className="text-[20px] text-on">{tr("hub.pointsBalance", points.balance ?? 0)}</strong>
                {todayGain !== null && (
                  <span className="ios-button ios-button-secondary inline-flex items-center min-h-[32px] text-[12px] shrink-0 whitespace-nowrap text-primary">
                    {tr("hub.pointsTodayGained", todayGain)}
                  </span>
                )}
              </div>
              <span className="text-[11px] text-mut">
                {tr(
                  "hub.pointsSummary",
                  points.checkedInToday ? tr("hub.pointsCheckedIn") : tr("hub.pointsNotCheckedIn"),
                  points.checkinStreak ?? 0,
                  points.diceRemainingToday ?? 0,
                  points.diceDailyLimit ?? 0,
                  points.unlockedCount ?? 0,
                )}
              </span>
              <p className="text-[11px] text-mut m-0">
                {tr(
                  "hub.pointsRule",
                  points.unlockCost ?? 0,
                  points.likeReward ?? 0,
                  points.unlockAuthorShare ?? 0,
                )}
              </p>
            </div>

            <form onSubmit={(e) => void submitTransfer(e)} className="flex flex-col gap-2.5">
              <strong className="text-[13px] text-on">{tr("hub.pointsTransferTitle")}</strong>
              <p className="text-[11px] text-mut m-0">
                {canTransfer
                  ? tr("hub.pointsTransferReady", points.checkinDays ?? 0, feeNote)
                  : tr(
                    "hub.pointsTransferLocked",
                    Math.max(0, (points.transferMinCheckinDays ?? 0) - (points.checkinDays ?? 0)),
                    points.checkinDays ?? 0,
                    feeNote,
                  )}
              </p>
              <div className="flex gap-2">
                <Input
                  type="text"
                  value={recipientQuery}
                  onChange={(e) => {
                    setRecipientQuery(e.target.value);
                    setRecipient(null);
                    setRecipientError("");
                    setTransferError("");
                    setTransferResult(null);
                  }}
                  placeholder={tr("hub.pointsRecipientPlaceholder")}
                  aria-label={tr("hub.pointsRecipientPlaceholder")}
                  disabled={transferBusy}
                  className="text-[12px] flex-1 min-w-0"
                />
                <Button
                  type="button"
                  variant="secondary"
                  disabled={recipientBusy || !recipientQuery.trim()}
                  onClick={() => void lookupRecipient()}
                  className="min-h-[32px] text-[12px] shrink-0"
                >
                  {recipientBusy ? tr("hub.pointsLookingUp") : tr("hub.pointsLookupRecipient")}
                </Button>
              </div>
              {recipientError && <p role="alert" className="text-[12px] text-danger break-words m-0">{recipientError}</p>}
              {recipient && (
                <p role="status" className="text-[11px] text-mut m-0">
                  {tr("hub.pointsRecipient", recipient.nickname ?? "", recipient.authorId ?? "")}
                  {recipient.bound === false ? ` ${tr("hub.pointsRecipientUnbound")}` : ""}
                </p>
              )}
              <div className="flex gap-2">
                <Input
                  type="number"
                  min={(points.transferFeePercent ?? 0) > 0 ? 2 : 1}
                  step={1}
                  value={amount}
                  onChange={(e) => { setAmount(e.target.value); setTransferError(""); setTransferResult(null); }}
                  placeholder={tr("hub.pointsAmountPlaceholder")}
                  aria-label={tr("hub.pointsAmountPlaceholder")}
                  disabled={transferBusy || !canTransfer}
                  className="text-[12px] flex-1 min-w-0"
                />
                <Button
                  type="submit"
                  variant="primary"
                  disabled={transferBusy || !canTransfer}
                  className="min-h-[32px] text-[12px] shrink-0"
                >
                  {transferBusy ? tr("hub.pointsTransferring") : tr("hub.pointsConfirmTransfer")}
                </Button>
              </div>
              {transferError && <p role="alert" className="text-[12px] text-danger break-words m-0">{transferError}</p>}
              {transferResult && !transferError && (
                <p role="status" className="text-[12px] text-primary break-words m-0">
                  {(transferResult.fee ?? 0) > 0
                    ? tr(
                      "hub.pointsTransferSuccessWithFee",
                      transferResult.recipientNickname ?? "",
                      transferResult.amount ?? 0,
                      transferResult.fee ?? 0,
                      transferResult.netAmount ?? 0,
                      transferResult.balance ?? 0,
                    )
                    : tr(
                      "hub.pointsTransferSuccess",
                      transferResult.recipientNickname ?? "",
                      transferResult.amount ?? 0,
                      transferResult.balance ?? 0,
                    )}
                </p>
              )}
            </form>

            <div className="flex flex-col gap-1.5">
              <strong className="text-[13px] text-on">{tr("hub.pointsLedgerTitle")}</strong>
              {ledger.length === 0 ? (
                <p className="text-[11px] text-mut m-0">{tr("hub.pointsLedgerEmpty")}</p>
              ) : (
                <div className="flex flex-col gap-1">
                  {ledger.map((entry, index) => {
                    const note = typeof entry.meta?.requestTitle === "string" && entry.meta.requestTitle
                      ? `（${entry.meta.requestTitle}）`
                      : "";
                    const delta = `${entry.delta >= 0 ? "+" : ""}${entry.delta}`;
                    return (
                      <div
                        key={entry.id ?? `${entry.kind}-${entry.createdAt}-${index}`}
                        className="flex items-center justify-between gap-2 text-[11px]"
                      >
                        <span className="text-mut truncate">
                          {ledgerKindLabel(entry.kind)}{note} · {timeText(entry.createdAt)}
                        </span>
                        <strong className={entry.delta >= 0 ? "text-primary shrink-0" : "text-mut shrink-0"}>
                          {tr("hub.pointsLedgerDelta", delta, entry.balanceAfter)}
                        </strong>
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
          </>
        )}
      </div>
    </Modal>
  );
}
