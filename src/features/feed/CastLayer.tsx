import { useEffect, useRef, useState, type PointerEvent as ReactPointerEvent, type RefObject } from "react";
import { Button } from "../../shared/ui/ios/controls";
import { fmtTime, logLine } from "../../shared/api/api";
import { tr } from "../../shared/i18n";
import { ICast, IClose, IList, IPauseF, IPlayF, IRefresh, IVol } from "../../shared/ui/icons";
import { openCastModal } from "../playback/dlna";
import { registerOverlayBack } from "../../shared/lib/back";
import {
  castToDevice, closeCastModal, consumeCastEnded, consumeCastStoppedByUser, recastUrl, sendCastCommand, startCastScan, stopCast,
  useDlnaCast, type CastSession,
} from "../playback/dlna";
import type { VideoHandle } from "../playback";

function IVolPlus({ size = 18 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor"
      strokeWidth={1.7} strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <path d="M4 9.5h3.2L12 5.5v13l-4.8-4H4z" />
      <path d="M16 9.5v6M13 12.5h6" />
    </svg>
  );
}

/** 旋转弧快退/快进图标：弧顶留缺口，箭头指向动作方向，中央数字与投屏步长联动。 */
function ISeekRot({ back, step, size = 20 }: { back: boolean; step: number; size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor"
      strokeWidth={1.7} strokeLinecap="round" strokeLinejoin="round" aria-hidden
      style={back ? undefined : { transform: "scaleX(-1)" }}>
      <path d="M13.5 6.5A6.5 6.5 0 1 0 7 13" />
      <path d="M13.5 3.2v3.6h-3.6" />
      <text x="12" y="16.7" fontSize="6.6" fontWeight="700" textAnchor="middle" fill="currentColor" stroke="none">{step}</text>
    </svg>
  );
}
const IBack20 = ({ size }: { size?: number }) => <ISeekRot back step={CAST_SEEK_STEP} size={size} />;
const IFwd20 = ({ size }: { size?: number }) => <ISeekRot back={false} step={CAST_SEEK_STEP} size={size} />;
function IPrevEp({ size = 20 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor"
      strokeWidth={1.7} strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <rect x="5" y="5.5" width="2.4" height="13" rx="1" fill="currentColor" stroke="none" />
      <path d="M18.5 6.4v11.2L9.6 12z" fill="currentColor" stroke="none" />
    </svg>
  );
}
function INextEp({ size = 20 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor"
      strokeWidth={1.7} strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <rect x="16.6" y="5.5" width="2.4" height="13" rx="1" fill="currentColor" stroke="none" />
      <path d="M5.5 6.4v11.2L14.4 12z" fill="currentColor" stroke="none" />
    </svg>
  );
}
/** 紧凑「切换设备」：电视屏 + 双向箭头。 */
function ISwitchDevice({ size = 17 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor"
      strokeWidth={1.7} strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <path d="M4 11V6.5a1.5 1.5 0 0 1 1.5-1.5h13A1.5 1.5 0 0 1 20 6.5V11" />
      <path d="M12 14.5v3M9 18.5h6" />
      <path d="M7.2 10.6h9.6M15.4 8.6l1.8 2-1.8 2M8.6 8.6l-1.8 2 1.8 2" />
    </svg>
  );
}

const fmtSec = (ms: number) => fmtTime(Math.max(0, Math.floor((Number.isFinite(ms) ? ms : 0) / 1000)));
/** 遥控快进/快退步长（秒）。 */
const CAST_SEEK_STEP = 20;
/** 遥控音量步长。 */
const CAST_VOLUME_STEP = 10;

/** 投屏层：设备列表弹窗 + 遥控态面板（暂停本地播放、拖拽进度、切集重推与播完连播）。 */
export default function CastLayer({
  videoRef, playUrl, title, toast, onRemoteEnded,
  episodes, curEp, onPickEp,
}: {
  videoRef: RefObject<VideoHandle | null>;
  playUrl: string;
  title: string;
  toast: (msg: string, icon?: "ok" | "heart" | "star" | "info", tag?: string) => void;
  onRemoteEnded?: () => void;
  episodes?: readonly { ep_num: number; name?: string }[];
  curEp?: number;
  onPickEp?: (ep: number) => void;
}) {
  const cast = useDlnaCast();
  const session = cast.session;
  const prevUrlRef = useRef(playUrl);
  const prevSessionRef = useRef<CastSession | null>(null);
  const barRef = useRef<HTMLDivElement>(null);
  const [dragPct, setDragPct] = useState<number | null>(null);
  const [epPickerOpen, setEpPickerOpen] = useState(false);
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
  const epList = episodes ?? [];
  const curIdx = epList.findIndex((e) => e.ep_num === curEp);
  const prevEpNum = curIdx > 0 ? epList[curIdx - 1]?.ep_num : undefined;
  const nextEpNum = curIdx >= 0 && curIdx < epList.length - 1 ? epList[curIdx + 1]?.ep_num : undefined;
  const hasPrevEp = prevEpNum !== undefined;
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
            <span className="hg-cast-head-actions">
              <Button className="hg-cast-btn hg-cast-tool" aria-label={tr("player.castSwitchDevice")} title={tr("player.castSwitchDevice")}
                onClick={() => { stopCast(); openCastModal(); }}>
                <ISwitchDevice size={17} />
              </Button>
              <Button className="hg-cast-btn hg-cast-tool" aria-label={tr("player.castStop")} title={tr("player.castStop")}
                onClick={() => stopCast()}>
                <IClose size={17} />
              </Button>
            </span>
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
          {/* 主控行（单排居中对称）：快退 - 上一集 - 播放/暂停 - 下一集 - 快进 */}
          <div className="hg-cast-actions hg-cast-main">
            <Button className="hg-cast-btn hg-cast-round" aria-label={tr("player.castBackward", CAST_SEEK_STEP)} title={tr("player.castBackward", CAST_SEEK_STEP)}
              onClick={() => sendCastCommand("seek", Math.max(0, positionMs - CAST_SEEK_STEP * 1000))}>
              <IBack20 size={20} />
            </Button>
            <Button className="hg-cast-btn hg-cast-round" aria-label={tr("player.castPrevEp")} title={tr("player.castPrevEp")}
              disabled={!hasPrevEp} onClick={() => { if (prevEpNum) onPickEp?.(prevEpNum); }}>
              <IPrevEp size={20} />
            </Button>
            <Button
              className="hg-cast-btn hg-cast-round hg-cast-play"
              aria-label={session.state === "playing" ? tr("common.pause") : tr("common.play")}
              onClick={() => sendCastCommand(session.state === "playing" ? "pause" : "play")}
            >
              {session.state === "playing" ? <IPauseF size={22} /> : <IPlayF size={22} />}
            </Button>
            <Button className="hg-cast-btn hg-cast-round" aria-label={tr("player.castNextEp")} title={tr("player.castNextEp")}
              disabled={!nextEpNum} onClick={() => { if (nextEpNum) onPickEp?.(nextEpNum); }}>
              <INextEp size={20} />
            </Button>
            <Button className="hg-cast-btn hg-cast-round" aria-label={tr("player.castForward", CAST_SEEK_STEP)} title={tr("player.castForward", CAST_SEEK_STEP)}
              onClick={() => sendCastCommand("seek", durationMs > 0
                ? Math.min(Math.max(0, durationMs - 1000), positionMs + CAST_SEEK_STEP * 1000)
                : positionMs + CAST_SEEK_STEP * 1000)}>
              <IFwd20 size={20} />
            </Button>
          </div>

          {/* 底部工具行：音量增减与选集，等高图标按钮居中 */}
          <div className="hg-cast-actions hg-cast-tools">
            <Button className="hg-cast-btn hg-cast-tool" aria-label={tr("player.castVolumeDown")} title={tr("player.castVolumeDown")}
              onClick={() => sendCastCommand("volume", undefined, Math.max(0, (session.volume ?? 50) - CAST_VOLUME_STEP))}>
              <IVol size={17} />
            </Button>
            <Button className="hg-cast-btn hg-cast-tool" aria-label={tr("player.castVolumeUp")} title={tr("player.castVolumeUp")}
              onClick={() => sendCastCommand("volume", undefined, Math.min(100, (session.volume ?? 50) + CAST_VOLUME_STEP))}>
              <IVolPlus size={17} />
            </Button>
            <Button className="hg-cast-btn hg-cast-tool" aria-label={tr("player.castEpisodes")} title={tr("player.castEpisodes")}
              disabled={!episodes?.length}
              onClick={() => { if (!episodes?.length) { toast(tr("player.castNoEpisodes"), "info", "cast"); return; } setEpPickerOpen(true); }}>
              <IList size={17} />
            </Button>
          </div>
        </div>
      )}

      {epPickerOpen && session && (
        <div className="hg-cast-modal" role="dialog" aria-modal="true" aria-label={tr("player.castEpisodes")}
          onPointerDown={(e) => e.stopPropagation()}
          onClick={(e) => { if (e.target === e.currentTarget) setEpPickerOpen(false); }}>
          <div className="hg-cast-sheet">
            <div className="hg-cast-sheet-head">
              <span className="hg-cast-sheet-title">{tr("player.castEpisodes")}</span>
              <Button className="hg-cast-sheet-close" aria-label={tr("common.close")} onClick={() => setEpPickerOpen(false)}>
                <IClose size={17} />
              </Button>
            </div>
            <div className="hg-cast-sheet-body scroll-y">
              <div className="hg-cast-ep-grid">
                {epList.map((ep) => (
                  <Button
                    key={ep.ep_num}
                    className={`hg-cast-ep ${ep.ep_num === curEp ? "is-current" : ""}`}
                    onClick={() => { setEpPickerOpen(false); onPickEp?.(ep.ep_num); }}
                  >
                    {ep.name?.trim() ? ep.name : tr("feed.ep", ep.ep_num).replace(/^ · /, "")}
                  </Button>
                ))}
              </div>
            </div>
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
