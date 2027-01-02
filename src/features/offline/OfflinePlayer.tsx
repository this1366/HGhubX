// 离线播放器：用 hls.js / 原生 <video> 直接读取本地 `/off` 资源，完全不联网。
import { useEffect, useRef } from "react";
import { LOCAL } from "../../shared/api/api";
import { tr } from "../../shared/i18n";
import { Button } from "../../shared/ui/ios/controls";
import { IClose } from "../../shared/ui/icons";
import type { OfflineJob } from "./api";

const offUrl = (job: OfflineJob, file: string) =>
  `${LOCAL}/off?k=${encodeURIComponent(job.id)}&f=${encodeURIComponent(file)}`;

export function OfflinePlayer({ job, onClose }: { job: OfflineJob | null; onClose: () => void }) {
  const vRef = useRef<HTMLVideoElement | null>(null);

  useEffect(() => {
    if (!job || !job.local_file) return;
    const video = vRef.current;
    if (!video) return;
    const url = offUrl(job, job.local_file);
    const direct = /\.(mp4|m4v|mov|webm|mkv)$/i.test(job.local_file);
    let hls: { destroy: () => void } | null = null;
    let cancelled = false;

    if (direct) {
      video.src = url;
      void video.play().catch(() => {});
    } else {
      import("hls.js")
        .then(({ default: Hls }) => {
          if (cancelled) return;
          if (Hls.isSupported()) {
            const inst = new Hls();
            inst.loadSource(url);
            inst.attachMedia(video);
            inst.on(Hls.Events.MANIFEST_PARSED, () => void video.play().catch(() => {}));
            hls = inst;
          } else if (video.canPlayType("application/vnd.apple.mpegurl")) {
            video.src = url;
            void video.play().catch(() => {});
          }
        })
        .catch(() => {});
    }
    return () => {
      cancelled = true;
      if (hls) hls.destroy();
      video.removeAttribute("src");
      video.load();
    };
  }, [job?.id, job?.local_file]);

  if (!job || !job.local_file) return null;

  return (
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
      <video ref={vRef} controls autoPlay playsInline className="flex-1 w-full bg-black" />
    </div>
  );
}
