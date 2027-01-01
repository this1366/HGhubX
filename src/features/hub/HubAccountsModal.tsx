import { useCallback, useEffect, useState } from "react";
import { api } from "../../shared/api/api";
import type { HubAccount, HubSavedAccount } from "../../shared/api/types";
import { formatUserError } from "../../shared/api/errorFormat";
import { tr } from "../../shared/i18n";
import { copyText } from "../../shared/lib/clipboard";
import { useToast } from "../../shared/model/store";
import { useLongPress } from "../../shared/ui/hooks/useLongPress";
import { Button } from "../../shared/ui/ios/controls";
import { DialogHeader, Modal } from "../../shared/ui/ui";

/** 账号 ID 长按复制，便于在转账等场景粘贴作者 ID。 */
function CopyableAuthorId({ authorId }: { authorId: string }) {
  const toast = useToast();
  const handleLongPress = useCallback(() => {
    copyText(authorId)
      .then(() => toast(tr("hub.accountIdCopied", authorId), "ok"))
      .catch(() => toast(tr("common.copyFailed"), "info"));
  }, [authorId, toast]);
  const { bind } = useLongPress({ enabled: true, onLongPress: handleLongPress });
  return (
    <span
      {...bind}
      title={tr("hub.longPressCopy")}
      className="text-[11px] text-mut truncate select-none"
    >
      {authorId}
    </span>
  );
}

/**
 * 账号切换：列出本地保存的广场账号会话（Rust 侧 `hub_accounts.json`，仅 Cookie）。
 * 切换即换会话直接生效，无需重新登录；已失效的会话在切换时自动移除。
 */
export default function HubAccountsModal({
  open,
  onClose,
  loggedIn,
  currentName,
  onSwitched,
  onLogin,
  onLogout,
}: {
  open: boolean;
  onClose: () => void;
  loggedIn: boolean;
  /** 当前登录账号昵称：标题「账号 · 昵称」直接显示当前选择，便于多账号下确认。 */
  currentName?: string;
  /** 切换成功后回调；`account.authed === false` 表示目标账号登录已失效。 */
  onSwitched: (account: HubAccount) => void;
  onLogin: () => void;
  /** 退出当前登录（会话失效并从保存列表移除当前账号；其他保存账号不受影响）。 */
  onLogout: () => void;
}) {
  const toast = useToast();
  const [accounts, setAccounts] = useState<HubSavedAccount[] | null>(null);
  const [loadError, setLoadError] = useState("");
  const [switchingId, setSwitchingId] = useState<string | null>(null);
  const [switchError, setSwitchError] = useState("");

  const reload = useCallback(async () => {
    setLoadError("");
    try {
      const res = await api.hubSavedAccounts();
      setAccounts(res.accounts ?? []);
    } catch (err) {
      setAccounts([]);
      setLoadError(formatUserError(err));
    }
  }, []);

  useEffect(() => {
    if (!open) return;
    setSwitchError("");
    setSwitchingId(null);
    setAccounts(null);
    void reload();
  }, [open, reload, loggedIn]);

  const switchTo = async (account: HubSavedAccount) => {
    if (switchingId || account.active) return;
    setSwitchingId(account.authorId);
    setSwitchError("");
    try {
      const doc = await api.hubSwitchAccount(account.authorId);
      if (doc?.authed) {
        toast(tr("hub.accountSwitched", doc.author?.nickname || account.nickname || account.authorId), "ok");
        // 切换成功自动关闭弹窗；删除/失效则保持打开以便继续操作。
        onClose();
      } else {
        // 登录已失效：Rust 侧已自动移除该保存账号
        toast(tr("hub.accountsExpired"), "info");
      }
      setAccounts((prev) => prev?.map((row) => (row.authorId === account.authorId ? { ...row, active: doc?.authed === true } : row)) ?? prev);
      onSwitched(doc ?? { authed: false });
    } catch (err) {
      setSwitchError(formatUserError(err));
    } finally {
      setSwitchingId(null);
    }
  };

  const removeAccount = async (account: HubSavedAccount) => {
    if (switchingId) return;
    setSwitchingId(account.authorId);
    setSwitchError("");
    try {
      await api.hubRemoveSavedAccount(account.authorId);
      toast(tr("hub.accountsRemoved", account.nickname || account.authorId), "ok");
      if (account.active) onSwitched({ authed: false });
      await reload();
    } catch (err) {
      setSwitchError(formatUserError(err));
    } finally {
      setSwitchingId(null);
    }
  };

  const activeAccount = accounts?.find((row) => row.active);
  const shownName = activeAccount?.nickname || activeAccount?.authorId || currentName || "";
  const title = shownName ? tr("hub.accountsTitleWithName", shownName) : tr("hub.accountsTitle");

  return (
    <Modal open={open} onClose={onClose} label={title} width={480}>
      <DialogHeader title={title} onClose={onClose} />
      <div className="p-4 flex flex-col gap-3 overflow-y-auto scroll-y">
        {!loggedIn && (
          <p className="text-[12px] text-mut m-0">{tr("hub.accountsNotLoggedInHint")}</p>
        )}
        {accounts === null ? (
          <p className="text-[12px] text-mut m-0" role="status">{tr("hub.accountsLoading")}</p>
        ) : loadError ? (
          <p role="alert" className="text-[12px] text-danger break-words m-0">{loadError}</p>
        ) : accounts.length === 0 ? (
          <p className="text-[12px] text-mut m-0">{tr("hub.accountsEmpty")}</p>
        ) : (
          <ul className="flex flex-col gap-1.5 list-none p-0 m-0">
            {accounts.map((account) => (
              <li
                key={account.authorId}
                className="flex items-center gap-2 flex-wrap rounded-lg border border-[var(--ios-edge)] px-3 py-2"
              >
                <span className="flex flex-col flex-1 min-w-0">
                  <span className="text-[13px] font-medium text-on truncate">
                    {account.nickname || account.authorId}
                    {account.active && (
                      <span className="ml-2 text-[11px] font-semibold text-primary">{tr("hub.accountsCurrent")}</span>
                    )}
                  </span>
                  <CopyableAuthorId authorId={account.authorId} />
                </span>
                {account.active ? (
                  <Button
                    type="button"
                    variant="secondary"
                    disabled={switchingId !== null}
                    onClick={() => void removeAccount(account)}
                    className="min-h-[28px] text-[11px] px-2.5 text-danger"
                  >
                    {tr("hub.accountsRemove")}
                  </Button>
                ) : (
                  <>
                    <Button
                      type="button"
                      variant="primary"
                      disabled={switchingId !== null}
                      onClick={() => void switchTo(account)}
                      className="min-h-[28px] text-[11px] px-2.5"
                    >
                      {switchingId === account.authorId ? tr("hub.accountsSwitching") : tr("hub.accountsSwitch")}
                    </Button>
                    <Button
                      type="button"
                      variant="secondary"
                      disabled={switchingId !== null}
                      onClick={() => void removeAccount(account)}
                      className="min-h-[28px] text-[11px] px-2.5 text-danger"
                    >
                      {tr("hub.accountsRemove")}
                    </Button>
                  </>
                )}
              </li>
            ))}
          </ul>
        )}
        {switchError && <p role="alert" className="text-[12px] text-danger break-words m-0">{switchError}</p>}
        <div className="flex justify-end gap-2">
          <Button variant="secondary" onClick={onLogin} className="min-h-[32px] text-[12px]">
            {tr("hub.accountsAdd")}
          </Button>
          {loggedIn && (
            <Button variant="secondary" onClick={onLogout} className="min-h-[32px] text-[12px] text-danger">
              {tr("hub.logout")}
            </Button>
          )}
        </div>
      </div>
    </Modal>
  );
}
