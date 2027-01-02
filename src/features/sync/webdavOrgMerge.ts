// WebDAV 云端恢复合并：source_organization（分组 + 每源组织信息）的多端非破坏合并；纯 JSON 字符串处理，独立成模块便于单测。
// 分组按 id 与规范化名称去重并集，保留本地新增分组，远端独有分组追加并把远端分组 id 归一到合并后有效组（同时收敛 groupIds）。
// 每源条目（置顶 / 归档 / 备注名 / 备注 / 分组归属）按 updatedAt 判新旧：远端较新整条采用远端，
// 本地较新保留本地，双方时间戳相同（含旧版无时间戳备份）逐字段并集；空条目（清空组织信息）自然成为删除。
export function mergeSourceOrganization(localRaw: string | null, incomingRaw: string): string {
  type MergedEntry = {
    pinned: boolean;
    archived: boolean;
    alias: string;
    note: string;
    groupIds: string[];
    updatedAt: number;
  };
  type OrgGroups = { id: string; name: string };
  const parse = (s: string | null) => {
    try {
      const v = s ? JSON.parse(s) : null;
      return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : { version: 1, groups: [], entries: {} };
    } catch {
      return { version: 1, groups: [], entries: {} };
    }
  };
  const entriesOf = (o: Record<string, unknown>): Record<string, unknown> =>
    o.entries && typeof o.entries === "object" && !Array.isArray(o.entries) ? (o.entries as Record<string, unknown>) : {};
  const groupsOf = (o: Record<string, unknown>): OrgGroups[] =>
    (Array.isArray(o.groups) ? o.groups : []).filter((g): g is OrgGroups => {
      const gg = g as Record<string, unknown> | null;
      return !!gg && typeof gg === "object" && typeof gg.id === "string" && !!gg.id
        && /^group-[0-9a-f]{16}$/.test(gg.id)
        && typeof gg.name === "string" && gg.name.trim().length > 0 && gg.name.length <= 32;
    });
  const local = parse(localRaw);
  const incoming = parse(incomingRaw);
  const L = { groups: groupsOf(local), entries: entriesOf(local) };
  const I = { groups: groupsOf(incoming), entries: entriesOf(incoming) };
  const gkey = (n: string) => n.normalize("NFKC").toLowerCase();

  // 合并分组：本地优先，同名/同 id 归一，远端独有分组追加（保留本地新增，避免误删）。
  const outGroups = [...L.groups];
  const idSet = new Set(outGroups.map((g) => g.id));
  const keyToId = new Map(outGroups.map((g) => [gkey(g.name), g.id]));
  const idRemap = new Map<string, string>();
  for (const g of I.groups) {
    if (idSet.has(g.id)) {
      idRemap.set(g.id, g.id);
      continue;
    }
    const k = gkey(g.name);
    if (keyToId.has(k)) {
      idRemap.set(g.id, keyToId.get(k)!);
      continue;
    }
    outGroups.push({ id: g.id, name: g.name });
    idSet.add(g.id);
    keyToId.set(k, g.id);
    idRemap.set(g.id, g.id);
  }
  const validIds = new Set(outGroups.map((g) => g.id));

  const readEntry = (raw: unknown): MergedEntry | null => {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
    const e = raw as Record<string, unknown>;
    const rawIds = Array.isArray(e.groupIds) && e.groupIds.length
      ? e.groupIds
      : (typeof e.groupId === "string" ? [e.groupId] : []);
    const groupIds: string[] = [];
    for (const g of rawIds) {
      if (typeof g === "string" && g && !groupIds.includes(g)) groupIds.push(g);
    }
    const updatedAt = typeof e.updatedAt === "number" && Number.isFinite(e.updatedAt) && e.updatedAt > 0
      ? Math.floor(e.updatedAt)
      : 0;
    return {
      pinned: e.pinned === true,
      archived: e.archived === true,
      alias: typeof e.alias === "string" ? e.alias.replace(/[\r\n\t]+/g, " ").replace(/\s+/g, " ").trim().slice(0, 40) : "",
      note: typeof e.note === "string" ? e.note.slice(0, 240) : "",
      groupIds,
      updatedAt,
    };
  };
  const unionEntry = (a: MergedEntry, b: MergedEntry): MergedEntry => ({
    pinned: a.pinned || b.pinned,
    archived: a.archived || b.archived,
    alias: a.alias || b.alias,
    note: a.note || b.note,
    groupIds: [...new Set([...a.groupIds, ...b.groupIds])],
    updatedAt: Math.max(a.updatedAt, b.updatedAt),
  });

  // 合并条目：按 sourceId 并集；较新时间戳整条胜出，同戳逐字段并集（本地优先）。
  const outEntries: Record<string, unknown> = {};
  for (const sid of new Set([...Object.keys(L.entries), ...Object.keys(I.entries)])) {
    const l = readEntry(L.entries[sid]);
    const r = readEntry(I.entries[sid]);
    if (!l && !r) continue;
    const merged = !l ? r! : !r ? l : r.updatedAt > l.updatedAt ? r : l.updatedAt > r.updatedAt ? l : unionEntry(l, r);
    const ids: string[] = [];
    for (const gid of merged.groupIds) {
      const mapped = idRemap.get(gid) ?? gid;
      if (validIds.has(mapped) && !ids.includes(mapped)) ids.push(mapped);
    }
    const groupId = ids[0] ?? null;
    if (!merged.pinned && !merged.archived && !merged.alias && !merged.note && groupId === null) continue;
    outEntries[sid] = {
      pinned: merged.pinned,
      ...(merged.archived ? { archived: true } : {}),
      ...(merged.alias ? { alias: merged.alias } : {}),
      note: merged.note,
      groupId,
      ...(ids.length > 1 ? { groupIds: ids } : {}),
      ...(merged.updatedAt > 0 ? { updatedAt: merged.updatedAt } : {}),
    };
  }
  return JSON.stringify({ version: 1, groups: outGroups, entries: outEntries });
}
