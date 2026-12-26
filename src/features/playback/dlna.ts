import { useSyncExternalStore } from "react";
import { logLine } from "../../shared/api/api";
import type { PlayHeaders } from "../../shared/api/types";

/**
 * Android 原生 DLNA / UPnP 投屏前端桥。
 *
 * 所有 `window.__HG_ANDROID__` 方法一律以桥接对象为接收者直调（禁止解构脱敏函数引用，
 * 避免 Gin JavaBridge 抛 `TypeError: Illegal invocation`），且仅在调用成功后提交本地状态；
 * 原生状态经 `hg:dlna` CustomEvent 回传，投屏进度由原生 `GetPositionInfo` 轮询驱动。
 */

type AndroidDlnaBridge = {
  dlnaScan?: (payloadJson: string) => void;
  dlnaStopScan?: () => void;
  dlnaCast?: (payloadJson: string) => string;
  dlnaCommand?: (payloadJson: string) => void;
  dlnaRelease?: (payloadJson: string) => void;
  dlnaStatusJson?: (payloadJson: string) => string;
  dlnaDevicesJson?: () => string;
};

type DlnaWindow = Window & { __HG_ANDROID__?: AndroidDlnaBridge };

export type CastDevice = { id: string; name: string };

export type CastSession = {
  sessionId: number;
  deviceId: string;
  deviceName: string;
  state: "connecting" | "playing" | "paused" | "stopped";
  positionMs: number;
  durationMs: number;
  volume?: number;
};

export type DlnaSnapshot = {
  version: number;
  scanning: boolean;
  devices: CastDevice[];
  session: CastSession | null;
  modalOpen: boolean;
};

const listeners = new Set<() => void>();
let version = 0;
let scanning = false;
let devices: CastDevice[] = [];
let deviceIds = new Set<string>();
let session: CastSession | null = null;
let modalOpen = false;
let snapshot: DlnaSnapshot | null = null;
let scanFallback: ReturnType<typeof setTimeout> | null = null;
let eventsBound = false;
let endedPending = false;
let userStoppedPending = false;

function notify() {
  ++version;
  snapshot = null;
  for (const listener of listeners) listener();
}

function getSnapshot(): DlnaSnapshot {
  if (!snapshot) snapshot = { version, scanning, devices, session, modalOpen };
  return snapshot;
}

function bridge(): AndroidDlnaBridge | undefined {
  if (typeof window === "undefined") return undefined;
  return (window as DlnaWindow).__HG_ANDROID__;
}

/** 仅 Android 标准版原生壳提供 DLNA 实现（iOS/HarmonyOS/桌面无对应原生投屏服务），能力探测后隐藏入口。 */
export function isDlnaCastSupported(): boolean {
  const b = bridge();
  return Boolean(b && typeof b.dlnaCast === "function" && typeof b.dlnaScan === "function");
}

function bindEvents() {
  if (eventsBound || typeof window === "undefined") return;
  eventsBound = true;
  window.addEventListener("hg:dlna", (event) => {
    const detail = (event as CustomEvent).detail as Record<string, unknown> | undefined;
    const type = detail?.type;
    if (type === "log") {
      const msg = String(detail?.msg ?? "");
      if (msg.startsWith("dlna.")) void logLine(msg.slice(0, 480));
    } else if (type === "device") {
      const id = String(detail?.id ?? "");
      const name = String(detail?.name ?? "DLNA");
      if (!id || deviceIds.has(id)) return;
      deviceIds.add(id);
      devices = [...devices, { id, name }];
      notify();
      void logLine(`dlna.ui_emit evt=device count=${devices.length} observers=${listeners.size} modal=${modalOpen ? 1 : 0}`);
    } else if (type === "scan-started") {
      scanning = true;
      devices = [];
      deviceIds = new Set();
      notify();
    } else if (type === "scan-done" || type === "scan-error") {
      if (!scanning) return;
      scanning = false;
      if (scanFallback) {
        clearTimeout(scanFallback);
        scanFallback = null;
      }
      notify();
      void logLine(`dlna.ui_emit evt=${type} count=${devices.length} observers=${listeners.size} modal=${modalOpen ? 1 : 0}`);
    } else if (type === "device-error") {
      void logLine(`dlna.ui_emit evt=device-error id=${String(detail?.hash ?? "")} observers=${listeners.size}`);
    } else if (type === "cast-result") {
      const sessionId = Number(detail?.sessionId ?? 0);
      if (detail?.ok !== true) {
        if (session?.sessionId === sessionId || session === null) {
          session = null;
          notify();
        }
        return;
      }
      if (!session || session.sessionId !== sessionId) return;
      session = { ...session, state: session.state === "connecting" ? "playing" : session.state, deviceName: String(detail?.deviceName ?? session.deviceName) };
      notify();
    } else if (type === "status") {
      const sessionId = Number(detail?.sessionId ?? 0);
      if (!session || session.sessionId !== sessionId) return;
      const rawState = String(detail?.state ?? "");
      const state: CastSession["state"] = rawState === "PLAYING" ? "playing"
        : rawState === "PAUSED_PLAYING" || rawState === "PAUSED_STOPPED" ? "paused"
          : rawState === "STOPPED" || rawState === "NO_MEDIA_PRESENT" ? "stopped" : session.state;
      const positionMs = Number(detail?.positionMs ?? session.positionMs);
      const durationMs = Number(detail?.durationMs ?? session.durationMs);
      if (state === session.state && positionMs === session.positionMs && durationMs === session.durationMs) return;
      // 播完判定：正在播时电视端进入 stopped 且进度逼近时长 → 记一次自然结束供连播消费。
      if (state === "stopped" && session.state !== "stopped"
        && session.durationMs > 0 && session.positionMs >= session.durationMs - 6_000) {
        endedPending = true;
      }
      const vol = Number(detail?.volume);
      session = { ...session, state, positionMs: Number.isFinite(positionMs) ? positionMs : session.positionMs, durationMs: Number.isFinite(durationMs) && durationMs > 0 ? durationMs : session.durationMs, ...(Number.isFinite(vol) ? { volume: vol } : {}) };
      notify();
    } else if (type === "cast-stopped") {
      const sessionId = Number(detail?.sessionId ?? 0);
      if (!session || session.sessionId !== sessionId) return;
      session = null;
      notify();
    }
  });
}

/** url → 防盗链头缓存（api.play 响应可达；投屏代理转发时按精确 URL 取用）。 */
const headerCache = new Map<string, PlayHeaders>();
export function rememberPlayHeaders(url: string, headers?: PlayHeaders): void {
  if (!url || !headers) return;
  const clean: PlayHeaders = {};
  if (headers.Referer) clean.Referer = headers.Referer;
  if (headers["User-Agent"]) clean["User-Agent"] = headers["User-Agent"];
  if (headers.Origin) clean.Origin = headers.Origin;
  if (!clean.Referer && !clean["User-Agent"] && !clean.Origin) return;
  if (headerCache.size >= 32 && !headerCache.has(url)) headerCache.delete(headerCache.keys().next().value as string);
  headerCache.set(url, clean);
}

export function playHeadersFor(url: string): PlayHeaders | undefined {
  return headerCache.get(url);
}

export function startCastScan(): void {
  const b = bridge();
  if (!b || typeof b.dlnaScan !== "function") return;
  try {
    b.dlnaScan("{}");
    scanning = true;
    devices = [];
    deviceIds = new Set();
    if (scanFallback) clearTimeout(scanFallback);
    scanFallback = setTimeout(() => {
      scanFallback = null;
      if (scanning) {
        scanning = false;
        notify();
      }
    }, 20_000);
    notify();
  } catch {
    /* 桥接不可用时保持未扫描态 */
  }
}

export function castDeviceSession(): CastSession | null {
  return session;
}

/** 一次性消费「电视端播完」信号（供连播钩子使用）。 */
export function consumeCastEnded(): boolean {
  if (!endedPending) return false;
  endedPending = false;
  return true;
}

/** 一次性消费「用户主动停止」信号（抑制断开会话提示）。 */
export function consumeCastStoppedByUser(): boolean {
  if (!userStoppedPending) return false;
  userStoppedPending = false;
  return true;
}

/** 同步 JNI 调用立即返回 {ok,sessionId}；SOAP 结果经 cast-result 事件收敛。 */
export function castToDevice(device: CastDevice, url: string, title: string): boolean {
  const b = bridge();
  if (!b || typeof b.dlnaCast !== "function" || !url) return false;
  let result: string | null = null;
  try {
    result = b.dlnaCast(JSON.stringify({
      deviceId: device.id,
      url,
      title: title.slice(0, 120),
      headers: playHeadersFor(url) ?? {},
    }));
  } catch {
    return false;
  }
  let parsed: { ok?: boolean; sessionId?: number } = {};
  try {
    parsed = JSON.parse(result || "{}");
  } catch {
    parsed = {};
  }
  if (parsed.ok !== true || !Number.isFinite(parsed.sessionId ?? NaN)) return false;
  bindEvents();
  session = {
    sessionId: parsed.sessionId as number,
    deviceId: device.id,
    deviceName: device.name,
    state: "connecting",
    positionMs: 0,
    durationMs: 0,
  };
  modalOpen = false;
  notify();
  return true;
}

/** 切集/连播：向当前设备重推新地址。 */
export function recastUrl(url: string, title: string): boolean {
  const current = session;
  const b = bridge();
  if (!current || !b || typeof b.dlnaCast !== "function" || !url) return false;
  let parsed: { ok?: boolean; sessionId?: number } = {};
  try {
    parsed = JSON.parse(b.dlnaCast(JSON.stringify({
      deviceId: current.deviceId,
      url,
      title: title.slice(0, 120),
      headers: playHeadersFor(url) ?? {},
    })) || "{}");
  } catch {
    return false;
  }
  if (parsed.ok !== true || !Number.isFinite(parsed.sessionId ?? NaN)) return false;
  session = { sessionId: parsed.sessionId as number, deviceId: current.deviceId, deviceName: current.deviceName, state: "connecting", positionMs: 0, durationMs: 0 };
  notify();
  return true;
}

export function sendCastCommand(
  op: "play" | "pause" | "seek" | "stop" | "volume",
  positionMs?: number,
  volume?: number,
): void {
  const current = session;
  const b = bridge();
  if (!current || !b || typeof b.dlnaCommand !== "function") return;
  try {
    const payload = op === "seek"
      ? { sessionId: current.sessionId, op, positionMs: Math.max(0, Math.round(positionMs ?? 0)) }
      : op === "volume"
        ? { sessionId: current.sessionId, op, volume: Math.max(0, Math.min(100, Math.round(volume ?? 0))) }
        : { sessionId: current.sessionId, op };
    b.dlnaCommand(JSON.stringify(payload));
    if (op === "play") session = { ...current, state: "playing" };
    else if (op === "pause") session = { ...current, state: "paused" };
    else if (op === "seek") session = { ...current, positionMs: Math.max(0, Math.round(positionMs ?? 0)) };
    else if (op === "volume") session = { ...current, volume: Math.max(0, Math.min(100, Math.round(volume ?? 0))) };
    else if (op === "stop") { userStoppedPending = true; session = null; }
    notify();
  } catch {
    /* 命令发送失败由状态轮询收敛 */
  }
}

export function stopCast(): void {
  const current = session;
  const b = bridge();
  if (current && b && typeof b.dlnaRelease === "function") {
    try {
      b.dlnaRelease(JSON.stringify({ sessionId: current.sessionId }));
    } catch {
      /* 释放失败也要清理前端态 */
    }
  }
  if (current) {
    userStoppedPending = true;
    session = null;
    notify();
  }
}

export function openCastModal(): void {
  bindEvents();
  modalOpen = true;
  notify();
  startCastScan();
}

export function closeCastModal(): void {
  if (!modalOpen) return;
  const b = bridge();
  try {
    b?.dlnaStopScan?.();
  } catch {
    /* 停止扫描失败由原生窗口自然收敛 */
  }
  if (scanFallback) {
    clearTimeout(scanFallback);
    scanFallback = null;
  }
  modalOpen = false;
  scanning = false;
  notify();
}

export function useDlnaCast(): DlnaSnapshot {
  return useSyncExternalStore(
    (listener) => {
      bindEvents();
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    getSnapshot,
    getSnapshot,
  );
}
