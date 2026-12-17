// 离线下载入口：取当前剧集真实流地址 → 加入离线下载队列。支持全屏胶囊(chip)与竖屏侧栏(rail)两种形态。
import { useCallback, useState } from "react";
import { api } from "../../shared/api/api";
import { tr } from "../../shared/i18n";
import { showToast, type Toast } from "../../shared/model/store";
import { buildStreamSpec, enqueueOffline } from "./api";

type Props = {
  vid: number;
  ep: number;
  kind: "video" | "post";
  sourceId: string;
  title: string;
  cover: string;
  /** 用户当前选择的画质 id；缺省时后端取最高画质。 */
  preferredQualityId?: string | null;
  notify?: (msg: string, icon?: Toast["icon"]) => void;
  /** chip=全屏顶栏圆形按钮（默认）；rail=竖屏右侧操作栏图标+文字。 */
  variant?: "chip" | "rail";
};

const DownloadIcon = ({ size = 19 }: { size?: number }) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2}
    strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <path d="M12 3v11" />
    <path d="m7 10 5 5 5-5" />
    <path d="M5 21h14" />
  </svg>
);

export function DownloadControl({ vid, ep, kind, sourceId, title, cover, preferredQualityId, notify, variant = "chip" }: Props) {
  const [busy, setBusy] = useState(false);
  const say = notify ?? ((msg: string, icon?: Toast["icon"]) => showToast(msg, icon));

  const onClick = useCallback(async () => {
    if (kind !== "video" || vid <= 0 || !sourceId) {
      say(tr("offline.needVideo"), "info");
      return;
    }
    if (busy) return;
    setBusy(true);
    try {
      const info = await api.play(vid, ep);
      const built = buildStreamSpec(info, preferredQualityId);
      if (!built) {
        say(tr("offline.noStream"), "info");
        return;
      }
      await enqueueOffline({
        id: "",
        source_id: sourceId,
        vid: String(vid),
        ep,
        title: title || "",
        cover: cover || "",
        quality_label: built.qualityLabel,
        stream: built.stream,
      });
      say(tr("offline.queued"), "ok");
    } catch (e) {
      say(String((e as Error)?.message ?? e), "info");
    } finally {
      setBusy(false);
    }
  }, [kind, vid, ep, sourceId, title, cover, preferredQualityId, busy, say]);

  if (variant === "rail") {
    return (
      <ButtonLikeRail busy={busy} onClick={onClick} />
    );
  }

  return (
    <button
      type="button"
      onClick={onClick}
      disabled={busy}
      aria-label={tr("offline.download")}
      className="mobile-fs-btn hg-chip shrink-0 w-9 h-9 rounded-full flex items-center justify-center pressable"
      style={{ opacity: busy ? 0.45 : 1 }}
    >
      <DownloadIcon />
    </button>
  );
}

// 竖屏右侧操作栏样式（与点赞/收藏/评论项一致的竖排 icon+文字）。
function ButtonLikeRail({ busy, onClick }: { busy: boolean; onClick: () => void }) {
  return (
    <button
      type="button"
      onClick={onClick}
      disabled={busy}
      aria-busy={busy}
      aria-label={tr("offline.download")}
      className="mobile-action-download flex flex-col items-center gap-1 pressable"
      style={{ opacity: busy ? 0.6 : 1 }}
    >
      <span className="hg-ink hg-ov-shadow"><DownloadIcon size={26} /></span>
      <span className="text-[12px] text-white/95 hg-ov-shadow-strong">{tr("offline.download")}</span>
    </button>
  );
}
