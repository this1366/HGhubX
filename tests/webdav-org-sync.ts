import assert from "node:assert/strict";
import { mergeSourceOrganization } from "../src/features/sync/webdavOrgMerge";
import { STORAGE_KEYS } from "../src/shared/storage/storage";
import {
  deleteSourceGroup,
  organizationEntry,
  readSourceOrganization,
  saveSourceGroup,
  updateOrganizationEntry,
  updateSourceOrganization,
} from "../src/shared/model/sourceOrganization";

type StoredEntry = {
  pinned?: boolean;
  archived?: boolean;
  alias?: string;
  note?: string;
  groupId?: string | null;
  groupIds?: string[];
  updatedAt?: number;
};

export function runWebdavOrgSyncTests(): { passed: number; scenarios: string[] } {
  const scenarios: string[] = [];
  const run = (name: string, fn: () => void) => {
    fn();
    scenarios.push(name);
  };

  const backing = new Map<string, string>();
  const prevLocalStorage = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  const prevWindow = Object.getOwnPropertyDescriptor(globalThis, "window");
  const setup = () => {
    backing.clear();
    Object.defineProperty(globalThis, "localStorage", {
      configurable: true,
      value: {
        getItem: (k: string) => backing.get(k) ?? null,
        setItem: (k: string, v: string) => { backing.set(k, String(v)); },
        removeItem: (k: string) => { backing.delete(k); },
        clear: () => { backing.clear(); },
      },
    });
    Object.defineProperty(globalThis, "window", {
      configurable: true,
      value: { dispatchEvent: () => true, addEventListener: () => {}, removeEventListener: () => {} },
    });
  };
  const storedEntries = () => {
    const raw = backing.get(STORAGE_KEYS.sourceOrganization);
    return (raw ? JSON.parse(raw) : { entries: {} }) as { entries: Record<string, StoredEntry> };
  };
  const merge = (local: unknown, incoming: unknown) =>
    JSON.parse(mergeSourceOrganization(JSON.stringify(local), JSON.stringify(incoming))) as {
      groups: { id: string; name: string }[];
      entries: Record<string, StoredEntry>;
    };

  try {
    run("org edits stamp updatedAt and cleared entries stay as tombstones", () => {
      setup();
      updateSourceOrganization((prev) => updateOrganizationEntry(prev, "src-a", { pinned: true }));
      const first = storedEntries().entries["src-a"];
      assert.equal(first?.pinned, true);
      assert.ok(typeof first?.updatedAt === "number" && first.updatedAt > 0, "pin must stamp updatedAt");

      updateSourceOrganization((prev) => updateOrganizationEntry(prev, "src-a", { alias: "别名 A" }));
      const second = storedEntries().entries["src-a"];
      assert.equal(second?.alias, "别名 A");
      assert.ok((second?.updatedAt ?? 0) > (first?.updatedAt ?? 0), "each edit bumps updatedAt");

      // 取消置顶 + 清空别名/备注 → 条目退化为仅含 updatedAt 的墓碑，仍可读回。
      updateSourceOrganization((prev) => updateOrganizationEntry(prev, "src-a", { pinned: false, alias: "", note: "" }));
      const cleared = storedEntries().entries["src-a"];
      assert.equal(cleared?.pinned, false);
      assert.equal(cleared?.alias, undefined);
      assert.ok((cleared?.updatedAt ?? 0) > (second?.updatedAt ?? 0), "clearing must still bump updatedAt");
      const read = readSourceOrganization();
      assert.equal(organizationEntry(read, "src-a").pinned, false);
      assert.ok((organizationEntry(read, "src-a").updatedAt ?? 0) > 0, "tombstone survives a read round-trip");
    });

    run("merge keeps remote entry when it is newer", () => {
      const out = merge(
        { version: 1, groups: [], entries: { a: { pinned: false, alias: "旧", note: "", groupId: null, updatedAt: 100 } } },
        { version: 1, groups: [], entries: { a: { pinned: true, archived: true, alias: "新", note: "远端备注", groupId: null, updatedAt: 200 } } },
      );
      assert.deepEqual(out.entries.a, {
        pinned: true, archived: true, alias: "新", note: "远端备注", groupId: null, updatedAt: 200,
      });
    });

    run("merge keeps local newer edits and removals over older cloud values", () => {
      const cleared = merge(
        { version: 1, groups: [], entries: { a: { pinned: false, archived: false, alias: "", note: "", groupId: null, updatedAt: 300 } } },
        { version: 1, groups: [], entries: { a: { pinned: true, archived: true, alias: "旧名", note: "旧备注", groupId: null, updatedAt: 100 } } },
      );
      assert.equal(cleared.entries.a, undefined, "newer local clear must win over older remote pin/archive");

      const localNewer = merge(
        { version: 1, groups: [], entries: { a: { pinned: true, note: "本地备注", groupId: null, updatedAt: 300 } } },
        { version: 1, groups: [], entries: { a: { pinned: false, note: "远端备注", groupId: null, updatedAt: 100 } } },
      );
      assert.deepEqual(localNewer.entries.a, { pinned: true, note: "本地备注", groupId: null, updatedAt: 300 });
    });

    run("merge unions fields on equal or missing timestamps", () => {
      const out = merge(
        { version: 1, groups: [], entries: { a: { pinned: true, alias: "", note: "本地备注", groupId: null } } },
        { version: 1, groups: [], entries: { a: { pinned: false, archived: true, alias: "远端别名", note: "远端备注", groupId: null } } },
      );
      assert.deepEqual(out.entries.a, {
        pinned: true, archived: true, alias: "远端别名", note: "本地备注", groupId: null,
      });
    });

    run("merge keeps entries only present on one side", () => {
      const out = merge(
        { version: 1, groups: [], entries: { localOnly: { pinned: false, alias: "本地", note: "", groupId: null } } },
        { version: 1, groups: [], entries: { remoteOnly: { pinned: false, alias: "远端", note: "", groupId: null } } },
      );
      assert.equal(out.entries.localOnly?.alias, "本地");
      assert.equal(out.entries.remoteOnly?.alias, "远端");
    });

    run("merge remaps groupIds and output parses through readSourceOrganization", () => {
      setup();
      const gA = "group-aaaaaaaaaaaaaaaa";
      const gB = "group-bbbbbbbbbbbbbbbb";
      const gC = "group-cccccccccccccccc";
      const out = merge(
        {
          version: 1,
          groups: [{ id: gA, name: "主分组" }],
          entries: { a: { pinned: false, note: "", groupId: gA, updatedAt: 10 } },
        },
        {
          version: 1,
          groups: [{ id: gB, name: "主分组" }, { id: gC, name: "备份" }],
          entries: {
            a: {
              pinned: true, archived: true, alias: "远端别名", note: "远端备注",
              groupId: gB, groupIds: [gB, gC], updatedAt: 20,
            },
          },
        },
      );
      // 同名分组归并到本地 id，远端条目较新 → 整条采用并收敛 groupIds。
      assert.deepEqual(out.groups, [{ id: gA, name: "主分组" }, { id: gC, name: "备份" }]);
      assert.deepEqual(out.entries.a, {
        pinned: true, archived: true, alias: "远端别名", note: "远端备注",
        groupId: gA, groupIds: [gA, gC], updatedAt: 20,
      });

      backing.set(STORAGE_KEYS.sourceOrganization, JSON.stringify(out));
      const read = readSourceOrganization();
      const entry = organizationEntry(read, "a");
      assert.equal(entry.pinned, true);
      assert.equal(entry.archived, true);
      assert.equal(entry.alias, "远端别名");
      assert.deepEqual(entry.groupIds, [gA, gC]);
      assert.equal(entry.updatedAt, 20);
      assert.equal(read.groups.length, 2);
    });

    run("merge drops invalid remote groups and dangling group references", () => {
      setup();
      const gOk = "group-aaaaaaaaaaaaaaaa";
      const out = merge(
        { version: 1, groups: [{ id: gOk, name: "有效" }], entries: {} },
        {
          version: 1,
          groups: [{ id: "bad-id", name: "无效 ID" }, { id: "group-bbbbbbbbbbbbbbbb", name: " " }],
          entries: { a: { pinned: true, note: "", groupId: "bad-id", updatedAt: 5 } },
        },
      );
      assert.deepEqual(out.groups, [{ id: gOk, name: "有效" }]);
      assert.deepEqual(out.entries.a, { pinned: true, note: "", groupId: null, updatedAt: 5 });
      backing.set(STORAGE_KEYS.sourceOrganization, JSON.stringify(out));
      assert.equal(organizationEntry(readSourceOrganization(), "a").pinned, true);
    });

    run("group rename and delete stamp group updatedAt and write tombstones", () => {
      setup();
      const gid = "group-1111111111111111";
      updateSourceOrganization(() => ({ groups: [{ id: gid, name: "旧分组" }], entries: new Map() }));
      const first = (JSON.parse(backing.get(STORAGE_KEYS.sourceOrganization) || "{}") as {
        groups: { id: string; name: string; updatedAt?: number }[];
      }).groups[0];
      assert.equal(first?.name, "旧分组");
      assert.ok((first?.updatedAt ?? 0) > 0, "new group must stamp updatedAt");

      updateSourceOrganization((prev) => updateOrganizationEntry(prev, "src-1", { groupId: gid }));
      updateSourceOrganization((prev) => saveSourceGroup(prev, gid, "新分组"));
      const renamed = JSON.parse(backing.get(STORAGE_KEYS.sourceOrganization) || "{}") as {
        groups: { id: string; name: string; updatedAt?: number }[];
      };
      assert.equal(renamed.groups[0]?.name, "新分组");
      assert.ok((renamed.groups[0]?.updatedAt ?? 0) > (first?.updatedAt ?? 0), "rename bumps group updatedAt");

      updateSourceOrganization((prev) => deleteSourceGroup(prev, gid));
      const deleted = JSON.parse(backing.get(STORAGE_KEYS.sourceOrganization) || "{}") as {
        groups: { id: string }[];
        deletedGroups?: Record<string, number>;
      };
      assert.equal(deleted.groups.length, 0);
      assert.ok((deleted.deletedGroups?.[gid] ?? 0) > 0, "delete must keep a group tombstone");
      const read = readSourceOrganization();
      assert.equal(read.groups.length, 0);
      assert.equal(organizationEntry(read, "src-1").groupId, null);
    });

    run("merge propagates newer group rename and group deletion", () => {
      const gid = "group-2222222222222222";
      const renamed = merge(
        { version: 1, groups: [{ id: gid, name: "旧名", updatedAt: 100 }], entries: {} },
        { version: 1, groups: [{ id: gid, name: "远端新名", updatedAt: 200 }], entries: {} },
      );
      assert.deepEqual(renamed.groups, [{ id: gid, name: "远端新名", updatedAt: 200 }]);
      assert.equal((renamed as { deletedGroups?: Record<string, number> }).deletedGroups, undefined);

      const staleRename = merge(
        { version: 1, groups: [{ id: gid, name: "本地新名", updatedAt: 300 }], entries: {} },
        { version: 1, groups: [{ id: gid, name: "远端旧名", updatedAt: 200 }], entries: {} },
      );
      assert.deepEqual(staleRename.groups, [{ id: gid, name: "本地新名", updatedAt: 300 }]);

      const removed = merge(
        {
          version: 1,
          groups: [{ id: gid, name: "组", updatedAt: 100 }],
          entries: { a: { pinned: true, note: "", groupId: gid, updatedAt: 100 } },
        },
        { version: 1, groups: [], entries: {}, deletedGroups: { [gid]: 400 } },
      );
      assert.equal(removed.groups.length, 0);
      assert.equal((removed as { deletedGroups?: Record<string, number> }).deletedGroups?.[gid], 400);
      assert.equal(removed.entries.a?.groupId, null);
      assert.equal(removed.entries.a?.pinned, true);
    });
  } finally {
    if (prevLocalStorage) Object.defineProperty(globalThis, "localStorage", prevLocalStorage);
    else delete (globalThis as { localStorage?: Storage }).localStorage;
    if (prevWindow) Object.defineProperty(globalThis, "window", prevWindow);
    else delete (globalThis as { window?: unknown }).window;
  }

  return { passed: scenarios.length, scenarios };
}
