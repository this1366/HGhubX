import { useEffect, useState } from "react";
import { STORAGE_KEYS } from "../storage/storage";

// 仅控制底部导航栏（首页/搜索/分类/我的）文字标签的显示与隐藏；默认 false（显示文字）。
// 图标、选中胶囊、点击切换与路由均不受影响。跨组件通过自定义事件即时同步。
const EVT = "hg:hide-nav-labels-changed";

export function readHideNavLabels(): boolean {
  try {
    return localStorage.getItem(STORAGE_KEYS.hideNavLabels) === "1";
  } catch {
    return false;
  }
}

export function writeHideNavLabels(v: boolean): void {
  try {
    if (v) localStorage.setItem(STORAGE_KEYS.hideNavLabels, "1");
    else localStorage.removeItem(STORAGE_KEYS.hideNavLabels);
  } catch {
    /* ignore */
  }
  if (typeof window !== "undefined") window.dispatchEvent(new Event(EVT));
}

/** 读取并订阅「隐藏底部导航文字」状态。 */
export function useHideNavLabels(): boolean {
  const [hidden, setHidden] = useState<boolean>(readHideNavLabels);
  useEffect(() => {
    const handler = () => setHidden(readHideNavLabels());
    window.addEventListener(EVT, handler);
    return () => window.removeEventListener(EVT, handler);
  }, []);
  return hidden;
}
