import { STORAGE_KEYS } from "../../shared/storage/storage";

/**
 * 关注作者：纯本地偏好，不上传（广场暂无关注接口，契约见 docs/rfc/0002-hub-client.md）。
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

export function loadFollowedAuthors(): FollowedAuthor[] {
  try {
    const raw = localStorage.getItem(STORAGE_KEYS.hubFollowAuthors);
    if (!raw) return [];
    const parsed: unknown = JSON.parse(raw);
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
  } catch {
    return [];
  }
}

export function saveFollowedAuthors(list: FollowedAuthor[]): void {
  try {
    localStorage.setItem(STORAGE_KEYS.hubFollowAuthors, JSON.stringify(list));
  } catch {
    /* 存储不可用时仅保留本次会话内的关注状态 */
  }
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
