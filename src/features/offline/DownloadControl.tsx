// 播放页“下载/离线缓存”入口：取当前剧集真实流地址 → 加入离线下载队列。
import { useCallback, useState } from "react";
import { api } from "../../shared/api/api";
import { tr } from "../../shared/i18n";
import type { Toast } from "../../shared/model/store";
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
  notify: (msg: string, icon?: Toast["icon"]) => void;
};

const DownloadIcon = () => (
  <svg width={19} height={19} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2}
    strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <path d="M12 3v11" />
    <path d="m7 10 5 5 5-5" />
    <path d="M5 21h14" />
  </svg>
);

export function DownloadControl({ vid, ep, kind, sourceId, title, cover, preferredQualityId, notify }: Props) {
  const [busy, setBusy] = useState(false);

  const onClick = useCallback(async () => {
    if (kind !== "video" || vid <= 0 || !sourceId) {
      notify(tr("offline.needVideo"), "info");
      return;
    }
    if (busy) return;
    setBusy(true);
    try {
      const info = await api.play(vid, ep);
      const built = buildStreamSpec(info, preferredQualityId);
      if (!built) {
        notify(tr("offline.noStream"), "info");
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
      notify(tr("offline.queued"), "ok");
    } catch (e) {
      notify(String((e as Error)?.message ?? e), "info");
    } finally {
      setBusy(false);
    }
  }, [kind, vid, ep, sourceId, title, cover, preferredQualityId, busy, notify]);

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
