/**
 * 后台播放诊断统一通道：Android 原生壳的 `__HG_ANDROID__.bgTrace` 把消息以
 * `HGhubX.bg` 标签写入 logcat，与 MainActivity 生命周期日志同轨，真机复现时
 * 单 grep 即可核对「可见性判定 → 保活决策 → 原生唤醒/挂起 → 恢复拦截」全链路。
 * 其余平台（无原生桥）静默降级，不影响播放；debug.log 路径由各调用点自身的
 * `logLine` 继续覆盖。桥接方法必须以桥接对象为接收者直调（Gin JavaBridge 约束）。
 */
type BgTraceWindow = Window & { __HG_ANDROID__?: { bgTrace?: (msg: string) => void } };

export function bgTrace(msg: string): void {
  if (typeof window === "undefined") return;
  try {
    const bridge = (window as BgTraceWindow).__HG_ANDROID__;
    if (bridge && typeof bridge.bgTrace === "function") bridge.bgTrace(msg);
  } catch {
    /* 诊断失败绝不影响播放 */
  }
}
