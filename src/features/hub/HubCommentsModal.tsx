import { useCallback, useEffect, useRef, useState, type FormEvent } from "react";
import { api } from "../../shared/api/api";
import type { HubCatalogItem, HubCommentItem } from "../../shared/api/types";
import { formatUserError } from "../../shared/api/errorFormat";
import { tr } from "../../shared/i18n";
import { Button, Input } from "../../shared/ui/ios/controls";
import { DialogHeader, Modal } from "../../shared/ui/ui";

/** 源广场评论弹窗：对齐官网 `GET/POST/DELETE /api/sources/{slug}/comments`。 */
export default function HubCommentsModal({
  open,
  onClose,
  item,
  loggedIn,
  currentAuthorId,
  onRequireLogin,
  onCommentCountChanged,
}: {
  open: boolean;
  onClose: () => void;
  item: HubCatalogItem | null;
  loggedIn: boolean;
  currentAuthorId: string;
  onRequireLogin: () => void;
  onCommentCountChanged: (slug: string, count: number) => void;
}) {
  const [comments, setComments] = useState<HubCommentItem[]>([]);
  const [page, setPage] = useState(1);
  const [totalPages, setTotalPages] = useState(1);
  const [total, setTotal] = useState(0);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const [draft, setDraft] = useState("");
  const [replyTo, setReplyTo] = useState<HubCommentItem | null>(null);
  const [sending, setSending] = useState(false);
  const [deletingId, setDeletingId] = useState<string | null>(null);

  const slug = item?.slug ?? "";
  const title = item?.name ?? "";
  const countChangedRef = useRef(onCommentCountChanged);
  countChangedRef.current = onCommentCountChanged;

  const load = useCallback(async (targetPage: number) => {
    if (!slug) return;
    setLoading(true);
    setError("");
    try {
      const res = await api.hubSourceComments(slug, targetPage, 20);
      setComments(res.items ?? []);
      setPage(res.page ?? targetPage);
      setTotalPages(Math.max(1, res.totalPages ?? 1));
      setTotal(res.total ?? res.items?.length ?? 0);
      countChangedRef.current(slug, res.total ?? res.items?.length ?? 0);
    } catch (err) {
      setError(formatUserError(err));
    } finally {
      setLoading(false);
    }
  }, [slug]);

  useEffect(() => {
    if (!open || !slug) return;
    setReplyTo(null);
    setDraft("");
    void load(1);
  }, [open, slug, load]);

  const submit = async (event?: FormEvent) => {
    event?.preventDefault();
    const content = draft.trim();
    if (!content || sending || !slug) return;
    if (!loggedIn) { onRequireLogin(); return; }
    setSending(true);
    setError("");
    try {
      const res = await api.hubSourceCommentCreate(slug, content, replyTo?.id);
      setDraft("");
      setReplyTo(null);
      if (typeof res.commentCount === "number") {
        onCommentCountChanged(slug, res.commentCount);
        setTotal(res.commentCount);
      }
      await load(1);
    } catch (err) {
      setError(formatUserError(err));
    } finally {
      setSending(false);
    }
  };

  const remove = async (commentId: string) => {
    if (!slug || deletingId) return;
    setDeletingId(commentId);
    setError("");
    try {
      const res = await api.hubSourceCommentDelete(slug, commentId);
      if (typeof res.commentCount === "number") {
        onCommentCountChanged(slug, res.commentCount);
        setTotal(res.commentCount);
      }
      await load(page);
    } catch (err) {
      setError(formatUserError(err));
    } finally {
      setDeletingId(null);
    }
  };

  return (
    <Modal open={open} onClose={onClose} label={tr("hub.commentsTitle", title)} width={560}>
      <DialogHeader title={tr("hub.commentsTitle", title)} onClose={onClose} />
      <div className="p-4 flex flex-col gap-3">
        {error && <p role="alert" className="text-[12px] text-danger break-words m-0">{error}</p>}
        {loading && comments.length === 0 ? (
          <p className="text-[12px] text-mut m-0">{tr("hub.commentsLoading")}</p>
        ) : comments.length === 0 ? (
          <p className="text-[12px] text-mut m-0">{tr("hub.commentsEmpty")}</p>
        ) : (
          <div className="flex flex-col gap-2 max-h-[50vh] overflow-y-auto scroll-y">
            {comments.map((comment) => {
              const mine = !!currentAuthorId && (comment.authorId || "").toLowerCase() === currentAuthorId.toLowerCase();
              return (
                <div key={comment.id} className="rounded-lg border border-[var(--ios-edge)] p-2.5 flex flex-col gap-1">
                  <div className="flex items-center gap-2 flex-wrap">
                    <strong className="text-[12px] text-on">{comment.authorNickname || tr("hub.commentsAnonymous")}</strong>
                    {comment.isSourceOwner && <span className="text-[10px] text-primary">{tr("hub.commentsOwner")}</span>}
                    {comment.isAdmin && <span className="text-[10px] text-primary">{tr("hub.commentsAdmin")}</span>}
                    {comment.replyTo?.nickname && (
                      <span className="text-[11px] text-mut">{tr("hub.commentsReplyTo", comment.replyTo.nickname)}</span>
                    )}
                    <span className="text-[11px] text-mut ml-auto">
                      {comment.createdAt ? new Date(comment.createdAt * 1000).toLocaleString() : ""}
                    </span>
                  </div>
                  <p className="text-[12px] text-on m-0 whitespace-pre-wrap break-words">{comment.content}</p>
                  <div className="flex items-center gap-2 justify-end">
                    {loggedIn && (
                      <Button
                        type="button"
                        variant="ghost"
                        onClick={() => setReplyTo(comment)}
                        className="min-h-[24px] text-[11px] px-2"
                      >
                        {tr("hub.commentsReply")}
                      </Button>
                    )}
                    {mine && (
                      <Button
                        type="button"
                        variant="ghost"
                        disabled={deletingId === comment.id}
                        onClick={() => void remove(comment.id)}
                        className="min-h-[24px] text-[11px] px-2 text-danger"
                      >
                        {tr("hub.commentsDelete")}
                      </Button>
                    )}
                  </div>
                </div>
              );
            })}
          </div>
        )}
        {totalPages > 1 && (
          <div className="flex items-center justify-between gap-2">
            <Button
              type="button"
              variant="secondary"
              disabled={loading || page <= 1}
              onClick={() => void load(page - 1)}
              className="min-h-[28px] text-[11px] px-2"
            >
              {tr("hub.commentsPrev")}
            </Button>
            <span className="text-[11px] text-mut">{tr("hub.commentsPage", page, totalPages, total)}</span>
            <Button
              type="button"
              variant="secondary"
              disabled={loading || page >= totalPages}
              onClick={() => void load(page + 1)}
              className="min-h-[28px] text-[11px] px-2"
            >
              {tr("hub.commentsNext")}
            </Button>
          </div>
        )}
        {replyTo && (
          <div className="flex items-center justify-between gap-2 text-[11px] text-mut">
            <span>{tr("hub.commentsReplying", replyTo.authorNickname || "")}</span>
            <Button type="button" variant="ghost" onClick={() => setReplyTo(null)} className="min-h-[24px] text-[11px] px-2">
              {tr("hub.clearTagFilter")}
            </Button>
          </div>
        )}
        <form onSubmit={(e) => void submit(e)} className="flex items-end gap-2">
          <Input
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
            onKeyDown={(e) => { if ((e.ctrlKey || e.metaKey) && e.key === "Enter") void submit(e); }}
            placeholder={tr("hub.commentsPlaceholder")}
            aria-label={tr("hub.commentsPlaceholder")}
            maxLength={500}
            className="flex-1 min-w-0 text-[13px]"
          />
          <Button type="submit" variant="primary" disabled={sending || !draft.trim()} className="min-h-[34px] text-[12px] px-3 shrink-0">
            {sending ? tr("hub.commentsSending") : tr("hub.commentsSend")}
          </Button>
        </form>
      </div>
    </Modal>
  );
}
