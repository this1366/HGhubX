// 离线播放器：hls.js / 原生 <video> 直接读取本地 `/off` 资源, 完全不联网。
// 倍速复用首页「播放设置」速率栏与 readPlaybackRate/writePlaybackRate 状态链路; 另含全屏切换、记忆进度、逐层返回。
import { useCallback, useEffect, useRef, useState } from "react";
import { isAndroid, LOCAL } from "../../shared/api/api";
import { tr } from "../../shared/i18n";
import { registerOverlayBack } from "../../shared/lib/back";
import { setMobileImmersive } from "../../shared/lib/mobileOrientation";
import { readPlaybackRate, writePlaybackRate } from "../../shared/storage/storage";
import { Button } from "../../shared/ui/ios/controls";
import { PLAYBACK_RATES, formatPlaybackRate } from "../playback/playbackRates";
import { tracePlayback } from "../../shared/diagnostics/playbackDiagnostics";
import type { OfflineJob } from "./api";

const offUrl = (job: OfflineJob, file: string) =>
  `${LOCAL}/off?k=${encodeURIComponent(job.id)}&f=${encodeURIComponent(file)}`;

// 记忆播放进度: 按离线任务维度持久化秒数。
const posKey = (id: string) => `hghubz:offline:pos:${id}`;
const readPos = (id: string) => { try { return Number(localStorage.getItem(posKey(id))) || 0; } catch { return 0; } };
const writePos = (id: string, sec: number) => { try { localStorage.setItem(posKey(id), String(Math.max(0, Math.floor(sec)))); } catch { /* ignore */ } };
// 距片尾该秒数以内视为已看完, 恢复时安全归零。
const RESUME_TAIL_GUARD = 15;

export function OfflinePlayer({ job, onClose }: { job: OfflineJob | null; onClose: () => void }) {
  const vRef = useRef<HTMLVideoElement | null>(null);
  const jobRef = useRef(job); jobRef.current = job;
  const onCloseRef = useRef(onClose); onCloseRef.current = onClose;

  const [immersive, setImmersive] = useState(false);
  const [speedOpen, setSpeedOpen] = useState(false);
  // 与首页共享同一持久化倍速: Android 冷启动从存储恢复, 其余默认 1x。
  const [rate, setRate] = useState<number>(() => (isAndroid ? readPlaybackRate() : 1));

  const layerRef = useRef({ immersive: false, speedOpen: false });
  layerRef.current = { immersive, speedOpen };
  const rateRef = useRef(rate); rateRef.current = rate;

  const toggleImmersive = useCallback((next: boolean) => {
    setImmersive(next);
    try { setMobileImmersive(next); } catch { /* ignore */ }
  }, []);

  // 系统返回逐层退出: 倍速浮层 → 退出全屏 → 退出离线播放器(含先退画中画)。
  useEffect(() => {
    const removeBack = registerOverlayBack(() => {
      const l = layerRef.current;
      if (l.speedOpen) { setSpeedOpen(false); return true; }
      if (!jobRef.current || !jobRef.current.local_file) return false;
      if (l.immersive) { toggleImmersive(false); return true; }
      const v = vRef.current;
      if (v && document.pictureInPictureElement === v && typeof document.exitPictureInPicture === "function") {
        void document.exitPictureInPicture().catch(() => { /* noop */ });
      }
      onCloseRef.current();
      return true;
    });
    return removeBack;
  }, [toggleImmersive]);

  // 媒体加载 + 记忆进度恢复 + 定时/暂停/切后台/退出保存。
  useEffect(() => {
    if (!job || !job.local_file) return;
    const video = vRef.current;
    if (!video) return;
    const url = offUrl(job, job.local_file);
    const direct = /\.(mp4|m4v|mov|webm|mkv)$/i.test(job.local_file);
    let hls: { destroy: () => void } | null = null;
    let cancelled = false;
    let lastSave = 0;
    const savedPos = readPos(job.id);
    tracePlayback("offline.open", { title: job.title, file: job.local_file, direct, resume: savedPos });

    const onLoaded = () => {
      const d = video.duration || 0;
      if (savedPos > 0 && d > 0 && savedPos < d - RESUME_TAIL_GUARD) {
        try { video.currentTime = savedPos; } catch { /* ignore */ }
      }
      // 重进/换源/全屏后与共享倍速保持同步。
      video.playbackRate = rateRef.current;
      tracePlayback("offline.loaded", { dur: Math.round(video.duration || 0), resume: savedPos });
    };
    const saveNow = () => {
      const d = video.duration || 0;
      const t = video.currentTime || 0;
      if (d > 0 && d - t <= RESUME_TAIL_GUARD) writePos(job.id, 0);
      else if (t > 0) writePos(job.id, t);
    };
    const onTimeUpdate = () => {
      const now = Date.now();
      if (now - lastSave < 3000) return;
      lastSave = now;
      saveNow();
    };
    const onPause = () => { saveNow(); lastSave = Date.now(); tracePlayback("offline.pause", { t: Math.round(video.currentTime || 0) }); };
    const onEnded = () => { writePos(job.id, 0); tracePlayback("offline.ended", {}); };
    const onHide = () => { if (document.hidden) onPause(); };

    video.addEventListener("loadedmetadata", onLoaded);
    video.addEventListener("timeupdate", onTimeUpdate);
    video.addEventListener("pause", onPause);
    video.addEventListener("ended", onEnded);
    document.addEventListener("visibilitychange", onHide);

    if (direct) {
      video.src = url;
      void video.play().catch(() => { /* ignore */ });
    } else {
      import("hls.js")
        .then(({ default: Hls }) => {
          if (cancelled) return;
          if (Hls.isSupported()) {
            const inst = new Hls();
            inst.loadSource(url);
            inst.attachMedia(video);
            inst.on(Hls.Events.MANIFEST_PARSED, () => { onLoaded(); void video.play().catch(() => { /* ignore */ }); });
            hls = inst;
          } else if (video.canPlayType("application/vnd.apple.mpegurl")) {
            video.src = url;
            void video.play().catch(() => { /* ignore */ });
          }
        })
        .catch(() => { /* ignore */ });
    }
    return () => {
      cancelled = true;
      saveNow();
      tracePlayback("offline.close", { t: Math.round(video.currentTime || 0) });
      video.removeEventListener("loadedmetadata", onLoaded);
      video.removeEventListener("timeupdate", onTimeUpdate);
      video.removeEventListener("pause", onPause);
      video.removeEventListener("ended", onEnded);
      document.removeEventListener("visibilitychange", onHide);
      if (hls) hls.destroy();
      video.removeAttribute("src");
      video.load();
    };
  }, [job?.id, job?.local_file]);

  // 卸载确保退出沉浸, 不留系统栏隐藏态。
  useEffect(() => () => { try { setMobileImmersive(false); } catch { /* ignore */ } }, []);

  if (!job || !job.local_file) return null;

  const applyRate = (r: number) => {
    setRate(r);
    rateRef.current = r;
    const v = vRef.current;
    if (v) v.playbackRate = r;
    writePlaybackRate(r); // 与首页同一持久化链路
    tracePlayback("offline.rate", { rate: r });
    setSpeedOpen(false);
  };

  return (
    <div className="fixed inset-0 z-[100] bg-black flex flex-col" role="dialog" aria-label={job.title}>
      <div
        className="shrink-0 flex items-center gap-2 px-3 py-2 text-white"
        style={{
          paddingTop: "calc(max(var(--sat, 0px), env(safe-area-inset-top, 0px)) + 8px)",
          paddingBottom: immersive ? "8px" : undefined,
        }}
      >
        <button
          type="button"
          onClick={onClose}
          aria-label={tr("common.back")}
          className="w-9 h-9 rounded-full flex items-center justify-center bg-white/15 pressable"
        >
          ✕
        </button>
        <span className="flex-1 min-w-0 truncate text-[15px]">{job.title}</span>
        {job.quality_label ? <span className="text-[12px] opacity-70 shrink-0">{job.quality_label}</span> : null}
        <button
          type="button"
          onClick={() => setSpeedOpen((v) => !v)}
          aria-label={tr("feed.switchSpeedCurrentX", formatPlaybackRate(rate))}
          aria-pressed={speedOpen}
          className="min-h-9 px-2 rounded-full bg-white/15 text-[13px] tabular-nums pressable"
        >
          {formatPlaybackRate(rate)}
        </button>
        {/* 临时移除顶栏全屏按钮及其手动触发, 保留关闭/标题/倍速/记忆进度/安全区/返回键逐层 */}
      </div>
      <video ref={vRef} controls autoPlay playsInline className="flex-1 w-full bg-black" />

      {/* 倍速浮层: 复用首页播放设置速率栏(.playback-setting-rate-row / playback-rate-pills)与档位逻辑, 遮罩点击收起 */}
      {speedOpen && (
        <div className="absolute inset-0 z-10 bg-black/40" onClick={() => setSpeedOpen(false)} aria-hidden="true" />
      )}
      {speedOpen && (
        <div
          className="absolute right-3 bottom-6 z-20 max-w-[88vw] rounded-2xl bg-s3 text-on px-3 py-2.5 shadow-xl"
          role="dialog"
          aria-label={tr("feed.playbackSpeed")}
        >
          <div className="mb-1 text-[13px] text-mut">{tr("feed.playbackSpeed")}</div>
          <div className="playback-setting-row playback-setting-rate-row">
            <div className="playback-setting-rates scroll-x" role="group" aria-label={tr("feed.playbackSpeed")}>
              <div className="ios-segmented-items playback-rate-pills">
                {PLAYBACK_RATES.map((value) => {
                  const label = value === 1 && isAndroid ? "1.0" : formatPlaybackRate(value);
                  return (
                    <Button
                      key={value}
                      type="button"
                      className={`playback-rate-pill pressable${rate === value ? " is-active" : ""}`}
                      aria-pressed={rate === value}
                      aria-label={tr("feed.speedX", label)}
                      onClick={() => applyRate(value)}
                    >
                      {label}×
                    </Button>
                  );
                })}
              </div>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
