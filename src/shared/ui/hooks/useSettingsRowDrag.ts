import { useCallback, useEffect, useRef, useState, type PointerEvent as ReactPointerEvent } from "react";
import { triggerHaptic } from "../../lib/haptics";

/**
 * 设置页「可拖行」跨分组搬运引擎（复用「播放设置」磁贴的长按抬起/跟手换位语义）：
 * 长按行（空白/图标/标题区，避开开关与按钮）把行抬起 → 拖到任意分组区块即实时落位；
 * 悬停折叠组超过展开驻留时自动展开目标组，落点按手指纵向位置取「首个中点在其下的行」之前、否则组尾。
 * 依赖渲染侧标记：分组外层 `[data-settings-group]`、可拖行 `[data-settings-row-slot]`。
 * 抬手后的尾随 click 以捕获阶段一次性拦截，避免误触行内开关/胶囊。仅做交互搬运，不改任何偏好值。
 */
const ARM_TOUCH_MS = 400;
const DRAG_SLOP_MOUSE_PX = 4;
const SCROLL_ABANDON_PX = 16;
const CLICK_SUPPRESS_FALLBACK_MS = 600;
const SWAP_COOLDOWN_MS = 240;

export type SettingsRowDrag = {
  dragId: string | null;
  onPointerDown: (event: ReactPointerEvent<HTMLElement>) => void;
};

export function useSettingsRowDrag(options: {
  enabled: boolean;
  onMove: (rowId: string, group: string, beforeRowId: string | null) => void;
  onExpandGroup: (group: string) => void;
}): SettingsRowDrag {
  const { enabled, onMove, onExpandGroup } = options;
  const [dragId, setDragId] = useState<string | null>(null);
  const enabledRef = useRef(enabled);
  enabledRef.current = enabled;
  const onMoveRef = useRef(onMove);
  onMoveRef.current = onMove;
  const onExpandRef = useRef(onExpandGroup);
  onExpandRef.current = onExpandGroup;
  const endGestureRef = useRef<(() => void) | null>(null);
  const highlightRef = useRef<Element | null>(null);
  const clickBlockerRef = useRef<{ onClick: (event: MouseEvent) => void; timer: number } | null>(null);

  const clearHighlight = () => {
    if (highlightRef.current) {
      highlightRef.current.classList.remove("is-drop-target");
      highlightRef.current = null;
    }
  };
  useEffect(() => () => {
    endGestureRef.current?.();
    clearHighlight();
    if (clickBlockerRef.current && typeof window !== "undefined") {
      window.clearTimeout(clickBlockerRef.current.timer);
      window.removeEventListener("click", clickBlockerRef.current.onClick, true);
      clickBlockerRef.current = null;
    }
  }, []);

  const suppressTrailingClick = useCallback(() => {
    if (typeof window === "undefined" || clickBlockerRef.current) return;
    const remove = () => {
      const blocker = clickBlockerRef.current;
      if (!blocker) return;
      window.clearTimeout(blocker.timer);
      window.removeEventListener("click", blocker.onClick, true);
      clickBlockerRef.current = null;
    };
    const onClick = (event: MouseEvent) => {
      event.stopImmediatePropagation();
      event.preventDefault();
      remove();
    };
    clickBlockerRef.current = { onClick, timer: window.setTimeout(remove, CLICK_SUPPRESS_FALLBACK_MS) };
    window.addEventListener("click", onClick, true);
  }, []);

  const onPointerDown = useCallback((event: ReactPointerEvent<HTMLElement>) => {
    if (!enabledRef.current || typeof window === "undefined") return;
    if (event.pointerType === "mouse" && event.button !== 0) return;
    const target = event.target as Element | null;
    if (target?.closest?.('button,input,select,textarea,a,label,[role="switch"],[role="checkbox"],[role="radio"],[data-no-haptic]')) return;
    const row = target?.closest?.("[data-settings-row-slot]");
    const rowId = row?.getAttribute("data-settings-row-slot") || null;
    if (!rowId) return;
    endGestureRef.current?.();
    const touchLike = event.pointerType !== "mouse";
    const startX = event.clientX;
    const startY = event.clientY;
    let lastX = startX;
    let lastY = startY;
    let dragging = false;
    let lastKey = "";
    let lastSwapAt = 0;
    let timer: number | null = window.setTimeout(() => {
      timer = null;
      if (!touchLike) return;
      if (Math.hypot(lastX - startX, lastY - startY) > SCROLL_ABANDON_PX) return;
      dragging = true;
      setDragId(rowId);
      triggerHaptic("tap");
      suppressTrailingClick();
    }, ARM_TOUCH_MS);

    const finish = () => {
      if (timer !== null) {
        window.clearTimeout(timer);
        timer = null;
      }
      window.removeEventListener("pointermove", onMoveEvt);
      window.removeEventListener("pointerup", onUp);
      window.removeEventListener("pointercancel", onCancel);
      window.removeEventListener("touchmove", onTouchMove);
      clearHighlight();
      setDragId(null);
      endGestureRef.current = null;
    };
    const applyDrop = (group: string, beforeRowId: string | null) => {
      const key = `${group}\u0000${beforeRowId ?? ""}`;
      if (key === lastKey) return;
      // 交换冷却：防一次手势因 DOM 重排连触发两次交换（闪屏 + 跳格）。
      if (performance.now() - lastSwapAt < SWAP_COOLDOWN_MS) return;
      lastKey = key;
      lastSwapAt = performance.now();
      onMoveRef.current(rowId, group, beforeRowId);
    };
    const onMoveEvt = (ev: PointerEvent) => {
      if (ev.pointerId !== event.pointerId) return;
      lastX = ev.clientX;
      lastY = ev.clientY;
      if (!dragging) {
        if (touchLike) {
          if (Math.hypot(lastX - startX, lastY - startY) > SCROLL_ABANDON_PX && timer !== null) {
            window.clearTimeout(timer);
            timer = null;
          }
          return;
        }
        if (Math.hypot(lastX - startX, lastY - startY) > DRAG_SLOP_MOUSE_PX) {
          dragging = true;
          setDragId(rowId);
          suppressTrailingClick();
        } else {
          return;
        }
      }
      ev.preventDefault();
      const el = document.elementFromPoint(ev.clientX, ev.clientY);
      const groupEl = el instanceof Element ? el.closest("[data-settings-group]") : null;
      if (!groupEl) {
        clearHighlight();
        return;
      }
      const group = groupEl.getAttribute("data-settings-group") || "";
      if (!group) return;
      if (highlightRef.current !== groupEl) {
        clearHighlight();
        groupEl.classList.add("is-drop-target");
        highlightRef.current = groupEl;
        // 立即展开目标组：live-move 会把行移进该组，若组折叠则行「消失看不见」，
        // 用户以为丢了。悬停即展开，让落点可见（配合下方按纵向位置定 beforeRowId）。
        onExpandRef.current(group);
      }
      // 与首页磁贴一致：取「手指正下方的行」作为交换目标（hitRowId），而非「首个中点在下」——
      // 后者是插入语义，向下/向后会漂移且到不了末尾。命中空组（无行在指下）则传 null 落组尾。
      const underEl = el instanceof Element ? el.closest("[data-settings-row-slot]") : null;
      const hitRowId = underEl?.getAttribute("data-settings-row-slot") || null;
      applyDrop(group, hitRowId && hitRowId !== rowId ? hitRowId : null);
    };
    const onUp = (ev: PointerEvent) => {
      if (ev.pointerId === event.pointerId) finish();
    };
    const onCancel = (ev: PointerEvent) => {
      if (ev.pointerId === event.pointerId) finish();
    };
    const onTouchMove = (ev: TouchEvent) => {
      if (dragging) ev.preventDefault();
    };
    window.addEventListener("pointermove", onMoveEvt);
    window.addEventListener("pointerup", onUp);
    window.addEventListener("pointercancel", onCancel);
    window.addEventListener("touchmove", onTouchMove, { passive: false });
    endGestureRef.current = finish;
  }, [suppressTrailingClick]);

  return { dragId, onPointerDown };
}
