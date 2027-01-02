import { useEffect, useMemo, useRef, useState } from "react";
import { api, platform, type InstalledSourceSummary } from "../../shared/api/api";
import type { HubUploadResult } from "../../shared/api/types";
import { formatUserError } from "../../shared/api/errorFormat";
import { tryWebShareFile } from "../../shared/diagnostics/playbackDiagnostics";
import { isDemoOfflineSource } from "../../shared/lib/demoSource";
import {
  EMPTY_ORGANIZATION, groupIdsOf, organizationEntry, readSourceOrganization, sourceDisplayName,
  type SourceOrganization,
} from "../../shared/model/sourceOrganization";
import { N_, tr, trDynamic } from "../../shared/i18n";
import { useToast } from "../../shared/model/store";
import { Button, Input, TextArea } from "../../shared/ui/ios/controls";
import { Loader } from "../../shared/ui/ios/effects";
import { IChevronDown, IChevronUp } from "../../shared/ui/icons";
import { DialogHeader, Modal } from "../../shared/ui/ui";
import SourceCheckbox from "../settings/SourceCheckbox";

const MAX_UPLOAD_BYTES = 2 * 1024 * 1024;

/** 本地已安装源按自定义分组的展示桶；属于多个分组的源会在每个分组中出现。 */
function groupBuckets(sources: InstalledSourceSummary[], organization: SourceOrganization) {
  const used = new Set<string>();
  const groups = organization.groups
    .map((group) => ({
      id: group.id,
      name: group.name,
      sources: sources.filter((source) => groupIdsOf(organizationEntry(organization, source.id)).includes(group.id)),
    }))
    .filter((group) => group.sources.length > 0);
  for (const group of groups) {
    for (const source of group.sources) used.add(source.id);
  }
  const ungrouped = sources.filter((source) => !used.has(source.id));
  return { groups, ungrouped };
}

/** 上传单源包到源广场；PoW 挑战与提交由 Rust 侧固定 origin 完成。
 *  支持三种选取方式：按本地分组整组勾选、单个勾选、全选批量上传。 */
export default function HubUploadModal({
  open,
  onClose,
  onUploaded,
}: {
  open: boolean;
  onClose: () => void;
  onUploaded: () => void;
}) {
  const toast = useToast();
  const fileRef = useRef<HTMLInputElement>(null);
  const [input, setInput] = useState("");
  const [fileName, setFileName] = useState("");
  const [authorNote, setAuthorNote] = useState("");
  const [manageToken, setManageToken] = useState("");
  const [isAdult, setIsAdult] = useState(false);
  const [allowReplaceSignature, setAllowReplaceSignature] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [result, setResult] = useState<HubUploadResult | null>(null);

  const [localLoading, setLocalLoading] = useState(false);
  const [localSources, setLocalSources] = useState<InstalledSourceSummary[]>([]);
  const [organization, setOrganization] = useState<SourceOrganization>(EMPTY_ORGANIZATION);
  /** 分组视图：all = 全部（含分组头），ungrouped = 未分组，其余为具体分组 id。 */
  const [groupView, setGroupView] = useState<"all" | "ungrouped" | string>("all");
  /** all 视图内已展开的分组（含未分组块的 "ungrouped" 键）；默认全部折叠。 */
  const [expandedGroups, setExpandedGroups] = useState<Set<string>>(new Set());
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());
  const [localProgress, setLocalProgress] = useState<{ done: number; total: number } | null>(null);
  const [saveBusy, setSaveBusy] = useState(false);

  useEffect(() => {
    if (!open) return;
    setError("");
    setResult(null);
    setLocalProgress(null);
    setSelectedIds(new Set());
    setGroupView("all");
    setExpandedGroups(new Set());
    let alive = true;
    setLocalLoading(true);
    api.sourceState()
      .then((snap) => {
        if (!alive) return;
        // 演示离线源不参与上传
        setLocalSources((snap.sources ?? []).filter((source) => !isDemoOfflineSource(source)));
        setOrganization(readSourceOrganization());
      })
      .catch(() => { if (alive) setLocalSources([]); })
      .finally(() => { if (alive) setLocalLoading(false); });
    return () => { alive = false; };
  }, [open]);

  const buckets = useMemo(
    () => groupBuckets(localSources, organization),
    [localSources, organization],
  );
  const displayName = (source: InstalledSourceSummary) => sourceDisplayName(source, organization);
  const visibleSources = useMemo(() => {
    if (groupView === "all") return localSources;
    if (groupView === "ungrouped") return buckets.ungrouped;
    return buckets.groups.find((group) => group.id === groupView)?.sources ?? [];
  }, [groupView, localSources, buckets]);
  const visibleIds = useMemo(() => visibleSources.map((source) => source.id), [visibleSources]);
  const allVisibleSelected = visibleIds.length > 0 && visibleIds.every((id) => selectedIds.has(id));

  const toggleOne = (id: string) => {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id); else next.add(id);
      return next;
    });
  };
  /** 整组勾选/取消：组内全部已选则整组移除，否则整组加入。 */
  const toggleGroup = (ids: string[]) => {
    if (!ids.length) return;
    setSelectedIds((prev) => {
      const next = new Set(prev);
      const all = ids.every((id) => next.has(id));
      for (const id of ids) {
        if (all) next.delete(id); else next.add(id);
      }
      return next;
    });
  };
  /** 展开/折叠一个分组块（默认折叠）。 */
  const toggleGroupExpanded = (key: string) => {
    setExpandedGroups((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key); else next.add(key);
      return next;
    });
  };
  /** 全选/取消当前分组视图内的源（不影响其他分组已选）。 */
  const toggleAll = () => {
    if (!visibleIds.length) return;
    setSelectedIds((prev) => {
      const next = new Set(prev);
      const all = visibleIds.every((id) => next.has(id));
      for (const id of visibleIds) {
        if (all) next.delete(id); else next.add(id);
      }
      return next;
    });
  };

  const pickFile = async (file?: File) => {
    if (!file || busy) return;
    setError("");
    if (file.size > MAX_UPLOAD_BYTES) {
      setError(tr("hub.uploadTooLarge"));
      return;
    }
    try {
      setInput(await file.text());
      setFileName(file.name);
      setResult(null);
    } catch {
      setError(tr("error.hubUploadFailed"));
    }
  };

  const submit = async () => {
    const text = input.trim();
    if (!text) {
      setError(tr("hub.uploadEmpty"));
      return;
    }
    if (new TextEncoder().encode(text).length > MAX_UPLOAD_BYTES) {
      setError(tr("hub.uploadTooLarge"));
      return;
    }
    setBusy(true);
    setError("");
    try {
      const res = await api.hubUploadSource({
        packageInput: text,
        authorNote: authorNote.trim(),
        manageToken: manageToken.trim(),
        isAdult,
        allowReplaceSignature,
      });
      setResult(res);
      toast(
        res.status === "public"
          ? tr("hub.uploadSuccess", res.slug ?? "", res.version ?? "")
          : tr("hub.uploadPending", res.slug ?? "", res.version ?? ""),
        "ok",
      );
      onUploaded();
    } catch (err) {
      const message = formatUserError(err);
      setError(message);
      if (message === tr("error.hubSignatureOverrideNeeded")) setAllowReplaceSignature(true);
    } finally {
      setBusy(false);
    }
  };

  /** 批量上传本地已选源：逐个导出包 JSON 后走同一上传通道，出错即停并保留已完成计数。 */
  const submitLocal = async () => {
    const ids = localSources.filter((source) => selectedIds.has(source.id)).map((source) => source.id);
    if (!ids.length || busy) return;
    setBusy(true);
    setError("");
    setResult(null);
    setLocalProgress({ done: 0, total: ids.length });
    let ok = 0;
    let skipped = 0;
    let failure = "";
    try {
      for (const [index, id] of ids.entries()) {
        setLocalProgress({ done: index, total: ids.length });
        let pkg = "";
        try {
          pkg = await api.sourceExportPackage(id);
        } catch {
          skipped++;
          continue;
        }
        if (!pkg.trim() || new TextEncoder().encode(pkg).length > MAX_UPLOAD_BYTES) {
          skipped++;
          continue;
        }
        try {
          await api.hubUploadSource({
            packageInput: pkg,
            authorNote: authorNote.trim(),
            manageToken: manageToken.trim(),
            isAdult,
            allowReplaceSignature,
          });
          ok++;
        } catch (err) {
          failure = formatUserError(err);
          break;
        }
      }
      if (failure) {
        setError(tr("hub.uploadLocalPartial", ok, ids.length, failure));
      } else {
        toast(tr("hub.uploadLocalSummary", ok, skipped), "ok");
        setSelectedIds(new Set());
        onUploaded();
      }
    } finally {
      setBusy(false);
      setLocalProgress(null);
    }
  };

  const submitLocalDisabled = busy || saveBusy || selectedIds.size === 0;

  /** 保存本地：所选源合并导出为单个可再导入的合集 JSON 文件，并按平台调起系统分享/保存（与「导出诊断日志」同链路）。 */
  const saveLocal = async () => {
    const ids = localSources.filter((source) => selectedIds.has(source.id)).map((source) => source.id);
    if (!ids.length || busy || saveBusy) return;
    setSaveBusy(true);
    setError("");
    setResult(null);
    const title = tr("hub.uploadLocalShareTitle");
    try {
      // Android 由前端 AppBridge 拉起分享，其余平台在 Rust 侧按平台定位/分享
      const res = await api.sourceExportPackageFile(ids, platform !== "android", title);
      if (platform === "android") {
        // Android WebView 无 Web Share 文件支持，优先走 MainActivity.AppBridge.shareFile（FileProvider + ACTION_SEND）；
        // 必须以 bridge 对象作为 receiver 调用，拆出方法引用直接调用会抛 `TypeError: Illegal invocation`。
        const androidBridge = (window as Window & { __HG_ANDROID__?: { shareFile?: (path: string, title: string) => boolean | string } }).__HG_ANDROID__;
        let androidShareErr = "";
        if (res.path && androidBridge && typeof androidBridge.shareFile === "function") {
          try {
            const ret = androidBridge.shareFile(res.path, title);
            if (ret === true || ret === "ok") {
              toast(tr("hub.uploadLocalShareOpened", ids.length), "ok");
              return;
            }
            if (typeof ret === "string" && ret.startsWith("err:")) androidShareErr = ret.slice(4);
          } catch (err) {
            androidShareErr = err instanceof Error ? err.message : String(err);
          }
        }
        const webShare = await tryWebShareFile(res.filename, res.content, title);
        if (webShare === "shared") {
          toast(tr("hub.uploadLocalShareOpened", ids.length), "ok");
          return;
        }
        if (webShare === "cancelled") return;
        if (androidShareErr) throw new Error(androidShareErr);
        // 导出文件位于应用私有缓存目录，WebView 中 <a download> 不会真正保存文件，分享失败直接报错
        if (res.path) throw new Error(res.nativeError ? trDynamic(res.nativeError) : tr("hub.uploadLocalSaveFailed"));
      }
      if (res.nativeOpened) {
        toast(
          platform === "ios" || platform === "harmony"
            ? tr("hub.uploadLocalShareOpened", ids.length)
            : tr("hub.uploadLocalSavedRevealed"),
          "ok",
        );
        return;
      }
      throw new Error(res.nativeError ? trDynamic(res.nativeError) : tr("hub.uploadLocalSaveFailed"));
    } catch (err) {
      setError(formatUserError(err, N_("hub.uploadLocalSaveFailed")));
    } finally {
      setSaveBusy(false);
    }
  };

  return (
    <Modal open={open} onClose={onClose} label={tr("hub.uploadTitle")} width={520} dismissible={!busy}>
      <DialogHeader title={tr("hub.uploadTitle")} onClose={onClose} closeDisabled={busy} />
      <div className="p-4 flex flex-col gap-3">
        {localLoading ? (
          <p className="text-[12px] text-mut m-0" role="status">{tr("hub.uploadLocalLoading")}</p>
        ) : (
          <div className="flex flex-col gap-2">
            <div className="flex items-center justify-between gap-2 flex-wrap">
              <strong className="text-[13px] text-on">{tr("hub.uploadLocalTitle")}</strong>
              {localSources.length > 0 && (
                <span className="flex items-center gap-2">
                  <span className="text-[11px] text-mut">{tr("hub.uploadLocalSelected", selectedIds.size)}</span>
                  <Button
                    type="button"
                    variant="secondary"
                    disabled={busy}
                    onClick={toggleAll}
                    className="min-h-[28px] text-[12px]"
                  >
                    {allVisibleSelected
                      ? tr("hub.uploadLocalNone")
                      : tr("hub.uploadLocalAll")}
                  </Button>
                </span>
              )}
            </div>
            {organization.groups.length > 0 && (
              <div className="flex items-center gap-1.5 flex-wrap" role="group" aria-label={tr("hub.uploadLocalGroupFilter")}>
                <Button
                  type="button"
                  variant={groupView === "all" ? "primary" : "secondary"}
                  disabled={busy}
                  onClick={() => setGroupView("all")}
                  className="min-h-[26px] text-[11px] px-2"
                >
                  {tr("hub.uploadLocalGroupAll")}
                </Button>
                {organization.groups.map((group) => (
                  <Button
                    key={group.id}
                    type="button"
                    variant={groupView === group.id ? "primary" : "secondary"}
                    disabled={busy}
                    onClick={() => setGroupView(group.id)}
                    className="min-h-[26px] text-[11px] px-2"
                  >
                    {group.name}
                  </Button>
                ))}
                <Button
                  type="button"
                  variant={groupView === "ungrouped" ? "primary" : "secondary"}
                  disabled={busy}
                  onClick={() => setGroupView("ungrouped")}
                  className="min-h-[26px] text-[11px] px-2"
                >
                  {tr("hub.uploadLocalUngrouped")}
                </Button>
              </div>
            )}
            {localSources.length === 0 || visibleSources.length === 0 ? (
              <p className="text-[11px] text-mut m-0">{tr("hub.uploadLocalEmpty")}</p>
            ) : (
              <div className="flex flex-col gap-1.5 max-h-56 overflow-y-auto scroll-y rounded-lg border border-[var(--ios-edge)] p-2">
                {groupView === "all" && buckets.groups.map((group) => {
                  const ids = group.sources.map((source) => source.id);
                  const allSelected = ids.every((id) => selectedIds.has(id));
                  const expanded = expandedGroups.has(group.id);
                  return (
                    <div key={group.id} className="flex flex-col gap-1">
                      <div className="flex items-center gap-1 py-0.5">
                        <label className="flex items-center gap-2 flex-1 min-w-0 cursor-pointer">
                          <SourceCheckbox
                            checked={allSelected}
                            disabled={busy}
                            onChange={() => toggleGroup(ids)}
                          />
                          <span className="text-[12px] font-semibold text-on truncate">{group.name}</span>
                          <span className="text-[11px] text-mut">{tr("hub.uploadLocalGroupCount", group.sources.length)}</span>
                        </label>
                        <button
                          type="button"
                          aria-expanded={expanded}
                          aria-label={group.name}
                          disabled={busy}
                          onClick={() => toggleGroupExpanded(group.id)}
                          className="p-1 rounded-full text-mut pressable shrink-0"
                        >
                          {expanded ? <IChevronUp size={14} /> : <IChevronDown size={14} />}
                        </button>
                      </div>
                      {expanded && group.sources.map((source) => (
                        <label key={`${group.id}-${source.id}`} className="flex items-center gap-2 pl-5 py-0.5 cursor-pointer">
                          <SourceCheckbox
                            checked={selectedIds.has(source.id)}
                            disabled={busy}
                            onChange={() => toggleOne(source.id)}
                          />
                          <span className="text-[12px] text-on truncate flex-1 min-w-0">{displayName(source)}</span>
                          <span className="text-[11px] text-mut shrink-0">v{source.version}</span>
                        </label>
                      ))}
                    </div>
                  );
                })}
                {(groupView === "all" || groupView === "ungrouped") && buckets.ungrouped.length > 0 && (
                  <div className="flex flex-col gap-1">
                    {(groupView === "all" && buckets.groups.length > 0) && (() => {
                      const expanded = expandedGroups.has("ungrouped");
                      return (
                        <div className="flex items-center gap-1 py-0.5">
                          <span className="text-[12px] font-semibold text-on flex-1 min-w-0 py-0.5">{tr("hub.uploadLocalUngrouped")}</span>
                          <button
                            type="button"
                            aria-expanded={expanded}
                            aria-label={tr("hub.uploadLocalUngrouped")}
                            disabled={busy}
                            onClick={() => toggleGroupExpanded("ungrouped")}
                            className="p-1 rounded-full text-mut pressable shrink-0"
                          >
                            {expanded ? <IChevronUp size={14} /> : <IChevronDown size={14} />}
                          </button>
                        </div>
                      );
                    })()}
                    {(groupView === "ungrouped" || groupView === "all" && (buckets.groups.length === 0 || expandedGroups.has("ungrouped"))) && buckets.ungrouped.map((source) => (
                      <label key={source.id} className="flex items-center gap-2 py-0.5 cursor-pointer">
                        <SourceCheckbox
                          checked={selectedIds.has(source.id)}
                          disabled={busy}
                          onChange={() => toggleOne(source.id)}
                        />
                        <span className="text-[12px] text-on truncate flex-1 min-w-0">{displayName(source)}</span>
                        <span className="text-[11px] text-mut shrink-0">v{source.version}</span>
                      </label>
                    ))}
                  </div>
                )}
                {groupView !== "all" && groupView !== "ungrouped" && visibleSources.map((source) => (
                  <label key={source.id} className="flex items-center gap-2 py-0.5 cursor-pointer">
                    <SourceCheckbox
                      checked={selectedIds.has(source.id)}
                      disabled={busy}
                      onChange={() => toggleOne(source.id)}
                    />
                    <span className="text-[12px] text-on truncate flex-1 min-w-0">{displayName(source)}</span>
                    <span className="text-[11px] text-mut shrink-0">v{source.version}</span>
                  </label>
                ))}
              </div>
            )}
            <div className="flex items-center gap-2">
              <Button
                type="button"
                variant="primary"
                disabled={submitLocalDisabled}
                onClick={() => void submitLocal()}
                className="min-h-[32px] text-[12px] flex-1"
              >
                {busy && localProgress
                  ? tr("hub.uploadLocalProgress", localProgress.done, localProgress.total)
                  : tr("hub.uploadLocalSubmit", selectedIds.size)}
              </Button>
              <Button
                type="button"
                variant="secondary"
                disabled={submitLocalDisabled}
                onClick={() => void saveLocal()}
                className="min-h-[32px] text-[12px] flex-1"
              >
                {saveBusy ? tr("hub.uploadLocalSaving") : tr("hub.uploadLocalSave")}
              </Button>
            </div>
          </div>
        )}

        <input
          ref={fileRef}
          type="file"
          accept=".json,.hgsrc,.txt"
          className="hidden"
          onChange={(e) => void pickFile(e.target.files?.[0])}
        />
        <div className="flex items-center gap-2 flex-wrap">
          <Button
            type="button"
            variant="secondary"
            disabled={busy}
            onClick={() => fileRef.current?.click()}
            className="min-h-[32px] text-[12px]"
          >
            {tr("hub.uploadPickFile")}
          </Button>
          {fileName && <span className="text-[11px] text-mut truncate max-w-[260px]">{fileName}</span>}
        </div>
        <TextArea
          value={input}
          onChange={(e) => { setInput(e.target.value); setFileName(""); setResult(null); }}
          placeholder={tr("hub.uploadInputPlaceholder")}
          aria-label={tr("hub.uploadInputPlaceholder")}
          disabled={busy}
          rows={5}
          className="text-[12px]"
        />
        <Input
          type="password"
          autoComplete="off"
          value={manageToken}
          onChange={(e) => setManageToken(e.target.value)}
          placeholder={tr("hub.uploadManageToken")}
          aria-label={tr("hub.uploadManageToken")}
          disabled={busy}
          className="text-[12px]"
        />
        <Input
          type="text"
          value={authorNote}
          onChange={(e) => setAuthorNote(e.target.value)}
          placeholder={tr("hub.uploadAuthorNote")}
          aria-label={tr("hub.uploadAuthorNote")}
          disabled={busy}
          className="text-[12px]"
        />
        <div className="flex items-center gap-2 flex-wrap">
          <Button
            type="button"
            variant={isAdult ? "primary" : "secondary"}
            aria-pressed={isAdult}
            disabled={busy}
            onClick={() => setIsAdult((v) => !v)}
            className="min-h-[30px] text-[12px]"
          >
            {tr("hub.uploadAdult")}
          </Button>
          <Button
            type="button"
            variant={allowReplaceSignature ? "primary" : "secondary"}
            aria-pressed={allowReplaceSignature}
            disabled={busy}
            onClick={() => setAllowReplaceSignature((v) => !v)}
            className="min-h-[30px] text-[12px]"
          >
            {tr("hub.uploadAllowReplaceSignature")}
          </Button>
        </div>
        {error && <p role="alert" className="text-[12px] text-danger break-words m-0">{error}</p>}
        {result && !error && (
          <p role="status" className="text-[12px] text-primary break-words m-0">
            {result.status === "public"
              ? tr("hub.uploadSuccess", result.slug ?? "", result.version ?? "")
              : tr("hub.uploadPending", result.slug ?? "", result.version ?? "")}
          </p>
        )}
        <div className="flex justify-end gap-2">
          <Button variant="secondary" disabled={busy} onClick={onClose}>
            {tr("common.close")}
          </Button>
          <Button variant="primary" disabled={busy || !input.trim()} onClick={() => void submit()}>
            {busy && !localProgress ? <Loader className="w-4 h-4" /> : tr("hub.uploadSubmit")}
          </Button>
        </div>
      </div>
    </Modal>
  );
}
