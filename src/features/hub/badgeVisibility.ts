import { STORAGE_KEYS } from "../../shared/storage/storage";

/** 顶栏角标显隐偏好：长按对应按钮切换，仅存本地，不影响原有角标数值计算。 */
export type BadgeKind = "block" | "follow";
export type BadgeVisibility = Record<BadgeKind, boolean>;

const DEFAULT_VISIBILITY: BadgeVisibility = { block: true, follow: true };

export function loadBadgeVisibility(): BadgeVisibility {
  try {
    const raw = localStorage.getItem(STORAGE_KEYS.hubBadgeVisibility);
    if (!raw) return { ...DEFAULT_VISIBILITY };
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object") return { ...DEFAULT_VISIBILITY };
    const row = parsed as Record<string, unknown>;
    return {
      block: typeof row.block === "boolean" ? row.block : true,
      follow: typeof row.follow === "boolean" ? row.follow : true,
    };
  } catch {
    return { ...DEFAULT_VISIBILITY };
  }
}

export function saveBadgeVisibility(next: BadgeVisibility): void {
  try {
    localStorage.setItem(STORAGE_KEYS.hubBadgeVisibility, JSON.stringify(next));
  } catch {
    /* 存储不可用时仅保留本次会话内的显隐状态 */
  }
}
