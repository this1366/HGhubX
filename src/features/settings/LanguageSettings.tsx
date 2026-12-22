import { useState } from "react";
import {
  BUILTIN_METAS,
  downloadAndApplyLocale,
  formatLocaleOptionSummary,
  getLocaleIndexLetter,
  getLocaleMeta,
  setLocale,
  tr,
  useLocaleCatalog,
} from "../../shared/i18n";
import { useToast } from "../../shared/model/store";
import { IChevR, ICheck, IGlobe } from "../../shared/ui/icons";
import { Button } from "../../shared/ui/ios/controls";
import "./language-settings.css";

export default function LanguageSettings({
  open = true,
  collapsible = false,
}: {
  open?: boolean;
  /** Android：渲染为「语言」可折叠行（默认收起，含当前语言摘要），并移除「内置语言」分组标签。 */
  collapsible?: boolean;
}) {
  const catalog = useLocaleCatalog();
  const toast = useToast();
  const [busyLocale, setBusyLocale] = useState<string | null>(null);
  const [expanded, setExpanded] = useState(false);

  const handleSwitch = async (code: string) => {
    if (busyLocale !== null) return;
    if (code === catalog.locale && !catalog.missingSavedLocale) return;
    setBusyLocale(code);
    try {
      await setLocale(code);
    } catch (err) {
      toast(err instanceof Error && err.message ? err.message : tr("i18n.loadFailed"), "info");
    } finally {
      setBusyLocale(null);
    }
  };

  const handleDownload = async (code: string) => {
    const ok = await downloadAndApplyLocale(code);
    if (!ok) {
      toast(tr("i18n.downloadFailed"), "info");
    }
  };

  const missingMeta = catalog.missingSavedLocale
    ? getLocaleMeta(catalog.missingSavedLocale)
    : null;

  const recovery = missingMeta && catalog.missingSavedLocale ? (
    <div className="hg-lang-recovery" role="status">
      <span>
        {catalog.autoRecovering
          ? tr("i18n.restoringLanguage", formatLocaleOptionSummary(missingMeta))
          : tr("i18n.previouslyUsedLanguageIsNotInstalled", formatLocaleOptionSummary(missingMeta))}
      </span>
      {!catalog.autoRecovering && (
        <Button
          type="button"
          className="hg-lang-act"
          onClick={() => void handleDownload(catalog.missingSavedLocale!)}
        >
          {tr("i18n.restoreLanguage")}
        </Button>
      )}
    </div>
  ) : null;

  const list = (
    <div className="hg-lang-list" role="list" aria-label={tr("i18n.builtInLanguages")}>
      {BUILTIN_METAS.filter((item) => item.code !== "zh-TW").map((item) => {
        const active = catalog.locale === item.code;
        const recommended = catalog.recommendedLocale === item.code && !active;
        const indexLetter = getLocaleIndexLetter(item.englishName, item.code);
        const subParts = [
          item.label && item.label.toLowerCase() !== item.englishName.toLowerCase() ? item.label : "",
          item.code,
        ].filter(Boolean);
        return (
          <div key={item.code} role="listitem" className={`hg-lang-item${active ? " is-active" : ""}`}>
            <div className="hg-lang-row">
              <Button
                type="button"
                className="hg-lang-main"
                data-locale={item.code}
                data-locale-state="builtin"
                aria-pressed={active}
                disabled={busyLocale !== null}
                onClick={() => void handleSwitch(item.code)}
              >
                <span className="hg-lang-index" aria-hidden="true">{indexLetter}</span>
                <span className="hg-lang-info">
                  <span className="hg-lang-name-row">
                    <span className="hg-lang-native">{item.englishName}</span>
                    {recommended && <span className="hg-lang-badge is-rec">{tr("common.recommended")}</span>}
                  </span>
                  {subParts.length > 0 && <span className="hg-lang-sub">{subParts.join(" · ")}</span>}
                </span>
                <span className="hg-lang-status">
                  {active && (
                    <span className="hg-lang-active-mark">
                      <ICheck size={15} />
                      <span>{tr("common.active")}</span>
                    </span>
                  )}
                </span>
              </Button>
            </div>
          </div>
        );
      })}
    </div>
  );

  if (collapsible) {
    const currentMeta = getLocaleMeta(catalog.locale);
    const currentLabel =
      currentMeta.label || currentMeta.englishName || formatLocaleOptionSummary(currentMeta);
    return (
      <div className="hg-lang-section hg-lang-collapsible" aria-label={tr("i18n.interfaceLanguage")}>
        {recovery}
        <Button
          type="button"
          className="ios-settings-row ios-lang-toggle text-left pressable"
          aria-expanded={expanded}
          onClick={() => setExpanded(value => !value)}
        >
          <span className="ios-setting-icon" aria-hidden="true"><IGlobe size={16} /></span>
          <div className="flex-1 min-w-0">
            <div className="text-[14px] text-on">{tr("settings.language.title")}</div>
            {!expanded && currentLabel && <div className="text-[12px] text-mut truncate">{currentLabel}</div>}
          </div>
          <IChevR size={15} aria-hidden="true" className="text-mut ios-settings-chevron" />
        </Button>
        <div className="ios-lang-panel" hidden={!expanded}>
          <div className="hg-lang-block">{list}</div>
        </div>
      </div>
    );
  }

  return (
    <div className="hg-lang-section" aria-label={tr("i18n.interfaceLanguage")}>
      {recovery}
      <div className="hg-lang-block">
        <div className="hg-lang-group-label">{tr("i18n.builtInLanguages")}</div>
        {list}
      </div>
    </div>
  );
}
