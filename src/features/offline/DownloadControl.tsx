// 离线下载入口：取当前剧集真实流地址 → 加入离线下载队列。支持全屏胶囊(chip)、竖屏侧栏(rail)与竖屏底栏(dock)三种形态。
import { useCallback, useState } from "react";
import { Button } from "../../shared/ui/ios/controls";
import { tr } from "../../shared/i18n";
import { showToast, type Toast } from "../../shared/model/store";
import { queueOneEpisode } from "./batch";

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
  /** chip=全屏顶栏圆形按钮（默认）；rail=竖屏右侧操作栏图标+文字；dock=竖屏底部控制栏，容器与全屏按钮同款。 */
  variant?: "chip" | "rail" | "dock";
  /** 外部禁用（如线路不可播放）。dock 形态按底栏约定显示为禁用态，而不是隐藏入口。 */
  disabled?: boolean;
};

const DownloadIcon = ({ size = 19 }: { size?: number }) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2}
    strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <path d="M12 3v11" />
    <path d="m7 10 5 5 5-5" />
    <path d="M5 21h14" />
  </svg>
);

export function DownloadControl({ vid, ep, kind, sourceId, title, cover, preferredQualityId, notify, variant = "chip", disabled = false }: Props) {
  const [busy, setBusy] = useState(false);
  const say = notify ?? ((msg: string, icon?: Toast["icon"]) => showToast(msg, icon));
  const blocked = busy || disabled;

  const onClick = useCallback(async () => {
    if (kind !== "video") {
      say(tr("offline.needVideo"), "info");
      return;
    }
    if (busy) return;
    setBusy(true);
    const r = await queueOneEpisode({ sourceId, vid, ep, title, cover, qualityId: preferredQualityId ?? null });
    setBusy(false);
    if (r === "ok") say(tr("offline.queued"), "ok");
    else if (r === "nostream") say(tr("offline.noStream"), "info");
    else if (r === "novideo") say(tr("offline.needVideo"), "info");
    else say(tr("offline.failed"), "info");
  }, [kind, vid, ep, sourceId, title, cover, preferredQualityId, busy, say]);

  if (variant === "rail") {
    return (
      <ButtonLikeRail busy={busy} onClick={onClick} />
    );
  }

  if (variant === "dock") {
    // 底栏形态直接复用全屏按钮的 `mobile-playback-fullscreen` 类，尺寸、圆角、底色、边框与触控高度同源。
    return (
      <Button
        type="button"
        onClick={onClick}
        disabled={blocked}
        aria-busy={busy}
        aria-label={tr("offline.download")}
        className={`mobile-playback-fullscreen ${blocked ? "opacity-40 cursor-not-allowed" : ""}`}
      >
        <DownloadIcon size={19} />
      </Button>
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

// 竖屏右侧操作栏样式（与点赞/收藏/评论项一致：需用 Button 才带 .ios-button 拿到 pointer-events:auto）。
function ButtonLikeRail({ busy, onClick }: { busy: boolean; onClick: () => void }) {
  return (
    <Button
      type="button"
      onClick={onClick}
      disabled={busy}
      aria-busy={busy}
      aria-label={tr("offline.download")}
      className="mobile-action-download flex flex-col items-center gap-1 pressable"
      style={{ opacity: busy ? 0.6 : 1 }}
    >
      <span className="hg-ink hg-ov-shadow"><DownloadIcon size={26} /></span>
    </Button>
  );
}
