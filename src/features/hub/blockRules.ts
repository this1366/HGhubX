import type { HubCatalogItem } from "../../shared/api/types";
import { STORAGE_KEYS } from "../../shared/storage/storage";

/** 屏蔽维度：作者 / 源名称 / 标签。全部为本地偏好，不上传。 */
export type BlockKind = "author" | "name" | "topic";

export type BlockRule = {
  kind: BlockKind;
  /** 作者规则存 authorId（手动添加时可为昵称），其余存精确名称。 */
  value: string;
  /** 展示用名称。 */
  label: string;
};

const KINDS: readonly BlockKind[] = ["author", "name", "topic"];

function isKind(value: unknown): value is BlockKind {
  return typeof value === "string" && (KINDS as readonly string[]).includes(value);
}

export function loadBlockRules(): BlockRule[] {
  try {
    const raw = localStorage.getItem(STORAGE_KEYS.hubBlockRules);
    if (!raw) return [];
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    const rules: BlockRule[] = [];
    for (const entry of parsed) {
      if (!entry || typeof entry !== "object") continue;
      const row = entry as Record<string, unknown>;
      if (!isKind(row.kind) || typeof row.value !== "string" || typeof row.label !== "string") continue;
      const value = row.value.trim();
      const label = row.label.trim();
      if (!value || !label) continue;
      rules.push({ kind: row.kind, value, label });
    }
    return dedupeRules(rules);
  } catch {
    return [];
  }
}

export function saveBlockRules(rules: BlockRule[]): void {
  try {
    localStorage.setItem(STORAGE_KEYS.hubBlockRules, JSON.stringify(dedupeRules(rules)));
  } catch {
    /* 存储不可用时仅保留本次会话内的屏蔽状态 */
  }
}

function sameRule(a: BlockRule, b: BlockRule): boolean {
  return a.kind === b.kind && a.value.toLowerCase() === b.value.toLowerCase();
}

export function dedupeRules(rules: BlockRule[]): BlockRule[] {
  const out: BlockRule[] = [];
  for (const rule of rules) {
    if (rule.value.trim() && !out.some((existing) => sameRule(existing, rule))) out.push(rule);
  }
  return out;
}

export function ruleMatchesItem(rule: BlockRule, item: HubCatalogItem): boolean {
  const needle = rule.value.toLowerCase();
  if (rule.kind === "author") {
    return (item.authorId || "").toLowerCase() === needle
      || (item.authorNickname || "").toLowerCase() === needle
      || (item.author || "").toLowerCase() === needle;
  }
  if (rule.kind === "name") {
    return (item.name || "").toLowerCase() === needle;
  }
  return (item.topics ?? []).some((topic) => (topic || "").toLowerCase() === needle);
}

export function isItemBlocked(item: HubCatalogItem, rules: BlockRule[]): boolean {
  return rules.some((rule) => ruleMatchesItem(rule, item));
}
