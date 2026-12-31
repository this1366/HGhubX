import type { HubInboxMessage } from "../../shared/api/types";
import { STORAGE_KEYS } from "../../shared/storage/storage";

const MAX_READ_IDS = 500;

export function messageKey(item: HubInboxMessage): string {
  if (item.id !== undefined && item.id !== null && String(item.id)) return `id:${item.id}`;
  return `${item.kind}:${item.time}:${item.title}`;
}

type ReadStore = Record<string, string[]>;

function loadStore(): ReadStore {
  try {
    const raw = localStorage.getItem(STORAGE_KEYS.hubInboxRead);
    if (!raw) return {};
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    const out: ReadStore = {};
    for (const [authorId, ids] of Object.entries(parsed as Record<string, unknown>)) {
      if (typeof authorId !== "string" || !Array.isArray(ids)) continue;
      out[authorId] = ids.filter((id): id is string => typeof id === "string").slice(-MAX_READ_IDS);
    }
    return out;
  } catch {
    return {};
  }
}

export function loadReadIds(authorId: string): Set<string> {
  if (!authorId) return new Set();
  return new Set(loadStore()[authorId] ?? []);
}

export function saveReadIds(authorId: string, ids: Set<string>): void {
  if (!authorId) return;
  try {
    const store = loadStore();
    const trimmed = [...ids].slice(-MAX_READ_IDS);
    store[authorId] = trimmed;
    // 仅保留最近 8 个账号的已读记录，避免长期积累
    const authors = Object.keys(store).sort((a, b) => store[b].length - store[a].length).slice(0, 8);
    const next: ReadStore = {};
    for (const key of authors) next[key] = store[key];
    localStorage.setItem(STORAGE_KEYS.hubInboxRead, JSON.stringify(next));
  } catch {
    /* 存储不可用时仅保留本次会话内的已读状态 */
  }
}
