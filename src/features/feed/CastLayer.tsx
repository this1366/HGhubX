import { useEffect, useRef, useState, type PointerEvent as ReactPointerEvent, type RefObject } from "react";
import { Button } from "../../shared/ui/ios/controls";
import { fmtTime, logLine } from "../../shared/api/api";
import { tr } from "../../shared/i18n";
import { ICast, IClose, IPauseF, IPlayF, IRefresh } from "../../shared/ui/icons";
import { registerOverlayBack } from "../../shared/lib/back";
import {
  castToDevice, closeCastModal, consumeCastEnded, consumeCastStoppedByUser, recastUrl, sendCastCommand, startCastScan, stopCast,
  useDlnaCast, type CastSession,
} from "../playback/dlna";
import type { VideoHandle } from "../playback";

const fmtSec = (ms: number) => fmtTime(Math.max(0, Math.floor((Number.isFinite(ms) ? ms : 0) / 1000)));

/** 投屏层：设备列表弹窗 + 遥控态面板（暂停本地播放、拖拽进度、切集重推与播完连播）。 */
export default function CastLayer({
  videoRef, playUrl, title, toast, onRemoteEnded,
}: {
  videoRef: RefObject<VideoHandle | null>;
  playUrl: string;
  title: string;
  toast: (msg: string, icon?: "ok" | "heart" | "star" | "info", tag?: string) => void;
  onRemoteEnded?: () => void;
}) {
  const cast = useDlnaCast();
  const session = cast.session;
  const prevUrlRef = useRef(playUrl);
  const prevSessionRef = useRef<CastSession | null>(null);
  const barRef = useRef<HTMLDivElement>(null);
  const [dragPct, setDragPct] = useState<number | null>(null);
  const draggingRef = useRef(false);

  // 投屏生效期间暂停本地输出，音频与画面交给电视端。
  useEffect(() => {
    if (!session) return;
    try { videoRef.current?.pause("dlna_cast"); } catch { /* 本地元素不可用时忽略 */ }
  }, [session?.sessionId, session, videoRef, playUrl]);

  // 切集 / 手动换源后向当前设备重推新地址。
  useEffect(() => {
    if (prevUrlRef.current === playUrl) return;
    prevUrlRef.current = playUrl;
    if (session && playUrl && !recastUrl(playUrl, title)) toast(tr("player.castFailed"), "info", "cast");
  }, [playUrl, session, title, toast]);

  // 会话结束分流：用户主动停止 → 静默；连接期失败 → 投屏失败；自然播完 → 连播钩子；其余 → 电视端中断提示。
  useEffect(() => {
    const prev = prevSessionRef.current;
    prevSessionRef.current = session;
    if (!prev || session) return;
    if (consumeCastStoppedByUser()) return;
    if (prev.state === "connecting") toast(tr("player.castFailed"), "info", "cast");
    else if (consumeCastEnded()) onRemoteEnded?.();
    else if (prev.state === "playing" || prev.state === "paused") toast(tr("player.castDisconnected"), "info", "cast");
  }, [session, toast, onRemoteEnded]);

  useEffect(() => {
    if (!cast.modalOpen) return undefined;
    const removeBack = registerOverlayBack(() => { closeCastModal(); return true; });
    return removeBack;
  }, [cast.modalOpen]);

  if (!session && !cast.modalOpen) return null;
  // 设备 GetPositionInfo 的 TrackDuration 常返回 00:00:00（廉价投屏器通病），
  // 若直接用它做分母，进度条既拉不动也发不出 Seek。用本地 <video> 时长兜底。
  const deviceDurationMs = session?.durationMs ?? 0;
  const localDurationMs = (() => {
    try {
      const el = videoRef.current?.el();
      const d = el && Number.isFinite(el.duration) ? el.duration * 1000 : 0;
      return d > 0 ? d : 0;
    } catch { return 0; }
  })();
  const durationMs = deviceDurationMs > 0 ? deviceDurationMs : localDurationMs;
  const positionMs = session?.positionMs ?? 0;
  const shownPct = dragPct ?? (durationMs > 0 ? Math.min(1, Math.max(0, positionMs / durationMs)) : 0);
  const pctFromEvent = (e: ReactPointerEvent<HTMLDivElement>) => {
    const rect = barRef.current?.getBoundingClientRect();
    if (!rect || rect.width <= 0) return null;
    return Math.min(1, Math.max(0, (e.clientX - rect.left) / rect.width));
  };

  return (
    <>
      {session && (
        <div className="hg-cast-remote" role="group" aria-label={tr("player.castTo", session.deviceName)}>
          <div className="hg-cast-remote-head">
            <span className="hg-cast-remote-icon"><ICast size={20} /></span>
            <span className="hg-cast-remote-title">{tr("player.castTo", session.deviceName)}</span>
          </div>
          {session.state === "connecting" && <div className="hg-cast-remote-hint">{tr("player.castConnecting")}</div>}
          <div
            ref={barRef}
            className="hg-cast-bar"
            onPointerDown={(e) => {
              e.preventDefault();
              draggingRef.current = true;
              barRef.current?.setPointerCapture?.(e.pointerId);
              const pct = pctFromEvent(e);
              if (pct !== null) setDragPct(pct);
            }}
            onPointerMove={(e) => {
              if (!draggingRef.current) return;
              const pct = pctFromEvent(e);
              if (pct !== null) setDragPct(pct);
            }}
            onPointerUp={(e) => {
              if (!draggingRef.current) return;
              draggingRef.current = false;
              const pct = pctFromEvent(e);
              setDragPct(null);
              if (pct !== null) {
                if (durationMs > 0) sendCastCommand("seek", pct * durationMs);
                // 时长未知：设备侧无法按百分比换算，保持现状但不再静默。
                else void logLine(`dlna.seek skip reason=no-duration pct=${Math.round(pct * 100)}`);
              }
            }}
            onPointerCancel={() => { draggingRef.current = false; setDragPct(null); }}
          >
            <div className="hg-cast-track"><div className="hg-cast-fill" style={{ width: `${shownPct * 100}%` }} /></div>
            <div className="hg-cast-time">{fmtSec(dragPct !== null ? dragPct * durationMs : positionMs)} / {fmtSec(durationMs)}</div>
          </div>
          <div className="hg-cast-actions">
            <Button
              className="hg-cast-btn"
              aria-label={session.state === "playing" ? tr("common.pause") : tr("common.play")}
              onClick={() => sendCastCommand(session.state === "playing" ? "pause" : "play")}
            >
              {session.state === "playing" ? <IPauseF size={18} /> : <IPlayF size={18} />}
            </Button>
            <Button className="hg-cast-btn hg-cast-stop" onClick={() => stopCast()}>{tr("player.castStop")}</Button>
          </div>
        </div>
      )}

      {cast.modalOpen && (
        <div className="hg-cast-modal" role="dialog" aria-modal="true" aria-label={tr("player.castDevices")}
          onPointerDown={(e) => e.stopPropagation()}
          onClick={(e) => { if (e.target === e.currentTarget) closeCastModal(); }}>
          <div className="hg-cast-sheet">
            <div className="hg-cast-sheet-head">
              <span className="hg-cast-sheet-title">{tr("player.castDevices")}</span>
              <Button className="hg-cast-sheet-close" aria-label={tr("common.close")} onClick={closeCastModal}>
                <IClose size={17} />
              </Button>
            </div>
            <div className="hg-cast-sheet-body scroll-y">
              {cast.scanning && cast.devices.length === 0 && <div className="hg-cast-empty">{tr("player.castSearching")}</div>}
              {!cast.scanning && cast.devices.length === 0 && <div className="hg-cast-empty">{tr("player.castNone")}</div>}
              {cast.devices.map((device) => (
                <Button
                  key={device.id}
                  className="hg-cast-device"
                  disabled={!playUrl}
                  onClick={() => {
                    if (castToDevice(device, playUrl, title)) return;
                    toast(tr("player.castFailed"), "info", "cast");
                  }}
                >
                  <span className="hg-cast-device-icon"><ICast size={17} /></span>
                  <span className="hg-cast-device-name">{device.name}</span>
                  {session?.deviceId === device.id && session.state !== "stopped" && (
                    <span className="hg-cast-device-badge">{session.state === "connecting" ? tr("player.castConnecting") : tr("player.cast")}</span>
                  )}
                </Button>
              ))}
            </div>
            <div className="hg-cast-sheet-foot">
              <Button className="hg-cast-btn hg-cast-refresh" onClick={startCastScan} disabled={cast.scanning}>
                <IRefresh size={15} strokeWidth={1.7} />
                <span>{tr("player.castRefresh")}</span>
              </Button>
            </div>
          </div>
        </div>
      )}
    </>
  );
}
