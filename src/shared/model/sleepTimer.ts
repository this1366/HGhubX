import { useSyncExternalStore } from "react";
import { readSleepTimerMinutes, writeSleepTimerMinutes } from "../storage/storage";

/**
 * 播放「定时关闭」倒计时：模块级存活，不随播放设置面板开合或页面重挂载丢失。
 * 到期自动暂停播放并清理定时器；上次选择的时长持久化，杀进程重启后仍记住。
 */
export type SleepTimerState = {
  /** 是否正在倒计时。 */
  running: boolean;
  /** 结束时间戳（ms）；未运行为 0。 */
  endsAt: number;
  /** 剩余毫秒。 */
  remainingMs: number;
  /** 上次选择（或本次设置）的分钟数，0 = 关闭。 */
  minutes: number;
};

/** 从未设置过时长时，长按开启使用的默认分钟数。 */
export const SLEEP_TIMER_DEFAULT_MINUTES = 60;

let state: SleepTimerState = { running: false, endsAt: 0, remainingMs: 0, minutes: 0 };
let minutesLoaded = false;
let intervalId: number | null = null;
let expireAction: (() => void) | null = null;
const listeners = new Set<() => void>();

function ensureMinutesLoaded(): void {
  if (minutesLoaded) return;
  minutesLoaded = true;
  const stored = readSleepTimerMinutes();
  if (stored !== state.minutes) state = { ...state, minutes: stored };
}

function emit(): void {
  for (const listener of listeners) listener();
}

function stopInterval(): void {
  if (intervalId !== null) {
    window.clearInterval(intervalId);
    intervalId = null;
  }
}

function tick(): void {
  if (!state.running) return;
  const left = state.endsAt - Date.now();
  if (left > 0) {
    state = { ...state, remainingMs: left };
    emit();
    return;
  }
  // 到期：先清理定时器与运行态，再暂停播放，避免重复触发。
  stopInterval();
  const action = expireAction;
  state = { ...state, running: false, endsAt: 0, remainingMs: 0 };
  emit();
  action?.();
}

if (typeof document !== "undefined") {
  // 后台标签页的定时器会被节流：回到前台立即校准一次。
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible") tick();
  });
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

function snapshot(): SleepTimerState {
  ensureMinutesLoaded();
  return state;
}

/** 订阅倒计时状态（磁贴剩余时间与弹窗回显共用）。 */
export function useSleepTimer(): SleepTimerState {
  return useSyncExternalStore(subscribe, snapshot, snapshot);
}

/** 开始（或重置）倒计时；`minutes <= 0` 等同关闭定时。选择值即刻持久化。 */
export function startSleepTimer(minutes: number): void {
  ensureMinutesLoaded();
  const value = Math.max(0, Math.round(Number.isFinite(minutes) ? minutes : 0));
  writeSleepTimerMinutes(value);
  stopInterval();
  if (value <= 0) {
    state = { running: false, endsAt: 0, remainingMs: 0, minutes: 0 };
    emit();
    return;
  }
  const endsAt = Date.now() + value * 60_000;
  state = { running: true, endsAt, remainingMs: value * 60_000, minutes: value };
  intervalId = window.setInterval(tick, 1000);
  emit();
}

/** 关闭定时并清理定时器；同步把持久化时长写为 0。 */
export function stopSleepTimer(): void {
  ensureMinutesLoaded();
  stopInterval();
  writeSleepTimerMinutes(0);
  state = { running: false, endsAt: 0, remainingMs: 0, minutes: 0 };
  emit();
}

/** 暂时关闭定时：停表并退出倒计时，但保留上次设置的时长（不清持久化值）。 */
export function disableSleepTimer(): void {
  ensureMinutesLoaded();
  stopInterval();
  state = { ...state, running: false, endsAt: 0, remainingMs: 0 };
  emit();
}

/**
 * 长按开关：未在计时则开启——有上次时长就用上次时长，从未设置过则按 60 分钟；
 * 正在计时则关闭——仅停表，保留上次时长。
 */
export function toggleSleepTimer(): void {
  ensureMinutesLoaded();
  if (state.running) { disableSleepTimer(); return; }
  startSleepTimer(state.minutes > 0 ? state.minutes : SLEEP_TIMER_DEFAULT_MINUTES);
}

/** 到期动作注册（由播放壳挂载时登记暂停入口）。 */
export function registerSleepTimerAction(action: (() => void) | null): () => void {
  expireAction = action;
  return () => { if (expireAction === action) expireAction = null; };
}

/** 剩余时间文案：≥1 小时用 `H:MM:SS`，否则 `M:SS`。纯数字，无需翻译。 */
export function formatSleepRemaining(ms: number): string {
  const total = Math.max(0, Math.ceil(ms / 1000));
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const seconds = total % 60;
  const pad = (n: number) => String(n).padStart(2, "0");
  return hours > 0 ? `${hours}:${pad(minutes)}:${pad(seconds)}` : `${minutes}:${pad(seconds)}`;
}
