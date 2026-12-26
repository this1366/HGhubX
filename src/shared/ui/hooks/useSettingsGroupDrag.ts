import { useCallback, useEffect, useRef, useState, type PointerEvent as ReactPointerEvent } from "react";
import { triggerHaptic } from "../../lib/haptics";

/**
 * 设置页顶层大栏目的长按手势（与「播放设置」磁贴同款语义）：
 * 长按组标题「原地松手」= onRename(group)（弹重命名）；「长按后移动」= 拖动重排，
 * 拖到别的组上方即 onReorder(group, beforeGroup)（渲染侧用 flex `order` 落位，见 Settings 注入）。
 * 命中 `[data-settings-group]`；组标题本身是把手（Button），不跳过按钮，仅避开真正的输入控件。
 * 尾随 click 以捕获阶段一次性抑制，避免误触折叠展开。
 */
const ARM_MS = 400;
const DRAG_SLOP_PX = 12;
const SCROLL_ABANDON_PX = 16;
const CLICK_SUPPRESS_FALLBACK_MS = 600;
const SWAP_COOLDOWN_MS = 120;

export type SettingsGroupDrag = {
  dragGroup: string | null;
  onHeaderPointerDown: (group: string, event: ReactPointerEvent<HTMLElement>) => void;
};

export function useSettingsGroupDrag(options: {
  enabled: boolean;
  order: readonly string[];
  onReorder: (group: string, beforeGroup: string | null) => void;
  onRename: (group: string) => void;
}): SettingsGroupDrag {
  const { enabled, order, onReorder, onRename } = options;
  const [dragGroup, setDragGroup] = useState<string | null>(null);
  const enabledRef = useRef(enabled);
  enabledRef.current = enabled;
  const orderRef = useRef(order);
  orderRef.current = order;
  const onReorderRef = useRef(onReorder);
  onReorderRef.current = onReorder;
  const onRenameRef = useRef(onRename);
  onRenameRef.current = onRename;
  const endRef = useRef<(() => void) | null>(null);
  const clickBlockerRef = useRef<{ onClick: (event: MouseEvent) => void; timer: number } | null>(null);

  useEffect(() => () => {
    endRef.current?.();
    if (clickBlockerRef.current && typeof window !== "undefined") {
      window.clearTimeout(clickBlockerRef.current.timer);
      window.removeEventListener("click", clickBlockerRef.current.onClick, true);
      clickBlockerRef.current = null;
    }
  }, []);

  const suppressTrailingClick = useCallback(() => {
    if (typeof window === "undefined" || clickBlockerRef.current) return;
    const remove = () => {
      const b = clickBlockerRef.current;
      if (!b) return;
      window.clearTimeout(b.timer);
      window.removeEventListener("click", b.onClick, true);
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

  const onHeaderPointerDown = useCallback((group: string, event: ReactPointerEvent<HTMLElement>) => {
    if (!enabledRef.current || typeof window === "undefined") return;
    if (event.pointerType === "mouse" && event.button !== 0) return;
    const target = event.target as Element | null;
    // 组标题本身是把手（折叠/展开的 Button），不跳过按钮；仅避开真正的输入类控件。
    if (target?.closest?.('input,select,textarea,[role="switch"],[role="checkbox"],[role="radio"]')) return;
    endRef.current?.();
    const startX = event.clientX;
    const startY = event.clientY;
    let lastX = startX;
    let lastY = startY;
    let armed = false;
    let dragging = false;
    let lastKey = "";
    let lastSwapAt = 0;
    let timer: number | null = window.setTimeout(() => {
      timer = null;
      if (Math.hypot(lastX - startX, lastY - startY) > SCROLL_ABANDON_PX) return;
      armed = true;
      triggerHaptic("tap");
      setDragGroup(group);
      suppressTrailingClick();
    }, ARM_MS);

    const finish = () => {
      if (timer !== null) {
        window.clearTimeout(timer);
        timer = null;
      }
      window.removeEventListener("pointermove", onMoveEvt);
      window.removeEventListener("pointerup", onUp);
      window.removeEventListener("pointercancel", onCancel);
      window.removeEventListener("touchmove", onTouchMove);
      setDragGroup(null);
      endRef.current = null;
    };
    const hitGroup = (x: number, y: number): string | null => {
      const el = document.elementFromPoint(x, y);
      const g = el instanceof Element ? el.closest("[data-settings-group]") : null;
      return g?.getAttribute("data-settings-group") || null;
    };
    const onMoveEvt = (ev: PointerEvent) => {
      if (ev.pointerId !== event.pointerId) return;
      lastX = ev.clientX;
      lastY = ev.clientY;
      if (!armed) return;
      if (!dragging && Math.hypot(lastX - startX, lastY - startY) > DRAG_SLOP_PX) dragging = true;
      if (!dragging) return;
      ev.preventDefault();
      // 交换冷却：一次交换后 DOM 重排，被拖组会跳到手指下、紧接着又命中再下一个组，
      // 导致「一次手势跳两格」（端点尤甚）。冷却期内不再触发新交换，等重排稳定。
      if (performance.now() - lastSwapAt < SWAP_COOLDOWN_MS) return;
      const hit = hitGroup(ev.clientX, ev.clientY);
      // 手指落回被拖组自身或空白：重置 lastKey，允许反向再经过相邻组继续交换（修复拖到顶/底后卡死）。
      if (!hit || hit === group) {
        lastKey = "";
        return;
      }
      // 大栏目很高，手指从 A 划到 C 会连续命中相邻组导致叠加跳格。
      // 限制为「只与当前相邻的组交换」：一步一格，手指经过哪个换哪个，结构上杜绝跳过一栏。
      const order = orderRef.current;
      const idxDrag = order.indexOf(group);
      const idxHit = order.indexOf(hit);
      if (idxDrag < 0 || idxHit < 0 || Math.abs(idxDrag - idxHit) !== 1) return;
      if (hit === lastKey) return;
      lastKey = hit;
      lastSwapAt = performance.now();
      onReorderRef.current(group, hit);
    };
    const onUp = (ev: PointerEvent) => {
      if (ev.pointerId !== event.pointerId) return;
      if (armed && !dragging) onRenameRef.current(group);
      finish();
    };
    const onCancel = (ev: PointerEvent) => {
      if (ev.pointerId === event.pointerId) finish();
    };
    const onTouchMove = (ev: TouchEvent) => {
      if (armed || dragging) ev.preventDefault();
    };
    window.addEventListener("pointermove", onMoveEvt);
    window.addEventListener("pointerup", onUp);
    window.addEventListener("pointercancel", onCancel);
    window.addEventListener("touchmove", onTouchMove, { passive: false });
    endRef.current = finish;
  }, [suppressTrailingClick]);

  return { dragGroup, onHeaderPointerDown };
}
