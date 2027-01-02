// WebDAV 云端恢复合并：source_organization（分组 + 每源组织信息）的多端非破坏合并；纯 JSON 字符串处理，独立成模块便于单测。
// 分组按 id 合并：每个分组带 updatedAt（新建/改名时间）与删除墓碑（deletedGroups），较新的一端胜出，
// 因此分组重命名与删除可以跨设备传播；旧版无时间戳分组仍按 id/同名归并、本地优先，保持向后兼容。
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
  type GroupRecord = { id: string; name: string; updatedAt: number; deleted: boolean };
  const MAX_TOMBSTONES = 200;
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
  const stampOf = (v: unknown): number =>
    typeof v === "number" && Number.isFinite(v) && v > 0 ? Math.floor(v) : 0;
  const groupsOf = (o: Record<string, unknown>): GroupRecord[] =>
    (Array.isArray(o.groups) ? o.groups : []).filter((g): g is { id: string; name: string; updatedAt?: unknown } => {
      const gg = g as Record<string, unknown> | null;
      return !!gg && typeof gg === "object" && typeof gg.id === "string" && !!gg.id
        && /^group-[0-9a-f]{16}$/.test(gg.id)
        && typeof gg.name === "string" && gg.name.trim().length > 0 && gg.name.length <= 32;
    }).map((g) => ({ id: g.id, name: g.name, updatedAt: stampOf((g as { updatedAt?: unknown }).updatedAt), deleted: false }));
  const deletedOf = (o: Record<string, unknown>): Record<string, number> => {
    const out: Record<string, number> = {};
    const raw = o.deletedGroups;
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return out;
    for (const [id, ts] of Object.entries(raw as Record<string, unknown>)) {
      if (/^group-[0-9a-f]{16}$/.test(id)) {
        const t = stampOf(ts);
        if (t > 0) out[id] = t;
      }
    }
    return out;
  };
  const local = parse(localRaw);
  const incoming = parse(incomingRaw);
  const L = { groups: groupsOf(local), entries: entriesOf(local), deleted: deletedOf(local) };
  const I = { groups: groupsOf(incoming), entries: entriesOf(incoming), deleted: deletedOf(incoming) };
  const gkey = (n: string) => n.normalize("NFKC").toLowerCase();

  const sideRecord = (side: { groups: GroupRecord[]; deleted: Record<string, number> }, id: string): GroupRecord | null => {
    const live = side.groups.find((g) => g.id === id);
    if (live) return live;
    const ts = side.deleted[id];
    return ts ? { id, name: "", updatedAt: ts, deleted: true } : null;
  };

  // 逐 id 合并分组记录：时间戳较新者胜出；同戳优先保留存活分组（避免误删），再平手本地优先。
  const allGroupIds = new Set<string>([
    ...L.groups.map((g) => g.id),
    ...I.groups.map((g) => g.id),
    ...Object.keys(L.deleted),
    ...Object.keys(I.deleted),
  ]);
  const tombstones: Record<string, number> = {};
  const liveGroups: (GroupRecord & { localOrder: number; remoteOrder: number })[] = [];
  for (const id of allGroupIds) {
    const l = sideRecord(L, id);
    const r = sideRecord(I, id);
    if (!l && !r) continue;
    let winner: GroupRecord;
    if (!l) winner = r!;
    else if (!r) winner = l;
    else if (r.updatedAt > l.updatedAt) winner = r;
    else if (l.updatedAt > r.updatedAt) winner = l;
    else if (l.deleted !== r.deleted) winner = l.deleted ? r : l;
    else winner = l;
    if (winner.deleted) {
      tombstones[id] = Math.max(winner.updatedAt, 1);
    } else {
      liveGroups.push({
        ...winner,
        localOrder: L.groups.findIndex((g) => g.id === id),
        remoteOrder: I.groups.findIndex((g) => g.id === id),
      });
    }
  }

  // 同名分组归并：较新的分组保留 id，其余 id 映射到它并写墓碑，避免多端各自创建同名分组后重复。
  const orderOf = (g: { localOrder: number; remoteOrder: number }) =>
    (g.localOrder >= 0 ? g.localOrder : 1000 + (g.remoteOrder >= 0 ? g.remoteOrder : 1000));
  liveGroups.sort((a, b) => b.updatedAt - a.updatedAt || orderOf(a) - orderOf(b));
  const idRemap = new Map<string, string>();
  const keptByName = new Map<string, string>();
  const outGroups: { id: string; name: string; updatedAt: number }[] = [];
  for (const g of liveGroups) {
    const key = gkey(g.name);
    const kept = keptByName.get(key);
    if (kept && kept !== g.id) {
      idRemap.set(g.id, kept);
      tombstones[g.id] = Math.max(tombstones[g.id] ?? 0, g.updatedAt, 1);
      continue;
    }
    keptByName.set(key, g.id);
    idRemap.set(g.id, g.id);
    // 本地已有的同名旧分组保持原输出顺序，其余按新分组追加。
    outGroups.push({ id: g.id, name: g.name, updatedAt: g.updatedAt });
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

  // 输出分组：本地已有分组的相对顺序不变，其余按合并后的顺序追加；含 updatedAt 且 >0 才写出。
  const groupById = new Map(outGroups.map((g) => [g.id, g]));
  const ordered: { id: string; name: string; updatedAt: number }[] = [];
  const emitted = new Set<string>();
  for (const g of L.groups) {
    const keptId = idRemap.get(g.id) ?? g.id;
    const kept = groupById.get(keptId);
    if (kept && !emitted.has(keptId)) {
      emitted.add(keptId);
      ordered.push(kept);
    }
  }
  for (const g of outGroups) {
    if (!emitted.has(g.id)) {
      emitted.add(g.id);
      ordered.push(g);
    }
  }
  const finalGroups = ordered.map((g) => ({
    id: g.id,
    name: g.name,
    ...(g.updatedAt > 0 ? { updatedAt: g.updatedAt } : {}),
  }));
  // 墓碑只保留当前不存在的分组，并按时间保留最近 200 条。
  for (const g of finalGroups) delete tombstones[g.id];
  const tombstoneEntries = Object.entries(tombstones)
    .filter(([id, ts]) => !!id && ts > 0)
    .sort((a, b) => b[1] - a[1])
    .slice(0, MAX_TOMBSTONES);
  const deletedGroups = Object.fromEntries(tombstoneEntries);
  return JSON.stringify({
    version: 1,
    groups: finalGroups,
    entries: outEntries,
    ...(Object.keys(deletedGroups).length ? { deletedGroups } : {}),
  });
}
