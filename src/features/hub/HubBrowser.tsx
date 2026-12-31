import { useCallback, useEffect, useMemo, useState } from "react";
import { api, isMobile } from "../../shared/api/api";
import type { HubCatalog, HubCatalogItem } from "../../shared/api/types";
import { formatUserError } from "../../shared/api/errorFormat";
import { tr, useLocale } from "../../shared/i18n";
import { Button, Input } from "../../shared/ui/ios/controls";
import { Loader } from "../../shared/ui/ios/effects";
import { DialogHeader, Modal, Sheet } from "../../shared/ui/ui";

/**
 * 源广场目录浏览（只读）。
 * 契约见 docs/rfc/0002-hub-client.md：仅调用匿名可用的 GET /api/catalog，
 * 不涉及登录、解锁、下载与导入。
 */
export default function HubBrowser({ open, onClose }: { open: boolean; onClose: () => void }) {
  const locale = useLocale();
  const [catalog, setCatalog] = useState<HubCatalog | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const [query, setQuery] = useState("");
  const [selectedSlug, setSelectedSlug] = useState<string | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    setError("");
    try {
      setCatalog(await api.hubCatalog());
    } catch (err) {
      setError(formatUserError(err));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    if (open && !catalog && !loading && !error) void load();
  }, [open, catalog, loading, error, load]);

  const items = catalog?.items ?? [];
  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return items;
    return items.filter((item) =>
      [item.name, item.slug, item.authorNickname, item.description, (item.topics ?? []).join(" ")]
        .some((field) => String(field ?? "").toLowerCase().includes(q)));
  }, [items, query]);

  const selected: HubCatalogItem | null = selectedSlug
    ? items.find((item) => item.slug === selectedSlug) ?? null
    : null;
  const versions = selected
    ? items.filter((item) => item.groupId === selected.groupId && item.slug !== selected.slug)
    : [];

  const dateText = (seconds: number) => {
    if (!Number.isFinite(seconds) || seconds <= 0) return "";
    try {
      return new Date(seconds * 1000).toLocaleDateString(locale);
    } catch {
      return "";
    }
  };

  const content = (
    <>
      <DialogHeader
        title={tr("hub.title")}
        onClose={onClose}
        leading={selected ? (
          <Button
            type="button"
            variant="ghost"
            onClick={() => setSelectedSlug(null)}
            aria-label={tr("hub.back")}
            className="ios-icon-button ios-dialog-header-close"
          >
            <span aria-hidden="true">‹</span>
          </Button>
        ) : undefined}
      />
      <div className="flex-1 min-h-0 overflow-y-auto scroll-y p-4 flex flex-col gap-3">
        {loading && !catalog && (
          <div className="flex flex-col items-center gap-2 py-10">
            <Loader className="w-6 h-6" />
            <p className="text-[12px] text-mut">{tr("hub.loading")}</p>
          </div>
        )}

        {error && !catalog && (
          <div className="flex flex-col items-start gap-2 py-4">
            <p role="alert" className="text-[12px] text-danger break-words">
              {tr("hub.loadFailed", error)}
            </p>
            <Button variant="secondary" disabled={loading} onClick={() => void load()}>
              {tr("hub.retry")}
            </Button>
          </div>
        )}

        {catalog && !selected && (
          <>
            <Input
              type="search"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder={tr("hub.searchPlaceholder")}
              aria-label={tr("hub.searchPlaceholder")}
              className={isMobile ? "text-[16px]" : "text-[13px]"}
            />
            {filtered.length === 0 ? (
              <p className="text-[12px] text-mut py-6 text-center">{tr("hub.empty")}</p>
            ) : (
              <ul className="flex flex-col gap-2 list-none p-0 m-0">
                {filtered.map((item) => (
                  <li key={item.slug}>
                    <Button
                      variant="secondary"
                      onClick={() => setSelectedSlug(item.slug)}
                      className="w-full text-left flex flex-col items-start gap-1 h-auto py-2.5 px-3"
                    >
                      <span className="flex items-center gap-2 flex-wrap">
                        <span className="text-[13px] font-semibold text-on">{item.name}</span>
                        <span className="text-[11px] text-mut">{tr("hub.version", item.version)}</span>
                        {item.isAdult && <span className="text-[11px] text-danger">{tr("hub.adult")}</span>}
                        {item.healthWarning && <span className="text-[11px] text-warn">{tr("hub.warning")}</span>}
                      </span>
                      <span className="text-[11.5px] text-mut line-clamp-2">{item.description}</span>
                      <span className="text-[11px] text-mut flex gap-2 flex-wrap">
                        <span>{tr("hub.author", item.authorNickname)}</span>
                        <span>{tr("hub.imports", item.importCount)}</span>
                        <span>{tr("hub.likes", item.likeCount)}</span>
                        <span>{tr("hub.updated", dateText(item.updatedAt))}</span>
                      </span>
                    </Button>
                  </li>
                ))}
              </ul>
            )}
          </>
        )}

        {catalog && selected && (
          <div className="flex flex-col gap-3">
            <div className="flex items-baseline gap-2 flex-wrap">
              <h3 className="text-[15px] font-bold text-on">{selected.name}</h3>
              <span className="text-[12px] text-mut">{tr("hub.version", selected.version)}</span>
              {selected.isAdult && <span className="text-[11px] text-danger">{tr("hub.adult")}</span>}
            </div>
            <p className="text-[12.5px] text-on m-0">{selected.description}</p>
            <p className="text-[12px] text-mut m-0">{tr("hub.author", selected.authorNickname)}</p>

            <div className="flex flex-col gap-1">
              <span className="text-[12px] font-semibold text-on">{tr("hub.topics")}</span>
              <span className="text-[12px] text-mut">{(selected.topics ?? []).join(" / ")}</span>
            </div>

            <div className="flex flex-col gap-1">
              <span className="text-[12px] font-semibold text-on">{tr("hub.origins")}</span>
              <span className="text-[12px] text-mut break-all">{(selected.origins ?? []).join("  ")}</span>
            </div>

            {selected.authorNote && (
              <div className="flex flex-col gap-1">
                <span className="text-[12px] font-semibold text-on">{tr("hub.authorNote")}</span>
                <p className="text-[12px] text-mut m-0">{selected.authorNote}</p>
              </div>
            )}

            <div className="flex gap-3 text-[12px] text-mut flex-wrap">
              <span>{tr("hub.imports", selected.importCount)}</span>
              <span>{tr("hub.likes", selected.likeCount)}</span>
              <span>{tr("hub.updated", dateText(selected.updatedAt))}</span>
            </div>

            {versions.length > 0 && (
              <div className="flex flex-col gap-2">
                <span className="text-[12px] font-semibold text-on">{tr("hub.versions", versions.length)}</span>
                {versions.map((item) => (
                  <Button
                    key={item.slug}
                    variant="secondary"
                    onClick={() => setSelectedSlug(item.slug)}
                    className="w-full text-left flex items-center justify-between gap-2"
                  >
                    <span className="text-[12px] text-on">{item.name}</span>
                    <span className="text-[11px] text-mut">
                      {tr("hub.version", item.version)} · {item.authorNickname}
                    </span>
                  </Button>
                ))}
              </div>
            )}
          </div>
        )}
      </div>
    </>
  );

  return isMobile ? (
    <Sheet open={open} onClose={onClose} label={tr("hub.title")}>{content}</Sheet>
  ) : (
    <Modal open={open} onClose={onClose} label={tr("hub.title")} width={720}>{content}</Modal>
  );
}
