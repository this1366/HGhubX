// 通用纵向下拉刷新容器（独立，不耦合 Profile 的手势实现）。
// 仅当被托管的滚动元素处于最顶部（scrollTop === 0，等效首项 index 0 且偏移 0）时放行纵向手势；
// 横向手势一律不接管、不 preventDefault，故横向排序栏 / pills / CollectionLinks 的原生横滑不受拦截。
import { useCallback, useEffect, useRef } from "react";

const TRIGGER_HEIGHT = 50;
const REFRESHING_HEIGHT = 40;
const MAX_HEIGHT = 88;
const DAMPING = 100;
const SETTLE_MS = 220;
const START_THRESHOLD = 6;

type Props = {
  /** 真正滚动的元素 ref；用于判定是否在最顶部放行下拉。 */
  scrollRef: { readonly current: HTMLElement | null };
  /** 是否启用（通常仅移动端启用）。 */
  enabled: boolean;
  /** 外部刷新态：true→false 时容器自动回弹。 */
  refreshing: boolean;
  /** 达到触发阈值后调用一次。 */
  onRefresh: () => void;
  children: React.ReactNode;
};

export function PullToRefresh({ scrollRef, enabled, refreshing, onRefresh, children }: Props) {
  const contentRef = useRef<HTMLDivElement>(null);
  const indicatorRef = useRef<HTMLDivElement>(null);
  const onRefreshRef = useRef(onRefresh);
  onRefreshRef.current = onRefresh;
  const refreshingRef = useRef(refreshing);
  refreshingRef.current = refreshing;

  const reduced = () =>
    typeof window !== "undefined" && !!window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;

  const applyVisual = useCallback((height: number) => {
    const clamped = Math.max(0, Math.round(height));
    const content = contentRef.current;
    const indicator = indicatorRef.current;
    const animate = !reduced();
    if (content) {
      content.style.transition = animate ? `transform ${SETTLE_MS}ms cubic-bezier(0.22,1,0.36,1)` : "none";
      content.style.transform = clamped > 0 ? `translate3d(0,${clamped}px,0)` : "";
    }
    if (indicator) {
      indicator.style.opacity = String(Math.min(1, clamped / TRIGGER_HEIGHT));
    }
  }, []);

  // refreshing 切换驱动视觉：进行中保持展开高度，结束回弹。
  useEffect(() => {
    applyVisual(refreshing ? REFRESHING_HEIGHT : 0);
  }, [refreshing, applyVisual]);

  useEffect(() => {
    const el = contentRef.current;
    if (!el) return;
    let tracking = false;
    let startX = 0;
    let startY = 0;
    let pull = 0;
    let raf = 0;

    const atTop = () => (scrollRef.current?.scrollTop ?? 0) <= 0;
    const cancelFrame = () => { if (raf) { cancelAnimationFrame(raf); raf = 0; } };
    const schedule = (h: number) => {
      if (raf) return;
      raf = requestAnimationFrame(() => { raf = 0; applyVisual(h); });
    };

    const onTouchStart = (e: TouchEvent) => {
      if (!enabled || refreshingRef.current || !atTop()) return;
      const t = e.touches[0];
      if (!t) return;
      startX = t.clientX;
      startY = t.clientY;
      tracking = true;
      pull = 0;
    };
    const onTouchMove = (e: TouchEvent) => {
      if (!tracking) return;
      const t = e.touches[0];
      if (!t) return;
      const dx = t.clientX - startX;
      const dy = t.clientY - startY;
      // 以横向为主的手势：立即放弃接管，且不 preventDefault → 横向栏原生横滑正常。
      if (pull === 0 && (Math.abs(dx) > Math.abs(dy) || dy <= 0)) { tracking = false; return; }
      if (!atTop()) { tracking = false; cancelFrame(); applyVisual(0); return; }
      if (dy <= START_THRESHOLD) return;
      if (e.cancelable) e.preventDefault();
      pull = Math.min(MAX_HEIGHT, MAX_HEIGHT * (1 - Math.exp(-(dy - START_THRESHOLD) / DAMPING)));
      schedule(pull);
    };
    const onTouchEnd = () => {
      if (!tracking) return;
      tracking = false;
      const should = pull >= TRIGGER_HEIGHT;
      pull = 0;
      cancelFrame();
      if (should) { applyVisual(REFRESHING_HEIGHT); onRefreshRef.current(); }
      else applyVisual(refreshingRef.current ? REFRESHING_HEIGHT : 0);
    };

    el.addEventListener("touchstart", onTouchStart, { passive: true });
    el.addEventListener("touchmove", onTouchMove, { passive: false });
    el.addEventListener("touchend", onTouchEnd, { passive: true });
    el.addEventListener("touchcancel", onTouchEnd, { passive: true });
    return () => {
      cancelFrame();
      el.removeEventListener("touchstart", onTouchStart);
      el.removeEventListener("touchmove", onTouchMove);
      el.removeEventListener("touchend", onTouchEnd);
      el.removeEventListener("touchcancel", onTouchEnd);
    };
  }, [enabled, scrollRef, applyVisual]);

  return (
    <div className="relative flex-1 min-h-0 flex flex-col overflow-hidden">
      <div ref={indicatorRef} className="absolute left-1/2 top-2 -translate-x-1/2 pointer-events-none z-10" style={{ opacity: 0 }} aria-hidden>
        <div className="w-6 h-6 rounded-full border-2 border-mut border-t-primary animate-spin" />
      </div>
      <div ref={contentRef} className="flex-1 min-h-0 flex flex-col">{children}</div>
    </div>
  );
}
