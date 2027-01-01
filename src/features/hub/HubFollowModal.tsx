import { useMemo } from "react";
import type { HubCatalogItem } from "../../shared/api/types";
import { tr, useLocale } from "../../shared/i18n";
import { Button } from "../../shared/ui/ios/controls";
import { IHeartF, IRefresh } from "../../shared/ui/icons";
import { DialogHeader, Modal } from "../../shared/ui/ui";
import type { FollowedAuthor } from "./followAuthors";

/**
 * 关注动态：本地关注作者的源更新列表（数据来自当前目录快照，无服务端请求）。
 * 点击源进入详情；展开/刷新某作者行会把其最新更新标记为已读。
 * 折叠状态由父级持有：从详情返回后保持展开，完整退出源广场后才重置为默认折叠。
 */
export default function HubFollowModal({
  open,
  onClose,
  items,
  follows,
  expanded,
  onToggleAuthor,
  onUnfollow,
  onMarkSeen,
  onOpenSource,
  statusOf,
}: {
  open: boolean;
  onClose: () => void;
  items: HubCatalogItem[];
  follows: FollowedAuthor[];
  expanded: Set<string>;
  onToggleAuthor: (authorId: string) => void;
  onUnfollow: (authorId: string, nickname: string) => void;
  onMarkSeen: (authorId: string, maxUpdatedAt: number) => void;
  onOpenSource: (slug: string) => void;
  /** 与源广场列表同口径的本地安装/解锁状态，用于标记未解锁与可更新。 */
  statusOf: (item: HubCatalogItem) => "updatable" | "installed" | "unlocked" | "locked" | null;
}) {
  const locale = useLocale();

  const toggleAuthor = (authorId: string) => onToggleAuthor(authorId);

  const groups = useMemo(() => {
    return follows.map((author) => {
      const needle = author.authorId.toLowerCase();
      const sources = items
        .filter((item) => (item.authorId || "").toLowerCase() === needle)
        .sort((a, b) => {
          // 未解锁源排在最前，组内仍按更新日期倒序。
          const aLocked = statusOf(a) === "locked" ? 0 : 1;
          const bLocked = statusOf(b) === "locked" ? 0 : 1;
          if (aLocked !== bLocked) return aLocked - bLocked;
          return (b.updatedAt ?? 0) - (a.updatedAt ?? 0);
        });
      const maxUpdatedAt = sources.reduce((max, item) => Math.max(max, item.updatedAt ?? 0), 0);
      const newCount = sources.filter((item) => (item.updatedAt ?? 0) > author.lastSeenUpdatedAt).length;
      const attentionCount = sources.filter((item) => {
        const status = statusOf(item);
        return status === "locked" || status === "updatable";
      }).length;
      return { author, sources, maxUpdatedAt, newCount, attentionCount };
    });
  }, [follows, items, statusOf]);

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

  const totalSources = groups.reduce((sum, group) => sum + group.sources.length, 0);
  const title = (
    <span className="inline-flex items-center gap-1.5">
      {tr("hub.followTitle")}
      <IHeartF size={14} />
      <span>{totalSources}</span>
    </span>
  );

  const openAuthor = (authorId: string, maxUpdatedAt: number) => onMarkSeen(authorId, maxUpdatedAt);

  return (
    <Modal open={open} onClose={onClose} label={tr("hub.followTitle")} width={520}>
      <DialogHeader
        title={title}
        onClose={onClose}
      />
      <div className="p-4 flex flex-col gap-3 overflow-y-auto scroll-y">
        {follows.length === 0 ? (
          <p className="text-[12px] text-mut m-0">{tr("hub.followEmpty")}</p>
        ) : (
          groups.map(({ author, sources, maxUpdatedAt, newCount, attentionCount }) => {
            const isOpen = expanded.has(author.authorId);
            return (
              <div key={author.authorId} className="flex flex-col gap-1.5 rounded-lg border border-[var(--ios-edge)] p-3">
                <div className="flex items-center gap-2 flex-wrap">
                  <button
                    type="button"
                    onClick={() => toggleAuthor(author.authorId)}
                    aria-expanded={isOpen}
                    className="flex items-center gap-1.5 flex-1 min-w-0 text-left bg-transparent border-0 p-0 cursor-pointer"
                  >
                    <span className="text-[10px] text-mut w-3 shrink-0" aria-hidden="true">{isOpen ? "▾" : "▸"}</span>
                    <strong className={`text-[13px] truncate ${attentionCount > 0 ? "text-danger" : "text-on"}`}>{author.nickname || author.authorId}</strong>
                    {sources.length > 0 && (
                      <span className="text-[11px] text-mut shrink-0">{tr("hub.followSourceCount", sources.length)}</span>
                    )}
                  </button>
                  {newCount > 0 && (
                    <Button
                      type="button"
                      variant="secondary"
                      onClick={() => openAuthor(author.authorId, maxUpdatedAt)}
                      className="min-h-[26px] text-[11px] px-2 text-primary"
                      title={tr("hub.followMarkSeen")}
                    >
                      <IRefresh size={12} />
                      {tr("hub.followNewCount", newCount)}
                    </Button>
                  )}
                  <Button
                    type="button"
                    variant="ghost"
                    onClick={() => onUnfollow(author.authorId, author.nickname || author.authorId)}
                    className="min-h-[26px] text-[11px] px-2 text-mut"
                  >
                    {tr("hub.unfollow")}
                  </Button>
                </div>
                {isOpen && (
                  sources.length === 0 ? (
                    <p className="text-[11px] text-mut m-0">{tr("hub.followAuthorNoSources")}</p>
                  ) : (
                    <div className="flex flex-col gap-1">
                      {sources.map((item) => {
                        const isNew = (item.updatedAt ?? 0) > author.lastSeenUpdatedAt;
                        const status = statusOf(item);
                        const attention = status === "locked" ? tr("hub.statusLocked")
                          : status === "updatable" ? tr("hub.statusUpdatable")
                            : "";
                        return (
                          <Button
                            key={item.slug}
                            type="button"
                            variant="ghost"
                            onClick={() => { openAuthor(author.authorId, maxUpdatedAt); onOpenSource(item.slug); }}
                            className="min-h-[30px] text-left flex items-center gap-2 flex-wrap px-1 py-1 h-auto"
                          >
                            <span className={`text-[12px] font-medium ${attention ? "text-danger" : "text-on"}`}>{item.name}</span>
                            <span className={`text-[11px] ${attention ? "text-danger" : "text-mut"}`}>{tr("hub.version", item.version)}</span>
                            {isNew && <span className="text-[10px] font-semibold text-primary">{tr("hub.followNew")}</span>}
                            {attention ? (
                              <span className="text-[11px] font-semibold text-danger ml-auto">{attention}</span>
                            ) : (
                              <span className="text-[11px] text-mut ml-auto">{timeText(item.updatedAt)}</span>
                            )}
                          </Button>
                        );
                      })}
                    </div>
                  )
                )}
              </div>
            );
          })
        )}
      </div>
    </Modal>
  );
}
