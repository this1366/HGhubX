import { useMemo, useState } from "react";
import type { HubInboxMessage } from "../../shared/api/types";
import { tr, useLocale } from "../../shared/i18n";
import { Button } from "../../shared/ui/ios/controls";
import { IBell, IRefresh } from "../../shared/ui/icons";
import { DialogHeader, Modal } from "../../shared/ui/ui";
import { messageKey } from "./inboxRead";

type InboxCategory = "all" | "interaction" | "update" | "follow" | "request" | "collab" | "system";
const CATEGORIES: readonly InboxCategory[] = ["all", "interaction", "update", "follow", "request", "collab", "system"];

function categoryOf(kind: string): InboxCategory {
  if (kind === "comment" || kind === "feedback" || kind === "reply") return "interaction";
  if (kind === "update") return "update";
  if (kind === "follow") return "follow";
  if (kind === "candidate" || kind === "accepted") return "request";
  if (kind === "invite") return "collab";
  return "system";
}

function categoryLabel(category: InboxCategory): string {
  return category === "all" ? tr("hub.inboxAll")
    : category === "interaction" ? tr("hub.inboxInteraction")
      : category === "update" ? tr("hub.inboxUpdate")
        : category === "follow" ? tr("hub.inboxFollow")
          : category === "request" ? tr("hub.inboxRequest")
            : category === "collab" ? tr("hub.inboxCollab")
              : tr("hub.inboxSystem");
}

function kindLabel(kind: string): string {
  return kind === "comment" ? tr("hub.inboxKindComment")
    : kind === "feedback" ? tr("hub.inboxKindFeedback")
      : kind === "reply" ? tr("hub.inboxKindReply")
        : kind === "announcement" ? tr("hub.inboxKindAnnouncement")
          : kind === "candidate" ? tr("hub.inboxKindCandidate")
            : kind === "accepted" ? tr("hub.inboxKindAccepted")
              : kind === "invite" ? tr("hub.inboxKindInvite")
                : kind === "note" ? tr("hub.inboxKindNote")
                  : kind === "update" ? tr("hub.inboxKindUpdate")
                    : kind === "follow" ? tr("hub.inboxKindFollow")
                      : tr("hub.inboxKindOther");
}

/** 源广场消息中心：按分类与未读状态浏览个人消息，已读状态仅存本地。 */
export default function HubInboxModal({
  open,
  onClose,
  items,
  readIds,
  loading,
  error,
  loggedIn,
  onMarkRead,
  onRefresh,
  onLogin,
  onSelect,
}: {
  open: boolean;
  onClose: () => void;
  items: HubInboxMessage[];
  readIds: Set<string>;
  loading: boolean;
  error: string;
  loggedIn: boolean;
  onMarkRead: (keys: string[]) => void;
  onRefresh: () => void;
  onLogin: () => void;
  onSelect: (item: HubInboxMessage) => void;
}) {
  const locale = useLocale();
  const [category, setCategory] = useState<InboxCategory>("all");
  const [unreadOnly, setUnreadOnly] = useState(false);

  const isUnread = (item: HubInboxMessage) => !readIds.has(messageKey(item));
  const sorted = useMemo(() => [...items].sort((a, b) => (b.time ?? 0) - (a.time ?? 0)), [items]);
  const unreadCount = useMemo(() => sorted.filter(isUnread).length, [sorted, readIds]);
  const categories = useMemo(
    () => CATEGORIES.filter((c) => c === "all" || sorted.some((item) => categoryOf(item.kind) === c)),
    [sorted],
  );
  const activeCategory = categories.includes(category) ? category : "all";
  const inCategory = useMemo(
    () => activeCategory === "all" ? sorted : sorted.filter((item) => categoryOf(item.kind) === activeCategory),
    [sorted, activeCategory],
  );
  const categoryUnread = useMemo(() => inCategory.filter(isUnread).length, [inCategory, readIds]);
  const visible = unreadOnly ? inCategory.filter(isUnread) : inCategory;

  const timeText = (seconds: number) => {
    if (!Number.isFinite(seconds) || seconds <= 0) return "";
    try {
      return new Date(seconds * 1000).toLocaleString(locale, {
        month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit",
      });
    } catch {
      return "";
    }
  };

  const markVisibleRead = () => {
    const base = unreadOnly ? visible : (activeCategory === "all" ? sorted : inCategory);
    const keys = base.filter(isUnread).map(messageKey);
    if (keys.length) onMarkRead(keys);
  };

  return (
    <Modal open={open} onClose={onClose} label={tr("hub.inboxTitle")} width={560}>
      <DialogHeader
        title={tr("hub.inboxTitle")}
        onClose={onClose}
        actions={(
          <Button
            type="button"
            variant="ghost"
            onClick={onRefresh}
            disabled={loading}
            aria-label={tr("common.refresh")}
            title={tr("common.refresh")}
            className="ios-icon-button ios-dialog-header-close"
          >
            <IRefresh size={16} className={loading ? "animate-spin" : ""} />
          </Button>
        )}
      />
      <div className="p-4 flex flex-col gap-3">
        {loggedIn && categories.length > 1 && (
          <div className="flex items-center gap-1.5 flex-wrap" role="group" aria-label={tr("hub.inboxTitle")}>
            {categories.map((c) => {
              const count = c === "all" ? unreadCount : sorted.filter((item) => categoryOf(item.kind) === c && isUnread(item)).length;
              return (
                <Button
                  key={c}
                  type="button"
                  variant={activeCategory === c ? "primary" : "secondary"}
                  aria-pressed={activeCategory === c}
                  onClick={() => setCategory(c)}
                  className="min-h-[30px] text-[12px] px-2.5"
                >
                  {categoryLabel(c)}{count > 0 ? ` · ${count}` : ""}
                </Button>
              );
            })}
          </div>
        )}

        <div className="flex items-center gap-2 flex-wrap">
          <Button
            type="button"
            variant={unreadOnly ? "primary" : "secondary"}
            aria-pressed={unreadOnly}
            onClick={() => setUnreadOnly((v) => !v)}
            className="min-h-[30px] text-[12px] px-2.5"
          >
            {tr("hub.inboxUnreadOnly", categoryUnread)}
          </Button>
          {loggedIn && categoryUnread > 0 && (
            <Button
              type="button"
              variant="ghost"
              onClick={markVisibleRead}
              className="min-h-[30px] text-[12px]"
            >
              {activeCategory === "all" ? tr("hub.inboxMarkAll") : tr("hub.inboxMarkCategory")}
            </Button>
          )}
        </div>

        {!loggedIn && (
          <Button type="button" variant="secondary" onClick={onLogin} className="text-[12px]">
            {tr("hub.inboxLoginRequired")}
          </Button>
        )}
        {error && <p role="alert" className="text-[12px] text-danger break-words">{tr("hub.inboxLoadFailed", error)}</p>}
        {loading && !items.length && <p className="text-[12px] text-mut py-4 text-center">{tr("hub.inboxLoading")}</p>}
        {!loading && !error && loggedIn && visible.length === 0 && (
          <p className="text-[12px] text-mut py-6 text-center">
            {unreadOnly ? tr("hub.inboxEmptyUnread") : tr("hub.inboxEmpty")}
          </p>
        )}

        {visible.length > 0 && (
          <ul className="flex flex-col gap-1.5 list-none p-0 m-0 max-h-[52vh] overflow-y-auto scroll-y">
            {visible.map((item) => (
              <li key={messageKey(item)}>
                <Button
                  type="button"
                  variant="secondary"
                  onClick={() => {
                    if (isUnread(item)) onMarkRead([messageKey(item)]);
                    onSelect(item);
                  }}
                  className="w-full text-left flex flex-col items-start gap-1 h-auto py-2.5 px-3"
                >
                  <span className="flex items-center gap-2 flex-wrap w-full">
                    {isUnread(item) && (
                      <span className="inline-block w-1.5 h-1.5 rounded-full bg-primary shrink-0" aria-label={tr("hub.inboxUnread")} />
                    )}
                    <span className="text-[11px] font-semibold text-primary">{kindLabel(item.kind)}</span>
                    <span className="text-[11px] text-mut ml-auto">{timeText(item.time)}</span>
                  </span>
                  <span className="text-[13px] font-semibold text-on">{item.title}</span>
                  {item.text && <span className="text-[12px] text-mut line-clamp-2">{item.text}</span>}
                </Button>
              </li>
            ))}
          </ul>
        )}
        {visible.length === 0 && !loggedIn && (
          <p className="text-[12px] text-mut py-4 text-center flex items-center justify-center gap-1.5">
            <IBell size={14} />
            {tr("hub.inboxEmpty")}
          </p>
        )}
      </div>
    </Modal>
  );
}
