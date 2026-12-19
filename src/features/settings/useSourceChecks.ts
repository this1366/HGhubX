import { useEffect, useState } from "react";
import { api, isAndroid, type InstalledSourceSummary } from "../../shared/api/api";
import { classifyApiError } from "../../shared/api/errorFormat";
import { STORAGE_KEYS } from "../../shared/storage/storage";

const MAX_IN_FLIGHT = 2;
type Result = "passed" | "unreachable" | "failed";
export type SourceCheckSnapshot = {
  version: string;
  installedAt: number;
  checkedAt: number;
  result: Result;
  ms: number;
  itemCount: number;
  reason?: string;
  reasonCode?: string;
};
type SourceCheck = SourceCheckSnapshot;
type SourceCheckBatch = {
  done: number;
  total: number;
  passed: number;
  phase: "running" | "stopping" | "finished" | "stopped";
};

function readChecks() {
  const checks = new Map<string, SourceCheck>();
  const raw = localStorage.getItem(STORAGE_KEYS.sourceChecks);
  if (!raw) return checks;
  const value = JSON.parse(raw);
  if (!value || value.version !== 1 || !value.results || typeof value.results !== "object" || Array.isArray(value.results)) {
    throw new Error("invalid source check snapshot");
  }
  for (const [id, entry] of Object.entries(value.results as Record<string, Partial<SourceCheck> | null>)) {
    if (entry && typeof entry.version === "string" && typeof entry.installedAt === "number"
      && typeof entry.checkedAt === "number" && entry.checkedAt > 0 && entry.checkedAt <= 8.64e15
      && (entry.result === "passed" || entry.result === "unreachable" || entry.result === "failed")
      && typeof entry.ms === "number" && typeof entry.itemCount === "number") {
      const reason = typeof entry.reason === "string" && entry.reason.trim().length > 0 && entry.reason.length <= 200
        ? entry.reason.trim()
        : undefined;
      const reasonCode = typeof entry.reasonCode === "string" && entry.reasonCode.trim().length > 0 && entry.reasonCode.length <= 96
        ? entry.reasonCode.trim()
        : undefined;
      checks.set(id, { version: entry.version, installedAt: entry.installedAt, checkedAt: entry.checkedAt,
        result: entry.result, ms: entry.ms, itemCount: entry.itemCount,
        ...(reason ? { reason } : {}), ...(reasonCode ? { reasonCode } : {}) });
    }
  }
  return checks;
}

export function readSourceChecks(): ReadonlyMap<string, SourceCheckSnapshot> {
  return readChecks();
}

export function sourceCheckFor(
  checks: ReadonlyMap<string, SourceCheckSnapshot>,
  source: InstalledSourceSummary,
): SourceCheckSnapshot | undefined {
  const entry = checks.get(source.id);
  return entry?.version === source.version && entry.installedAt === source.installedAt ? entry : undefined;
}

/**
 * 应用级长生命周期单例：托管「一键检测」批量作业，使其脱离弹窗生命周期。
 * 仅在用户点击“停止检测”或全部完成时结束；重进弹窗时由 Hook 重新订阅以回填实时进度与结果。
 * 跨平台共享同一实现，但“关闭弹窗是否中止”的行为在 Hook 层按 isAndroid 区分（非 Android 保留原有“关闭即停”）。
 */
class SourceCheckController {
  private results = new Map<string, SourceCheck>();
  private checking = new Set<string>();
  private loaded = false;
  private storageReadable = true;
  private stopRequested = false;
  private showBatch = false;
  private listeners = new Set<() => void>();
  progress: SourceCheckBatch | null = null;
  running = false;
  storageError = false;

  subscribe(listener: () => void) {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }
  private emit() { this.listeners.forEach((l) => l()); }

  getResults() { return this.results; }
  getChecking() { return this.checking; }

  ensureLoaded() {
    if (this.loaded) return;
    this.loaded = true;
    try {
      this.results = readChecks();
      this.storageError = false;
    } catch {
      this.storageReadable = false;
      this.storageError = true;
    }
    this.emit();
  }

  requestStop() {
    if (!this.running || this.stopRequested) return;
    this.stopRequested = true;
    if (this.progress) this.progress = { ...this.progress, phase: "stopping" };
    this.emit();
  }

  async start(
    selected: readonly InstalledSourceSummary[],
    installed: readonly InstalledSourceSummary[],
    showBatch: boolean,
  ) {
    // 禁止并发重复启动同批检测
    if (this.running || !selected.length) return;
    this.running = true;
    this.stopRequested = false;
    this.showBatch = showBatch;
    const progress: SourceCheckBatch = { done: 0, total: selected.length, passed: 0, phase: "running" };
    this.progress = showBatch ? { ...progress } : null;
    this.emit();
    let nextIndex = 0;

    const worker = async () => {
      while (!this.stopRequested && nextIndex < selected.length) {
        const source = selected[nextIndex++];
        this.checking.add(source.id);
        this.emit();
        const startTime = Date.now();
        let verdict: Pick<SourceCheck, "result" | "ms" | "itemCount" | "reason" | "reasonCode">;
        try {
          const response = await api.sourceTest(source.id);
          const classified = !response.ok && response.error ? classifyApiError(response.error) : null;
          const result = response.ok ? "passed" : classified?.networkish ? "unreachable" : "failed";
          verdict = {
            result,
            ms: response.ms,
            itemCount: response.itemCount,
            ...(classified ? {
              reason: classified.message,
              ...(classified.reasonCode !== "APP_ERROR" ? { reasonCode: classified.reasonCode } : {}),
            } : {}),
          };
        } catch {
          // An IPC error is not evidence that the upstream host is unreachable.
          verdict = { result: "failed", ms: Date.now() - startTime, itemCount: 0 };
        }
        this.checking.delete(source.id);
        if (this.stopRequested) { this.emit(); return; }
        const next = new Map(this.results);
        next.set(source.id, { ...verdict, version: source.version, installedAt: source.installedAt, checkedAt: Date.now() });
        this.results = next;
        progress.done++;
        if (verdict.result === "passed") progress.passed++;
        if (showBatch) this.progress = { ...progress };
        this.emit();
      }
    };

    try {
      await Promise.all(Array.from({ length: Math.min(MAX_IN_FLIGHT, selected.length) }, worker));
    } finally {
      this.running = false;
      if (showBatch) this.progress = { ...progress, phase: this.stopRequested ? "stopped" : "finished" };
      if (progress.done > 0 && this.storageReadable) {
        const entries = installed.flatMap((source) => {
          const entry = this.results.get(source.id);
          return entry && entry.version === source.version && entry.installedAt === source.installedAt
            ? [[source.id, entry] as const] : [];
        });
        try {
          localStorage.setItem(STORAGE_KEYS.sourceChecks, JSON.stringify({ version: 1, results: Object.fromEntries(entries) }));
          this.storageError = false;
        } catch { this.storageError = true; }
      }
      this.emit();
    }
  }
}

const sourceCheckController = new SourceCheckController();

/** 供非 Hook 上下文（如全局事件）安全停止。 */
export function stopSourceChecks() {
  sourceCheckController.requestStop();
}

export function useSourceChecks(open: boolean) {
  const [, force] = useState(0);

  // 订阅单例：任何进度/结果变化都会触发本组件重渲染，从而在重进弹窗时实时回填。
  useEffect(() => {
    const unsubscribe = sourceCheckController.subscribe(() => force((v) => v + 1));
    return () => { unsubscribe(); };
  }, []);

  useEffect(() => {
    if (open) {
      sourceCheckController.ensureLoaded();
    } else if (!isAndroid) {
      // 非 Android：保留原有“关闭即停”行为
      sourceCheckController.requestStop();
    }
  }, [open]);

  // 切源/切线/代理变化时停止检测（跨平台安全行为）。
  useEffect(() => {
    const events = ["hg:source-changed", "hg:line-changed", "hg:proxy-changed"];
    const onStop = () => sourceCheckController.requestStop();
    events.forEach((event) => window.addEventListener(event, onStop));
    return () => events.forEach((event) => window.removeEventListener(event, onStop));
  }, []);

  // 非 Android 卸载即停（与旧行为一致）；Android 作业由单例托管、不随弹窗卸载而中止。
  useEffect(() => () => { if (!isAndroid) sourceCheckController.requestStop(); }, []);

  const checks = sourceCheckController.getResults();
  const batch = sourceCheckController.progress;
  const busy = sourceCheckController.running;
  const storageError = sourceCheckController.storageError;
  const checkingIds = sourceCheckController.getChecking();

  return {
    start: (
      selected: readonly InstalledSourceSummary[],
      installed: readonly InstalledSourceSummary[],
      showBatch: boolean,
    ) => sourceCheckController.start(selected, installed, showBatch),
    stop: () => sourceCheckController.requestStop(),
    busy,
    batch,
    checkingIds,
    resultFor: (source: InstalledSourceSummary) => sourceCheckFor(checks, source),
    storageError,
  };
}
