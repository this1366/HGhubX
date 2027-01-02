// 离线播放器：复用应用内置 Player（完整控制条/手势/锁屏，本地 `/off` 资源，完全断网可播）。
// 通过 portal 挂到 body，避免页面祖先的 transform 让 fixed 覆盖层失效。
import { createPortal } from "react-dom";
import { LOCAL } from "../../shared/api/api";
import { tr } from "../../shared/i18n";
import { Button } from "../../shared/ui/ios/controls";
import { IClose } from "../../shared/ui/icons";
import Player from "../playback/Player";
import type { OfflineJob } from "./api";

export function OfflinePlayer({ job, onClose }: { job: OfflineJob | null; onClose: () => void }) {
  if (!job || !job.local_file) return null;
  const url = `${LOCAL}/off?k=${encodeURIComponent(job.id)}&f=${encodeURIComponent(job.local_file)}`;
  return createPortal(
    <div className="fixed inset-0 z-[100] bg-black flex flex-col" role="dialog" aria-label={job.title}>
      <div className="shrink-0 flex items-center gap-2 px-3 py-2 text-white">
        <Button
          type="button"
          onClick={onClose}
          aria-label={tr("common.back")}
          className="h-11 w-11 rounded-full flex items-center justify-center bg-white/15 text-white pressable"
        >
          <IClose size={18} />
        </Button>
        <span className="flex-1 min-w-0 truncate text-[15px]">{job.title}</span>
        {job.quality_label ? <span className="text-[12px] opacity-70 shrink-0">{job.quality_label}</span> : null}
      </div>
      <div className="flex-1 min-h-0">
        <Player
          src={url}
          scopeKey={`offline:${job.id}`}
          autoPlay
          active
          controls
          className="h-full w-full"
          mediaMeta={{ title: job.title }}
        />
      </div>
    </div>,
    document.body,
  );
}
