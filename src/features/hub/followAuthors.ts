import { STORAGE_KEYS } from "../../shared/storage/storage";

/**
 * 关注作者：纯本地偏好，不上传（广场暂无关注接口，契约见 docs/rfc/0002-hub-client.md）。
 * 关注跟随广场账号隔离：`hghubx_hub_follow_authors_v2` 按「当前账号 authorId」分桶存储，
 * 切换账号只显示该账号自己的关注（旧 v1 全局数据首次迁移给迁移时的当前账号）。
 * `lastSeenUpdatedAt` 记录该作者源上次被查看时的最新更新时间，早于它的目录更新视为“新”。
 */
export type FollowedAuthor = {
  authorId: string;
  nickname: string;
  /** 关注时间（epoch 秒）。 */
  since: number;
  /** 上次查看该作者动态时的最大 `updatedAt`（epoch 秒）。 */
  lastSeenUpdatedAt: number;
};

/** 仅保留最近 8 个账号的关注记录，避免长期积累（与消息已读同口径）。 */
const MAX_ACCOUNT_BUCKETS = 8;

type FollowStore = Record<string, FollowedAuthor[]>;

function normalize(entry: unknown): FollowedAuthor | null {
  if (!entry || typeof entry !== "object") return null;
  const row = entry as Record<string, unknown>;
  const authorId = typeof row.authorId === "string" ? row.authorId.trim() : "";
  const nickname = typeof row.nickname === "string" ? row.nickname.trim() : "";
  const since = typeof row.since === "number" && Number.isFinite(row.since) ? row.since : 0;
  const lastSeenUpdatedAt = typeof row.lastSeenUpdatedAt === "number" && Number.isFinite(row.lastSeenUpdatedAt)
    ? row.lastSeenUpdatedAt
    : 0;
  if (!authorId) return null;
  return { authorId, nickname, since, lastSeenUpdatedAt };
}

function normalizeList(parsed: unknown): FollowedAuthor[] {
  if (!Array.isArray(parsed)) return [];
  const seen = new Set<string>();
  const out: FollowedAuthor[] = [];
  for (const entry of parsed) {
    const author = normalize(entry);
    if (!author) continue;
    const key = author.authorId.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(author);
  }
  return out.sort((a, b) => b.since - a.since);
}

function loadStore(): FollowStore {
  try {
    const raw = localStorage.getItem(STORAGE_KEYS.hubFollowAuthorsV2);
    if (!raw) return {};
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    const out: FollowStore = {};
    for (const [accountId, list] of Object.entries(parsed as Record<string, unknown>)) {
      if (typeof accountId !== "string" || !accountId) continue;
      const authors = normalizeList(list);
      if (authors.length) out[accountId] = authors;
    }
    return out;
  } catch {
    return {};
  }
}

function saveStore(accountId: string, authors: FollowedAuthor[]): void {
  try {
    const store = loadStore();
    if (authors.length) store[accountId] = authors;
    else delete store[accountId];
    // 仅保留最近 8 个账号的关注记录，避免长期积累
    const keys = Object.keys(store)
      .sort((a, b) => (store[b][0]?.since ?? 0) - (store[a][0]?.since ?? 0))
      .slice(0, MAX_ACCOUNT_BUCKETS);
    const next: FollowStore = {};
    for (const key of keys) next[key] = store[key];
    localStorage.setItem(STORAGE_KEYS.hubFollowAuthorsV2, JSON.stringify(next));
  } catch {
    /* 存储不可用时仅保留本次会话内的关注状态 */
  }
}

/** 旧 v1 全局关注迁移：迁移给当前账号一次；先写新键成功再清旧键（不变量 7）。 */
function migrateLegacyBucket(accountId: string, store: FollowStore): FollowStore {
  if (store[accountId]) return store;
  let legacy: FollowedAuthor[] = [];
  try {
    const raw = localStorage.getItem(STORAGE_KEYS.hubFollowAuthors);
    if (raw) legacy = normalizeList(JSON.parse(raw));
  } catch {
    legacy = [];
  }
  if (!legacy.length) return store;
  try {
    store[accountId] = legacy;
    localStorage.setItem(STORAGE_KEYS.hubFollowAuthorsV2, JSON.stringify(store));
    localStorage.removeItem(STORAGE_KEYS.hubFollowAuthors);
  } catch {
    /* 写入失败保留旧键数据 */
  }
  return store;
}

export function loadFollowedAuthors(accountId: string): FollowedAuthor[] {
  const id = accountId.trim();
  if (!id) return [];
  const store = migrateLegacyBucket(id, loadStore());
  return store[id] ?? [];
}

export function saveFollowedAuthors(accountId: string, list: FollowedAuthor[]): void {
  const id = accountId.trim();
  if (!id) return;
  saveStore(id, list);
}

export function isAuthorFollowed(list: FollowedAuthor[], authorId: string): boolean {
  const needle = authorId.trim().toLowerCase();
  return !!needle && list.some((author) => author.authorId.toLowerCase() === needle);
}

/** 关注 / 取关；返回新的列表。关注时以当前时间初始化 lastSeenUpdatedAt。 */
export function toggleFollowAuthor(
  list: FollowedAuthor[],
  authorId: string,
  nickname: string,
  nowSeconds: number,
): { list: FollowedAuthor[]; following: boolean } {
  const id = authorId.trim();
  if (!id) return { list, following: false };
  const needle = id.toLowerCase();
  const exists = list.some((author) => author.authorId.toLowerCase() === needle);
  if (exists) {
    return { list: list.filter((author) => author.authorId.toLowerCase() !== needle), following: false };
  }
  const next: FollowedAuthor = { authorId: id, nickname: nickname || id, since: nowSeconds, lastSeenUpdatedAt: nowSeconds };
  return { list: [next, ...list.filter((author) => author.authorId.toLowerCase() !== needle)], following: true };
}

/** 标记某作者动态已查看：`lastSeenUpdatedAt` 推进到其目录内的最新更新时间。 */
export function markAuthorSeen(list: FollowedAuthor[], authorId: string, maxUpdatedAt: number): FollowedAuthor[] {
  const needle = authorId.trim().toLowerCase();
  if (!needle) return list;
  return list.map((author) => {
    if (author.authorId.toLowerCase() !== needle) return author;
    const nextSeen = Math.max(author.lastSeenUpdatedAt, Number.isFinite(maxUpdatedAt) ? maxUpdatedAt : 0);
    return nextSeen === author.lastSeenUpdatedAt ? author : { ...author, lastSeenUpdatedAt: nextSeen };
  });
}
