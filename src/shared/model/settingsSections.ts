/**
 * 设置页「可搬运设置行」注册表与持久化模型。
 *
 * 每条可拖行以稳定 id 标识，落位记录为有序槽位表 `settingsRowSlots`：
 * 数组顺序即全页阅读顺序，`group` 字段决定该行渲染在哪个分组内（同组相对顺序=数组相对顺序）。
 * 本期实验行：「按键震动反馈」「语言」（默认都在通用组）；后续推广只需在 MOVABLE 里登记。
 * 未知 id 丢弃、缺失默认项补尾、重复去重，保证恒为全量可拖行的合法排列。
 */
export type SettingsRowSlot = { id: string; group: string };

/** 本期可拖行 id（稳定键，不随文案变化）。 */
export const SETTINGS_MOVABLE_ROWS = ["haptics", "language"] as const;
export type SettingsMovableRow = (typeof SETTINGS_MOVABLE_ROWS)[number];

/** 允许落位的分组键（与 settingsSearch 的 SettingGroup 对齐；用字符串避免反向依赖）。 */
export const SETTINGS_DROP_GROUPS = [
  "general", "playback", "sources", "network", "storage", "about",
  "phGeneral", "phSpareA", "phSpareB", "phSpareC", "phSpareD",
] as const;

const movableIds = new Set<string>(SETTINGS_MOVABLE_ROWS);
const dropGroups = new Set<string>(SETTINGS_DROP_GROUPS);

/** 默认布局：全部可拖行按注册顺序落在通用组。 */
export const DEFAULT_SETTINGS_ROW_SLOTS: SettingsRowSlot[] = SETTINGS_MOVABLE_ROWS.map((id) => ({ id, group: "phGeneral" }));

export function normalizeSettingsRowSlots(raw: unknown): SettingsRowSlot[] {
  const seen = new Set<string>();
  const slots: SettingsRowSlot[] = [];
  if (Array.isArray(raw)) {
    for (const value of raw) {
      if (!value || typeof value !== "object") continue;
      const entry = value as { id?: unknown; group?: unknown };
      const id = typeof entry.id === "string" ? entry.id : "";
      const group = typeof entry.group === "string" ? entry.group : "";
      if (!movableIds.has(id) || !dropGroups.has(group) || seen.has(id)) continue;
      seen.add(id);
      slots.push({ id, group });
    }
  }
  for (const def of DEFAULT_SETTINGS_ROW_SLOTS) {
    if (!seen.has(def.id)) slots.push(def);
  }
  return slots;
}

/** 把 rowId 搬到目标组的 beforeRowId 之前（beforeRowId 为空表示组尾）。纯函数，返回新数组。 */
export function moveSettingsRowSlot(
  slots: readonly SettingsRowSlot[],
  rowId: string,
  group: string,
  beforeRowId: string | null,
): SettingsRowSlot[] {
  const from = slots.findIndex((s) => s.id === rowId);
  if (from < 0) return [...slots];
  const next = slots.map((s) => ({ ...s }));
  const [moved] = next.splice(from, 1);
  moved.group = group;
  let insertAt = next.length;
  if (beforeRowId && beforeRowId !== rowId) {
    const target = next.findIndex((s) => s.id === beforeRowId && s.group === group);
    if (target >= 0) insertAt = target;
    else {
      // 目标组内无参照行（含 beforeRowId 在别的组）：落到该组末尾
      const lastInGroup = next.reduce((acc, s, i) => (s.group === group ? i : acc), -1);
      insertAt = lastInGroup >= 0 ? lastInGroup + 1 : next.length;
    }
  } else if (beforeRowId === rowId) {
    insertAt = from < next.length ? from : next.length;
  } else {
    const lastInGroup = next.reduce((acc, s, i) => (s.group === group ? i : acc), -1);
    insertAt = lastInGroup >= 0 ? lastInGroup + 1 : next.length;
  }
  next.splice(insertAt, 0, moved);
  return next;
}

/** 与默认布局是否一致（决定「恢复默认布局」按钮是否显示）。 */
export function isDefaultSettingsRowSlots(slots: readonly SettingsRowSlot[]): boolean {
  if (slots.length !== DEFAULT_SETTINGS_ROW_SLOTS.length) return false;
  return slots.every((s, i) => s.id === DEFAULT_SETTINGS_ROW_SLOTS[i].id && s.group === DEFAULT_SETTINGS_ROW_SLOTS[i].group);
}

/**
 * 顶层大栏目的默认渲染顺序（与设置页历史 JSX 顺序一致；sources 桌面端专属，排末尾）。
 * 键对应 SETTING_GROUP_TITLES：playback=播放 general=外观 storage=存储 phSpareB=网络
 * phGeneral=通用 phSpareA=诊断日志 phSpareC=备用c phSpareD=备用d sources=视频源。
 */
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

/** 把某个组移到 beforeGroup 之前（beforeGroup 为空表示末尾）。 */
export function moveSettingsGroup(order: readonly string[], group: string, beforeGroup: string | null): string[] {
  const next = order.filter((g) => g !== group);
  if (beforeGroup && beforeGroup !== group) {
    const idx = next.indexOf(beforeGroup);
    if (idx >= 0) {
      next.splice(idx, 0, group);
      return next;
    }
  }
  next.push(group);
  return next;
}
