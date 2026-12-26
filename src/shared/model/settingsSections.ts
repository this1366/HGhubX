/**
 * 设置页「顶层大栏目」的自定义顺序与显示名持久化模型。
 *
 * - `settingsGroupOrder`：大栏目的用户自定义顺序（键对应 SETTING_GROUP_TITLES）。
 * - `settingsGroupNames`：大栏目的自定义显示名（仅改显示，内部键/路由/搜索不变）。
 * 归一化保证恒为全量合法排列；未知键丢弃、缺失补尾。
 * （小栏目可拖行功能已移除，暂不在此模型内。）
 */

/** 顶层大栏目的默认渲染顺序（与设置页历史 JSX 顺序一致；sources 桌面端专属，排末尾）。 */
export const DEFAULT_SETTINGS_GROUP_ORDER = [
  "playback", "general", "storage", "phSpareB", "phGeneral", "phSpareA", "phSpareC", "phSpareD", "sources",
] as const;
export type SettingsGroupKey = typeof DEFAULT_SETTINGS_GROUP_ORDER[number];

/** 可长按改名的分组（全部可见大栏目；改的是显示名，内部键与路由不变）。 */
export const SETTINGS_RENAMEABLE_GROUPS: readonly string[] = DEFAULT_SETTINGS_GROUP_ORDER;

/** 归一化组顺序：只保留已知键去重、缺失补尾，恒为全量合法排列。 */
export function normalizeSettingsGroupOrder(raw: unknown): string[] {
  const known = new Set<string>(DEFAULT_SETTINGS_GROUP_ORDER);
  const seen = new Set<string>();
  const order: string[] = [];
  if (Array.isArray(raw)) {
    for (const value of raw) {
      if (typeof value === "string" && known.has(value) && !seen.has(value)) {
        seen.add(value);
        order.push(value);
      }
    }
  }
  for (const id of DEFAULT_SETTINGS_GROUP_ORDER) {
    if (!seen.has(id)) order.push(id);
  }
  return order;
}

/** 归一化组自定义名：仅保留可改组、去空、限长，未命中的组不落键。 */
export function normalizeSettingsGroupNames(raw: unknown): Record<string, string> {
  const out: Record<string, string> = {};
  if (raw && typeof raw === "object" && !Array.isArray(raw)) {
    const renameable = new Set<string>(SETTINGS_RENAMEABLE_GROUPS);
    for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
      if (renameable.has(key) && typeof value === "string" && value.trim()) {
        out[key] = value.trim().slice(0, 24);
      }
    }
  }
  return out;
}

/** 交换两个大栏目在顺序表中的位置（对齐首页磁贴「交换落位」语义：被拖组永远落在手指所在格，
 *  不用「插入到目标前」——那会在向下/向后时因先移除自身而原地不动或漂移一格，且永远到不了末尾）。 */
export function moveSettingsGroup(order: readonly string[], group: string, targetGroup: string | null): string[] {
  const next = [...order];
  if (!targetGroup || targetGroup === group) return next;
  const i = next.indexOf(group);
  const j = next.indexOf(targetGroup);
  if (i < 0 || j < 0) return next;
  next[i] = targetGroup;
  next[j] = group;
  return next;
}
